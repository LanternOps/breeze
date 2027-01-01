import { eq, sql } from 'drizzle-orm';
import { VERSION_FAULT_FAILURE_CLASSES, providerVersionSchema, type HoldReasonCode, type OutcomeFailureClass } from '@breeze/shared';
import { db } from '../../db';
import { organizations } from '../../db/schema';
import { runWithSystemDbAccess } from '../patchAlerts';
import { PERMISSIONS } from '../permissions';
import { captureException } from '../sentry';
import { createNotification } from '../userNotifications';
import { resolvePartnerUsersWithPermission } from '../usersWithPermission';
import type { StoredOutcome } from '../patchOutcomes/ingest';
import { schedulePatchComplianceMarks } from '../patchCompliance/marks';
import { providerKeyString, type ProviderKey } from '../patchOutcomes/providerKey';
import { publishVersionHoldEvent } from './events';

/**
 * Automatic hold from a partner's own fleet (#14129, plan W3a Task 2, spec §8.3).
 *
 * Runs after a command result has committed, in system scope, for each stored `install` row that is
 * bound, names the version it acted on, and is `missing` or failed for a reason that blames the
 * version. No other row starts an evaluation, so a hold that expired is raised again only by new
 * damage (the canary rule): an `updated` install after expiry changes nothing.
 *
 * The trigger decides which rule is judged. A `missing` row judges `removes_app`; a version's-fault
 * failure judges `fails_to_install`; a row that is both judges both and `removes_app` wins. Evidence
 * is every bound install row under the partner (every org, parked devices and inactive orgs
 * included: the damage happened there) for the package and version, matched case-insensitively.
 * Package id and version come from the stored outcome rows, never from the shared `patches` row.
 *
 * Reach: while the devices of one org are the only evidence, the hold applies to that org alone
 * (`limited_to_org_id`). Evidence from a second org opens it to every org under the partner, and so
 * does a technician who holds the version by hand. An open hold is not narrowed while it is active,
 * but evidence from one org alone does not extend it either: it ends, and new damage in that org
 * raises a hold for that org.
 *
 * The hold row is keyed by partner and is written whatever the update rings say; a ring with "hold
 * versions that are failing" off simply does not follow automatic holds (`loadHeldVersions` with
 * `includeAutomatic: false`). A `released` row is never touched (the partner overruled it), nor is a
 * manual hold (a technician's hold outranks an automatic one and must not gain an expiry).
 *
 * Evaluations of one package version are serialized by a transaction-scoped advisory lock, and the
 * counts are read after the lock is taken, so two results landing together see each other.
 */

export const OWN_FLEET_HOLD = {
  missingLookbackDays: 30,
  oneDeviceDays: 7,
  manyDevicesDays: 30,
  failureWindowDays: 7,
  failureMinDevices: 5,
  failureMinRate: 0.5,
  failureHoldDays: 7,
  /**
   * Different versions one device may raise in a day for each rule; more is a broken device, not bad
   * versions. Its rows still count as evidence for other devices' reports.
   */
  maxVersionsPerDevicePerDay: 10,
} as const;

export type OwnFleetHoldDecision = {
  reasonCode: Extract<HoldReasonCode, 'removes_app' | 'fails_to_install'>;
  expiresAt: Date;
  damagedDevices: number;
  failedDevices: number;
  /** The one org that evidenced it, or null when two or more did. */
  limitedToOrgId: string | null;
  /** The evidence is one device that moved between orgs: it speaks for the org it is in now. */
  movedDevice: boolean;
};

/** `opened`: an active hold that applied to one org now applies to all. */
export type OwnFleetHoldResult = 'held' | 'extended' | 'opened' | 'none';

type OwnFleetHoldInput = {
  partnerId: string;
  /** The org of the device that reported the trigger. */
  orgId: string;
  key: ProviderKey;
  version: string;
  trigger: StoredOutcome;
  now?: Date;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Reports to Sentry under a fixed errorId per stage, so these group apart from other errors. */
function report(err: unknown, stage: 'resolve-partner' | 'evaluate' | 'notify', tags: Record<string, string>): void {
  captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
    errorId: `patch-own-fleet-hold-${stage}`,
    ...tags,
  });
}
const ADVISORY_LOCK_NAMESPACE = 'patch-own-fleet-hold';

function isVersionFault(failureClass: OutcomeFailureClass | null): boolean {
  return failureClass !== null && (VERSION_FAULT_FAILURE_CLASSES as readonly string[]).includes(failureClass);
}

/** True for a stored row that starts an evaluation. */
export function isOwnFleetTrigger(o: StoredOutcome): boolean {
  if (o.kind !== 'install' || !o.bound || !o.actedVersion) return false;
  return o.outcome === 'missing' || isVersionFault(o.failureClass);
}

type Counts = {
  damaged: number;
  failed: number;
  attempted: number;
  /** Orgs with a damaged (failing) device. A device that moved is one device, so one org needs a second device to open a hold. */
  damagedOrgs: string[];
  failedOrgs: string[];
};

/**
 * Distinct devices under the partner, over the windows the rules use. Caller holds system scope.
 * No upper bound on `created_at`: rows are stamped by the database clock and `now` comes from the
 * API host, so a bound would drop the row that just triggered the evaluation whenever they disagree.
 */
async function countEvidence(input: OwnFleetHoldInput, now: Date): Promise<Counts> {
  const missingSince = new Date(now.getTime() - OWN_FLEET_HOLD.missingLookbackDays * DAY_MS);
  const failureSince = new Date(now.getTime() - OWN_FLEET_HOLD.failureWindowDays * DAY_MS);
  const earliest = missingSince < failureSince ? missingSince : failureSince;
  const versionFault = sql.join(VERSION_FAULT_FAILURE_CLASSES.map((c) => sql`${c}`), sql`, `);
  const rows = await db.execute<{
    damaged: number | string; failed: number | string; attempted: number | string;
    damaged_orgs: string[] | null; failed_orgs: string[] | null;
  }>(sql`
    SELECT
      count(DISTINCT o.device_id) FILTER (WHERE o.outcome = 'missing' AND o.created_at >= ${missingSince.toISOString()}::timestamptz) AS damaged,
      count(DISTINCT o.device_id) FILTER (WHERE o.failure_class IN (${versionFault}) AND o.created_at >= ${failureSince.toISOString()}::timestamptz) AS failed,
      count(DISTINCT o.device_id) FILTER (WHERE o.created_at >= ${failureSince.toISOString()}::timestamptz) AS attempted,
      array_agg(DISTINCT o.org_id::text) FILTER (WHERE o.outcome = 'missing' AND o.created_at >= ${missingSince.toISOString()}::timestamptz) AS damaged_orgs,
      array_agg(DISTINCT o.org_id::text) FILTER (WHERE o.failure_class IN (${versionFault}) AND o.created_at >= ${failureSince.toISOString()}::timestamptz) AS failed_orgs
    FROM patch_install_outcomes o
    WHERE o.org_id IN (SELECT org.id FROM organizations org WHERE org.partner_id = ${input.partnerId}::uuid)
      AND o.source = ${input.key.provider}
      AND o.kind = 'install'
      AND o.bound
      AND lower(o.package_id) = lower(${input.key.packageId})
      AND lower(o.acted_version) = lower(${input.version})
      AND o.created_at >= ${earliest.toISOString()}::timestamptz
  `);
  const [row] = [...rows];
  return {
    damaged: Number(row?.damaged ?? 0),
    failed: Number(row?.failed ?? 0),
    attempted: Number(row?.attempted ?? 0),
    damagedOrgs: row?.damaged_orgs ?? [],
    failedOrgs: row?.failed_orgs ?? [],
  };
}

/** The one org a hold is for, or null when two devices of two orgs evidenced it. */
function reachOf(orgs: readonly string[], devices: number, triggerOrgId: string) {
  const movedDevice = orgs.length >= 2 && devices < 2;
  return { limitedToOrgId: orgs.length >= 2 && !movedDevice ? null : triggerOrgId, movedDevice };
}

/** The §8.3 thresholds over counts, judged only for the rules the trigger names. Pure. */
export function decideOwnFleetHold(trigger: StoredOutcome, orgId: string, counts: Counts, now: Date): OwnFleetHoldDecision | null {
  const base = { damagedDevices: counts.damaged, failedDevices: counts.failed };
  if (trigger.outcome === 'missing' && counts.damaged >= 1) {
    const days = counts.damaged >= 2 ? OWN_FLEET_HOLD.manyDevicesDays : OWN_FLEET_HOLD.oneDeviceDays;
    return { reasonCode: 'removes_app', expiresAt: new Date(now.getTime() + days * DAY_MS), ...base, ...reachOf(counts.damagedOrgs, counts.damaged, orgId) };
  }
  if (
    isVersionFault(trigger.failureClass)
    && counts.failed >= OWN_FLEET_HOLD.failureMinDevices
    && counts.attempted > 0
    && counts.failed / counts.attempted >= OWN_FLEET_HOLD.failureMinRate
  ) {
    return { reasonCode: 'fails_to_install', expiresAt: new Date(now.getTime() + OWN_FLEET_HOLD.failureHoldDays * DAY_MS), ...base, ...reachOf(counts.failedOrgs, counts.failed, orgId) };
  }
  return null;
}

/** Judges the partner's evidence for one package version. Reads only; runs in system scope. */
export async function evaluateOwnFleetHold(input: OwnFleetHoldInput): Promise<OwnFleetHoldDecision | null> {
  const now = input.now ?? new Date();
  return runWithSystemDbAccess(async () => decideOwnFleetHold(input.trigger, input.orgId, await countEvidence(input, now), now));
}

type ExistingHold = {
  id: string;
  state: 'held' | 'released';
  origin: 'auto' | 'manual';
  reason_code: HoldReasonCode;
  expires_at: Date | string | null;
  limited_to_org_id: string | null;
};

type WrittenHold = {
  id: string;
  source: ProviderKey['provider'];
  package_id: string;
  version: string;
  reason_code: HoldReasonCode;
  expires_at: Date | string | null;
  damaged_devices: number;
  failed_devices: number;
  limited_to_org_id: string | null;
};

type Applied = { result: OwnFleetHoldResult; hold: WrittenHold | null };

const toDate = (value: Date | string | null): Date | null =>
  value === null ? null : value instanceof Date ? value : new Date(value);

/** Evaluate and upsert inside one system transaction. Returns what changed. */
async function evaluateAndWrite(input: OwnFleetHoldInput, now: Date): Promise<Applied> {
  return runWithSystemDbAccess(async () => {
    const lockKey = `${ADVISORY_LOCK_NAMESPACE}|${input.partnerId}|${providerKeyString(input.key)}|${input.version.toLowerCase()}`;
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

    const decision = decideOwnFleetHold(input.trigger, input.orgId, await countEvidence(input, now), now);
    if (!decision) return { result: 'none', hold: null };

    const [existing] = [...await db.execute<ExistingHold>(sql`
      SELECT id, state, origin, reason_code, expires_at, limited_to_org_id
      FROM patch_version_holds
      WHERE partner_id = ${input.partnerId}::uuid
        AND source = ${input.key.provider}
        AND lower(package_id) = lower(${input.key.packageId})
        AND lower(version) = lower(${input.version})
      FOR UPDATE
    `)];

    if (!existing) {
      const [inserted] = [...await db.execute<WrittenHold>(sql`
        INSERT INTO patch_version_holds
          (partner_id, source, package_id, version, state, origin, reason_code, damaged_devices, failed_devices, expires_at, limited_to_org_id)
        VALUES (${input.partnerId}::uuid, ${input.key.provider}, ${input.key.packageId}, ${input.version}, 'held', 'auto',
                ${decision.reasonCode}, ${decision.damagedDevices}, ${decision.failedDevices},
                ${decision.expiresAt.toISOString()}::timestamptz, ${decision.limitedToOrgId}::uuid)
        ON CONFLICT (partner_id, source, lower(package_id), lower(version)) DO NOTHING
        RETURNING id, source, package_id, version, reason_code, expires_at, damaged_devices, failed_devices, limited_to_org_id
      `)];
      // A manual hold or release written between the read and the insert wins; it is left alone.
      return inserted ? { result: 'held', hold: inserted } : { result: 'none', hold: null };
    }

    // The partner released it, or a technician holds it (no expiry to extend): leave the row alone.
    const existingExpiry = toDate(existing.expires_at);
    if (existing.state !== 'held' || existing.origin !== 'auto' || existingExpiry === null) {
      return { result: 'none', hold: null };
    }

    const active = existingExpiry.getTime() > now.getTime();
    // While the hold is active, a `removes_app` reason is never downgraded.
    const reasonCode: HoldReasonCode = active && existing.reason_code === 'removes_app' ? 'removes_app' : decision.reasonCode;
    // One org alone does not keep a hold going that applies to every org.
    if (active && existing.limited_to_org_id === null && decision.limitedToOrgId !== null) return { result: 'none', hold: null };
    // An active hold keeps its reach or opens: a second org's evidence never moves it from the first.
    const limitedToOrgId = active && !decision.movedDevice && existing.limited_to_org_id !== decision.limitedToOrgId
      ? null : decision.limitedToOrgId;
    const [updated] = [...await db.execute<WrittenHold>(sql`
      UPDATE patch_version_holds
      SET reason_code = ${reasonCode},
          expires_at = GREATEST(expires_at, ${decision.expiresAt.toISOString()}::timestamptz),
          damaged_devices = ${decision.damagedDevices},
          failed_devices = ${decision.failedDevices},
          limited_to_org_id = ${limitedToOrgId}::uuid,
          updated_at = now()
      WHERE id = ${existing.id}::uuid AND state = 'held' AND origin = 'auto'
      RETURNING id, source, package_id, version, reason_code, expires_at, damaged_devices, failed_devices, limited_to_org_id
    `)];
    if (!updated) return { result: 'none', hold: null };
    if (!active) return { result: 'held', hold: updated };
    return { result: existing.limited_to_org_id !== null && limitedToOrgId === null ? 'opened' : 'extended', hold: updated };
  });
}

/** Tell the partner's partner-wide technicians, once per hold and once more when it opens to every org. */
async function notifyHeld(partnerId: string, hold: WrittenHold): Promise<void> {
  const recipients = await resolvePartnerUsersWithPermission(partnerId, PERMISSIONS.DEVICES_WRITE);
  if (recipients.length === 0) {
    console.warn('[patchHolds] a version was held automatically but the partner has nobody to notify', {
      partnerId, packageId: hold.package_id, version: hold.version,
    });
    return;
  }
  const expiresAt = toDate(hold.expires_at);
  const until = expiresAt ? expiresAt.toISOString().slice(0, 10) : 'release';
  const why = hold.reason_code === 'removes_app'
    ? `removed the app on ${hold.damaged_devices} of your devices`
    : `failed to install on ${hold.failed_devices} of your devices`;
  const orgName = hold.limited_to_org_id === null ? null : await runWithSystemDbAccess(async () => {
    const [org] = await db.select({ name: organizations.name }).from(organizations)
      .where(eq(organizations.id, hold.limited_to_org_id!)).limit(1);
    return org?.name ?? 'one organization';
  });
  const title = `Version held: ${hold.package_id} ${hold.version}`.slice(0, 255);
  const reach = orgName === null
    ? 'for all your organizations'
    : `for ${orgName} only, where it was reported. It is held for all your organizations if a second one reports it, or if you hold it yourself`;
  const message = `${hold.package_id} ${hold.version} ${why}. Breeze will not install this version until ${until}, `
    + `${reach}. You can release it. Update rings with "hold versions that are failing" switched off still install it.`;
  // The hold's key, plus the expiry this hold was raised with: a retry of the same hold notifies no
  // one twice, while the same version held again after it expired is a new notice.
  const holdKey = `${partnerId}:${providerKeyString({ provider: hold.source, packageId: hold.package_id })}:${hold.version.toLowerCase()}`;
  const dedupeKey = `patch.version_held:${holdKey}:${expiresAt ? expiresAt.toISOString() : 'none'}`
    + (hold.limited_to_org_id === null ? '' : `:${hold.limited_to_org_id}`);
  // A null org: only partner-wide users receive it, also when the hold is limited to one org.
  // One transaction per recipient, so a failure for one never costs the others their notice.
  for (const userId of recipients) {
    try {
      await runWithSystemDbAccess(() => createNotification({
        userId,
        orgId: null,
        type: 'system',
        priority: 'high',
        title,
        message,
        link: '/patches#held-versions',
        metadata: {
          event: 'patch.version_held',
          partnerId,
          provider: hold.source,
          packageId: hold.package_id,
          version: hold.version,
          origin: 'auto',
          reasonCode: hold.reason_code,
          expiresAt: expiresAt ? expiresAt.toISOString() : null,
          damagedDevices: hold.damaged_devices,
          failedDevices: hold.failed_devices,
          limitedToOrgId: hold.limited_to_org_id,
        },
        dedupeKey,
      }));
    } catch (err) {
      console.error('[patchHolds] notifying a technician of an automatic hold failed; the hold stands', {
        partnerId, userId, holdId: hold.id, packageId: hold.package_id, version: hold.version, error: err,
      });
      report(err, 'notify', { partnerId, holdId: hold.id });
    }
  }
}

/**
 * Evaluates, then upserts with `origin = 'auto'`. On `held` (a new hold, or one raised again after it
 * expired) and on `opened` (now for every org), publishes `patch.version_held` and notifies; an extension does neither, including one
 * that raises an active `fails_to_install` hold to `removes_app` (the version is already held). The
 * event and the notice go out after the hold's transaction has committed; a failure in either is
 * reported, never undoes or fails the hold, and is not retried (the next evaluation is an extension).
 */
export async function applyOwnFleetHold(input: OwnFleetHoldInput): Promise<OwnFleetHoldResult> {
  const now = input.now ?? new Date();
  const { result, hold } = await evaluateAndWrite(input, now);
  if ((result !== 'held' && result !== 'opened') || !hold) return result;
  schedulePatchComplianceMarks({ kind: 'version-hold', partnerId: input.partnerId, key: input.key });

  await publishVersionHoldEvent('held', {
    partnerId: input.partnerId,
    provider: hold.source,
    packageId: hold.package_id,
    version: hold.version,
    origin: 'auto',
    reasonCode: hold.reason_code,
    expiresAt: toDate(hold.expires_at),
    limitedToOrgId: hold.limited_to_org_id,
    actorUserId: null,
  });
  try {
    await notifyHeld(input.partnerId, hold);
  } catch (err) {
    // Resolving the recipients failed. The hold stands, and a later evaluation of it is an extension,
    // which notifies no one: this notice is not retried.
    console.error('[patchHolds] notifying an automatic hold failed; the hold stands', {
      partnerId: input.partnerId, holdId: hold.id, packageId: hold.package_id, version: hold.version,
      reasonCode: hold.reason_code, error: err,
    });
    report(err, 'notify', { partnerId: input.partnerId, holdId: hold.id });
  }
  return result;
}

/** Different versions this device reported in the last day for each rule, the rows just stored included. */
async function versionsRaisedToday(deviceId: string): Promise<{ missing: number; failed: number }> {
  const versionFault = sql.join(VERSION_FAULT_FAILURE_CLASSES.map((c) => sql`${c}`), sql`, `);
  const version = sql`(o.source, lower(o.package_id), lower(o.acted_version))`;
  const [row] = [...await db.execute<{ missing: number | string; failed: number | string }>(sql`
    SELECT count(DISTINCT ${version}) FILTER (WHERE o.outcome = 'missing') AS missing,
           count(DISTINCT ${version}) FILTER (WHERE o.outcome <> 'missing') AS failed
    FROM patch_install_outcomes o
    WHERE o.device_id = ${deviceId}::uuid
      AND o.kind = 'install'
      AND o.bound
      AND o.acted_version IS NOT NULL
      AND (o.outcome = 'missing' OR o.failure_class IN (${versionFault}))
      AND o.created_at >= now() - interval '1 day'
  `)];
  return { missing: Number(row?.missing ?? 0), failed: Number(row?.failed ?? 0) };
}

/**
 * The after-commit entry point: one evaluation per package version among `outcomes` that trigger
 * one. Never throws; a failure is reported per version, and the result it came from is already
 * stored. Returns each evaluation's result, in order (empty when nothing triggered).
 */
export async function holdFromOwnFleetOutcomes(input: {
  orgId: string;
  deviceId: string;
  outcomes: readonly StoredOutcome[];
}): Promise<OwnFleetHoldResult[]> {
  const triggers = new Map<string, StoredOutcome>();
  for (const o of input.outcomes) {
    if (!isOwnFleetTrigger(o)) continue;
    // The tables accept only validated versions; anything else cannot be held.
    if (!providerVersionSchema.safeParse(o.actedVersion).success) continue;
    const k = `${providerKeyString(o.key)}|${o.actedVersion!.toLowerCase()}`;
    const seen = triggers.get(k);
    // One evaluation per version: a `missing` trigger judges more than a failure does.
    if (!seen || (seen.outcome !== 'missing' && o.outcome === 'missing')) triggers.set(k, o);
  }
  if (triggers.size === 0) return [];

  let partnerId: string | null;
  try {
    partnerId = await runWithSystemDbAccess(async () => {
      const today = await versionsRaisedToday(input.deviceId);
      for (const [k, trigger] of triggers) {
        const raised = trigger.outcome === 'missing' ? today.missing : today.failed;
        if (raised > OWN_FLEET_HOLD.maxVersionsPerDevicePerDay) triggers.delete(k);
      }
      if (triggers.size === 0) {
        console.warn('[patchHolds] a device reported more bad versions in a day than one device may raise; not evaluated', {
          orgId: input.orgId, deviceId: input.deviceId, ...today,
        });
        return null;
      }
      const [org] = await db.select({ partnerId: organizations.partnerId }).from(organizations)
        .where(eq(organizations.id, input.orgId)).limit(1);
      return org?.partnerId ?? null;
    });
  } catch (err) {
    console.error('[patchHolds] resolving the partner for an own-fleet evaluation failed', { orgId: input.orgId, error: err });
    report(err, 'resolve-partner', { orgId: input.orgId });
    return [];
  }
  if (!partnerId) return [];

  const results: OwnFleetHoldResult[] = [];
  for (const trigger of triggers.values()) {
    try {
      results.push(await applyOwnFleetHold({ partnerId, orgId: input.orgId, key: trigger.key, version: trigger.actedVersion!, trigger }));
    } catch (err) {
      console.error('[patchHolds] own-fleet hold evaluation failed; the result is recorded without it', {
        orgId: input.orgId, partnerId, provider: trigger.key.provider, packageId: trigger.key.packageId,
        version: trigger.actedVersion, outcome: trigger.outcome, failureClass: trigger.failureClass, error: err,
      });
      report(err, 'evaluate', { orgId: input.orgId, partnerId });
    }
  }
  return results;
}
