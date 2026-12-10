import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { zValidator } from '../../lib/validation';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  devices,
  enrollmentKeys,
  organizations,
  partners,
  supportSessions,
} from '../../db/schema';
import { collectAgentCredentialHashes } from '../../services/agentCredentialHashes';
import { getActiveOrgTenant } from '../../services/tenantStatus';
import { writeAuditEvent } from '../../services/auditEvents';
import { recordAggregatedRefusal } from '../../services/refusalAuditAggregator';
import { hashEnrollmentKeyCandidates, hashEnrollmentSecret } from '../../services/enrollmentKeySecurity';
import { getTrustedClientIp, rateLimitIpKey } from '../../services/clientIp';
import { getRedis } from '../../services/redis';
import { rateLimiter } from '../../services/rate-limit';
import { invalidateOrgDeviceCount } from '../../services/agentOrgRateLimit';
import { enrollSchema } from './schemas';
import { issueMtlsCertForDevice } from './helpers';
import {
  collidingDeviceColumns,
  findAuthenticatedCollider,
  freshDeviceValues,
  getProvidedExistingDeviceToken,
  mintEnrollmentCredentials,
  reenrollDeviceSet,
  timingSafeStringEqual,
  withheldReenrollmentRole,
  writeEnrollmentInventory,
} from './enrollmentDeviceWrite';
import { recordWithheldAgentReportedRole } from '../../services/agentReportedDeviceRole';
import { hasDeployKeyPrefix } from '../../services/deployKeys/keyFormat';
import { buildEnrollmentResponseBody } from './enrollmentResponse';
import { recordAgentEnrollment } from '../../services/anomalyMetrics';
import { queueWarrantySyncForDevice } from '../../services/warrantyWorker';
import { dispatchHook } from '../../services/partnerHooks';
import { matchDeploymentInviteOnEnrollment } from '../../modules/mcpInvites/matchInviteOnEnrollment';
import {
  getActiveTrustKeyset,
  getActiveManifestKeyDelegations,
  type ManifestTrustKey,
  type ManifestKeyDelegation,
} from '../../services/manifestSigning';
import { captureException } from '../../services/sentry';
import { detectReinstallCandidates } from '../../services/reinstallCandidates';
import { publishEvent } from '../../services/eventBus';
import {
  disconnectAgentCredentialGeneration,
  publishAgentCredentialRevocation,
} from '../agentWs';
import {
  raiseDeviceIdentityCollisionAlert,
  type DeviceIdentityCollisionAlertInput,
} from '../../services/deviceIdentityCollisionAlert';
import { partnerTrustMode } from '../../config/partnerTrustMode';
import { getEnrollmentRateLimit } from '../../config/enrollmentRateLimit';
import { evaluateCapability, trustDenyBody, unresolvedPartnerDecision } from '../../services/partnerTrust';
import { enqueueIpClassify } from '../../services/ipClassify';
import { requestDeviceGroupReevaluation } from '../../jobs/deviceGroupJobs';
import {
  admitPartnerDeviceCapacity,
  PartnerDeviceCapacityError,
} from '../../services/partnerDeviceCapacity';
import { applyOrgDefaultDeviceGroup } from '../../services/enrollmentDefaultGroup';
import { lockPartnerExportOrg } from '../../db/partnerExportLock';
import { isTransientLockError, pgErrorCode, retryOnTransientLockError } from '../../utils/pgErrors';

/** Seconds an agent is told to wait after the device write lost every lock race. */
const ENROLLMENT_CONTENDED_RETRY_AFTER_SECONDS = 2;

export const enrollmentRoutes = new Hono();

function getProvidedEnrollmentSecret(c: any, data: { enrollmentSecret?: string }): string {
  return (data.enrollmentSecret ?? c.req.header('x-agent-enrollment-secret') ?? '').trim();
}

export function getGlobalEnrollmentSecret(): string | null {
  const configuredSecret = process.env.AGENT_ENROLLMENT_SECRET?.trim() ?? '';
  return configuredSecret.length > 0 ? configuredSecret : null;
}

enrollmentRoutes.post('/enroll', zValidator('json', enrollSchema), async (c) => {
  const data = c.req.valid('json');
  const clientIp = getTrustedClientIp(c, 'unknown');
  // 'unknown' is the rate-limiter fallback, not a real address — store NULL.
  const enrollmentIp = clientIp === 'unknown' ? null : clientIp;
  // Per-source-IP, operator-tunable (AGENT_ENROLL_RATE_LIMIT, #7472). This runs
  // before any credential check, so rejected attempts deliberately still count
  // (no refundOnReject): a client hammering through 429s stays throttled.
  const { limit: enrollLimit, windowSeconds: enrollWindowSeconds } = getEnrollmentRateLimit();
  const rateCheck = await rateLimiter(
    getRedis(),
    `agent-enroll:${rateLimitIpKey(clientIp)}`,
    enrollLimit,
    enrollWindowSeconds
  );
  if (!rateCheck.allowed) {
    recordAgentEnrollment('denied');
    c.header('Retry-After', String(Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000)));
    // Counted per source and written once per interval
    // (services/refusalAuditAggregator.ts): a refused request costs no
    // database write.
    recordAggregatedRefusal(c, {
      action: 'agent.enroll',
      reason: 'rate_limit',
      resourceType: 'device',
      errorMessage: 'Agent enrollment rate limit exceeded',
      sample: { hostname: data.hostname },
    });
    return c.json({ error: 'Enrollment rate limit exceeded' }, 429);
  }

  // #8318 wave D-1 — a holding-area deploy key (`bdk_` prefix) takes its own
  // branch (routes/agents/enrollmentDeployKey.ts) BEFORE any org-key lookup:
  // the device is parked in its partner's hidden holding org and nothing
  // more. Owner decision (2026-11-27, review of wave D-1): a deploy key SKIPS
  // the enrollment-secret gate below (per-key secret, AGENT_ENROLLMENT_SECRET
  // and the production "no secret configured" 403). The key lives in an image treated as public
  // (spec §10.5), so a global secret would leak with it and a per-key secret
  // would add nothing; the controls sit after parking instead (source CIDRs,
  // per-key and per-partner rate buckets and caps, eligibility, and a human
  // assigning the device). Loaded on demand so the org-key path below, and
  // the suites that mock its dependencies, are untouched.
  if (hasDeployKeyPrefix(data.enrollmentKey)) {
    const { enrollWithDeployKey } = await import('./enrollmentDeployKey');
    return enrollWithDeployKey(c, data, { enrollmentIp });
  }

  // Try the primary pepper first, then any legacy fallback peppers (APP_ENCRYPTION_KEY,
  // JWT_SECRET, etc.) so keys hashed before ENROLLMENT_KEY_PEPPER was mandatory still match.
  const enrollmentKeyCandidates = hashEnrollmentKeyCandidates(data.enrollmentKey);

  // #1105: the callback below returns either an early-exit Response (error
  // paths) or the success-path data needed to build the response. The
  // warranty-sync enqueue (Redis round-trip) must NOT fire while the
  // withSystemDbAccessContext transaction is still open — it now runs after
  // this block resolves and the pooled connection is released, mirroring
  // reliabilityWorker.ts's processScanOrgs (#2640).
  const enrollmentOutcome = await withSystemDbAccessContext(async (): Promise<
    | Response
      | {
        deviceId: string;
        replacedAgentId?: string;
        replacedCredentialHashes?: string[];
        collision?: DeviceIdentityCollisionAlertInput;
        enrolledEvent: { orgId: string; siteId: string; payload: Record<string, unknown> };
        responseBody: Record<string, unknown>;
      }
  > => {
    // Re-validated in the UPDATE WHERE below to close the TOCTOU window between
    // this initial lookup and the usage_count bump. The expiry is compared with
    // clock_timestamp(), not now(): now() is this transaction's start, and a
    // suspension that expires the key after the enrollment began stamps a
    // later time, which now() would still accept.
    const validEnrollmentKeyConditions = [
      inArray(enrollmentKeys.key, enrollmentKeyCandidates),
      sql`(${enrollmentKeys.expiresAt} IS NULL OR ${enrollmentKeys.expiresAt} > (clock_timestamp() AT TIME ZONE 'UTC'))`,
      sql`(${enrollmentKeys.maxUsage} IS NULL OR ${enrollmentKeys.usageCount} < ${enrollmentKeys.maxUsage})`,
    ] as const;

    // Step 1: look up by hash ONLY, so we can tell the admin *why* the key
    // was rejected instead of conflating three distinct failure modes into
    // one opaque "Invalid or expired enrollment key" string.
    const [matchingKey] = await db
      .select({
        id: enrollmentKeys.id,
        orgId: enrollmentKeys.orgId,
        siteId: enrollmentKeys.siteId,
        keySecretHash: enrollmentKeys.keySecretHash,
        expiresAt: enrollmentKeys.expiresAt,
        maxUsage: enrollmentKeys.maxUsage,
        usageCount: enrollmentKeys.usageCount,
        // Set only on the single-use child keys minted by POST /support/redeem;
        // NULL on every ordinary key. Drives the whole Quick Support branch below.
        supportSessionId: enrollmentKeys.supportSessionId,
      })
      .from(enrollmentKeys)
      .where(inArray(enrollmentKeys.key, enrollmentKeyCandidates))
      .limit(1);

    if (!matchingKey) {
      // No tenant is known yet: aggregated like the limiter refusal above, so
      // a stream of guessed keys is one audit row per source and interval.
      recordAggregatedRefusal(c, {
        action: 'agent.enroll',
        reason: 'enrollment_key_not_found',
        resourceType: 'device',
        errorMessage: 'Enrollment key not recognized',
        sample: { hostname: data.hostname },
      });
      return c.json({
        error: 'Enrollment key not recognized',
        reason: 'enrollment_key_not_found',
      }, 401);
    }

    // Quick Support enrollments ride the same key path as everything else, but
    // mint an EPHEMERAL device: excluded from the partner licence count, never
    // adopted by a hostname collision, and linked back to its session below.
    const isSupportEnrollment = !!matchingKey.supportSessionId;

    // Step 2: the row exists — now tell the admin precisely which invariant
    // it's violating. Both branches stay on 401 for backwards compatibility
    // with older agents that don't parse `reason`.
    if (matchingKey.expiresAt && new Date(matchingKey.expiresAt) <= new Date()) {
      writeAuditEvent(c, {
        orgId: matchingKey.orgId,
        actorType: 'system',
        action: 'agent.enroll',
        resourceType: 'device',
        resourceName: data.hostname,
        details: { reason: 'enrollment_key_expired', keyId: matchingKey.id },
        result: 'denied',
        errorMessage: 'Enrollment key has expired',
      });
      return c.json({
        error: 'Enrollment key has expired — regenerate the key or installer link and retry',
        reason: 'enrollment_key_expired',
      }, 401);
    }

    if (matchingKey.maxUsage !== null && matchingKey.usageCount >= matchingKey.maxUsage) {
      writeAuditEvent(c, {
        orgId: matchingKey.orgId,
        actorType: 'system',
        action: 'agent.enroll',
        resourceType: 'device',
        resourceName: data.hostname,
        details: { reason: 'enrollment_key_exhausted', keyId: matchingKey.id },
        result: 'denied',
        errorMessage: 'Enrollment key usage exhausted',
      });
      return c.json({
        error: 'Enrollment key has reached its maximum usage count — regenerate a fresh key or installer link',
        reason: 'enrollment_key_exhausted',
      }, 401);
    }

    const providedSecret = getProvidedEnrollmentSecret(c, data);
    const configuredSecret = getGlobalEnrollmentSecret();

    if (matchingKey.keySecretHash) {
      if (!providedSecret) {
        writeAuditEvent(c, {
          orgId: matchingKey.orgId,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceName: data.hostname,
          details: { reason: 'missing_enrollment_secret', keyId: matchingKey.id },
          result: 'denied',
          errorMessage: 'Enrollment secret required',
        });
        recordAgentEnrollment('error');
        return c.json({ error: 'Enrollment secret required' }, 403);
      }

      const providedSecretHash = hashEnrollmentSecret(providedSecret);
      if (!timingSafeStringEqual(providedSecretHash, matchingKey.keySecretHash)) {
        writeAuditEvent(c, {
          orgId: matchingKey.orgId,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceName: data.hostname,
          details: { reason: 'invalid_enrollment_secret', keyId: matchingKey.id },
          result: 'denied',
          errorMessage: 'Invalid enrollment secret',
        });
        recordAgentEnrollment('error');
        return c.json({ error: 'Invalid enrollment secret' }, 403);
      }
    } else if (configuredSecret) {
      if (!providedSecret) {
        writeAuditEvent(c, {
          orgId: matchingKey.orgId,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceName: data.hostname,
          details: { reason: 'missing_enrollment_secret', keyId: matchingKey.id },
          result: 'denied',
          errorMessage: 'Enrollment secret required',
        });
        recordAgentEnrollment('error');
        return c.json({ error: 'Enrollment secret required' }, 403);
      }

      if (!timingSafeStringEqual(hashEnrollmentSecret(providedSecret), hashEnrollmentSecret(configuredSecret))) {
        writeAuditEvent(c, {
          orgId: matchingKey.orgId,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceName: data.hostname,
          details: { reason: 'invalid_enrollment_secret', keyId: matchingKey.id },
          result: 'denied',
          errorMessage: 'Invalid enrollment secret',
        });
        recordAgentEnrollment('error');
        return c.json({ error: 'Invalid enrollment secret' }, 403);
      }
    } else if (process.env.NODE_ENV === 'production') {
      // In production, require at least one form of enrollment secret (global
      // or per-key) to prevent open enrollment if AGENT_ENROLLMENT_SECRET is
      // accidentally omitted from the deployment.
      //
      // ENROLLMENT_SECRET_ENFORCEMENT_MODE controls behavior when no secret is
      // configured: 'enforce' (default) blocks the request; 'warn' lets it
      // through but emits a loud warning. The 'warn' mode exists for the first
      // release after this gate was introduced — operators who upgraded without
      // setting AGENT_ENROLLMENT_SECRET would otherwise be unable to enroll any
      // new devices until they redeploy with the env var set.
      const mode = (process.env.ENROLLMENT_SECRET_ENFORCEMENT_MODE ?? 'enforce').trim().toLowerCase();
      if (mode === 'warn') {
        console.error(
          '[enrollment] WARNING: Production enrollment proceeding WITHOUT enrollment secret. ' +
          'Set AGENT_ENROLLMENT_SECRET (or per-key secrets) and remove ENROLLMENT_SECRET_ENFORCEMENT_MODE=warn.'
        );
        writeAuditEvent(c, {
          orgId: null,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceName: data.hostname,
          details: { reason: 'no_enrollment_secret_configured', enforcementMode: 'warn' },
          result: 'success',
        });
      } else {
        console.error(
          '[enrollment] Production enrollment blocked: neither AGENT_ENROLLMENT_SECRET nor per-key secret is configured'
        );
        writeAuditEvent(c, {
          orgId: null,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceName: data.hostname,
          details: { reason: 'no_enrollment_secret_configured' },
          result: 'denied',
          errorMessage: 'Enrollment secret required in production',
        });
        recordAgentEnrollment('error');
        return c.json({ error: 'Enrollment secret required' }, 403);
      }
    }

    // Step 3 (Quick Support only): the child key is single-use and short-lived,
    // but the SESSION is the real authority — a technician who ends a session,
    // or a hard-expiry reaper run, must invalidate a key that was redeemed
    // moments earlier and never used. Checked AFTER the secret verification so
    // a caller holding only the key cannot probe session state.
    //
    // The response is byte-for-byte the ordinary expired-key rejection: the end
    // user is an anonymous stranger and nothing here should confirm that a
    // support session ever existed. The audit row carries the real reason.
    if (isSupportEnrollment) {
      const [session] = await db
        .select({
          status: supportSessions.status,
          hardExpiresAt: supportSessions.hardExpiresAt,
        })
        .from(supportSessions)
        .where(eq(supportSessions.id, matchingKey.supportSessionId!))
        .limit(1);

      const supportNow = new Date();
      if (!session || session.status !== 'claimed' || new Date(session.hardExpiresAt) < supportNow) {
        writeAuditEvent(c, {
          orgId: matchingKey.orgId,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceName: data.hostname,
          details: {
            reason: 'support_session_not_claimable',
            keyId: matchingKey.id,
            supportSessionId: matchingKey.supportSessionId,
            sessionStatus: session?.status ?? null,
          },
          result: 'denied',
          errorMessage: 'Quick Support session is not claimable',
        });
        recordAgentEnrollment('error');
        return c.json({
          error: 'Enrollment key has expired — regenerate the key or installer link and retry',
          reason: 'enrollment_key_expired',
        }, 401);
      }
    }

    if (!matchingKey.siteId) {
      throw new HTTPException(400, { message: 'Enrollment key must be associated with a site' });
    }

    // The enrollment key is NOT consumed here — only validated. The actual
    // usage_count bump happens inside the transaction below, *after* the
    // device INSERT/UPDATE succeeds. Issue #946: previously, the increment
    // ran before the device write, so any post-validation failure
    // (hostname collision, device limit, etc.) silently burned a single-
    // use key without ever creating a device.
    const key = {
      id: matchingKey.id,
      orgId: matchingKey.orgId,
      siteId: matchingKey.siteId,
    };

    const siteId = key.siteId!; // non-null asserted: matchingKey.siteId guard above

    // Tenant-status gate (finding: enrollment ignored tenant lifecycle). A
    // still-valid enrollment key for a suspended/churned/soft-deleted org or
    // partner must NOT mint fresh full-capability agent tokens — that path let
    // a suspended-for-abuse tenant re-establish a fleet the uninstall sweep
    // tore down. getActiveOrgTenant cascades org -> partner status. We call it
    // directly (uncached) rather than isAgentTenantActive: enrollment is rare,
    // so the authoritative check is worth it and avoids any stale-positive
    // window from the agent hot-path cache.
    if (!(await getActiveOrgTenant(key.orgId))) {
      writeAuditEvent(c, {
        orgId: key.orgId,
        actorType: 'system',
        action: 'agent.enroll',
        resourceType: 'device',
        resourceName: data.hostname,
        details: { reason: 'tenant_inactive', enrollmentKeyId: key.id },
        result: 'denied',
        errorMessage: 'Enrollment tenant is not active',
      });
      return c.json({ error: 'Enrollment tenant is not active', reason: 'tenant_inactive' }, 403);
    }

    // Resolve the owning partner from the already-authorized organization. The
    // shared admission primitive re-validates this mapping and re-reads the
    // limit under the partner lock inside the device transaction.
    let deviceLimitPartnerId: string | null = null;
    const [org] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, key.orgId))
      .limit(1);

    // Captured for the success-path anomaly counter (enrollment rate by partner).
    const enrollmentPartnerId = org?.partnerId ?? null;

    if (org) {
      deviceLimitPartnerId = org.partnerId;
    }

    const credentials = mintEnrollmentCredentials();
    const { agentId, apiKey, watchdogApiKey, helperApiKey } = credentials;

    // #2764: every colliding row, oldest first — not `.limit(1)`. Collisions
    // are no longer refused, so more than one row can legitimately share a
    // hostname and the audit trail must name all of them. Ordering makes the
    // selection deterministic (the old `.limit(1)` was not).
    const collidingDevices = await db
      .select(collidingDeviceColumns())
      .from(devices)
      .where(
        and(
          eq(devices.hostname, data.hostname),
          eq(devices.orgId, key.orgId),
          eq(devices.siteId, siteId),
          // Ephemeral Quick Support rows are never collision candidates. Every
          // session for the same machine lands in the same hidden per-partner
          // org under the same hostname, so without this filter the second
          // support run would take the re-enrollment-token branch, fail to
          // prove possession of the (already reaped) prior row's token, and
          // drag a dead session's device into the new one. Each session gets
          // its own fresh row instead.
          eq(devices.isEphemeral, false)
        )
      )
      .orderBy(devices.createdAt);

    const enrollNow = new Date();
    const presentedExistingDeviceToken = getProvidedExistingDeviceToken(c);
    // Match the presented credential against EVERY colliding row, not just the
    // first. With multiple rows sharing a hostname (only possible post-#2764),
    // checking one arbitrary row would fail to recognize the agent's own row
    // and mint yet another fresh row on every reinstall — an unbounded device-
    // row leak on the exact path this feature exists to make idempotent.
    // A suspended row can never authenticate (suspension binds its credential).
    const authenticatedDevice = findAuthenticatedCollider(collidingDevices, presentedExistingDeviceToken, enrollNow);

    // The row this enrollment is measured against: the one the agent proved
    // possession of, else the ONLINE collider (the live lookalike an operator
    // needs pointed at), else any LIVE collider, else the oldest.
    //
    // The "any live collider" rung is load-bearing. A decommissioned row is a
    // dead record an admin already retired; letting it win over a live sibling
    // would (a) route a plain collision into the #914 decom bypass — losing
    // the replacement linkage, the collision audit and the alert — and (b) if
    // that dead row also carried a probe suspension, resurrect the
    // `existing_decommissioned_row_has_suspended_token` 409 against a
    // perfectly healthy host, i.e. exactly the permanently-un-enrollable
    // failure this change exists to remove. Reachable in the field: a
    // collision mints row2, an operator then decommissions row1, and row2's
    // machine reinstalls. Decom-bypass therefore fires only when EVERY
    // collider is decommissioned.
    const existingDevice =
      authenticatedDevice ??
      collidingDevices.find((candidate) => candidate.status === 'online') ??
      collidingDevices.find((candidate) => candidate.status !== 'decommissioned') ??
      collidingDevices[0];

    // Containment can never be escaped by re-enrolling. When the agent proved
    // possession of a colliding row's credential, only THAT row's quarantine
    // status can block it; otherwise any quarantined collider blocks (strictly
    // at least as strict as the pre-#2764 single-row check).
    const quarantineBlocker = authenticatedDevice
      ? (authenticatedDevice.status === 'quarantined' ? authenticatedDevice : undefined)
      : collidingDevices.find((candidate) => candidate.status === 'quarantined');

    let existingDeviceAuthenticated = false;
    // Set true on the decom-bypass path so the transaction below renames
    // the old row's hostname (freeing the slot) and INSERTs a fresh device
    // row with a new id, instead of UPDATE-in-place on the prior id. See
    // issue #914 — without a fresh id, any holder of the org enrollment
    // key + secret + a known-decommissioned hostname could silently adopt
    // the prior device's audit history (agent_logs, alerts, etc.).
    let decomBypassFreshRow = false;
    // #2764 hostname-collision path: INSERT a fresh row exactly like the
    // decom bypass, but WITHOUT its hostname rename — the colliding rows now
    // coexist and no existing row is written at enrollment time.
    let collisionFreshRow = false;
    if (existingDevice) {
      // Containment guard: a quarantined device must NOT be able to clear its
      // own containment by re-enrolling. Even with a valid existing-device
      // token, re-enrollment must be refused — only the admin /approve endpoint
      // (mtls.ts POST /:id/approve) may clear quarantinedAt/quarantinedReason
      // and return the device to 'online'. Without this gate, the quarantined
      // row (or anyone holding its brz_ token — exactly what quarantine is
      // meant to contain) re-POSTs /enroll and the in-place UPDATE below flips
      // status back to 'online', resuming heartbeat/commands/remote-desktop
      // with no operator approval and leaving stale quarantinedAt/Reason
      // columns that mask the bypass in the UI.
      if (quarantineBlocker) {
        writeAuditEvent(c, {
          orgId: key.orgId,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceId: quarantineBlocker.id,
          resourceName: data.hostname,
          details: {
            reason: 'quarantined_device_reenroll_refused',
            siteId,
          },
          result: 'denied',
          errorMessage:
            'Re-enrollment refused: device is quarantined and awaiting administrator approval',
        });
        return c.json(
          {
            error:
              'Device is quarantined and awaiting administrator approval. Re-enrollment cannot clear quarantine; an administrator must approve the device.',
            reason: 'device_quarantined',
          },
          403,
        );
      }

      const tokenSuspended = !!existingDevice.agentTokenSuspendedAt;

      if (tokenSuspended) {
        // Suspension trumps decommission. Task 18 added a suspend-on-probe
        // mechanism; the maintainer's explicit intent (commit 2669ea43) is
        // that unsuspending is manual — "the reconnect-loop on a single
        // device is the desired ops alarm signal." An admin DELETE of a
        // probe-suspended device must NOT silently auto-restore the slot:
        // the operator has to clear `agent_token_suspended_at` deliberately
        // (SQL or future admin endpoint), which leaves an audit trail of
        // the "yes, I cleared a security suspension" decision. Without
        // this, the decom-bypass below would let the same hostname re-
        // enroll with fresh tokens after the suspend alarm fired.
        existingDeviceAuthenticated = false;
      } else if (existingDevice.status === 'decommissioned') {
        // Decommission-bypass: admin explicitly DELETE'd the device. The
        // prior agent's tokens are irrelevant; the slot is freed for fresh
        // enrollment. Per issue #914 we mint a NEW device.id rather than
        // re-using existingDevice.id — the old row keeps its FK-attached
        // audit history (agent_logs, alerts, deviceHardware/Network) and
        // is renamed below in-transaction to free the hostname for the
        // fresh INSERT. Re-enrollment still works (the case that #896
        // originally fixed), but the new agent does not silently inherit
        // the prior row's historical attribution.
        existingDeviceAuthenticated = true;
        decomBypassFreshRow = true;
        // Audit the admin-approved-replacement bypass for forensic
        // traceability. Re-enrollment onto a decommissioned slot is a
        // sensitive transition (new tokens issued) and must be traceable
        // independent of the success-path audit below. resourceId here is
        // the PRIOR device id; the success audit below will record the new
        // fresh id.
        writeAuditEvent(c, {
          orgId: key.orgId,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceId: existingDevice.id,
          resourceName: data.hostname,
          details: {
            reason: 'decommissioned_row_reenrolled_fresh_id',
            siteId,
            priorDeviceId: existingDevice.id,
          },
          result: 'success',
        });
      } else {
        // The presented credential was already matched against every
        // colliding row above; this row is authenticated iff it is the one
        // that matched.
        existingDeviceAuthenticated = authenticatedDevice?.id === existingDevice.id;
      }

      if (!existingDeviceAuthenticated) {
        if (tokenSuspended && existingDevice.status === 'decommissioned') {
          // UNCHANGED refusal — deliberate ops alarm. A probe-suspended token
          // on a decommissioned row means an operator must consciously clear
          // agent_token_suspended_at before that hostname re-enrolls.
          const reason = 'existing_decommissioned_row_has_suspended_token';
          writeAuditEvent(c, {
            orgId: key.orgId,
            actorType: 'system',
            action: 'agent.enroll',
            resourceType: 'device',
            resourceId: existingDevice.id,
            resourceName: data.hostname,
            details: {
              reason,
              siteId,
            },
            result: 'denied',
            errorMessage:
              'Re-enrollment refused: existing device is decommissioned but its agent token was suspended (cross-tenant probe alarm). Clear agent_token_suspended_at on the device row before re-enrolling.',
          });
          return c.json({
            error: 'Re-enrollment refused: existing device row is decommissioned and has a suspended agent token. An operator must clear the suspension flag before re-enrollment.',
            reason,
          }, 409);
        }

        // #2764: the former `hostname_collision_requires_existing_device_token`
        // 409 is GONE. A reimaged or reinstalled machine structurally cannot
        // hold the prior row's token, so the refusal made the host permanently
        // un-enrollable and rolled back the whole MSI install — while
        // preventing nothing, since the hostname is self-attested and an
        // attacker with a valid key can already enroll under any other name.
        //
        // Prevention is replaced by DETECTION: a fresh row linked back to the
        // row it may be replacing, an audit trail naming every collider, and
        // (when the collider is live) an operator alert. Deliberately NOT
        // done here: renaming, decommissioning, adopting or otherwise writing
        // the existing row. Staleness is not authorization, and hardware
        // identifiers are self-attested so they gate nothing.
        collisionFreshRow = true;
      }
    }

    // Both fresh-row paths take the INSERT branch below; only the decom
    // bypass additionally renames the row it replaces.
    const insertFreshRow = !existingDevice || decomBypassFreshRow || collisionFreshRow;
    const collisionReplacedDeviceId = collisionFreshRow && existingDevice ? existingDevice.id : null;

    // Pre-#914 a top-level auto-restore UPDATE flipped a decommissioned
    // existingDevice back to status='offline' before the in-transaction
    // re-enroll UPDATE. With #914 the decom path INSERTs a fresh row
    // (the old row stays decommissioned), and the non-decom branches
    // never reach this point with status='decommissioned' — so that
    // top-level UPDATE is now unreachable and has been removed.
    //
    // #946: in-transaction sentinel used to translate "enrollment-key
    // claim lost the TOCTOU race" into the 401 enrollment_key_race_lost
    // response after rolling back the device INSERT. Any other throw in
    // the transaction propagates normally (HTTPException for device-limit,
    // generic 500 for unexpected failures).
    const ENROLLMENT_KEY_RACE_LOST = Symbol('enrollment_key_race_lost');
    let device;
    try {
      // #9521: a lost lock race (deadlock, or the admission's lock_timeout)
      // re-runs the device transaction, logged at WARN per attempt. Bounded,
      // and idempotent: this transaction is a savepoint inside the enrollment
      // context, so a failed attempt rolls back its device row and key claim
      // and leaves the context usable. The agent id and credentials above are
      // minted once and reused by every attempt. Each attempt re-runs the
      // admission and trust gates; in trust shadow mode a retried attempt can
      // write the gate's shadow-denial audit row again.
      device = await retryOnTransientLockError('enrollment', () => db.transaction(async (tx) => {
      if (insertFreshRow && !isSupportEnrollment) {
        if (!deviceLimitPartnerId) {
          throw new PartnerDeviceCapacityError(
            'PARTNER_NOT_FOUND',
            'Enrollment organization has no owning partner',
          );
        }
        const admission = await admitPartnerDeviceCapacity(tx, {
          orgId: key.orgId,
          expectedPartnerId: deviceLimitPartnerId,
        });
        if (!admission.allowed) {
          dispatchHook('device-limit', deviceLimitPartnerId, {
            currentDevices: admission.activeCount,
            maxDevices: admission.maxDevices,
          }).catch((err) => {
            console.error('[Enrollment] Failed to dispatch device-limit hook:', err instanceof Error ? err.message : err);
          });
          writeAuditEvent(c, {
            orgId: key.orgId,
            actorType: 'system',
            action: 'agent.enroll',
            resourceType: 'device',
            resourceName: data.hostname,
            details: {
              reason: 'device_limit_reached',
              enrollmentKeyId: key.id,
              partnerId: deviceLimitPartnerId,
              currentDevices: admission.activeCount,
              maxDevices: admission.maxDevices,
            },
            result: 'denied',
            errorMessage: 'Partner device limit reached',
          });
          recordAgentEnrollment('error', deviceLimitPartnerId);
          throw new HTTPException(403, {
            message: JSON.stringify({
              error: 'Device limit reached',
              code: 'DEVICE_LIMIT_REACHED',
              currentDevices: admission.activeCount,
              maxDevices: admission.maxDevices,
            }),
          });
        }
      }

      if (partnerTrustMode() !== 'off' && deviceLimitPartnerId) {
        const [trustRow] = await tx
          .select({
            trustState: partners.trustState,
            probationEnrollments: partners.probationEnrollments,
          })
          .from(partners)
          .where(eq(partners.id, deviceLimitPartnerId))
          .for('update');

        if (!trustRow) {
          // The device-limit partner id couldn't be resolved to an actual
          // partner row (e.g. deleted between key resolution and this
          // locked read) — fail closed under enforce rather than silently
          // skipping the gate entirely.
          const decision = await unresolvedPartnerDecision('agent_enroll');
          if (!decision.allow) {
            writeAuditEvent(c, {
              orgId: key.orgId,
              action: 'agent.enroll',
              resourceType: 'device',
              result: 'denied',
              details: { reason: decision.reason },
            });
            throw new HTTPException(403, {
              message: JSON.stringify(trustDenyBody(decision, false)),
            });
          }
        } else if (trustRow.trustState !== 'trusted') {
          const decision = await evaluateCapability('agent_enroll', {
            partnerId: deviceLimitPartnerId,
            orgId: key.orgId,
            detail: { probationEnrollments: trustRow.probationEnrollments },
          });
          if (!decision.allow) {
            writeAuditEvent(c, {
              orgId: key.orgId,
              action: 'agent.enroll',
              resourceType: 'device',
              result: 'denied',
              details: { reason: decision.reason },
            });
            throw new HTTPException(403, {
              message: JSON.stringify(trustDenyBody(decision, false)),
            });
          }
          await tx
            .update(partners)
            .set({ probationEnrollments: sql`${partners.probationEnrollments} + 1` })
            .where(eq(partners.id, deviceLimitPartnerId));
        }
      }

      // #9521: the org's partner-export lock BEFORE the first devices write.
      // Left to the devices triggers, it was taken after the INSERT's row
      // trigger had already locked the site's topology_site_state row, while
      // a device that enrolled a moment earlier sends its first inventory with
      // the org lock held and then updates that same row: a deadlock under a
      // cold enrollment ramp. After the admission and trust gates on purpose:
      // they take partner row locks, which precede the org lock.
      await lockPartnerExportOrg(tx, key.orgId);

      // #914 decom-bypass: rename the prior decommissioned row's hostname
      // so the new INSERT can claim the original. There is no DB-level
      // unique constraint on hostname today (only the cursor-keyset index
      // devices_hostname_id_idx), but the application's existingDevice
      // lookup at the top of this handler filters by exact hostname — if
      // both rows kept the same hostname, the next re-enroll would race
      // on which row .limit(1) returns. The `.decom-<id8>` suffix is
      // collision-free in practice (8 hex chars = ~4B namespace) and
      // mirrors the SQL workaround documented in the #896 incident notes.
      if (decomBypassFreshRow && existingDevice) {
        // own-device-row-allowlisted: enroll-decom-bypass-rename
        await tx
          .update(devices)
          .set({
            hostname: `${data.hostname}.decom-${existingDevice.id.slice(0, 8)}`,
            updatedAt: new Date(),
          })
          .where(eq(devices.id, existingDevice.id));
      }

      let dev;
      if (!insertFreshRow && existingDevice) {
        // #8318 §6.4 (F3): the token was matched against `existingDevice`
        // without a lock, and this path is not on the agent auth context, so
        // the identity predicate is carried here: the row must still bear the
        // agent_id it was matched by. If a reattach confirm (or another
        // re-enroll) changed it in between, this matches 0 rows and the
        // enrollment is REFUSED below — never answered with a fresh row.
        // own-device-row-allowlisted: reenroll-matched-row-agent-id
        [dev] = await tx
          .update(devices)
          .set(reenrollDeviceSet({ data, credentials, enrollmentIp, existing: existingDevice }))
          .where(and(eq(devices.id, existingDevice.id), eq(devices.agentId, existingDevice.agentId)))
          .returning();
        if (!dev) {
          const message = 'The device row changed during re-enrollment; retry the enrollment';
          // Same shape as the sibling refusals in this transaction: audit +
          // metric, and the JSON body encoded in `message`, which the
          // handler's catch below renders (rolling the transaction back).
          writeAuditEvent(c, {
            orgId: key.orgId,
            actorType: 'system',
            action: 'agent.enroll',
            resourceType: 'device',
            resourceId: existingDevice.id,
            resourceName: data.hostname,
            details: {
              reason: 'reenrollment_conflict',
              enrollmentKeyId: key.id,
            },
            result: 'denied',
            errorMessage: message,
          });
          recordAgentEnrollment('error', enrollmentPartnerId);
          throw new HTTPException(409, {
            message: JSON.stringify({ error: message, code: 'reenrollment_conflict' }),
          });
        }
      } else {
        [dev] = await tx
          .insert(devices)
          .values({
            ...freshDeviceValues({ data, credentials, enrollmentIp, orgId: key.orgId, siteId }),
            isEphemeral: isSupportEnrollment,
            // #2764: forensic + UI linkage back to the row this enrollment may
            // be replacing. Set on the collision path only — the decom bypass
            // records its own linkage in the audit trail (#914).
            possibleReplacementOfDeviceId: collisionReplacedDeviceId,
            // #8318 §7.3: why and when (devices_possible_replacement_reason_chk
            // requires both exactly when the link is set). The partner-wide
            // hardware search may upgrade it after commit (reinstallCandidates).
            possibleReplacementReason: collisionReplacedDeviceId ? 'hostname' : null,
            possibleReplacementDetectedAt: collisionReplacedDeviceId ? new Date() : null,
            tags: []
          })
          .returning();
      }

      if (!dev) {
        throw new Error('Failed to create device');
      }

      // #9617: org "default device group" — fresh rows only (an in-place
      // re-enrollment keeps whatever groups the device already has). Never
      // throws; runs in a savepoint so it cannot abort this transaction.
      if (insertFreshRow && !isSupportEnrollment) {
        await applyOrgDefaultDeviceGroup(tx, { orgId: dev.orgId, deviceId: dev.id, siteId: dev.siteId });
      }

      // Quick Support: bind the session to the device it just enrolled. Inside
      // the SAME transaction as the device write so a rolled-back enrollment
      // can never leave a session pointing at a device row that does not exist.
      // The status='claimed' guard keeps a session the technician ended (or
      // the reaper expired) while the insert was in flight terminal rather
      // than revived by a late agent. Such a bind matches no row, and then the
      // whole enrollment is refused and rolled back: committed, the device
      // would be an ephemeral row with live credentials that no session links,
      // so no session end revokes it and no purge removes it. The session row
      // is locked by the bind (or by the end that beat it), so the end either
      // sees this device in its compare-and-set or this bind sees the end.
      if (isSupportEnrollment) {
        const bound = await tx
          .update(supportSessions)
          .set({ deviceId: dev.id })
          .where(
            and(
              eq(supportSessions.id, matchingKey.supportSessionId!),
              eq(supportSessions.status, 'claimed')
            )
          )
          .returning({ id: supportSessions.id });
        if (bound.length === 0) {
          writeAuditEvent(c, {
            orgId: matchingKey.orgId,
            actorType: 'system',
            action: 'agent.enroll',
            resourceType: 'device',
            resourceName: data.hostname,
            details: {
              reason: 'support_session_ended_during_enrollment',
              keyId: matchingKey.id,
              supportSessionId: matchingKey.supportSessionId,
            },
            result: 'denied',
            errorMessage: 'Quick Support session ended while the enrollment was in progress',
          });
          recordAgentEnrollment('error');
          // Same answer as the claim check above: nothing here confirms to an
          // anonymous caller that a support session existed.
          throw new HTTPException(401, {
            message: JSON.stringify({
              error: 'Enrollment key has expired — regenerate the key or installer link and retry',
              reason: 'enrollment_key_expired',
            }),
          });
        }
      }

      await writeEnrollmentInventory(tx, dev, data, { freshRow: insertFreshRow });

      // #946: consume the enrollment key ONLY after the device row has
      // been successfully written. We re-apply the validity conditions
      // (`expiresAt`/`maxUsage`) to preserve the TOCTOU protection that
      // the standalone pre-insert UPDATE used to provide. If a concurrent
      // claim drained the last slot between our initial lookup and this
      // point, the UPDATE affects 0 rows; we throw the sentinel and the
      // transaction rolls back — the device INSERT is undone and the
      // caller receives 401 enrollment_key_race_lost.
      const claimed = await tx
        .update(enrollmentKeys)
        .set({ usageCount: sql`${enrollmentKeys.usageCount} + 1` })
        .where(
          and(
            eq(enrollmentKeys.id, matchingKey.id),
            ...validEnrollmentKeyConditions
          )
        )
        .returning({ id: enrollmentKeys.id });

      if (claimed.length === 0) {
        throw ENROLLMENT_KEY_RACE_LOST;
      }

      return dev;
    }));
    } catch (err) {
      if (isTransientLockError(err)) {
        // #9521: every attempt lost a lock race (a deadlock, a serialization
        // failure, or the admission's lock_timeout). Each attempt was a
        // savepoint, so its device row and key claim are gone, and the race is
        // not the agent's fault: answer "busy, retry" rather than a 500. Still
        // reported: exhausting the retry points at a lock-order regression or
        // sustained contention, and either needs a look.
        const sqlState = pgErrorCode(err) ?? 'unknown';
        captureException(
          err,
          c,
          { route: 'agent_enroll', reason: 'enrollment_contended', org_id: key.orgId },
          { fingerprint: ['agent-enroll', 'enrollment_contended', sqlState] },
        );
        writeAuditEvent(c, {
          orgId: key.orgId,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceName: data.hostname,
          details: { reason: 'enrollment_contended', enrollmentKeyId: key.id, sqlState },
          result: 'failure',
          errorMessage: 'Enrollment lost every lock race; the agent was told to retry',
        });
        recordAgentEnrollment('error', enrollmentPartnerId);
        c.header('Retry-After', String(ENROLLMENT_CONTENDED_RETRY_AFTER_SECONDS));
        return c.json({
          error: 'Enrollment is busy on the server; retry shortly',
          reason: 'enrollment_contended',
        }, 503);
      }
      if (err === ENROLLMENT_KEY_RACE_LOST) {
        // The device INSERT was rolled back along with the failed key
        // claim. Surface the same `enrollment_key_race_lost` reason the
        // standalone pre-insert UPDATE used to emit, so clients and audit
        // logs stay backwards-compatible.
        writeAuditEvent(c, {
          orgId: matchingKey.orgId,
          actorType: 'system',
          action: 'agent.enroll',
          resourceType: 'device',
          resourceName: data.hostname,
          details: { reason: 'enrollment_key_race_lost', keyId: matchingKey.id },
          result: 'denied',
          errorMessage: 'Enrollment key was claimed by another enrollment in the same moment',
        });
        return c.json({
          error: 'Enrollment key was just exhausted or expired — regenerate a fresh key or installer link',
          reason: 'enrollment_key_race_lost',
        }, 401);
      }
      if (err instanceof HTTPException) {
        try {
          return c.json(JSON.parse(err.message), err.status);
        } catch {
          // Preserve non-JSON HTTPExceptions for the application's normal handler.
        }
      }
      if (err instanceof PartnerDeviceCapacityError) {
        return c.json({ error: 'Device admission state changed; retry' }, 409);
      }
      throw err;
    }

    // #4630 — a freshly enrolled device must be evaluated against every dynamic
    // group in its org immediately, not just on its next filterable heartbeat
    // change (hostname/OS are already correct at insert, so no later heartbeat
    // diff would ever fire for a device that matched from day one).
    //
    // Enqueue only, never awaited: this runs inside the handler's open
    // withSystemDbAccessContext transaction, and the evaluation must not hold
    // that pooled connection. The worker re-reads the device's own org id, so
    // the org here is only a diagnostic hint.
    void requestDeviceGroupReevaluation({
      deviceId: device.id,
      orgId: key.orgId,
      eventType: 'device.created',
      reason: 'device_enrolled',
    });

    const mtlsCert = await issueMtlsCertForDevice(device.id, key.orgId);

    // #2728 — the per-org agent rate limit is sized from the enrolled device
    // count, which is cached. Drop the cache on enrollment so a fleet being
    // rolled out isn't throttled against a stale (smaller) count for up to the
    // cache TTL. Best-effort; the TTL is the backstop. Guarded because the
    // device row is already committed — a cache problem must not fail an
    // otherwise successful enrollment.
    try {
      void invalidateOrgDeviceCount(getRedis(), key.orgId);
    } catch (err) {
      console.error('[enrollment] device-count cache invalidation failed', err);
    }

    recordAgentEnrollment('success', enrollmentPartnerId);

    // An in-place re-enrollment kept the row's role off the new install's own
    // report (reenrollDeviceSet): record that report for review, as the
    // heartbeat does.
    const withheldRole = !insertFreshRow && existingDevice ? withheldReenrollmentRole(existingDevice, data) : null;
    if (withheldRole) {
      recordWithheldAgentReportedRole(c, { orgId: key.orgId, deviceId: device.id, agentId, ...withheldRole });
    }

    writeAuditEvent(c, {
      orgId: key.orgId,
      actorType: 'agent',
      actorId: agentId,
      action: 'agent.enroll',
      resourceType: 'device',
      resourceId: device.id,
      resourceName: data.hostname,
      details: {
        siteId: key.siteId,
        reenrollment: Boolean(existingDevice),
        mtlsCertIssued: mtlsCert !== null,
        // #914: when decom-bypass minted a fresh id, link the new row's
        // audit trail back to the decommissioned row it replaced so the
        // forensic chain is queryable in one step.
        ...(decomBypassFreshRow && existingDevice
          ? { decomBypassPriorDeviceId: existingDevice.id }
          : {}),
        // #2764: the hostname collision that used to be a 409. Names the row
        // the fresh one may be replacing plus every colliding id, so the
        // forensic chain is queryable in one step.
        ...(collisionReplacedDeviceId
          ? {
              reason: 'hostname_collision_enrolled_fresh_row',
              possibleReplacementOfDeviceId: collisionReplacedDeviceId,
              collidingDeviceIds: collidingDevices.map((candidate) => candidate.id),
            }
          : {}),
      },
    });

    // Warranty sync is queued AFTER withSystemDbAccessContext resolves below
    // (#1105) — it must not fire while this transaction is still open.

    // Close the MCP deployment-invite funnel if this enrollment key was
    // issued by `send_deployment_invites` (best-effort; no-op for manual
    // enrollments or re-enrollments).
    await matchDeploymentInviteOnEnrollment({
      enrollmentKeyId: key.id,
      deviceId: device.id,
    });

    // Per-deployment manifest trust keys for self-host agent updates.
    // Empty for hosted SaaS where the LanternOps build-time trust root in
    // the agent binary is the only required key. See #625 / docs/deploy/
    // agent-update-trust-bootstrap.md.
    let manifestTrustKeys: ManifestTrustKey[] = [];
    try {
      manifestTrustKeys = await getActiveTrustKeyset();
    } catch (err) {
      console.error(`[enrollment] Failed to load manifest trust keyset for enrollmentKeyId=${key.id}, deviceId=${device.id}:`, err);
      captureException(err);
    }

    // Signed manifest key delegations (Wave 6 Task 7). Delivered here so a
    // device enrolling mid-rotation learns about the pending key change on
    // its very first contact rather than waiting for a heartbeat.
    //
    // #1105: this is DATABASE work only — getActiveManifestKeyDelegations
    // issues one SELECT and makes no network or queue call — so it is safe
    // inside this system DB context, exactly like getActiveTrustKeyset
    // above. The boundary that must not be crossed is external handoff:
    // queueWarrantySyncForDevice still fires only AFTER this context
    // resolves (see the end of the handler), and nothing here may be moved
    // to join it.
    //
    // A failure is non-fatal: the device enrolls, and adopts on a later
    // heartbeat. Blocking enrollment on a rotation record would turn a
    // rotation-time hiccup into an onboarding outage.
    let manifestKeyDelegations: ManifestKeyDelegation[] = [];
    try {
      manifestKeyDelegations = await getActiveManifestKeyDelegations();
    } catch (err) {
      console.error(`[enrollment] Failed to load manifest key delegations for enrollmentKeyId=${key.id}, deviceId=${device.id}:`, err);
      captureException(err);
    }

    return {
      deviceId: device.id,
      // #9511 — published by the handler AFTER this context resolves.
      enrolledEvent: {
        orgId: key.orgId,
        siteId: device.siteId,
        payload: {
          deviceId: device.id,
          hostname: data.hostname,
          agentVersion: data.agentVersion,
          // In-place re-enrollment only: a decom-bypass / hostname-collision
          // enrollment inserts a brand-new row, so it is a new device here.
          reenrollment: !insertFreshRow,
        },
      },
      // Preserve the pre-update connection key. In-place re-enrollment mints
      // a new agentId, while the stale socket is still indexed by the old one.
      replacedAgentId: !insertFreshRow ? existingDevice?.agentId : undefined,
      // #8318 §6.4: every hash of the replaced row — agent, watchdog and
      // helper; current, previous and pending — so a stale watchdog or helper
      // session is revoked with the agent socket.
      replacedCredentialHashes: !insertFreshRow && existingDevice
        ? collectAgentCredentialHashes(existingDevice)
        : undefined,
      // #2764: raised AFTER this context closes (see below). Only when the
      // colliding row is currently ONLINE — that is the lookalike signal;
      // a stale offline row is the ordinary reimage case and would be pure
      // noise. Status column, not the in-process websocket map, which is not
      // cluster-authoritative.
      collision:
        collisionReplacedDeviceId && existingDevice?.status === 'online'
          ? {
              orgId: key.orgId,
              siteId,
              hostname: data.hostname,
              newDeviceId: device.id,
              existingDeviceId: collisionReplacedDeviceId,
              collidingDeviceIds: collidingDevices.map((candidate) => candidate.id),
            }
          : undefined,
      // Built by enrollmentResponse.ts so a pre-assignment enrollment can
      // omit backup and trust material. Per-org enrollment: unchanged.
      responseBody: buildEnrollmentResponseBody(
        {
          agentId: agentId,
          deviceId: device.id,
          authToken: apiKey,
          watchdogAuthToken: watchdogApiKey,
          helperAuthToken: helperApiKey,
          orgId: key.orgId,
          siteId: key.siteId,
          backupServerUrl: (process.env.AGENT_BACKUP_SERVER_URL ?? '').trim() || undefined,
          config: {
            heartbeatIntervalSeconds: 60,
            metricsCollectionIntervalSeconds: 30
          },
          mtls: mtlsCert,
          manifestTrustKeys,
          manifestKeyDelegations,
        },
        { preAssignment: false },
      ),
    };
  });

  if (enrollmentOutcome instanceof Response) {
    // Error path — no device was enrolled, so no warranty sync to queue.
    return enrollmentOutcome;
  }

  // Run only after the credential replacement transaction commits. The live
  // DB generation check remains authoritative across API instances; this
  // eagerly severs a stale socket owned by the current process.
  if (enrollmentOutcome.replacedAgentId) {
    disconnectAgentCredentialGeneration(
      enrollmentOutcome.replacedAgentId,
      enrollmentOutcome.replacedCredentialHashes ?? [],
      'Agent credentials replaced by re-enrollment',
    );
    if (enrollmentOutcome.replacedCredentialHashes?.length) {
      void publishAgentCredentialRevocation({
        agentId: enrollmentOutcome.replacedAgentId,
        revokedTokenHashes: enrollmentOutcome.replacedCredentialHashes,
      });
    }
  }

  // #1105: fire-and-forget BullMQ enqueue now runs after the transaction has
  // committed and the pooled connection has been released. Same fire-and-
  // forget error handling as before — an enqueue failure must never fail
  // enrollment.
  // #9511 — `device.enrolled` for webhook / automation / event-stream
  // subscribers. Published only here, after the enrollment context resolved
  // and the device row committed (a later failure inside the context can no
  // longer leave a phantom event). Covers first enrollment AND re-enrollment
  // (payload `reenrollment`); the internal `device.created` group-reevaluation
  // is not an EventType and reaches no subscribers. Never awaited, never fatal.
  const { enrolledEvent } = enrollmentOutcome;
  void Promise.resolve()
    .then(() => publishEvent('device.enrolled', enrolledEvent.orgId, enrolledEvent.payload, 'agent-enrollment', { siteId: enrolledEvent.siteId }))
    .catch((err) => {
      console.error('[Enrollment] Failed to publish device.enrolled:', err instanceof Error ? err.message : err);
      captureException(err);
    });

  queueWarrantySyncForDevice(enrollmentOutcome.deviceId).catch((err) => {
    console.error('[Enrollment] Failed to queue warranty sync:', err instanceof Error ? err.message : err);
  });

  if (enrollmentIp && partnerTrustMode() !== 'off') {
    void enqueueIpClassify({
      kind: 'device',
      deviceId: enrollmentOutcome.deviceId,
      ip: enrollmentIp,
    }).catch((err) => {
      console.warn('[Enrollment] Failed to queue IP classification:', err instanceof Error ? err.message : err);
    });
  }

  // #2764 identity-collision alert. Best-effort and strictly fire-and-forget:
  // an alerting failure must never fail an enrollment that already committed.
  // Runs in its OWN system DB context, after the enrollment context released
  // its pooled connection — createAlert does Redis/BullMQ/event-bus work that
  // must not be held inside the enrollment transaction (#1105).
  const collision = enrollmentOutcome.collision;
  if (collision) {
    withSystemDbAccessContext(() => raiseDeviceIdentityCollisionAlert(collision)).catch((err) => {
      console.error(
        `[Enrollment] Failed to raise identity-collision alert for device ${collision.newDeviceId}:`,
        err instanceof Error ? err.message : err,
      );
    });
  }

  // #8318 §7.3: look for an older, silent record in the partner that this
  // install is probably a reinstall of, and flag it on this (source) row.
  // After commit, in its own system contexts; never throws, never fatal.
  void detectReinstallCandidates({ sourceDeviceId: enrollmentOutcome.deviceId, trigger: 'enroll' })
    .catch((err) => {
      console.error('[Enrollment] Reinstall candidate detection failed:', err instanceof Error ? err.message : err);
    });

  return c.json(enrollmentOutcome.responseBody, 201);
});
