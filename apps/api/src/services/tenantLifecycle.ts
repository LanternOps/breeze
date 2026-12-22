import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import {
  db,
  getCurrentDbAccessContext,
  hasDbAccessContext,
  runAfterDbContextCommit,
  runOutsideDbContext,
  withDbTransaction,
  withSystemDbAccessContext,
} from '../db';
import { apiKeys, devices, organizationUsers, organizations, partnerUsers } from '../db/schema';
import { revokeAllOrgOauthArtifacts, revokeAllPartnerOauthArtifacts } from '../oauth/grantRevocation';
import { AGENT_TOKEN_SUSPEND_REASON } from './agentTokenSuspension';
import { clearPermissionCache } from './permissions';
import { invalidateAgentTenantCache } from './tenantStatus';
import { revokeAllUserTokens } from './tokenRevocation';
import { captureException } from './sentry';
import { evictAgentSockets, type EvictOutcome } from './agentCommandRelayEvict';
import { expireEnrollmentCredentialsForOrgIds, lockEnrollmentCredentialsForOrgIds } from './enrollmentCredentialExpiry';
import { retryOnTransientLockError } from '../utils/pgErrors';
import { tightenLockTimeout } from '../db/lockTimeout';

export interface TenantRevocationResult {
  apiKeysRevoked: number;
  userSessionsRevoked: number;
  oauthGrantsRevoked: number;
  oauthRefreshTokensRevoked: number;
  agentTokensSuspended: number;
  enrollmentKeysInvalidated: number;
}

export interface TenantRestorationResult {
  agentTokensRestored: number;
}

// Reason tag written to devices.agentTokenSuspendedReason when a tenant is
// suspended/deleted. The reactivation path clears ONLY suspensions carrying
// this tag, so a cross-tenant-probe suspension (AGENT_TOKEN_SUSPEND_REASON
// .crossTenantProbe, set by recordCrossTenantDrop in agentWs.ts) is never
// silently lifted by restoring a tenant.
const TENANT_SUSPENDED_TOKEN_REASON = AGENT_TOKEN_SUSPEND_REASON.tenantSuspended;

/** Archive-only agent suspension tag; restore clears only rows carrying it. */
export const ARCHIVE_SUSPENDED_TOKEN_REASON = 'org_archived';

/** Close reason (code 4001) for an agent connection whose tenant is no longer active. */
const TENANT_INACTIVE_CLOSE_REASON = 'Tenant suspended';

/**
 * Lock order. Every path that locks more than one of these row sets takes
 * them in this order, the org merge's (orgMerge.ts, Phase B):
 *
 *   0. the partner row, never stronger than FOR NO KEY UPDATE (a status
 *      write's own mode), so the KEY SHARE an insert referencing it takes
 *      (the merge's event row) is never blocked by it;
 *   1. the organization row(s);
 *   2. the orgs' live enrollment keys and the parent keys of their live
 *      installer tokens, in id order (lockEnrollmentCredentialsForOrgIds);
 *   3. devices;
 *   4. sites;
 *   5. OAuth grants and refresh tokens;
 *   6. installer tokens, then the enrollment keys locked in 2
 *      (expireEnrollmentCredentialsForOrgIds);
 *   7. API keys.
 *
 * A path may skip a set; it never takes an earlier one after a later one.
 *
 * A request transaction that waits on a revocation or a restore run beside
 * it in a transaction of its own holds, at most, the tenant row it wrote FOR
 * NO KEY UPDATE (step 0/1 mode; Postgres cannot see that wait, so nothing
 * stronger may be held across it). The REST suspension and delete doors
 * write the status first and run the revocation beside it inside the status
 * write's own transaction (a savepoint, or the override's system
 * transaction): a revocation that fails rolls the status write back, and a
 * status write that misses, or is refused, revokes nothing (revoked API keys
 * and OAuth grants are not restored). The assistant's org suspension and
 * churn instead write the status inside the revocation's own transaction,
 * the org row (1) locked first
 * (revokeOrganizationTenantAccessAroundStatusChange), holding no lock of
 * their own while it runs. Offboarding entry runs its drain revocation the
 * same way as the REST doors, and stamps and queues the drain after it. The
 * drain's queue step locks the tenant row (FOR NO KEY UPDATE) and does
 * nothing unless the tenant is offboarding; only then, in the same
 * transaction, does it lift the tenant
 * suspensions the drain supersedes (devices, 3) and queue the uninstalls.
 * Reactivation writes the status (FOR NO KEY UPDATE) before its restore.
 * All of this is safe only while the request has changed no key column of the
 * tenant row by then, so a status write that also renames a partner writes
 * the new slug in its own statement after the step beside it. A lock the
 * revocation or restore cannot take ends in its bounded lock wait and retry,
 * never a wait without end.
 * The KEY SHARE a foreign-key check takes (an installer redemption's child
 * key insert, an enrollment's device insert) is weaker than every lock the
 * others take on those rows except a key change, and the redemption takes
 * its parent key (2) before it, so it waits rather than deadlocks.
 * Postgres can still abort a transaction (a lock taken outside these sets,
 * or a lock timeout); the revocations below then run again whole, a bounded
 * number of times, and fail rather than report a partial cutoff.
 */
const TENANT_REVOCATION_ATTEMPTS = 3;
const TENANT_REVOCATION_LOCK_TIMEOUT_MS = 5_000;

function inAmbientOrNewSystemContext<T>(fn: () => Promise<T>): Promise<T> {
  if (getCurrentDbAccessContext()?.scope === 'system') return fn();
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

/**
 * Expire the orgs' installer bootstrap tokens, then their enrollment keys, so
 * a still-valid key or installer can't (re-)mint a fleet. Safe ordering
 * relative to the cache drop because the enroll path checks getActiveOrgTenant
 * directly (uncached, see enrollment.ts), so it never admits via a stale
 * positive cache during this window. The order of the two and the row locks
 * that keep an in-flight installer redemption from leaving a live child key
 * live in {@link expireEnrollmentCredentialsForOrgIds}. Reactivation never
 * revives either: new installers and keys must be issued.
 */
async function expireEnrollmentKeysForOrgIds(orgIds: string[]): Promise<number> {
  const { enrollmentKeysExpired } = await expireEnrollmentCredentialsForOrgIds(orgIds);
  return enrollmentKeysExpired;
}

/**
 * Finding #3(b): flipping status / suspending tokens only fails the NEXT auth
 * gate — an already-established agent WS keeps its captured authorization
 * until it happens to reconnect. Sever live sockets for devices in the
 * affected orgs so containment is immediate, not eventual.
 *
 * Fleet-wide and post-commit (#4142): every agent enrolled in the orgs is
 * evicted through the relay facade, which closes each socket on whichever
 * instance holds it (this one first, the others through their relay shards).
 * The eviction is registered with runAfterDbContextCommit, so it runs once the
 * transaction carrying the revocation commits and never on a rollback: the
 * reconnect it forces then meets the committed cutoff. Outside any context it
 * starts at once. Fire-and-forget (`awaitAck: false`): no caller waits on
 * thousands of per-socket answers.
 *
 * Best-effort: socket teardown must NEVER fail the credential revocation,
 * which is the load-bearing containment step. Sockets the facade could not
 * reach are reported (see {@link reportSeverOutcomes}).
 */
export async function disconnectLiveAgentSocketsForOrgIds(orgIds: string[], reason: string): Promise<void> {
  await scheduleLiveAgentSocketSever(orgIds, reason);
}

/**
 * Body of {@link disconnectLiveAgentSocketsForOrgIds}. `afterSever` runs in the
 * same post-commit task, after the eviction is handed to the facade (the drain
 * drops the tenant cache there; see prepareAgentDrainForOrgIds). It also runs
 * when the device read failed, so a failed read never skips it.
 */
async function scheduleLiveAgentSocketSever(
  orgIds: string[],
  reason: string,
  afterSever?: () => Promise<void>,
): Promise<void> {
  if (orgIds.length === 0) return;
  let agentIds: string[] = [];
  try {
    const readDevices = async () => db
      .select({ agentId: devices.agentId })
      .from(devices)
      .where(and(inArray(devices.orgId, orgIds), isNotNull(devices.agentId)));
    // A savepoint when a context is held: a failed read here must not abort
    // the transaction carrying the credential revocation (#11203).
    const deviceRows = await (hasDbAccessContext() ? withDbTransaction(readDevices) : readDevices());
    agentIds = [...new Set(deviceRows.map((row) => row.agentId).filter((id): id is string => Boolean(id)))];
  } catch (err) {
    // Reported, not only logged: the revocation commits regardless, so this is
    // the one signal that live sockets outlived it (#11203).
    console.error('[tenantLifecycle] Failed to read the devices whose live agent sockets must be severed:', err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
  if (agentIds.length === 0 && !afterSever) return;

  runAfterDbContextCommit('tenant agent socket sever', async () => {
    if (agentIds.length > 0) {
      try {
        const outcomes = await evictAgentSockets(
          agentIds.map((agentId) => ({ agentId, code: 4001, reason })),
          { awaitAck: false },
        );
        reportSeverOutcomes(outcomes, reason);
      } catch (err) {
        // evictAgentSockets never rejects; this is a contract violation.
        console.error('[tenantLifecycle] Failed to sever live agent sockets after credential cutoff:', err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
    }
    await afterSever?.();
  });
}

/**
 * A socket the facade could not close (`unavailable`, `close_failed`) may have
 * outlived the cutoff, so it is reported, with the reasons tallied; Sentry
 * gets one event per sever, not one per agent. `indeterminate` (an enqueue
 * whose result is unknown) is only logged: the job may well run.
 */
function reportSeverOutcomes(outcomes: Map<string, EvictOutcome>, reason: string): void {
  const missed = new Map<string, number>();
  let indeterminate = 0;
  for (const outcome of outcomes.values()) {
    const key = outcome.status === 'unavailable' ? `unavailable:${outcome.reason}`
      : outcome.status === 'close_failed' ? `close_failed:${outcome.via}`
        : null;
    if (key) missed.set(key, (missed.get(key) ?? 0) + 1);
    else if (outcome.status === 'indeterminate') indeterminate += 1;
  }
  const missedCount = [...missed.values()].reduce((a, b) => a + b, 0);
  if (missedCount > 0) {
    const tally = [...missed].map(([key, n]) => `${key}=${n}`).join(', ');
    const err = new Error(
      `[tenantLifecycle] ${missedCount} of ${outcomes.size} live agent socket(s) could not be severed (${reason}): ${tally}`,
    );
    console.error(err.message);
    captureException(err);
  }
  if (indeterminate > 0) {
    console.warn(`[tenantLifecycle] ${indeterminate} of ${outcomes.size} agent socket eviction(s) unconfirmed (${reason})`);
  }
}

/**
 * Sever the live agent fleet for a set of orgs: suspend agent tokens (so the
 * agent REST + WS auth gates fail closed immediately — ahead of the cached
 * tenant cascade) and expire enrollment keys (so a still-valid key can't
 * re-mint a fleet). This is the credential-cutoff half of suspend-for-abuse.
 *
 * We deliberately do NOT queue `self_uninstall` here: a status change may be
 * reversible (e.g. a billing suspension), and self_uninstall is both
 * irreversible and — once the auth gate has locked the agent out — undeliverable.
 * Deliverable remote uninstall goes through the `offboarding` drain state
 * (services/tenantOffboarding.ts, #2774), which keeps the agent gate open in
 * a narrowed mode and calls this only after the fleet drains or the window
 * closes. Exported for exactly that deferred-sever path.
 * Only devices that are not already suspended are touched, so this never
 * clobbers an existing probe-suspension's reason.
 */
export async function severAgentCredentialsForOrgIds(
  orgIds: string[]
): Promise<{ agentTokensSuspended: number; enrollmentKeysInvalidated: number }> {
  return severAgentCredentialsInLockOrder(orgIds);
}

/**
 * Body of {@link severAgentCredentialsForOrgIds}, in the lock order (see the
 * top of this file): the enrollment-key lock, the devices, `beforeExpiry`
 * (a revocation's OAuth step), then tokens and keys.
 */
async function severAgentCredentialsInLockOrder(
  orgIds: string[],
  beforeExpiry?: () => Promise<void>,
): Promise<{ agentTokensSuspended: number; enrollmentKeysInvalidated: number }> {
  if (orgIds.length === 0) {
    await beforeExpiry?.();
    return { agentTokensSuspended: 0, enrollmentKeysInvalidated: 0 };
  }

  // Drop any cached positive tenant-status result first, so a concurrent agent
  // request that hasn't yet seen the device-level suspension flag re-checks the
  // (already-written) inactive DB status instead of a stale `OK`.
  await invalidateAgentTenantCache(orgIds);

  await lockEnrollmentCredentialsForOrgIds(orgIds);

  const now = new Date();

  // own-device-row-allowlisted: tenant-lifecycle-credentials
  const suspended = await db
    .update(devices)
    .set({ agentTokenSuspendedAt: now, agentTokenSuspendedReason: TENANT_SUSPENDED_TOKEN_REASON })
    .where(and(inArray(devices.orgId, orgIds), isNull(devices.agentTokenSuspendedAt)))
    .returning({ id: devices.id });

  await beforeExpiry?.();

  const enrollmentKeysInvalidated = await expireEnrollmentKeysForOrgIds(orgIds);

  await disconnectLiveAgentSocketsForOrgIds(orgIds, TENANT_INACTIVE_CLOSE_REASON);

  return {
    agentTokensSuspended: suspended.length,
    enrollmentKeysInvalidated,
  };
}

/**
 * Drain-mode counterpart of severAgentCredentialsForOrgIds (#2774): close the
 * fleet's ATTACK surface without closing its DELIVERY surface. Expires
 * enrollment keys (no new devices during a drain), drops the tenant cache (so
 * the agent gate re-reads the new `offboarding` status and starts narrowing
 * within the 60s cache TTL), and severs live WS sockets (the WS channel
 * carries desktop/terminal/tunnel pushes that bypass device_commands — a
 * draining tenant must not keep an interactive control channel). Agent tokens
 * are deliberately left untouched: they are the delivery path for the queued
 * self_uninstall.
 *
 * A drain entered from `suspended`/`churned` also needs the tenant
 * suspensions it supersedes lifted (#2785); that is not done here but by
 * {@link liftSupersededTenantSuspensionsForDrain}, which the drain's queue
 * step runs once the tenant is known to be offboarding.
 */
export async function prepareAgentDrainForOrgIds(
  orgIds: string[],
  options: { preserveEnrollmentKeys?: boolean } = {}
): Promise<{ enrollmentKeysInvalidated: number }> {
  return prepareAgentDrainInLockOrder(orgIds, options);
}

/**
 * Body of {@link prepareAgentDrainForOrgIds}, in the lock order (see the top
 * of this file): the enrollment-key lock, `beforeExpiry`, then tokens and
 * keys. An archive drain keeps the keys and takes no key lock.
 */
async function prepareAgentDrainInLockOrder(
  orgIds: string[],
  options: { preserveEnrollmentKeys?: boolean },
  beforeExpiry?: () => Promise<void>,
): Promise<{ enrollmentKeysInvalidated: number }> {
  if (orgIds.length === 0) {
    await beforeExpiry?.();
    return { enrollmentKeysInvalidated: 0 };
  }

  await invalidateAgentTenantCache(orgIds);
  if (!options.preserveEnrollmentKeys) await lockEnrollmentCredentialsForOrgIds(orgIds);
  await beforeExpiry?.();
  const enrollmentKeysInvalidated = options.preserveEnrollmentKeys
    ? 0
    : await expireEnrollmentKeysForOrgIds(orgIds);
  // The sever itself runs after the surrounding transaction commits (#4142).
  // That needs a held DB context, which every caller has (a request, a
  // revocation's own transaction, or the reaper's system context). With none,
  // runAfterDbContextCommit starts the sever at once. The drain's queue step
  // schedules one more sever after the unsuspend it makes is visible (see
  // liftSupersededTenantSuspensionsForDrain), and the reaper's periodic
  // re-sweep bounds anything that connects later.
  // The tenant cache is dropped once more right after it (see the end of this
  // function).
  await scheduleLiveAgentSocketSever(orgIds, 'Tenant offboarding', () => invalidateAgentTenantCache(orgIds));
  // Invalidate a SECOND time, and a third time after the post-commit sever
  // (scheduled above). In sever mode the cache is only an optimization
  // (agentTokenSuspendedAt is the real-time cutoff), but in drain mode tokens
  // stay alive, so this cache IS the gate: a read that started before the
  // status commit can land its positive `active` entry after the first
  // invalidation and keep the tenant fully capable — long enough to win a WS
  // upgrade — for the 60s TTL. Dropping it again once the sockets are being
  // torn down closes the common ordering; the drain reaper's periodic socket
  // re-sweep bounds whatever still slips through.
  await invalidateAgentTenantCache(orgIds);

  return { enrollmentKeysInvalidated };
}

/**
 * #2785: a drain entered from `suspended`/`churned` finds devices an earlier
 * sever already suspended (devices.agentTokenSuspendedAt). agentAuthMiddleware
 * checks that column BEFORE it consults the tenant state (agentAuth.ts:
 * suspension 401 precedes the getAgentTenantState drain narrowing), so those
 * devices would 401 on every poll for the whole drain window and the queued
 * self_uninstall would be undeliverable by construction — the exact failure
 * #2774 exists to remove. So the drain LIFTS the suspensions it is
 * superseding, reusing restoreAgentCredentialsForOrgIds for its narrowness:
 * scoped to these orgIds and to reason=TENANT_SUSPENDED_TOKEN_REASON, so a
 * cross-tenant-probe suspension (or any other reason tag) survives the
 * transition untouched.
 *
 * Runs in the caller's transaction, which must hold the tenant row and have
 * seen it `offboarding` (the drain's queue step and the entry repair do both),
 * and must run before the uninstalls are queued, so the unsuspend commits with
 * the status and the queued commands and never apart from them: a lift that
 * outlives a status write that missed, or that runs after the tenant left
 * offboarding, would leave the agents fully live under whatever status the
 * tenant has instead. Once that transaction commits, the tenant cache is
 * dropped and live sockets are severed once more (#4142 ordering: the sever
 * reads presence after the unsuspend is visible, so a device that reconnected
 * once the auth gate re-opened is closed too).
 */
export async function liftSupersededTenantSuspensionsForDrain(orgIds: string[]): Promise<TenantRestorationResult> {
  if (orgIds.length === 0) return { agentTokensRestored: 0 };
  await invalidateAgentTenantCache(orgIds);
  const { agentTokensRestored } = await restoreAgentCredentialsForOrgIds(orgIds);
  if (agentTokensRestored > 0) {
    // Operationally load-bearing: this is the only signal that a drain was
    // entered from an already-severed state, i.e. the stranded-fleet case.
    console.warn(
      `[tenantLifecycle] drain entry lifted ${agentTokensRestored} superseded tenant-suspension(s) so the queued self_uninstall is deliverable`
    );
  }
  await scheduleLiveAgentSocketSever(orgIds, 'Tenant offboarding', () => invalidateAgentTenantCache(orgIds));
  return { agentTokensRestored };
}

/**
 * Close the open agent connections of every organization under a partner that
 * is no longer active, for a reversible status (`pending`) that changes no
 * credential: agent tokens and enrollment keys stay valid, and the tenant gate
 * on the connection upgrade and the REST agent paths keeps the fleet out until
 * the partner is active again.
 *
 * The same mechanism the organization paths use: the cached positive tenant
 * check is dropped for each organization now, the connections are evicted
 * through the relay facade (every instance) once the surrounding transaction
 * commits, and the cache is dropped once more after the eviction, because a
 * tenant read that started before the status commit can re-cache `active`.
 * Reuses an ambient system context (a status route's request transaction) so
 * the eviction waits for the status write's commit.
 *
 * Best-effort, never throws: a failed read is reported. The lease re-check of
 * each open connection reads the tenant status itself and closes what this
 * misses.
 */
export async function closeAgentConnectionsForInactivePartner(partnerId: string): Promise<void> {
  await inAmbientOrNewSystemContext(async () => {
    let orgIds: string[];
    try {
      const readOrgs = async () => db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.partnerId, partnerId));
      // A savepoint when a context is held: a failed read must not abort the
      // transaction carrying the status write.
      const rows = await (hasDbAccessContext() ? withDbTransaction(readOrgs) : readOrgs());
      orgIds = rows.map((row) => row.id);
    } catch (err) {
      console.error('[tenantLifecycle] Failed to read the organizations whose agent connections must be closed:', err);
      captureException(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (orgIds.length === 0) return;

    await invalidateAgentTenantCache(orgIds);
    await scheduleLiveAgentSocketSever(orgIds, TENANT_INACTIVE_CLOSE_REASON, () => invalidateAgentTenantCache(orgIds));
  });
}

/**
 * Reverse the reversible half of severAgentCredentialsForOrgIds: clear the
 * agent-token suspensions WE applied (reason-tagged), leaving cross-tenant
 * probe suspensions intact. Expired enrollment keys are NOT un-expired —
 * operators regenerate keys; silently reviving an arbitrarily old key would be
 * wrong.
 *
 * Two callers, both narrow by construction: reactivation
 * (restore{Organization,Partner}TenantAccess) and drain entry
 * (liftSupersededTenantSuspensionsForDrain, #2785). Both pass an explicit org-id list, and
 * the reason-tag equality is the second half of the guard — keep BOTH
 * predicates on any future edit, or a drain/reactivation would silently lift a
 * security-driven suspension.
 */
async function restoreAgentCredentialsForOrgIds(orgIds: string[]): Promise<TenantRestorationResult> {
  if (orgIds.length === 0) return { agentTokensRestored: 0 };

  // own-device-row-allowlisted: tenant-lifecycle-credentials
  const restored = await db
    .update(devices)
    .set({ agentTokenSuspendedAt: null, agentTokenSuspendedReason: null })
    .where(
      and(
        inArray(devices.orgId, orgIds),
        eq(devices.agentTokenSuspendedReason, TENANT_SUSPENDED_TOKEN_REASON)
      )
    )
    .returning({ id: devices.id });

  return { agentTokensRestored: restored.length };
}

/**
 * Archive's reversible credential cutoff. The current schema has a reversible,
 * reason-tagged flag only for device agent tokens, so this intentionally does
 * not mutate API keys, OAuth rows, user sessions, or enrollment keys. The
 * organization status gate makes those surfaces unusable while archived.
 */
export async function suspendOrganizationTenantAccessReversibly(
  orgId: string
): Promise<{ agentTokensSuspended: number }> {
  return inAmbientOrNewSystemContext(async () => {
    await invalidateAgentTenantCache([orgId]);
    // own-device-row-allowlisted: tenant-lifecycle-credentials
    const suspended = await db
      .update(devices)
      .set({
        agentTokenSuspendedAt: new Date(),
        agentTokenSuspendedReason: ARCHIVE_SUSPENDED_TOKEN_REASON,
      })
      .where(
        and(
          inArray(devices.orgId, [orgId]),
          // ONLY devices nothing else has already suspended. Re-tagging a
          // `tenant_suspended` row to `org_archived` (the previous behaviour)
          // handed archive ownership of a suspension it did not create — and
          // `liftArchiveSuspension` then cleared it on restore, so
          // archive→restore silently un-severed the fleet of an org suspended
          // for non-payment or abuse. `TENANT_SUSPENDED_TOKEN_REASON`'s own
          // contract is that another reason is "never silently lifted"; a
          // still-suspended org is already severed, so skipping those rows
          // costs nothing and keeps the round trip honest (org-lifecycle Wave 4
          // review fix I-3, restore is status-preserving).
          isNull(devices.agentTokenSuspendedAt)
        )
      )
      .returning({ id: devices.id });

    await disconnectLiveAgentSocketsForOrgIds([orgId], 'Organization archived');
    return { agentTokensSuspended: suspended.length };
  });
}

/** Lift only archive-owned device suspensions; security suspensions survive. */
export async function liftArchiveSuspension(orgId: string): Promise<TenantRestorationResult> {
  return inAmbientOrNewSystemContext(async () => {
    // own-device-row-allowlisted: tenant-lifecycle-credentials
    const restored = await db
      .update(devices)
      .set({ agentTokenSuspendedAt: null, agentTokenSuspendedReason: null })
      .where(
        and(
          inArray(devices.orgId, [orgId]),
          eq(devices.agentTokenSuspendedReason, ARCHIVE_SUSPENDED_TOKEN_REASON)
        )
      )
      .returning({ id: devices.id });
    await invalidateAgentTenantCache([orgId]);
    return { agentTokensRestored: restored.length };
  });
}

async function revokeApiKeysForOrgIds(orgIds: string[]): Promise<number> {
  if (orgIds.length === 0) return 0;
  const rows = await db
    .update(apiKeys)
    .set({ status: 'revoked', updatedAt: new Date() })
    .where(inArray(apiKeys.orgId, orgIds))
    .returning({ id: apiKeys.id });
  return rows.length;
}

async function revokeUsers(userIds: string[]): Promise<number> {
  const uniqueUserIds = [...new Set(userIds)];
  for (const userId of uniqueUserIds) {
    await revokeAllUserTokens(userId);
    await clearPermissionCache(userId);
  }
  return uniqueUserIds.length;
}

/**
 * `agentChannel` (#2774): 'sever' (default) suspends agent tokens immediately
 * — the abuse/suspension/deletion behavior. 'drain' keeps agent tokens alive
 * (narrowed by the `offboarding` tenant state) so a queued self_uninstall is
 * deliverable; enrollment keys still expire and live WS sockets still drop in
 * both modes.
 */
export interface TenantRevocationOptions {
  agentChannel?: 'sever' | 'drain';
}

/**
 * The credential cutoff of a tenant revocation, in the lock order (see the top
 * of this file): the agent channel (enrollment-key lock, then on a sever the
 * devices; a drain writes no device here), OAuth,
 * tokens and keys, then API keys; user sessions last (no rows of these sets).
 */
async function revokeTenantCredentialsInLockOrder(
  orgIds: string[],
  userIds: string[],
  revokeOauth: () => Promise<{ grantsRevoked: number; refreshTokensRevoked: number }>,
  agentChannel: 'sever' | 'drain',
): Promise<TenantRevocationResult> {
  const revocation = await revokeTenantCredentialsBeforeUserSessions(orgIds, revokeOauth, agentChannel);
  return { ...revocation, userSessionsRevoked: await revokeUsers(userIds) };
}

/**
 * Every step of {@link revokeTenantCredentialsInLockOrder} but the user
 * sessions, which live in Redis: a rollback cannot undo them, so a caller that
 * may still roll back revokes them once nothing else can fail.
 */
async function revokeTenantCredentialsBeforeUserSessions(
  orgIds: string[],
  revokeOauth: () => Promise<{ grantsRevoked: number; refreshTokensRevoked: number }>,
  agentChannel: 'sever' | 'drain',
): Promise<Omit<TenantRevocationResult, 'userSessionsRevoked'>> {
  let oauth = { grantsRevoked: 0, refreshTokensRevoked: 0 };
  const oauthStep = async () => { oauth = await revokeOauth(); };
  const agentSeverance = agentChannel === 'sever'
    ? await severAgentCredentialsInLockOrder(orgIds, oauthStep)
    : await prepareAgentDrainInLockOrder(orgIds, {}, oauthStep).then((drain) => ({
      agentTokensSuspended: 0,
      enrollmentKeysInvalidated: drain.enrollmentKeysInvalidated,
    }));
  const apiKeysRevoked = await revokeApiKeysForOrgIds(orgIds);

  return {
    apiKeysRevoked,
    oauthGrantsRevoked: oauth.grantsRevoked,
    oauthRefreshTokensRevoked: oauth.refreshTokensRevoked,
    agentTokensSuspended: agentSeverance.agentTokensSuspended,
    enrollmentKeysInvalidated: agentSeverance.enrollmentKeysInvalidated,
  };
}

/**
 * Runs a revocation (or a reactivation's restore) in its own system
 * transaction, again whole if Postgres aborts it for a lost lock race
 * (deadlock, lock timeout, serialization), at most TENANT_REVOCATION_ATTEMPTS
 * times; then it throws. Every step is idempotent, and a rolled-back attempt
 * leaves nothing behind (its post-commit socket sever never runs), so a caller
 * sees the whole cutoff or an error, never part of it. The callers run a
 * revocation inside the transaction of their status write, after it, or
 * write the status inside the revocation's own transaction
 * (revokeOrganizationTenantAccessAroundStatusChange), so a failed cutoff
 * rolls the status back too; a restore runs after the status write (see
 * restoreOrganizationTenantAccess).
 *
 * Each attempt waits at most TENANT_REVOCATION_LOCK_TIMEOUT_MS for any one
 * lock (local to its transaction). A wait Postgres cannot see as a deadlock
 * (two transactions of one request, or a holder outside these sets) then
 * ends in the bounded retry and a clean failure, not a hang.
 */
function inRetriedSystemTransaction<T>(label: string, fn: () => Promise<T>): Promise<T> {
  return retryOnTransientLockError(
    label,
    () => runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      await tightenLockTimeout(db, TENANT_REVOCATION_LOCK_TIMEOUT_MS);
      return fn();
    })),
    { attempts: TENANT_REVOCATION_ATTEMPTS },
  );
}

/** The org revocation's body, on the transaction already open. */
async function revokeOrganizationCredentialsHere(
  orgId: string,
  agentChannel: 'sever' | 'drain',
): Promise<TenantRevocationResult> {
  return revokeTenantCredentialsInLockOrder(
    [orgId],
    await organizationMemberIds(orgId),
    () => revokeAllOrgOauthArtifacts(orgId),
    agentChannel,
  );
}

async function organizationMemberIds(orgId: string): Promise<string[]> {
  const orgUsers = await db
    .select({ userId: organizationUsers.userId })
    .from(organizationUsers)
    .where(eq(organizationUsers.orgId, orgId));
  return orgUsers.map((row) => row.userId);
}

export async function revokeOrganizationTenantAccess(
  orgId: string,
  options: TenantRevocationOptions = {}
): Promise<TenantRevocationResult> {
  const agentChannel = options.agentChannel ?? 'sever';
  return inRetriedSystemTransaction('tenantLifecycle.revokeOrganization', () =>
    revokeOrganizationCredentialsHere(orgId, agentChannel)
  );
}

/** Thrown inside the transaction to roll it back when the status write matched no row. */
class StatusWriteMissed extends Error {}

/**
 * An org suspension or churn: the credential cutoff and the status write in
 * ONE retried system transaction. The org row is locked FOR NO KEY UPDATE
 * first (step 1 of the lock order; the status UPDATE's own mode), then the
 * credentials are revoked in the lock order, then `applyStatusChange` writes
 * the status on the same transaction (`db` is that transaction while it runs).
 * The members' user sessions (Redis, which a rollback cannot undo) are revoked
 * only after that write matched. The live agent sockets are severed once it
 * commits.
 *
 * So the org never reads `active` with its credentials cut (a status write
 * that fails rolls the revocation back), and a concurrent reactivation, which
 * takes the same row lock for its own status write before it restores agent
 * tokens, is serialized wholly before or wholly after this: it can no longer
 * restore between this revocation and this status write.
 *
 * `applyStatusChange` returns `undefined` when its write matched no row; the
 * revocation is then rolled back too and `{ statusChange: undefined,
 * revocation: null }` is returned. It runs again on a retried attempt, so it
 * must write only through `db`. The caller must hold no lock on the org row
 * in a transaction of its own (Postgres cannot see that wait; the bounded lock
 * wait ends it in an error). A drain abort composed into `applyStatusChange`
 * (abortOrganizationOffboardingAroundStatusChange) re-takes the org row, which
 * this transaction already holds, and locks the drain's uninstall commands
 * after the credential sets.
 */
export async function revokeOrganizationTenantAccessAroundStatusChange<T>(
  orgId: string,
  applyStatusChange: () => Promise<T | undefined>,
): Promise<{ statusChange: T | undefined; revocation: TenantRevocationResult | null }> {
  try {
    return await inRetriedSystemTransaction('tenantLifecycle.revokeOrganizationAroundStatusChange', async () => {
      await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1)
        .for('no key update');
      const memberIds = await organizationMemberIds(orgId);
      const revocation = await revokeTenantCredentialsBeforeUserSessions(
        [orgId],
        () => revokeAllOrgOauthArtifacts(orgId),
        'sever',
      );
      const statusChange = await applyStatusChange();
      if (statusChange === undefined) throw new StatusWriteMissed();
      // The members' sessions last, once the status write has matched: they
      // live in Redis, which rolling this transaction back would not undo.
      const userSessionsRevoked = await revokeUsers(memberIds);
      return { statusChange, revocation: { ...revocation, userSessionsRevoked } };
    });
  } catch (error) {
    if (error instanceof StatusWriteMissed) return { statusChange: undefined, revocation: null };
    throw error;
  }
}

export async function revokePartnerTenantAccess(
  partnerId: string,
  options: TenantRevocationOptions = {}
): Promise<TenantRevocationResult> {
  const agentChannel = options.agentChannel ?? 'sever';
  return inRetriedSystemTransaction('tenantLifecycle.revokePartner', async () => {
    const orgRows = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.partnerId, partnerId));
    const orgIds = orgRows.map((row) => row.id);

    const partnerMemberships = await db
      .select({ userId: partnerUsers.userId })
      .from(partnerUsers)
      .where(eq(partnerUsers.partnerId, partnerId));

    const orgMemberships = orgIds.length === 0
      ? []
      : await db
        .select({ userId: organizationUsers.userId })
        .from(organizationUsers)
        .where(inArray(organizationUsers.orgId, orgIds));

    return revokeTenantCredentialsInLockOrder(
      orgIds,
      [...partnerMemberships.map((row) => row.userId), ...orgMemberships.map((row) => row.userId)],
      () => revokeAllPartnerOauthArtifacts(partnerId),
      agentChannel,
    );
  });
}

/**
 * Reactivation counterpart to revokeOrganizationTenantAccess. Restores agent
 * tokens this module suspended (reason-tagged) when an org returns to an
 * active/trial status. User JWTs and API keys are intentionally NOT restored:
 * JWTs are re-issued on next login, and revoked API keys must be re-created by
 * an operator — neither is auto-restored, matching the one-way revoke
 * semantics for first-party credentials.
 *
 * It runs beside the request that wrote the status, in its own system
 * transaction, with the revocation's bounded lock wait and bounded retry (see
 * inRetriedSystemTransaction): a lock it cannot take ends in an error, never a
 * wait without end. The caller has already committed (or is about to commit)
 * the active status, so a failed restore leaves the tenant reading active
 * while its agents stay locked out. That fails closed, and asking again is
 * safe: the restore only clears this module's own reason-tagged suspensions.
 */
export async function restoreOrganizationTenantAccess(orgId: string): Promise<TenantRestorationResult> {
  return inRetriedSystemTransaction('tenantLifecycle.restoreOrganization', () =>
    restoreAgentCredentialsForOrgIds([orgId])
  );
}

/**
 * Reactivation counterpart to revokePartnerTenantAccess: restore reason-tagged
 * agent-token suspensions across every org under the partner.
 */
export async function restorePartnerTenantAccess(partnerId: string): Promise<TenantRestorationResult> {
  return inRetriedSystemTransaction('tenantLifecycle.restorePartner', async () => {
    const orgRows = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.partnerId, partnerId));
    return restoreAgentCredentialsForOrgIds(orgRows.map((row) => row.id));
  });
}
