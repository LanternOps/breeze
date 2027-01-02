import { refuseBitLockerChoiceMisuse } from './devices/bitLockerChoiceGuard';
import { isDeviceOwned } from '../services/alertOwner';
import { Hono, type Context } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { scriptParametersSchema } from '@breeze/shared';
import { and, asc, desc, eq, gte, ilike, inArray, like, ne, or, sql } from 'drizzle-orm';
import { createHash } from 'crypto';
import { db, withDbTransaction } from '../db';
import {
  aiSessions,
  alerts,
  alertRules,
  alertTemplates,
  deviceCommands,
  deviceNetwork,
  devices,
  mobileDevices,
  organizations,
  sites,
  tickets
} from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope, withAuthDbAccessContext, type AuthContext } from '../middleware/auth';
import { userRateLimit } from '../middleware/userRateLimit';
import { setCooldown } from '../services/alertCooldown';
import {
  ALERT_ACKNOWLEDGE_CAS_LOST_MESSAGE,
  ALERT_CAS_LOST_MESSAGE,
  buildAcknowledgeAlertCas,
  buildResolveAlertCas,
} from '../services/alertService';
import { lifecycleForAlert } from '../services/alertLifecycle/resolve';
import { writeRouteAudit } from '../services/auditEvents';
import { publishEvent } from '../services/eventBus';
import { escapeLike } from '../utils/sql';
import { canAccessSite, hasPermission, PERMISSIONS, type UserPermissions } from '../services/permissions';
import { dispatchWake } from '../services/wakeOnLan';
import { executeScriptOnDevices } from '../services/scriptExecution';
import { getTrustedClientIpOrUndefined } from '../services/clientIp';
import { emitAlertStateFeedback } from '../services/mlFeedbackEmitters';
import { resolveMobileInstallationId } from '../services/mobileDeviceBinding';
import { holdLiveSession, planMobileDeviceId, saltDeviceId, unregisterMobileDevices } from '../services/mobileDeviceIdentity';
import { captureMessage } from '../services/sentry';
import { createReportThrottle } from '../utils/reportThrottle';
import { isPgUniqueViolation } from '../utils/pgErrors';
import { UUID_REGEX } from '../utils/uuid';
import {
  assertDeviceExecuteAllowed,
  TrustDeniedError,
} from '../services/partnerTrust.commands';
import {
  assertCommandDeliverable,
  ParkedDeviceCommandRefusedError,
} from '../services/unassignedPool/deliveryEligibility';
import { assertDeviceTenantAcceptsCommand, TenantInactiveCommandRefusedError } from '../services/tenantWorkEligibility';
import { trustDenyBody } from '../services/partnerTrust';
// Shared with the web device routes rather than re-declared locally. This file
// used to carry a byte-identical private copy, which is precisely why the #2968
// uuid guard — added to the shared helper — silently did not apply to
// POST /mobile/devices/:id/actions. One definition, one guard.
import { getDeviceWithOrgCheck } from './devices/helpers';
import { alertSiteScopeByDeviceIds, alertTopologySiteGate } from './alerts/helpers';
import { topologySessionAccessCondition } from '../services/topology/aiSessionAccess';

import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
import { wakeFailureStatus } from '../services/wakeFailureStatus';
import {
  bitLockerAgentTooOldMessage,
  BITLOCKER_SUSPEND_DELAY_MESSAGE,
  decideRestartBitLocker,
} from '../services/restartBitLocker';
import { withRestartSuspendKey } from '../services/restartSuspendFence';
export const mobileRoutes = new Hono();
const requireMobileAlertRead = requirePermission(PERMISSIONS.ALERTS_READ.resource, PERMISSIONS.ALERTS_READ.action);
const requireMobileAlertAcknowledge = requirePermission(PERMISSIONS.ALERTS_ACKNOWLEDGE.resource, PERMISSIONS.ALERTS_ACKNOWLEDGE.action);
const requireMobileAlertWrite = requirePermission(PERMISSIONS.ALERTS_WRITE.resource, PERMISSIONS.ALERTS_WRITE.action);
const requireMobileDeviceRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireMobileDeviceExecute = requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action);

// Device Details v1 fields (#5140, decision #5117-2): "open" for the
// mobile device row's alert/ticket counts means "still needs attention" —
// mirrors the /summary endpoint's active+acknowledged bucket, not the full
// history (excludes resolved/dismissed/suppressed).
const OPEN_ALERT_STATUSES = ['active', 'acknowledged'] as const;
// Same status set as services/portal/ticketReadModel.ts's OPEN_TICKET_STATUSES
// and services/ticketService.ts's ADDIN_OPEN_STATUSES — both module-private,
// so kept local here rather than importing either.
const OPEN_TICKET_STATUSES = ['new', 'open', 'pending', 'on_hold'] as const;

/** One device_network row as read for LAN-IP ranking below. */
interface LanIpCandidate {
  deviceId: string;
  ipAddress: string | null;
  ipType: string;
  isPrimary: boolean;
  interfaceName: string;
}

// APIPA/link-local/loopback — worse than useless in a scan column. Mirrors
// the ILIKE/LIKE set in devices/core.ts's LAN-IP lateral (#2503).
function isUnroutableIp(ip: string): boolean {
  return ip.startsWith('169.254.') || ip.startsWith('127.') || ip.toLowerCase().startsWith('fe80:') || ip === '::1';
}

/**
 * Best-first comparator for a device's candidate LAN addresses: is_primary
 * first, IPv4 before IPv6, routable before APIPA/link-local/loopback,
 * interface name as a stable tiebreak. Same ranking as devices/core.ts's
 * per-page LATERAL join (#2503), done here in application code (over a plain
 * batched SELECT) rather than a second SQL LATERAL, since device_network rows
 * per page are few enough that ranking in JS avoids a raw sql`` query in this
 * route.
 */
function compareLanCandidates(a: LanIpCandidate, b: LanIpCandidate): number {
  if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
  const aV4 = a.ipType === 'ipv4';
  const bV4 = b.ipType === 'ipv4';
  if (aV4 !== bV4) return aV4 ? -1 : 1;
  const aUnroutable = isUnroutableIp(a.ipAddress!);
  const bUnroutable = isUnroutableIp(b.ipAddress!);
  if (aUnroutable !== bUnroutable) return aUnroutable ? 1 : -1;
  return a.interfaceName.localeCompare(b.interfaceName);
}

/**
 * Batched lookups for the Device Details v1 fields (#5140) — one LAN-IP pick
 * plus two GROUP BY counts per page, keyed by device id. Each is a SEPARATE
 * query from the main device-row select (never a LEFT JOIN on it), so a
 * device with many network interfaces, alerts, or tickets can never fan the
 * page's row count out — verified by
 * "...without fanning out the row" in mobile.test.ts.
 *
 * Each of the three lookups is independently fault-isolated: a failure in
 * any one (a lock/timeout blip on `device_network`/`alerts`/`tickets`, say)
 * must not 500 the whole device list when the core device-row query already
 * succeeded — this is pure enrichment on top of an otherwise-working page.
 * The count maps are `| null` on failure (never silently coerced to an empty
 * map) specifically so the caller can tell "the query failed" apart from
 * "the query succeeded and found zero open alerts/tickets" — collapsing
 * those into the same `0` would render a false "Open alerts · 0" for a
 * device that may have several unresolved critical alerts.
 */
async function loadDeviceDetailsV1Fields(deviceIds: string[], allowedSiteIds?: string[]): Promise<{
  lanIpByDevice: Map<string, string>;
  openAlertCountByDevice: Map<string, number> | null;
  openTicketCountByDevice: Map<string, number> | null;
}> {
  const lanIpByDevice = new Map<string, string>();

  if (deviceIds.length === 0) {
    return { lanIpByDevice, openAlertCountByDevice: new Map(), openTicketCountByDevice: new Map() };
  }

  try {
    // Savepoint so a failed statement rolls back and the request transaction survives (#11203).
    const networkRows = await withDbTransaction(async () => db
      .select({
        deviceId: deviceNetwork.deviceId,
        ipAddress: deviceNetwork.ipAddress,
        ipType: deviceNetwork.ipType,
        isPrimary: deviceNetwork.isPrimary,
        interfaceName: deviceNetwork.interfaceName
      })
      .from(deviceNetwork)
      .where(and(inArray(deviceNetwork.deviceId, deviceIds), sql`${deviceNetwork.ipAddress} IS NOT NULL`)));

    const candidatesByDevice = new Map<string, LanIpCandidate[]>();
    for (const row of networkRows) {
      if (!row.ipAddress) continue;
      const list = candidatesByDevice.get(row.deviceId) ?? [];
      list.push(row as LanIpCandidate);
      candidatesByDevice.set(row.deviceId, list);
    }
    for (const [deviceId, candidates] of candidatesByDevice) {
      const best = candidates.slice().sort(compareLanCandidates)[0];
      if (best?.ipAddress) lanIpByDevice.set(deviceId, best.ipAddress);
    }
  } catch (error) {
    // Degrades to "no LAN IP known" for this page — indistinguishable from a
    // device that genuinely has none, which is an acceptable fallback (unlike
    // the counts below, there's no "confirmed zero" reading for an IP).
    console.error('[MobileRoutes] Failed to load LAN IPs for device list:', error);
  }

  let openAlertCountByDevice: Map<string, number> | null = new Map();
  try {
    // Savepoint so a failed statement rolls back and the request transaction survives (#11203).
    const alertCountRows = await withDbTransaction(async () => db
      .select({ deviceId: alerts.deviceId, count: sql<number>`count(*)::int` })
      .from(alerts)
      // A site-owned topology alert counts on its origin device only when its
      // OWNING topology site is in the caller's scope (M3-D6).
      .where(and(inArray(alerts.deviceId, deviceIds), inArray(alerts.status, OPEN_ALERT_STATUSES), alertTopologySiteGate(allowedSiteIds)))
      .groupBy(alerts.deviceId));
    for (const row of alertCountRows) {
      if (isDeviceOwned(row)) openAlertCountByDevice.set(row.deviceId, Number(row.count));
    }
  } catch (error) {
    console.error('[MobileRoutes] Failed to load open alert counts for device list:', error);
    openAlertCountByDevice = null;
  }

  let openTicketCountByDevice: Map<string, number> | null = new Map();
  try {
    // Savepoint so a failed statement rolls back and the request transaction survives (#11203).
    const ticketCountRows = await withDbTransaction(async () => db
      .select({ deviceId: tickets.deviceId, count: sql<number>`count(*)::int` })
      .from(tickets)
      .where(and(inArray(tickets.deviceId, deviceIds), inArray(tickets.status, OPEN_TICKET_STATUSES)))
      .groupBy(tickets.deviceId));
    for (const row of ticketCountRows) {
      // tickets.deviceId is nullable in general, but inArray(...) above
      // already excludes NULL rows (`NULL IN (...)` is never true in SQL) —
      // this guard can't actually trip today. Kept as defense-in-depth
      // against a future refactor (e.g. a LEFT JOIN) loosening that filter.
      if (row.deviceId) openTicketCountByDevice.set(row.deviceId, Number(row.count));
    }
  } catch (error) {
    console.error('[MobileRoutes] Failed to load open ticket counts for device list:', error);
    openTicketCountByDevice = null;
  }

  return { lanIpByDevice, openAlertCountByDevice, openTicketCountByDevice };
}

async function requireScriptExecuteForRunScript(c: import('hono').Context, next: import('hono').Next) {
  const data = (c.req as unknown as { valid: (target: 'json') => { action?: string } }).valid('json');
  if (data.action !== 'run_script') {
    return next();
  }
  return requirePermission(PERMISSIONS.SCRIPTS_EXECUTE.resource, PERMISSIONS.SCRIPTS_EXECUTE.action)(c, next);
}

// Helper functions
function getPagination(query: { page?: string; limit?: string }) {
  const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50));
  return { page, limit, offset: (page - 1) * limit };
}

// Keyset cursor: opaque base64url JSON {key,id}. Optional and additive — when
// not supplied, page/limit semantics are unchanged. When supplied, paginates
// past the (key,id) pair on the route's chosen ordering column.
//
// `key` is carried as a raw, already-serialized string and never re-parsed
// into a JS `Date` here — `Date` only holds millisecond precision, so
// round-tripping a Postgres `timestamp` (microsecond precision) through one
// truncates it and can skip rows whose actual value sits between the
// truncated cursor and the next real boundary (#3770). Callers that key on a
// timestamp column are responsible for reading it back as raw text (see
// `/alerts/inbox`'s `triggeredAtKey`) rather than a parsed `Date`; callers
// that key on a NOT NULL string column (e.g. `/devices`'s `hostname`, ported
// from `routes/devices/core.ts`) just pass the string through.
// Exported for unit testing.
export type CursorTuple = { key: string; id: string };
export function encodeCursor(key: string | null | undefined, id: string | null | undefined): string | null {
  if (!key || !id) return null;
  return Buffer.from(JSON.stringify({ key, id }), 'utf8').toString('base64url');
}
export function decodeCursor(raw: string | undefined): CursorTuple | null {
  if (!raw) return null;
  try {
    const json = Buffer.from(raw, 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as { key?: unknown; id?: unknown };
    if (typeof parsed.key !== 'string' || parsed.key.length === 0) return null;
    if (typeof parsed.id !== 'string' || !UUID_REGEX.test(parsed.id)) return null;
    return { key: parsed.key, id: parsed.id };
  } catch {
    return null;
  }
}

// `/alerts/inbox` keys on a timestamp column, so on top of the structural
// checks above, reject a cursor whose `key` doesn't even parse as a
// timestamp — otherwise it reaches the raw SQL comparison in the route and
// Postgres 500s on the bad cast instead of a clean "start over".
//
// Matches the EXACT shape `to_char(..., 'YYYY-MM-DD"T"HH24:MI:SS.US')` emits
// on the encode side (4-digit year, fixed-width fields, 6-digit
// microseconds) rather than deferring to `new Date(...)` parseability —
// `Date` accepts a much wider grammar than Postgres `timestamp` does, so a
// crafted `key` like `-271821-04-20T00:00:00.000Z` parses fine as a `Date`
// (round-trips through `.getTime()` with no NaN) but sits nowhere near
// Postgres's actual range and 500s on `::timestamp` instead of failing this
// check.
const TIMESTAMP_CURSOR_KEY_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/;
export function decodeTimestampCursor(raw: string | undefined): CursorTuple | null {
  const cursor = decodeCursor(raw);
  if (!cursor) return null;
  return TIMESTAMP_CURSOR_KEY_RE.test(cursor.key) ? cursor : null;
}

/**
 * Thrown inside the displace transaction to roll it back; mapped to a 409 by
 * the caller. Never escapes the route.
 */
class MobileDeviceRegistrationConflict extends Error {}

/**
 * Throttled per (reason, caller) rather than per reason alone. The key space
 * matters: `unverified-installation-claim` means someone asserted ANOTHER
 * account's installation id without holding that install's push token — an
 * attempted eviction of a stranger's device row. A process-wide key would
 * collapse a campaign enumerating ids across many users into a single event
 * indistinguishable from one benign occurrence.
 */
const registrationFallbackThrottle = createReportThrottle(15 * 60 * 1000);
const registrationConflictThrottle = createReportThrottle(15 * 60 * 1000);

/** Test seam: clears the registration report throttles. */
export function _resetRegistrationFallbackReportsForTests(): void {
  registrationFallbackThrottle.reset();
  registrationConflictThrottle.reset();
}

/**
 * Both 409 exits, with a signal attached. A phone whose installation id is
 * permanently held by a foreign or blocked row would otherwise 409 on every
 * app foreground and produce no server-side evidence at all — the same
 * "indistinguishable from working" failure mode #2913 is about.
 */
function registrationConflict(
  c: import('hono').Context,
  userId: string,
  reason: 'displace-insert-conflict' | 'upsert-guard-matched-no-row'
) {
  if (registrationConflictThrottle.shouldReport(`${reason}:${userId}`)) {
    captureMessage(
      'mobile push registration conflicted — the phone is not receiving notifications',
      {
        eventCode: 'mobile_push_registration_conflict',
        tags: { mobile_registration_reason: reason },
      }
    );
  }
  return c.json(
    {
      error: 'This device could not be registered for notifications.',
      code: 'device_registration_conflict'
    },
    409
  );
}

function derivePushDeviceId(userId: string, platform: 'ios' | 'android', token: string) {
  const tokenHash = createHash('sha256')
    .update(`${userId}:${platform}:${token}`)
    .digest('hex')
    .slice(0, 48);
  return `push-${platform}-${tokenHash}`;
}

async function ensureOrgAccess(
  orgId: string,
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>
) {
  if (auth.scope === 'organization') {
    return auth.orgId === orgId;
  }

  if (auth.scope === 'partner') {
    return auth.canAccessOrg(orgId);
  }

  // system scope has access to all
  return true;
}

async function getOrgIdsForAuth(
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>,
  orgId?: string
) {
  if (auth.scope === 'organization') {
    if (!auth.orgId) {
      return { error: { message: 'Organization context required', status: 403 } };
    }
    return { orgIds: [auth.orgId] };
  }

  if (auth.scope === 'partner') {
    if (orgId) {
      const hasAccess = await ensureOrgAccess(orgId, auth);
      if (!hasAccess) {
        return { error: { message: 'Access to this organization denied', status: 403 } };
      }
      return { orgIds: [orgId] };
    }
    return { orgIds: auth.accessibleOrgIds ?? [] };
  }

  if (auth.scope === 'system' && orgId) {
    return { orgIds: [orgId] };
  }

  return { orgIds: null };
}

// Resolve an alert and enforce BOTH tenancy axes (mirrors the web helper in
// routes/alerts/helpers.ts):
//  - org axis (RLS-backed) via ensureOrgAccess.
//  - site axis (app-layer ONLY — RLS does NOT enforce it): a site-restricted
//    org user (`perms.allowedSiteIds` set) must not read/act on an alert whose
//    device lives in a site outside their allowlist. Org-level and out-of-site
//    alerts return null so the handler surfaces
//    a 404 (no oracle distinguishing "absent" from "forbidden"). Unrestricted
//    callers (partner/system scope, or org users with no site restriction —
//    `allowedSiteIds` undefined) are unaffected.
async function getAlertWithOrgCheck(
  alertId: string,
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>,
  perms?: UserPermissions
) {
  const [alert] = await db
    .select()
    .from(alerts)
    .where(eq(alerts.id, alertId))
    .limit(1);

  if (!alert) {
    return null;
  }

  const hasAccess = await ensureOrgAccess(alert.orgId, auth);
  if (!hasAccess) {
    return null;
  }

  // Site-axis gate. Only restricted callers (allowedSiteIds set) are narrowed.
  // A topology policy alert is owned by its TOPOLOGY site (M3-D6): its origin
  // device is provenance only, so its current site is never the gate.
  if (perms?.allowedSiteIds && alert.topologySiteId) {
    return canAccessSite(perms, alert.topologySiteId) ? alert : null;
  }
  if (perms?.allowedSiteIds !== undefined) {
    if (!alert.deviceId) return null;
    const [device] = await db
      .select({ siteId: devices.siteId })
      .from(devices)
      .where(eq(devices.id, alert.deviceId))
      .limit(1);
    if (typeof device?.siteId !== 'string' || !canAccessSite(perms, device.siteId)) {
      return null;
    }
  }

  return alert;
}

async function resolveSiteAllowedDeviceIds(orgId: string, perms: UserPermissions | undefined): Promise<string[] | null> {
  if (!perms?.allowedSiteIds) return null;
  // Ephemeral Quick Support devices sit in the partner's hidden 'quick_support'
  // org, which deliberately stays inside accessibleOrgIds — exclude them here so
  // they never enter a site-allowed device set. (Applies to every mobile
  // enumeration below; by-id lookups are left alone.)
  const orgDevices = await db.select({ id: devices.id, siteId: devices.siteId }).from(devices).where(and(eq(devices.orgId, orgId), eq(devices.isEphemeral, false), notParkedDeviceCondition()));
  return orgDevices.filter((d) => typeof d.siteId === 'string' && canAccessSite(perms, d.siteId)).map((d) => d.id);
}

// Validation schemas
const registerDeviceSchema = z.object({
  deviceId: z.string().min(1).max(255),
  platform: z.enum(['ios', 'android']),
  fcmToken: z.string().min(1).optional(),
  apnsToken: z.string().min(1).optional(),
  model: z.string().optional(),
  osVersion: z.string().optional(),
  appVersion: z.string().optional()
}).superRefine((data, ctx) => {
  if (data.platform === 'ios' && !data.apnsToken) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'apnsToken is required for iOS devices' });
  }
  if (data.platform === 'android' && !data.fcmToken) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'fcmToken is required for Android devices' });
  }
});

const registerPushTokenSchema = z.object({
  token: z.string().min(1),
  platform: z.enum(['ios', 'android']),
  appVersion: z.string().max(50).optional()
});

const unregisterPushTokenSchema = z.object({
  token: z.string().min(1)
});

const updateDeviceSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  severities: z.array(z.enum(['critical', 'high', 'medium', 'low', 'info'])).optional(),
  quietHours: z.object({
    start: z.string().min(1),
    end: z.string().min(1),
    timezone: z.string().min(1).optional()
  }).nullable().optional()
});

const inboxQuerySchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  cursor: z.string().optional(),
  status: z.enum(['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed']).optional(),
  orgId: z.string().guid().optional()
});

const resolveAlertSchema = z.object({
  note: z.string().optional()
});

const listDevicesSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  cursor: z.string().optional(),
  orgId: z.string().guid().optional(),
  status: z.enum(['online', 'offline', 'maintenance', 'decommissioned']).optional(),
  search: z.string().optional()
});

const deviceActionSchema = z.object({
  action: z.enum(['reboot', 'wake', 'run_script']),
  scriptId: z.string().guid().optional(),
  // #3409 PR2 Task 7: the ONE script-parameter schema (@breeze/shared).
  parameters: scriptParametersSchema.optional()
}).superRefine((data, ctx) => {
  if (data.action === 'run_script' && !data.scriptId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'scriptId is required for run_script' });
  }
});

const summaryQuerySchema = z.object({
  orgId: z.string().guid().optional()
});

/** The answer of the auth middleware to a token that no longer counts. */
const sessionEnded = (c: Context) => c.json({ error: 'Invalid or expired token' }, 401);

// Apply auth middleware to all routes
mobileRoutes.use('*', authMiddleware);

// POST /notifications/register - Compatibility push token registration endpoint
mobileRoutes.post(
  '/notifications/register',
  requireScope('organization', 'partner', 'system'),
  zValidator('json', registerPushTokenSchema),
  async (c) => {
    const auth = c.get('auth');
    const { token, platform, appVersion } = c.req.valid('json');
    const now = new Date();
    if (!(await holdLiveSession(auth.user.id, auth.token?.sid))) return sessionEnded(c);

    // #2913: key the row on the phone's per-install id (the value the
    // blocked-device middleware looks up) rather than on the push-token hash.
    // The hash remains the fallback for header-less callers and the id we
    // adopt FROM.
    //
    // Precedence MUST mirror mobileDeviceBlockedMiddleware: the SIGNED `mdid`
    // claim first, the header only for pre-binding tokens. Keying off the raw
    // header alone would let a client authenticate as install X and then
    // register its row under install Y, so the middleware's lookup on X misses
    // forever — the same inert control this issue is about, re-opened by the
    // very client it constrains (SR-001: the header is forgeable).
    const installationId = resolveMobileInstallationId(c, auth.token);
    const legacyDeviceId = derivePushDeviceId(auth.user.id, platform, token);
    const plan = await planMobileDeviceId({
      userId: auth.user.id,
      installationId,
      legacyDeviceId,
      platform,
      token
    });

    if (
      plan.fallbackReason &&
      registrationFallbackThrottle.shouldReport(`${plan.fallbackReason}:${auth.user.id}`)
    ) {
      // We could not key this phone on its installation id, so the blocked-
      // device check still cannot see it. Say so rather than leaving another
      // silently inert control behind (#2913). Throttled: a phone stuck in
      // this state re-registers on every app foreground.
      captureMessage(
        'mobile push registration fell back to push-derived device id — block enforcement stays inert for this caller',
        {
          eventCode: 'mobile_push_registration_fallback',
          tags: { mobile_registration_reason: plan.fallbackReason },
        }
      );
    }

    const tokenFields = {
      ...(appVersion !== undefined ? { appVersion } : {}),
      installationId,
      fcmToken: platform === 'android' ? token : null,
      apnsToken: platform === 'ios' ? token : null,
      notificationsEnabled: true,
      lastActiveAt: now,
      updatedAt: now
    };

    let device: typeof mobileDevices.$inferSelect | undefined;
    let displacedRowId: string | null = null;

    // Another account's ACTIVE row already holds this installation id (the
    // phone changed hands). Park it under a salted id so the caller can take
    // the clean key without inheriting the previous user's row.
    //
    // Atomic with the insert: a displace that committed while the insert
    // failed would leave the previous owner re-keyed for nothing, and their
    // live tokens still carry the ORIGINAL id as their signed `mdid` — so a
    // later block on that row would match nothing. Roll both back together.
    //
    // The displaced row also loses its push tokens: they are the same
    // OS-minted tokens the caller just submitted (that is what proved the
    // shared handset), so leaving them would fan the previous user's
    // notifications out to the new user's phone.
    if (plan.displaceRowId) {
      const displaceRowId = plan.displaceRowId;
      let sawConflict = false;
      let displacedRows = 0;
      device = await db.transaction(async (tx) => {
        // `.returning()` is load-bearing: the WHERE re-checks state that
        // planMobileDeviceId read a moment earlier, so a row blocked, deleted
        // or re-keyed in between matches nothing. Without the row count we
        // would report a displacement — and a token-clearing — that never
        // happened. A 0-row write under FORCE RLS is exactly the silent-write
        // class the repo guards elsewhere, and `tx` bypasses that guard.
        const displaced = await tx
          .update(mobileDevices)
          .set({
            deviceId: saltDeviceId(plan.deviceId, now.getTime()),
            fcmToken: null,
            apnsToken: null,
            notificationsEnabled: false,
            updatedAt: now
          })
          .where(
            and(
              eq(mobileDevices.id, displaceRowId),
              eq(mobileDevices.status, 'active'),
              ne(mobileDevices.userId, auth.user.id)
            )
          )
          .returning({ id: mobileDevices.id });
        displacedRows = displaced.length;

        const [inserted] = await tx
          .insert(mobileDevices)
          .values({ userId: auth.user.id, deviceId: plan.deviceId, platform, ...tokenFields })
          .returning();

        if (!inserted) {
          // Abort so the displacement is rolled back rather than stranding the
          // previous owner under a salted id for a registration that failed.
          // The flag — not the thrown value — is what the catch keys on: the
          // driver may wrap or replace the error on rollback, and a mis-typed
          // sentinel would surface as a 500 instead of the intended 409.
          sawConflict = true;
          throw new MobileDeviceRegistrationConflict();
        }
        return inserted;
      }).catch((err: unknown) => {
        if (sawConflict || isPgUniqueViolation(err)) {
          return undefined;
        }
        throw err;
      });

      if (!device) {
        return registrationConflict(c, auth.user.id, 'displace-insert-conflict');
      }
      // Only claim a displacement that actually moved a row.
      displacedRowId = displacedRows > 0 ? displaceRowId : null;
    }

    // Adoption: rewrite this phone's existing push-derived row onto the
    // installation id, keeping its uuid PK so notification preferences and
    // every FK pointing at it survive. A no-op result means a concurrent
    // request already adopted (or blocked) the row — fall through to the
    // upsert, whose conflict path converges on the same row.
    //
    // The 23505 recovery REQUIRES its own transaction. authMiddleware wraps the
    // whole request in one (`withDbAccessContext` -> `db.transaction`), and the
    // ambient `db` resolves to it — so a unique violation raised here would
    // abort the REQUEST transaction, leaving the fallback upsert below to die
    // with 25P02 and the mapped response discarded in favour of a raw 500.
    // Nesting yields a SAVEPOINT, so the conflict rolls back to it and the
    // outer transaction survives to run the upsert.
    if (plan.adoptRowId) {
      const adoptRowId = plan.adoptRowId;
      device = await db
        .transaction(async (tx) => {
          const [adopted] = await tx
            .update(mobileDevices)
            .set({ deviceId: plan.deviceId, platform, ...tokenFields })
            .where(
              and(
                eq(mobileDevices.id, adoptRowId),
                eq(mobileDevices.userId, auth.user.id),
                eq(mobileDevices.status, 'active')
              )
            )
            .returning();
          return adopted;
        })
        .catch((err: unknown) => {
          // A concurrent registration inserted the installation-id row between
          // our read and this update. Not an error — the upsert below lands on
          // that row instead, leaving the legacy row to be adopted next time.
          if (isPgUniqueViolation(err)) return undefined;
          throw err;
        });
    }

    if (!device) {
      [device] = await db
        .insert(mobileDevices)
        .values({
          userId: auth.user.id,
          deviceId: plan.deviceId,
          platform,
          ...tokenFields
        })
        .onConflictDoUpdate({
          target: mobileDevices.deviceId,
          // `userId` is deliberately NOT reassigned here: with per-install
          // keying a conflict can now be another account's row, and silently
          // moving it to the caller would redirect that user's pushes. The
          // cross-user case is handled by the displace branch above.
          set: tokenFields,
          // Belt-and-suspenders: never overwrite a blocked row via the
          // conflict path; the salted-id branch in planMobileDeviceId keeps us
          // out of this case entirely, but if a race lands a fresh row in
          // between we still want the conflict update to skip blocked rows.
          setWhere: sql`${mobileDevices.status} = 'active' AND ${mobileDevices.userId} = ${auth.user.id}`
        })
        .returning();
    }

    if (!device) {
      // The conflict guard matched no row: the id is held by a blocked row or
      // by another account. Returning `{ success: true }` here (the previous
      // behaviour) reported a registration that never happened, so the phone
      // silently stopped receiving pushes.
      return registrationConflict(c, auth.user.id, 'upsert-guard-matched-no-row');
    }

    writeRouteAudit(c, {
      orgId: auth.orgId,
      action: 'mobile.push.register',
      resourceType: 'mobile_device',
      resourceId: device?.id,
      resourceName: device?.deviceId,
      // A displacement re-keys ANOTHER account's row. That must never be an
      // unrecorded side effect of a routine push registration.
      details: displacedRowId
        ? { platform, displacedMobileDeviceId: displacedRowId }
        : { platform }
    });

    return c.json({ success: true });
  }
);

// POST /notifications/unregister - Compatibility push token unregister endpoint
mobileRoutes.post(
  '/notifications/unregister',
  requireScope('organization', 'partner', 'system'),
  zValidator('json', unregisterPushTokenSchema),
  async (c) => {
    const auth = c.get('auth');
    const { token } = c.req.valid('json');

    const { removed, retainedBlocked } = await unregisterMobileDevices(
      and(
        eq(mobileDevices.userId, auth.user.id),
        or(eq(mobileDevices.fcmToken, token), eq(mobileDevices.apnsToken, token))
      )!
    );

    writeRouteAudit(c, {
      orgId: auth.orgId,
      action: 'mobile.push.unregister',
      resourceType: 'mobile_device',
      details: { removedCount: removed.length, retainedBlockedCount: retainedBlocked.length }
    });

    return c.json({ success: true });
  }
);

// POST /devices - Register mobile device for push
mobileRoutes.post(
  '/devices',
  requireScope('organization', 'partner', 'system'),
  zValidator('json', registerDeviceSchema),
  async (c) => {
    const auth = c.get('auth');
    const data = c.req.valid('json');
    if (!(await holdLiveSession(auth.user.id, auth.token?.sid))) return sessionEnded(c);
    // Key the row on the same installation id the blocked-device check looks
    // up (signed claim, then the pre-binding header). The body id is never a
    // key: every released app sends the installation header, so a caller
    // that carries neither is refused rather than keyed on a value the block
    // check would never look up.
    const deviceId = resolveMobileInstallationId(c, auth.token);
    if (!deviceId) {
      return c.json(
        {
          error: 'This request did not identify the app installation. Update the Breeze app and sign in again.',
          code: 'installation_id_required',
        },
        400
      );
    }
    const fcmToken = data.platform === 'android' ? data.fcmToken : null;
    const apnsToken = data.platform === 'ios' ? data.apnsToken : null;
    const now = new Date();

    const updateSet: Record<string, unknown> = {
      userId: auth.user.id,
      installationId: deviceId,
      platform: data.platform,
      fcmToken,
      apnsToken,
      lastActiveAt: now,
      updatedAt: now
    };
    if (data.model !== undefined) updateSet.model = data.model;
    if (data.osVersion !== undefined) updateSet.osVersion = data.osVersion;
    if (data.appVersion !== undefined) updateSet.appVersion = data.appVersion;

    // `device_id` is globally unique. Without an ownership guard the conflict
    // path below would happily reassign another user's row to the caller
    // (and RLS permits it for same-tenant callers). Refuse up front if the
    // id is registered to anyone else — never touch a row we don't own. SR-002.
    const [existing] = await db
      .select({ status: mobileDevices.status, userId: mobileDevices.userId })
      .from(mobileDevices)
      .where(eq(mobileDevices.deviceId, deviceId))
      .limit(1);
    if (existing && existing.userId !== auth.user.id) {
      return c.json(
        {
          error: 'This device is already registered to another account.',
          code: 'device_owned_by_other',
        },
        409
      );
    }

    // Same blocked-row protection as /notifications/register: if our own row
    // for this deviceId is `blocked`, salt the id so the re-pair lands in a
    // fresh row instead of reactivating the blocked one.
    // saltDeviceId truncates the base so the result still fits varchar(255) —
    // `deviceId` is accepted up to the full 255 chars, so a naive
    // `${id}-${ts}` overflows the column and 500s (22001).
    const insertDeviceId = existing?.status === 'blocked'
      ? saltDeviceId(deviceId, now.getTime())
      : deviceId;

    const [device] = await db
      .insert(mobileDevices)
      .values({
        userId: auth.user.id,
        deviceId: insertDeviceId,
        installationId: deviceId,
        platform: data.platform,
        model: data.model,
        osVersion: data.osVersion,
        appVersion: data.appVersion,
        fcmToken,
        apnsToken,
        lastActiveAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: mobileDevices.deviceId,
        set: updateSet,
        // Defense-in-depth against a race between the ownership check above
        // and this upsert: the update can only ever touch an active row the
        // caller already owns. A foreign/blocked row yields 0 updated rows.
        setWhere: sql`${mobileDevices.status} = 'active' AND ${mobileDevices.userId} = ${auth.user.id}`
      })
      .returning();

    if (!device) {
      // Conflict fired but the owned-and-active guard matched no row — the id
      // was taken by another user between the check and the upsert. Never
      // fall through to a 201 with a null body.
      return c.json(
        {
          error: 'This device is already registered to another account.',
          code: 'device_owned_by_other',
        },
        409
      );
    }

    writeRouteAudit(c, {
      orgId: auth.orgId,
      action: 'mobile.device.register',
      resourceType: 'mobile_device',
      resourceId: device?.id,
      resourceName: device?.deviceId,
      details: { platform: data.platform }
    });

    return c.json(device, 201);
  }
);

// PATCH /devices/:id/settings - Update mobile notification settings
mobileRoutes.patch(
  '/devices/:id/settings',
  requireScope('organization', 'partner', 'system'),
  zValidator('json', updateDeviceSettingsSchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const data = c.req.valid('json');

    if (data.enabled === undefined && data.severities === undefined && data.quietHours === undefined) {
      return c.json({ error: 'No settings provided' }, 400);
    }
    if (data.enabled && !(await holdLiveSession(auth.user.id, auth.token?.sid))) return sessionEnded(c);

    const updates: Record<string, unknown> = {
      updatedAt: new Date()
    };

    if (data.enabled !== undefined) {
      updates.notificationsEnabled = data.enabled;
    }
    if (data.severities !== undefined) {
      updates.alertSeverities = data.severities;
    }
    if (data.quietHours !== undefined) {
      updates.quietHours = data.quietHours;
    }

    const [updated] = await db
      .update(mobileDevices)
      .set(updates)
      .where(
        and(
          eq(mobileDevices.id, deviceId),
          eq(mobileDevices.userId, auth.user.id)
        )
      )
      .returning();

    if (!updated) {
      return c.json({ error: 'Mobile device not found' }, 404);
    }

    writeRouteAudit(c, {
      orgId: auth.orgId,
      action: 'mobile.device.settings.update',
      resourceType: 'mobile_device',
      resourceId: updated.id,
      resourceName: updated.deviceId,
      details: { changedFields: Object.keys(data) }
    });

    return c.json(updated);
  }
);

// DELETE /devices/:id - Unregister mobile device
mobileRoutes.delete(
  '/devices/:id',
  requireScope('organization', 'partner', 'system'),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;

    // A blocked device is kept as a blocked marker rather than deleted, so
    // the block still applies if the phone registers again.
    const { removed, retainedBlocked } = await unregisterMobileDevices(
      and(eq(mobileDevices.id, deviceId), eq(mobileDevices.userId, auth.user.id))!
    );
    const unregistered = removed[0] ?? retainedBlocked[0];

    if (!unregistered) {
      return c.json({ error: 'Mobile device not found' }, 404);
    }

    writeRouteAudit(c, {
      orgId: auth.orgId,
      action: 'mobile.device.unregister',
      resourceType: 'mobile_device',
      resourceId: unregistered.id,
      resourceName: unregistered.deviceId,
      ...(retainedBlocked.length > 0 ? { details: { retainedBlocked: true } } : {})
    });

    return c.json({ success: true });
  }
);

// GET /alerts/inbox - Get alert inbox with status filter
//
// Pagination is dual-mode (additive):
//   - Legacy: page+limit; response carries `total` so callers can show "N of M".
//   - Cursor: opaque `cursor` from a prior response's `nextCursor`; keyset on
//     (triggered_at DESC, id DESC). Stable under concurrent inserts and cheap
//     on deep pages. When `cursor` is supplied, `page` is ignored.
//
// `nextCursor` is computed on EVERY response, cursor or not — including the
// very first page/limit request (#3770). `triggered_at` is NOT NULL and
// write-once (never updated after insert), so ordering never needs a
// NULLS-LAST branch or an immutable-column swap the way `/devices` does
// below. It DOES need full precision: Postgres keeps six fractional digits,
// but a JS `Date` — what a plain Drizzle column read produces — only holds
// three, so round-tripping the cursor through one can truncate a boundary
// and skip rows sitting between the truncated value and the next real one.
// `triggeredAtKey` reads the same column back as raw microsecond text via
// `to_char` instead, and that text — never a `Date` — is what goes into the
// token and the keyset predicate.
mobileRoutes.get(
  '/alerts/inbox',
  requireScope('organization', 'partner', 'system'),
  requireMobileAlertRead,
  zValidator('query', inboxQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);
    const cursor = decodeTimestampCursor(query.cursor);

    const orgCheck = await getOrgIdsForAuth(auth, query.orgId);
    if (orgCheck.error) {
      return c.json({ error: orgCheck.error.message }, orgCheck.error.status as 400 | 403 | 404);
    }

    const conditions: ReturnType<typeof eq>[] = [];
    if (orgCheck.orgIds !== null) {
      if (orgCheck.orgIds.length === 0) {
        return c.json({ data: [], pagination: { page, limit, total: 0, nextCursor: null } });
      }
      conditions.push(inArray(alerts.orgId, orgCheck.orgIds));
    }

    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds && auth.orgId) {
      if (perms.allowedSiteIds.length === 0) {
        return c.json({ data: [], pagination: { page, limit, total: 0, nextCursor: null } });
      }
      // Device alerts by in-scope device; site-owned topology alerts by their
      // owning topology site (M3-D6), whatever the origin device's site.
      const allowedDeviceIds = await resolveSiteAllowedDeviceIds(auth.orgId, perms);
      conditions.push(alertSiteScopeByDeviceIds({ allowedSiteIds: perms.allowedSiteIds, allowedDeviceIds: allowedDeviceIds ?? [] }) as ReturnType<typeof eq>);
    }

    if (query.status) {
      conditions.push(eq(alerts.status, query.status));
    } else {
      // Dismissed alerts are permanently closed — hidden unless asked for by name.
      conditions.push(ne(alerts.status, 'dismissed'));
    }

    if (cursor) {
      conditions.push(
        sql`(${alerts.triggeredAt} < ${cursor.key}::timestamp OR (${alerts.triggeredAt} = ${cursor.key}::timestamp AND ${alerts.id} < ${cursor.id}::uuid))`
      );
    }

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(alerts)
      .where(whereCondition);
    const total = Number(countResult[0]?.count ?? 0);

    // Always over-fetch by one to know whether another page exists — not
    // gated on `cursor`, or a cold-start caller's first response could never
    // carry a usable `nextCursor` (#3770).
    const fetchLimit = limit + 1;
    const alertRows = await db
      .select({
        id: alerts.id,
        orgId: alerts.orgId,
        status: alerts.status,
        severity: alerts.severity,
        title: alerts.title,
        message: alerts.message,
        triggeredAt: alerts.triggeredAt,
        // Full microsecond-precision text of the same column, for the cursor
        // only — see the route comment above. Never surfaced in `data`.
        triggeredAtKey: sql<string>`to_char(${alerts.triggeredAt}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`,
        acknowledgedAt: alerts.acknowledgedAt,
        resolvedAt: alerts.resolvedAt,
        deviceId: alerts.deviceId,
        deviceHostname: devices.hostname,
        deviceOsType: devices.osType,
        deviceStatus: devices.status,
        // Alerts carry no type/category of their own — only a rule reference.
        // The category one hop away on the rule's template is the closest
        // thing mobile has to a meaningful alert "type" (#4535). Nullable:
        // alerts can be created without a rule.
        category: alertTemplates.category,
        // The emitter's own tag (e.g. 'maintenance-reboot-sweep'), so mobile
        // can offer an action that fits the alert rather than guessing from
        // the title. Only this one scalar leaves `context`.
        source: sql<string | null>`${alerts.context}->>'source'`
      })
      .from(alerts)
      .leftJoin(devices, eq(alerts.deviceId, devices.id))
      .leftJoin(alertRules, eq(alerts.ruleId, alertRules.id))
      .leftJoin(alertTemplates, eq(alertRules.templateId, alertTemplates.id))
      .where(whereCondition)
      .orderBy(desc(alerts.triggeredAt), desc(alerts.id))
      .limit(fetchLimit)
      .offset(cursor ? 0 : offset);

    const hasMore = alertRows.length > limit;
    const trimmedRows = hasMore ? alertRows.slice(0, limit) : alertRows;
    let nextCursor: string | null = null;
    const last = trimmedRows[trimmedRows.length - 1];
    if (hasMore && last) {
      nextCursor = encodeCursor(last.triggeredAtKey, last.id);
    }

    const data = trimmedRows.map(alert => ({
      id: alert.id,
      orgId: alert.orgId,
      status: alert.status,
      severity: alert.severity,
      title: alert.title,
      message: alert.message,
      triggeredAt: alert.triggeredAt,
      acknowledgedAt: alert.acknowledgedAt,
      resolvedAt: alert.resolvedAt,
      category: alert.category ?? null,
      source: alert.source ?? null,
      device: alert.deviceId ? {
        id: alert.deviceId,
        hostname: alert.deviceHostname,
        osType: alert.deviceOsType,
        status: alert.deviceStatus
      } : null
    }));

    return c.json({
      data,
      pagination: { page, limit, total, nextCursor }
    });
  }
);

// POST /alerts/:id/acknowledge - Quick acknowledge from mobile
mobileRoutes.post(
  '/alerts/:id/acknowledge',
  requireScope('organization', 'partner', 'system'),
  requireMobileAlertAcknowledge,
  async (c) => {
    const auth = c.get('auth');
    const alertId = c.req.param('id')!;
    const perms = c.get('permissions') as UserPermissions | undefined;

    const alert = await getAlertWithOrgCheck(alertId, auth, perms);
    if (!alert) {
      return c.json({ error: 'Alert not found' }, 404);
    }

    // Fast path with a specific message. It is NOT the concurrency control — the
    // compare-and-swap below is. See the twin handler in routes/alerts/alerts.ts
    // for why `acknowledged` carries the CAS loser's 409 rather than a 400.
    if (alert.status === 'acknowledged') {
      return c.json({ error: 'Alert is already acknowledged' }, 409);
    }
    if (alert.status !== 'active') {
      return c.json({ error: `Cannot acknowledge alert with status: ${alert.status}` }, 400);
    }

    const acknowledgedAt = new Date();
    // Winner-takes-all (#4101) — same predicate as the twin handler in
    // routes/alerts/alerts.ts. This path additionally never looked at the
    // `RETURNING` at all (`updated?.id ?? alertId`), so a write that matched zero
    // rows — a lost race, or a row this tenant context cannot see, which raises no
    // error under breeze_app RLS — still published `alert.acknowledged`, still fed
    // the ML loop and still answered 200 with a null body.
    const [updated] = await db
      .update(alerts)
      .set({
        status: 'acknowledged',
        acknowledgedAt,
        acknowledgedBy: auth.user.id
      })
      .where(buildAcknowledgeAlertCas(alertId))
      .returning();
    if (!updated) {
      return c.json({ error: ALERT_ACKNOWLEDGE_CAS_LOST_MESSAGE }, 409);
    }

    try {
      await publishEvent(
        'alert.acknowledged',
        alert.orgId,
        {
          alertId: updated.id,
          ruleId: alert.ruleId,
          deviceId: alert.deviceId,
          acknowledgedBy: auth.user.id
        },
        'mobile-routes',
        { userId: auth.user.id }
      );
    } catch (error) {
      console.error('[MobileRoutes] Failed to publish alert.acknowledged event:', error);
    }

    await emitAlertStateFeedback({
      orgId: alert.orgId,
      alertId: updated.id,
      eventType: 'alert.acknowledged',
      outcome: 'acknowledged',
      actorUserId: auth.user.id,
      occurredAt: acknowledgedAt,
      metadata: {
        source: 'mobile.alerts',
        previousStatus: alert.status,
      },
    });

    writeRouteAudit(c, {
      orgId: alert.orgId,
      action: 'mobile.alert.acknowledge',
      resourceType: 'alert',
      resourceId: updated.id,
      resourceName: updated.title
    });

    return c.json(updated);
  }
);

// POST /alerts/:id/resolve - Quick resolve with optional note
mobileRoutes.post(
  '/alerts/:id/resolve',
  requireScope('organization', 'partner', 'system'),
  requireMobileAlertWrite,
  zValidator('json', resolveAlertSchema),
  async (c) => {
    const auth = c.get('auth');
    const alertId = c.req.param('id')!;
    const data = c.req.valid('json');
    const perms = c.get('permissions') as UserPermissions | undefined;

    const alert = await getAlertWithOrgCheck(alertId, auth, perms);
    if (!alert) {
      return c.json({ error: 'Alert not found' }, 404);
    }

    // Fast path with a specific message. It is NOT the concurrency control — the
    // compare-and-swap below is. A tech racing the auto-resolve sweep clears this.
    if (alert.status === 'resolved') {
      return c.json({ error: 'Alert is already resolved' }, 409);
    }
    if (alert.status === 'dismissed') {
      // Dismissed is terminal (matches POST /alerts/:id/resolve): resolving it
      // would silently un-dismiss and let synthetic evaluators re-create it.
      return c.json({ error: 'Cannot resolve a dismissed alert' }, 400);
    }

    const resolvedAt = new Date();
    // Winner-takes-all (#4094) — same predicate as `resolveAlert`. See the twin
    // handler in routes/alerts/alerts.ts for the full rationale.
    const [updated] = await db
      .update(alerts)
      .set({
        status: 'resolved',
        resolvedAt,
        resolvedBy: auth.user.id,
        resolutionReason: 'manual',
        resolutionNote: data.note
      })
      .where(buildResolveAlertCas(alertId))
      .returning();
    if (!updated) {
      // Lost the race: another request reached a terminal status first. The
      // cooldown/event/feedback/audit fan-out below belongs to that caller only.
      return c.json({ error: ALERT_CAS_LOST_MESSAGE }, 409);
    }

    // Cooldowns are keyed by device; a skip must preserve the resolve fan-out.
    if (alert.ruleId && !isDeviceOwned(alert)) {
      console.warn('[MobileRoutes] Skipping device cooldown on resolve', {
        alertId: alert.id, orgId: alert.orgId, ownerKind: alert.ownerKind, reason: 'alert_has_no_device',
      });
    }
    try {
      if (alert.ruleId && isDeviceOwned(alert)) {
        const lifecycle = await lifecycleForAlert(alert);
        if (lifecycle) {
          await setCooldown(alert.ruleId, alert.deviceId, lifecycle.cooldownMinutes, alert.subjectKey ?? undefined);
        }
      }
    } catch (error) {
      console.error('[MobileRoutes] Failed to set alert cooldown on resolve:', error);
    }

    try {
      await publishEvent(
        'alert.resolved',
        alert.orgId,
        {
          alertId: updated.id,
          ruleId: alert.ruleId,
          deviceId: alert.deviceId,
          resolvedBy: auth.user.id,
          resolutionNote: data.note,
          resolvedAt: resolvedAt.toISOString(),
          triggeredAt: alert.triggeredAt.toISOString(),
        },
        'mobile-routes',
        { userId: auth.user.id }
      );
    } catch (error) {
      console.error('[MobileRoutes] Failed to publish alert.resolved event:', error);
    }

    await emitAlertStateFeedback({
      orgId: alert.orgId,
      alertId: updated.id,
      eventType: 'alert.resolved',
      outcome: 'resolved',
      actorUserId: auth.user.id,
      occurredAt: resolvedAt,
      metadata: {
        source: 'mobile.alerts',
        previousStatus: alert.status,
        hasResolutionNote: Boolean(data.note),
      },
    });

    writeRouteAudit(c, {
      orgId: alert.orgId,
      action: 'mobile.alert.resolve',
      resourceType: 'alert',
      resourceId: updated.id,
      resourceName: updated.title,
      details: { hasNote: Boolean(data.note) }
    });

    return c.json(updated);
  }
);

// GET /devices - Get simplified device list for mobile
//
// Pagination is dual-mode (additive):
//   - Legacy: an EXPLICIT `?page=N` (no `cursor`); response carries `total`
//     so callers can show "N of M". Keeps the pre-existing `last_seen_at
//     DESC` order, and never returns a `nextCursor` — this contract doesn't
//     upgrade into cursor mode mid-walk (ordering differs — see below).
//   - Cursor: the DEFAULT — no `page` given, or an explicit `cursor` from a
//     prior response's `nextCursor`. Keyset on `(hostname ASC, id ASC)`,
//     ported from `routes/devices/core.ts`'s cursor mode rather than
//     `last_seen_at`, because `last_seen_at` is both nullable (Postgres
//     sorts NULLs first on DESC with no NULLS LAST clause, so never-checked-
//     in devices would lead the walk) and mutable (every heartbeat rewrites
//     it, so a device can cross the page boundary mid-walk and be skipped
//     entirely). `hostname` is NOT NULL and effectively immutable, so the
//     keyset is stable under concurrent heartbeats. This is a genuine
//     ordering change for any caller that doesn't pass `page` (#3770) —
//     intentional; the mobile client already re-sorts this list client-side
//     (see `screens/devices/deviceListFilters.ts`) and never reads
//     `nextCursor` today, so it is unaffected either way.
mobileRoutes.get(
  '/devices',
  requireScope('organization', 'partner', 'system'),
  requireMobileDeviceRead,
  zValidator('query', listDevicesSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);
    // Cursor mode is the default (matches `routes/devices/core.ts`): an
    // explicit `?page=N` with no `cursor` opts into the legacy contract.
    const isCursorMode = query.page === undefined || query.cursor !== undefined;
    const cursor = decodeCursor(query.cursor);

    const orgCheck = await getOrgIdsForAuth(auth, query.orgId);
    if (orgCheck.error) {
      return c.json({ error: orgCheck.error.message }, orgCheck.error.status as 400 | 403 | 404);
    }

    const conditions: ReturnType<typeof eq>[] = [eq(devices.isEphemeral, false), notParkedDeviceCondition()];
    if (orgCheck.orgIds !== null) {
      if (orgCheck.orgIds.length === 0) {
        return c.json({ data: [], pagination: { page, limit, total: 0, nextCursor: null } });
      }
      conditions.push(inArray(devices.orgId, orgCheck.orgIds));
    }

    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds) {
      if (perms.allowedSiteIds.length === 0) {
        return c.json({ data: [], pagination: { page, limit, total: 0, nextCursor: null } });
      }
      conditions.push(inArray(devices.siteId, perms.allowedSiteIds));
    }

    if (query.status) {
      conditions.push(eq(devices.status, query.status));
    }

    if (query.search) {
      conditions.push(like(devices.hostname, `%${escapeLike(query.search)}%`));
    }

    if (!query.status) {
      conditions.push(sql`${devices.status} != 'decommissioned'`);
    }

    if (cursor) {
      // Tuple comparison on a NOT NULL pair needs no NULLS branch — unlike
      // the previous `last_seen_at` keyset, there's only one phase to walk.
      conditions.push(
        sql`(${devices.hostname}, ${devices.id}) > (${cursor.key}, ${cursor.id}::uuid)`
      );
    }

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(devices)
      .where(whereCondition);
    const total = Number(countResult[0]?.count ?? 0);

    // Over-fetch by one to know whether another page exists — not gated on
    // `cursor` (a cold-start caller's first response could otherwise never
    // carry a usable `nextCursor`, #3770), but legacy `?page=N` never mints
    // one anyway (see above), so there's nothing to gain from the extra row
    // there. Matches devices/core.ts's identical guard.
    const fetchLimit = isCursorMode ? limit + 1 : limit;
    const deviceRows = await db
      .select({
        id: devices.id,
        orgId: devices.orgId,
        siteId: devices.siteId,
        hostname: devices.hostname,
        displayName: devices.displayName,
        osType: devices.osType,
        // Device Details v1 fields (#5140): plain columns, no extra query.
        osVersion: devices.osVersion,
        lastUser: devices.lastUser,
        // Public/WAN address the agent last authenticated from — device_network's
        // own public_ip column is never written by any code path (see its
        // schema comment), so this is the only real source. Renamed to
        // publicIp in the response below.
        lastSeenIp: devices.lastSeenIp,
        status: devices.status,
        lastSeenAt: devices.lastSeenAt,
        // #5104: the mobile row meta line needs the org name on a
        // multi-org (partner-scoped) tenant — leftJoin so a device whose
        // org lookup somehow fails (should not happen under FK integrity)
        // degrades to a null name instead of dropping the row.
        organizationName: organizations.name
      })
      .from(devices)
      .leftJoin(organizations, eq(devices.orgId, organizations.id))
      .where(whereCondition)
      .orderBy(...(isCursorMode ? [asc(devices.hostname), asc(devices.id)] : [desc(devices.lastSeenAt), desc(devices.id)]))
      .limit(fetchLimit)
      .offset(cursor ? 0 : offset);

    const hasMore = deviceRows.length > limit;
    const items = hasMore ? deviceRows.slice(0, limit) : deviceRows;
    // Legacy `?page=N` never returns a nextCursor — its order (`last_seen_at
    // DESC`) doesn't match the keyset above, so a cursor minted from it would
    // silently switch a walking client onto a different ordering (#3770).
    let nextCursor: string | null = null;
    if (isCursorMode) {
      const last = items[items.length - 1];
      if (hasMore && last) {
        nextCursor = encodeCursor(last.hostname, last.id);
      }
    }

    // Device Details v1 fields (#5140): batched once for this page, not
    // per-row — see loadDeviceDetailsV1Fields for why this can't fan out.
    const { lanIpByDevice, openAlertCountByDevice, openTicketCountByDevice } =
      await loadDeviceDetailsV1Fields(items.map((d) => d.id), perms?.allowedSiteIds);

    const data = items.map((d) => {
      const { lastSeenIp, ...rest } = d;
      return {
        ...rest,
        publicIp: lastSeenIp ?? null,
        lanIp: lanIpByDevice.get(d.id) ?? null,
        // `null` map = the count query itself failed for this page — send
        // `null` (never a false `0`) so the client renders "unknown" rather
        // than a confident, wrong zero. See loadDeviceDetailsV1Fields.
        openAlertCount: openAlertCountByDevice === null ? null : (openAlertCountByDevice.get(d.id) ?? 0),
        openTicketCount: openTicketCountByDevice === null ? null : (openTicketCountByDevice.get(d.id) ?? 0)
      };
    });

    return c.json({
      data,
      pagination: { page, limit, total, nextCursor }
    });
  }
);

// POST /devices/:id/actions - Quick actions (reboot, wake, run_script)
mobileRoutes.post(
  '/devices/:id/actions',
  requireScope('organization', 'partner', 'system'),
  requireMobileDeviceExecute,
  requireMfa(),
  // #13203: quick actions stay policy-only; refuse rather than strip the field.
  refuseBitLockerChoiceMisuse('refuse-all'),
  zValidator('json', deviceActionSchema),
  requireScriptExecuteForRunScript,
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id')!;
    const data = c.req.valid('json');
    const permissions = c.get('permissions') as UserPermissions | undefined;

    // #7109 — this route is registered in middleware/selfManagedDbContextRoutes.ts,
    // so no request transaction is held here and every DB touch below must run
    // inside a context this handler opens.
    //
    // The non-script actions run their WHOLE body in one context, which keeps
    // the single-transaction behaviour they had under the request tx.
    const { action } = data;
    if (action !== 'run_script') {
      const outcome = await withAuthDbAccessContext(auth, async () => {
        const target = await resolveQuickActionTarget(deviceId, auth, permissions);
        if (!target.ok) {
          return c.json({ error: target.error }, target.status);
        }
        return runNonScriptQuickAction(c, auth, target.device, action);
      });
      if (outcome instanceof Response) return outcome;

      // A prepared wake: its attempt and command have committed, so a fast
      // relay result can find them.
      const wake = await outcome.deliver();
      if (!wake.ok) {
        return c.json({ error: wake.message, code: wake.code }, wakeFailureStatus(wake.code));
      }
      return c.json({
        action: 'wake',
        commandId: wake.commandId,
        wakeAttemptId: wake.wakeAttemptId,
        relay: { deviceId: wake.relayDeviceId, hostname: wake.relayHostname },
        network: wake.network,
        broadcast: wake.broadcast,
        macs: wake.macs,
        // The send may have been made but was not confirmed (services/wakeOnLan.ts).
        ...(wake.delivery ? { delivery: wake.delivery } : {}),
      }, 202);
    }

    // run_script: the target read commits on its own, then the service creates
    // the execution rows through the runner below (a context that COMMITS when
    // it returns) and sends the command only after that commit. Under the old
    // request tx the command went out while its rows were still uncommitted,
    // so a fast agent's result found no device_commands row and was dropped as
    // an orphan. No context is held across the service call: it opens its own,
    // and holding one here would take a second pooled connection (#6671).
    const target = await withAuthDbAccessContext(auth, () =>
      resolveQuickActionTarget(deviceId, auth, permissions),
    );
    if (!target.ok) {
      return c.json({ error: target.error }, target.status);
    }
    const { device } = target;

    const result = await executeScriptOnDevices({
      scriptId: data.scriptId as string,
      deviceIds: [device.id],
      parameters: data.parameters as Record<string, unknown> | undefined,
      triggerType: 'manual',
      auth,
      permissions,
      runInDbContext: (fn) => withAuthDbAccessContext(auth, fn),
    });

    if (!result.ok) {
      return c.json({ error: result.error, ...('code' in result ? { code: result.code } : {}) }, result.status);
    }

    const admission = result.admission.targets.find(
      (entry) => entry.requestedDeviceId === device.id,
    );
    if (!admission || admission.admission !== 'admitted' || !admission.executionId || !admission.commandId) {
      const status = admission?.reasonCode === 'maintenance_suppressed' ? 409 : 422;
      return c.json(
        {
          admission: admission?.admission ?? 'denied',
          reasonCode: admission?.reasonCode ?? 'not_found_or_inaccessible',
        },
        status,
      );
    }
    writeRouteAudit(c, {
      orgId: device.orgId,
      action: 'mobile.device.action',
      resourceType: 'device',
      resourceId: device.id,
      resourceName: device.hostname,
      details: {
        action: data.action,
        requestId: result.admission.requestId,
        scriptId: result.script.id,
        executionId: admission.executionId,
        commandId: admission.commandId,
        // #3409 PR3 §2.2 — bound parameter keys whose caller-supplied value
        // was dropped in favour of the binding. KEYS ONLY, never values.
        // Named distinctly rather than folded into an existing key: audit
        // `details` is an untyped shared bag and overloading a generic name
        // there has already caused one cross-meaning collision (`deviceId`).
        ignoredParameterKeys: result.ignoredParameters,
      },
    });

    return c.json({
      action: data.action,
      executionId: admission.executionId,
      commandId: admission.commandId,
      // This endpoint accepts `parameters`, so the mobile client is just as
      // able to supply a value for a bound key as the web one — the warning
      // is surfaced here for the same reason and in the same shape as
      // POST /scripts/:id/execute (omitted when empty, so the clean-run
      // response shape mobile already parses is unchanged). The single-
      // device shape needs no aggregation: the fan-out is one device.
      ignoredParameters: result.ignoredParameters.length > 0 ? result.ignoredParameters : undefined,
    }, 201);
  }
);

type QuickActionDevice = NonNullable<Awaited<ReturnType<typeof getDeviceWithOrgCheck>>>;

type QuickActionTarget =
  | { ok: true; device: QuickActionDevice }
  | { ok: false; error: string; status: 400 | 403 | 404 };

/**
 * The device checks every quick action shares. Must run inside a DB access
 * context — POST /devices/:id/actions is self-managed (#7109).
 */
async function resolveQuickActionTarget(
  deviceId: string,
  auth: AuthContext,
  permissions: UserPermissions | undefined,
): Promise<QuickActionTarget> {
  const device = await getDeviceWithOrgCheck(deviceId, auth);
  if (!device) {
    return { ok: false, error: 'Device not found', status: 404 };
  }
  if (permissions?.allowedSiteIds && (typeof device.siteId !== 'string' || !canAccessSite(permissions, device.siteId))) {
    return { ok: false, error: 'Access to this site denied', status: 403 };
  }
  if (device.status === 'decommissioned') {
    return { ok: false, error: 'Device is decommissioned', status: 400 };
  }
  return { ok: true, device };
}

/**
 * Wake and the plain device commands (reboot). Runs inside the single
 * withAuthDbAccessContext the route opens for them, so a throw rolls back
 * exactly what the request transaction used to.
 */
async function runNonScriptQuickAction(
  c: Context,
  auth: AuthContext,
  device: QuickActionDevice,
  action: Exclude<z.infer<typeof deviceActionSchema>['action'], 'run_script'>,
) {
  // Wake-on-LAN: dispatch via the relay-aware service. Audit row is written
  // by the service against the target device; no route-level audit here to
  // avoid duplication.
  if (action === 'wake') {
    const wake = await dispatchWake(device.id, auth.user.id, {
      ipAddress: getTrustedClientIpOrUndefined(c),
      userAgent: c.req.header('user-agent'),
    });
    if (!wake.ok) {
      return c.json({ error: wake.message, code: wake.code }, wakeFailureStatus(wake.code));
    }
    return wake;
  }

  let cmdResult;
  try {
    // A device parked in a holding org receives lifecycle removal only.
    await assertCommandDeliverable(db, { deviceId: device.id, commandType: action });
    // A device of a tenant that is not active receives removal and teardown only.
    await assertDeviceTenantAcceptsCommand({ deviceId: device.id, commandType: action });
    await assertDeviceExecuteAllowed(device.id, action, auth.user.id);
    // #13202: a raw insert, outside the dispatch seam, so it asks the restart
    // decision itself (services/restartBitLocker.ts). The payload is built
    // here, never from the request.
    const payload = { source: 'mobile' };
    const bitlocker = await decideRestartBitLocker(device, action, payload);
    if (bitlocker.kind === 'agent_too_old') {
      return c.json({
        error: bitLockerAgentTooOldMessage(bitlocker.minAgentVersion),
        code: 'AGENT_UPGRADE_REQUIRED',
        agentVersion: bitlocker.agentVersion,
        minAgentVersion: bitlocker.minAgentVersion,
      }, 409);
    }
    // Unreachable today (the payload carries no delay); kept so a future delay
    // cannot slip past the decision.
    if (bitlocker.kind === 'delay_not_allowed') {
      return c.json({ error: BITLOCKER_SUSPEND_DELAY_MESSAGE, code: 'BITLOCKER_SUSPEND_DELAY' }, 400);
    }
    const bitlockerSuspend = bitlocker.kind === 'suspend';
    cmdResult = await db
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: action,
        payload: bitlockerSuspend ? withRestartSuspendKey(payload) : payload,
        status: 'pending',
        createdBy: auth.user.id,
        ...(bitlockerSuspend ? { bitlockerSuspend: true } : {}),
      })
      .returning();
  } catch (e) {
    if (e instanceof ParkedDeviceCommandRefusedError || e instanceof TenantInactiveCommandRefusedError) {
      return c.json({ error: e.message, code: e.code }, 409);
    }
    if (e instanceof TrustDeniedError) {
      return c.json(
        trustDenyBody({
          allow: false,
          code: e.code,
          capability: 'device_execute',
          reason: e.reason,
        }, false),
        403,
      );
    }
    throw e;
  }
  const cmd = cmdResult[0];

  if (!cmd) {
    return c.json({ error: 'Failed to create command' }, 500);
  }

  writeRouteAudit(c, {
    orgId: device.orgId,
    action: 'mobile.device.action',
    resourceType: 'device',
    resourceId: device.id,
    resourceName: device.hostname,
    details: {
      action: action,
      commandId: cmd.id
    }
  });

  return c.json({
    action: action,
    commandId: cmd.id
  }, 201);
}

// GET /summary - Get dashboard summary
mobileRoutes.get(
  '/summary',
  requireScope('organization', 'partner', 'system'),
  requireMobileDeviceRead,
  requireMobileAlertRead,
  zValidator('query', summaryQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    const orgCheck = await getOrgIdsForAuth(auth, query.orgId);
    if (orgCheck.error) {
      return c.json({ error: orgCheck.error.message }, orgCheck.error.status as 400 | 403 | 404);
    }

    const deviceConditions: ReturnType<typeof eq>[] = [eq(devices.isEphemeral, false), notParkedDeviceCondition()];
    if (orgCheck.orgIds !== null) {
      if (orgCheck.orgIds.length === 0) {
        return c.json({
          devices: { total: 0, online: 0, offline: 0, maintenance: 0, decommissioned: 0 },
          alerts: { total: 0, active: 0, acknowledged: 0, resolved: 0, critical: 0 }
        });
      }
      deviceConditions.push(inArray(devices.orgId, orgCheck.orgIds));
    }

    // Site-axis narrowing (app-layer only; RLS does NOT enforce site isolation).
    // Mirrors /devices list (~891-897) and /alerts/inbox (~595-601) in this file.
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds) {
      if (perms.allowedSiteIds.length === 0) {
        return c.json({
          devices: { total: 0, online: 0, offline: 0, maintenance: 0, decommissioned: 0 },
          alerts: { total: 0, active: 0, acknowledged: 0, resolved: 0, critical: 0 }
        });
      }
      deviceConditions.push(inArray(devices.siteId, perms.allowedSiteIds));
    }

    const deviceWhere = deviceConditions.length > 0 ? and(...deviceConditions) : undefined;

    const deviceStats = await db
      .select({
        // Excludes decommissioned devices so this matches the
        // online/offline/maintenance/decommissioned buckets below (#5106 —
        // count(*) previously included decommissioned rows, inflating the
        // hero total past what the status legend summed to).
        total: sql<number>`sum(case when ${devices.status} != 'decommissioned' then 1 else 0 end)`,
        online: sql<number>`sum(case when ${devices.status} = 'online' then 1 else 0 end)`,
        offline: sql<number>`sum(case when ${devices.status} = 'offline' then 1 else 0 end)`,
        maintenance: sql<number>`sum(case when ${devices.status} = 'maintenance' then 1 else 0 end)`,
        decommissioned: sql<number>`sum(case when ${devices.status} = 'decommissioned' then 1 else 0 end)`
      })
      .from(devices)
      .where(deviceWhere);

    const alertConditions: ReturnType<typeof eq>[] = [];
    if (orgCheck.orgIds !== null) {
      alertConditions.push(inArray(alerts.orgId, orgCheck.orgIds));
    }
    // Alert site-axis: use resolveSiteAllowedDeviceIds (mirrors /alerts/inbox).
    // Only restrict when we have an org context (partner/system spans multiple orgs).
    if (perms?.allowedSiteIds && auth.orgId) {
      // (An empty site allowlist already returned above.) Device alerts by
      // in-scope device; site-owned topology alerts by their OWNING topology
      // site (M3-D6) — which can hold alerts even with no devices in it.
      const allowedDeviceIds = await resolveSiteAllowedDeviceIds(auth.orgId, perms);
      alertConditions.push(alertSiteScopeByDeviceIds({ allowedSiteIds: perms.allowedSiteIds, allowedDeviceIds: allowedDeviceIds ?? [] }) as ReturnType<typeof eq>);
    }
    const alertWhere = alertConditions.length > 0 ? and(...alertConditions) : undefined;

    const alertStats = await db
      .select({
        total: sql<number>`count(*)`,
        active: sql<number>`sum(case when ${alerts.status} = 'active' then 1 else 0 end)`,
        acknowledged: sql<number>`sum(case when ${alerts.status} = 'acknowledged' then 1 else 0 end)`,
        resolved: sql<number>`sum(case when ${alerts.status} = 'resolved' then 1 else 0 end)`,
        critical: sql<number>`sum(case when ${alerts.status} in ('active', 'acknowledged') and ${alerts.severity} = 'critical' then 1 else 0 end)`
      })
      .from(alerts)
      .where(alertWhere);

    return c.json({
      devices: {
        total: Number(deviceStats[0]?.total ?? 0),
        online: Number(deviceStats[0]?.online ?? 0),
        offline: Number(deviceStats[0]?.offline ?? 0),
        maintenance: Number(deviceStats[0]?.maintenance ?? 0),
        decommissioned: Number(deviceStats[0]?.decommissioned ?? 0)
      },
      alerts: {
        total: Number(alertStats[0]?.total ?? 0),
        active: Number(alertStats[0]?.active ?? 0),
        acknowledged: Number(alertStats[0]?.acknowledged ?? 0),
        resolved: Number(alertStats[0]?.resolved ?? 0),
        critical: Number(alertStats[0]?.critical ?? 0)
      }
    });
  }
);

// GET /search - Unified mobile search across devices, alerts, AI sessions
const searchQuerySchema = z.object({
  q: z.string().trim().min(1).max(100),
  limit: z.coerce.number().int().min(1).max(50).optional()
});

type SearchResult =
  | {
      kind: 'device';
      id: string;
      title: string;
      subtitle: string;
      meta: {
        orgId: string;
        siteId: string | null;
        hostname: string | null;
        displayName: string | null;
        osType: string | null;
        status: string | null;
        lastSeenAt: string | null;
        siteName: string | null;
      };
    }
  | {
      kind: 'alert';
      id: string;
      title: string;
      subtitle: string;
      meta: {
        orgId: string;
        severity: string;
        status: string;
        deviceId: string | null;
        deviceName: string | null;
        message: string | null;
        triggeredAt: string | null;
      };
    }
  | {
      kind: 'session';
      id: string;
      title: string;
      subtitle: string;
      meta: {
        orgId: string;
        status: string;
        turnCount: number;
        lastActivityAt: string | null;
        createdAt: string | null;
      };
    };

mobileRoutes.get(
  '/search',
  requireScope('organization', 'partner', 'system'),
  // Populates `permissions` so the site narrowing below is live (only
  // requirePermission sets it). DEVICES_READ is granted to every device-viewing role.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  userRateLimit('mobile-search', 30, 60),
  zValidator('query', searchQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { q, limit = 20 } = c.req.valid('query');

    const orgCheck = await getOrgIdsForAuth(auth);
    if (orgCheck.error) {
      return c.json({ error: orgCheck.error.message }, orgCheck.error.status as 400 | 403 | 404);
    }
    if (orgCheck.orgIds !== null && orgCheck.orgIds.length === 0) {
      return c.json({ results: [] });
    }

    const term = `%${escapeLike(q)}%`;
    const cappedLimit = Math.min(50, Math.max(1, limit));
    // Distribute results so one kind never starves others. Each kind gets
    // up to ~ceil(limit/3) candidates; we then trim to cappedLimit total.
    const perKind = Math.max(2, Math.ceil(cappedLimit / 3));
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const orgFilter = orgCheck.orgIds === null ? undefined : inArray;
    const perms = c.get('permissions') as UserPermissions | undefined;
    // Each result group needs the permission of the screen that opens it: the
    // alert inbox (alerts:read) and AI conversations (ai_sessions:use). A
    // caller without one of them still gets the other groups.
    const canReadAlerts = !!perms
      && hasPermission(perms, PERMISSIONS.ALERTS_READ.resource, PERMISSIONS.ALERTS_READ.action);
    const canUseAi = !!perms
      && hasPermission(perms, PERMISSIONS.AI_SESSIONS_USE.resource, PERMISSIONS.AI_SESSIONS_USE.action);
    const allowedDeviceIds = perms?.allowedSiteIds && auth.orgId
      ? await resolveSiteAllowedDeviceIds(auth.orgId, perms)
      : null;

    const deviceWhere = and(
      orgCheck.orgIds === null ? sql`true` : inArray(devices.orgId, orgCheck.orgIds),
      eq(devices.isEphemeral, false), notParkedDeviceCondition(),
      perms?.allowedSiteIds ? inArray(devices.siteId, perms.allowedSiteIds) : sql`true`,
      or(
        ilike(devices.hostname, term),
        ilike(devices.displayName, term),
        ilike(sql`${devices.osType}::text`, term),
        ilike(sites.name, term)
      )
    );

    const alertWhere = and(
      orgCheck.orgIds === null ? sql`true` : inArray(alerts.orgId, orgCheck.orgIds),
      allowedDeviceIds === null
        ? sql`true`
        : alertSiteScopeByDeviceIds({ allowedSiteIds: perms?.allowedSiteIds, allowedDeviceIds }),
      gte(alerts.triggeredAt, thirtyDaysAgo),
      or(ilike(alerts.title, term), ilike(alerts.message, term))
    );

    // AI conversations are private to the user who started them, as in the
    // conversation list and the session detail route that opens a result.
    const sessionWhere = and(
      orgCheck.orgIds === null ? sql`true` : inArray(aiSessions.orgId, orgCheck.orgIds),
      eq(aiSessions.userId, auth.user.id),
      gte(aiSessions.lastActivityAt, thirtyDaysAgo),
      ilike(aiSessions.title, term),
      // Topology M4-D2: a session pinned to an unreadable site never matches.
      await topologySessionAccessCondition(auth)
    );

    // Suppress the unused-import lint when orgCheck.orgIds is null.
    void orgFilter;

    const [deviceRows, alertRows, sessionRows] = await Promise.all([
      db
        .select({
          id: devices.id,
          orgId: devices.orgId,
          siteId: devices.siteId,
          hostname: devices.hostname,
          displayName: devices.displayName,
          osType: devices.osType,
          status: devices.status,
          lastSeenAt: devices.lastSeenAt,
          siteName: sites.name
        })
        .from(devices)
        .leftJoin(sites, eq(devices.siteId, sites.id))
        .where(deviceWhere)
        .orderBy(desc(devices.lastSeenAt))
        .limit(perKind),
      canReadAlerts ? db
        .select({
          id: alerts.id,
          orgId: alerts.orgId,
          severity: alerts.severity,
          status: alerts.status,
          title: alerts.title,
          message: alerts.message,
          triggeredAt: alerts.triggeredAt,
          deviceId: alerts.deviceId,
          deviceHostname: devices.hostname,
          deviceDisplayName: devices.displayName,
          // Same emitter tag as /alerts/inbox, so an alert opened from search
          // gets the same detail-screen actions as one opened from the inbox.
          source: sql<string | null>`${alerts.context}->>'source'`
        })
        .from(alerts)
        .leftJoin(devices, eq(alerts.deviceId, devices.id))
        .where(alertWhere)
        .orderBy(desc(alerts.triggeredAt))
        .limit(perKind) : Promise.resolve([]),
      canUseAi ? db
        .select({
          id: aiSessions.id,
          orgId: aiSessions.orgId,
          title: aiSessions.title,
          status: aiSessions.status,
          turnCount: aiSessions.turnCount,
          lastActivityAt: aiSessions.lastActivityAt,
          createdAt: aiSessions.createdAt
        })
        .from(aiSessions)
        .where(sessionWhere)
        .orderBy(desc(aiSessions.lastActivityAt))
        .limit(perKind) : Promise.resolve([])
    ]);

    const severityRank: Record<string, number> = {
      critical: 0,
      high: 1,
      medium: 2,
      low: 3,
      info: 4
    };

    const deviceResults: SearchResult[] = deviceRows.map((row) => {
      const title = row.displayName?.trim() || row.hostname || 'Untitled device';
      const subtitleParts = [
        row.osType ?? null,
        row.siteName ?? null,
        row.status ?? null
      ].filter((v): v is string => Boolean(v));
      return {
        kind: 'device' as const,
        id: row.id,
        title,
        subtitle: subtitleParts.join(' · '),
        meta: {
          orgId: row.orgId,
          siteId: row.siteId ?? null,
          hostname: row.hostname ?? null,
          displayName: row.displayName ?? null,
          osType: row.osType ?? null,
          status: row.status ?? null,
          lastSeenAt: row.lastSeenAt ? new Date(row.lastSeenAt).toISOString() : null,
          siteName: row.siteName ?? null
        }
      };
    });

    const alertResults: SearchResult[] = alertRows.map((row) => {
      const deviceName = row.deviceHostname || row.deviceDisplayName || null;
      const subtitleParts = [row.severity, deviceName].filter((v): v is string => Boolean(v));
      return {
        kind: 'alert' as const,
        id: row.id,
        title: row.title,
        subtitle: subtitleParts.join(' · '),
        meta: {
          orgId: row.orgId,
          severity: row.severity,
          status: row.status,
          deviceId: row.deviceId ?? null,
          deviceName,
          message: row.message ?? null,
          triggeredAt: row.triggeredAt ? new Date(row.triggeredAt).toISOString() : null,
          source: row.source ?? null
        }
      };
    });

    const sessionResults: SearchResult[] = sessionRows.map((row) => ({
      kind: 'session' as const,
      id: row.id,
      title: row.title?.trim() || 'Untitled conversation',
      subtitle: `${row.turnCount} turn${row.turnCount === 1 ? '' : 's'}`,
      meta: {
        orgId: row.orgId,
        status: row.status,
        turnCount: row.turnCount,
        lastActivityAt: row.lastActivityAt ? new Date(row.lastActivityAt).toISOString() : null,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null
      }
    }));

    // Severity-then-kind ordering: alerts sort by severity, devices and
    // sessions interleave by kind below. We round-robin to avoid one kind
    // monopolising the cap.
    alertResults.sort((a, b) => {
      const aRank = severityRank[(a.meta as { severity: string }).severity] ?? 99;
      const bRank = severityRank[(b.meta as { severity: string }).severity] ?? 99;
      return aRank - bRank;
    });

    const merged: SearchResult[] = [];
    const queues: SearchResult[][] = [alertResults, deviceResults, sessionResults];
    while (merged.length < cappedLimit) {
      let pulled = false;
      for (const queue of queues) {
        if (merged.length >= cappedLimit) break;
        const next = queue.shift();
        if (next) {
          merged.push(next);
          pulled = true;
        }
      }
      if (!pulled) break;
    }

    return c.json({ results: merged });
  }
);
