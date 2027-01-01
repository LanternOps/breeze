import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { ERROR_CODES } from '@breeze/shared';
import { jsonError } from '../../lib/jsonError';
import { escapeLike } from '../../utils/sql';
import { z } from 'zod';
import { and, eq, sql, desc, gte, lte, ilike, inArray, or, type SQL } from 'drizzle-orm';
import { db, withSystemDbAccessContext, withDbTransaction } from '../../db';
import {
  remoteSessions,
  tunnelSessions,
  devices,
  deviceHardware,
  users,
  organizations,
  partners
} from '../../db/schema';
import { requireScope, requirePermission } from '../../middleware/auth';
import { sendCommandToAgent, sendDesktopIceCandidateToAgent } from '../agentWs';
import { agentOnAnotherProcess, nameOwnerSlot, servedBySlot } from '../../middleware/apiSlotRouting';
import { submitViewerIceCandidate } from '../../services/remoteDesktopIceTrickle';
import { checkRemoteAccess, resolveDesktopSessionPolicy } from '../../services/remoteAccessPolicy';
import { createDesktopConnectCode, createWsTicket } from '../../services/remoteSessionAuth';
import { getTrustedClientIp, getTrustedClientIpOrUndefined } from '../../services/clientIp';
import {
  createSessionSchema,
  listSessionsSchema,
  sessionHistorySchema,
  webrtcOfferSchema,
  iceCandidateSchema
} from './schemas';
import {
  getPagination,
  getDeviceWithOrgCheck,
  getSessionWithOrgCheck,
  hasSessionOwnership,
  checkSessionRateLimit,
  checkUserSessionRateLimit,
  checkTurnCredentialMintRateLimit,
  logSessionAudit,
  buildRemoteSessionPromptPayload,
  createDesktopStartCommandId,
  MAX_ACTIVE_REMOTE_SESSIONS_PER_ORG,
  MAX_ACTIVE_REMOTE_SESSIONS_PER_USER
} from './helpers';
import {
  CONSENT_UPGRADE_REQUIRED_CODE,
  CONSENT_UPGRADE_REQUIRED_MESSAGE,
  REMOTE_PROMPT_POLICY_UNAVAILABLE_CODE,
  REMOTE_PROMPT_POLICY_UNAVAILABLE_MESSAGE,
  RemoteSessionPromptPolicyError,
  requiresConsentCapableAgent,
} from './consentGate';
import {
  assertDesktopStartIntentCurrent,
  boundConsentUnavailableBehavior,
  commitDesktopStartIntent,
  formatDesktopGeneration,
  startIntentDenialCode,
  startIntentDenialMessage,
} from '../../services/remoteDesktopStartIntent';
import { releaseDesktopStartInFlight } from '../../services/desktopStartInFlight';
import { captureException } from '../../services/sentry';
import { ACTIVE_REMOTE_SESSION_STATUSES, teardownDisconnectedSessions } from '../../services/remoteSessionTeardown';
import { normalizeRecordingUrl } from './recordingUrl';
import { endRemoteSessionAsOperator } from '../../services/remoteSessionOperatorEnd';
import { resolveDesktopIcePlan } from './desktopRelayPolicy';
import { createRemoteSession, RemoteSessionDeniedError } from '../../services/remoteSessionCreate';
import { signInSnapshotOfToken } from '../../services/remoteSessionSignIn';
import {
  AGENT_UPGRADE_REQUIRED_CODE,
  AGENT_UPGRADE_REQUIRED_MESSAGE,
  isDesktopStartCapable,
  prepareRevocationLeaseForStart,
  renewRevocationLease,
} from '../../services/remoteRevocationLease';
import { trustDenyBody } from '../../services/partnerTrust';
import { canAccessSite, PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { remoteSessionStaleCondition, REMOTE_SESSION_ACTIVE_MAX_AGE_MS } from '../../services/remoteSessionStaleness';
import {
  runTerminalWrite,
  terminalIntentSet,
  terminalSessionReturning,
  toTerminalSessionRow,
} from '../../services/remoteDesktopTerminalIntent';

export const sessionRoutes = new Hono();

const sessionIdParamSchema = z.object({ id: z.string().guid() });
const iceServersQuerySchema = z.object({ sessionId: z.string().guid() });

async function resolveSiteAllowedDeviceIds(orgId: string, perms: UserPermissions | undefined): Promise<string[] | null> {
  if (!perms?.allowedSiteIds) return null;
  const orgDevices = await db.select({ id: devices.id, siteId: devices.siteId }).from(devices).where(eq(devices.orgId, orgId));
  return orgDevices.filter((d) => typeof d.siteId === 'string' && canAccessSite(perms, d.siteId)).map((d) => d.id);
}

// Site scope is an app-layer-only authz axis (`permissions.allowedSiteIds`) —
// RLS does not defend it, and `getSessionWithOrgCheck` only org-gates. Every
// route that acts on an existing session must therefore re-read the CURRENT
// site ceiling rather than trust the one that held at session creation.
// `c.get('permissions')` is populated by the `requirePermission(remote:access)`
// gate the parent router (`routes/remote/index.ts`) applies to `/remote/*`.
function currentSessionSiteDenial(
  c: any,
  device: { siteId?: string | null },
): Response | null {
  const perms = c.get('permissions') as UserPermissions | undefined;
  if (perms?.allowedSiteIds && (typeof device.siteId !== 'string' || !canAccessSite(perms, device.siteId))) {
    return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access to this site denied');
  }
  return null;
}

async function currentSessionCapabilityDenial(
  c: any,
  session: { type: string },
  device: { id: string; siteId?: string | null },
): Promise<Response | null> {
  const siteDenial = currentSessionSiteDenial(c, device);
  if (siteDenial) return siteDenial;
  const capability = session.type === 'desktop' ? 'webrtcDesktop' : 'remoteTools';
  const policy = await checkRemoteAccess(device.id, capability);
  if (!policy.allowed) {
    return c.json({
      error: policy.reason ?? 'Remote access is disabled by policy',
      ...(policy.code ? { code: policy.code } : {}),
    }, 403);
  }
  return null;
}

// DELETE /remote/sessions/stale - Cleanup stale sessions, optionally scoped to a device
sessionRoutes.delete(
  '/sessions/stale',
  requireScope('organization', 'partner', 'system'),
  // Populates c.get('permissions') so the allowedSiteIds site narrowing below runs (dead under requireScope alone — #1051 detector).
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.query('deviceId');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const conditions: SQL[] = [
      // This is a caller-owned stale-row cleanup, not an administrative
      // cross-user termination primitive. No dedicated cross-user permission
      // exists on this route, so ownership and freshness are load-bearing.
      eq(remoteSessions.userId, auth.user.id),
      remoteSessionStaleCondition(new Date())!,
    ];

    // Scope by device if specified
    if (deviceId) {
      // Lock the authoritative device before evaluating tenant/site authority.
      // The request DB context holds this lock through the stale-session claim,
      // serializing a concurrent site/org move against this exact-device path.
      // Lock order is always device first, then remote_sessions.
      const [device] = await db
        .select()
        .from(devices)
        .where(eq(devices.id, deviceId))
        .limit(1)
        .for('update');
      if (!device || !auth.canAccessOrg(device.orgId)) {
        return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Device not found or access denied');
      }
      if (perms?.allowedSiteIds && (
        typeof device.siteId !== 'string' || !canAccessSite(perms, device.siteId)
      )) {
        return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access to this site denied');
      }
      conditions.push(eq(remoteSessions.deviceId, deviceId));
    } else if (perms?.allowedSiteIds) {
      // Site-scope is an app-layer-only authz axis; RLS does NOT defend it.
      // Without a deviceId the org-only scoping below would include the
      // caller's stale sessions regardless of site, so narrow to devices in
      // the caller's allowed sites. `allowedSiteIds` is only set for org-scope
      // users, so `auth.orgId` is present here. Finding #1.
      if (!auth.orgId) {
        return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Organization context required');
      }
      if (perms.allowedSiteIds.length === 0) {
        return c.json({ cleaned: 0, ids: [] });
      }
      // Keep current device/site membership in the same PostgreSQL statement
      // as the stale-row claim. A device move cannot leave a precomputed id
      // list that authorizes teardown in its new hidden site.
      conditions.push(inArray(
        remoteSessions.deviceId,
        db.select({ id: devices.id }).from(devices).where(and(
          eq(devices.orgId, auth.orgId),
          inArray(devices.siteId, perms.allowedSiteIds),
        )),
      ));
    }

    // Scope by org access
    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Organization context required');
      }
      conditions.push(eq(remoteSessions.orgId, auth.orgId));
    } else if (auth.scope === 'partner') {
      const orgIds = auth.accessibleOrgIds ?? [];
      if (orgIds.length === 0) {
        return c.json({ cleaned: 0, ids: [] });
      }
      conditions.push(inArray(remoteSessions.orgId, orgIds));
    }
    // One UPDATE both rechecks and claims the exact stale rows. Splitting this
    // into SELECT ids + UPDATE ids lets a session become fresh/active or be
    // replaced after validation but before teardown.
    const result = (await runTerminalWrite(() => db
      .update(remoteSessions)
      .set(terminalIntentSet({ status: 'disconnected', endedAt: new Date(), endReason: 'never_connected' }, 'pending'))
      .where(and(...conditions))
      .returning(terminalSessionReturning()))).map(toTerminalSessionRow);

    // Revoke viewer tokens AND signal each agent to stop the peer-to-peer
    // WebRTC stream / terminal PTY. Marking the row + revoking the token alone
    // blocks reconnect but leaves a live Flow-B desktop or terminal running
    // with the server out of the loop — so an expired connecting row must also
    // push the exact agent stop after it is atomically claimed.
    if (result.length > 0) {
      await teardownDisconnectedSessions(result);
    }

    return c.json({ cleaned: result.length, ids: result.map(r => r.id) });
  }
);

// POST /remote/sessions - Initiate remote session
sessionRoutes.post(
  '/sessions',
  requireScope('organization', 'partner', 'system'),
  zValidator('json', createSessionSchema),
  async (c) => {
    const auth = c.get('auth');
    const data = c.req.valid('json');

    // Verify device access
    const device = await getDeviceWithOrgCheck(data.deviceId, auth, c.get('permissions') as UserPermissions | undefined);
    if (device === 'SITE_ACCESS_DENIED') {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access to this site denied');
    }
    if (!device) {
      return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Device not found or access denied');
    }

    // Check device is online
    if (device.status !== 'online') {
      return c.json({ error: 'Device is not online', deviceStatus: device.status }, 400);
    }

    // Remote access policy enforcement
    const capability = data.type === 'desktop' ? 'webrtcDesktop' as const
      : 'remoteTools' as const; // terminal + file_transfer are both remote tools
    {
      const policyCheck = await checkRemoteAccess(data.deviceId, capability);
      if (!policyCheck.allowed) {
        return c.json({
          error: policyCheck.reason,
          // A parked device carries its own code (DEVICE_PENDING_ASSIGNMENT).
          code: policyCheck.code ?? 'REMOTE_ACCESS_POLICY_DENIED',
          capability,
          policyName: policyCheck.policyName,
        }, 403);
      }
    }

    // Fail fast on an agent that cannot hold a revocation lease or (behind
    // REMOTE_DESKTOP_FENCE_REQUIRED) does not keep the durable
    // start fence. The three desktop-start dispatch sites gate on this too
    // (that is the authoritative fail-closed check); doing it here as well
    // means the operator gets the "agent update required" answer on the click
    // that started it, instead of a stranded session row and a confusing
    // failure inside the viewer.
    if (data.type === 'desktop') {
      let startCapable: boolean;
      try {
        startCapable = await isDesktopStartCapable(data.deviceId);
      } catch (err) {
        console.error('[remote] Failed to read desktop-start capability for device', data.deviceId, err);
        startCapable = false;
      }
      if (!startCapable) {
        return c.json({
          error: AGENT_UPGRADE_REQUIRED_MESSAGE,
          code: AGENT_UPGRADE_REQUIRED_CODE,
        }, 503);
      }
    }

    // Check rate limit for org
    const rateLimit = await checkSessionRateLimit(device.orgId);
    if (!rateLimit.allowed) {
      return c.json({
        error: 'Maximum concurrent sessions reached for this organization',
        currentCount: rateLimit.currentCount,
        maxAllowed: MAX_ACTIVE_REMOTE_SESSIONS_PER_ORG
      }, 429);
    }

    // Guardrail: cap concurrent sessions per user to reduce blast radius of a compromised account.
    if (auth.scope !== 'system') {
      const userLimit = await checkUserSessionRateLimit(auth.user.id);
      if (!userLimit.allowed) {
        return c.json({
          error: 'Maximum concurrent sessions reached for this user',
          currentCount: userLimit.currentCount,
          maxAllowed: MAX_ACTIVE_REMOTE_SESSIONS_PER_USER
        }, 429);
      }
    }

    // Terminate any lingering sessions for this device+type. A browser
    // hard-refresh may not fire the WS onClose, leaving stale rows that
    // block new connections or confuse the agent's session broker.
    try {
      // Savepoint around the UPDATE so a failed statement rolls back and the
      // request transaction survives the catch below (#11203). Teardown runs
      // outside it in its own system context.
      const revoked = await withDbTransaction(() => runTerminalWrite(async () => {
        const staleUpdate = db
          .update(remoteSessions)
          .set(terminalIntentSet({ status: 'disconnected', endedAt: new Date(), endReason: 'superseded' }, 'pending'))
          .where(
            and(
              eq(remoteSessions.deviceId, data.deviceId),
              eq(remoteSessions.type, data.type),
              // Caller-owned only: this is a same-caller reconnect cleanup (a
              // browser hard-refresh dropping the old tab's WS), not a
              // cross-user termination primitive. Without this predicate any
              // caller with org access to the device could disconnect and
              // agent-stop a colleague's in-progress session just by starting
              // a same-type session of their own.
              eq(remoteSessions.userId, auth.user.id),
              inArray(remoteSessions.status, ['pending', 'connecting', 'active'])
            )
          ) as unknown as Promise<unknown> & {
            returning?: (fields: ReturnType<typeof terminalSessionReturning>) => Promise<Array<Parameters<typeof toTerminalSessionRow>[0]>>;
          };

        if (typeof staleUpdate.returning === 'function') {
          return (await staleUpdate.returning(terminalSessionReturning())).map(toTerminalSessionRow);
        }
        await staleUpdate;
        return null;
      }));
      // Revoke viewer tokens AND push the agent stop so a stale row for a
      // still-live desktop/terminal doesn't leave the stream running.
      if (revoked) await teardownDisconnectedSessions(revoked);
    } catch (err) {
      // The UPDATE may already have been applied when this fires (a teardown
      // failure, for instance), which would leave rows terminal with no viewer
      // revocation and no stop — so it is escalated, not just logged.
      console.error('[remote] Failed to terminate stale sessions for device', data.deviceId, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }

    // Create session
    let session: typeof remoteSessions.$inferSelect;
    try {
      session = await createRemoteSession('remote', {
        deviceId: data.deviceId,
        orgId: device.orgId,
        userId: auth.user.id,
        type: data.type,
        ...signInSnapshotOfToken(auth.token),
      }) as typeof remoteSessions.$inferSelect;
    } catch (e) {
      if (e instanceof RemoteSessionDeniedError) {
        return c.json(trustDenyBody({
          allow: false,
          code: e.code,
          capability: 'remote_control',
          reason: e.reason,
        }, false), 403);
      }
      throw e;
    }

    if (!session) {
      return c.json({ error: 'Failed to create session' }, 500);
    }

    // Log audit event
    await logSessionAudit(
      'session_initiated',
      auth.user.id,
      device.orgId,
      {
        sessionId: session.id,
        deviceId: data.deviceId,
        deviceHostname: device.hostname,
        type: data.type
      },
      getTrustedClientIpOrUndefined(c)
    );

    nameOwnerSlot(c, device.agentId);
    return c.json({
      id: session.id,
      deviceId: session.deviceId,
      userId: session.userId,
      type: session.type,
      status: session.status,
      createdAt: session.createdAt,
      device: {
        id: device.id,
        hostname: device.hostname,
        osType: device.osType
      }
    }, 201);
  }
);

// GET /remote/sessions - List active/recent sessions
sessionRoutes.get(
  '/sessions',
  requireScope('organization', 'partner', 'system'),
  // Populates c.get('permissions') so the allowedSiteIds site narrowing below runs (dead under requireScope alone — #1051 detector).
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', listSessionsSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    // Build conditions array
    const conditions: ReturnType<typeof eq>[] = [];

    // Filter by org access based on scope
    if (auth.scope === 'organization') {
    if (!auth.orgId) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Organization context required');
    }
    conditions.push(eq(devices.orgId, auth.orgId));
  } else if (auth.scope === 'partner') {
    const orgIds = auth.accessibleOrgIds ?? [];
    if (orgIds.length === 0) {
      return c.json({
        data: [],
        pagination: { page, limit, total: 0 }
      });
    }
    conditions.push(inArray(devices.orgId, orgIds));
    }

    if (auth.scope !== 'system') {
      conditions.push(eq(remoteSessions.userId, auth.user.id));
    }

    if (perms?.allowedSiteIds) {
      if (!auth.orgId) {
        return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Organization context required');
      }
      const allowedDeviceIds = await resolveSiteAllowedDeviceIds(auth.orgId, perms);
      if (query.deviceId && !allowedDeviceIds!.includes(query.deviceId)) {
        // D13: 403 must pair with ACCESS_DENIED, not NOT_FOUND — the prose is
        // deliberately ambiguous about whether the device exists (info-hiding),
        // but the CODE has to agree with the STATUS or a client mapping errors
        // by code alone renders a 403 as a 404-shaped "not found" state.
        return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Device not found or access denied');
      }
      if (!allowedDeviceIds || allowedDeviceIds.length === 0) {
        return c.json({
          data: [],
          pagination: { page, limit, total: 0 }
        });
      }
      conditions.push(inArray(devices.siteId, perms.allowedSiteIds));
    }

    // Additional filters
    if (query.deviceId) {
      conditions.push(eq(remoteSessions.deviceId, query.deviceId));
    }

    if (query.status) {
      conditions.push(eq(remoteSessions.status, query.status));
    }

    if (query.type) {
      conditions.push(eq(remoteSessions.type, query.type));
    }

    // By default, only show active sessions unless includeEnded is true
    if (query.includeEnded !== 'true') {
      conditions.push(
        inArray(remoteSessions.status, ['pending', 'connecting', 'active'])
      );
    }

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    // Get total count
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(remoteSessions)
      .innerJoin(devices, eq(remoteSessions.deviceId, devices.id))
      .where(whereCondition);
    const total = Number(countResult[0]?.count ?? 0);

    // Get sessions with device and user info
    const sessionsList = await db
      .select({
        id: remoteSessions.id,
        deviceId: remoteSessions.deviceId,
        userId: remoteSessions.userId,
        type: remoteSessions.type,
        status: remoteSessions.status,
        terminationPhase: remoteSessions.terminationPhase,
        endReason: remoteSessions.endReason,
        errorMessage: remoteSessions.errorMessage,
        startedAt: remoteSessions.startedAt,
        endedAt: remoteSessions.endedAt,
        durationSeconds: remoteSessions.durationSeconds,
        bytesTransferred: remoteSessions.bytesTransferred,
        createdAt: remoteSessions.createdAt,
        deviceHostname: devices.hostname,
        deviceOsType: devices.osType,
        userName: users.name,
        userEmail: users.email
      })
      .from(remoteSessions)
      .innerJoin(devices, eq(remoteSessions.deviceId, devices.id))
      .leftJoin(users, eq(remoteSessions.userId, users.id))
      .where(whereCondition)
      .orderBy(desc(remoteSessions.createdAt), desc(remoteSessions.id))
      .limit(limit)
      .offset(offset);

    return c.json({
      data: sessionsList.map(s => ({
        id: s.id,
        deviceId: s.deviceId,
        userId: s.userId,
        type: s.type,
        status: s.status,
        terminationPhase: s.terminationPhase ?? 'none',
        // Why it ended (#11839, REMOTE_SESSION_END_REASONS); null on rows that predate it.
        endReason: s.endReason ?? null,
        errorMessage: s.errorMessage ?? null,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        durationSeconds: s.durationSeconds,
        bytesTransferred: s.bytesTransferred ? Number(s.bytesTransferred) : null,
        createdAt: s.createdAt,
        device: {
          hostname: s.deviceHostname,
          osType: s.deviceOsType
        },
        user: {
          name: s.userName,
          email: s.userEmail
        }
      })),
      pagination: { page, limit, total }
    });
  }
);

/** Empty means no date, as before; other text that is no date is refused, not ignored. */
const readableDate = z.string().refine((value) => value === '' || !Number.isNaN(Date.parse(value)), 'Invalid date').optional();
const sessionHistoryQuerySchema = sessionHistorySchema.extend({
  startDate: readableDate,
  endDate: readableDate,
  /** Part of the device's hostname or display name. */
  search: z.string().trim().max(200).optional(),
  /** One session, for a link that opens it. */
  sessionId: z.string().guid().optional(),
  status: z.enum(['disconnected', 'failed']).optional(),
  /** Without it the newest session comes first. */
  sort: z.enum(['started', 'duration', 'device']).optional(),
  dir: z.enum(['asc', 'desc']).default('desc'),
});

/** The VNC part of a desktop session. Without `endedAtMs` it is open, or its end was never recorded. */
type VncPart = {
  open: boolean; seconds: number | null; endedAtMs: number | null; endReason: string | null; errorMessage: string | null;
};

// GET /remote/sessions/history - Session history with duration stats.
// `stats` and `pagination.total` cover every session that matches, not the page.
sessionRoutes.get(
  '/sessions/history',
  requireScope('organization', 'partner', 'system'),
  // Populates c.get('permissions') so the allowedSiteIds site narrowing below runs (dead under requireScope alone — #1051 detector).
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', sessionHistoryQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    // Build conditions array
    const conditions: ReturnType<typeof eq>[] = [];

    // Filter by org access based on scope
    if (auth.scope === 'organization') {
    if (!auth.orgId) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Organization context required');
    }
    conditions.push(eq(devices.orgId, auth.orgId));
  } else if (auth.scope === 'partner') {
    const orgIds = auth.accessibleOrgIds ?? [];
    if (orgIds.length === 0) {
      return c.json({
        data: [],
        pagination: { page, limit, total: 0 },
        stats: { totalSessions: 0, totalDurationSeconds: 0, avgDurationSeconds: 0 }
      });
    }
    conditions.push(inArray(devices.orgId, orgIds));
    }

    if (query.orgId) {
      if (!auth.canAccessOrg(query.orgId)) {
        return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access to this organization denied');
      }
      conditions.push(eq(devices.orgId, query.orgId));
    }

    if (auth.scope !== 'system') {
      conditions.push(eq(remoteSessions.userId, auth.user.id));
    }

    if (perms?.allowedSiteIds) {
      if (!auth.orgId) {
        return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Organization context required');
      }
      const allowedDeviceIds = await resolveSiteAllowedDeviceIds(auth.orgId, perms);
      if (query.deviceId && !allowedDeviceIds!.includes(query.deviceId)) {
        // D13: 403 must pair with ACCESS_DENIED, not NOT_FOUND — the prose is
        // deliberately ambiguous about whether the device exists (info-hiding),
        // but the CODE has to agree with the STATUS or a client mapping errors
        // by code alone renders a 403 as a 404-shaped "not found" state.
        return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Device not found or access denied');
      }
      if (!allowedDeviceIds || allowedDeviceIds.length === 0) {
        return c.json({
          data: [],
          pagination: { page, limit, total: 0 },
          stats: { totalSessions: 0, totalDurationSeconds: 0, avgDurationSeconds: 0 }
        });
      }
      conditions.push(inArray(devices.siteId, perms.allowedSiteIds));
    }

    // Additional filters
    if (query.deviceId) {
      conditions.push(eq(remoteSessions.deviceId, query.deviceId));
    }

    if (query.userId) {
      if (auth.scope !== 'system' && query.userId !== auth.user.id) {
        return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access denied');
      }
      conditions.push(eq(remoteSessions.userId, query.userId));
    }

    if (query.type) {
      conditions.push(eq(remoteSessions.type, query.type));
    }

    if (query.startDate) {
      conditions.push(gte(remoteSessions.createdAt, new Date(query.startDate)));
    }

    if (query.endDate) {
      conditions.push(lte(remoteSessions.createdAt, new Date(query.endDate)));
    }

    if (query.search) {
      const pattern = `%${escapeLike(query.search)}%`;
      conditions.push(or(ilike(devices.hostname, pattern), ilike(devices.displayName, pattern))!);
    }

    if (query.sessionId) {
      conditions.push(eq(remoteSessions.id, query.sessionId));
    }

    // Only include completed sessions in history
    conditions.push(
      inArray(remoteSessions.status, query.status ? [query.status] : ['disconnected', 'failed'])
    );

    // #15024: a desktop session that the viewer switched to VNC goes on in tunnel
    // sessions of its own. It lasts until the last of them ends, and ends as that one
    // did. Tunnels that never carried a picture (no started_at) do not count.
    const vncParts = sql`FROM ${tunnelSessions}
      WHERE ${tunnelSessions.remoteSessionId} = ${remoteSessions.id}
        AND ${tunnelSessions.type} = 'vnc' AND ${tunnelSessions.startedAt} IS NOT NULL`;
    const allEnded = sql`bool_and(${tunnelSessions.endedAt} IS NOT NULL)`;
    // Nothing ends the row of a tunnel whose API process and device both went away, so
    // one this old counts as ended, at an unknown time, as in deviceActiveSessions.ts.
    const recent = gte(tunnelSessions.createdAt, new Date(Date.now() - REMOTE_SESSION_ACTIVE_MAX_AGE_MS));
    // A session that goes on over VNC is shown as active, so a filter on an ended status leaves it out.
    if (query.status) conditions.push(sql`NOT EXISTS (SELECT 1 ${vncParts} AND ${tunnelSessions.endedAt} IS NULL AND ${recent})`);
    const whereCondition = and(...conditions);

    // No duration while the end is open or unknown: the WebRTC part alone is not it.
    const wholeDuration = sql`(
      SELECT CASE WHEN count(*) = 0 THEN ${remoteSessions.durationSeconds} WHEN ${allEnded} THEN GREATEST(0, round(extract(epoch FROM
        max(${tunnelSessions.endedAt}) - LEAST(${remoteSessions.startedAt}, min(${tunnelSessions.startedAt}))
      )))::int END ${vncParts}
    )`;

    // Get total count and stats
    const countResult = await db
      .select({
        count: sql<number>`count(*)`,
        totalDuration: sql<number>`COALESCE(SUM(${wholeDuration}), 0)`,
        avgDuration: sql<number>`COALESCE(AVG(${wholeDuration}), 0)`,
        // Null when no session reported its bytes: that is not zero bytes.
        totalBytes: sql<string | null>`SUM(${remoteSessions.bytesTransferred})`
      })
      .from(remoteSessions)
      .innerJoin(devices, eq(remoteSessions.deviceId, devices.id))
      .where(whereCondition);

    const total = Number(countResult[0]?.count ?? 0);
    const totalDurationSeconds = Number(countResult[0]?.totalDuration ?? 0);
    const avgDurationSeconds = Number(countResult[0]?.avgDuration ?? 0);
    const totalBytes = countResult[0]?.totalBytes ?? null;

    // What each column shows. The newest-first order after it keeps the pages stable.
    const sortValue = query.sort && {
      started: sql`COALESCE(${remoteSessions.startedAt}, ${remoteSessions.createdAt})`,
      duration: wholeDuration,
      device: sql`lower(COALESCE(NULLIF(${devices.displayName}, ''), ${devices.hostname}))`,
    }[query.sort];
    const sortOrder = sortValue
      ? [query.dir === 'asc' ? sql`${sortValue} ASC NULLS LAST` : sql`${sortValue} DESC NULLS LAST`]
      : [];

    // Get sessions with device and user info
    const sessionsList = await db
      .select({
        id: remoteSessions.id,
        deviceId: remoteSessions.deviceId,
        orgId: devices.orgId,
        orgName: sql<string | null>`(SELECT ${organizations.name} FROM ${organizations} WHERE ${organizations.id} = ${devices.orgId})`,
        userId: remoteSessions.userId,
        type: remoteSessions.type,
        status: remoteSessions.status,
        terminationPhase: remoteSessions.terminationPhase,
        endReason: remoteSessions.endReason,
        errorMessage: remoteSessions.errorMessage,
        startedAt: remoteSessions.startedAt,
        endedAt: remoteSessions.endedAt,
        durationSeconds: sql<number | null>`${wholeDuration}`,
        vnc: sql<VncPart | null>`(
          SELECT json_build_object(
            'open', bool_or(${tunnelSessions.endedAt} IS NULL AND ${recent}),
            'seconds', CASE WHEN ${allEnded}
              THEN GREATEST(0, round(sum(extract(epoch FROM ${tunnelSessions.endedAt} - ${tunnelSessions.startedAt}))))::int END,
            'endedAtMs', CASE WHEN ${allEnded} THEN round(extract(epoch FROM max(${tunnelSessions.endedAt})) * 1000) END,
            'endReason', (array_agg(${tunnelSessions.endReason} ORDER BY ${tunnelSessions.startedAt} DESC))[1],
            'errorMessage', (array_agg(${tunnelSessions.errorMessage} ORDER BY ${tunnelSessions.startedAt} DESC))[1]
          ) ${vncParts} HAVING count(*) > 0
        )`,
        bytesTransferred: remoteSessions.bytesTransferred,
        recordingUrl: remoteSessions.recordingUrl,
        createdAt: remoteSessions.createdAt,
        deviceHostname: devices.hostname,
        deviceDisplayName: devices.displayName,
        deviceOsType: devices.osType,
        userName: users.name,
        userEmail: users.email
      })
      .from(remoteSessions)
      .innerJoin(devices, eq(remoteSessions.deviceId, devices.id))
      .leftJoin(users, eq(remoteSessions.userId, users.id))
      .where(whereCondition)
      .orderBy(...sortOrder, desc(remoteSessions.createdAt), desc(remoteSessions.id))
      .limit(limit)
      .offset(offset);

    return c.json({
      data: sessionsList.map(s => ({
        id: s.id,
        deviceId: s.deviceId,
        userId: s.userId,
        type: s.type,
        // On VNC now: the WebRTC part has ended, the session has not.
        status: s.vnc?.open ? 'active' : s.status,
        terminationPhase: s.terminationPhase ?? 'none',
        // Why it ended (#11839, REMOTE_SESSION_END_REASONS); null on rows that predate it.
        endReason: (s.vnc ? s.vnc.endReason : s.endReason) ?? null,
        errorMessage: (s.vnc ? s.vnc.errorMessage : s.errorMessage) ?? null,
        startedAt: s.startedAt,
        endedAt: s.vnc ? (s.vnc.endedAtMs === null ? null : new Date(s.vnc.endedAtMs)) : s.endedAt,
        durationSeconds: s.durationSeconds,
        // Seconds of it on VNC; null when the viewer never switched, or the end is open or unknown.
        vncSeconds: s.vnc?.seconds ?? null,
        bytesTransferred: s.bytesTransferred ? Number(s.bytesTransferred) : null,
        recordingUrl: s.recordingUrl,
        createdAt: s.createdAt,
        device: {
          hostname: s.deviceHostname,
          displayName: s.deviceDisplayName,
          osType: s.deviceOsType,
          orgId: s.orgId,
          orgName: s.orgName ?? null
        },
        user: {
          name: s.userName,
          email: s.userEmail
        }
      })),
      pagination: { page, limit, total },
      stats: {
        totalSessions: total,
        totalDurationSeconds,
        avgDurationSeconds: Math.round(avgDurationSeconds),
        totalBytesTransferred: totalBytes === null ? null : Number(totalBytes)
      }
    });
  }
);

// GET /remote/sessions/:id - Get session details
sessionRoutes.get(
  '/sessions/:id',
  requireScope('organization', 'partner', 'system'),
  // Populates c.get('permissions') so the allowedSiteIds site narrowing below runs (dead under requireScope alone — #1051 detector).
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('param', sessionIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: sessionId } = c.req.valid('param');

    // Skip reserved routes
    if (['history'].includes(sessionId)) {
      return c.notFound();
    }

    const result = await getSessionWithOrgCheck(sessionId, auth);
    if (!result) {
      return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Session not found');
    }

    const { session, device } = result;

    // Site-scope is an app-layer-only authz axis (`permissions.allowedSiteIds`);
    // RLS does NOT defend it. `getSessionWithOrgCheck` only org-gates (unlike
    // `getDeviceWithOrgCheck`), so re-enforce site scope here before returning
    // webrtcOffer/answer/iceCandidates/recordingUrl. Fail closed on null siteId.
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds && (typeof device.siteId !== 'string' || !canAccessSite(perms, device.siteId))) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access to this site denied');
    }

    if (!hasSessionOwnership(auth, session.userId)) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access denied');
    }

    // Get user info
    const [user] = await db
      .select({ name: users.name, email: users.email })
      .from(users)
      .where(eq(users.id, session.userId))
      .limit(1);

    return c.json({
      id: session.id,
      deviceId: session.deviceId,
      userId: session.userId,
      type: session.type,
      status: session.status,
      // 'pending' = a terminal decision committed server-side but
      // the agent has not yet acknowledged the stop. The web UI must not
      // render such a session as connected.
      terminationPhase: session.terminationPhase ?? 'none',
      // Why it ended (#11839, REMOTE_SESSION_END_REASONS); null on rows that predate it.
      endReason: session.endReason ?? null,
      webrtcOffer: session.webrtcOffer,
      webrtcAnswer: session.webrtcAnswer,
      iceCandidates: session.iceCandidates,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      durationSeconds: session.durationSeconds,
      bytesTransferred: session.bytesTransferred ? Number(session.bytesTransferred) : null,
      recordingUrl: session.recordingUrl,
      errorMessage: session.errorMessage,
      createdAt: session.createdAt,
      device: {
        id: device.id,
        hostname: device.hostname,
        osType: device.osType,
        status: device.status
      },
      user: user ? { name: user.name, email: user.email } : null
    });
  }
);

// POST /remote/sessions/:id/ws-ticket - Mint one-time WS ticket for terminal/desktop sessions
sessionRoutes.post(
  '/sessions/:id/ws-ticket',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', sessionIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: sessionId } = c.req.valid('param');

    const result = await getSessionWithOrgCheck(sessionId, auth);
    if (!result) {
      return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Session not found');
    }

    const { session, device } = result;
    if (!hasSessionOwnership(auth, session.userId)) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access denied');
    }

    if (session.type !== 'terminal' && session.type !== 'desktop') {
      return c.json({ error: 'WebSocket ticket only supported for terminal or desktop sessions' }, 400);
    }

    if (!['pending', 'connecting', 'active'].includes(session.status)) {
      return c.json({
        error: 'Cannot mint WebSocket ticket for session in current state',
        status: session.status
      }, 400);
    }
    const capabilityDenial = await currentSessionCapabilityDenial(c, session, device);
    if (capabilityDenial) return capabilityDenial;

    try {
      const ticket = await createWsTicket({
        sessionId: session.id,
        sessionType: session.type,
        userId: auth.user.id,
        mfaSatisfied: true,
        agentId: device.agentId,
        // Task 16: bind to issuer's trusted IP + UA so a stolen 60s
        // ticket can't be redeemed from a different network position.
        ip: getTrustedClientIp(c),
        userAgent: c.req.header('user-agent') ?? '',
      });
      return c.json(ticket);
    } catch (error) {
      console.error('[remote] Failed to create WS ticket:', error);
      return c.json({ error: 'Unable to create WebSocket ticket. Please try again later.' }, 503);
    }
  }
);

// POST /remote/sessions/:id/desktop-connect-code - Mint one-time desktop connect code for deep links
sessionRoutes.post(
  '/sessions/:id/desktop-connect-code',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', sessionIdParamSchema),
  async (c) => {
    c.header('Cache-Control', 'no-store');
    const auth = c.get('auth');
    const { id: sessionId } = c.req.valid('param');

    const result = await getSessionWithOrgCheck(sessionId, auth);
    if (!result) {
      return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Session not found');
    }

    const { session, device } = result;
    if (!hasSessionOwnership(auth, session.userId)) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access denied');
    }

    if (session.type !== 'desktop') {
      return c.json({ error: 'Desktop connect code only supported for desktop sessions' }, 400);
    }

    if (!['pending', 'connecting', 'active'].includes(session.status)) {
      return c.json({
        error: 'Cannot mint desktop connect code for session in current state',
        status: session.status
      }, 400);
    }
    const capabilityDenial = await currentSessionCapabilityDenial(c, session, device);
    if (capabilityDenial) return capabilityDenial;

    try {
      const code = await createDesktopConnectCode({
        sessionId: session.id,
        userId: auth.user.id,
        email: auth.user.email
      });

      return c.json(code);
    } catch (error) {
      console.error('[remote] Failed to create desktop connect code:', error);
      return c.json({ error: 'Unable to create desktop connect code. Please try again later.' }, 503);
    }
  }
);

// GET /remote/ice-servers - Get ICE server configuration (including TURN credentials)
sessionRoutes.get(
  '/ice-servers',
  requireScope('organization', 'partner', 'system'),
  zValidator('query', iceServersQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { sessionId } = c.req.valid('query');

    const result = await getSessionWithOrgCheck(sessionId, auth);
    if (!result) {
      return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Session not found');
    }

    const { session, device } = result;
    if (session.type !== 'desktop') {
      return c.json({ error: 'ICE servers are only available for desktop sessions' }, 400);
    }

    if (!hasSessionOwnership(auth, session.userId)) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access denied');
    }

    // `disconnected` is intentionally excluded — a
    // historical, ended session must not be able to mint fresh TURN
    // credentials indefinitely. This mirrors the live-state check the WS
    // twin (`desktopWs.ts`) already applies before it reaches `getIceServers`.
    if (!['pending', 'connecting', 'active'].includes(session.status)) {
      return c.json({
        error: 'Cannot fetch ICE servers for session in current state',
        status: session.status
      }, 400);
    }
    const capabilityDenial = await currentSessionCapabilityDenial(c, session, device);
    if (capabilityDenial) return capabilityDenial;

    // bound how often
    // a single caller can mint TURN credentials, independent of session
    // state, so a live/owned session can't be used to hammer the relay quota.
    const mintRateLimit = await checkTurnCredentialMintRateLimit(auth.user.id);
    if (!mintRateLimit.allowed) {
      return jsonError(c, 429, ERROR_CODES.RATE_LIMITED, 'Too many ICE server requests. Please try again later.');
    }

    const icePlan = await resolveDesktopIcePlan(device.id, {
      sessionId: session.id,
      userId: session.userId,
      deviceId: session.deviceId,
    });
    if (!icePlan.ok) return c.json({ error: icePlan.error, code: icePlan.code }, 409);
    return c.json({
      iceServers: icePlan.iceServers,
      ...(icePlan.relayOnly ? { relayOnly: true } : {}),
    });
  }
);

// POST /remote/sessions/:id/offer - Submit WebRTC offer (from web client)
sessionRoutes.post(
  '/sessions/:id/offer',
  requireScope('organization', 'partner', 'system'),
  // Populates c.get('permissions') so the allowedSiteIds site narrowing below runs (dead under requireScope alone — #1051 detector).
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('param', sessionIdParamSchema),
  zValidator('json', webrtcOfferSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: sessionId } = c.req.valid('param');
    const data = c.req.valid('json');

    const result = await getSessionWithOrgCheck(sessionId, auth);
    if (!result) {
      return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Session not found');
    }

    const { session, device } = result;

    // Site-scope is an app-layer-only authz axis (`permissions.allowedSiteIds`);
    // RLS does NOT defend it. `getSessionWithOrgCheck` only org-gates, unlike
    // `getDeviceWithOrgCheck`, so re-enforce site scope here. A null device
    // siteId is treated as denied for a site-restricted caller. Finding #2.
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds && (typeof device.siteId !== 'string' || !canAccessSite(perms, device.siteId))) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access to this site denied');
    }

    if (!hasSessionOwnership(auth, session.userId)) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access denied');
    }

    // WebRTC offer/answer is a desktop-stream primitive (screen view + input).
    // Its siblings (ws-ticket, connect-code) already refuse a non-desktop
    // session explicitly; this route derived its capability from
    // `session.type` below with no such guard, so a `type:'terminal'` session
    // — created under a policy that allows `remoteTools` but NOT
    // `webrtcDesktop` — could still reach the desktop-capable path once its
    // type happened not to equal `'desktop'` in the ternary below (any
    // non-desktop type silently fell through to `remoteTools`, the wrong
    // capability for a WebRTC offer). Reject explicitly instead of letting
    // the type flow into the capability ternary.
    if (session.type !== 'desktop') {
      return c.json({ error: 'WebRTC offer only supported for desktop sessions' }, 400);
    }

    // Re-enforce the remote-access policy at offer time, not just at session
    // creation. Disabling the webrtcDesktop / remoteTools policy must stop a
    // holder of an existing session from (re)starting a live stream — the
    // creation-time check (POST /sessions) is otherwise the only gate and is
    // bypassed by re-offering on an existing session id. Finding #1.
    {
      const capability = session.type === 'desktop' ? 'webrtcDesktop' as const : 'remoteTools' as const;
      const policyCheck = await checkRemoteAccess(device.id, capability);
      if (!policyCheck.allowed) {
        return c.json({
          error: policyCheck.reason,
          // A parked device carries its own code (DEVICE_PENDING_ASSIGNMENT).
          code: policyCheck.code ?? 'REMOTE_ACCESS_POLICY_DENIED',
          capability,
          policyName: policyCheck.policyName,
        }, 403);
      }
    }

    // Never resurrect an ended session: a 'disconnected'/'failed' row must not
    // be flipped back to connecting by a lingering offer/token — the client
    // creates a fresh session to reconnect. Only genuine in-flight states are
    // accepted. Finding #5.
    if (!['pending', 'connecting', 'active'].includes(session.status)) {
      return c.json({
        error: 'Cannot submit offer for session in current state',
        status: session.status
      }, 400);
    }

    // Send start_desktop command to agent with the offer and ICE servers
    // The agent will create a pion PeerConnection and return the answer
    if (!device.agentId) {
      console.error(`[Remote] Device ${device.id} has no agentId, cannot send start_desktop for session ${sessionId}`);
      // 500, not 502: this is our own state defect (a device row with no
      // agentId), and a 502 body is replaced by Cloudflare's branded page.
      return jsonError(c, 500, ERROR_CODES.AGENT_EXECUTION_FAILED, 'Device has no agent connection identifier');
    }

    // Look up GPU vendor from device hardware inventory
    let gpuVendor: string | undefined;
    try {
      // Savepoint so a failed read does not abort the request transaction (#11203).
      const [hw] = await withDbTransaction(async () => db.select({ gpuModel: deviceHardware.gpuModel })
        .from(deviceHardware)
        .where(eq(deviceHardware.deviceId, device.id))
        .limit(1));
      if (hw?.gpuModel) {
        const g = hw.gpuModel.toLowerCase();
        if (g.includes('nvidia') || g.includes('geforce') || g.includes('quadro') || g.includes('rtx')) {
          gpuVendor = 'nvidia';
        } else if (g.includes('radeon') || g.includes('amd')) {
          gpuVendor = 'amd';
        } else if (g.includes('intel') || g.includes('uhd') || g.includes('iris')) {
          gpuVendor = 'intel';
        }
      }
    } catch { /* non-fatal — encoder auto-detects */ }

    // Resolve the agent-enforced desktop policy (clipboard direction gates +
    // idle / max-duration limits) and ship it in the start payload so the agent
    // can enforce it locally — the viewer is untrusted. Findings #2 and #7.
    const desktopPolicy = await resolveDesktopSessionPolicy(device.id);

    // Resolve the consent/notification prompt policy for this device and the
    // redacted technician identity, then ship it in the start payload so the
    // agent can render the consent/notification prompt to the end user before
    // capture starts. The agent enforces consent/deny because the viewer is
    // untrusted. Undefined when the policy is `off` (a fully silent session
    // ships no prompt block at all). Shared with the viewer-token WS offer
    // handler (desktopWs.ts). Remote-session consent.
    let prompt: Awaited<ReturnType<typeof buildRemoteSessionPromptPayload>>;
    try {
      prompt = await buildRemoteSessionPromptPayload(device, session.userId);
    } catch (error) {
      // The prompt policy could not be established; starting anyway could drop
      // a consent requirement, so refuse (the resolver already logged it).
      if (error instanceof RemoteSessionPromptPolicyError) {
        return c.json({
          error: REMOTE_PROMPT_POLICY_UNAVAILABLE_MESSAGE,
          code: REMOTE_PROMPT_POLICY_UNAVAILABLE_CODE,
        }, 503);
      }
      throw error;
    }
    // A consent-mode start needs an agent that runs the consent prompt; an
    // older agent drops the prompt block and streams without asking. Refuse
    // before the start intent is committed or anything is dispatched.
    if (requiresConsentCapableAgent(prompt, device)) {
      return c.json({
        error: CONSENT_UPGRADE_REQUIRED_MESSAGE,
        code: CONSENT_UPGRADE_REQUIRED_CODE,
      }, 409);
    }
    // Refuse an isolated session before committing a start intent or minting a lease.
    // This route already runs inside the request's DB access context.
    const icePlan = await resolveDesktopIcePlan(device.id, {
      sessionId,
      userId: session.userId,
      deviceId: session.deviceId,
    });
    if (!icePlan.ok) return c.json({ error: icePlan.error, code: icePlan.code }, 409);

    // Before any side effect, and after every policy that can refuse the start:
    // it must be sent by the process that holds the agent's socket (#13656 W3a2).
    if (agentOnAnotherProcess(c, device.agentId)) {
      return jsonError(c, 503, ERROR_CODES.DEVICE_UNREACHABLE, 'Agent is not currently connected. Please verify the device is online and try again.');
    }

    const promptMode = prompt?.mode === 'consent' || prompt?.mode === 'notify' ? prompt.mode : 'off';
    const startCommandId = createDesktopStartCommandId(sessionId);

    // Publish the offer, prompt mode and one-off command identity together,
    // under a row lock that also bumps the start generation.
    // A later re-offer replaces the identity, so an answer from the superseded
    // agent command cannot win the result compare-and-set; the generation is
    // what orders this start against a terminal decision.
    const startIntent = await commitDesktopStartIntent({
      sessionId,
      startCommandId,
      promptMode,
      // Bound with the generation so the answer path can refuse an
      // unsolicited-consent start this policy did not allow (#6819).
      consentUnavailableBehavior: boundConsentUnavailableBehavior(prompt),
      offer: data.offer,
    });

    if (!startIntent.ok) {
      if (startIntent.reason === 'not_found') {
        return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Session not found');
      }
      if (startIntent.reason === 'terminal') {
        return c.json({
          error: 'This session has already been ended',
          code: 'SESSION_TERMINAL',
        }, 409);
      }
      if (startIntent.reason === 'start_in_flight') {
        // #8947: a concurrent second offer for a start still waiting on its
        // answer — refused, not superseded (see the viewer-token twin).
        return c.json({
          error: startIntentDenialMessage(startIntent.reason),
          code: startIntentDenialCode(startIntent.reason),
        }, 409);
      }
      return jsonError(c, 409, ERROR_CODES.CONFLICT, 'Session state changed while submitting offer');
    }

    // Every exit below that does not hand the start to the agent — a refusal,
    // an unreachable agent, or a throw — drops this start's in-flight marker,
    // so the viewer's retry is not refused as a duplicate of a start the
    // agent never received (#8947).
    let dispatched = false;
    try {
      const startGeneration = startIntent.generation;

      await logSessionAudit(
        'session_offer_submitted',
        auth.user.id,
        device.orgId,
        {
          sessionId,
          type: session.type,
          startCommandId,
          promptMode,
          startGeneration: formatDesktopGeneration(startGeneration),
        },
        getTrustedClientIpOrUndefined(c)
      );

      // Fail-closed revocation lease. Without a lease-capable agent there is no
      // way to end this peer-to-peer session once authorization changes, so the
      // start is refused rather than run unrevokable.
      const leaseResult = await prepareRevocationLeaseForStart(sessionId);
      if (!leaseResult.ok) {
        if (leaseResult.reason === 'agent_upgrade_required') {
          return c.json({
            error: AGENT_UPGRADE_REQUIRED_MESSAGE,
            code: AGENT_UPGRADE_REQUIRED_CODE,
          }, 503);
        }
        return c.json({
          error: 'Unable to authorize this remote session right now. Please try again.',
          code: 'lease_unavailable',
        }, 503);
      }

      // Re-read generation + phase immediately before publication. An End that
      // committed while the lease was being minted supersedes this start, and the
      // command must not go out at all. This narrows the window to microseconds;
      // the endpoint fence (W04/W05) is what closes it.
      const stillCurrent = await assertDesktopStartIntentCurrent(sessionId, startGeneration);
      if (!stillCurrent.ok) {
        return c.json({
          error: 'This session was ended while the stream was starting',
          code: startIntentDenialCode(stillCurrent.reason),
        }, 409);
      }

      const agentReachable = sendCommandToAgent(device.agentId, {
        id: startCommandId,
        type: 'start_desktop',
        payload: {
          sessionId,
          startGeneration: formatDesktopGeneration(startGeneration),
          offer: data.offer,
          iceServers: icePlan.iceServers,
          ...(icePlan.relayOnly ? { relayOnly: true } : {}),
          clipboard: desktopPolicy.clipboard,
          blankWallpaper: desktopPolicy.blankWallpaper,
          idleTimeoutMinutes: desktopPolicy.idleTimeoutMinutes,
          maxSessionDurationHours: desktopPolicy.maxSessionDurationHours,
          revocationLease: leaseResult.lease,
          ...(data.displayIndex != null ? { displayIndex: data.displayIndex } : {}),
          ...(data.targetSessionId != null ? { targetSessionId: data.targetSessionId } : {}),
          ...(gpuVendor ? { gpuVendor } : {}),
          ...(prompt ? { prompt } : {})
        }
      });

      if (!agentReachable) {
        console.warn(`[Remote] Agent ${device.agentId} not connected, cannot send start_desktop for session ${sessionId}`);
        // It may have moved since the check above; then the answer names where.
        agentOnAnotherProcess(c, device.agentId);
        // 503, not 502: the device is temporarily unreachable, which is exactly
        // what 503 means — and unlike 502 the body survives Cloudflare.
        return jsonError(c, 503, ERROR_CODES.DEVICE_UNREACHABLE, 'Agent is not currently connected. Please verify the device is online and try again.');
      }
      dispatched = true;

      return c.json({
        id: sessionId,
        status: 'connecting',
        webrtcOffer: data.offer,
        // Where the client posts the late ICE candidates of this offer.
        ...servedBySlot(),
      });
    } finally {
      if (!dispatched) await releaseDesktopStartInFlight(sessionId, startCommandId);
    }
  }
);

// POST /remote/sessions/:id/lease/renew - Revocation-lease renewal.
//
// The live authorization recheck for a desktop session: session still live,
// user still active, membership still present, permissions epoch unchanged,
// device still inside the caller's site ceiling, MFA still satisfied, hard
// deadline not passed. Session owner only.
//
// Answers:
//   200 { status: 'renewed', ... }            keep streaming
//   403 { status: 'revoked', reason }         stop NOW (the row is already
//                                             disconnected and the agent has
//                                             been signalled through the relay)
//   503 { code: 'lease_unavailable' }         infrastructure blip — the caller
//                                             rides its grace window, and the
//                                             session row is deliberately NOT
//                                             touched.
sessionRoutes.post(
  '/sessions/:id/lease/renew',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', sessionIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: sessionId } = c.req.valid('param');

    const result = await renewRevocationLease(sessionId, {
      // System-scope callers (internal tooling) are not bound to a session
      // owner; every human caller is.
      ...(auth.scope === 'system' ? {} : { expectUserId: auth.user.id }),
    });

    switch (result.status) {
      case 'renewed':
        return c.json({
          status: 'renewed',
          expiresAt: result.expiresAt,
          hardDeadline: result.hardDeadline,
          renewEverySec: result.renewEverySec,
          graceSec: result.graceSec,
        });
      case 'revoked':
        return c.json({ status: 'revoked', reason: result.reason }, 403);
      case 'forbidden':
        return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access denied');
      default:
        return c.json({
          error: 'Unable to verify session authorization right now.',
          code: 'lease_unavailable',
        }, 503);
    }
  }
);

// POST /remote/sessions/:id/ice - Add ICE candidate
sessionRoutes.post(
  '/sessions/:id/ice',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', sessionIdParamSchema),
  zValidator('json', iceCandidateSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: sessionId } = c.req.valid('param');
    const data = c.req.valid('json');

    const result = await getSessionWithOrgCheck(sessionId, auth);
    if (!result) {
      return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Session not found');
    }

    const { session, device } = result;
    if (!hasSessionOwnership(auth, session.userId)) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access denied');
    }
    const capabilityDenial = await currentSessionCapabilityDenial(c, session, device);
    if (capabilityDenial) return capabilityDenial;

    // Only the process that holds the agent's socket can pass it on; another
    // one must not accept it and drop it (#13656 W3a2).
    if (device.agentId && agentOnAnotherProcess(c, device.agentId)) {
      return jsonError(c, 503, ERROR_CODES.DEVICE_UNREACHABLE, 'Agent is not currently connected. Please verify the device is online and try again.');
    }

    // Same trickle path as the viewer-token route (#9182): stored against the
    // session's current start and relayed to the agent hosting it.
    const submitted = await submitViewerIceCandidate({
      session,
      agentId: device.agentId ?? null,
      candidate: data.candidate,
      send: sendDesktopIceCandidateToAgent,
    });
    if (!submitted.ok) {
      return c.json({
        error: 'Cannot add ICE candidate for session in current state',
        status: session.status
      }, 400);
    }

    return c.json({
      id: sessionId,
      iceCandidatesCount: submitted.iceCandidatesCount,
      forwarded: submitted.forwarded,
    });
  }
);

// POST /remote/sessions/:id/end - End session
sessionRoutes.post(
  '/sessions/:id/end',
  requireScope('organization', 'partner', 'system'),
  // Populates c.get('permissions') so the site gate below is provably live
  // from this route's OWN chain (#1051 detector). The parent router
  // (routes/remote/index.ts) already applies the identical gate to /remote/*,
  // so this adds no new authority requirement and cannot lock anyone out — it
  // states the dependency locally instead of inheriting it from a mount the
  // file-local analyzer cannot see, and keeps the gate live if that mount ever
  // changes. REMOTE_ACCESS rather than DEVICES_READ: it is the permission this
  // surface already requires.
  requirePermission(PERMISSIONS.REMOTE_ACCESS.resource, PERMISSIONS.REMOTE_ACCESS.action),
  zValidator('param', sessionIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: sessionId } = c.req.valid('param');
    const body: { bytesTransferred?: number; recordingUrl?: string } = await c.req
      .json<{ bytesTransferred?: number; recordingUrl?: string }>()
      .catch(() => ({}));

    const result = await getSessionWithOrgCheck(sessionId, auth);
    if (!result) {
      return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Session not found');
    }

    const { session, device } = result;
    if (!hasSessionOwnership(auth, session.userId)) {
      return jsonError(c, 403, ERROR_CODES.ACCESS_DENIED, 'Access denied');
    }

    // Re-enforce the CURRENT site ceiling: a caller narrowed away from this
    // device's site after the session started must not be able to drive its
    // lifecycle. Deliberately site-scope only, NOT the full
    // `currentSessionCapabilityDenial`: End is a de-escalation, so a disabled
    // remote-access policy must never be able to strand a live stream by
    // blocking the one call that tears it down.
    const siteDenial = currentSessionSiteDenial(c, device);
    if (siteDenial) return siteDenial;

    // Both End guards — this pre-check and the UPDATE predicate below — are
    // driven off ACTIVE_REMOTE_SESSION_STATUSES so they can never disagree.
    // They did: the old literal here rejected only `disconnected`/`failed`,
    // so a `denied` row (the sixth enum value) sailed past and had its
    // terminal verdict rewritten as an operator-initiated `disconnected`.
    if (!(ACTIVE_REMOTE_SESSION_STATUSES as readonly string[]).includes(session.status)) {
      return c.json({
        error: 'Session is already ended',
        status: session.status
      }, 400);
    }

    let recordingUrl: string | null;
    try {
      recordingUrl = normalizeRecordingUrl(body.recordingUrl, {
        requestOrigin: new URL(c.req.url).origin,
      });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Invalid recordingUrl' }, 400);
    }

    // The status-guarded terminal write, viewer token revocation and agent
    // stop are shared with the desktop viewer's hang-up route (#11931).
    const ended = await endRemoteSessionAsOperator({
      session,
      device,
      bytesTransferred: body.bytesTransferred,
      recordingUrl,
      logTag: 'remote/sessions',
    });
    if (!ended.ok) {
      if (ended.reason === 'not_found') {
        return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'Session not found');
      }
      // Lost the race: same shape as the pre-UPDATE guard above, so a client
      // sees one contract regardless of which side of the race it landed on.
      return c.json({
        error: 'Session is already ended',
        status: ended.status
      }, 400);
    }
    const { updated, terminalGeneration, durationSeconds, viewerRevocationError } = ended;

    // Log audit event
    await logSessionAudit(
      'session_ended',
      auth.user.id,
      device.orgId,
      {
        sessionId,
        deviceId: device.id,
        deviceHostname: device.hostname,
        type: session.type,
        durationSeconds
      },
      getTrustedClientIpOrUndefined(c)
    );

    if (viewerRevocationError) {
      throw viewerRevocationError;
    }

    // Still 200, not 202: callers that treat 200 as "ended" keep working. The
    // phase is additive — 'pending' until the agent acknowledges the stop,
    // 'confirmed' after — and the generation is a decimal string, never a
    // JSON number.
    return c.json({
      id: updated.id,
      status: updated.status,
      endedAt: updated.endedAt,
      durationSeconds: updated.durationSeconds,
      bytesTransferred: updated.bytesTransferred ? Number(updated.bytesTransferred) : null,
      terminationPhase: updated.terminationPhase,
      terminalGeneration: formatDesktopGeneration(terminalGeneration),
    });
  }
);
