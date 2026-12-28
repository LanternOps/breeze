import { Context, Next, type MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { verifyToken, TokenPayload } from '../services/jwt';
import { getBoundMobileDeviceBlock, mobileDeviceBlockedResponse } from './mobileDeviceBlocked';
import { getUserPermissions, hasPermission, canAccessOrg, canAccessSite, UserPermissions } from '../services/permissions';
import { normalizeSiteAllowlist } from '../services/siteAllowlist';
import { isTokenIssuedBeforePasswordChange, isUserTokenRevoked } from '../services/tokenRevocation';
import { runPreContextChecks } from './preContextChecks';
import { chargeUserRateBudget } from './rateLimitBudget';
import { db, runOutsideDbContext, withDbAccessContext, withRequestDbAccessContext, withSystemDbAccessContext, type DbAccessContext, type DbAccessScope } from '../db';
import { runWithRequestStatementBudget } from '../db/requestStatementBudget';
import { getDbRequestStatementTimeoutMs } from '../db/requestStatementTimeout';
import { users, partnerUsers, organizations } from '../db/schema';
import { UNASSIGNED_POOL_ORG_TYPE } from '../services/unassignedPool/orgType';
import { orderAccessibleOrgIds } from './accessibleOrgOrder';
import { and, eq, inArray, isNull, ne, or, SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { AiOriginRef } from '@breeze/shared';
import type { PartnerTrustState } from '../db/schema/orgs';
import { ENABLE_2FA } from '../routes/auth/schemas';
import { assertActiveTenantContext, TenantInactiveError } from '../services/tenantStatus';
import { writeAuditEvent } from '../services/auditEvents';
import { captureException, withSentryRequestScope } from '../services/sentry';
import { getEffectiveMfaPolicy } from '../services/mfaPolicy';
import { ipAllowlistGuard } from './ipAllowlistGuard';
import { markPermissionGate } from './permissionGate';
import { isAutomationPrincipal, isFlowPrincipal } from './principalKind';
import { isSelfManagedDbContextRoute } from './selfManagedDbContextRoutes';
import { isReportHistoryReadRoute } from './reportHistoryRoutes';
import {
  computeReportHistoryReach,
  EMPTY_REPORT_HISTORY_REACH,
  type ReportHistoryReach,
} from '../services/reportHistoryAccess';
import { withPoolLane } from './poolLane';

/**
 * The transports/actors that can produce an AuthContext.
 *
 * - `user_session`  a Breeze user (MSP tech / admin) authenticated
 *                   interactively via the session JWT. The only kind that can
 *                   satisfy a "requires a Breeze operator" gate.
 * - `client_user`   an END-CUSTOMER human in a client surface (AI for Office
 *                   via Entra SSO). Interactive, but NOT a Breeze operator —
 *                   kept separate so a gate meaning "a tech" can never be
 *                   satisfied by a customer's employee.
 * - `api_key`       an MCP/partner API key. Carries its creator's user id but
 *                   acts autonomously, with no human present.
 * - `oauth_grant`   an MCP-OAuth access token acting for a user.
 * - `agent`         a device agent.
 * - `helper`        a Breeze Helper desktop session.
 * - `system`        synthetic contexts built by background jobs, workers, and
 *                   schedulers that have no external caller at all. TRUSTED
 *                   internal origin — not a dumping ground for "don't know".
 * - `unknown`       provenance is genuinely unrecoverable. Only produced when
 *                   reconstructing a principal for a record written before
 *                   this discriminator existed. Trusted by nothing, and
 *                   deliberately NOT folded into `system`: a future gate that
 *                   trusts internal system callers must not thereby trust
 *                   records whose origin nobody can vouch for.
 */
export type PrincipalKind =
  | { kind: 'user_session' }
  | { kind: 'client_user' }
  // `partnerServicePrincipalId` is set only for a partner service principal
  // (`brz_sp_` key) on the MCP endpoint. It is still an API-key-class machine
  // caller everywhere (no interactive session, no approval surface), but
  // `apiKeyId` is then a partner_service_principal_keys id, NOT an api_keys
  // id: consumers that resolve `apiKeyId` against api_keys must check
  // isPartnerServicePrincipal() first. `auth.user` is the principal's owner,
  // borrowed for per-tool RBAC only; it never reaches breeze.user_id.
  // `servicePrincipalId` is set only for an org service-principal key
  // (api_keys.principal_type = 'service') on the MCP endpoint. `auth.user` is
  // then the user recorded as the key's creator (whoever adopted or last
  // rotated it), whose role the per-tool check reads; that check also requires
  // the user to still be an active member (aiGuardrails).
  | { kind: 'api_key'; apiKeyId?: string; partnerServicePrincipalId?: string; servicePrincipalId?: string }
  | { kind: 'oauth_grant'; grantId?: string }
  | { kind: 'agent'; deviceId?: string }
  | { kind: 'helper'; deviceId?: string }
  // An AI operator agent acting as itself (spec 2026-08-22 §3). Built only by
  // services/aiAgents/agentAuthContext.ts. NEVER satisfies any user-RBAC gate.
  | { kind: 'ai_agent'; agentId: string; runId: string }
  // A published flow's run acting as itself (tool catalog W04, #5219, Open
  // Decision 7). Built only by services/flows/flowAuthContext.ts. NEVER
  // satisfies any user-RBAC gate. It has NO agent id: a site that needs one
  // stays agent-only and refuses a flow (automationPrincipal.contract.test.ts)
  // — never substitute `runId` for an agent id.
  | { kind: 'flow'; flowId: string; runId: string }
  | { kind: 'system'; reason: string }
  | { kind: 'unknown' };

/**
 * Gate for "a human must be doing this". Use instead of hand-written
 * `principal.kind === 'user_session'` checks so the rule has one definition.
 *
 * Deliberately an allowlist of ONE: every other kind acts without a person
 * present, including `oauth_grant` (which acts *for* a user but not *as* an
 * interactive session).
 */
export { isAiAgentPrincipal, isAutomationPrincipal, isFlowPrincipal } from './principalKind';

/** True for a partner service principal (`brz_sp_` key) caller. */
export function isPartnerServicePrincipal(auth: Pick<AuthContext, 'principal'>): boolean {
  return auth.principal?.kind === 'api_key' && Boolean(auth.principal.partnerServicePrincipalId);
}

export function isInteractiveUserSession(auth: Pick<AuthContext, 'principal'>): boolean {
  return auth.principal.kind === 'user_session';
}

/**
 * "A human must be doing this" — UNCONDITIONAL. NOT redundant with
 * requireMfa(): API-key and MCP-OAuth contexts are built with `token: {}`
 * (routes/mcpServer.ts), and hasSatisfiedMfa returns true for ANY context
 * when ENABLE_2FA is off — so on such a deployment the MFA gate would ADMIT a
 * machine principal. This gate is what makes "machine-principal denial with
 * zero state change" independent of MFA configuration. Place it before any
 * lookup so a denial costs no query. Used by device maintenance (RMM-QA-176,
 * on entry AND exit) and device move-org (spec 2026-09-18 D1).
 */
export function requireInteractiveSession(): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    const auth = c.get('auth') as AuthContext | undefined;
    if (!auth || !isInteractiveUserSession(auth)) {
      return c.json({ error: 'Interactive user session required' }, 403);
    }
    return next();
  };
}

/** The 403 message an HTTP gate returns to an automation principal. */
function automationHttpDenial(auth: Pick<AuthContext, 'principal'>): string {
  return isFlowPrincipal(auth) ? 'Flows cannot call HTTP routes' : 'AI agents cannot call HTTP routes';
}

export interface AuthContext {
  /**
   * What KIND of principal this context represents — distinct from WHO it
   * represents (`user`) and from what it may reach (`scope`).
   *
   * This exists because `user.id` cannot answer "is a human doing this?".
   * An MCP API key is built with `user.id = apiKey.createdBy`
   * (buildAuthFromApiKey), so a key and the human who minted it are
   * indistinguishable by identity alone — and MCP deliberately auto-executes
   * Tier-3 tools without approval. Any gate that must mean "a person, in a
   * session, right now" needs this discriminator; user identity is not enough.
   */
  principal: PrincipalKind;

  /**
   * Set when this request originated from an AI surface (#5022 W01). Minted
   * ONCE per surface -- autonomous agent run, chat session, MCP ledger session
   * -- never per tool.
   *
   * This is the in-process CARRIER and the only route into the act/verify
   * bypass lanes (`executeCommandWithSystemPrecheck`), which never enter
   * `executeTool`. It is NOT the conduit: no insert chokepoint receives an
   * AuthContext, so the origin is passed explicitly through each dispatch
   * options bag as well. Use `services/aiDispatch.ts` -- do not hand-thread it.
   */
  aiOrigin?: AiOriginRef;

  /**
   * AI chat TOOL auth only (#6675): the org an org-scoped AI write defaults to
   * when the tool input names none. Set to the session org for a chat whose
   * org was anchored by the device page it was opened from (recorded
   * server-side in `ai_sessions.context_snapshot`, `aiSessionOrgAnchor.ts`).
   *
   * A default, never a grant: `resolveWritableToolOrgId` re-checks
   * `canAccessOrg` on every call and an explicit `orgId` always wins. It does
   * not narrow reads — the caller's reach is unchanged.
   */
  aiWriteDefaultOrgId?: string;

  /**
   * Wisp (w00 A2, A23): the delegation grant this call runs under. Defined and
   * read by W03 (the memory tools refuse without it, `services/wisp/memoryTools.ts`);
   * populated by W04 (`narrowAuthToCeiling`, a chat turn under a grant) and by
   * W05/W02 (an agent run carrying a grant id). Absent everywhere else, so
   * no other caller can reach grant-scoped memory.
   *
   * - `grantId` / `grantRevisionId` pin the ceiling (`resolveGrantCeiling`).
   * - `sessionId` is the `ai_sessions.id` of the calling turn (W04 stamps
   *   `session.breezeSessionId`; W05 stamps `run.sessionId ?? null`). Optional
   *   so populators without a session compile unchanged; `remember` records it
   *   as the block's `sourceSessionId` and the model can never supply it.
   */
  wispGrant?: { grantId: string; grantRevisionId: string; sessionId?: string | null };

  user: {
    id: string;
    email: string;
    name: string;
    isPlatformAdmin: boolean;
  };
  token: TokenPayload | null;
  partnerId: string | null;
  orgId: string | null;
  scope: 'system' | 'partner' | 'organization';

  /**
   * Pre-computed list of org IDs this user can access.
   * - string[] = user can access these specific orgs (org or partner scope)
   * - null = user can access ALL orgs (system scope)
   *
   * For partner scope the order is deterministic (`orderAccessibleOrgIds`,
   * #9529) because `[0]` is still a fallback default in places. Prefer an
   * explicit org over reading `[0]`.
   */
  accessibleOrgIds: string[] | null;

  /**
   * The caller's `partner_users.org_access` flag ('all' | 'selected' | 'none'),
   * set for partner-scope requests that resolved a partner membership.
   * This is the capability gate for PARTNER-WIDE writes (policies that apply
   * to every org under the partner): only 'all' may create/modify them —
   * see canManagePartnerWidePolicies in services/configurationPolicy.
   * Deliberately not derivable from `accessibleOrgIds`: a 'selected' user
   * whose selection covers every current org still must not administer
   * partner-wide state (it also governs orgs created later). Undefined for
   * contexts that never resolve a membership (org scope, agent, helper, MCP
   * keys) — those fail closed at the gate.
   */
  partnerOrgAccess?: 'all' | 'selected' | 'none' | null;

  /**
   * #6771. The report-history capability: the caller's OWN out-of-service
   * orgs (suspended / churned / offboarding / archived) whose report
   * definitions and run metadata it may READ, with its live scope in each.
   * Deliberately NOT part of `accessibleOrgIds` / `canAccessOrg` /
   * `orgCondition` — those stay active/trial-only for every route.
   *
   * Set ONLY by `authMiddleware`, ONLY for partner-scope requests to the
   * report-history GET routes (`isReportHistoryReadRoute`); undefined
   * everywhere else. Consume it only through `services/reportHistoryAccess.ts`
   * and the history branches of `routes/reports/helpers.ts`, for the
   * 'read_history' action.
   */
  reportHistory?: ReportHistoryReach;

  /**
   * Helper to get the org filter condition for any table.
   * Returns undefined for system scope (no filter needed).
   *
   * Usage:
   *   const data = await db.select().from(devices).where(auth.orgCondition(devices.orgId));
   */
  orgCondition: (orgIdColumn: PgColumn) => SQL | undefined;

  /**
   * Check if user can access a specific org ID.
   * Use when validating an orgId passed as a parameter.
   */
  canAccessOrg: (orgId: string) => boolean;

  /**
   * Site-axis allowlist (sub-org restriction). `undefined` = no site
   * restriction (full access to every site in accessible orgs). Mirrors
   * `UserPermissions.allowedSiteIds`. Populated for organization-scope users;
   * left undefined for partner/system scope.
   */
  allowedSiteIds?: string[];

  /**
   * Check if the caller can access a specific site. Returns `true` when
   * unrestricted (`allowedSiteIds` undefined). A site-restricted caller is
   * denied for a null/undefined siteId (e.g. a device with no site assignment).
   */
  canAccessSite?: (siteId: string | null | undefined) => boolean;

  /**
   * Device-axis allowlist — pins a caller to an EXACT set of device ids,
   * tighter than `allowedSiteIds` (which admits every device in the site).
   * `undefined` = no device restriction. Set only for a device-bound AI
   * agent run (`agentAuthContext.buildAgentAuthContext`); every other
   * AuthContext construction site never sets it, so behavior for
   * interactive/user/helper/MCP callers is unchanged. Enforced in
   * `verifyDeviceAccess` (services/aiTools.ts) — the chokepoint every
   * per-deviceId tool call routes through.
   */
  allowedDeviceIds?: readonly string[];

  /**
   * Set ONLY for Breeze Helper sessions (helperAuth). When present, the
   * AI-tools executeTool gate forces every tool's device input to this device
   * id and denies org-wide tools — the Helper can act only on its own device.
   * Undefined for all normal (user/agent) contexts.
   */
  helperDeviceId?: string;

  /**
   * Owning partner of the Helper-authenticated device. This is deliberately
   * separate from `partnerId`: Helper tokens remain organization-scoped and
   * must never activate partner-wide RLS branches. Use this field only for
   * resource-owned configuration lookups such as partner LLM BYOK.
   */
  helperDevicePartnerId?: string | null;
}

declare module 'hono' {
  interface ContextVariableMap {
    auth: AuthContext;
    permissions: UserPermissions;
    trustState: PartnerTrustState;
  }
}

/**
 * Build the AuthContext site-axis closure (`canAccessSite`). An `undefined`
 * allowlist means unrestricted — returns true for every site (partner/system
 * scope, or org users with no site restriction). A restricted caller is denied
 * for a null/undefined siteId (e.g. a device with no site assignment). An empty
 * allowlist denies all sites, matching `permissions.canAccessSite` semantics.
 *
 * Single source of truth for the closure, reused by the request path
 * (authMiddleware) and the MCP API-key path (buildAuthFromApiKey) so the two
 * never drift.
 */
export function siteAccessCheck(
  allowedSiteIds?: string[]
): (siteId: string | null | undefined) => boolean {
  // A malformed (non-array, e.g. null) allowlist denies every site (#6790).
  const allowed = normalizeSiteAllowlist(allowedSiteIds);
  return (siteId) => {
    if (allowed === undefined) return true;
    if (!siteId) return false;
    return allowed.includes(siteId);
  };
}

/**
 * Paths the user is permitted to hit while in the mfa_enrollment_required
 * state. Without this they couldn't enroll MFA — the same gate would
 * bounce them off the setup endpoints. Kept intentionally tight.
 *
 * Path is the API path *after* the `/api/v1` mount, e.g. `/auth/mfa/setup`.
 */
export function isMfaEnrollmentExemptPath(path: string, method?: string): boolean {
  // Strip the /api/v1 prefix if present so the check works whether Hono
  // gives us the absolute path or a sub-app path.
  const rel = path.startsWith('/api/v1') ? path.slice('/api/v1'.length) : path;

  // READ of the caller's own partner status (#6627). The account-inactive
  // screen's only call; partnerGuard already skips it so a pending/suspended
  // partner can learn its status. Without this a pending hosted partner whose
  // role forces MFA got 428 here, the inactive screen had nothing to render,
  // and the user bounced /account/inactive → / → 403 PARTNER_INACTIVE →
  // /account/inactive forever. It returns only id/name/slug/status and the
  // operator-set status CTA — no tenant data. Exact path and GET/HEAD only:
  // any write, sub-path or sibling /partner route stays behind the gate.
  if (rel === '/partner/me' && (method === 'GET' || method === 'HEAD')) return true;

  if (rel === '/auth/logout') return true;
  // The CF-Access-fronted twin of /auth/logout: it durably revokes refresh
  // authority and mints a one-time ticket to the Cloudflare logout hops —
  // pure teardown. A policy-required, unenrolled user (every fresh-install
  // bootstrap Partner Admin since RMM-QA-164) must still be able to sign
  // out, or the CF session can never be terminated. Exact match: the GET
  // hops are ticket-authenticated and never reach this gate.
  if (rel === '/auth/cf-access-logout/prepare') return true;
  // /users/me is exempted WHOLESALE so an unenrolled user can load their profile
  // (GET) and finish enrolling. This path-level exemption cannot see the body,
  // so the narrower rule — that it must NOT admit a RECOVERY-ADDRESS change
  // (SR2-18) — is enforced in the PATCH /users/me handler (routes/users.ts),
  // which re-checks getEffectiveMfaPolicy + userIsMfaProtected before recording
  // a pending email.
  if (rel === '/users/me') return true;
  if (rel.startsWith('/auth/mfa/')) return true;
  // Phone verification is part of the MFA setup flow (SMS factor).
  if (rel.startsWith('/auth/phone/')) return true;
  // Passkey registration is an enrollment action (passkey is the always-allowed,
  // phishing-resistant factor). Without this, a policy-required-but-unenrolled
  // user is 428'd on /auth/passkeys/register/* and can never enroll a passkey.
  if (rel.startsWith('/auth/passkeys/')) return true;
  // Starting an IdP re-authentication is an enrollment action for a
  // PASSWORDLESS SSO account (#4018) — it is how such a user proves identity
  // to install a first factor, since they have no password to prove. The route
  // changes no account state on its own; it only begins an OIDC round trip.
  if (rel.startsWith('/sso/reauth/')) return true;
  return false;
}

/**
 * Build the AuthContext org-axis closures (`orgCondition`, `canAccessOrg`)
 * from a resolved `accessibleOrgIds` list. `null` = unrestricted (system
 * scope — no filter, always true); `[]` = no accessible orgs (impossible
 * condition, always false); otherwise an equality or IN-list filter.
 *
 * Single source of truth for the org-axis closures, reused by the request
 * path (authMiddleware, for all three scopes — `accessibleOrgIds` is already
 * scope-resolved by `computeAccessibleOrgIds` by the time this runs) and by
 * `services/actionIntents/actorContext.ts`, which reconstructs a one-org
 * AuthContext (`accessibleOrgIds: [intent.orgId]`) for the durable release
 * worker's revalidated actor — passing a single-element array here collapses
 * to exactly the same `eq(orgIdColumn, orgId)` / identity-check shape
 * authMiddleware produces for an organization-scope token, so the two paths
 * can never drift.
 */
export function buildOrgAccessClosures(
  accessibleOrgIds: string[] | null
): {
  orgCondition: (orgIdColumn: PgColumn) => SQL | undefined;
  canAccessOrg: (orgId: string) => boolean;
} {
  const orgCondition = (orgIdColumn: PgColumn): SQL | undefined => {
    if (accessibleOrgIds === null) {
      return undefined; // System scope - no filter
    }
    if (accessibleOrgIds.length === 0) {
      // No accessible orgs - return impossible condition
      return eq(orgIdColumn, '00000000-0000-0000-0000-000000000000');
    }
    if (accessibleOrgIds.length === 1) {
      return eq(orgIdColumn, accessibleOrgIds[0]);
    }
    return inArray(orgIdColumn, accessibleOrgIds);
  };

  const canAccessOrg = (orgId: string): boolean => {
    if (accessibleOrgIds === null) return true; // System scope
    return accessibleOrgIds.includes(orgId);
  };

  return { orgCondition, canAccessOrg };
}

/**
 * Compute which org IDs a user can access based on their scope.
 * Called once per request in authMiddleware.
 */
interface OrgReach {
  /** null = unrestricted (system scope); string[] = the concrete allowlist. */
  orgIds: string[] | null;
  /**
   * The caller's partner_users.org_access flag, when the caller is a partner
   * member. Distinct from `orgIds`: a 'selected' user whose selection happens
   * to cover every current org still must NOT pass 'all'-gated actions
   * (partner-wide writes apply to future orgs too). null for system/org scope
   * and for membership-less partner tokens.
   */
  partnerOrgAccess: 'all' | 'selected' | 'none' | null;
}

export async function computeAccessibleOrgIds(
  scope: 'system' | 'partner' | 'organization',
  partnerId: string | null,
  orgId: string | null,
  userId: string
): Promise<OrgReach> {
  if (scope === 'system') {
    // System users can access all orgs - null indicates no filter
    return { orgIds: null, partnerOrgAccess: null };
  }

  if (scope === 'organization') {
    // Org users can only access their org
    return { orgIds: orgId ? [orgId] : [], partnerOrgAccess: null };
  }

  if (scope === 'partner' && partnerId) {
    // This lookup runs BEFORE withDbAccessContext sets the request's scope,
    // so partner_users and organizations are queried with no breeze.* GUCs
    // set. Once those tables are under RLS, scope='none' (the default)
    // denies everything. Run the whole lookup under a system-scope context
    // so the pre-auth read works; the returned list is only used to build
    // the real (non-system) context the request then runs under.
    return withSystemDbAccessContext(async (): Promise<OrgReach> => {
      const [partnerMembership] = await db
        .select({
          orgAccess: partnerUsers.orgAccess,
          orgIds: partnerUsers.orgIds
        })
        .from(partnerUsers)
        .where(
          and(
            eq(partnerUsers.userId, userId),
            eq(partnerUsers.partnerId, partnerId)
          )
        )
        .limit(1);

      if (!partnerMembership) {
        return { orgIds: [], partnerOrgAccess: null };
      }

      if (partnerMembership.orgAccess === 'none') {
        return { orgIds: [], partnerOrgAccess: 'none' };
      }

      if (partnerMembership.orgAccess === 'selected') {
        const selectedOrgIds = (partnerMembership.orgIds ?? []).filter(
          (value): value is string => typeof value === 'string' && value.length > 0
        );

        // The partner's hidden 'quick_support' org is granted regardless of the
        // curated list. It holds no customer data — only this partner's own
        // ad-hoc support sessions and their ephemeral devices — and it is
        // deliberately absent from every org picker, so it can never appear in
        // partnerUsers.orgIds. Without this a 'selected'-access technician
        // creates a Quick Support session and then reads back zero rows: RLS
        // denies it, silently, and their status panel stays blank forever.
        //
        // Note this is partner-wide: a technician can see (and connect to)
        // Quick Support sessions raised by their colleagues at the same
        // partner. That is the accepted trade-off for keeping authorization on
        // the normal audited path rather than special-casing the connect flow.
        const orgFilter = selectedOrgIds.length > 0
          ? or(
              inArray(organizations.id, selectedOrgIds),
              eq(organizations.type, 'quick_support')
            )
          : eq(organizations.type, 'quick_support');

        const partnerOrgs = await db
          .select({ id: organizations.id, slug: organizations.slug, type: organizations.type })
          .from(organizations)
          .where(
            and(
              eq(organizations.partnerId, partnerId),
              orgFilter,
              inArray(organizations.status, ['active', 'trial']),
              // Holding org is never human-reachable.
              ne(organizations.type, UNASSIGNED_POOL_ORG_TYPE),
              isNull(organizations.deletedAt)
            )
          );

        return { orgIds: orderAccessibleOrgIds(partnerOrgs), partnerOrgAccess: 'selected' };
      }

      // orgAccess=all: partner users can access all orgs under their partner.
      // Both branches go through orderAccessibleOrgIds: `accessibleOrgIds[0]`
      // is a fallback default for AI sessions and tool helpers (#9529).
      const partnerOrgs = await db
        .select({ id: organizations.id, slug: organizations.slug, type: organizations.type })
        .from(organizations)
        .where(
          and(
            eq(organizations.partnerId, partnerId),
            inArray(organizations.status, ['active', 'trial']),
            // Holding org is never human-reachable.
            ne(organizations.type, UNASSIGNED_POOL_ORG_TYPE),
            isNull(organizations.deletedAt)
          )
        );

      return { orgIds: orderAccessibleOrgIds(partnerOrgs), partnerOrgAccess: 'all' };
    });
  }

  return { orgIds: [], partnerOrgAccess: null };
}

/**
 * Compute the partner IDs a caller can access based on their token scope.
 * Partners are flat (no hierarchy) per the project constraint, so this is
 * a direct membership list, not a tree walk.
 *
 * - system → null (unrestricted, serialized to "*")
 * - partner → exactly one partner: the token's partnerId
 * - organization → empty (org users don't see the partners table)
 */
function computeAccessiblePartnerIds(
  scope: 'system' | 'partner' | 'organization',
  partnerId: string | null
): string[] | null {
  if (scope === 'system') return null;
  if (scope === 'partner' && partnerId) return [partnerId];
  return [];
}

/**
 * Build the RLS `DbAccessContext` for a request from its already-resolved
 * scope/org/partner facts. This is the SINGLE source of truth for the
 * mapping — both `authMiddleware` (the request-wide context) and any code
 * that needs to re-establish the same context in a fresh transaction (e.g.
 * the billing bulk handlers, which run each item in its own short
 * transaction via `runOutsideDbContext` + `withDbAccessContext`) must build
 * the context through here so the two can never drift. `accessiblePartnerIds`
 * is derived purely from scope+partnerId, matching the request path exactly.
 */
export function buildDbAccessContext(args: {
  scope: DbAccessScope;
  orgId: string | null;
  accessibleOrgIds: string[] | null;
  partnerId: string | null;
  userId: string | null;
  /** #6771 — see `DbAccessContext.reportHistoryOrgIds`. Omitted = none. */
  reportHistoryOrgIds?: readonly string[];
}): DbAccessContext {
  return {
    scope: args.scope,
    orgId: args.orgId,
    accessibleOrgIds: args.accessibleOrgIds,
    accessiblePartnerIds: computeAccessiblePartnerIds(args.scope, args.partnerId),
    userId: args.userId,
    currentPartnerId: args.partnerId ?? null,
    ...(args.scope === 'partner' && args.reportHistoryOrgIds && args.reportHistoryOrgIds.length > 0
      ? { reportHistoryOrgIds: args.reportHistoryOrgIds }
      : {}),
  };
}

/**
 * Re-derive the request's RLS `DbAccessContext` from its `AuthContext`. Use
 * to re-establish the caller's exact tenant scope inside a fresh transaction
 * (outside the ambient request transaction) — every field comes from `auth`,
 * so the re-entered context is identical to the one `authMiddleware` opened.
 */
export function dbAccessContextFromAuth(auth: AuthContext): DbAccessContext {
  return buildDbAccessContext({
    scope: auth.scope,
    orgId: auth.orgId,
    accessibleOrgIds: auth.accessibleOrgIds,
    partnerId: auth.partnerId,
    // Optional-chained on purpose: `AuthContext.user` is typed non-optional,
    // but API-key-derived contexts are built by hand elsewhere in the codebase
    // and `routes/devices/provision.ts` already guards `auth.user?.id`. Since
    // #2822 routed the AI-tool handlers through this builder, an unguarded
    // dereference here would turn a missing `user` into a TypeError inside
    // every tool call rather than a benign null user id.
    // AI agents and flows carry a synthetic user record for audit attribution
    // only. It must never reach breeze.user_id or satisfy Shape-6 user-scoped
    // RLS.
    // A partner service principal's `user` is its owner, borrowed for per-tool
    // RBAC only; the machine must never read or write the owner's private
    // (user-scoped) rows, so it gets no user id either.
    userId: isAutomationPrincipal(auth) || isPartnerServicePrincipal(auth)
      ? null
      : auth.user?.id ?? null,
    // #6771: re-entering the request's context re-enters its report-history
    // grant too (only ever set on the report-history GET routes).
    reportHistoryOrgIds: auth.reportHistory?.orgIds,
  });
}

/**
 * Run `fn` in a fresh, short DB access context carrying the caller's exact
 * tenant scope — escaping any ambient request transaction first.
 *
 * This is the canonical form of the pattern every route registered in
 * `SELF_MANAGED_DB_CONTEXT_ROUTES` needs: those handlers are deliberately NOT
 * wrapped in the middleware's request transaction (they make slow outbound
 * calls, and pinning a pooled connection across one is the #1105 pool-poison
 * class), so each read/write phase opens its own context instead. Background
 * workers replaying a captured `AuthContext` need the same thing.
 *
 * It had been copy-pasted verbatim five times (the former
 * `withChannelsDbContext` / `withProviderDbContext` / `withReconcileDbContext`
 * / `withPsaDbContext`, plus two inline uses in the intent release worker), all
 * of which now call through here. RLS scoping is not a thing to keep
 * re-deriving by hand — `runOutsideDbContext` is load-bearing and easy to drop,
 * which would silently nest the context instead of replacing it.
 */
export function withAuthDbAccessContext<T>(auth: AuthContext, fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withDbAccessContext(dbAccessContextFromAuth(auth), fn));
}

export async function authMiddleware(c: Context, next: Next): Promise<void | Response> {
  return withPoolLane(c, 'interactive', () => authMiddlewareOnPoolLane(c, next));
}

async function authMiddlewareOnPoolLane(c: Context, next: Next): Promise<void | Response> {
  // Avoid double-verification when authMiddleware is applied both globally and per-route.
  const existing = c.get('auth') as AuthContext | undefined;
  if (existing) {
    await next();
    return;
  }

  const authHeader = c.req.header('Authorization');

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new HTTPException(401, { message: 'Missing or invalid authorization header' });
  }

  const token = authHeader.slice(7);
  const payload = await verifyToken(token);

  if (!payload) {
    throw new HTTPException(401, { message: 'Invalid or expired token' });
  }

  if (payload.type !== 'access') {
    throw new HTTPException(401, { message: 'Invalid token type' });
  }

  if (await isUserTokenRevoked(payload.sub, payload.iat)) {
    throw new HTTPException(401, { message: 'Invalid or expired token' });
  }

  // #10962: after the revocation check, so a revoked token can't burn its
  // former owner's budget; before this middleware's Postgres reads, so a runaway
  // client is refused without the per-request auth queries.
  await chargeUserRateBudget(c, payload.sub);

  // Fetch user to ensure they still exist and are active. Pre-auth lookup —
  // must run under system scope because the request's real scope isn't
  // applied until further down (see the withDbAccessContext call below).
  const [user] = await withSystemDbAccessContext(async () =>
    db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        status: users.status,
        passwordChangedAt: users.passwordChangedAt,
        mfaEnabled: users.mfaEnabled,
        partnerId: users.partnerId,
        isPlatformAdmin: users.isPlatformAdmin,
        authEpoch: users.authEpoch,
        mfaEpoch: users.mfaEpoch
      })
      .from(users)
      .where(eq(users.id, payload.sub))
      .limit(1)
  );

  if (!user) {
    throw new HTTPException(401, { message: 'User not found' });
  }

  if (user.status !== 'active') {
    throw new HTTPException(403, { message: 'Account is not active' });
  }

  // Epoch gate (core-auth hardening PR 1). Scoped to the user-JWT path — this
  // middleware only ever runs on aud='breeze-api' access tokens (agent/helper/
  // portal/viewer/MCP-bearer paths use separate verifiers and never reach here).
  // A token missing any epoch/session claim predates the rollout: reject it
  // (deliberate global sign-out). A stale aep/mep means a security-state change
  // happened after the token was minted: reject.
  // Rejection reasons below are logged server-side only (structured, bounded
  // fields — reason/userId/scope/epoch numbers, never token material); the
  // public response body stays generic per the design spec.
  if (
    typeof payload.aep !== 'number' ||
    typeof payload.mep !== 'number' ||
    !payload.sid
  ) {
    console.warn('[authMiddleware] rejected access token', {
      reason: 'epoch_claims_missing',
      userId: payload.sub,
      scope: payload.scope
    });
    throw new HTTPException(401, { message: 'Invalid or expired token' });
  }
  if (payload.aep !== user.authEpoch || payload.mep !== user.mfaEpoch) {
    console.warn('[authMiddleware] rejected access token', {
      reason: 'epoch_stale',
      userId: payload.sub,
      scope: payload.scope,
      tokenAep: payload.aep,
      liveAep: user.authEpoch,
      tokenMep: payload.mep,
      liveMep: user.mfaEpoch
    });
    throw new HTTPException(401, { message: 'Invalid or expired token' });
  }

  // A signed mobile installation binding is live authorization state, not
  // route-local metadata. Enforce it here so every ordinary authenticated API
  // path — including future routes used by the mobile client — observes a lost-
  // phone block. Tokens without mdid (web/MCP) do not incur the lookup.
  if (payload.mdid) {
    const block = await getBoundMobileDeviceBlock(user.id, payload.mdid);
    if (block) return mobileDeviceBlockedResponse(c, block);
  }

  // Live system binding: scope='system' is only legitimate for a current
  // platform admin. A demoted admin's signed scope claim must not survive an
  // out-of-band is_platform_admin=false (SR2-02).
  if (payload.scope === 'system' && user.isPlatformAdmin !== true) {
    console.warn('[authMiddleware] rejected access token', {
      reason: 'system_scope_demoted',
      userId: payload.sub
    });
    throw new HTTPException(403, { message: 'Insufficient permissions' });
  }

  if (isTokenIssuedBeforePasswordChange(payload.iat, user.passwordChangedAt)) {
    throw new HTTPException(401, { message: 'Invalid or expired token' });
  }

  try {
    await assertActiveTenantContext({
      scope: payload.scope,
      partnerId: payload.partnerId,
      orgId: payload.orgId,
    });
  } catch (err) {
    if (err instanceof TenantInactiveError) {
      throw new HTTPException(403, { message: 'Tenant is not active' });
    }
    throw err;
  }

  // Enrollment gate via the effective-policy resolver. If org/partner
  // settings (or a force_mfa role, resolved inside getEffectiveMfaPolicy)
  // require MFA and the user hasn't enrolled, short-circuit to 428
  // Precondition Required. Allow a tight set of routes through (logout,
  // the user's own profile, MFA setup endpoints) so they can complete
  // enrollment.
  //
  // Check the exempt path FIRST — the resolver runs an extra
  // getEffectiveOrgSettings query, and hot polled exempt routes
  // (/users/me, /auth/mfa/*) must not pay that DB cost on every request
  // (the US DB has a ~25-connection ceiling).
  if (ENABLE_2FA && !user.mfaEnabled && !isMfaEnrollmentExemptPath(c.req.path, c.req.method)) {
    const policy = await getEffectiveMfaPolicy({
      scope: payload.scope,
      userId: user.id,
      orgId: payload.orgId,
      partnerId: payload.partnerId,
    });

    if (policy.required) {
      // Fire-and-forget audit. Lets ops see when forced-enrollment is
      // bouncing users — useful for diagnosing onboarding friction or
      // a misconfigured role flag / org policy.
      writeAuditEvent(c, {
        orgId: payload.orgId ?? null,
        action: 'auth.mfa.enrollment.required',
        resourceType: 'user',
        resourceId: user.id,
        actorType: 'user',
        actorId: user.id,
        actorEmail: user.email,
        result: 'denied',
        details: { path: c.req.path, scope: payload.scope, source: policy.source }
      });

      return c.json(
        { error: 'mfa_enrollment_required', enrollUrl: '/auth/mfa/setup' },
        428
      );
    }
  }

  // Pre-compute accessible org IDs
  const { orgIds: accessibleOrgIds, partnerOrgAccess } = await computeAccessibleOrgIds(
    payload.scope,
    payload.partnerId,
    payload.orgId,
    user.id
  );

  // REQUIRED live partner-membership binding (spec invariant 4). An empty org
  // allowlist is NOT sufficient denial for a partner token: partner-axis RLS
  // policies key on the token's partnerId claim (breeze_has_partner_access),
  // so a partner user whose partner_users row was removed OUT-OF-BAND (no
  // auth_epoch advance) could still read partner-axis tables with orgIds=[].
  // computeAccessibleOrgIds already queried partner_users — partnerOrgAccess
  // is null for a partner-scope token ⇔ no live membership row (an existing
  // row with org_access='none' yields 'none', not null). Zero extra queries.
  if (payload.scope === 'partner' && partnerOrgAccess === null) {
    console.warn('[authMiddleware] rejected access token', {
      reason: 'partner_membership_missing',
      userId: payload.sub,
      partnerId: payload.partnerId
    });
    throw new HTTPException(401, { message: 'Invalid or expired token' });
  }

  // Create helper functions — buildOrgAccessClosures is the single source of
  // truth (also reused by services/actionIntents/actorContext.ts to
  // reconstruct a one-org AuthContext for the durable release worker).
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures(accessibleOrgIds);

  // Resolve the site-axis allowlist (sub-org restriction). Only organization
  // scope carries site restrictions (`organizationUsers.siteIds` via
  // getUserPermissions); partner/system scope stay unrestricted (undefined).
  // getUserPermissions is cached (and re-used by requirePermission downstream),
  // so this warms the cache rather than adding a steady-state query.
  let allowedSiteIds: string[] | undefined;
  if (payload.scope === 'organization' && payload.orgId) {
    const userPerms = await getUserPermissions(user.id, {
      partnerId: payload.partnerId || undefined,
      orgId: payload.orgId || undefined,
    });
    allowedSiteIds = userPerms?.allowedSiteIds;
  }
  const canAccessSite = siteAccessCheck(allowedSiteIds);

  // #6771 — the report-history capability, computed ONLY for a partner-scope
  // request to one of the report-history GET routes. Like
  // computeAccessibleOrgIds it reads under its own short system transaction
  // here, BEFORE the request transaction opens, so the history routes never
  // need a system escape later. It never touches `accessibleOrgIds`.
  // A failure degrades to "no history" (fail closed) rather than failing a
  // request that may only be listing active orgs — but it is never silent.
  let reportHistory: ReportHistoryReach | undefined;
  if (
    payload.scope === 'partner'
    && payload.partnerId
    && partnerOrgAccess !== null
    && isReportHistoryReadRoute(c.req.method, c.req.path)
  ) {
    try {
      reportHistory = await computeReportHistoryReach({ partnerId: payload.partnerId, userId: user.id });
    } catch (err) {
      console.error('[authMiddleware] report-history reach lookup failed; serving no history', {
        userId: user.id,
        partnerId: payload.partnerId,
        err,
      });
      captureException(err);
      reportHistory = EMPTY_REPORT_HISTORY_REACH;
    }
  }

  c.set('auth', {
    // The interactive session JWT path — the one place a real human at a
    // browser produces an AuthContext.
    principal: { kind: 'user_session' },
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      isPlatformAdmin: user.isPlatformAdmin
    },
    token: payload,
    partnerId: payload.partnerId,
    orgId: payload.orgId,
    scope: payload.scope,
    accessibleOrgIds,
    partnerOrgAccess,
    orgCondition,
    canAccessOrg,
    allowedSiteIds,
    canAccessSite,
    ...(reportHistory ? { reportHistory } : {}),
  });

  // The return value matters: ipAllowlistGuard returns its deny/error
  // Response as a value (it does not throw). Dropping it leaves the Hono
  // context unfinalized — every gated request then 500s with "Context is
  // not finalized" instead of the intended 403/503.
  // Organization-session JWTs carry their org's owning partner (pinned at
  // issuance, #12246), but it only sets `currentPartnerId` — read visibility of
  // partner-wide rows. `accessiblePartnerIds` stays empty for organization
  // scope (computeAccessiblePartnerIds), so an org session never acquires
  // partner-axis RLS authority. IP policy is a different boundary: bind the
  // guard to the live users.partner_id, which the users (org_id, partner_id)
  // FK constrains to that same owner.
  // #1448 — a small set of routes (the Stripe pay routes) opt OUT of the auto
  // request-transaction so a slow outbound HTTP call isn't made inside a held
  // transaction (pinning a pooled connection idle-in-transaction, the #1105
  // class). They run with NO ambient context and manage their own short DB
  // access contexts; auth is still set above so requireScope/requirePermission
  // and the handler's actor still work.
  const runScopedHandler = async () => {
    // #8334 / #1105: per-user Redis limiters registered on the matched routes
    // run HERE, before a pooled connection is taken, not inside the request
    // transaction. A denial is finalized on the context directly:
    // ipAllowlistGuard awaits this function but discards its return value, so
    // returning the Response would drop it ("Context is not finalized").
    const preContextDenied = await runPreContextChecks(c);
    if (preContextDenied) {
      c.res = preContextDenied;
      return;
    }
    // The default per-statement limit applies on both branches: the
    // request-long transaction below, and every context a self-managed
    // handler opens for itself (requestStatementBudget.ts).
    return runWithRequestStatementBudget(getDbRequestStatementTimeoutMs(), () => {
      if (isSelfManagedDbContextRoute(c.req.method, c.req.path)) {
        return next();
      }
      // Built via buildDbAccessContext (the single source of truth) so the
      // request context can never drift from the one bulk handlers re-enter
      // per item. `currentPartnerId` (own-partner read visibility) and
      // `accessiblePartnerIds` (partner-axis access grant) are both derived
      // there from scope+partnerId.
      return withRequestDbAccessContext(
        buildDbAccessContext({
          scope: payload.scope,
          orgId: payload.orgId,
          accessibleOrgIds,
          partnerId: payload.partnerId,
          userId: user.id,
          reportHistoryOrgIds: reportHistory?.orgIds,
        }),
        next
      );
    });
  };

  // The allowlist read uses its own short system transaction. Run it before
  // entering the request transaction so concurrent authenticated requests do
  // not each hold one pooled connection while waiting to borrow another.
  const dispatch = () => ipAllowlistGuard(c, runScopedHandler, {
    partnerId: user.partnerId,
    isPlatformAdmin: user.isPlatformAdmin === true,
    actorId: user.id,
    actorEmail: user.email,
  });

  // #1379 B2 — run the entire downstream dispatch inside an explicit Sentry
  // isolation scope so tenant tags are confined to THIS request's
  // AsyncLocalStorage context and cannot bleed into concurrent requests.
  return withSentryRequestScope(
    { userId: user.id, scope: payload.scope, orgId: payload.orgId, partnerId: payload.partnerId },
    dispatch
  );
}

export function requireScope(...scopes: Array<'system' | 'partner' | 'organization'>) {
  return async (c: Context, next: Next) => {
    const auth = c.get('auth');

    if (!auth) {
      throw new HTTPException(401, { message: 'Not authenticated' });
    }

    if (isAutomationPrincipal(auth)) {
      throw new HTTPException(403, { message: automationHttpDenial(auth) });
    }

    if (!scopes.includes(auth.scope)) {
      throw new HTTPException(403, { message: 'Insufficient permissions' });
    }

    await next();
  };
}

export function requirePartner(c: Context, next: Next) {
  const auth = c.get('auth');

  if (auth && isAutomationPrincipal(auth)) {
    throw new HTTPException(403, { message: automationHttpDenial(auth) });
  }

  if (!auth?.partnerId) {
    throw new HTTPException(403, { message: 'Partner context required' });
  }

  return next();
}

export function requireOrg(c: Context, next: Next) {
  const auth = c.get('auth');

  // An agent (or flow) context always carries orgId (the run's org), so the
  // bare presence check below ADMITTED it. This gate is the one that failed open by accident.
  if (auth && isAutomationPrincipal(auth)) {
    throw new HTTPException(403, { message: automationHttpDenial(auth) });
  }

  if (!auth?.orgId) {
    throw new HTTPException(403, { message: 'Organization context required' });
  }

  return next();
}

/**
 * A readable, machine-coded refusal a gate can opt into instead of the bare
 * "Permission denied". Used where a denial reaches a user who needs to know
 * WHICH grant they are missing (e.g. remote desktop, #11621). The status stays
 * 403 and the response shape stays `{ error, message }` plus `code`.
 */
export interface PermissionDenial {
  message: string;
  code: string;
}

/** 403 carrying a {@link PermissionDenial}; the body includes `code` on every error path. */
export class PermissionDeniedError extends HTTPException {
  readonly code: string;

  constructor(denial: PermissionDenial) {
    super(403, { message: denial.message });
    this.code = denial.code;
    this.name = 'PermissionDeniedError';
  }

  // A fresh Response every call: a body may only be read once.
  override getResponse(): Response {
    return Response.json(
      { error: this.message, message: this.message, code: this.code },
      { status: 403 },
    );
  }
}

/**
 * The default 403 of {@link requirePermission}: the text stays "Permission
 * denied", which clients match on, and `missingPermission` (`devices:write`) is
 * added to the body by `httpExceptionResponse` (#14340).
 */
export class MissingPermissionError extends HTTPException {
  constructor(readonly missingPermission: string) {
    super(403, { message: 'Permission denied' });
    this.name = 'MissingPermissionError';
  }
}

// Permission-based middleware
export function requirePermission(
  resource: string,
  action: string,
  options?: { denial?: PermissionDenial },
) {
  return markPermissionGate(async (c: Context, next: Next) => {
    const auth = c.get('auth');

    if (!auth) {
      throw new HTTPException(401, { message: 'Not authenticated' });
    }

    if (isAutomationPrincipal(auth)) {
      throw new HTTPException(403, { message: automationHttpDenial(auth) });
    }

    // #5733 — pass the token scope. The system-scope token LOGIN mints carries
    // neither partnerId nor orgId, so without this the resolver has no axis to
    // look up and every requirePermission route answers 403 for a platform
    // admin. getUserPermissions takes the wildcard branch only for that
    // null/null shape, and authorises it off a live users.is_platform_admin
    // read rather than this claim; a system token that DOES carry an axis stays
    // governed by that membership's grants (#5071).
    const userPerms = await getUserPermissions(auth.user.id, {
      partnerId: auth.partnerId || undefined,
      orgId: auth.orgId || undefined,
      scope: auth.scope
    });

    // No resolvable role is a membership/context problem, not a missing
    // grant, so it never takes the opted-in denial ("add X to your role").
    if (!userPerms) {
      throw new HTTPException(403, { message: 'No permissions found' });
    }

    if (!hasPermission(userPerms, resource, action)) {
      if (options?.denial) throw new PermissionDeniedError(options.denial);
      throw new MissingPermissionError(`${resource}:${action}`);
    }

    // Store permissions in context for further checks
    c.set('permissions', userPerms);

    await next();
  }, `${resource}:${action}`);
}

/**
 * Require an MFA-ASSURED session: the JWT `mfa` claim is true.
 *
 * Contract (read this before relying on it): `mfa: true` means the session
 * satisfies the caller's EFFECTIVE MFA policy (services/mfaPolicy.ts — org /
 * partner `security.requireMfa`, role `force_mfa`, the partner-admin force
 * flag). Every mint site (password login, SSO, CF Access, refresh
 * carry-forward) sets it from that policy:
 *   - account has a factor enrolled  → true only after the factor is proven;
 *   - no factor, policy requires MFA → false (session is locked to the
 *     enrollment flow by the 428 gate in authMiddleware);
 *   - no factor, policy does not require MFA → true. A tenant that has not
 *     turned MFA on admits password-only sessions here BY DESIGN.
 *
 * So this gate is NOT proof that a second factor was presented. A route that
 * must see a fresh, proven factor regardless of tenant policy (agent
 * rollback, maintenance entry, factor management) uses the operation-bound
 * step-up grant primitive instead (services/mfaStepUpGrant.ts +
 * POST /auth/mfa/step-up), which denies accounts with no usable factor.
 * Docs must describe this gate as "MFA when your MFA policy requires it",
 * never as an unconditional MFA requirement.
 */
export function requireMfa() {
  return async (c: Context, next: Next) => {
    const auth = c.get('auth');

    if (!auth) {
      throw new HTTPException(401, { message: 'Not authenticated' });
    }

    if (isAutomationPrincipal(auth)) {
      throw new HTTPException(403, { message: automationHttpDenial(auth) });
    }

    if (!hasSatisfiedMfa(auth)) {
      // Coded directly via c.json rather than HTTPException: the global
      // onError handler (index.ts) only ever forwards `err.message` for a
      // caught HTTPException, so a `code` set on the exception itself would
      // never reach the response body. Returning here matches the coded-error
      // shape used elsewhere (e.g. REMOTE_ACCESS_POLICY_DENIED in tunnels.ts)
      // so callers can branch on `code` instead of parsing the message.
      return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    }

    await next();
  };
}

/**
 * Returns true when MFA is either disabled globally or the session's `mfa`
 * claim is true — i.e. the session satisfies the effective MFA policy (see
 * {@link requireMfa} for the full contract). Not a factor-proof predicate.
 */
export function hasSatisfiedMfa(auth: Pick<AuthContext, 'token'>): boolean {
  if (!ENABLE_2FA) return true;
  return auth.token?.mfa === true;
}

// Check if user can access a specific organization
export function requireOrgAccess(orgIdParam: string = 'orgId') {
  return async (c: Context, next: Next) => {
    const auth = c.get('auth');
    const orgId = c.req.param(orgIdParam) || c.req.query(orgIdParam);

    if (!auth) {
      throw new HTTPException(401, { message: 'Not authenticated' });
    }

    // Denies today only because getUserPermissions misses on the synthetic
    // agent id — a fail-closed by coincidence, plus a needless DB round-trip.
    // Make it a written denial.
    if (isAutomationPrincipal(auth)) {
      throw new HTTPException(403, { message: automationHttpDenial(auth) });
    }

    if (!orgId) {
      throw new HTTPException(400, { message: 'Organization ID required' });
    }

    let userPerms = c.get('permissions') as UserPermissions | undefined;

    if (!userPerms) {
      const fetchedPerms = await getUserPermissions(auth.user.id, {
        partnerId: auth.partnerId || undefined,
        orgId: auth.orgId || undefined,
        scope: auth.scope
      });
      userPerms = fetchedPerms || undefined;
    }

    if (!userPerms || !canAccessOrg(userPerms, orgId)) {
      throw new HTTPException(403, { message: 'Access to this organization denied' });
    }

    await next();
  };
}

// Check if user can access a specific site
export function requireSiteAccess(siteIdParam: string = 'siteId') {
  return async (c: Context, next: Next) => {
    const auth = c.get('auth');
    const siteId = c.req.param(siteIdParam) || c.req.query(siteIdParam);

    if (!auth) {
      throw new HTTPException(401, { message: 'Not authenticated' });
    }

    // Denies today only because getUserPermissions misses on the synthetic
    // agent id — a fail-closed by coincidence, plus a needless DB round-trip.
    // Make it a written denial.
    if (isAutomationPrincipal(auth)) {
      throw new HTTPException(403, { message: automationHttpDenial(auth) });
    }

    if (!siteId) {
      throw new HTTPException(400, { message: 'Site ID required' });
    }

    let userPerms = c.get('permissions') as UserPermissions | undefined;

    if (!userPerms) {
      const fetchedPerms = await getUserPermissions(auth.user.id, {
        partnerId: auth.partnerId || undefined,
        orgId: auth.orgId || undefined,
        scope: auth.scope
      });
      userPerms = fetchedPerms || undefined;
    }

    if (!userPerms || !canAccessSite(userPerms, siteId)) {
      throw new HTTPException(403, { message: 'Access to this site denied' });
    }

    await next();
  };
}

/**
 * Resolves which org(s) a user can access based on their auth context.
 * Use this instead of requiring orgId on every request.
 *
 * @param auth - The auth context from the request
 * @param requestedOrgId - Optional specific org ID requested (query param)
 * @returns Object with either:
 *   - type: 'single' with orgId - filter to one org
 *   - type: 'multiple' with orgIds - filter to these orgs (partner seeing all their orgs)
 *   - type: 'all' - no org filter (system scope)
 *   - type: 'error' - access denied
 */
export async function resolveOrgAccess(
  auth: AuthContext,
  requestedOrgId?: string
): Promise<
  | { type: 'single'; orgId: string }
  | { type: 'multiple'; orgIds: string[] }
  | { type: 'all' }
  | { type: 'error'; error: string; status: 400 | 403 }
> {
  // Organization-scoped users can only see their org
  if (auth.scope === 'organization') {
    if (!auth.orgId) {
      return { type: 'error', error: 'Organization context required', status: 403 };
    }
    // If they requested a different org, deny
    if (requestedOrgId && requestedOrgId !== auth.orgId) {
      return { type: 'error', error: 'Access to this organization denied', status: 403 };
    }
    return { type: 'single', orgId: auth.orgId };
  }

  // Partner-scoped users
  if (auth.scope === 'partner') {
    if (!auth.partnerId) {
      return { type: 'error', error: 'Partner context required', status: 403 };
    }

    // If specific org requested, verify it's in caller's accessible org set.
    if (requestedOrgId) {
      if (!auth.canAccessOrg(requestedOrgId)) {
        return { type: 'error', error: 'Access to this organization denied', status: 403 };
      }

      return { type: 'single', orgId: requestedOrgId };
    }

    // No specific org - use pre-computed accessible orgs for this partner user.
    return { type: 'multiple', orgIds: auth.accessibleOrgIds ?? [] };
  }

  // System-scoped users
  if (requestedOrgId) {
    return { type: 'single', orgId: requestedOrgId };
  }

  return { type: 'all' };
}
