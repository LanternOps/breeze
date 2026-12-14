import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq, isNull } from 'drizzle-orm';
import { createHash } from 'crypto';
import { db, runOutsideDbContext, withSystemDbAccessContext, withDbTransaction } from '../../db';
import { devices, organizations, sites, provisionCredentialHandles } from '../../db/schema';
import {
  authMiddleware,
  requireMfa,
  requirePermission,
  requireScope,
} from '../../middleware/auth';
import { PERMISSIONS, canAccessSite, type UserPermissions } from '../../services/permissions';
import { writeRouteAudit } from '../../services/auditEvents';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import { captureException } from '../../services/sentry';
import { provisionDeviceSchema } from './schemas';
import { generateAgentId, generateApiKey, issueMtlsCertForDevice } from '../agents/helpers';
import { getActiveTrustKeyset } from '../../services/manifestSigning';
import { projectPublicDevice } from './helpers';
import {
  PROVISION_HANDLE_TOKEN_PATTERN,
  generateProvisionHandleToken,
  provisionHandleExpiresAt,
  retireProvisionCredentialHandle,
} from '../../services/provisionCredentialHandle';
import { requestDeviceGroupReevaluation } from '../../jobs/deviceGroupJobs';
import {
  admitPartnerDeviceCapacity,
  PartnerDeviceCapacityError,
  type PartnerDeviceCapacityResult,
} from '../../services/partnerDeviceCapacity';

import { managedOrgRefusal } from '../../services/unassignedPool/protectedOrg';
import { admitAgentEnrollTrust, trustDenyBody, type GateDecision } from '../../services/partnerTrust';
export const provisionRoutes = new Hono();

provisionRoutes.use('*', authMiddleware);

/**
 * POST /devices/provision
 *
 * Admin-side pre-creates a device row + generates an agent config blob so the
 * agent never has to call `POST /agents/enroll`. The admin downloads the
 * returned config, ships it to the endpoint, the agent starts up and
 * heartbeats. Mirrors the ScreenConnect/Action1 "drag-into-folder" model.
 *
 * Pairs with `POST /devices/:id/move-org` (#875) so the workflow becomes:
 *   1. Admin provisions a device into a "Staging" org → ships config.
 *   2. Tech installs, agent starts heartbeating in Staging.
 *   3. Once verified, admin uses move-org to relocate.
 *
 * Auth: scope organization+ (admin must be able to see the target org),
 * DEVICES_WRITE permission, MFA-gated (creates a long-lived credential blob).
 *
 * Hostname collision: hard-fail 409 (admin must DELETE the existing row
 * first). Unlike the agent-driven `/enroll` path which auto-allows on a
 * decommissioned slot (#896), the admin path requires explicit intent — if
 * the admin types a hostname that's already taken, that's almost certainly
 * because they didn't realize a device exists. Failing loudly forces them to
 * investigate.
 *
 * Server URL: pulled from `process.env.PUBLIC_API_URL ?? process.env.API_URL`,
 * matching the established pattern in `enrollmentKeys.ts:949,952` and
 * 7 other call sites. 500 if both are unset (same pattern, same message).
 */
provisionRoutes.post(
  '/provision',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action),
  requireMfa(),
  zValidator('json', provisionDeviceSchema),
  async (c) => {
    const auth = c.get('auth');
    const data = c.req.valid('json');

    // ----------- auth: caller must be able to see the target org -----------
    // canAccessOrg is always populated by authMiddleware; the prior `typeof
    // === 'function'` guard silently fell open if it were ever missing. We
    // require it to be present and use it directly — fail-closed instead.
    if (!auth.canAccessOrg(data.orgId)) {
      return c.json({ error: 'Caller does not have access to target organization' }, 403);
    }
    // Neither Breeze-managed org is a target: canAccessOrg is true for the
    // holding org under system scope, and the Quick Support org is in every
    // partner member's accessible set.
    const managedOrg = await managedOrgRefusal(data.orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    // ----------- validate the target site belongs to the target org -----------
    const [targetSite] = await db
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.id, data.siteId), eq(sites.orgId, data.orgId)))
      .limit(1);

    if (!targetSite) {
      return c.json(
        { error: 'Target site not found or does not belong to the target organization' },
        400,
      );
    }

    // ----------- auth: site-scope gate (app-layer only; RLS does NOT defend it) -----------
    // A site-restricted org user (`permissions.allowedSiteIds`) must not be able
    // to provision a device into a site outside their allowlist. No behavior
    // change for unrestricted callers (allowedSiteIds unset → canAccessSite true).
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds && !canAccessSite(perms, data.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    // ----------- server URL for the agent config (canonical pattern) -----------
    const serverUrl = (process.env.PUBLIC_API_URL ?? process.env.API_URL ?? '').trim();
    if (!serverUrl) {
      return c.json({ error: 'Server URL not configured (set PUBLIC_API_URL or API_URL)' }, 500);
    }

    // ----------- hostname collision: hard-fail 409 -----------
    const [existingDevice] = await db
      .select({ id: devices.id, status: devices.status })
      .from(devices)
      .where(
        and(
          eq(devices.hostname, data.hostname),
          eq(devices.orgId, data.orgId),
          eq(devices.siteId, data.siteId),
        ),
      )
      .limit(1);

    if (existingDevice) {
      writeRouteAudit(c, {
        orgId: data.orgId,
        action: 'device.provision',
        resourceType: 'device',
        resourceId: existingDevice.id,
        resourceName: data.hostname,
        details: {
          reason: 'hostname_collision',
          siteId: data.siteId,
          existingStatus: existingDevice.status,
          message: 'A device with this hostname already exists in this site. Delete the existing row first.',
        },
        result: 'denied',
      });
      return c.json(
        {
          error: 'A device with this hostname already exists in this site. Delete the existing row first.',
          reason: 'hostname_collision',
        },
        409,
      );
    }

    // ----------- generate credentials -----------
    const agentId = generateAgentId();
    const apiKey = generateApiKey();
    const watchdogApiKey = generateApiKey();
    const helperApiKey = generateApiKey();
    const tokenIssuedAt = new Date();
    // lgtm[js/insufficient-password-hash]
    const tokenHash = createHash('sha256').update(apiKey).digest('hex');
    // lgtm[js/insufficient-password-hash]
    const watchdogTokenHash = createHash('sha256').update(watchdogApiKey).digest('hex');
    // lgtm[js/insufficient-password-hash]
    const helperTokenHash = createHash('sha256').update(helperApiKey).digest('hex');

    // ----------- partner device-limit admission + insert -----------
    // Partner rows are RLS partner-axis data, so an organization request cannot
    // perform this admission in its request transaction. The target org and
    // site were resolved under caller authority above; the short system-context
    // transaction below re-validates org -> partner, locks that exact partner,
    // re-reads its cap, counts the whole partner fleet, and inserts before
    // releasing the lock. Enrollment uses the same primitive and lock key.
    // The partner trust rule for adding a credentialed device (agent_enroll)
    // runs in the same transaction, after the device limit as in enrollment:
    // a restricted partner is refused and a probation enrollment is counted
    // under the partner row lock, committing or rolling back with the device.
    const [targetOrg] = await db
      .select({ id: organizations.id, partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, data.orgId))
      .limit(1);

    if (!targetOrg) {
      return c.json({ error: 'Target organization not found' }, 404);
    }

    const orgPartnerId = targetOrg.partnerId;
    let device: typeof devices.$inferSelect | undefined;
    let deviceLimit: PartnerDeviceCapacityResult | null = null;
    let trustDecision: GateDecision | null = null;
    try {
      const result = await runOutsideDbContext(() => withSystemDbAccessContext(
        () => db.transaction(async (tx) => {
          const admission = await admitPartnerDeviceCapacity(tx, {
            orgId: data.orgId,
            expectedPartnerId: orgPartnerId,
          });
          if (!admission.allowed) return { admission, trust: null, inserted: undefined };

          const trust = await admitAgentEnrollTrust(tx, {
            partnerId: orgPartnerId,
            orgId: data.orgId,
            userId: auth.user?.id,
            via: 'console_provision',
          });
          if (!trust.allow) return { admission, trust, inserted: undefined };

          const [inserted] = await tx
            .insert(devices)
            .values({
              orgId: data.orgId,
              siteId: data.siteId,
              agentId,
              agentTokenHash: tokenHash,
              watchdogTokenHash,
              helperTokenHash,
              hostname: data.hostname,
              displayName: data.displayName,
              osType: data.osType,
              osVersion: '0.0.0',
              architecture: 'unknown',
              agentVersion: '0.0.0',
              tokenIssuedAt,
              watchdogTokenIssuedAt: tokenIssuedAt,
              helperTokenIssuedAt: tokenIssuedAt,
              deviceRole: 'unknown',
              deviceRoleSource: 'auto',
              status: 'pending',
              tags: [],
            })
            .returning();
          if (!inserted) {
            throw new Error('Failed to insert provisioned device');
          }
          return { admission, trust, inserted };
        }),
        'devices.provision.capacity',
      ));
      deviceLimit = result.admission;
      trustDecision = result.trust;
      device = result.inserted;
    } catch (err) {
      if (err instanceof PartnerDeviceCapacityError) {
        return c.json({ error: 'Device admission state changed; retry' }, 409);
      }
      // Route it to Sentry as well as stdout: a DB fault here (including pool
      // exhaustion from the partner-axis escape) is otherwise invisible outside
      // the droplet's logs.
      console.error('[devices.provision] insert failed:', err);
      captureException(err instanceof Error ? err : new Error(String(err)));
      return c.json({ error: 'Failed to provision device' }, 500);
    }

    if (!deviceLimit?.allowed) {
      return c.json({
        error: 'Device limit reached',
        code: 'DEVICE_LIMIT_REACHED',
        currentDevices: deviceLimit.activeCount,
        maxDevices: deviceLimit.maxDevices,
      }, 403);
    }
    if (trustDecision && !trustDecision.allow) {
      writeRouteAudit(c, {
        orgId: data.orgId,
        action: 'device.provision',
        resourceType: 'device',
        resourceName: data.hostname,
        details: { reason: trustDecision.reason, siteId: data.siteId },
        result: 'denied',
      });
      return c.json(trustDenyBody(trustDecision, false), 403);
    }
    if (!device) return c.json({ error: 'Failed to provision device' }, 500);

    // #4630 — evaluate the new device against every dynamic group in its org
    // immediately, so a group filtering on hostname/site (already correct at
    // insert) doesn't have to wait for a heartbeat that would never report a
    // diff for those fields. Enqueue only, never awaited: the evaluation must
    // not run on this request's still-open withDbAccessContext transaction.
    void requestDeviceGroupReevaluation({
      deviceId: device.id,
      orgId: data.orgId,
      eventType: 'device.created',
      reason: 'device_provisioned',
    });

    // ----------- mTLS cert + manifest trust keys for the config blob -----------
    const mtlsCert = await issueMtlsCertForDevice(device.id, data.orgId);
    const manifestTrustKeys = await getActiveTrustKeyset();

    // ----------- assemble the config blob (contains long-lived secrets) -----------
    // SECURITY (#917 L-3): the secrets below — auth_token, watchdog/helper
    // tokens and the mTLS private key — are long-lived and MUST NOT be
    // returned inline in this response. If the admin UI logged or persisted
    // the body before transport, those secrets would sit in plaintext. We
    // stash the blob server-side keyed by a short-TTL, single-use handle and
    // return a one-time fetch URL instead.
    const configBlob = {
      agent_id: agentId,
      server_url: serverUrl,
      auth_token: apiKey,
      watchdog_auth_token: watchdogApiKey,
      helper_auth_token: helperApiKey,
      org_id: data.orgId,
      site_id: data.siteId,
      heartbeat_interval_seconds: 60,
      metrics_interval_seconds: 30,
      manifest_trust_keys: manifestTrustKeys,
      mtls: mtlsCert
        ? {
            certificate: mtlsCert.certificate,
            private_key: mtlsCert.privateKey,
            expires_at: mtlsCert.expiresAt,
            serial_number: mtlsCert.serialNumber,
          }
        : null,
    };

    const handleToken = generateProvisionHandleToken();
    const handleExpiresAt = provisionHandleExpiresAt();
    try {
      await db.insert(provisionCredentialHandles).values({
        token: handleToken,
        orgId: data.orgId,
        deviceId: device.id,
        credentials: configBlob,
        createdBy: auth.user?.id ?? null,
        expiresAt: handleExpiresAt,
      });
    } catch (err) {
      console.error('[devices.provision] failed to persist credential handle:', err);
      return c.json({ error: 'Failed to issue provisioning credentials' }, 500);
    }

    writeRouteAudit(c, {
      orgId: data.orgId,
      action: 'device.provision',
      resourceType: 'device',
      resourceId: device.id,
      resourceName: data.hostname,
      details: {
        siteId: data.siteId,
        osType: data.osType,
        agentId,
        mtlsCertIssued: mtlsCert !== null,
        credentialHandleIssued: true,
      },
    });

    // ----------- response: one-time fetch URL (NO inline secrets) -----------
    return c.json(
      {
        success: true,
        device: projectPublicDevice(device),
        credentials: {
          fetch_url: `/api/v1/devices/provision/fetch/${handleToken}`,
          fetch_token: handleToken,
          expires_at: handleExpiresAt.toISOString(),
          single_use: true,
        },
      },
      201,
    );
  },
);

/**
 * GET /devices/provision/fetch/:token
 *
 * One-time retrieval of the provisioning credential blob created by
 * POST /devices/provision (#917 L-3). The handle token is the bearer
 * credential; the caller must additionally pass the same scope, DEVICES_WRITE
 * and MFA gates as the POST that minted it, have access to the owning org
 * (defense-in-depth on top of the unguessable token), and be the user who
 * provisioned the device: the blob is a full device credential, so reading it
 * is a device write, not a read. A handle with no recorded creator is refused;
 * handles live minutes (PROVISION_HANDLE_TTL_MINUTES, default 5), so one
 * written before the creator was checked expires instead of being fetched.
 * The handle is single-use: the first successful fetch returns the
 * blob and atomically deletes the row, so a replay 404s. Expired handles
 * are rejected with 410.
 *
 * Invalid / consumed / non-existent tokens all return 404 to avoid leaking
 * which condition was hit. The same caller fetches immediately after
 * provisioning, so the 5-minute default TTL is generous.
 */
provisionRoutes.get(
  '/provision/fetch/:token',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action),
  requireMfa(),
  async (c) => {
  const auth = c.get('auth');
  const token = c.req.param('token') ?? '';

  if (!PROVISION_HANDLE_TOKEN_PATTERN.test(token)) {
    return c.json({ error: 'invalid token' }, 400);
  }

  const ip = getTrustedClientIpOrUndefined(c) ?? null;

  // ── 1. Look up the handle ───────────────────────────────────────────────
  const [row] = await db
    .select()
    .from(provisionCredentialHandles)
    .where(eq(provisionCredentialHandles.token, token))
    .limit(1);

  if (!row) {
    return c.json({ error: 'handle invalid, expired, or already used' }, 404);
  }

  // ── 2. Org-access and creator checks (defense-in-depth on top of the token)
  // Only the user who provisioned the device fetches its credentials; any
  // other caller, and a handle with no recorded creator, gets the same answer
  // as an unknown handle.
  if (!auth.canAccessOrg(row.orgId)) {
    return c.json({ error: 'handle invalid, expired, or already used' }, 404);
  }
  if (!row.createdBy || row.createdBy !== auth.user?.id) {
    return c.json({ error: 'handle invalid, expired, or already used' }, 404);
  }
  // The caller, by the check above.
  const fetchingUserId = row.createdBy;

  // ── 3. Expiry ───────────────────────────────────────────────────────────
  if (new Date(row.expiresAt) < new Date()) {
    // Best-effort retirement of the expired handle and of the pending device
    // credentials it carries; ignore failures (the scheduled sweep retries).
    // Savepoint so a failed write cannot poison the request transaction (#11203).
    await withDbTransaction(() => retireProvisionCredentialHandle(row, { userId: fetchingUserId }))
      .catch(() => {});
    return c.json({ error: 'handle expired' }, 410);
  }

  // ── 4. Atomic single-use consume ────────────────────────────────────────
  // Mark consumed only if not already consumed; the UPDATE serializes
  // concurrent fetches so exactly one wins.
  const [consumed] = await db
    .update(provisionCredentialHandles)
    .set({ consumedAt: new Date(), consumedFromIp: ip })
    .where(
      and(
        eq(provisionCredentialHandles.id, row.id),
        isNull(provisionCredentialHandles.consumedAt),
      ),
    )
    .returning();

  if (!consumed) {
    // Lost the race — another fetch already consumed it.
    return c.json({ error: 'handle invalid, expired, or already used' }, 404);
  }

  // ── 5. Hard-delete so plaintext secrets don't linger at rest ────────────
  // Fail closed: no catch. A failed delete must fail the request so the consume
  // above rolls back with it; the plaintext never outlives a successful consume.
  await db
    .delete(provisionCredentialHandles)
    .where(eq(provisionCredentialHandles.id, row.id));

  writeRouteAudit(c, {
    orgId: row.orgId,
    action: 'device.provision.fetch',
    resourceType: 'device',
    resourceId: row.deviceId,
    details: { credentialHandleConsumed: true },
  });

  return c.json({ success: true, config: row.credentials }, 200);
});
