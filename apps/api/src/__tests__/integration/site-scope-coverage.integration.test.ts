import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  PERMS_CONTEXT_GATE_FACTORIES,
  findRoutesTouchingDevices,
  findRoutesTouchingDeviceData,
  findRoutesWithDeadPermsSiteGate,
  findRoutesWithGateBeyondWindow,
  findRoutesWithTruncatedHandlerWindow,
  stripComments,
  HANDLER_SLICE_BYTES,
  type RouteInfo,
} from '../helpers/routeScan';
import { requireOrgReadOrOwnOrgRead } from '../../middleware/orgReadOrOwnOrgRead';

// The gate probe at the end of this file drives the shared permissions-setting
// gates (PERMS_CONTEXT_GATE_FACTORIES) through every path they admit. These two
// stand-ins keep that probe off the database and Redis; the static scans above
// read files from disk and import neither module. Grants resolve from
// `${userId}:${orgId ?? partnerId}`.
const probeGrants = vi.hoisted(() => new Map<string, string[]>());

vi.mock('../../services/permissions', () => ({
  getUserPermissions: vi.fn(async (userId: string, ctx: { orgId?: string; partnerId?: string }) => {
    const grants = probeGrants.get(`${userId}:${ctx.orgId ?? ctx.partnerId ?? ''}`);
    if (!grants) return null;
    return {
      permissions: grants.map((g) => {
        const [resource, action] = g.split(':');
        return { resource, action };
      }),
      allowedSiteIds: ['probe-site'],
    };
  }),
}));

// A stand-in for middleware/auth's requirePermission with the same contract:
// refuse without the grant, otherwise set `permissions` and continue.
vi.mock('../../middleware/auth', async () => {
  const { getUserPermissions } = await import('../../services/permissions');
  return {
    requirePermission: (resource: string, action: string) => async (c: any, next: any) => {
      const auth = c.get('auth');
      if (!auth) throw new HTTPException(401, { message: 'Not authenticated' });
      const perms = await getUserPermissions(auth.user.id, {
        orgId: auth.orgId ?? undefined,
        partnerId: auth.partnerId ?? undefined,
      } as never);
      if (!perms) throw new HTTPException(403, { message: 'No permissions found' });
      if (!perms.permissions.some((p: any) => p.resource === resource && p.action === action)) {
        throw new HTTPException(403, { message: 'Permission denied' });
      }
      c.set('permissions', perms);
      await next();
    },
  };
});

/**
 * Contract test: every per-device route under `apps/api/src/routes` must
 * apply a site-scope gate so that partner-scope users restricted to a
 * subset of sites within an org cannot read or mutate devices in other
 * sites. Site is an app-layer concept only — Postgres RLS does NOT defend
 * it — so any route handler that resolves `/:deviceId` from the URL without
 * checking `permissions.allowedSiteIds` is a cross-site escalation vector.
 *
 * The scanner ({@link findRoutesTouchingDevices}) walks every `.ts` file
 * under `routes/`, matches Hono route definitions whose URL pattern names
 * a device explicitly (`:deviceId` / `:deviceIds` / `:device_id`), and
 * checks that the handler body (or a file-local helper called from it)
 * references one of the canonical site-scope gates:
 *
 *   - `requireSiteAccess`             middleware (`middleware/auth.ts`)
 *   - `canAccessDeviceSite`           per-file helper convention
 *   - `getDeviceWithOrgAndSiteCheck`  canonical helper (`routes/devices/helpers.ts`)
 *   - `canAccessSite`                 underlying primitive (`services/permissions.ts`)
 *   - `authorizeRouteResilienceResources` shared recovery lineage gate
 *   - `resolveRouteAuthorizedDeviceIds` shared recovery list narrowing
 *
 * The allowlist below captures the set of routes that were known to be
 * missing the gate as of the SP2 sweep that added this test (PR #864/#868
 * fixed the bulk; this PR closes the audit-found cisHardening + software
 * inventory routes). New entries to the allowlist must include a comment
 * explaining why the site-scope check is intentionally absent or being
 * deferred — the default action on a new failure is to fix the handler,
 * not extend the allowlist.
 *
 * NOTE: the scanner is `:deviceId`-only — the contact routes
 * (`routes/orgContacts.ts`, #3258) carry no device in their path and are
 * covered by their own suites (`orgContacts.test.ts`, `contacts/crud.test.ts`,
 * `contacts/import.test.ts`, `contactImport.integration.test.ts`); do not
 * extend the scanner to reach them.
 *
 * NOTE: this test only catches per-device URL patterns. Handlers that take
 * a `deviceId` via query/body filter are still vulnerable to the same
 * class of bug; those are caught by route-level reviews and the targeted
 * tests under `__tests__/multi-tenant-isolation.test.ts`. The list-style
 * software inventory route (`GET /software/inventory?deviceId=…`) was
 * also fixed in this PR via direct audit rather than via this scanner.
 */

// Routes that the scanner flags but which are NOT site-scope bugs we're
// fixing in this PR. Each entry must be justified — the default action on
// a new offender is to fix the handler, not add it here.
//
// All entries below are PRE-EXISTING (as of Task 12 of the launch-readiness
// fixes) site-scope misses that are out of scope for this PR. They are
// tracked for a follow-up sweep; see the audit narrative referenced by the
// SP2 launch-readiness plan.
const SITE_SCOPE_EXEMPT_HANDLERS: ReadonlySet<string> = new Set<string>([
  // Security scan start (#6263 W05 PR A): the handler delegates to
  // services/securityScanStart.ts `startDeviceScan`, which is shared with the AI
  // `security_scan scan` action and applies the gate itself (device org check +
  // `canAccessSite(userPerms, device.siteId)` → 403). The static scan cannot see
  // through the service call; the gate is unit-tested in securityScanStart.test.ts.
  'routes/security/scans.ts:POST /scan/:deviceId',
  // Customer-portal hardware health (#7731): the caller is a portal user bound to
  // ONE customer org (orgId comes from portalAuth, never the request) and portal
  // users have no site scope. The read model filters devices by that orgId, so a
  // site gate would be dead code; same reasoning as routes/portal/assets.ts.
  'routes/portal/hardwareHealth.ts:GET /hardware-health/devices/:deviceId',
  // Customer-portal hardware inventory (#7732): same reasoning as hardware health
  // above. The caller is a portal user bound to ONE customer org (orgId from
  // portalAuth, never the request), portal users have no site scope, and the read
  // model filters devices by that orgId.
  'routes/portal/hardwareInventory.ts:GET /hardware-inventory/devices/:deviceId',
  'routes/portal/performance.ts:GET /performance/devices/:deviceId',
  // Portal session binds one org; portal users have no technician site scope.
  'routes/portal/software.ts:GET /software/devices/:deviceId',
  'routes/portal/patches.ts:GET /patches/devices/:deviceId',
  // -- routes/snmp -----------------------------------------------------------
  // Deprecated SNMP metric/threshold endpoints — every handler is a 4-line
  // stub that returns the deprecation payload (HTTP 410) and never reaches a
  // device row, so a site-scope gate would be dead code. Kept here so the
  // contract test's static scanner stops flagging them. The new SNMP metrics
  // surface lives under `/monitoring/assets/:id` (which DOES apply org+site
  // gates via the standard chokepoint).
  'routes/snmp.ts:GET /metrics/:deviceId',
  'routes/snmp.ts:GET /metrics/:deviceId/:oid',
  'routes/snmp.ts:GET /metrics/:deviceId/history',
  'routes/snmp.ts:GET /thresholds/:deviceId',
]);

function formatOffender(o: RouteInfo): string {
  return `  - ${o.id}  (${o.file}:${o.line})`;
}

describe('site-scope coverage', () => {
  it('every per-device route applies a site-scope gate (or is allowlisted)', async () => {
    const routes = await findRoutesTouchingDevices();
    const offenders = routes.filter(
      (r) => !r.usesSiteScopeGate && !SITE_SCOPE_EXEMPT_HANDLERS.has(r.id),
    );

    const message =
      offenders.length === 0
        ? ''
        : `\nSite-scope misses (handler resolves :deviceId but never references ` +
          `requireSiteAccess / canAccessDeviceSite / canAccessSite / ` +
          `getDeviceWithOrgAndSiteCheck — and is not in the allowlist):\n` +
          offenders.map(formatOffender).join('\n') +
          `\n\nFix by calling one of the canonical gates above, OR — if this ` +
          `is genuinely safe — add the route id to SITE_SCOPE_EXEMPT_HANDLERS ` +
          `with a comment justifying the exemption.`;

    expect(offenders, message).toEqual([]);
  });

  it('the allowlist does not contain stale entries', async () => {
    // Guards against drift: if a route was fixed but the allowlist entry
    // wasn't removed, this catches it. Otherwise a future regression on the
    // same route would silently pass.
    const routes = await findRoutesTouchingDevices();
    const stillFlagged = new Set(
      routes.filter((r) => !r.usesSiteScopeGate).map((r) => r.id),
    );
    const stale: string[] = [];
    for (const entry of SITE_SCOPE_EXEMPT_HANDLERS) {
      if (!stillFlagged.has(entry)) stale.push(entry);
    }
    const message =
      stale.length === 0
        ? ''
        : `\nSITE_SCOPE_EXEMPT_HANDLERS entries that no longer match any ` +
          `flagged route (handler was fixed or moved; remove from the ` +
          `allowlist):\n` +
          stale.map((s) => `  - ${s}`).join('\n');
    expect(stale, message).toEqual([]);
  });
});

/**
 * Second detector: the INPUT-SOURCED / list-style class the `:deviceId`-URL
 * scan above cannot see. A handler is flagged when its body reads/writes
 * device-scoped data (a Drizzle condition on a device/site column of a
 * schema-derived device-scoped table, or a join to `devices`) AND references no
 * site-scope gate. This is the exact blind spot the original scanner's header
 * note documented; the 2026-05 sweep fixed the first 6 offenders
 * (browserSecurity/sentinelOne/peripheralControl/huntress/dnsSecurity/analytics)
 * — see docs/superpowers/plans/ai-mcp/2026-05-31-site-scope-input-scanner.md.
 *
 * The allowlist below captures handlers that touch device-scoped data but do
 * NOT need a site gate. Each entry MUST carry a one-line justification. The
 * default action on a new offender is to FIX the handler (narrow by the
 * caller's accessible devices), not extend the allowlist.
 */
// Vetted-safe handlers: confirmed NOT to need a site gate. Each entry MUST
// carry a one-line justification. (Empty for now — the initial rollout uses the
// baseline ratchet below rather than pre-vetting all 93 pre-existing hits.)
const SITE_SCOPE_INPUT_EXEMPT: ReadonlySet<string> = new Set<string>([
  // ---- Agent / helper / viewer-token paths: authenticated by an AGENT or
  // helper/viewer token, NOT a user session, so there is no `permissions`
  // context and `allowedSiteIds` never applies. (Codex triage 2026-05-31.)
  // Partner reconstruction API: machine service-principal auth
  // (requirePartnerApiScope) — no user permissions context; results are
  // clamped to the principal's partner-accessible orgs by the export query.
  'routes/partnerApi/devices.ts:GET /devices',
  // Partner alerts feed (alerts:read): same machine service-principal auth, no
  // user permissions/allowedSiteIds context; rows clamped to the principal's
  // accessible orgs, device/rule/monitor/episode ids ownership-checked.
  'routes/partnerApi/alerts.ts:GET /alerts',
  // Partner device-status feed (device-status:read, #7577): same machine
  // service-principal auth, no user permissions/allowedSiteIds context; rows
  // clamped to the principal's accessible orgs, siteId is only a filter.
  'routes/partnerApi/deviceStatus.ts:GET /device-status',
  // Helper-token path (helperAuth on all helperRoutes): no user permissions
  // context, and the session lookup is pinned to the token's own device row
  // (eq(aiSessions.deviceId, device.id)) before any write. (W7 #2637.)
  'routes/helper/index.ts:POST /chat/sessions/:id/tool-results',
  'routes/agents/bootPerformance.ts:POST /:id/boot-performance',
  'routes/agents/changes.ts:PUT /:id/changes',
  'routes/agents/commands.ts:POST /:id/commands/:commandId/result',
  // Agent-token heartbeat ingest. Surfaced by #4019 (its `onedriveDeviceState`
  // upsert sits tens of KB into the handler, far past the old 4000-byte window):
  // every device write in the handler is keyed on `device.id` from the bearer
  // match, so there is no user `permissions` context and no caller-supplied
  // device selector.
  'routes/agents/heartbeat.ts:POST /:id/heartbeat',
  // Agent-token monitoring ingest (requireAgentRole): the device row is the
  // bearer's own, read inside an org context built from the authenticated
  // agent; no user `permissions` context and no caller-chosen device.
  'routes/agents/heartbeat.ts:PUT /:id/monitoring-results',
  // Primary agent-token path: command lookup is pinned to the authenticated
  // device ID plus exact command ID/type/target role; no user site scope exists.
  'routes/agents/pamObservations.ts:POST /:id/commands/:commandId/pam-observations',
  'routes/agents/connections.ts:PUT /:id/connections',
  // Agent-token peripheral-event ingest (requireAgentRole): every read and
  // write, including the stored-duplicate lookup, is keyed on the bearer's own
  // device row (org + device id); no user `permissions` context.
  'routes/agents/peripherals.ts:PUT /:id/peripherals/events',
  'routes/agents/elevationRequests.ts:POST /:id/elevation-requests',
  'routes/agents/enrollment.ts:POST /enroll',
  'routes/agents/inventory.ts:PUT /:id/hardware',
  'routes/agents/inventory.ts:PUT /:id/warranty-info',
  // Agent-token mTLS renewal confirm (Wave 5 Task 4/6). The atomic
  // activate+demote writes device_mtls_certificates and devices.mtls_cert_*
  // for the AUTHENTICATED agent's own device only — deviceId is device.id
  // from the bearer match and the pending row is 404'd unless
  // pendingRow.deviceId === device.id. No user session, no user-supplied
  // device input, so allowedSiteIds never applies.
  'routes/agents/mtls.ts:POST /renew-cert/confirm',
  // Same agent-token path as /renew-cert/confirm above, and exempt for the same
  // reason: every `deviceMtlsCertificates.deviceId` predicate is
  // `eq(…, device.id)` for the agent authenticated by agentBearerAuthMiddleware.
  // Surfaced by #4019 — the writes sit well past the old 4000-byte window.
  'routes/agents/mtls.ts:POST /renew-cert',
  // Agent-token route (requireAgentRole + agentAuthMiddleware on '/:id/*'); the
  // device is the authenticated agent's own (c.get('agent').deviceId, :id is never
  // read), so no user input selects devices.
  'routes/agents/messageEvents.ts:POST /:id/message-events',
  // Agent-token security-status ingest (requireAgentRole + agentAuthMiddleware
  // on agentRoutes '/:id/*'). #4340's change-only audit added a pre-read of
  // `securityStatus` keyed on `device.id`, where `device` is resolved from the
  // authenticated agent's own `:id` (token hash bound to that agentId). No
  // user session, no caller-supplied device selector, so allowedSiteIds never
  // applies.
  'routes/agents/security.ts:PUT /:id/security/status',
  'routes/agents/sessions.ts:PUT /:id/sessions',
  // Assist checks the device, install and org supplied by the authenticated credential.
  'routes/helper/requests.ts:POST /',
  'routes/helper/index.ts:DELETE /chat/sessions/:id',
  'routes/helper/index.ts:GET /chat/sessions',
  // helperAuth device-token path: the device row and its hardware join are
  // read for the token's own device only (eq(devices.id, device.id)), with no
  // caller-supplied device selector (#13240 W02).
  'routes/helper/index.ts:GET /device-info',
  'routes/helper/index.ts:GET /chat/sessions/:id/messages',
  'routes/helper/index.ts:POST /chat/sessions/:id/flag',
  // helperAuth device-token path; query pinned to the caller's own device via
  // eq(aiSessions.deviceId, device.id) (#2637 client-declared tool results).
  'routes/helper/index.ts:POST /chat/sessions/:id/tool-results',
  // helperAuth device-token path: the optional sessionId ownership check is
  // pinned to the token's own device (eq(aiSessions.deviceId, device.id)) and
  // the screenshot is stored against device.id from the token, never a
  // caller-supplied device selector.
  'routes/helper/index.ts:POST /screenshots',
  'routes/tunnels.ts:GET /desktop-access',
  'routes/tunnels.ts:POST /downgrade-to-vnc',
  'routes/tunnels.ts:POST /upgrade-to-webrtc',
  // ---- Not the bug class: platform-admin-only, portal-session auth, or a
  // mobile/OAuth device row (not an RMM device with a site).
  // routes/authenticator.ts:POST /devices was exempt here until #1374 W02
  // extracted its mobile_devices lookup into the shared
  // resolveOwnedMobileDeviceId() helper (so the new attested
  // POST /devices/mobile/verify route cannot drift from it) — the file-local
  // scanner no longer attributes the query to either handler. Same shape as
  // the routes/mobile.ts:POST /notifications/register removal below. The
  // exemption REASON is unchanged and still true: it resolves a mobile/OAuth
  // device row (mobile_devices, no site_id/org_id) already narrowed by userId,
  // which is tighter than site-scope, so a site gate is not meaningful. Only
  // the detector's visibility changed, not the query or its predicates.
  'routes/lifecycle.ts:GET /admin/users/:userId/mobile-devices',
  'routes/lifecycle.ts:GET /me/mobile-devices',
  'routes/mobile.ts:POST /devices',
  // routes/mobile.ts:POST /notifications/register was exempt here until #2983
  // moved its mobile_devices queries into services/mobileDeviceIdentity.ts, and
  // the ratchet removed it. #4019 brought it back: the handler still upserts
  // `mobileDevices` directly (`onConflictDoUpdate({ target: mobileDevices
  // .deviceId })`), well past the point the old 4000-byte window stopped reading.
  // The exemption REASON is the unchanged one: `mobile_devices.device_id` is a
  // mobile INSTALLATION id, not an RMM device with a site, and the row is
  // already narrowed by `userId` — tighter than site scope.
  'routes/mobile.ts:POST /notifications/register',
  'routes/portal/assets.ts:GET /assets',
  'routes/portal/assets.ts:POST /assets/:id/checkin',
  'routes/portal/assets.ts:POST /assets/:id/checkout',
  // ---- Genuinely site-gated via the cross-file `getDeviceWithOrgCheck`
  // helper (routes/remote/helpers.ts), which the file-local scanner can't see.
  'routes/remote/sessions.ts:POST /sessions',
  // ---- Quick Support: no caller-supplied device input. Device ids are
  // derived from support_sessions rows RLS already authorized, and the only
  // device datum returned is the boolean `deviceOnline`. The devices are
  // ephemeral rows in the hidden per-partner 'quick_support' org, reachable
  // only at PARTNER scope; `allowedSiteIds` is an org-scope-only axis, so a
  // site-restricted caller sees no sessions here in the first place.
  'routes/remote/supportSessions.ts:GET /support-sessions',
  'routes/remote/supportSessions.ts:GET /support-sessions/:id',
  // New code: the session id addresses a row in the partner's hidden
  // quick_support org, not a device or site; gated on partner scope + remote:access.
  'routes/remote/supportSessions.ts:POST /support-sessions/:id/code',
  // ---- Partner/system-only aggregates: organization site-restricted roles
  // cannot reach these handlers. User-reachable software/SentinelOne summaries
  // apply site scope directly (RMM-QA-221), as do the earlier metrics fixes.
  'routes/huntress.ts:GET /status',
  'routes/updateRings.ts:GET /:id/compliance',
  // Same posture: requireScope('partner', 'system') refuses organization
  // scope, the only scope that carries allowedSiteIds. The listing reads patch
  // attributes reported by the ring's own devices, all in the ring's partner.
  'routes/updateRings.ts:GET /:id/patches',
  // Same posture (#11039): requireScope('partner', 'system') at partner.ts:154
  // refuses organization scope, the only scope that carries allowedSiteIds
  // (auth.ts:859), and the rollups read only orgs that scope may already see.
  // partner.test.ts pins the 403 for a site-restricted organization-scope caller.
  'routes/partner.ts:GET /dashboard',
  // Compliance list, identical posture to its sibling routes (/firewall,
  // /password-policy) which resolve rows through the same listStatusRows
  // helper — org-scoped and narrowed in SQL to the caller's allowed sites.
  // Flagged only because the recovery-key escrow enrichment references
  // deviceRecoveryKeys.deviceId inline — and that lookup is constrained
  // (inArray) to the device ids listStatusRows already resolved, so it
  // discloses no device beyond the caller's accessible orgs and sites.
  'routes/security/compliance.ts:GET /encryption',
  // ---- Newly VISIBLE to the widened detector (#4019); posture unchanged.
  // Public bare-metal-recovery bootstrap (mounted on `bmrPublicRoutes`, BEFORE
  // authMiddleware): the caller presents an opaque recovery token, so there is
  // no user session and no `permissions` context at all. The single
  // `eq(devices.id, row.deviceId)` read is keyed on the device recorded ON the
  // token row and runs inside runInRecoveryOrgContext(row.orgId) — the caller
  // supplies no device selector. Its device access sits past the old byte
  // window.
  'routes/backup/bmr.ts:POST /bmr/recover/authenticate',
  // TPM coverage aggregate (#8318 T1): counts only, no device input; scoped
  // by the cross-file buildDeviceScope (routes/devices/scope.ts), which applies
  // the org condition AND permissions.allowedSiteIds (an empty allowlist is an
  // empty result), the same narrowing as the device list and /posture.
  'routes/devices/tpmCoverage.ts:GET /tpm-coverage',
]);

// SITE_SCOPE_INPUT_EXEMPT entries that ARE reached via the user `authMiddleware`
// (so they DO carry a `permissions` context) but are exempt for a reason other
// than "non-user auth": the `deviceId` is a mobile/OAuth device row (not an RMM
// device with a site), or the route is genuinely site-gated through a cross-file
// helper the file-local scanner can't see. Every other exempt MUST be backed by
// a non-user-session auth guard in its file (see the re-verification test) — this
// set enumerates the deliberate user-session exceptions so they can't hide a
// future regression where a non-user-auth file is migrated to plain user auth.
const SITE_SCOPE_INPUT_EXEMPT_USER_SESSION_OK: ReadonlySet<string> = new Set<string>([
  // Mobile/OAuth device rows keyed on the user — not RMM devices with a site.
  // routes/authenticator.ts:POST /devices dropped out of this set in #1374 W02
  // when its lookup moved into resolveOwnedMobileDeviceId(); see the note in
  // SITE_SCOPE_INPUT_SOURCED_BASELINE above.
  'routes/mobile.ts:POST /devices',
  // Same mobile-installation row, same reason (#4019 re-flagged it — see the
  // note in SITE_SCOPE_INPUT_EXEMPT).
  'routes/mobile.ts:POST /notifications/register',
  'routes/lifecycle.ts:GET /admin/users/:userId/mobile-devices',
  'routes/lifecycle.ts:GET /me/mobile-devices',
  // Site-gated via the cross-file getDeviceWithOrgCheck resolver (remote/helpers.ts).
  'routes/remote/sessions.ts:POST /sessions',
  // Quick Support reads take NO device input from the caller: the device ids
  // come from support_sessions rows RLS has already authorized, and the only
  // device datum returned is the boolean deviceOnline. The devices themselves
  // are ephemeral rows in the hidden per-partner 'quick_support' org, which is
  // granted to PARTNER scope only — and allowedSiteIds is exclusively an
  // org-scope axis, so a site-restricted caller cannot see these sessions at
  // all, let alone reach a device through them.
  'routes/remote/supportSessions.ts:GET /support-sessions',
  'routes/remote/supportSessions.ts:GET /support-sessions/:id',
  // New code: quick_support org session, partner scope + remote:access only.
  'routes/remote/supportSessions.ts:POST /support-sessions/:id/code',
  // Partner/system-only aggregates use user auth but cannot be reached by
  // organization site-restricted roles; see SITE_SCOPE_INPUT_EXEMPT above.
  'routes/huntress.ts:GET /status',
  'routes/partner.ts:GET /dashboard',
  // Newly visible to the widened detector (#4019). bmr's public router has no
  // auth middleware at all, so it is recorded here as a deliberate exception;
  // reasons in SITE_SCOPE_INPUT_EXEMPT above. (orgSummary left this list when
  // W18 PR A rewrote the handler — #6789.)
  'routes/backup/bmr.ts:POST /bmr/recover/authenticate',
  'routes/updateRings.ts:GET /:id/compliance',
  'routes/updateRings.ts:GET /:id/patches',
  // Compliance list (see note in SITE_SCOPE_INPUT_EXEMPT). Reached via user
  // auth (requireScope) but exempt because the escrow enrichment is constrained
  // to the org- and site-scoped device set listStatusRows already resolved.
  'routes/security/compliance.ts:GET /encryption',
  // Site-gated via the cross-file buildDeviceScope (see SITE_SCOPE_INPUT_EXEMPT).
  'routes/devices/tpmCoverage.ts:GET /tpm-coverage',
]);

// BASELINE RATCHET — pre-existing handlers flagged at the time this detector
// landed (2026-05-31). These are NOT vetted as safe; they are untriaged debt.
// The test below gates against NEW offenders only — any handler added/edited
// after this date that touches device-scoped data without a site gate must be
// fixed (or, if genuinely safe, moved to SITE_SCOPE_INPUT_EXEMPT with a reason).
//
// Burn-down: each entry is either (a) a real site-scope gap to fix by narrowing
// to the caller's accessible devices (see resolveSiteAllowedDeviceIds from the
// 2026-05 sweep), or (b) genuinely exempt — an agent/system token path with no
// user `permissions` context (e.g. routes/agents/*), or an org-wide aggregate
// taking no device input. When triaged, REMOVE the entry here and either fix the
// handler or add it to SITE_SCOPE_INPUT_EXEMPT. The "no stale entries" test makes
// the ratchet one-directional — a fixed handler's baseline entry must be removed.
// Full plan + triage guidance: docs/superpowers/plans/ai-mcp/2026-05-31-site-scope-input-scanner.md
const SITE_SCOPE_INPUT_BASELINE: ReadonlySet<string> = new Set<string>([
]);

describe('site-scope coverage — input-sourced / list-style', () => {
  it('no NEW handler touches device-scoped data without a site-scope gate', async () => {
    const routes = await findRoutesTouchingDeviceData();
    const offenders = routes.filter(
      (r) =>
        !r.usesSiteScopeGate &&
        !SITE_SCOPE_INPUT_EXEMPT.has(r.id) &&
        !SITE_SCOPE_INPUT_BASELINE.has(r.id),
    );

    const message =
      offenders.length === 0
        ? ''
        : `\n${offenders.length} NEW handler(s) read/write device-scoped data ` +
          `(device/site column condition or devices join) without a site-scope ` +
          `gate:\n` +
          offenders.map(formatOffender).join('\n') +
          `\n\nFix by narrowing to the caller's accessible devices (see ` +
          `resolveSiteAllowedDeviceIds in the 2026-05 sweep). If genuinely safe ` +
          `(agent/system token path, or an org-wide aggregate with no device ` +
          `input), add the id to SITE_SCOPE_INPUT_EXEMPT with a one-line reason. ` +
          `Do NOT add to SITE_SCOPE_INPUT_BASELINE — that set is frozen and only ` +
          `shrinks.`;

    expect(offenders, message).toEqual([]);
  });

  it('every input-exempt entry stays backed by a non-user-session auth guard', async () => {
    // Re-verification: the SITE_SCOPE_INPUT_EXEMPT entries are justified by the
    // route having no user `permissions` context (agent/helper/portal/viewer/
    // admin token auth). If such a file is later migrated to the plain user
    // `authMiddleware`, it WOULD carry a `permissions` context and become a real
    // site-scope gap, but the exempt entry would silently keep it green. Catch
    // that drift: each exempt must either reference a non-user auth guard in its
    // file, or be an explicitly-listed user-session exception.
    const routes = await findRoutesTouchingDeviceData();
    const byId = new Map(routes.map((r) => [r.id, r] as const));
    const unjustified: string[] = [];
    for (const id of SITE_SCOPE_INPUT_EXEMPT) {
      const route = byId.get(id);
      // A missing id is a stale entry — owned by the shrink-only test below.
      if (!route) continue;
      if (route.referencesNonUserAuthGuard) continue;
      if (SITE_SCOPE_INPUT_EXEMPT_USER_SESSION_OK.has(id)) continue;
      unjustified.push(id);
    }
    const message =
      unjustified.length === 0
        ? ''
        : `\nSITE_SCOPE_INPUT_EXEMPT entries reached via the user authMiddleware ` +
          `(they carry a \`permissions\` context) but no longer backed by a ` +
          `non-user-session auth guard in their file:\n` +
          unjustified.map((s) => `  - ${s}`).join('\n') +
          `\n\nThis exemption assumed no user permissions context. Either restore ` +
          `the non-user guard, fix the handler to site-scope, or — if it is a ` +
          `genuine user-session exception (mobile/OAuth device row, cross-file ` +
          `gate) — add it to SITE_SCOPE_INPUT_EXEMPT_USER_SESSION_OK with a reason.`;
    expect(unjustified, message).toEqual([]);
  });

  it('the baseline/allowlist shrink-only (no stale entries)', async () => {
    // Ratchet: once a baseline handler is fixed (gains a gate) or removed, its
    // entry must be deleted here. This prevents the baseline from masking a
    // future regression on a handler that was fixed in the meantime.
    const routes = await findRoutesTouchingDeviceData();
    const stillFlagged = new Set(
      routes.filter((r) => !r.usesSiteScopeGate).map((r) => r.id),
    );
    const stale = [
      ...SITE_SCOPE_INPUT_BASELINE,
      ...SITE_SCOPE_INPUT_EXEMPT,
    ].filter((e) => !stillFlagged.has(e));
    const message =
      stale.length === 0
        ? ''
        : `\nBaseline/exempt entries no longer flagged (handler fixed or moved — ` +
          `remove them so the ratchet tightens):\n` +
          stale.map((s) => `  - ${s}`).join('\n');
    expect(stale, message).toEqual([]);
  });
});

/**
 * Third detector: DEAD permissions-sourced site gates. This is the blind spot
 * the #1042 re-review uncovered. The two detectors above check whether a
 * site-scope gate is *present* in source. They do NOT check whether it ever
 * *runs*: the fail-open idiom
 *
 *     const perms = c.get('permissions');
 *     if (perms?.allowedSiteIds && !canAccessSite(perms, device.siteId)) deny();
 *
 * reads `permissions` from the request context — which is populated ONLY by
 * `requirePermission` middleware (`middleware/auth.ts` does
 * `c.set('permissions', …)`), NEVER by `authMiddleware`/`requireScope`. A route
 * carrying only `requireScope` leaves `perms` `undefined`, so `perms?.…` is
 * falsy, the guard is skipped, and a site-restricted partner user reads/writes
 * out-of-site devices. The gate text is present (so the detectors above pass),
 * but it is dead. The original scanner treated `canAccessSite`/`allowedSiteIds`
 * as proof of a gate; this detector additionally requires a LIVE source for the
 * `permissions` context.
 *
 * {@link findRoutesWithDeadPermsSiteGate} flags a route when its handler — or a
 * file-local helper it calls — gates on the `permissions` context with no live
 * source (`requirePermission(` in the chain, a `getUserPermissions(` fallback,
 * or self-resolving `requireSiteAccess`). Fail-closed helpers that THROW on a
 * missing context (`getDeviceWithOrgAndSiteCheck`) are excluded — they break
 * the request rather than leak.
 *
 * Routes that legitimately gate via `getUserPermissions` fallback are NOT
 * flagged — e.g. `routes/security/{posture,status,threats}.ts`, which fetch
 * permissions themselves (PR #900) and so stay live under plain `requireScope`.
 */
// Vetted-safe: confirmed NOT a dead gate despite matching the static shape.
// Each entry MUST carry a one-line justification.
const DEAD_PERMS_GATE_EXEMPT: ReadonlySet<string> = new Set<string>([
  // remote/index.ts mounts auth -> requirePermission(REMOTE_ACCESS) -> MFA
  // before sessionRoutes. Its live permission context is inherited by these
  // child handlers; the file-local scanner cannot see the parent mount.
  // remote.test.ts exercises parent-only loading, same-site success and
  // cross-site/no-side-effect denials for all four capability endpoints.
  'routes/remote/sessions.ts:POST /sessions/:id/ws-ticket',
  'routes/remote/sessions.ts:POST /sessions/:id/desktop-connect-code',
  'routes/remote/sessions.ts:GET /ice-servers',
  'routes/remote/sessions.ts:POST /sessions/:id/ice',
  // (Empty.) `routes/eventWs.ts:POST /ws-ticket` lived here because the
  // detector matched `c.get('permissions')` inside the handler's own comment
  // EXPLAINING that it deliberately does NOT read that context — it sources the
  // site gate from `auth.allowedSiteIds` instead. #4019 made the scanner read
  // comment-stripped source, so the false positive is gone and the shrink-only
  // ratchet below correctly demands the entry go. The route's posture is
  // unchanged; only the scanner's view of it is.
]);

// BASELINE RATCHET — routes whose perms-sourced site gate is dead RIGHT NOW,
// carried as frozen debt so this detector lands green and blocks NEW offenders.
// The "shrink-only" test makes the ratchet one-directional: as each entry gains
// a live perms source (and drops out of the flagged set), its line MUST be
// removed.
//
// History: the detector first flagged 5 dead gates (dnsSecurity GET /events+
// /stats, huntress GET /incidents, peripheralControl GET /activity, sentinelOne
// GET /threats) — all independently fixed in #1036's final revision (now in
// main), so they are NOT listed here.
//
// The 11 dead read/mutation gates introduced by #1041 (mutations batch1) and
// #1042 (reads batch2) — networkBaselines GET /:id + /:id/changes, networkChanges
// GET /:id, remote/sessions {DELETE /sessions/stale, GET /sessions, GET
// /sessions/history, GET /sessions/:id, POST /sessions/:id/offer}, and
// remote/transfers {GET /transfers, GET /transfers/:id, GET /transfers/:id/download}
// — were all FIXED by #1051: each chain now carries
// `requirePermission(DEVICES_READ)` immediately after `requireScope`, which
// populates `c.get('permissions')` so the existing `allowedSiteIds` site
// narrowing actually runs. DEVICES_READ is granted to every device-viewing role
// (no lockout). The route tests were de-masked to populate `permissions` via a
// `requirePermission` mock rather than the auth-middleware mock. The baseline is
// therefore empty; the shrink-only ratchet keeps it that way and blocks any NEW
// offender.
const DEAD_PERMS_GATE_BASELINE: ReadonlySet<string> = new Set<string>([
]);

describe('site-scope coverage — dead permissions-sourced gate', () => {
  it('no route gates on the permissions context without a live source', async () => {
    const routes = await findRoutesWithDeadPermsSiteGate();
    const offenders = routes.filter(
      (r) =>
        !DEAD_PERMS_GATE_EXEMPT.has(r.id) && !DEAD_PERMS_GATE_BASELINE.has(r.id),
    );

    const message =
      offenders.length === 0
        ? ''
        : `\n${offenders.length} route(s) gate site access on the \`permissions\` ` +
          `context but have no live source for it (no requirePermission in the ` +
          `chain, no getUserPermissions fallback, no requireSiteAccess) — the ` +
          `site gate is present in source but NEVER runs:\n` +
          offenders.map(formatOffender).join('\n') +
          `\n\nFix by adding requirePermission(DEVICES_READ/…) to the middleware ` +
          `chain (populates c.get('permissions')), OR a getUserPermissions ` +
          `fallback in the handler. If genuinely safe, add the id to ` +
          `DEAD_PERMS_GATE_EXEMPT with a one-line reason. Do NOT extend ` +
          `DEAD_PERMS_GATE_BASELINE — that set is frozen and only shrinks.`;

    expect(offenders, message).toEqual([]);
  });

  it('the baseline/allowlist shrink-only (no stale entries)', async () => {
    const routes = await findRoutesWithDeadPermsSiteGate();
    const stillFlagged = new Set(routes.map((r) => r.id));
    const stale = [...DEAD_PERMS_GATE_BASELINE, ...DEAD_PERMS_GATE_EXEMPT].filter(
      (e) => !stillFlagged.has(e),
    );
    const message =
      stale.length === 0
        ? ''
        : `\nDead-perms-gate baseline/exempt entries no longer flagged (handler ` +
          `gained a live source or moved — remove them so the ratchet tightens):\n` +
          stale.map((s) => `  - ${s}`).join('\n');
    expect(stale, message).toEqual([]);
  });
});

/**
 * Fourth detector: the SCANNER'S OWN blind spot. Every detector above reads a
 * per-route window capped at `HANDLER_SLICE_BYTES`. A handler longer than the
 * cap is read only in part, and before #4019 that truncation was silent AND
 * unsafe: comments counted against the budget, so a long explanatory comment
 * could push a handler's device-table access out of the window and drop the
 * route out of `findRoutesTouchingDeviceData()` entirely — taking its allowlist
 * entry with it, and hiding any site-scope gap introduced further down. A
 * comment could evict a route from a security scanner.
 *
 * #4019 removed the cap from the device-data detector (it now reads the whole
 * handler) and made the scanner read comment-stripped source, which leaves
 * exactly one direction where truncation can still weaken an answer rather than
 * merely over-flag: the DEAD-GATE detector. It must see the handler's
 * `permissions`/`allowedSiteIds` read to judge it, so a fail-open site check
 * sitting past the cap reads as "no site gate here at all" instead of "dead
 * gate". {@link findRoutesWithGateBeyondWindow} reports precisely the routes
 * where that happened AND where seeing the gate would have changed the verdict
 * (nothing inside the window supplies a live `permissions` source).
 *
 * There is deliberately no allowlist. A hit means the scanner cannot answer for
 * that handler, which is a fact about the scanner, not a policy call: either
 * hoist the site check to the top of the handler, split the handler, or raise
 * the cap.
 */
describe('site-scope coverage — scanner truncation blind spot', () => {
  it('never stops reading before a perms-sourced site gate', async () => {
    const blind = await findRoutesWithGateBeyondWindow();
    const truncated = await findRoutesWithTruncatedHandlerWindow();

    // Non-degeneracy control. `blind` being empty is the PASSING state, so this
    // assertion would stay green forever if the wiring silently broke (wrong
    // import, a `scanAllRoutes` filter bug, ROUTE_DIR pointing at an empty
    // tree) and both helpers just returned []. The corpus really does contain
    // handlers longer than HANDLER_SLICE_BYTES — several were added to the
    // exempt sets above precisely because widening the detector caught them —
    // so require that the scanner still sees at least one.
    expect(
      truncated.length,
      'No route window truncates at HANDLER_SLICE_BYTES at all — the truncation ' +
        'detector is almost certainly not wired to the corpus any more, which ' +
        'would make the blind-spot assertion below vacuously green.',
    ).toBeGreaterThan(0);

    const message =
      blind.length === 0
        ? ''
        : `\n${blind.length} handler(s) put their \`permissions\`-sourced site ` +
          `gate PAST the ${'`HANDLER_SLICE_BYTES`'} window the dead-gate detector ` +
          `reads, with no live permissions source inside the window — so the ` +
          `detector reported "no gate" where it would have reported "DEAD gate":\n` +
          blind.map(formatOffender).join('\n') +
          `\n\n(${truncated.length} of the scanned route windows currently ` +
          `truncate at the cap; only the ones above change an answer.)\n\n` +
          `Fix by moving the site check to the top of the handler, splitting the ` +
          `handler, or raising HANDLER_SLICE_BYTES. Do NOT allowlist this — a ` +
          `hit means the scanner cannot answer for the handler at all.`;

    expect(blind, message).toEqual([]);
  });
});

describe('site-scope coverage — room inside the scanner window', () => {
  it('POST /software/deploy reaches its site check with at least 500 bytes to spare', () => {
    const source = stripComments(
      readFileSync(new URL('../../routes/software.ts', import.meta.url), 'utf8'),
    );
    const routeStart = source.search(/softwareRoutes\.post\(\s*'\/deploy',/);
    expect(routeStart).toBeGreaterThan(-1);
    const offset = source.slice(routeStart).indexOf('canAccessSite(');
    expect(offset).toBeGreaterThan(-1);
    expect(offset).toBeLessThanOrEqual(HANDLER_SLICE_BYTES - 500);
  });
});

/**
 * Fifth check: the scanner's list of shared permissions-setting gates
 * (`PERMS_CONTEXT_GATE_FACTORIES` in `routeScan.ts`) is a claim it cannot check
 * by reading source — a route carrying one of these gates is treated as having
 * a live `permissions` context. This probe makes the claim executable: each
 * listed gate is driven through every path it admits, and an admitted request
 * that reaches the handler with `permissions` unset fails here, because the
 * dead-gate detector above would otherwise wave through a site gate that never
 * runs.
 */
type ProbeCaller = { userId: string; scope: 'organization' | 'partner'; orgId?: string; partnerId?: string };
type GateProbe = {
  path: string;
  caller: ProbeCaller;
  gate: MiddlewareHandler;
  url: string;
};

const PROBE_ORG = '11111111-1111-4111-8111-111111111111';
const PROBE_OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const PROBE_PARTNER = '33333333-3333-4333-8333-333333333333';

const GATE_PROBES: Record<(typeof PERMS_CONTEXT_GATE_FACTORIES)[number], { grants: Record<string, string[]>; cases: GateProbe[] }> = {
  requireOrgReadOrOwnOrgRead: {
    grants: {
      [`partner-reader:${PROBE_PARTNER}`]: ['organizations:read'],
      [`org-reader:${PROBE_ORG}`]: ['organizations:read'],
      [`backup-reader:${PROBE_ORG}`]: ['backup:read'],
      [`any-role:${PROBE_ORG}`]: ['devices:read'],
    },
    cases: [
      {
        path: 'partner scope, organizations:read (strict gate)',
        caller: { userId: 'partner-reader', scope: 'partner', partnerId: PROBE_PARTNER },
        gate: requireOrgReadOrOwnOrgRead({ orgIdFrom: { query: 'orgId' }, orgScopeGrant: { resource: 'backup', action: 'read' } }),
        url: `/probe?orgId=${PROBE_ORG}`,
      },
      {
        path: 'organization user naming another org (strict gate)',
        caller: { userId: 'org-reader', scope: 'organization', orgId: PROBE_ORG, partnerId: PROBE_PARTNER },
        gate: requireOrgReadOrOwnOrgRead({ orgIdFrom: { query: 'orgId' } }),
        url: `/probe?orgId=${PROBE_OTHER_ORG}`,
      },
      {
        path: 'organization user holding organizations:read, own org',
        caller: { userId: 'org-reader', scope: 'organization', orgId: PROBE_ORG, partnerId: PROBE_PARTNER },
        gate: requireOrgReadOrOwnOrgRead({ orgIdFrom: { query: 'orgId' }, orgScopeGrant: { resource: 'backup', action: 'read' } }),
        url: `/probe?orgId=${PROBE_ORG}`,
      },
      {
        path: 'organization user admitted by the named grant, own org',
        caller: { userId: 'backup-reader', scope: 'organization', orgId: PROBE_ORG, partnerId: PROBE_PARTNER },
        gate: requireOrgReadOrOwnOrgRead({ orgIdFrom: { query: 'orgId' }, orgScopeGrant: { resource: 'backup', action: 'read' } }),
        url: `/probe?orgId=${PROBE_ORG}`,
      },
      {
        path: 'organization user admitted by any role (no grant named), own org',
        caller: { userId: 'any-role', scope: 'organization', orgId: PROBE_ORG, partnerId: PROBE_PARTNER },
        gate: requireOrgReadOrOwnOrgRead(),
        url: '/probe',
      },
    ],
  },
};

describe('site-scope coverage — shared gates counted as a live permissions source', () => {
  it('every listed gate has a probe', () => {
    expect(Object.keys(GATE_PROBES).sort()).toEqual([...PERMS_CONTEXT_GATE_FACTORIES].sort());
  });

  for (const [name, { grants, cases }] of Object.entries(GATE_PROBES)) {
    for (const probe of cases) {
      it(`${name} sets permissions when it admits: ${probe.path}`, async () => {
        probeGrants.clear();
        for (const [key, value] of Object.entries(grants)) probeGrants.set(key, value);

        const app = new Hono();
        app.onError((err, c) => {
          if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
          throw err;
        });
        app.use('*', async (c, next) => {
          c.set('auth' as never, {
            principal: { kind: 'user_session' },
            user: { id: probe.caller.userId },
            scope: probe.caller.scope,
            orgId: probe.caller.orgId ?? null,
            partnerId: probe.caller.partnerId ?? null,
          } as never);
          await next();
        });
        app.get('/probe', probe.gate, (c) =>
          c.json({ permissionsSet: c.get('permissions' as never) !== undefined }),
        );

        const res = await app.request(probe.url);
        expect(res.status, `${name} should admit: ${probe.path}`).toBe(200);
        expect(await res.json()).toEqual({ permissionsSet: true });
      });
    }
  }
});
