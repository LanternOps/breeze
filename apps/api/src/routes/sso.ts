import { Hono, type Context } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { eq, and, gt, ne, isNull, inArray, exists, notExists, sql } from 'drizzle-orm';
import { createHmac, timingSafeEqual } from 'crypto';
import { nanoid } from 'nanoid';
import { db, runOutsideDbContext, withSystemDbAccessContext, getCurrentDbAccessContext } from '../db';
import {
  ssoProviders,
  ssoSessions,
  ssoVerifiedDomains,
  userSsoIdentities,
  users,
  organizations,
  organizationUsers,
  partnerUsers,
  roles,
  userPasskeys
} from '../db/schema';
import { createPendingDomain, verifyDomain, recordNameFor, recordValueFor, isSsoProvisioningBlocked, isDomainVerifiedForOrg } from '../services/ssoDomainVerification';
import { authMiddleware, requireMfa, requirePermission, requireScope, withAuthDbAccessContext, type AuthContext } from '../middleware/auth';
import {
  generateState,
  generateNonce,
  generatePKCEChallenge,
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  getUserInfo,
  verifyIdTokenSignature,
  readEmailVerifiedClaim,
  idpAssertedMfa,
  mapUserAttributes,
  discoverOIDCConfig,
  assertSafeOidcEndpoint,
  assertFreshIdpAuthentication,
  REAUTH_ID_TOKEN_CLOCK_TOLERANCE_SECONDS,
  PROVIDER_PRESETS,
  type OIDCConfig,
  type EmailVerifiedClaim,
  type IdTokenVerifyFailureKind
} from '../services/sso';
import { urlOriginChanged } from '../services/credentialOriginBinding';
import { mintStepUpGrant } from '../services/mfaStepUpGrant';
import { SSO_OIDC_PRESET_IDS } from '@breeze/shared';
import {
  bindIssuedUserSession,
  createSession,
  getUserEpochs,
  getRefreshFamily,
  issueUserSession,
  resolveOrganizationSessionPartnerId,
  rateLimiter,
  getRedis,
  verifyPassword,
  hashPassword,
  reserveAccountAttempt,
  releaseAccountAttempt,
  clearAccountFailures,
  type UserSessionIdentity,
} from '../services';
import { getEffectiveMfaPolicy } from '../services/mfaPolicy';
import { writeRouteAudit } from '../services/auditEvents';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import { getTrustedClientIp, rateLimitIpKey } from '../services/clientIp';
import { captureException } from '../services/sentry';
import { enforceIpAllowlist, IP_NOT_ALLOWED_BODY, isBlocked } from '../services/ipAllowlist';
import { decryptForColumn, encryptSecret } from '../services/secretCrypto';
import { PERMISSIONS, getUserPermissions } from '../services/permissions';
import {
  getProviderAxisRole,
  validateAssignableRole,
  checkRolePermissionCeiling,
  type ScopeContext,
} from '../services/roleAssignment';
import { selfHostAllowsPrivateNetwork } from '../config/env';
import { envFlag } from '../utils/envFlag';
import {
  setRefreshTokenCookie,
  getCookieValue,
  auditLogin,
  authResponseFloorPromise,
  genericAuthError,
  auditUserLoginFailure,
  userHasUsablePasskey,
  userRequiresSetup,
  userIsMfaProtected,
  installAuthorizedUserSessionCookies,
  hasActiveTotpFactor,
  type PendingMfaRecord,
} from './auth/helpers';
import { notifyAccountLocked } from './auth/login';
import { ENABLE_2FA } from './auth/schemas';
import { completeSsoLogin, finalizeSsoPendingLink, normalizeRedirectPath } from './auth/ssoLinkCompletion';
import {
  createSsoPendingLink,
  peekSsoPendingLink,
  deleteSsoPendingLink,
  touchSsoPendingLink,
  hashSsoPendingLinkToken,
  SSO_PENDING_LINK_TTL_SECONDS,
} from '../services/ssoPendingLink';
import { installAuthBindingReplacement, requestAuthBinding } from './auth/binding';
import { mfaSrcFor } from '../services/mfaAssuranceSource';
import {
  AuthBindingRotationRequiredError,
  AuthBindingUnavailableError,
  AuthIssuanceCapabilityError,
  AuthIssuanceConflictError,
  beginAuthIssuance,
  cancelAuthIssuance,
  finishAuthIssuance,
} from '../services/authBrowserTransition';
import {
  SsoCallbackStateUnavailableError,
  checkSsoProviderAuthority,
  claimSsoCallbackIssuance,
  consumeDurableSsoExchangeGrant,
  createDurableSsoExchangeGrant,
  lockSsoProviderAuthority,
  withLockedSsoProviderAuthority,
} from '../services/ssoBrowserTransition';
import { authorizationResponseIssuerMatches } from '../services/ssoCallbackBinding';
import {
  checkSsoCallbackAddress,
  effectiveRedirectUriMode,
  providerUpdateNeedsOwnAddress,
  readSharedCallbackCutoff,
  ssoProviderCallbackPath,
  SSO_SHARED_CALLBACK_PATH,
  type SsoRedirectUriMode,
} from '../services/ssoCallbackAddress';

import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
import { createDeviceMoveSsoStepUp } from './ssoDeviceMoveStepUp';
export const ssoRoutes = new Hono();
const deviceMoveStepUp = createDeviceMoveSsoStepUp({
  getOIDCConfig,
  validateSessionBinding,
  signState: state => buildSsoStateCookieValue(state, 'sso-device-move-state'),
  callbackUri: buildSsoStartCallbackUri,
});
ssoRoutes.route('/step-up/device-move', deviceMoveStepUp.routes);

// ============================================
// SSO login-CSRF browser-binding cookie
// ============================================
//
// The first-party SSO login flow had no browser-binding between
// /sso/login/:orgId (initiation) and /sso/callback (completion): the callback
// looked the session up purely by the URL `state`, so an attacker could feed a
// victim a /callback?code=...&state=... URL captured against the attacker's own
// IdP account and silently log the victim in AS THE ATTACKER (login-CSRF /
// forced-login). We now bind the flow to the initiating browser with a signed,
// HttpOnly cookie scoped to the callback path — mirroring the proven M365
// admin-consent flow (`routes/c2c/m365Auth.ts`). Its value is an HMAC of the
// unpredictable, single-use `state`, which the callback verifies before consuming
// the session. An attacker cannot mint the cookie bound to their captured state in
// the victim's browser. SameSite=Lax lets the cookie survive the IdP's cross-site
// top-level GET redirect; it is cookie hygiene, not the forced-login defense.

const SSO_STATE_COOKIE_NAME = 'breeze_sso_state';
const SSO_STATE_COOKIE_PATH = '/api/v1/sso/callback';
const SSO_STATE_COOKIE_MAX_AGE_SECONDS = 10 * 60;

function isSecureCookieEnvironment(): boolean {
  return process.env.NODE_ENV === 'production';
}

function buildSsoCookieSecuritySuffix(): string {
  return `; SameSite=Lax${isSecureCookieEnvironment() ? '; Secure' : ''}`;
}

/**
 * Derive the HMAC value that binds the browser to a given `state`. Uses only
 * secrets intended for server-side cryptographic operations; JWT_SECRET and
 * AGENT_ENROLLMENT_SECRET are intentionally excluded to maintain key
 * separation (same rationale as the M365 consent cookie). The label prefix
 * `sso-login-state:` further separates this key usage from any other HMAC.
 */
function buildSsoStateCookieValue(state: string, label = 'sso-login-state'): string | null {
  const secret =
    process.env.APP_ENCRYPTION_KEY?.trim()
    || process.env.SECRET_ENCRYPTION_KEY?.trim();

  if (!secret) {
    return null;
  }

  return createHmac('sha256', secret).update(`${label}:${state}`).digest('hex');
}

function buildSsoStateCookie(state: string): string | null {
  const value = buildSsoStateCookieValue(state);
  if (!value) return null;
  return `${SSO_STATE_COOKIE_NAME}=${encodeURIComponent(value)}; Path=${SSO_STATE_COOKIE_PATH}; HttpOnly${buildSsoCookieSecuritySuffix()}; Max-Age=${SSO_STATE_COOKIE_MAX_AGE_SECONDS}`;
}

function buildClearSsoStateCookie(): string {
  return `${SSO_STATE_COOKIE_NAME}=; Path=${SSO_STATE_COOKIE_PATH}; HttpOnly${buildSsoCookieSecuritySuffix()}; Max-Age=0`;
}

// ============================================
// #4067 link-on-first-SSO-login pending cookie
// ============================================
//
// The raw pending-link token travels ONLY in this HttpOnly cookie, scoped to
// the /sso/link/* completion endpoints — never in the redirect URL. This is
// the browser binding: the ceremony can only be completed by the browser that
// finished the OIDC round-trip, so forwarding the "connect your sign-in" URL
// to a victim is useless (their browser has no cookie → the ceremony reads as
// expired). Same idiom as the login-CSRF state cookie above.

const SSO_PENDING_LINK_COOKIE_NAME = 'breeze_sso_pending_link';
const SSO_PENDING_LINK_COOKIE_PATH = '/api/v1/sso/link';

function buildSsoPendingLinkCookie(rawToken: string): string {
  return `${SSO_PENDING_LINK_COOKIE_NAME}=${encodeURIComponent(rawToken)}; Path=${SSO_PENDING_LINK_COOKIE_PATH}; HttpOnly${buildSsoCookieSecuritySuffix()}; Max-Age=${SSO_PENDING_LINK_TTL_SECONDS}`;
}

function buildClearSsoPendingLinkCookie(): string {
  return `${SSO_PENDING_LINK_COOKIE_NAME}=; Path=${SSO_PENDING_LINK_COOKIE_PATH}; HttpOnly${buildSsoCookieSecuritySuffix()}; Max-Age=0`;
}

/**
 * Constant-time check that the request carries the signed binding cookie for
 * this exact `state`. Returns false when the cookie secret is unconfigured so
 * the callback fails closed rather than silently dropping the protection.
 */
function isValidSsoStateCookie(state: string, cookieHeader: string | undefined): boolean {
  const cookieValue = getCookieValue(cookieHeader, SSO_STATE_COOKIE_NAME);
  const expected = buildSsoStateCookieValue(state);
  if (!cookieValue || !expected) {
    return false;
  }

  const left = Buffer.from(cookieValue, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  if (left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(left, right);
}

// ============================================
// Schemas
// ============================================

// Nullable-optional field helper for genuinely-nullable DB columns (issuer,
// defaultRoleId — see schema/sso.ts). Three distinct wire states must map to
// three distinct outcomes:
//   - key absent from the JSON body    -> parsed value is `undefined`, the
//     key is dropped from the parsed object entirely -> PATCH leaves the
//     column untouched ("unchanged").
//   - key present as `''` or `null`    -> parsed value is `null` -> PATCH
//     writes SQL NULL ("explicitly cleared"; e.g. a <select> reset to its
//     blank "no role" option, or a text input the admin backspaced out).
//   - key present with a valid value   -> validated and passed through.
// Collapsing '' into "leave unchanged" (e.g. via `.or(z.literal(''))`
// stripped to undefined) would make a previously-set defaultRoleId
// impossible to ever clear again once set — the form always resubmits the
// full current value, so blank must mean "clear", not "skip".
function nullableOptional<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(
    (v) => (v === '' ? null : v),
    schema.nullable().optional()
  );
}

// #9601: the web form sent 'azure' for Azure AD while PROVIDER_PRESETS is keyed
// 'azure-ad', and the create route silently ignored any key it did not know.
// Accept the legacy 'azure' value (a web bundle cached from before the fix can
// still send it; the preset is never persisted, so nothing stored carries it)
// and reject every other unknown preset with a 400. '' is "Custom
// configuration" in the web dropdown and means no preset.
const LEGACY_PRESET_ALIASES: Record<string, (typeof SSO_OIDC_PRESET_IDS)[number]> = {
  azure: 'azure-ad'
};
const presetSchema = z.preprocess(
  (v) => (typeof v === 'string' && Object.hasOwn(LEGACY_PRESET_ALIASES, v) ? LEGACY_PRESET_ALIASES[v] : v),
  z.union([z.enum(SSO_OIDC_PRESET_IDS), z.literal('')]).optional()
);

const createProviderSchema = z.object({
  ownerScope: z.enum(['organization', 'partner']).default('organization'),
  orgId: z.string().guid().optional(),
  name: z.string().min(1).max(255),
  // Providers are set up with OpenID Connect only. SAML sign-in is not
  // implemented (login, link, re-auth and test all refuse a SAML row), so a
  // `saml` provider could never be used; reject it explicitly instead of
  // storing a dead row. Rows already stored as `saml` (the DB enum keeps the
  // value) stay listable, readable, editable and deletable. PATCH does not use
  // this rule: a provider's type is immutable after creation (see
  // updateProviderSchema and the PATCH handler).
  type: z.literal('oidc', {
    error: 'Only OIDC providers are accepted; SAML is not supported.'
  }),
  preset: presetSchema,
  issuer: nullableOptional(z.string().url()),
  clientId: z.string().optional(),
  clientSecret: z.string().optional(),
  scopes: z.string().optional(),
  attributeMapping: z.object({
    email: z.string(),
    name: z.string(),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
    groups: z.string().optional()
  }).optional(),
  autoProvision: z.boolean().optional(),
  defaultRoleId: nullableOptional(z.string().guid()),
  allowedDomains: z.string().optional(),
  enforceSSO: z.boolean().optional(),
  trustsIdpMfa: z.boolean().optional(),
  stepUpAcr: z.string().trim().min(1).max(255).nullable().optional()
});

// `preset` is NOT a column on sso_providers — it is a create-time convenience
// that POST /providers expands into scopes + attributeMapping. PATCH spreads
// `...body` straight into db.update().set(), so leaving `preset` in the update
// schema means `PATCH { preset: 'okta' }` reaches Drizzle's mapUpdateSet with a
// key that has no column and throws at runtime. PATCH never applied a preset
// anyway — omit it. (Same class as the ownerScope omit above.)
const updateProviderSchema = createProviderSchema
  .omit({ orgId: true, ownerScope: true, preset: true, type: true })
  .partial()
  .extend({
    // A provider's type is immutable after creation. PATCH may repeat the
    // STORED type (an edit form opened before an upgrade still sends it); the
    // PATCH handler rejects any other value against the row, the one place
    // that rule lives. Never a column write: stripped before the update.
    type: z.enum(['oidc', 'saml']).optional(),
    // #4068: confirm-through for the lockout guard. NOT a column — must be
    // stripped before the `...body` spread into db.update().set() (same class
    // as the `preset` omit above).
    acknowledgeLockout: z.boolean().optional()
  });

const PROVIDER_TYPE_IMMUTABLE_MESSAGE = "A provider's type cannot be changed after creation.";
const tokenExchangeSchema = z.object({
  code: z.string().min(1)
});

/**
 * DB CONTEXT NOTE — every db op in the provider routes below must be wrapped in
 * `withAuthDbAccessContext` (middleware/auth.ts), which runs one short DB
 * access context in the CALLER's exact tenant scope.
 *
 * The three provider routes that perform OIDC discovery (POST /providers,
 * PATCH /providers/:id, POST /providers/:id/test) are registered in
 * SELF_MANAGED_DB_CONTEXT_ROUTES, so `authMiddleware` does NOT open the ambient
 * request transaction for them: `discoverOIDCConfig` → `safeFetch` is a call
 * of up to 30 s (OIDC_FETCH_DEADLINE_MS) to a TENANT-CONTROLLED issuer host,
 * and holding a pooled `breeze_app` connection idle-in-transaction across it is
 * tenant-triggerable pool starvation (#1105 class — 25 connections in prod, and
 * these routes have no rate limit). `safeFetch`'s `assertOutsideHeldDbContext`
 * tripwire exists precisely to catch this.
 *
 * `runOutsideDbContext` alone does NOT fix it — it only swaps the ALS `db`
 * reference; the middleware's outer `baseDb.transaction` stays held. The route
 * must not open that transaction at all, which is what the allowlist buys.
 *
 * Consequence: these handlers run with NO ambient context, so EVERY db op needs
 * an explicit short context or it hits the bare pool (RLS-denied → silent 0-row
 * read / contextless-write guard). `dbAccessContextFromAuth` rebuilds the exact
 * context authMiddleware would have opened, so RLS is byte-identical to every
 * other route; the discovery call happens BETWEEN these blocks, holding nothing.
 * The `runOutsideDbContext` wrap is a defensive no-op here (there is no ambient
 * context to exit) that keeps this correct if the route is ever removed from the
 * allowlist. Pattern: services/accounting/accountingCustomerImport.ts.
 */

/**
 * Operator-facing reason a discovery attempt failed. discoverOIDCConfig already
 * shapes these for human eyes ("OIDC discovery blocked: no DNS records for …",
 * "OIDC discovery failed: 404", "OIDC discovery failed: the server could not be
 * reached", "OIDC discovery returned an endpoint that is not HTTPS …"), and
 * POST /providers/:id/test relays them verbatim to the UI. A transport failure
 * arrives as fixed text naming its kind, with the original error as `cause`
 * for the server log. Anything that is not an Error gets fixed text too.
 */
function discoveryErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'an unexpected error occurred';
}

/**
 * The reason after `OIDC discovery failed for issuer "…": ` on a provider
 * create or update. Drops the "OIDC discovery failed: " that discoverOIDCConfig
 * puts on an HTTP status or a transport failure, so the prefix is not said
 * twice (#12853). Other reasons ("OIDC discovery blocked: …", "OIDC discovery
 * returned an endpoint …", safeFetch's own bound texts) keep their wording.
 */
function discoveryFailureReason(error: unknown): string {
  return discoveryErrorMessage(error).replace(/^OIDC discovery failed: /, '');
}

/**
 * The mailbox domain of an address, or null when it has none.
 *
 * `email.split('@')[1]` is UNSOUND for a multi-`@` address: for
 * `victim@corp.example@evil.com` it yields `corp.example` — a domain the org may
 * well have DNS-verified — while the real mailbox domain is `evil.com`. Both the
 * allowedDomains gate and the SR2-12 absent-claim domain proof key off this, so
 * take the LAST `@` (RFC 5321: only the final one separates local-part from
 * domain) and treat "no domain at all" as null, which every caller must fail
 * closed on.
 */
function emailDomainOf(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) {
    return null;
  }
  return email.slice(at + 1).toLowerCase();
}

// ============================================
// Helper Functions
// ============================================

class SsoLoginFinalizationError extends Error {
  constructor(readonly location: string) {
    super(`SSO login finalization rejected: ${location}`);
    this.name = 'SsoLoginFinalizationError';
  }
}

async function captureSsoBrowserTransition(c: any): Promise<
  | { transitionId: string; generation: number }
  | { response: Response }
> {
  let capability: Awaited<ReturnType<typeof beginAuthIssuance>> | undefined;
  try {
    capability = await beginAuthIssuance(requestAuthBinding(c));
    const captured = {
      transitionId: capability.transitionId,
      generation: capability.generation,
    };
    await cancelAuthIssuance(capability);
    capability = undefined;
    return captured;
  } catch (error) {
    if (capability) await cancelAuthIssuance(capability).catch(() => undefined);
    // These callers are GET /sso/login/... handlers — top-level browser
    // navigations the SPA sends the browser to directly, not fetch/XHR
    // calls. A raw JSON 409/428 body renders as plain text in the browser
    // instead of landing the user anywhere useful, so redirect to /login
    // instead — installing the replacement binding cookie first (as every
    // other issuance entry point does) so the next attempt succeeds.
    if (error instanceof AuthBindingRotationRequiredError) {
      installAuthBindingReplacement(c, error.replacement);
      return { response: c.redirect('/login?error=binding') };
    }
    if (error instanceof AuthBindingUnavailableError
      || error instanceof AuthIssuanceConflictError
      || error instanceof AuthIssuanceCapabilityError) {
      return { response: c.redirect('/login?error=binding') };
    }
    throw error;
  }
}

// normalizeRedirectPath moved to ./auth/ssoLinkCompletion (shared with the
// #4067 link ceremony's completion endpoints).

function getCanonicalPublicBaseUrl(): string {
  const configuredBaseUrl = (
    process.env.PUBLIC_URL
    || process.env.PUBLIC_APP_URL
    || process.env.DASHBOARD_URL
    || 'http://localhost:3000'
  ).trim();

  try {
    return new URL(configuredBaseUrl).origin;
  } catch {
    return 'http://localhost:3000';
  }
}

// Callback addresses (services/ssoCallbackAddress.ts). Each provider has its
// own; the shared one serves only providers still recorded as 'shared', until
// they switch or the deployment's cutoff passes.
function buildSharedSsoCallbackUri(): string {
  return `${getCanonicalPublicBaseUrl()}${SSO_SHARED_CALLBACK_PATH}`;
}

function buildProviderSsoCallbackUri(providerId: string): string {
  return `${getCanonicalPublicBaseUrl()}${ssoProviderCallbackPath(providerId)}`;
}

/** A provider row's recorded mode; anything unrecognised reads as its own address. */
function providerRedirectUriMode(provider: { redirectUriMode?: string | null }): SsoRedirectUriMode {
  return provider.redirectUriMode === 'shared' ? 'shared' : 'per_provider';
}

/** The redirect URI a new sign-in for this provider sends to the IdP. */
function buildSsoStartCallbackUri(provider: { id: string; redirectUriMode?: string | null }): string {
  const mode = effectiveRedirectUriMode(providerRedirectUriMode(provider), new Date(), readSharedCallbackCutoff());
  return mode === 'shared' ? buildSharedSsoCallbackUri() : buildProviderSsoCallbackUri(provider.id);
}

/** Callback-address facts for the provider settings page. */
function describeProviderCallback(provider: { id: string; redirectUriMode?: string | null }) {
  const cutoff = readSharedCallbackCutoff();
  return {
    redirectUriMode: providerRedirectUriMode(provider),
    providerCallbackUrl: buildProviderSsoCallbackUri(provider.id),
    sharedCallbackUrl: buildSharedSsoCallbackUri(),
    sharedCallbackCutoff: cutoff ? cutoff.toISOString() : null,
  };
}

// ============================================
// SR2-10 — SSO default-role delegation ceiling
// ============================================
//
// An SSO provider's `defaultRoleId` is a STANDING DELEGATION: every future
// JIT-provisioned user gets that role. Before this, nobody checked that the
// admin who configured it was entitled to grant it — so an admin who could edit
// an SSO provider could mint users more privileged than themselves. The same
// permission-subset ceiling the user-invite path enforces (routes/users.ts, via
// services/roleAssignment) now applies HERE, twice:
//
//   1. CONFIG TIME  — against the LIVE, authenticated caller (both axes: their
//      permission set is whatever authMiddleware/requirePermission resolved for
//      their real membership, org OR partner).
//   2. JIT TIME     — against the LIVE permissions of the admin who last SET the
//      role (`default_role_configured_by`, falling back to `created_by`). A
//      delegation must not outlive its configurer's authority: config time may
//      have been months ago, and that admin may since have been demoted or
//      offboarded.
//
// FAIL CLOSED. A caller-independent STRUCTURAL check is deliberately NOT used
// as a fallback ceiling anywhere in this file (an earlier `checkRoleStructure`
// helper that did exactly this — return null/"assignable" for a SYSTEM role
// carrying `*:*` — was deleted (SR2-10 Fix 3) once it had no remaining
// caller): a provider whose default role is the built-in super-admin role
// would JIT every user at FULL WILDCARD — the exact vulnerability this code
// exists to close. If a ceiling cannot be established
// against a real principal's live permissions, the role is NOT assignable and
// JIT provisioning is refused.

/**
 * The ScopeContext a provider's defaultRoleId must satisfy — the PROVIDER's own
 * axis, never the caller's. (a) These routes admit system scope, for which
 * getScopeContext(auth) throws 403; (b) the role must belong to the tenant the
 * provider provisions INTO, which is the provider's axis by definition.
 */
function providerScopeContext(p: { orgId: string | null; partnerId: string | null }): ScopeContext | null {
  if (p.partnerId) return { scope: 'partner', partnerId: p.partnerId };
  if (p.orgId) return { scope: 'organization', orgId: p.orgId };
  return null;
}

/**
 * CONFIG-TIME gate, shared by POST /providers and PATCH /providers/:id.
 * Returns an error message (caller returns 400) or null.
 *
 * The ceiling principal is the authenticated caller. `validateAssignableRole`
 * resolves them from `c.get('permissions')` — the set requirePermission already
 * resolved on whichever axis they actually hold (org_users OR partner_users), so
 * an MSP partner admin with no organization_users row is measured against their
 * real partner permissions, not a null set. Every scope goes through the ceiling:
 * a caller who reaches this route body provably HAS a resolved permission set
 * (requirePermission 403s "No permissions found" otherwise), so there is no
 * principal here for whom a structural-only check would be the only option.
 *
 * ROLE RESOLUTION: uses `getProviderAxisRole` (services/roleAssignment), the
 * SAME strict resolver the JIT re-validation below and the pre-JIT axis check
 * in the callback use — never `getScopedRole`. `getScopedRole` waves through
 * ANY `isSystem` role regardless of its org/partner columns (correct for
 * routes/users.ts's ordinary role assignment, where that's the point of
 * `isSystem`); seeded system roles carry `org_id`/`partner_id` = NULL
 * (db/seed.ts), so a role admitted here via that escape hatch could NEVER be
 * resolved by the JIT axis-equality check — every future SSO sign-in on the
 * provider would 201 at config time and then die forever at
 * `invalid_provider_configuration`. Tightening this to `getProviderAxisRole`
 * closes that gap; it does not loosen anything JIT-side.
 */
async function validateProviderDefaultRole(
  c: any,
  auth: AuthContext,
  defaultRoleId: string,
  scopeContext: ScopeContext,
): Promise<string | null> {
  const role = await getProviderAxisRole(defaultRoleId, scopeContext);
  if (!role) {
    return scopeContext.scope === 'partner'
      ? 'defaultRoleId must be a partner-scoped role belonging to your partner'
      : 'defaultRoleId must be an organization-scoped role belonging to this organization';
  }
  return validateAssignableRole(c, auth, role);
}

/**
 * JIT-TIME gate. Runs immediately before the SSO callback provisions a NEW user
 * with the provider's defaultRoleId. Re-checks, against LIVE state:
 *   (a) the role still exists on the provider's axis;
 *   (b) the configurer is still a real, ACTIVE account; and
 *   (c) the role's effective permissions are still within that configurer's
 *       live permission ceiling.
 *
 * PRINCIPAL PRECEDENCE: `default_role_configured_by` (stamped by every write
 * that SETS defaultRoleId) → `created_by` (rows predating that column) → FAIL
 * CLOSED. Neither resolving is NOT a licence to fall back to a structural check
 * (see the wildcard trap above); the sign-in is refused and the repair is to
 * re-save the default role as a current admin, which re-stamps the column.
 *
 * BOTH AXES are handed to getUserPermissions. Passing only { orgId } would run
 * only resolveOrgAxis (services/permissions.ts), which needs an
 * organization_users row — and an MSP PARTNER ADMIN configuring SSO for a
 * customer org has none (they act via partner_users + orgAccess). That would
 * return null → fail closed → every JIT sign-in on that provider would fail
 * forever, on the most normal MSP topology there is. Supplying the provider
 * org's owning partner as well lets getUserPermissions' own org→partner
 * fall-through resolve them correctly.
 *
 * DB CONTEXT: MUST be called inside withSystemDbAccessContext. /sso/callback is
 * unauthenticated — it has no request context at all, so a bare read here is
 * denied by forced RLS and silently returns 0 rows. On this path a 0-row read
 * means "role not found" / "configurer has no permissions", i.e. it fails closed
 * rather than open — but it would brick every SSO login, so the wrap is
 * mandatory, not cosmetic.
 *
 * INVARIANT (SR2-10 Fix 2): the paragraph above is a doc comment, not an
 * enforcement mechanism — a future refactor could drop the wrap and no unit
 * test would catch it (the db mock makes `withSystemDbAccessContext` a
 * pass-through, so a missing wrap is invisible there). What a dropped wrap
 * actually does today: `getProviderAxisRole` runs FIRST, `roles` is FORCE-RLS,
 * so it 0-rows under `breeze_app` with no system context and we return
 * `default_role_not_on_provider_axis` — i.e. it currently fails CLOSED, and it
 * bricks EVERY SSO sign-in on the provider rather than escalating privilege.
 * That is a lucky ordering, not a guarantee: the ceiling itself is the
 * fail-open shape (`applyCeiling` in services/roleAssignment treats an empty
 * effective-permission set as "no permissions to exceed" → assignable), so if
 * the role read is ever reordered, cached, or moved behind a system-context
 * helper, an un-wrapped `role_permissions` read would 0-row and greenlight ANY
 * role. Assert the ambient context is really `'system'` at entry and throw
 * otherwise, so neither failure (the brick or the escalation) can arrive
 * silently.
 */
async function revalidateSsoDefaultRole(params: {
  roleId: string;
  scopeContext: ScopeContext;
  configuredByUserId: string | null;
}): Promise<
  | { ok: true; roleId: string; orgPartnerId: string | null }
  | { ok: false; reason: string }
> {
  const ambientContext = getCurrentDbAccessContext();
  if (ambientContext?.scope !== 'system') {
    throw new Error(
      'revalidateSsoDefaultRole must run inside withSystemDbAccessContext — the '
      + 'permission-subset ceiling reads role_permissions (FORCE RLS); outside a '
      + 'system context it 0-rows and the ceiling fails OPEN instead of refusing.'
    );
  }

  // SR2-10 Fix 1: getProviderAxisRole, not getScopedRole — the strict resolver
  // shared with config time (validateProviderDefaultRole above) and the
  // pre-JIT axis check in the callback. See getProviderAxisRole's docstring
  // (services/roleAssignment) for why getScopedRole's isSystem escape hatch
  // must never be used on this path.
  const role = await getProviderAxisRole(params.roleId, params.scopeContext);
  if (!role) {
    return { ok: false, reason: 'default_role_not_on_provider_axis' };
  }

  // No resolvable principal → no ceiling → refuse. (Never a structural check.)
  if (!params.configuredByUserId) {
    return { ok: false, reason: 'default_role_configurer_unknown' };
  }

  const [configurer] = await db
    .select({ id: users.id, status: users.status })
    .from(users)
    .where(eq(users.id, params.configuredByUserId))
    .limit(1);

  // Deleted or deactivated configurer: their authority is gone, so the standing
  // delegation goes with it. getUserPermissions does NOT look at users.status,
  // so without this an offboarded-but-still-role-bearing admin would keep
  // minting privileged users indefinitely.
  if (!configurer || configurer.status !== 'active') {
    return { ok: false, reason: 'default_role_configurer_inactive' };
  }

  let orgId: string | undefined;
  let partnerId: string | undefined;
  // Also handed back to the caller as `orgPartnerId` (Fix 4) so the
  // provisioning block ~40 lines below doesn't re-run the identical
  // `organizations` select for the same org id.
  let orgPartnerId: string | null = null;
  if (params.scopeContext.scope === 'organization') {
    orgId = params.scopeContext.orgId;
    const [org] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    partnerId = org?.partnerId ?? undefined;
    orgPartnerId = org?.partnerId ?? null;
  } else {
    partnerId = params.scopeContext.partnerId;
  }

  const configurerPermissions = await getUserPermissions(configurer.id, { orgId, partnerId });
  if (!configurerPermissions) {
    return { ok: false, reason: 'default_role_configurer_no_permissions' };
  }

  const ceilingError = await checkRolePermissionCeiling(configurerPermissions, role);
  return ceilingError
    ? { ok: false, reason: 'default_role_exceeds_configurer_permissions' }
    : { ok: true, roleId: role.id, orgPartnerId };
}

type SsoCallbackMode = 'login' | 'link' | 'reauth' | 'test';

/** Values of IdTokenVerificationError.failureKind allowed onto the audit row. */
const ID_TOKEN_FAILURE_KINDS: ReadonlySet<string> = new Set<IdTokenVerifyFailureKind>([
  'config', 'jwks', 'signature', 'timing', 'claims', 'nonce',
]);

type LinkRejectReason =
  | 'link_binding_missing'
  | 'link_user_gone'
  | 'link_user_inactive'
  | 'link_epochs_unavailable'
  | 'link_auth_epoch_mismatch'
  | 'link_mfa_epoch_mismatch'
  | 'link_family_missing'
  | 'link_family_revoked'
  | 'link_family_expired'
  | 'link_axis_membership_lost';

/**
 * SR2-11b: re-check a pending user-bound SSO session against LIVE state before
 * it is allowed to act on behalf of that user — binding an external identity
 * (link mode) or minting an enrollment step-up grant (#4018 reauth mode). Both
 * modes need the IDENTICAL set of conditions, so they share one validator;
 * `boundUserId` is whichever of link_user_id / reauth_user_id the session
 * carries (the DB CHECK guarantees at most one is set).
 *
 * The session snapshotted {authEpoch, mfaEpoch, sid} at /link/start or
 * /reauth/start. Any of the following since then must kill it:
 *   - the user was suspended/deleted            -> status / user_gone
 *   - password reset, email change, membership
 *     change, platform-privilege change         -> auth_epoch bump
 *   - any MFA factor change                     -> mfa_epoch bump
 *   - logout, or a global session revocation    -> the bound refresh family is
 *                                                  revoked (or gone/expired)
 *   - removal from the provider's org/partner   -> axis membership lost
 *
 * A pre-deploy row (any binding column NULL) is a REJECT, not a pass.
 *
 * MUST be called inside withSystemDbAccessContext (/sso/callback is
 * unauthenticated; getRefreshFamily establishes its own system context).
 */
/**
 * Exported for `ssoReauthBinding.integration.test.ts` (#4049). Every DB read in
 * here was previously asserted only through `mockReturnValueOnce` chains, which
 * verify the ORDER of calls rather than that the queries return the right rows
 * under real RLS policies and real column types. The re-check exists to catch a
 * security posture that changed between `/reauth/start` and the callback — a
 * property a mock-ordering test structurally cannot demonstrate.
 *
 * Driving it through the HTTP callback instead would need an IdP, the state
 * cookie and its HMAC; the binding logic is the part with the gap, so it is
 * what the suite pins.
 */
export async function validateSessionBinding(
  session: Pick<typeof ssoSessions.$inferSelect, 'initiatingAuthEpoch' | 'initiatingMfaEpoch' | 'initiatingSessionId'>,
  provider: typeof ssoProviders.$inferSelect,
  boundUserId: string,
): Promise<
  | {
      ok: true;
      user: typeof users.$inferSelect;
      // The three binding columns, NARROWED. They are nullable on the row, and
      // the null check that makes them safe lives here — so hand the proven
      // values back rather than making every caller re-assert them with `!`.
      // A caller asserting instead would mint a step-up grant with an undefined
      // member: JSON.stringify drops it, bindsMatch then fails forever, and the
      // user is told `Invalid credentials` after a SUCCESSFUL IdP round trip.
      initiating: { authEpoch: number; mfaEpoch: number; sid: string };
    }
  | { ok: false; reason: LinkRejectReason }
> {
  const initiatingAuthEpoch = session.initiatingAuthEpoch;
  const initiatingMfaEpoch = session.initiatingMfaEpoch;
  const initiatingSessionId = session.initiatingSessionId;
  if (initiatingAuthEpoch == null || initiatingMfaEpoch == null || initiatingSessionId == null) {
    return { ok: false, reason: 'link_binding_missing' };
  }

  const [linkingUser] = await db
    .select()
    .from(users)
    .where(eq(users.id, boundUserId))
    .limit(1);
  if (!linkingUser) return { ok: false, reason: 'link_user_gone' };
  if (linkingUser.status !== 'active') return { ok: false, reason: 'link_user_inactive' };

  const liveEpochs = await getUserEpochs(linkingUser.id);
  if (!liveEpochs) return { ok: false, reason: 'link_epochs_unavailable' };
  if (liveEpochs.authEpoch !== initiatingAuthEpoch) {
    return { ok: false, reason: 'link_auth_epoch_mismatch' };
  }
  if (liveEpochs.mfaEpoch !== initiatingMfaEpoch) {
    return { ok: false, reason: 'link_mfa_epoch_mismatch' };
  }

  const family = await getRefreshFamily(initiatingSessionId);
  if (!family) return { ok: false, reason: 'link_family_missing' };
  if (family.revokedAt) return { ok: false, reason: 'link_family_revoked' };
  if (family.absoluteExpiresAt.getTime() <= Date.now()) {
    return { ok: false, reason: 'link_family_expired' };
  }

  // Axis membership must STILL be held (the /link/start pool check is a
  // snapshot, not a guarantee).
  if (provider.orgId) {
    const [membership] = await db
      .select({ userId: organizationUsers.userId })
      .from(organizationUsers)
      .where(and(
        eq(organizationUsers.userId, linkingUser.id),
        eq(organizationUsers.orgId, provider.orgId),
      ))
      .limit(1);
    if (!membership) return { ok: false, reason: 'link_axis_membership_lost' };
  } else if (provider.partnerId) {
    if (linkingUser.orgId != null) return { ok: false, reason: 'link_axis_membership_lost' };
    const [membership] = await db
      .select({ userId: partnerUsers.userId })
      .from(partnerUsers)
      .where(and(
        eq(partnerUsers.userId, linkingUser.id),
        eq(partnerUsers.partnerId, provider.partnerId),
      ))
      .limit(1);
    if (!membership) return { ok: false, reason: 'link_axis_membership_lost' };
  } else {
    return { ok: false, reason: 'link_axis_membership_lost' };
  }

  return {
    ok: true,
    user: linkingUser,
    initiating: {
      authEpoch: initiatingAuthEpoch,
      mfaEpoch: initiatingMfaEpoch,
      sid: initiatingSessionId,
    },
  };
}

function getOIDCConfig(provider: typeof ssoProviders.$inferSelect): OIDCConfig {
  const decryptedClientSecret = decryptForColumn('sso_providers', 'client_secret', provider.clientSecret);

  if (!provider.clientId || !decryptedClientSecret || !provider.issuer) {
    throw new Error('Provider is not fully configured');
  }

  // Resolved ONCE here, from deployment config — never from a request value.
  const allowPrivateNetwork = selfHostAllowsPrivateNetwork();

  const config: OIDCConfig = {
    issuer: provider.issuer,
    clientId: provider.clientId,
    clientSecret: decryptedClientSecret,
    authorizationUrl: provider.authorizationUrl || `${provider.issuer}/authorize`,
    tokenUrl: provider.tokenUrl || `${provider.issuer}/oauth/token`,
    userInfoUrl: provider.userInfoUrl || `${provider.issuer}/userinfo`,
    jwksUrl: provider.jwksUrl || undefined,
    scopes: provider.scopes || 'openid profile email',
    allowPrivateNetwork
  };

  // SR2-14: RE-VALIDATE persisted endpoints at runtime. They were trusted
  // blindly: discovery wrote them verbatim, and PATCH can change `issuer`
  // WITHOUT re-running discovery, so tokenUrl/jwksUrl could still point at the
  // previous (or an attacker's) IdP. The `${issuer}/…` string-concat fallbacks
  // above are validated by the same gate.
  assertSafeOidcEndpoint('authorization_endpoint', config.authorizationUrl, allowPrivateNetwork);
  assertSafeOidcEndpoint('token_endpoint', config.tokenUrl, allowPrivateNetwork);
  assertSafeOidcEndpoint('userinfo_endpoint', config.userInfoUrl, allowPrivateNetwork);
  if (config.jwksUrl) {
    assertSafeOidcEndpoint('jwks_uri', config.jwksUrl, allowPrivateNetwork);
  }

  return config;
}

function getClientIP(c: any): string {
  return getTrustedClientIp(c);
}

type OrgResolutionError = { error: string; status: 400 | 403; code?: string };

const ORG_REQUIRED: Omit<OrgResolutionError, 'status'> = { error: 'Organization ID required' };

/**
 * #7252: the org-required refusal for creating a provider. A partner admin in
 * the All-organizations view (no org in the body or auth context, several
 * accessible orgs) got the bare 'Organization ID required' with no hint that
 * the fix is to pick an org or create a partner-wide provider instead. Same
 * status and same authorization outcome — only the wording and a stable
 * `code` for the web to localize.
 */
const PROVIDER_CREATE_ORG_REQUIRED: Omit<OrgResolutionError, 'status'> = {
  error:
    "Select an organization (pass orgId), or set ownerScope to 'partner' to create a partner-wide provider",
  code: 'sso_provider_org_required',
};

/**
 * The web client never sends a body orgId; fetchWithAuth appends the header
 * switcher's `?orgId=`. A body orgId wins; otherwise fall back to a
 * guid-valid query orgId, which the caller must be able to reach.
 */
function bodyOrSelectedQueryOrgId(
  c: Context,
  auth: Pick<AuthContext, 'canAccessOrg'>,
  bodyOrgId?: string
): { orgId: string | undefined } | { denied: true } {
  if (bodyOrgId) return { orgId: bodyOrgId };
  const query = z.string().guid().safeParse(c.req.query('orgId'));
  if (!query.success) return { orgId: undefined };
  if (!auth.canAccessOrg(query.data)) return { denied: true };
  return { orgId: query.data };
}

function resolveOrgIdForProviderRoute(
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>,
  requestedOrgId?: string,
  // Only the partner-scope branch uses this: that is the one caller that can
  // actually act on a suggestion to create a partner-wide provider instead.
  partnerMissingOrg: Omit<OrgResolutionError, 'status'> = ORG_REQUIRED
): { orgId: string } | OrgResolutionError {
  if (auth.scope === 'organization') {
    if (!auth.orgId) {
      return { ...ORG_REQUIRED, status: 400 };
    }
    if (requestedOrgId && requestedOrgId !== auth.orgId) {
      return { error: 'Access to this organization denied', status: 403 };
    }
    return { orgId: auth.orgId };
  }

  if (auth.scope === 'partner') {
    if (requestedOrgId) {
      if (!auth.canAccessOrg(requestedOrgId)) {
        return { error: 'Access to this organization denied', status: 403 };
      }
      return { orgId: requestedOrgId };
    }

    if (auth.orgId) {
      return { orgId: auth.orgId };
    }

    const orgIds = auth.accessibleOrgIds ?? [];
    if (orgIds.length === 1 && orgIds[0]) {
      return { orgId: orgIds[0] };
    }

    return { ...partnerMissingOrg, status: 400 };
  }

  if (requestedOrgId) {
    return { orgId: requestedOrgId };
  }

  if (auth.orgId) {
    return { orgId: auth.orgId };
  }

  const orgIds = auth.accessibleOrgIds ?? [];
  if (orgIds.length === 1 && orgIds[0]) {
    return { orgId: orgIds[0] };
  }

  return { ...ORG_REQUIRED, status: 400 };
}

type ProviderOwnerRow = { orgId: string | null; partnerId: string | null };

// Read access: org rows by org access; partner rows only for the same partner's
// partner/system-scope callers (org tokens never see partner-axis providers).
function canAccessProviderRow(auth: AuthContext, row: ProviderOwnerRow): boolean {
  if (row.orgId) return auth.canAccessOrg(row.orgId);
  return (auth.scope === 'system' || auth.scope === 'partner') && auth.partnerId === row.partnerId;
}

// Write access: partner-axis rows additionally require full partner org access.
function canWriteProviderRow(auth: AuthContext, row: ProviderOwnerRow): boolean {
  if (row.orgId) return auth.canAccessOrg(row.orgId);
  return auth.partnerId === row.partnerId && canManagePartnerWidePolicies(auth);
}

const providerIdParamSchema = z.object({ id: z.string().guid() });
const orgIdParamSchema = z.object({ orgId: z.string().guid() });

// ============================================
// Provider Management Routes (Admin)
// ============================================

// List provider presets
ssoRoutes.get('/presets', authMiddleware, requireScope('organization', 'partner', 'system'), async (c) => {
  return c.json({
    data: Object.entries(PROVIDER_PRESETS).map(([key, preset]) => ({
      id: key,
      ...preset
    }))
  });
});

// List SSO providers for organization
ssoRoutes.get('/providers', authMiddleware, requireScope('organization', 'partner', 'system'), async (c) => {
  const auth = c.get('auth') as AuthContext;

  if (c.req.query('scope') === 'partner') {
    if (!(auth.scope === 'partner' || auth.scope === 'system') || !auth.partnerId) {
      return c.json({ error: 'Partner scope required' }, 400);
    }

    const partnerProviders = await db
      .select({
        id: ssoProviders.id,
        name: ssoProviders.name,
        type: ssoProviders.type,
        status: ssoProviders.status,
        issuer: ssoProviders.issuer,
        autoProvision: ssoProviders.autoProvision,
        enforceSSO: ssoProviders.enforceSSO,
        trustsIdpMfa: ssoProviders.trustsIdpMfa,
        redirectUriMode: ssoProviders.redirectUriMode,
        createdAt: ssoProviders.createdAt,
        partnerId: ssoProviders.partnerId
      })
      .from(ssoProviders)
      .where(eq(ssoProviders.partnerId, auth.partnerId));

    return c.json({ data: partnerProviders });
  }

  // Every organization the caller can open, each row with its organization: the
  // settings page with all organizations in view.
  if (c.req.query('scope') === 'all') {
    const orgIds = auth.accessibleOrgIds;
    if (orgIds !== null && orgIds.length === 0) return c.json({ data: [] });
    const allProviders = await db
      .select({
        id: ssoProviders.id,
        name: ssoProviders.name,
        type: ssoProviders.type,
        status: ssoProviders.status,
        issuer: ssoProviders.issuer,
        autoProvision: ssoProviders.autoProvision,
        enforceSSO: ssoProviders.enforceSSO,
        trustsIdpMfa: ssoProviders.trustsIdpMfa,
        redirectUriMode: ssoProviders.redirectUriMode,
        createdAt: ssoProviders.createdAt,
        orgId: ssoProviders.orgId,
        orgName: organizations.name
      })
      .from(ssoProviders)
      .innerJoin(organizations, eq(ssoProviders.orgId, organizations.id))
      .where(orgIds === null ? undefined : inArray(ssoProviders.orgId, orgIds))
      .orderBy(organizations.name, ssoProviders.name);

    return c.json({ data: allProviders });
  }

  const orgResult = resolveOrgIdForProviderRoute(auth, c.req.query('orgId'));
  if ('error' in orgResult) {
    return c.json({ error: orgResult.error }, orgResult.status);
  }

  const providers = await db
    .select({
      id: ssoProviders.id,
      name: ssoProviders.name,
      type: ssoProviders.type,
      status: ssoProviders.status,
      issuer: ssoProviders.issuer,
      autoProvision: ssoProviders.autoProvision,
      enforceSSO: ssoProviders.enforceSSO,
      trustsIdpMfa: ssoProviders.trustsIdpMfa,
      redirectUriMode: ssoProviders.redirectUriMode,
      createdAt: ssoProviders.createdAt
    })
    .from(ssoProviders)
    .where(eq(ssoProviders.orgId, orgResult.orgId));

  return c.json({ data: providers });
});

// Get SSO provider details
ssoRoutes.get('/providers/:id', authMiddleware, requireScope('organization', 'partner', 'system'), zValidator('param', providerIdParamSchema), async (c) => {
  const auth = c.get('auth') as AuthContext;
  const { id: providerId } = c.req.valid('param');

  const [provider] = await db
    .select()
    .from(ssoProviders)
    .where(eq(ssoProviders.id, providerId))
    .limit(1);

  if (!provider) {
    return c.json({ error: 'Provider not found' }, 404);
  }

  if (!canAccessProviderRow(auth, provider)) {
    return c.json({ error: 'Access denied' }, 403);
  }

  // Don't return client secret
  const { clientSecret, ...safeProvider } = provider;

  return c.json({
    data: { ...safeProvider, hasClientSecret: !!clientSecret, callback: describeProviderCallback(provider) },
  });
});

// Create SSO provider
ssoRoutes.post(
  '/providers',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('json', createProviderSchema),
  async (c) => {
  const auth = c.get('auth') as AuthContext;
  const body = c.req.valid('json');

  let ownerColumns: { orgId: string | null; partnerId: string | null };
  if (body.ownerScope === 'partner') {
    if (auth.scope !== 'partner' || !auth.partnerId) {
      return c.json({ error: 'Partner scope required for a partner-axis SSO provider' }, 400);
    }
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    // SR2-10: existence + scope + tenant (as before) AND the permission-subset
    // ceiling against the configuring admin.
    if (body.defaultRoleId) {
      const roleError = await withAuthDbAccessContext(auth, () => validateProviderDefaultRole(
        c, auth, body.defaultRoleId!, { scope: 'partner', partnerId: auth.partnerId! },
      ));
      if (roleError) {
        return c.json({ error: roleError }, 400);
      }
    }
    ownerColumns = { orgId: null, partnerId: auth.partnerId };
  } else {
    const requestedOrg = bodyOrSelectedQueryOrgId(c, auth, body.orgId);
    if ('denied' in requestedOrg) return c.json({ error: 'Access to this organization denied' }, 403);
    const orgResult = resolveOrgIdForProviderRoute(auth, requestedOrg.orgId, PROVIDER_CREATE_ORG_REQUIRED);
    if ('error' in orgResult) {
      return c.json({ error: orgResult.error, code: orgResult.code }, orgResult.status);
    }
    // Neither Breeze-managed org is a target: canAccessOrg is true for the
    // holding org under system scope, and the Quick Support org is in every
    // partner member's accessible set.
    const managedOrg = await managedOrgRefusal(orgResult.orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    // SR2-10: the org axis validated NOTHING here — and it is the ONLY axis that
    // JIT-provisions, so an org admin could delegate a role broader than their
    // own authority to every future SSO sign-in.
    if (body.defaultRoleId) {
      const roleError = await withAuthDbAccessContext(auth, () => validateProviderDefaultRole(
        c, auth, body.defaultRoleId!, { scope: 'organization', orgId: orgResult.orgId },
      ));
      if (roleError) {
        return c.json({ error: roleError }, 400);
      }
    }
    ownerColumns = { orgId: orgResult.orgId, partnerId: null };
  }

  // Apply preset if specified
  let config: Partial<typeof ssoProviders.$inferInsert> = {};
  if (body.preset) {
    // Always defined: body.preset is validated against SSO_OIDC_PRESET_IDS and
    // PROVIDER_PRESETS is keyed by the same type.
    const preset = PROVIDER_PRESETS[body.preset];
    config = {
      scopes: preset.scopes,
      attributeMapping: preset.attributeMapping as any
    };
  }

  // If issuer provided, discover endpoints. NOTE: this outbound call runs with
  // NO ambient DB context (see withAuthDbAccessContext) — do not add a db op to
  // this block or move it inside one.
  if (body.issuer && body.type === 'oidc') {
    try {
      // Self-hosted deployments (IS_HOSTED affirmatively false) may point at an
      // internal IdP on an RFC1918 address; hosted SaaS stays strict.
      const discovery = await discoverOIDCConfig(body.issuer, {
        allowPrivateNetwork: selfHostAllowsPrivateNetwork()
      });
      config.authorizationUrl = discovery.authorization_endpoint;
      config.tokenUrl = discovery.token_endpoint;
      config.userInfoUrl = discovery.userinfo_endpoint;
      config.jwksUrl = discovery.jwks_uri;
    } catch (error) {
      // Discovery failed OR returned endpoints that failed SSRF/HTTPS validation
      // (SR2-14). FAIL LOUDLY — do not create the provider.
      //
      // This used to console.warn and then persist the row with all four
      // endpoint columns NULL, returning 201. That provider can never complete a
      // login (getOIDCConfig's runtime assertSafeOidcEndpoint throws on the
      // NULLs / on the `${issuer}/authorize` fallbacks) and there is no API field
      // to repair the endpoints — they are only ever written by discovery. So a
      // 201 announced success for a provider that was dead on arrival, with the
      // reason available nowhere but the API logs. Refusing the write is both
      // honest and strictly safer: nothing is persisted, nothing to clean up.
      console.warn('OIDC discovery failed or was rejected:', error);
      captureException(error instanceof Error ? error : new Error(String(error)));
      return c.json({
        error: `OIDC discovery failed for issuer "${body.issuer}": ${discoveryFailureReason(error)}`,
        code: 'oidc_discovery_failed',
      }, 400);
    }
  }

  const [provider] = await withAuthDbAccessContext(auth, () => db
    .insert(ssoProviders)
    .values({
      ...ownerColumns,
      name: body.name,
      type: body.type,
      issuer: body.issuer,
      clientId: body.clientId,
      clientSecret: encryptSecret(body.clientSecret),
      scopes: body.scopes || config.scopes,
      attributeMapping: body.attributeMapping || config.attributeMapping,
      authorizationUrl: config.authorizationUrl,
      tokenUrl: config.tokenUrl,
      userInfoUrl: config.userInfoUrl,
      jwksUrl: config.jwksUrl,
      autoProvision: body.autoProvision ?? true,
      defaultRoleId: body.defaultRoleId,
      // SR2-10: the admin whose LIVE permission ceiling the callback re-checks
      // this delegation against before JIT. Stamped only when a role is actually
      // delegated. Never client-settable (not in createProviderSchema).
      defaultRoleConfiguredBy: body.defaultRoleId ? auth.user.id : null,
      allowedDomains: body.allowedDomains,
      enforceSSO: body.enforceSSO ?? false,
      trustsIdpMfa: body.trustsIdpMfa ?? false,
      stepUpAcr: body.stepUpAcr ?? null,
      // A new provider completes sign-ins only on its own callback address;
      // never client-settable (not in createProviderSchema).
      redirectUriMode: 'per_provider',
      createdBy: auth.user.id,
      status: 'inactive'
    })
    .returning());

  if (!provider) {
    return c.json({ error: 'Failed to create provider' }, 500);
  }

  writeRouteAudit(c, {
    orgId: provider.orgId,
    action: 'sso.provider.create',
    resourceType: 'sso_provider',
    resourceId: provider.id,
    resourceName: provider.name,
    details: { type: provider.type, status: provider.status, partnerId: provider.partnerId }
  });

    const { clientSecret, ...safeProvider } = provider;
    return c.json({
      data: { ...safeProvider, hasClientSecret: !!clientSecret, callback: describeProviderCallback(provider) },
    }, 201);
  }
);

// Update SSO provider
ssoRoutes.patch(
  '/providers/:id',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('param', providerIdParamSchema),
  zValidator('json', updateProviderSchema),
  async (c) => {
  const auth = c.get('auth') as AuthContext;
  const { id: providerId } = c.req.valid('param');
  // acknowledgeLockout is a request-level confirmation, not a column — keep it
  // out of `body`, which is spread straight into db.update().set(). `type` is
  // immutable (checked against the stored row below), so it never reaches the
  // update either.
  const { acknowledgeLockout, type: requestedType, ...body } = c.req.valid('json');

  const existing = await withAuthDbAccessContext(auth, async () => {
    const [row] = await db
      .select({
        id: ssoProviders.id,
        orgId: ssoProviders.orgId,
        partnerId: ssoProviders.partnerId,
        issuer: ssoProviders.issuer,
        authorizationUrl: ssoProviders.authorizationUrl,
        tokenUrl: ssoProviders.tokenUrl,
        userInfoUrl: ssoProviders.userInfoUrl,
        jwksUrl: ssoProviders.jwksUrl,
        clientSecret: ssoProviders.clientSecret,
        configVersion: ssoProviders.configVersion,
        type: ssoProviders.type,
        status: ssoProviders.status,
        enforceSSO: ssoProviders.enforceSSO,
        redirectUriMode: ssoProviders.redirectUriMode
      })
      .from(ssoProviders)
      .where(eq(ssoProviders.id, providerId))
      .limit(1);
    return row;
  });

  if (!existing) {
    return c.json({ error: 'Provider not found' }, 404);
  }

  if (!canWriteProviderRow(auth, existing)) {
    return c.json({ error: 'Access denied' }, 403);
  }
  if (existing.orgId) {
    const managedOrg = await managedOrgRefusal(existing.orgId);
    if (managedOrg) return c.json(managedOrg, 409);
  }

  // A provider's type is immutable after creation: repeating the stored type
  // is a no-op, anything else is refused. `existing` was read in the caller's
  // DB access context above. Same body shape as a schema validation 400.
  if (requestedType !== undefined && requestedType !== existing.type) {
    return c.json({
      error: `type: ${PROVIDER_TYPE_IMMUTABLE_MESSAGE}`,
      details: { formErrors: [], fieldErrors: { type: [PROVIDER_TYPE_IMMUTABLE_MESSAGE] } }
    }, 400);
  }

  // #4068: this PATCH is one of the two transitions that make enforcement live
  // (the other is activating an already-enforcing provider — see the status
  // route). Enabling enforceSSO on an ACTIVE provider immediately blocks
  // password login axis-wide, so if that would lock out users with no usable
  // SSO link, require the caller to explicitly confirm through with
  // acknowledgeLockout: true. The 409 carries the preflight payload so raw API
  // callers see exactly who is affected — the same data the web UI shows.
  // The confirmed-through lockout must be as auditable as the rejected one, so
  // the preflight runs on the acknowledged path too and its outcome is stamped
  // into the success audit below — an acknowledged first-request lockout must
  // not be indistinguishable from an ordinary enforceSSO flip.
  let lockoutAudit: { acknowledgedLockout: true; lockedOutCount: number; selfLockedOut: boolean } | null = null;
  if (body.enforceSSO === true && !existing.enforceSSO && existing.status === 'active') {
    const lockoutScope = providerScopeContext(existing);
    if (!lockoutScope) {
      // Impossible under sso_providers_one_owner_chk — but a malformed row must
      // fail the safety check loudly (like the preflight route), never waive it.
      return c.json({ error: 'Provider has no owning organization or partner' }, 400);
    }
    const preflight = await computeEnforcementLockoutPreflight(lockoutScope, existing.id, auth.user.id);
    if (preflight.unlinkedCount > 0) {
      if (!acknowledgeLockout) {
        writeRouteAudit(c, {
          orgId: existing.orgId,
          action: 'sso.provider.update.rejected',
          resourceType: 'sso_provider',
          resourceId: existing.id,
          details: {
            reason: 'enforcement_lockout_unacknowledged',
            unlinkedCount: preflight.unlinkedCount,
            partnerId: existing.partnerId
          }
        });
        return c.json({
          error: `Enabling Enforce SSO would lock out ${preflight.unlinkedCount} active user(s) who have no usable SSO link. `
            + 'Review the preflight payload and resend with acknowledgeLockout: true to proceed.',
          code: 'sso_enforcement_lockout_confirmation_required',
          preflight
        }, 409);
      }
      lockoutAudit = {
        acknowledgedLockout: true,
        lockedOutCount: preflight.unlinkedCount,
        selfLockedOut: preflight.selfLockedOut
      };
    }
  }

  // SR2-10: axis-aware. This was partner-only (`existing.partnerId && ...`), so
  // a PATCH could set ANY defaultRoleId on an org-axis provider — the axis that
  // actually JIT-provisions — with no existence, tenant, or ceiling check.
  if (body.defaultRoleId) {
    const scopeContext = providerScopeContext(existing);
    if (!scopeContext) {
      return c.json({ error: 'Provider has no owning organization or partner' }, 400);
    }
    const roleError = await withAuthDbAccessContext(auth, () =>
      validateProviderDefaultRole(c, auth, body.defaultRoleId!, scopeContext));
    if (roleError) {
      return c.json({ error: roleError }, 400);
    }
  }

  // SR2-14: repointing the issuer WITHOUT re-discovery leaves tokenUrl/jwksUrl
  // aimed at the OLD IdP (or, with a crafted discovery doc, an attacker's). So
  // an issuer change REQUIRES a successful re-discovery.
  //
  // This block used to swallow the failure, NULL all four endpoint columns, bump
  // configVersion (killing every in-flight session) and return 200 with the
  // updated row. An admin fixing a typo in a WORKING provider's issuer — and
  // typo'ing it again — would take the org's SSO offline, see a success toast,
  // and get no signal anywhere as to why nobody can sign in. The endpoints are
  // only ever written by discovery, so there was no API path back either.
  //
  // Fail LOUDLY instead: 400, and persist NOTHING. The old (working) endpoints,
  // the old issuer and the old configVersion all survive untouched, so a failed
  // re-discovery is a no-op rather than an outage. Fail-closed is preserved —
  // the endpoints never end up pointing at an IdP the issuer no longer names,
  // because the issuer never changes without them.
  //
  // NOTE: the discovery call below runs with NO ambient DB context (see
  // withAuthDbAccessContext) — do not add a db op to this block.
  const issuerChanged = body.issuer !== undefined && body.issuer !== existing.issuer;
  const rediscovered: Partial<typeof ssoProviders.$inferInsert> = {};
  if (issuerChanged && existing.type === 'oidc') {
    // The web form resubmits every field, so a blanked Issuer arrives as
    // issuer:'' → null (nullableOptional). An OIDC provider cannot function
    // without an issuer, and discoverOIDCConfig(null) would null-deref into an
    // opaque `issuer "null"` 400. Reject clearly before attempting discovery.
    if (!body.issuer) {
      writeRouteAudit(c, {
        orgId: existing.orgId,
        action: 'sso.provider.update.rejected',
        resourceType: 'sso_provider',
        resourceId: existing.id,
        details: {
          reason: 'oidc_issuer_cleared',
          partnerId: existing.partnerId,
        },
      });
      return c.json({
        error: 'An OIDC provider requires an Issuer URL; it cannot be cleared. '
          + 'To remove this provider, delete it instead.',
        code: 'oidc_issuer_required',
      }, 400);
    }
    try {
      const discovery = await discoverOIDCConfig(body.issuer!, {
        allowPrivateNetwork: selfHostAllowsPrivateNetwork()
      });
      rediscovered.authorizationUrl = discovery.authorization_endpoint;
      rediscovered.tokenUrl = discovery.token_endpoint;
      rediscovered.userInfoUrl = discovery.userinfo_endpoint;
      rediscovered.jwksUrl = discovery.jwks_uri;
    } catch (error) {
      console.warn(`[sso] re-discovery failed for provider ${providerId} after issuer change:`, error);
      captureException(error instanceof Error ? error : new Error(String(error)));
      writeRouteAudit(c, {
        orgId: existing.orgId,
        action: 'sso.provider.update.rejected',
        resourceType: 'sso_provider',
        resourceId: existing.id,
        details: {
          reason: 'oidc_discovery_failed',
          attemptedIssuer: body.issuer,
          partnerId: existing.partnerId,
        }
      });
      return c.json({
        error: `OIDC discovery failed for issuer "${body.issuer}": ${discoveryFailureReason(error)}. `
          + 'No changes were saved — the provider still uses its previous issuer and endpoints.',
        code: 'oidc_discovery_failed',
      }, 400);
    }
  }

  const previousTokenUrl = existing.tokenUrl
    ?? (existing.issuer ? `${existing.issuer}/oauth/token` : null);
  const rediscoveredTokenUrl = typeof rediscovered.tokenUrl === 'string'
    ? rediscovered.tokenUrl
    : null;
  const tokenOriginChanged = Boolean(
    issuerChanged
    && rediscoveredTokenUrl
    && (!previousTokenUrl || urlOriginChanged(previousTokenUrl, rediscoveredTokenUrl)),
  );
  if (tokenOriginChanged && existing.clientSecret && body.clientSecret === undefined) {
    writeRouteAudit(c, {
      orgId: existing.orgId,
      action: 'sso.provider.update.rejected',
      resourceType: 'sso_provider',
      resourceId: existing.id,
      details: {
        reason: 'oidc_token_origin_changed_without_secret_replacement',
        partnerId: existing.partnerId,
      },
    });
    return c.json({
      error: 'The OIDC client secret must be re-entered or explicitly cleared when the token endpoint origin changes',
      code: 'oidc_client_secret_reentry_required',
    }, 400);
  }

  // A change of type, issuer or discovered endpoints points the provider at a
  // different identity provider, which is set up like a new provider: it must
  // register this provider's own redirect URI there. So the provider moves to
  // its own callback address in the same write, as every new provider does. An
  // update that leaves those fields as they were keeps the recorded address.
  const movesToOwnAddress = providerUpdateNeedsOwnAddress(existing, { ...body, ...rediscovered });

  const updates: Partial<typeof ssoProviders.$inferInsert> = {
    ...body,
    // SR2-14 (Task 7): must come AFTER ...body. `body` cannot carry endpoint
    // columns (they are not in createProviderSchema), so this is belt-and-braces
    // against a future schema addition, not a live override.
    ...rediscovered,
    updatedAt: new Date(),
    // SR2-10: re-stamp the JIT principal whenever the delegation is (re-)set.
    // This is the repair path when the previous configurer offboards: re-saving
    // the default role as a current admin re-points the ceiling at a live
    // account. Untouched by a PATCH that doesn't carry defaultRoleId, so an
    // unrelated edit (rename, secret rotation) can never clobber it to null.
    ...(body.defaultRoleId !== undefined
      ? { defaultRoleConfiguredBy: body.defaultRoleId ? auth.user.id : null }
      : {}),
    // SR2-11: any config change starts a new generation. Every pending
    // sso_session snapshotted the OLD version and is now dead at the callback.
    // Bumped in the same UPDATE as the change, so the two can never diverge.
    configVersion: sql`${ssoProviders.configVersion} + 1` as unknown as number,
    ...(movesToOwnAddress ? { redirectUriMode: 'per_provider' as const } : {}),
  };

  if (body.clientSecret !== undefined) {
    updates.clientSecret = encryptSecret(body.clientSecret);
  }

  const [updated] = await withAuthDbAccessContext(auth, () => db
    .update(ssoProviders)
    .set(updates)
    // Config version is the optimistic generation for the whole provider
    // receiver tuple. Discovery can perform network I/O, so a concurrent secret
    // or endpoint editor must make this stale update lose rather than attach a
    // credential entered for one token origin to another.
    .where(and(
      eq(ssoProviders.id, providerId),
      eq(ssoProviders.configVersion, existing.configVersion),
    ))
    .returning());

  if (!updated) {
    return c.json({ error: 'SSO provider changed concurrently; reload and retry' }, 409);
  }

  writeRouteAudit(c, {
    orgId: updated.orgId,
    action: 'sso.provider.update',
    resourceType: 'sso_provider',
    resourceId: updated.id,
    resourceName: updated.name,
    details: {
      changedFields: Object.keys(body),
      partnerId: updated.partnerId,
      ...(movesToOwnAddress && existing.redirectUriMode === 'shared' ? { movedToOwnRedirectUri: true } : {}),
      ...(lockoutAudit ?? {}),
    }
  });

    const { clientSecret, ...safeProvider } = updated;
    return c.json({
      data: { ...safeProvider, hasClientSecret: !!clientSecret, callback: describeProviderCallback(updated) },
    });
  }
);

// Delete SSO provider
ssoRoutes.delete(
  '/providers/:id',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('param', providerIdParamSchema),
  async (c) => {
  const auth = c.get('auth') as AuthContext;
  const { id: providerId } = c.req.valid('param');

  const [existing] = await db
    .select({ id: ssoProviders.id, orgId: ssoProviders.orgId, partnerId: ssoProviders.partnerId })
    .from(ssoProviders)
    .where(eq(ssoProviders.id, providerId))
    .limit(1);

  if (!existing) {
    return c.json({ error: 'Provider not found' }, 404);
  }

  if (!canWriteProviderRow(auth, existing)) {
    return c.json({ error: 'Access denied' }, 403);
  }

  // sso_sessions is system-scope-only and user_sso_identities is user-id-scoped
  // (breeze_current_user_id()) under RLS. On the bare pool, from an admin's
  // tenant-scoped context, BOTH of these silently delete 0 rows — and neither FK
  // cascades, so the sso_providers delete below then dies with FK violation
  // 23503. Provider cleanup is a legitimate system operation: run it as one.
  //
  // All three deletes — sessions, identities, and the provider row itself —
  // must run inside this SAME system-context invocation (not just the same
  // request handler). This route's handler already runs inside one request
  // transaction (see middleware/auth.ts), but that transaction lives on a
  // different pooled connection than a nested withSystemDbAccessContext call.
  // If the provider delete were left outside this wrap (in the request
  // transaction) while the cleanup deletes ran here, a rollback of the
  // request transaction (e.g. the `!deleted` 404 below, a deadlock, or a
  // statement timeout) would leave the already-committed cleanup deletes
  // unrecoverable while the provider row survived — orphaning every user's
  // SSO identity link for a provider that never actually got deleted. Doing
  // the provider delete here also means it no longer gets RLS as a second
  // line of defense — that's acceptable because the row's visibility AND the
  // caller's authority over it were already proven under RLS above (the
  // select + canWriteProviderRow check).
  const deleted = await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      await db.delete(ssoSessions).where(eq(ssoSessions.providerId, providerId));
      await db.delete(userSsoIdentities).where(eq(userSsoIdentities.providerId, providerId));
      const [row] = await db
        .delete(ssoProviders)
        .where(eq(ssoProviders.id, providerId))
        .returning();
      return row;
    })
  );

  if (!deleted) {
    return c.json({ error: 'Provider not found' }, 404);
  }

  writeRouteAudit(c, {
    orgId: deleted.orgId,
    action: 'sso.provider.delete',
    resourceType: 'sso_provider',
    resourceId: deleted.id,
    resourceName: deleted.name,
    details: { partnerId: deleted.partnerId }
  });

    return c.json({ success: true });
  }
);

// Activate/Deactivate provider
ssoRoutes.post(
  '/providers/:id/status',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('param', providerIdParamSchema),
  zValidator('json', z.object({
    status: z.enum(['active', 'inactive', 'testing']),
    // #4068: confirm-through for the lockout guard below.
    acknowledgeLockout: z.boolean().optional()
  })),
  async (c) => {
  const auth = c.get('auth') as AuthContext;
  const { id: providerId } = c.req.valid('param');
  const { status, acknowledgeLockout } = c.req.valid('json');

  const [existing] = await db
    .select({
      id: ssoProviders.id,
      orgId: ssoProviders.orgId,
      partnerId: ssoProviders.partnerId,
      status: ssoProviders.status,
      enforceSSO: ssoProviders.enforceSSO
    })
    .from(ssoProviders)
    .where(eq(ssoProviders.id, providerId))
    .limit(1);

  if (!existing) {
    return c.json({ error: 'Provider not found' }, 404);
  }

  if (!canWriteProviderRow(auth, existing)) {
    return c.json({ error: 'Access denied' }, 403);
  }
  // Switching a provider off stays allowed on a Breeze-managed org.
  if (status !== 'inactive' && existing.orgId) {
    const managedOrg = await managedOrgRefusal(existing.orgId);
    if (managedOrg) return c.json(managedOrg, 409);
  }

  // #4068: activating a provider that already has enforceSSO set is the second
  // transition that makes enforcement live (the first is PATCHing enforceSSO
  // onto an active provider). Same confirm-through contract: a lockout-causing
  // activation without acknowledgeLockout gets a 409 carrying the preflight,
  // and an ACKNOWLEDGED lockout is stamped into the success audit so it is
  // never indistinguishable from an ordinary activation.
  let lockoutAudit: { acknowledgedLockout: true; lockedOutCount: number; selfLockedOut: boolean } | null = null;
  if (status === 'active' && existing.status !== 'active' && existing.enforceSSO) {
    const lockoutScope = providerScopeContext(existing);
    if (!lockoutScope) {
      // Impossible under sso_providers_one_owner_chk — but a malformed row must
      // fail the safety check loudly, never waive it.
      return c.json({ error: 'Provider has no owning organization or partner' }, 400);
    }
    const preflight = await computeEnforcementLockoutPreflight(lockoutScope, existing.id, auth.user.id);
    if (preflight.unlinkedCount > 0) {
      if (!acknowledgeLockout) {
        writeRouteAudit(c, {
          orgId: existing.orgId,
          action: 'sso.provider.status.update.rejected',
          resourceType: 'sso_provider',
          resourceId: existing.id,
          details: {
            reason: 'enforcement_lockout_unacknowledged',
            unlinkedCount: preflight.unlinkedCount,
            partnerId: existing.partnerId
          }
        });
        return c.json({
          error: `Activating this provider enforces SSO and would lock out ${preflight.unlinkedCount} active user(s) who have no usable SSO link. `
            + 'Review the preflight payload and resend with acknowledgeLockout: true to proceed.',
          code: 'sso_enforcement_lockout_confirmation_required',
          preflight
        }, 409);
      }
      lockoutAudit = {
        acknowledgedLockout: true,
        lockedOutCount: preflight.unlinkedCount,
        selfLockedOut: preflight.selfLockedOut
      };
    }
  }

  const [updated] = await db
    .update(ssoProviders)
    .set({
      status,
      updatedAt: new Date(),
      // SR2-11: a status change is a config change. Disabling a provider must
      // kill its outstanding sessions, and re-enabling must not resurrect them
      // (two writes, two bumps).
      configVersion: sql`${ssoProviders.configVersion} + 1` as unknown as number,
    })
    .where(eq(ssoProviders.id, providerId))
    .returning();

  if (!updated) {
    return c.json({ error: 'Provider not found' }, 404);
  }

  writeRouteAudit(c, {
    orgId: updated.orgId,
    action: 'sso.provider.status.update',
    resourceType: 'sso_provider',
    resourceId: updated.id,
    resourceName: updated.name,
    details: { status, partnerId: updated.partnerId, ...(lockoutAudit ?? {}) }
  });

    return c.json({ data: updated });
  }
);

// ============================================
// Enforce-SSO lockout preflight (#4068)
// ============================================
//
// Enabling Enforce SSO blocks password login for EVERY user on the provider's
// axis (routes/auth/ssoPolicy.ts), and unlinked users are bounced by SSO too
// (`sso_link_required` — password-holding accounts are never auto-linked, the
// #2183 guard). So the moment enforcement goes live, any active user without a
// linked identity is locked out with no self-recovery. This preflight computes
// that population BEFORE the admin commits, so the UI can demand an explicit
// confirmation naming the users who will lose access.
//
// Population semantics: the pre-auth login entries (GET /sso/login/:orgId and
// GET /sso/login/partner/:partnerId below) always route through the OLDEST
// active provider on the axis (`orderBy(createdAt, id).limit(1)`, #2195) — a
// user's only pre-auth SSO path is a link to THAT provider. So "locked out" =
// no identity link to the provider the login entry will select once the
// preflighted change is live: the oldest of (currently-active providers ∪ the
// target provider). The target joins the candidate set whatever its current
// status, because enforcement only bites once it's active and the admin's
// intent is exactly that end state. Counting links to any active provider
// would UNDER-report — a link to a newer active provider is unusable at login.
// Membership mirrors resolveCurrentUserTokenContext (routes/auth/helpers.ts):
// partner_users wins over organization_users, so an org-axis preflight
// excludes users who also hold a partner membership — they resolve to the
// partner axis and an org provider never gates them.
const enforcementPreflightSchema = z.object({
  // Present for the edit/activate flows; omitted for the create flow (the
  // provider doesn't exist yet — the axis comes from ownerScope/orgId exactly
  // like POST /providers derives it).
  providerId: z.string().guid().optional(),
  ownerScope: z.enum(['organization', 'partner']).default('organization'),
  orgId: z.string().guid().optional()
});

// Response list cap. Counts stay exact; only the listed emails truncate. Self
// sorts first so the guaranteed-total-lockout case (the admin locking THEMSELF
// out) is always visible even when truncated.
const ENFORCEMENT_PREFLIGHT_LIST_CAP = 200;

type EnforcementPreflightResult = {
  totalActiveUsers: number;
  unlinkedCount: number;
  selfLockedOut: boolean;
  truncated: boolean;
  // The provider the pre-auth login entry will select once the change is live
  // (see population semantics above). null: no login-capable provider at all.
  loginProvider: { id: string; name: string; type: 'oidc' | 'saml' } | null;
  unlinked: Array<{ id: string; email: string; name: string; isSelf: boolean; hasPasskey: boolean }>;
};

// Exported for ssoEnforcementPreflight.integration.test.ts — the population
// SQL (axis membership, partner-wins exclusion, effective-provider linkage)
// only proves out against real Postgres.
export async function computeEnforcementLockoutPreflight(
  axis: ScopeContext,
  targetProviderId: string | null,
  selfUserId: string
): Promise<EnforcementPreflightResult> {
  // user_sso_identities is user-id-scoped and user_passkeys self-scoped under
  // RLS — an admin's tenant context reads 0 rows from both, which would make
  // every user look unlinked. Callers prove the caller's authority over the
  // axis under RLS BEFORE invoking this; the population read is then a
  // legitimate system operation (same justification as the provider-delete
  // cleanup above).
  const { population, loginProvider } = await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const axisProviderCondition = axis.scope === 'partner'
        ? eq(ssoProviders.partnerId, axis.partnerId)
        : eq(ssoProviders.orgId, axis.orgId);
      const axisProviders = await db
        .select({ id: ssoProviders.id, name: ssoProviders.name, type: ssoProviders.type, status: ssoProviders.status })
        .from(ssoProviders)
        .where(axisProviderCondition)
        .orderBy(ssoProviders.createdAt, ssoProviders.id);
      // Same pick the login entries make: oldest by (createdAt, id) among the
      // providers that will be usable once the change is live.
      const picked = axisProviders
        .find((p) => p.status === 'active' || p.id === targetProviderId) ?? null;

      // The login entry 400s on a SAML pick ("Only OIDC login is currently
      // supported") — it does NOT fall through to the next provider. A SAML
      // effective provider therefore gives nobody a pre-auth SSO path, same as
      // no provider at all (create flow with no active siblings). `false`
      // keeps the query well-formed in both cases.
      const loginCapableProviderId = picked && picked.type === 'oidc' ? picked.id : null;
      const linkedColumn = loginCapableProviderId
        ? exists(db
            .select({ one: sql`1` })
            .from(userSsoIdentities)
            .where(and(
              eq(userSsoIdentities.userId, users.id),
              eq(userSsoIdentities.providerId, loginCapableProviderId)
            )))
        : sql<boolean>`false`;
      // Passkey login never consults the SSO enforcement gate, so a passkey
      // holder keeps a sign-in path — surfaced as an annotation, not an
      // exclusion (the passkey may live on a lost device).
      const passkeyColumn = exists(db
        .select({ one: sql`1` })
        .from(userPasskeys)
        .where(and(
          eq(userPasskeys.userId, users.id),
          isNull(userPasskeys.disabledAt)
        )));

      const memberColumns = {
        id: users.id,
        email: users.email,
        name: users.name,
        linked: linkedColumn,
        hasPasskey: passkeyColumn
      };
      const members = axis.scope === 'partner'
        ? await db
            .select(memberColumns)
            .from(partnerUsers)
            .innerJoin(users, eq(partnerUsers.userId, users.id))
            .where(and(
              eq(partnerUsers.partnerId, axis.partnerId),
              eq(users.status, 'active')
            ))
        : await db
            .select(memberColumns)
            .from(organizationUsers)
            .innerJoin(users, eq(organizationUsers.userId, users.id))
            .where(and(
              eq(organizationUsers.orgId, axis.orgId),
              eq(users.status, 'active'),
              notExists(db
                .select({ one: sql`1` })
                .from(partnerUsers)
                .where(eq(partnerUsers.userId, users.id)))
            ));
      return { population: members, loginProvider: picked };
    })
  );

  // Neither membership table carries a unique (tenant, user) constraint, so a
  // duplicated membership row must not double-count a user.
  const uniquePopulation = Array.from(new Map(population.map((m) => [m.id, m])).values());

  const unlinked = uniquePopulation
    .filter((m) => !m.linked)
    .map((m) => ({
      id: m.id,
      email: m.email,
      name: m.name,
      isSelf: m.id === selfUserId,
      hasPasskey: Boolean(m.hasPasskey)
    }))
    .sort((a, b) => Number(b.isSelf) - Number(a.isSelf) || a.email.localeCompare(b.email));

  return {
    totalActiveUsers: uniquePopulation.length,
    unlinkedCount: unlinked.length,
    selfLockedOut: unlinked.some((u) => u.isSelf),
    truncated: unlinked.length > ENFORCEMENT_PREFLIGHT_LIST_CAP,
    loginProvider: loginProvider
      ? { id: loginProvider.id, name: loginProvider.name, type: loginProvider.type }
      : null,
    unlinked: unlinked.slice(0, ENFORCEMENT_PREFLIGHT_LIST_CAP)
  };
}

ssoRoutes.post(
  '/providers/enforcement-preflight',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('json', enforcementPreflightSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const body = c.req.valid('json');

    // Resolve the axis under the caller's own RLS context, with the same
    // authority checks as the corresponding write route — the preflight
    // discloses user emails, so it must be exactly as hard to reach as the
    // write it fronts.
    let axis: ScopeContext;
    let targetProviderId: string | null = null;
    if (body.providerId) {
      const [existing] = await db
        .select({ id: ssoProviders.id, orgId: ssoProviders.orgId, partnerId: ssoProviders.partnerId })
        .from(ssoProviders)
        .where(eq(ssoProviders.id, body.providerId))
        .limit(1);
      if (!existing) {
        return c.json({ error: 'Provider not found' }, 404);
      }
      if (!canWriteProviderRow(auth, existing)) {
        return c.json({ error: 'Access denied' }, 403);
      }
      const scopeContext = providerScopeContext(existing);
      if (!scopeContext) {
        return c.json({ error: 'Provider has no owning organization or partner' }, 400);
      }
      axis = scopeContext;
      targetProviderId = existing.id;
    } else if (body.ownerScope === 'partner') {
      if (auth.scope !== 'partner' || !auth.partnerId) {
        return c.json({ error: 'Partner scope required for a partner-axis SSO provider' }, 400);
      }
      if (!canManagePartnerWidePolicies(auth)) {
        return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      }
      axis = { scope: 'partner', partnerId: auth.partnerId };
    } else {
      // Create-flow preflight: same axis derivation, so the same refusal as POST /providers.
        const requestedOrg = bodyOrSelectedQueryOrgId(c, auth, body.orgId);
      if ('denied' in requestedOrg) return c.json({ error: 'Access to this organization denied' }, 403);
      const orgResult = resolveOrgIdForProviderRoute(auth, requestedOrg.orgId, PROVIDER_CREATE_ORG_REQUIRED);
      if ('error' in orgResult) {
        return c.json({ error: orgResult.error, code: orgResult.code }, orgResult.status);
      }
      // Neither Breeze-managed org is a target: canAccessOrg is true for the
      // holding org under system scope, and the Quick Support org is in every
      // partner member's accessible set.
      const managedOrg = await managedOrgRefusal(orgResult.orgId);
      if (managedOrg) return c.json(managedOrg, 409);
      // Every other branch proves authority against an RLS-visible row before
      // the system-context PII read below. This branch's checks are app-layer
      // only (canAccessOrg), so add the DB-enforced equivalent: the org must
      // be visible under the caller's own RLS context.
      const [visibleOrg] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, orgResult.orgId))
        .limit(1);
      if (!visibleOrg) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      axis = { scope: 'organization', orgId: orgResult.orgId };
    }

    const preflight = await computeEnforcementLockoutPreflight(axis, targetProviderId, auth.user.id);

    writeRouteAudit(c, {
      orgId: axis.scope === 'organization' ? axis.orgId : null,
      action: 'sso.provider.enforcement_preflight',
      resourceType: 'sso_provider',
      resourceId: targetProviderId ?? undefined,
      details: {
        partnerId: axis.scope === 'partner' ? axis.partnerId : null,
        totalActiveUsers: preflight.totalActiveUsers,
        unlinkedCount: preflight.unlinkedCount
      }
    });

    return c.json({ data: preflight });
  }
);

// Test provider configuration
ssoRoutes.post(
  '/providers/:id/test',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('param', providerIdParamSchema),
  async (c) => {
  const auth = c.get('auth') as AuthContext;
  const { id: providerId } = c.req.valid('param');

  // Short, explicit DB context — this route is in SELF_MANAGED_DB_CONTEXT_ROUTES
  // (the discovery call below is tenant-controlled and bounded at
  // OIDC_FETCH_DEADLINE_MS = 30s), so there is no ambient request transaction
  // to read under.
  const provider = await withAuthDbAccessContext(auth, async () => {
    const [row] = await db
      .select()
      .from(ssoProviders)
      .where(eq(ssoProviders.id, providerId))
      .limit(1);
    return row;
  });

  if (!provider) {
    return c.json({ error: 'Provider not found' }, 404);
  }

  // Axis-aware access (#2183): org rows resolve via org access; partner-axis
  // rows (orgId NULL) are decided on the provider's OWN partner — a system- or
  // partner-scope caller must match provider.partnerId and never falls through
  // a canAccessOrg(null) org check.
  if (!canAccessProviderRow(auth, provider)) {
    return c.json({ error: 'Access denied' }, 403);
  }

  if (provider.type !== 'oidc') {
    return c.json({ error: 'Only OIDC providers can be tested' }, 400);
  }

  try {
    // Test discovery. Runs with NO ambient DB context (see above) — the only DB
    // work left in this handler is writeRouteAudit, which opens its own.
    if (provider.issuer) {
      // Self-hosted deployments (IS_HOSTED affirmatively false) may point at an
      // internal IdP on an RFC1918 address; hosted SaaS stays strict.
      const discovery = await discoverOIDCConfig(provider.issuer, {
        allowPrivateNetwork: selfHostAllowsPrivateNetwork()
      });
      writeRouteAudit(c, {
        orgId: provider.orgId,
        action: 'sso.provider.test',
        resourceType: 'sso_provider',
        resourceId: provider.id,
        resourceName: provider.name
      });
      return c.json({
        success: true,
        // Only the issuer's public document is read here. The client ID, the
        // secret and the callback address are tried by the test sign-in.
        checked: 'issuer',
        message: 'Issuer reached; sign-in not tested',
        discovery: {
          issuer: discovery.issuer,
          authorizationEndpoint: discovery.authorization_endpoint,
          tokenEndpoint: discovery.token_endpoint,
          userInfoEndpoint: discovery.userinfo_endpoint
        }
      });
    }

    writeRouteAudit(c, {
      orgId: provider.orgId,
      action: 'sso.provider.test',
      resourceType: 'sso_provider',
      resourceId: provider.id,
      resourceName: provider.name
    });

    return c.json({
      success: false,
      code: 'sso_test_no_issuer',
      error: 'This provider has no issuer URL, so nothing was tested'
    }, 400);
  } catch (error: any) {
    // The response carries discoverOIDCConfig's caller-safe text; the log keeps
    // the original error (its `cause`) for the operator.
    console.warn(`[sso] provider ${provider.id} configuration test failed:`, error);
    return c.json({
      success: false,
      code: 'sso_test_issuer_unreachable',
      error: error.message || 'Configuration test failed'
    }, 400);
  }
  }
);

// Test sign-in on the provider's own callback address. Lets an administrator
// confirm the address is registered at the identity provider before switching
// the provider to it. The round-trip exchanges the code and verifies the ID
// token at the callback, then reports the result on the settings page; it never
// signs anyone in or links an account (completeSsoCallbackTest). Allowed in any
// provider status, so a provider can be tested before it is enabled.
ssoRoutes.post(
  '/providers/:id/callback-test',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('param', providerIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { id: providerId } = c.req.valid('param');

    const [provider] = await db
      .select()
      .from(ssoProviders)
      .where(eq(ssoProviders.id, providerId))
      .limit(1);
    if (!provider) {
      return c.json({ error: 'Provider not found' }, 404);
    }
    if (!canWriteProviderRow(auth, provider)) {
      return c.json({ error: 'Access denied' }, 403);
    }
    if (provider.type !== 'oidc') {
      return c.json({ error: 'Only OIDC providers can be tested' }, 400);
    }

    let config: OIDCConfig;
    try {
      config = getOIDCConfig(provider);
    } catch (err) {
      console.warn(`[sso] provider ${provider.id} has an invalid configuration:`, err);
      return c.json({ error: 'SSO provider configuration is invalid' }, 400);
    }

    const pkce = generatePKCEChallenge();
    const state = generateState();
    const nonce = generateNonce();
    const stateCookie = buildSsoStateCookie(state);
    if (!stateCookie) {
      return c.json({ error: 'SSO login binding secret is not configured on this instance' }, 500);
    }

    // sso_sessions is system-scope-only under RLS; same pattern as /link/start.
    await runOutsideDbContext(() =>
      withSystemDbAccessContext(async () =>
        db.insert(ssoSessions).values({
          providerId: provider.id,
          state,
          nonce,
          codeVerifier: pkce.codeVerifier,
          redirectUrl: '/settings/sso',
          testUserId: auth.user.id,
          providerVersion: provider.configVersion,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        })
      )
    );

    const authUrl = buildAuthorizationUrl({
      config,
      state,
      nonce,
      redirectUri: buildProviderSsoCallbackUri(provider.id),
      pkce,
    });
    c.header('Set-Cookie', stateCookie, { append: true });

    writeRouteAudit(c, {
      orgId: provider.orgId,
      partnerId: provider.partnerId,
      action: 'sso.provider.callback_test_started',
      resourceType: 'sso_provider',
      resourceId: provider.id,
      resourceName: provider.name,
      details: { partnerId: provider.partnerId },
    });

    return c.json({ authUrl });
  }
);

// Switch a provider to its own callback address. One way: once switched, the
// shared address refuses the provider, and nothing switches it back. Starts a
// new configuration generation, so sign-ins already in flight on the shared
// address are refused once and can be retried.
ssoRoutes.post(
  '/providers/:id/redirect-uri-mode',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('param', providerIdParamSchema),
  zValidator('json', z.object({ mode: z.literal('per_provider') })),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { id: providerId } = c.req.valid('param');

    const [existing] = await db
      .select()
      .from(ssoProviders)
      .where(eq(ssoProviders.id, providerId))
      .limit(1);
    if (!existing) {
      return c.json({ error: 'Provider not found' }, 404);
    }
    if (!canWriteProviderRow(auth, existing)) {
      return c.json({ error: 'Access denied' }, 403);
    }
    // Same refusal as PATCH /providers/:id: switching the address edits the
    // provider's stored settings.
    if (existing.orgId) {
      const managedOrg = await managedOrgRefusal(existing.orgId);
      if (managedOrg) return c.json(managedOrg, 409);
    }

    let row = existing;
    if (providerRedirectUriMode(existing) !== 'per_provider') {
      const [updated] = await db
        .update(ssoProviders)
        .set({
          redirectUriMode: 'per_provider',
          updatedAt: new Date(),
          // An address change is a config change; sessions started on
          // the shared address are invalidated with it.
          configVersion: sql`${ssoProviders.configVersion} + 1` as unknown as number,
        })
        .where(eq(ssoProviders.id, providerId))
        .returning();
      if (!updated) {
        return c.json({ error: 'Provider not found' }, 404);
      }
      row = updated;

      writeRouteAudit(c, {
        orgId: row.orgId,
        partnerId: row.partnerId,
        action: 'sso.provider.redirect_uri_mode.update',
        resourceType: 'sso_provider',
        resourceId: row.id,
        resourceName: row.name,
        details: { from: 'shared', to: 'per_provider', partnerId: row.partnerId },
      });
    }

    const { clientSecret, ...safeProvider } = row;
    return c.json({
      data: { ...safeProvider, hasClientSecret: !!clientSecret, callback: describeProviderCallback(row) },
    });
  }
);

// ====  SSO Domain Verification Routes (Admin)  ====

const createDomainSchema = z.object({
  domain: z.string().min(1).max(253),
  orgId: z.string().guid().optional(),
});
const domainIdParamSchema = z.object({ id: z.string().guid() });

// List domains (verified + pending) for an org
ssoRoutes.get('/domains', authMiddleware, requireScope('organization', 'partner', 'system'), async (c) => {
  const auth = c.get('auth') as AuthContext;
  const orgResult = resolveOrgIdForProviderRoute(auth, c.req.query('orgId'));
  if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

  const rows = await db
    .select({
      id: ssoVerifiedDomains.id,
      domain: ssoVerifiedDomains.domain,
      verificationToken: ssoVerifiedDomains.verificationToken,
      verifiedAt: ssoVerifiedDomains.verifiedAt,
      lastCheckedAt: ssoVerifiedDomains.lastCheckedAt,
      createdAt: ssoVerifiedDomains.createdAt,
    })
    .from(ssoVerifiedDomains)
    .where(eq(ssoVerifiedDomains.orgId, orgResult.orgId));

  return c.json({
    data: rows.map(r => ({
      id: r.id,
      domain: r.domain,
      verified: !!r.verifiedAt,
      verifiedAt: r.verifiedAt,
      lastCheckedAt: r.lastCheckedAt,
      createdAt: r.createdAt,
      recordName: recordNameFor(r.domain),
      recordValue: recordValueFor(r.verificationToken),
    })),
  });
});

// Create a pending domain — returns the DNS TXT instructions
ssoRoutes.post(
  '/domains',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('json', createDomainSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const body = c.req.valid('json');
    const orgResult = resolveOrgIdForProviderRoute(auth, body.orgId);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);
    // Neither Breeze-managed org is a target: canAccessOrg is true for the
    // holding org under system scope, and the Quick Support org is in every
    // partner member's accessible set.
    const managedOrg = await managedOrgRefusal(orgResult.orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    let pending;
    try {
      pending = await createPendingDomain({ orgId: orgResult.orgId, domain: body.domain, createdBy: auth.user.id });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid domain' }, 400);
    }

    writeRouteAudit(c, {
      orgId: orgResult.orgId,
      action: 'sso.domain.create',
      resourceType: 'sso_verified_domain',
      resourceId: pending.id,
      resourceName: pending.domain,
      details: { domain: pending.domain },
    });

    return c.json({
      data: {
        id: pending.id,
        domain: pending.domain,
        verified: !!pending.verifiedAt,
        recordName: pending.recordName,
        recordValue: pending.recordValue,
      },
    }, 201);
  }
);

// Trigger a DNS TXT verification check for a domain
ssoRoutes.post(
  '/domains/:id/verify',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('param', domainIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { id } = c.req.valid('param');

    const [row] = await db
      .select({ id: ssoVerifiedDomains.id, orgId: ssoVerifiedDomains.orgId, domain: ssoVerifiedDomains.domain })
      .from(ssoVerifiedDomains)
      .where(eq(ssoVerifiedDomains.id, id))
      .limit(1);
    if (!row) return c.json({ error: 'Domain not found' }, 404);
    if (!auth.canAccessOrg(row.orgId)) return c.json({ error: 'Access denied' }, 403);
    const managedOrg = await managedOrgRefusal(row.orgId);
    if (managedOrg) return c.json(managedOrg, 409);

    const result = await verifyDomain({ orgId: row.orgId, domain: row.domain });

    writeRouteAudit(c, {
      orgId: row.orgId,
      action: 'sso.domain.verify',
      resourceType: 'sso_verified_domain',
      resourceId: row.id,
      resourceName: row.domain,
      details: { verified: result.verified, reason: result.reason },
    });

    return c.json({ data: { verified: result.verified, reason: result.reason } });
  }
);

// Delete a domain
ssoRoutes.delete(
  '/domains/:id',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.SSO_ADMIN.resource, PERMISSIONS.SSO_ADMIN.action),
  requireMfa(),
  zValidator('param', domainIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { id } = c.req.valid('param');

    const [row] = await db
      .select({ id: ssoVerifiedDomains.id, orgId: ssoVerifiedDomains.orgId, domain: ssoVerifiedDomains.domain })
      .from(ssoVerifiedDomains)
      .where(eq(ssoVerifiedDomains.id, id))
      .limit(1);
    if (!row) return c.json({ error: 'Domain not found' }, 404);
    if (!auth.canAccessOrg(row.orgId)) return c.json({ error: 'Access denied' }, 403);

    const [deleted] = await db
      .delete(ssoVerifiedDomains)
      .where(and(eq(ssoVerifiedDomains.id, id), eq(ssoVerifiedDomains.orgId, row.orgId)))
      .returning({ id: ssoVerifiedDomains.id });

    writeRouteAudit(c, {
      orgId: row.orgId,
      action: 'sso.domain.delete',
      resourceType: 'sso_verified_domain',
      resourceId: row.id,
      resourceName: row.domain,
    });

    return c.json({ data: { deleted: !!deleted } });
  }
);

// ============================================
// Self-service "Connect SSO" — authenticated identity linking (#2183)
// ============================================
//
// Password-holding users are NEVER auto-linked at login (the identity-
// resolution step below refuses to JIT-link an assertion to an account that
// has a password or another provider link). This is the sanctioned path for
// those users to adopt SSO: an already-authenticated user connects their own
// IdP identity, from their own security settings. It works on BOTH axes — an
// org member links an org-axis provider, partner staff link a partner-axis
// provider.
//
// Axis determinant: the caller's TOKEN scope, not the provider. An
// organization-scope token means an org member (auth.orgId = their org); a
// partner-scope token means partner staff (auth.partnerId = their partner).
// `AuthContext.user` carries no orgId/partnerId, so we key off the token's
// scope/orgId/partnerId. This is exactly what keeps an org-bound user from ever
// linking a partner-axis provider (an org-bound user can only ever hold an
// organization-scope token), preserving the invariant that no link can be
// created here that the login-path identity resolution would later reject.

// Providers the current user may link, each with its linked status.
ssoRoutes.get('/link/options', authMiddleware, async (c) => {
  const auth = c.get('auth') as AuthContext;

  const axisCondition =
    auth.scope === 'organization' && auth.orgId
      ? eq(ssoProviders.orgId, auth.orgId)
      : auth.scope === 'partner' && auth.partnerId
        ? eq(ssoProviders.partnerId, auth.partnerId)
        : null;
  if (!axisCondition) {
    return c.json({ data: [] });
  }

  const providers = await db
    .select({
      id: ssoProviders.id,
      name: ssoProviders.name,
      type: ssoProviders.type,
      linkedId: userSsoIdentities.id
    })
    .from(ssoProviders)
    .leftJoin(userSsoIdentities, and(
      eq(userSsoIdentities.providerId, ssoProviders.id),
      eq(userSsoIdentities.userId, auth.user.id)
    ))
    .where(and(axisCondition, ne(ssoProviders.status, 'inactive')));

  return c.json({
    data: providers.map((p) => ({ id: p.id, name: p.name, type: p.type, linked: !!p.linkedId }))
  });
});

// Start a link-mode IdP round-trip. requireMfa(): connecting an SSO identity
// adds a login credential, so it is a security-sensitive account change and an
// unMFA'd session must not be able to bind a new login method.
ssoRoutes.post(
  '/link/start/:providerId',
  authMiddleware,
  requireMfa(),
  zValidator('param', z.object({ providerId: z.string().guid() })),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { providerId } = c.req.valid('param');

    const [provider] = await db
      .select()
      .from(ssoProviders)
      .where(eq(ssoProviders.id, providerId))
      .limit(1);

    if (!provider || provider.status === 'inactive') {
      return c.json({ error: 'Provider not found' }, 404);
    }

    // Axis-pool check: the provider must be plausible for the linking user.
    // Org-axis → the caller must be a member of that org (organization-scope
    // token, matching orgId). Partner-axis → the caller must be staff of that
    // partner (partner-scope token, matching partnerId). An org-bound user
    // (organization scope) can therefore NEVER pass the partner branch, so a
    // link the login-path identity resolution would later reject can never be
    // created here.
    const inPool = provider.orgId
      ? auth.scope === 'organization' && auth.orgId === provider.orgId
      : auth.scope === 'partner' && auth.partnerId === provider.partnerId;
    if (!inPool) {
      return c.json({ error: 'You cannot link this SSO provider' }, 403);
    }

    if (provider.type !== 'oidc') {
      return c.json({ error: 'Only OIDC linking is currently supported' }, 400);
    }

    let config: OIDCConfig;
    try {
      config = getOIDCConfig(provider);
    } catch (err) {
      console.warn(`[sso] provider ${provider.id} has an invalid configuration:`, err);
      return c.json({ error: 'SSO provider configuration is invalid' }, 400);
    }
    const pkce = generatePKCEChallenge();
    const state = generateState();
    const nonce = generateNonce();

    // SR2-11b: bind the pending link to the CURRENT security generation of the
    // initiating session. Mirrors PR 2's enforceExistingFactorStepUp
    // (routes/auth/helpers.ts:252-281): capture {authEpoch, mfaEpoch, sid} at
    // mint, re-check against the LIVE row at consume. This is what makes a
    // logout / password reset / MFA reset / suspension / global revocation
    // between start and callback invalidate the pending link.
    //
    // Fail closed: without epochs or a sid there is nothing to bind to, so we
    // refuse to create the session rather than create an unbindable one.
    const initiatorEpochs = await getUserEpochs(auth.user.id);
    const initiatingSid = auth.token?.sid;
    if (!initiatorEpochs || !initiatingSid) {
      return c.json({ error: 'Service temporarily unavailable' }, 503);
    }

    // sso_sessions is system-scope-only under RLS (2026-07-16 migration): this
    // insert ran on the bare pool and only worked because the table had no
    // policies. The row is a pre-auth transaction record, not tenant data — it
    // is consumed by the unauthenticated callback, which also runs in system
    // context. runOutsideDbContext first: we are inside the authenticated
    // request's org/partner-scoped context here.
    await runOutsideDbContext(() =>
      withSystemDbAccessContext(async () =>
        db.insert(ssoSessions).values({
          providerId: provider.id,
          state,
          nonce,
          codeVerifier: pkce.codeVerifier,
          redirectUrl: '/settings/profile',
          linkUserId: auth.user.id,
          // SR2-11: snapshot the generation this session was created under.
          providerVersion: provider.configVersion,
          initiatingAuthEpoch: initiatorEpochs.authEpoch,
          initiatingMfaEpoch: initiatorEpochs.mfaEpoch,
          initiatingSessionId: initiatingSid,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000)
        })
      )
    );

    const authUrl = buildAuthorizationUrl({
      config,
      state,
      nonce,
      redirectUri: buildSsoStartCallbackUri(provider),
      pkce
    });

    const stateCookie = buildSsoStateCookie(state);
    if (!stateCookie) {
      return c.json({ error: 'SSO login binding secret is not configured on this instance' }, 500);
    }
    c.header('Set-Cookie', stateCookie, { append: true });

    writeRouteAudit(c, {
      orgId: provider.orgId,
      partnerId: provider.partnerId,
      action: 'sso.identity.link_started',
      resourceType: 'sso_provider',
      resourceId: provider.id,
      resourceName: provider.name,
      details: { partnerId: provider.partnerId, userId: auth.user.id }
    });

    return c.json({ authUrl });
  }
);

// Start a REAUTH-mode IdP round-trip (#4018).
//
// Deliberately NOT behind requireMfa(): this route exists precisely because a
// passwordless SSO account cannot satisfy requireMfa() yet — gating it the way
// /link/start is gated would reproduce the deadlock it fixes.
//
// The provider is resolved from the caller's OWN linked identity, never from a
// request parameter, so this can only ever re-authenticate against an IdP the
// user already has a binding with.
ssoRoutes.post('/reauth/start', authMiddleware, async (c) => {
  const auth = c.get('auth') as AuthContext;

  const redis = getRedis();
  const rateCheck = await rateLimiter(redis, `sso:reauth:${auth.user.id}`, 5, 15 * 60);
  if (!rateCheck.allowed) {
    return c.json({
      error: 'Too many attempts. Please try again later.',
      retryAfter: Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000)
    }, 429);
  }

  // An account WITH a password uses the existing password step-up. Allowing
  // both would make this a weaker parallel road to factor enrollment.
  const [userRow] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, auth.user.id))
    .limit(1);
  if (!userRow) return c.json({ error: 'User not found' }, 404);
  if (userRow.passwordHash != null) {
    return c.json({ error: 'Account has a password' }, 400);
  }

  // #4050: this route deliberately has NO axis-pool (`inPool`) check of the
  // kind /link/start/:providerId performs above, and that asymmetry is correct
  // BY CONSTRUCTION, not an oversight. /link/start takes `providerId` from the
  // request path, so it must prove the client-supplied provider is plausible
  // for the caller's axis before starting a round-trip. Here the provider is
  // derived exclusively from the caller's OWN `user_sso_identities` row below,
  // i.e. from a binding /link/start (or the login path) already axis-checked
  // when it was created — there is no attacker-controlled parameter for an
  // axis check to defend against, and re-deriving the caller's own axis could
  // only ever reject a link the caller legitimately holds.
  //
  // INVARIANT: if this route ever grows a `providerId` (or org/partner) input,
  // it MUST regain /link/start's `inPool` check in the same change.
  const [identity] = await db
    .select({ providerId: userSsoIdentities.providerId })
    .from(userSsoIdentities)
    .where(eq(userSsoIdentities.userId, auth.user.id))
    .orderBy(userSsoIdentities.createdAt, userSsoIdentities.id)
    .limit(1);
  if (!identity) {
    return c.json({ error: 'No linked SSO identity' }, 404);
  }

  const [provider] = await db
    .select()
    .from(ssoProviders)
    .where(eq(ssoProviders.id, identity.providerId))
    .limit(1);
  if (!provider || provider.status === 'inactive') {
    return c.json({ error: 'Provider not found' }, 404);
  }
  if (provider.type !== 'oidc') {
    return c.json({ error: 'Only OIDC re-authentication is currently supported' }, 400);
  }

  let config: OIDCConfig;
  try {
    config = getOIDCConfig(provider);
  } catch (err) {
    console.warn(`[sso] provider ${provider.id} has an invalid configuration:`, err);
    return c.json({ error: 'SSO provider configuration is invalid' }, 400);
  }

  const initiatorEpochs = await getUserEpochs(auth.user.id);
  const initiatingSid = auth.token?.sid;
  if (!initiatorEpochs || !initiatingSid) {
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }

  const pkce = generatePKCEChallenge();
  const state = generateState();
  const nonce = generateNonce();

  // sso_sessions is system-scope-only under RLS: this insert must not run in
  // the authenticated request's org/partner-scoped context. Mirrors
  // /link/start's insert (see the comment there for the full rationale).
  await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () =>
      db.insert(ssoSessions).values({
        providerId: provider.id,
        state,
        nonce,
        codeVerifier: pkce.codeVerifier,
        redirectUrl: '/settings/profile',
        reauthUserId: auth.user.id,
        providerVersion: provider.configVersion,
        initiatingAuthEpoch: initiatorEpochs.authEpoch,
        initiatingMfaEpoch: initiatorEpochs.mfaEpoch,
        initiatingSessionId: initiatingSid,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000)
      })
    )
  );

  const authUrl = buildAuthorizationUrl({
    config,
    state,
    nonce,
    redirectUri: buildSsoStartCallbackUri(provider),
    pkce,
    // Force a real re-authentication. max_age=0 is the load-bearing half:
    // prompt=login alone is advisory and several IdPs honour it inconsistently.
    prompt: 'login',
    maxAge: 0,
  });

  const stateCookie = buildSsoStateCookie(state);
  if (!stateCookie) {
    return c.json({ error: 'SSO login binding secret is not configured on this instance' }, 500);
  }
  c.header('Set-Cookie', stateCookie, { append: true });

  writeRouteAudit(c, {
    orgId: provider.orgId,
    partnerId: provider.partnerId,
    action: 'sso.reauth.started',
    resourceType: 'sso_provider',
    resourceId: provider.id,
    resourceName: provider.name,
    details: { partnerId: provider.partnerId, userId: auth.user.id }
  });

  return c.json({ authUrl });
});

// ============================================
// SSO Login Flow (Public)
// ============================================

const partnerIdParamSchema = z.object({ partnerId: z.string().guid() });

// Design spec (#2183, "Security & error handling"): "login rate limits
// (per-IP and per-IP+identity) apply to the new entry point." There's no
// user identity at this pre-auth entry point, so the partnerId being
// targeted stands in for "identity" — same shape as the password-login
// per-(IP,email) bucket in routes/auth/login.ts.
const PARTNER_SSO_LOGIN_RATE_LIMIT = { limit: 10, windowSeconds: 5 * 60 };

// Org-axis initiation gets the same per-(IP, target) bucket (#2195 — it
// previously had none at all).
const ORG_SSO_LOGIN_RATE_LIMIT = { limit: 10, windowSeconds: 5 * 60 };

// Pure-IP bucket SHARED by both SSO initiation routes, mirroring password
// login's `login:ip:` bucket (#2195): without it, one IP can rotate through
// partnerIds/orgIds to dodge the per-target buckets while farming state
// cookies / sso_sessions rows.
const SSO_LOGIN_IP_RATE_LIMIT = { limit: 30, windowSeconds: 5 * 60 };

// Initiate partner-axis SSO login (#2183) — the MSP's own technician login.
// Public route: all DB access MUST run under system context (no request scope
// exists yet; bare `db` silently returns 0 rows under RLS). Mounted ABOVE
// `/login/:orgId` so the literal `partner` path segment is never parsed as
// an orgId (Hono would also disambiguate correctly by segment count, but
// ordering here documents the intent).
ssoRoutes.get('/login/partner/:partnerId', zValidator('param', partnerIdParamSchema), async (c) => {
  const { partnerId } = c.req.valid('param');
  const redirectUrl = normalizeRedirectPath(c.req.query('redirect'));

  const ip = getClientIP(c);
  const redis = getRedis();
  const ipRateCheck = await rateLimiter(
    redis,
    `sso:login:ip:${rateLimitIpKey(ip)}`,
    SSO_LOGIN_IP_RATE_LIMIT.limit,
    SSO_LOGIN_IP_RATE_LIMIT.windowSeconds
  );
  if (!ipRateCheck.allowed) {
    return c.json({
      error: 'Too many login attempts. Please try again later.',
      retryAfter: Math.ceil((ipRateCheck.resetAt.getTime() - Date.now()) / 1000)
    }, 429);
  }
  const rateCheck = await rateLimiter(
    redis,
    `sso:login:partner:${rateLimitIpKey(ip)}:${partnerId}`,
    PARTNER_SSO_LOGIN_RATE_LIMIT.limit,
    PARTNER_SSO_LOGIN_RATE_LIMIT.windowSeconds
  );
  if (!rateCheck.allowed) {
    return c.json({
      error: 'Too many login attempts. Please try again later.',
      retryAfter: Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000)
    }, 429);
  }

  // Deterministic pick when several providers are active: oldest first, id as
  // tiebreak — the same order every SSO-discovery surface uses (login-context,
  // /check/:orgId, /login/:orgId), so they always describe the same provider.
  const [provider] = await withSystemDbAccessContext(async () =>
    db
      .select()
      .from(ssoProviders)
      .where(and(
        eq(ssoProviders.partnerId, partnerId),
        eq(ssoProviders.status, 'active')
      ))
      .orderBy(ssoProviders.createdAt, ssoProviders.id)
      .limit(1)
  );

  if (!provider) {
    return c.json({ error: 'No active SSO provider for this partner' }, 404);
  }

  if (provider.type !== 'oidc') {
    return c.json({ error: 'Only OIDC login is currently supported' }, 400);
  }

  let config: OIDCConfig;
  try {
    config = getOIDCConfig(provider);
  } catch (err) {
    console.warn(`[sso] provider ${provider.id} has an invalid configuration:`, err);
    return c.json({ error: 'SSO provider configuration is invalid' }, 400);
  }
  const pkce = generatePKCEChallenge();
  const state = generateState();
  const nonce = generateNonce();
  const browserTransition = await captureSsoBrowserTransition(c);
  if ('response' in browserTransition) return browserTransition.response;

  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await withSystemDbAccessContext(async () =>
    db.insert(ssoSessions).values({
      providerId: provider.id,
      state,
      nonce,
      codeVerifier: pkce.codeVerifier,
      redirectUrl,
      // SR2-11: snapshot the generation this session was created under.
      providerVersion: provider.configVersion,
      browserTransitionId: browserTransition.transitionId,
      browserGeneration: browserTransition.generation,
      expiresAt
    })
  );

  const authUrl = buildAuthorizationUrl({
    config,
    state,
    nonce,
    redirectUri: buildSsoStartCallbackUri(provider),
    pkce
  });

  const stateCookie = buildSsoStateCookie(state);
  if (!stateCookie) {
    return c.json({ error: 'SSO login binding secret is not configured on this instance' }, 500);
  }
  c.header('Set-Cookie', stateCookie, { append: true });

  return c.redirect(authUrl);
});

// Initiate SSO login (org axis). Public pre-auth route: the provider read and
// the session insert MUST run under system DB context — under breeze_app's
// FORCED RLS with no request scope, a bare `db` read silently matches 0 rows,
// which made this route 404 for EVERY org in production-shaped deployments
// (#2195; same class as the callback reads fixed in #2194).
ssoRoutes.get('/login/:orgId', zValidator('param', orgIdParamSchema), async (c) => {
  const { orgId } = c.req.valid('param');
  const redirectUrl = normalizeRedirectPath(c.req.query('redirect'));

  // Same two-bucket shape as password login and the partner entry route
  // (#2195 — this route previously had no rate limit at all).
  const ip = getClientIP(c);
  const redis = getRedis();
  const ipRateCheck = await rateLimiter(
    redis,
    `sso:login:ip:${rateLimitIpKey(ip)}`,
    SSO_LOGIN_IP_RATE_LIMIT.limit,
    SSO_LOGIN_IP_RATE_LIMIT.windowSeconds
  );
  if (!ipRateCheck.allowed) {
    return c.json({
      error: 'Too many login attempts. Please try again later.',
      retryAfter: Math.ceil((ipRateCheck.resetAt.getTime() - Date.now()) / 1000)
    }, 429);
  }
  const rateCheck = await rateLimiter(
    redis,
    `sso:login:org:${rateLimitIpKey(ip)}:${orgId}`,
    ORG_SSO_LOGIN_RATE_LIMIT.limit,
    ORG_SSO_LOGIN_RATE_LIMIT.windowSeconds
  );
  if (!rateCheck.allowed) {
    return c.json({
      error: 'Too many login attempts. Please try again later.',
      retryAfter: Math.ceil((rateCheck.resetAt.getTime() - Date.now()) / 1000)
    }, 429);
  }

  const [provider] = await withSystemDbAccessContext(async () =>
    db
      .select()
      .from(ssoProviders)
      .where(and(
        eq(ssoProviders.orgId, orgId),
        eq(ssoProviders.status, 'active')
      ))
      .orderBy(ssoProviders.createdAt, ssoProviders.id)
      .limit(1)
  );

  // A Breeze-managed org (the holding org, a partner's Quick Support org) is
  // never an SSO sign-in target, even through a provider created there before
  // provider setup on those orgs was refused. Same answer as "no provider", so
  // the response does not tell an unauthenticated caller the org's type.
  if (!provider || await managedOrgRefusal(orgId)) {
    return c.json({ error: 'No active SSO provider for this organization' }, 404);
  }

  if (provider.type !== 'oidc') {
    return c.json({ error: 'Only OIDC login is currently supported' }, 400);
  }

  let config: OIDCConfig;
  try {
    config = getOIDCConfig(provider);
  } catch (err) {
    console.warn(`[sso] provider ${provider.id} has an invalid configuration:`, err);
    return c.json({ error: 'SSO provider configuration is invalid' }, 400);
  }

  // Generate PKCE challenge
  const pkce = generatePKCEChallenge();
  const state = generateState();
  const nonce = generateNonce();
  const browserTransition = await captureSsoBrowserTransition(c);
  if ('response' in browserTransition) return browserTransition.response;

  // Store session for callback verification
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
  await withSystemDbAccessContext(async () =>
    db.insert(ssoSessions).values({
      providerId: provider.id,
      state,
      nonce,
      codeVerifier: pkce.codeVerifier,
      redirectUrl,
      // SR2-11: snapshot the generation this session was created under.
      providerVersion: provider.configVersion,
      browserTransitionId: browserTransition.transitionId,
      browserGeneration: browserTransition.generation,
      expiresAt
    })
  );

  // Build callback URL: the provider's own address, or the shared one while
  // the provider is still recorded as using it.
  const callbackUri = buildSsoStartCallbackUri(provider);

  // Build authorization URL
  const authUrl = buildAuthorizationUrl({
    config,
    state,
    nonce,
    redirectUri: callbackUri,
    pkce
  });

  // Bind the flow to this browser: set a signed, HttpOnly, SameSite=Lax cookie
  // carrying the HMAC of `state`, scoped to the callback path. The callback
  // requires this cookie to match the URL `state` before consuming the session,
  // which blocks login-CSRF / forced-login.
  const stateCookie = buildSsoStateCookie(state);
  if (!stateCookie) {
    // Fail closed: without the signing secret we cannot bind the browser, so we
    // must not start a flow that the callback would be unable to validate.
    return c.json({ error: 'SSO login binding secret is not configured on this instance' }, 500);
  }
  c.header('Set-Cookie', stateCookie, { append: true });

  return c.redirect(authUrl);
});

// SSO callback. `/callback/:providerId` is a provider's own address and
// completes only sign-ins started with that provider; `/callback` is the shared
// address, kept for providers still recorded as using it
// (services/ssoCallbackAddress.ts).
const callbackProviderIdSchema = z.string().guid();

ssoRoutes.get('/callback', (c) => handleSsoCallback(c, null));

ssoRoutes.get('/callback/:providerId', (c) => {
  if (deviceMoveStepUp.isState(c.req.query('state'))) {
    return deviceMoveStepUp.handleCallback(c, c.req.param('providerId'));
  }
  const parsed = callbackProviderIdSchema.safeParse(c.req.param('providerId'));
  if (!parsed.success) {
    c.header('Set-Cookie', buildClearSsoStateCookie(), { append: true });
    return c.redirect('/login?error=invalid_callback');
  }
  return handleSsoCallback(c, parsed.data);
});

/**
 * Test sign-in from the provider settings page: exchange the code at the
 * provider's own address and verify the ID token, then report the outcome.
 * Never signs anyone in, links an account, or reads user info.
 */
async function completeSsoCallbackTest(
  c: Context,
  input: Readonly<{
    provider: typeof ssoProviders.$inferSelect;
    session: typeof ssoSessions.$inferSelect;
    code: string;
    redirectUri: string;
  }>,
): Promise<Response> {
  const { provider, session } = input;
  const report = (result: 'success' | 'failure', reason?: string) => {
    writeRouteAudit(c, {
      orgId: provider.orgId,
      partnerId: provider.partnerId,
      action: 'sso.provider.callback_test',
      resourceType: 'sso_provider',
      resourceId: provider.id,
      resourceName: provider.name,
      result,
      details: {
        partnerId: provider.partnerId,
        userId: session.testUserId,
        ...(reason ? { reason } : {}),
      },
    });
    return c.redirect(`/settings/sso?ssoCallbackTest=${result === 'success' ? 'passed' : 'failed'}`);
  };

  if (session.providerVersion === null || session.providerVersion !== provider.configVersion) {
    return report('failure', 'config_changed');
  }
  try {
    const config = getOIDCConfig(provider);
    const tokens = await exchangeCodeForTokens({
      config,
      code: input.code,
      redirectUri: input.redirectUri,
      codeVerifier: session.codeVerifier || undefined,
    });
    if (!tokens.id_token) return report('failure', 'no_id_token');
    if (!config.jwksUrl) return report('failure', 'provider_unverified');
    await verifyIdTokenSignature(tokens.id_token, config, session.nonce, { mode: 'test' });
    return report('success');
  } catch (error) {
    // Duck-typed like the callback's own verify catch: the coarse failureKind
    // set by verifyIdTokenSignature, never the error text.
    const thrownKind = (error as { failureKind?: unknown } | null)?.failureKind;
    const kind = typeof thrownKind === 'string' && ID_TOKEN_FAILURE_KINDS.has(thrownKind)
      ? `id_token_${thrownKind}`
      : 'exchange_failed';
    console.warn(`[sso/callback] test sign-in failed for provider ${provider.id} (${kind}):`, error);
    return report('failure', kind);
  }
}

async function handleSsoCallback(c: Context, routeProviderId: string | null): Promise<Response> {
  if (deviceMoveStepUp.isState(c.req.query('state'))) {
    return deviceMoveStepUp.handleCallback(c, routeProviderId);
  }
  const code = c.req.query('code');
  const state = c.req.query('state');
  const error = c.req.query('error');
  const errorDescription = c.req.query('error_description');

  // Always clear the binding cookie on the way out, regardless of outcome.
  const clearStateCookie = () => {
    c.header('Set-Cookie', buildClearSsoStateCookie(), { append: true });
  };

  if (error) {
    clearStateCookie();
    return c.redirect(`/login?error=sso_error&message=${encodeURIComponent(errorDescription || error)}`);
  }

  if (!code || !state) {
    clearStateCookie();
    return c.redirect('/login?error=invalid_callback');
  }

  // Browser-binding check: require the signed cookie set at /login to be present
  // and match the URL `state` (constant-time) BEFORE we consume the session.
  // A forced-login replay carries a `state` the attacker obtained from their own
  // /sso/login run, but the victim's browser holds no HMAC cookie bound to it and the
  // attacker cannot mint one without the server-side secret. SameSite=Lax permits the
  // legitimate IdP's cross-site top-level redirect; it is not what blocks the replay.
  if (!isValidSsoStateCookie(state, c.req.header('cookie'))) {
    console.warn('[sso/callback] Missing or invalid login-binding cookie');
    clearStateCookie();
    return c.redirect('/login?error=invalid_callback');
  }

  let callbackClaim: Awaited<ReturnType<typeof claimSsoCallbackIssuance>>;
  try {
    callbackClaim = await claimSsoCallbackIssuance(state);
  } catch (claimError) {
    if (!(claimError instanceof AuthBindingUnavailableError)
      && !(claimError instanceof AuthIssuanceConflictError)
      && !(claimError instanceof AuthIssuanceCapabilityError)
      && !(claimError instanceof SsoCallbackStateUnavailableError)) throw claimError;
    clearStateCookie();
    return c.redirect('/login?error=session_expired');
  }
  if (!callbackClaim) {
    clearStateCookie();
    return c.redirect('/login?error=session_expired');
  }
  const session = callbackClaim.session;
  let loginCapability = callbackClaim.kind === 'login'
    ? callbackClaim.capability
    : undefined;
  const abandonLoginClaim = async () => {
    if (!loginCapability) return;
    await cancelAuthIssuance(loginCapability).catch(() => undefined);
    loginCapability = undefined;
  };

  try {

  // Get provider. System context required: the callback is unauthenticated
  // (no request scope exists yet), so a bare `db` read here silently 0-rows
  // under RLS — the same class of bug as the other pre-auth reads in this
  // handler (session claim, membership resolution, etc), all of which are
  // already wrapped. Without this wrap the callback 404s to
  // provider_not_found for EVERY SSO login, org-axis or partner-axis alike
  // (#2183 real-DB e2e test caught this — see ssoPartnerLogin.integration.test.ts).
  const [provider] = await withSystemDbAccessContext(async () =>
    db
      .select()
      .from(ssoProviders)
      .where(eq(ssoProviders.id, session.providerId))
      .limit(1)
  );

  if (!provider) {
    clearStateCookie();
    return c.redirect('/login?error=provider_not_found');
  }

  // A provider is bound to exactly one axis (DB CHECK: org_id XOR partner_id):
  // org-axis sessions come from /login/:orgId, partner-axis from
  // /login/partner/:partnerId (#2183). Fail closed only if NEITHER axis is set
  // (should be impossible). `providerOrgId` stays the org-axis handle; the
  // partner branch below keys off `provider.partnerId` instead.
  const providerOrgId = provider.orgId;
  if (!providerOrgId && !provider.partnerId) {
    clearStateCookie();
    return c.redirect('/login?error=provider_not_found');
  }

  // SR2-11: reject a transaction whose provider is no longer usable for THIS
  // mode, or whose snapshot no longer matches the provider's live generation.
  // Runs BEFORE any default-role/ceiling work below — a stale or disabled
  // transaction must never reach JIT logic at all.
  const callbackMode: SsoCallbackMode = session.testUserId
    ? 'test'
    : session.reauthUserId ? 'reauth' : session.linkUserId ? 'link' : 'login';

  // Refusals that run before the code is sent to any token endpoint and before
  // any account is linked.
  const refuseCallback = (phase: 'callback_address' | 'response_issuer', reason?: string) => {
    writeRouteAudit(c, {
      orgId: provider.orgId,
      partnerId: provider.partnerId,
      action: 'sso.callback.rejected',
      resourceType: 'sso_provider',
      resourceId: provider.id,
      resourceName: provider.name,
      result: 'denied',
      details: {
        mode: callbackMode,
        phase,
        ...(reason ? { reason } : {}),
        routeProviderId,
        partnerId: provider.partnerId,
      },
    });
    clearStateCookie();
    if (callbackMode === 'login') return c.redirect('/login?error=invalid_callback');
    if (callbackMode === 'test') return c.redirect('/settings/sso?ssoCallbackTest=failed');
    const param = callbackMode === 'reauth' ? 'ssoReauthError' : 'ssoLinkError';
    return c.redirect(`/settings/profile?${param}=invalid_callback`);
  };

  // A provider's own address completes only sign-ins started with that
  // provider; the shared address only providers still recorded as using it,
  // and none once the deployment's cutoff has passed.
  const address = checkSsoCallbackAddress({
    routeProviderId,
    sessionProviderId: session.providerId,
    providerMode: providerRedirectUriMode(provider),
    isTest: callbackMode === 'test',
    now: new Date(),
    cutoff: readSharedCallbackCutoff(),
  });
  if (!address.ok) {
    console.warn(`[sso/callback] callback address refused (${address.reason}, mode ${callbackMode})`);
    return refuseCallback('callback_address', address.reason);
  }
  // RFC 9207: a provider that names itself in the authorization response must
  // name the provider this sign-in was started with. A repeated `iss` is
  // refused rather than guessing which one counts.
  const responseIssuers = c.req.queries('iss') ?? [];
  if (
    responseIssuers.length > 1
    || !authorizationResponseIssuerMatches(provider.issuer, responseIssuers[0])
  ) {
    console.warn(`[sso/callback] authorization response issuer does not match the provider (mode ${callbackMode})`);
    return refuseCallback('response_issuer');
  }

  // The redirect URI sent with the code must be the address the IdP returned
  // to, which is the one this sign-in was started with.
  const callbackUri = routeProviderId ? buildProviderSsoCallbackUri(provider.id) : buildSharedSsoCallbackUri();

  if (callbackMode === 'test') {
    clearStateCookie();
    return await completeSsoCallbackTest(c, { provider, session, code, redirectUri: callbackUri });
  }

  const generation = checkSsoProviderAuthority(provider, {
    providerVersion: session.providerVersion,
    mode: callbackMode,
  });
  if (!generation.ok) {
    writeRouteAudit(c, {
      orgId: provider.orgId,
      partnerId: provider.partnerId,
      action: 'sso.callback.rejected',
      resourceType: 'sso_provider',
      resourceId: provider.id,
      resourceName: provider.name,
      result: 'denied',
      details: {
        mode: callbackMode,
        phase: 'provider_generation',
        reason: generation.reason,
        partnerId: provider.partnerId,
        sessionVersion: session.providerVersion,
        providerVersion: provider.configVersion,
      },
    });
    clearStateCookie();
    // Discriminate on `login`, not on `link`. Both non-login modes belong to an
    // ALREADY-AUTHENTICATED user sitting on /settings/profile; a `callbackMode
    // === 'link'` test drops reauth into the login branch and dumps a signed-in
    // user on /login with SSO-LOGIN copy, where the profile page's error handler
    // never runs. This branch is live for reauth: `config_version` bumps on any
    // provider edit — and this same feature ships the trustsIdpMfa toggle, which
    // makes such edits more frequent — so a bump inside the 10-minute state TTL
    // reaches here.
    const staleOrDisabled =
      generation.reason === 'provider_inactive' || generation.reason === 'provider_not_usable';
    if (callbackMode === 'login') {
      return c.redirect(
        staleOrDisabled ? '/login?error=sso_provider_inactive' : '/login?error=sso_config_changed',
      );
    }
    const generationErrorParam = callbackMode === 'reauth' ? 'ssoReauthError' : 'ssoLinkError';
    return c.redirect(
      staleOrDisabled
        ? `/settings/profile?${generationErrorParam}=provider_inactive`
        : `/settings/profile?${generationErrorParam}=config_changed`,
    );
  }

  // Default-role validation is axis-aware: partner-axis providers require a
  // partner-scoped role in the provider's OWN partner; org-axis providers an
  // organization-scoped role in the provider's org. NOTE: on the partner axis
  // this is config validation ONLY — v1 never APPLIES a default role at login
  // (identity-first, membership-required), so a defaultRoleId can never grant
  // access to a membershipless user.
  //
  // SR2-10 Fix 1: uses `getProviderAxisRole` (services/roleAssignment) — the
  // SAME strict resolver `validateProviderDefaultRole` (config time) and
  // `revalidateSsoDefaultRole` (below) use, via the shared `providerScopeContext`
  // axis helper. Keeping this one call site means config time, this pre-check,
  // and the JIT ceiling can never resolve a defaultRoleId differently again.
  let validatedDefaultRoleId: string | null = null;
  if (provider.defaultRoleId) {
    const defaultRoleScope = providerScopeContext(provider);
    const defaultRole = defaultRoleScope
      ? await withSystemDbAccessContext(() => getProviderAxisRole(provider.defaultRoleId!, defaultRoleScope))
      : null;

    if (!defaultRole) {
      clearStateCookie();
      return c.redirect('/login?error=invalid_provider_configuration');
    }

    validatedDefaultRoleId = defaultRole.id;
  }

    const config = getOIDCConfig(provider);

    // Exchange code for tokens
    const tokens = await exchangeCodeForTokens({
      config,
      code,
      redirectUri: callbackUri,
      codeVerifier: session.codeVerifier || undefined
    });

    // SSO is an account-takeover-critical entry point, so the id_token MUST be
    // cryptographically verified and the identity used for account linking must
    // be bound to that verified token — never the old unsigned claim-decode
    // path.
    //
    // 1) An id_token is required, and a JWKS URL is required to verify it. The
    //    previous code fell back to decode-only (NO signature check) when
    //    `jwksUrl` was null — accepting an attacker-crafted/`alg:none` token.
    //    We now refuse rather than accept an unverifiable token; a provider
    //    whose discovery/jwks_uri is missing must be fixed to re-enable SSO.
    if (!tokens.id_token) {
      clearStateCookie();
      return c.redirect('/login?error=sso_no_id_token');
    }
    if (!config.jwksUrl) {
      clearStateCookie();
      return c.redirect('/login?error=sso_provider_unverified');
    }
    // #8862: re-auth sends `max_age=0`, and Microsoft Entra answers that with
    // an id_token whose `exp` is already in the past on arrival (iat backdated
    // ~5 min, exp a few seconds after auth_time). Re-auth verification alone
    // takes a bounded clock tolerance; freshness is still enforced below by
    // assertFreshIdpAuthentication (auth_time, ±120s) and the single-use
    // nonce. Login and link verification stay strict.
    let idClaims: Awaited<ReturnType<typeof verifyIdTokenSignature>>;
    try {
      idClaims = await verifyIdTokenSignature(
        tokens.id_token,
        config,
        session.nonce,
        callbackMode === 'reauth'
          ? { clockToleranceSeconds: REAUTH_ID_TOKEN_CLOCK_TOLERANCE_SECONDS, mode: callbackMode }
          : { mode: callbackMode },
      );
    } catch (verifyError) {
      // Login keeps its existing path: the shared catch below logs, reports to
      // Sentry, and sends the browser to /login.
      if (callbackMode === 'login') throw verifyError;

      // Re-auth and link belong to an ALREADY-SIGNED-IN user on
      // /settings/profile. Sending them to /login abandons the enrollment or
      // link they were in the middle of, so keep them on the profile page with
      // a typed reason (same discrimination as the email_unverified branch).
      // The verifier has already logged the claim diagnostics; the URL gets
      // only the coarse code, never the error text.
      // `failureKind` (set by verifyIdTokenSignature) separates an IdP clock
      // quirk from a misconfigured provider, an unreachable JWKS, a bad
      // signature, and a nonce mismatch (a replay/injection signal) in the
      // durable audit trail. Whitelisted so nothing else reaches the row.
      const thrownKind = (verifyError as { failureKind?: unknown } | null)?.failureKind;
      const failureKind = typeof thrownKind === 'string' && ID_TOKEN_FAILURE_KINDS.has(thrownKind)
        ? thrownKind
        : 'unknown';
      console.error(
        `SSO callback ${callbackMode} id_token verification failed (${failureKind}, provider ${provider.id}):`,
        verifyError,
      );
      captureException(verifyError, c);
      writeRouteAudit(c, {
        orgId: provider.orgId,
        partnerId: provider.partnerId,
        action: callbackMode === 'reauth' ? 'sso.reauth.rejected' : 'sso.identity.link_rejected',
        resourceType: 'sso_provider',
        resourceId: provider.id,
        resourceName: provider.name,
        result: 'denied',
        details: {
          mode: callbackMode,
          reason: 'idp_verify_failed',
          failureKind,
          partnerId: provider.partnerId,
          userId: callbackMode === 'reauth' ? session.reauthUserId : session.linkUserId,
        },
      });
      clearStateCookie();
      return c.redirect(
        callbackMode === 'reauth'
          ? '/settings/profile?ssoReauthError=idp_verify_failed'
          : '/settings/profile?ssoLinkError=idp_verify_failed',
      );
    }

    // Get user info (display attributes). Bind it to the signed token: per OIDC
    // Core §5.3.2 the userinfo `sub` MUST equal the id_token `sub`; otherwise
    // the userinfo response describes a different subject than the one we
    // cryptographically verified, which is exactly the substitution the
    // userinfo-only linking allowed.
    const userInfo = await getUserInfo(config, tokens.access_token);
    const userInfoSub = (userInfo as { sub?: unknown }).sub;
    if (idClaims.sub && typeof userInfoSub === 'string' && userInfoSub !== idClaims.sub) {
      clearStateCookie();
      return c.redirect('/login?error=sso_subject_mismatch');
    }

    // Map attributes
    const mapping = (provider.attributeMapping as any) || { email: 'email', name: 'name' };
    const attrs = mapUserAttributes(userInfo, mapping);

    // Identity (email) for account lookup/provisioning is taken from the
    // signature-verified id_token when present, not the raw userinfo body, so
    // the linked account is bound to the verified assertion. userinfo is still
    // used for display name. (If the id_token omits email — some IdPs only
    // return it from userinfo — we fall back to the userinfo email, which is
    // still bound to the verified subject via the `sub` check above.)
    if (idClaims.email) {
      attrs.email = String(idClaims.email).toLowerCase();
    }

    // ── SR2-12: verified identity claims ─────────────────────────────────────
    // The `email_verified` decision must ride the SAME source that supplied the
    // final email. Previously it was read ONLY from the id_token and ONLY when
    // the id_token carried an email — so an IdP that omits `email` from the
    // id_token had its userinfo email accepted with the userinfo
    // `email_verified` NEVER read (OIDCUserInfo.email_verified had zero
    // readers). That unverified email then drove the domain check, the
    // auto-link, and JIT.
    // …and it must be bound to the address we ACTUALLY use. On the userinfo path
    // `attrs.email` comes from mapUserAttributes(userInfo, mapping) with an
    // ADMIN-SET mapping key — which may be `upn` / `preferred_username` / … —
    // while userinfo's `email_verified` attests userinfo.`email`. Trusting the
    // claim across that gap would let attributeMapping.email='preferred_username'
    // launder an unattested address behind email_verified:true. So on the
    // userinfo path the claim only counts when it demonstrably describes the same
    // address; otherwise it is 'absent' and falls into the domain-ownership gate.
    const usingIdTokenEmail = Boolean(idClaims.email);
    const userInfoRecord = userInfo as unknown as Record<string, unknown>;
    const userInfoEmail =
      typeof userInfoRecord.email === 'string' ? userInfoRecord.email.toLowerCase() : null;
    const mappedKeyIsEmail = (mapping?.email ?? 'email') === 'email';
    const claimDescribesMappedEmail =
      mappedKeyIsEmail || (userInfoEmail !== null && userInfoEmail === attrs.email.toLowerCase());

    const emailVerifiedClaim: EmailVerifiedClaim = usingIdTokenEmail
      ? readEmailVerifiedClaim(idClaims as unknown as Record<string, unknown>)
      : claimDescribesMappedEmail
        ? readEmailVerifiedClaim(userInfoRecord)
        : 'absent';

    // Explicit false is ALWAYS fatal, on both axes, on every path (including an
    // already-linked identity): the IdP is affirmatively telling us the mailbox
    // is not proven.
    if (emailVerifiedClaim === 'false') {
      writeRouteAudit(c, {
        orgId: provider.orgId,
        partnerId: provider.partnerId,
        action: 'sso.callback.rejected',
        resourceType: 'sso_provider',
        resourceId: provider.id,
        resourceName: provider.name,
        result: 'denied',
        details: {
          mode: callbackMode,
          phase: 'email_verification',
          reason: 'email_verified_false',
          claimSource: idClaims.email ? 'id_token' : 'userinfo',
          partnerId: provider.partnerId,
        },
      });
      clearStateCookie();
      // Discriminate on `login`, same reasoning as the provider-generation
      // rejection above: reauth is an authenticated user on /settings/profile,
      // not a login attempt, and must not be bounced to /login.
      if (callbackMode === 'login') {
        return c.redirect('/login?error=sso_email_unverified');
      }
      return c.redirect(
        callbackMode === 'reauth'
          ? '/settings/profile?ssoReauthError=email_unverified'
          : '/settings/profile?ssoLinkError=email_unverified',
      );
    }

    // Check allowed domains. An address whose mailbox domain cannot be parsed is
    // REJECTED, not waved through: the old `if (emailDomain && …)` skipped the
    // whole gate for such an address, which is exactly backwards for an allowlist.
    if (provider.allowedDomains) {
      const domains = provider.allowedDomains.split(',').map(d => d.trim().toLowerCase());
      const emailDomain = emailDomainOf(attrs.email);
      if (!emailDomain || !domains.includes(emailDomain)) {
        clearStateCookie();
        return c.redirect('/login?error=domain_not_allowed');
      }
    }

    // ── Identity resolution (identity-first + safe JIT link) ──────────────────
    // The authoritative key is the (provider, external subject) pair recorded in
    // user_sso_identities — NOT the global-unique email. Once a user is linked to
    // a provider, only that provider asserting that exact `sub` can authenticate
    // as them; a different (or re-pointed, attacker-controlled) IdP cannot
    // impersonate them by asserting their email. Pre-auth lookups run under
    // system scope (RLS would otherwise deny before the request scope is set).
    const externalSub = idClaims.sub;
    if (typeof externalSub !== 'string' || externalSub.length === 0) {
      clearStateCookie();
      return c.redirect('/login?error=sso_no_subject');
    }

    // #4018 reauth mode: an already-authenticated, PASSWORDLESS user proving
    // identity through a fresh IdP round-trip so they can enroll a first MFA
    // factor or (#4045) manage one they already hold. Mints NO tokens, creates
    // NO users, links NO identities — its only output is a single-use step-up
    // grant.
    if (session.reauthUserId) {
      const reauthUserId = session.reauthUserId;

      // The IdP must have ACTUALLY re-authenticated for THIS transaction.
      // Bounded from the session's own created_at, not from now: an auth_time
      // that predates the user's click is a cached session, however recent it
      // looks. Fails closed on a missing auth_time.
      //
      // created_at is an offsetless `timestamp`; Drizzle decodes it as UTC,
      // so its epoch is directly comparable with auth_time on any host.
      const freshness = assertFreshIdpAuthentication(
        idClaims,
        session.createdAt.getTime(),
      );
      if (!freshness.ok) {
        writeRouteAudit(c, {
          orgId: provider.orgId,
          partnerId: provider.partnerId,
          action: 'sso.reauth.rejected',
          resourceType: 'sso_provider',
          resourceId: provider.id,
          resourceName: provider.name,
          result: 'denied',
          details: { mode: 'reauth', reason: freshness.reason, userId: reauthUserId }
        });
        clearStateCookie();
        return c.redirect('/settings/profile?ssoReauthError=reauth_not_fresh');
      }

      // NOTE on the shape: every variant carries an explicit `ok` literal
      // rather than relying on `'ok' in outcome`. TS normalizes a union of
      // object literals by adding the missing members back as optional
      // `undefined`, which makes an `in` check narrow NOTHING here — the
      // success payload would silently degrade to `number | undefined` and the
      // grant would be minted with undefined epochs.
      const outcome = await withSystemDbAccessContext(async () => {
        const binding = await validateSessionBinding(session, provider, reauthUserId);
        if (!binding.ok) {
          return { ok: false as const, error: 'session_invalid' as const, auditReason: binding.reason };
        }

        // STRICTER than link mode's email comparison: the asserted (provider,
        // sub) must ALREADY be this user's identity. An IdP where users can
        // change their own email would otherwise let one user re-auth as
        // another by matching an address.
        const [identity] = await db
          .select({ userId: userSsoIdentities.userId })
          .from(userSsoIdentities)
          .where(and(
            eq(userSsoIdentities.providerId, provider.id),
            eq(userSsoIdentities.externalId, externalSub)
          ))
          .limit(1);
        if (!identity || identity.userId !== reauthUserId) {
          return { ok: false as const, error: 'identity_mismatch' as const };
        }

        // Belt-and-braces: the account must still be passwordless. A password
        // set between /reauth/start and here means the ordinary step-up applies.
        if (binding.user.passwordHash != null) {
          return { ok: false as const, error: 'password_set' as const };
        }

        // #4045: the grant's PURPOSE follows the account's factor state, via
        // the SAME predicate both redemption sites use to pick the purpose they
        // accept (resolveEnrollmentStepUp takes enroll_first_factor only from
        // an unprotected account and, #7369, sso_reauth_manage_factor only from
        // a protected one; resolveFactorManagementStepUp refuses an unprotected
        // one), so the three can never drift apart. An account with no factor
        // can only enroll one; an account holding one gets a grant that stands
        // in for the PASSWORD leg of factor management — adding, rotating or
        // removing a factor, each still gated on its existing-factor proof —
        // and nothing else. Deciding here rather than at /reauth/start is safe because the
        // grant is bound to the INITIATING epochs: a factor added or removed in
        // between bumps mfa_epoch and kills the grant whichever purpose it got.
        //
        // userIsMfaProtected THROWS rather than guess when it cannot read the
        // row. Contained here: left to the callback's generic catch it would
        // put its internal message (with the user id) into a /login URL and
        // drop an already-signed-in user off the profile page. Fail closed
        // like a mint failure — no grant, profile-page error, audited.
        let accountIsProtected: boolean;
        try {
          accountIsProtected = await userIsMfaProtected(reauthUserId);
        } catch (err) {
          console.error(`[sso] reauth protection probe failed for user ${reauthUserId}:`, err);
          return { ok: false as const, error: 'reauth_unavailable' as const, auditReason: 'protection_probe_failed' };
        }
        const operation = accountIsProtected
          ? 'sso_reauth_manage_factor' as const
          : 'enroll_first_factor' as const;

        // Taken from the binding result, NOT re-read off the session row with
        // `!`. validateSessionBinding is where the null check lives (it rejects
        // `link_binding_missing` -> the public `session_invalid`), so consuming
        // its narrowed values keeps the guarantee in one place. A `session.
        // initiatingAuthEpoch!` here would compile even if that check were ever
        // moved or reordered, and would then mint a grant with an undefined
        // member — JSON.stringify drops it, bindsMatch fails forever, and the
        // user is told `Invalid credentials` after a SUCCESSFUL IdP round trip.
        return {
          ok: true as const,
          authEpoch: binding.initiating.authEpoch,
          mfaEpoch: binding.initiating.mfaEpoch,
          sid: binding.initiating.sid,
          operation,
        };
      });

      clearStateCookie();

      if (!outcome.ok) {
        writeRouteAudit(c, {
          orgId: provider.orgId,
          partnerId: provider.partnerId,
          action: 'sso.reauth.rejected',
          resourceType: 'sso_provider',
          resourceId: provider.id,
          resourceName: provider.name,
          result: 'denied',
          details: {
            // The PUBLIC code stays coarse; the precise binding reason is
            // audit-only, exactly as in link mode above.
            mode: 'reauth',
            reason: outcome.auditReason ?? outcome.error,
            userId: reauthUserId
          }
        });
        return c.redirect(`/settings/profile?ssoReauthError=${outcome.error}`);
      }

      const grantId = await mintStepUpGrant({
        userId: reauthUserId,
        operation: outcome.operation,
        authEpoch: outcome.authEpoch,
        mfaEpoch: outcome.mfaEpoch,
        sid: outcome.sid,
      });
      if (!grantId) {
        // A mint failure is an INFRASTRUCTURE outcome (Redis down, write
        // rejected), not a user decision. Without a terminal audit row it is
        // indistinguishable from the user abandoning at the IdP: the trail
        // shows `sso.reauth.started` and then nothing at all. Every other
        // terminal outcome on this road writes one; so does this.
        console.error(`[sso] reauth grant mint failed for user ${reauthUserId} (provider ${provider.id})`);
        writeRouteAudit(c, {
          orgId: provider.orgId,
          partnerId: provider.partnerId,
          action: 'sso.reauth.rejected',
          resourceType: 'sso_provider',
          resourceId: provider.id,
          resourceName: provider.name,
          result: 'denied',
          details: { mode: 'reauth', reason: 'grant_mint_failed', userId: reauthUserId, partnerId: provider.partnerId }
        });
        return c.redirect('/settings/profile?ssoReauthError=reauth_unavailable');
      }

      writeRouteAudit(c, {
        orgId: provider.orgId,
        partnerId: provider.partnerId,
        action: 'sso.reauth.completed',
        resourceType: 'sso_provider',
        resourceId: provider.id,
        resourceName: provider.name,
        details: { partnerId: provider.partnerId, userId: reauthUserId }
      });

      // Fragment, not query: never sent to the server, never in an access log.
      // Same channel the login path already uses for #ssoCode.
      return c.redirect(`/settings/profile#ssoReauthGrant=${grantId}`);
    }

    // ── Link mode (#2183 Connect SSO): this round-trip belongs to an
    // already-authenticated user connecting their identity — never a login.
    // Placed AFTER the full id_token signature/nonce verification, the atomic
    // session claim, the userinfo `sub` binding, and the allowedDomains check,
    // and BEFORE the login-path user resolution. Link mode NEVER mints tokens,
    // NEVER creates users, and NEVER touches login's identity resolution.
    if (session.linkUserId) {
      const lockedOutcome = await withLockedSsoProviderAuthority({
        providerId: provider.id,
        providerVersion: session.providerVersion,
        mode: 'link',
      }, async (tx) => {
        // SR2-11b: live re-check of the binding captured at /link/start.
        const binding = await validateSessionBinding(session, provider, session.linkUserId!);
        if (!binding.ok) {
          return { error: 'session_invalid' as const, auditReason: binding.reason };
        }
        const linkingUser = binding.user;

        // The verified assertion must be for the SAME person: the asserted
        // email must equal the linking user's email. Without this a user could
        // bind an arbitrary IdP account (or a phished consent) to their session.
        if (attrs.email.toLowerCase() !== linkingUser.email.toLowerCase()) {
          return { error: 'email_mismatch' as const };
        }

        // (provider, sub) must not already belong to someone else — a link must
        // never overwrite or hijack another user's identity.
        const [existing] = await tx
          .select({ id: userSsoIdentities.id, userId: userSsoIdentities.userId })
          .from(userSsoIdentities)
          .where(and(
            eq(userSsoIdentities.providerId, provider.id),
            eq(userSsoIdentities.externalId, externalSub)
          ))
          .limit(1);
        if (existing && existing.userId !== linkingUser.id) {
          return { error: 'identity_in_use' as const };
        }

        if (!existing) {
          await tx.insert(userSsoIdentities).values({
            userId: linkingUser.id,
            providerId: provider.id,
            externalId: externalSub,
            email: attrs.email,
            profile: userInfo,
            accessToken: encryptSecret(tokens.access_token),
            refreshToken: encryptSecret(tokens.refresh_token),
            tokenExpiresAt: tokens.expires_in
              ? new Date(Date.now() + tokens.expires_in * 1000)
              : null,
            lastLoginAt: null
          });
        }
        return { ok: true as const };
      });
      const outcome = lockedOutcome.ok
        ? lockedOutcome.value
        : {
            error: (lockedOutcome.reason === 'provider_inactive'
              || lockedOutcome.reason === 'provider_not_found'
              || lockedOutcome.reason === 'provider_not_usable'
              ? 'provider_inactive'
              : 'config_changed') as 'provider_inactive' | 'config_changed',
            auditReason: lockedOutcome.reason,
          };

      clearStateCookie();
      if ('error' in outcome) {
        writeRouteAudit(c, {
          orgId: provider.orgId,
          partnerId: provider.partnerId,
          action: 'sso.identity.link_rejected',
          resourceType: 'sso_provider',
          resourceId: provider.id,
          resourceName: provider.name,
          result: 'denied',
          details: {
            // The PUBLIC code is deliberately coarse (session_invalid). The
            // precise reason lives here only — distinguishing "suspended" from
            // "session revoked" from "removed from org" in the URL would leak
            // account state to whoever holds the browser.
            reason: (outcome as { auditReason?: string }).auditReason ?? outcome.error,
            publicCode: outcome.error,
            partnerId: provider.partnerId,
            userId: session.linkUserId,
          },
        });
        return c.redirect(`/settings/profile?ssoLinkError=${outcome.error}`);
      }
      writeRouteAudit(c, {
        orgId: provider.orgId,
        partnerId: provider.partnerId,
        action: 'sso.identity.linked',
        resourceType: 'sso_provider',
        resourceId: provider.id,
        resourceName: provider.name,
        details: { partnerId: provider.partnerId, userId: session.linkUserId }
      });
      return c.redirect('/settings/profile?ssoLinked=1');
    }

    if (!loginCapability) {
      throw new AuthIssuanceCapabilityError();
    }

    // A Breeze-managed org (the holding org, a partner's Quick Support org) is
    // never an SSO sign-in target. /login refuses it, but a sign-in started
    // before that refusal (or on an older build) still lands here, so the
    // callback refuses it too: before any identity is resolved or linked and
    // before a session is issued, for an already linked member as well as for
    // a new account.
    if (provider.orgId && await managedOrgRefusal(provider.orgId)) {
      writeRouteAudit(c, {
        orgId: provider.orgId,
        partnerId: provider.partnerId,
        action: 'sso.callback.rejected',
        resourceType: 'sso_provider',
        resourceId: provider.id,
        resourceName: provider.name,
        result: 'denied',
        details: {
          mode: 'login',
          phase: 'managed_org',
          partnerId: provider.partnerId,
        },
      });
      throw new SsoLoginFinalizationError('/login?error=invalid_provider_configuration');
    }

    const finalized = await finishAuthIssuance(loginCapability, async (tx) => {
      let provisionedRoleId: string | null = null;
      let user = await withSystemDbAccessContext(async () => {
      const [link] = await db
        .select({ userId: userSsoIdentities.userId })
        .from(userSsoIdentities)
        .where(and(
          eq(userSsoIdentities.providerId, provider.id),
          eq(userSsoIdentities.externalId, externalSub)
        ))
        .limit(1);
      if (!link) return null;
      const [linkedUser] = await db.select().from(users).where(eq(users.id, link.userId)).limit(1);
      return linkedUser ?? null;
    });

    // ── SSO domain-verification gate ──────────────────────────────────────────
    // Before JIT-linking-by-email or provisioning a NEW account, require the
    // asserted email's domain to be one the org proved it owns (DNS TXT). Blocks
    // a malicious/compromised org-admin from pointing the org at an attacker IdP
    // and claiming emails in a domain the org doesn't control. Already-linked
    // identities (resolved above by provider+sub) are intentionally exempt, so
    // turning enforcement on never locks out existing SSO users. System scope:
    // the public callback is unauthenticated.
    // Org-axis only: the DNS domain-ownership gate protects JIT link/provision
    // into an ORG. The partner axis has no JIT and its email-match is already
    // restricted to the partner's own staff pool (partnerId + orgId IS NULL)
    // below, so it doesn't consult verified org domains.
    if (!user && provider.orgId) {
      const assertedEmailDomain = emailDomainOf(attrs.email);

      // SR2-12: an ABSENT `email_verified` claim is acceptable ONLY when Breeze
      // itself has proven the domain (DNS TXT, sso_verified_domains). This is
      // the "documented and enforced equivalent guarantee" the design requires:
      // we stop taking the IdP's silence on faith and substitute our own proof.
      //
      // Reached only when the identity is being resolved BY EMAIL (auto-link) or
      // provisioned fresh (JIT) — an already-linked (provider, sub) identity is
      // deliberately exempt, so enabling this never locks out an existing user.
      //
      // ORG AXIS ONLY. sso_verified_domains.org_id is NOT NULL: there is no
      // partner-axis domain machinery, so applying this to the partner axis
      // would reject EVERY partner-axis Entra login (Entra omits the claim). The
      // partner axis is materially lower-risk — no JIT at all, and its email
      // match already clamps to (same partner, orgId IS NULL, passwordless, no
      // conflicting provider link). KNOWN GAP; follow-up is to make
      // sso_verified_domains dual-axis (PARTNER-WIDE FIRST) and then gate here.
      if (emailVerifiedClaim === 'absent') {
        const domainProven = assertedEmailDomain
          ? await withSystemDbAccessContext(() =>
              isDomainVerifiedForOrg(provider.orgId!, assertedEmailDomain),
            )
          : false;
        if (!domainProven) {
          writeRouteAudit(c, {
            orgId: provider.orgId,
            partnerId: provider.partnerId,
            action: 'sso.callback.rejected',
            resourceType: 'sso_provider',
            resourceId: provider.id,
            resourceName: provider.name,
            result: 'denied',
            details: {
              mode: callbackMode,
              phase: 'email_verification',
              reason: 'email_verified_absent_domain_unverified',
              claimSource: idClaims.email ? 'id_token' : 'userinfo',
              emailDomain: assertedEmailDomain,
              partnerId: provider.partnerId,
            },
          });
          throw new SsoLoginFinalizationError('/login?error=sso_email_unverified');
        }
      }

      const domainBlocked = await withSystemDbAccessContext(() =>
        isSsoProvisioningBlocked(provider.orgId!, assertedEmailDomain)
      );
      if (domainBlocked) {
        console.warn(
          `[sso/callback] domain verification blocked link/provision: org=${provider.orgId} provider=${provider.id} emailDomain=${assertedEmailDomain ?? 'none'}`
        );
        // Same structured audit event as every sibling callback rejection
        // (SR2-11 / SR2-12) — a console line is not an audit trail.
        writeRouteAudit(c, {
          orgId: provider.orgId,
          partnerId: provider.partnerId,
          action: 'sso.callback.rejected',
          resourceType: 'sso_provider',
          resourceId: provider.id,
          resourceName: provider.name,
          result: 'denied',
          details: {
            mode: callbackMode,
            phase: 'domain_verification',
            reason: 'sso_domain_unverified',
            emailDomain: assertedEmailDomain,
            partnerId: provider.partnerId,
          },
        });
        throw new SsoLoginFinalizationError('/login?error=sso_domain_unverified');
      }
    }

    if (!user) {
      // No link yet for this provider+sub. Try to match an existing user by the
      // verified email — but JIT-linking an SSO assertion to a pre-existing
      // account is the account-takeover surface (a malicious/misconfigured IdP
      // can assert a victim's email). Only auto-link when it is SAFE: the
      // account has no password AND no link to a DIFFERENT provider. Otherwise
      // the user must opt into SSO linking from an authenticated session.
      // Partner axis restricts the email-match to the provider's OWN staff pool
      // (partnerId match AND orgId IS NULL). This is what guarantees an
      // org-bound user (orgId set) can NEVER be resolved through a partner
      // provider — the row is filtered out at the DB layer, never matched.
      // Org-axis clamp (SR2-12 / defense in depth). The org branch previously
      // matched `eq(users.email, …)` GLOBALLY — any user in any tenant. Login
      // was still blocked one gate deeper (the org-axis mint requires an
      // organization_users row for provider.orgId, else no_org_access), so this
      // was NOT exploitable — it is debt, and it is closed here.
      //
      // Clamp on MEMBERSHIP, not on users.org_id: a legitimate multi-org user's
      // users.org_id may name a different org while they hold a valid membership
      // in the provider's org, and a naive column clamp would lock them out.
      // This subquery is exactly the population the mint gate would accept.
      const emailCondition = provider.partnerId
        ? and(
            eq(users.email, attrs.email.toLowerCase()),
            eq(users.partnerId, provider.partnerId),
            isNull(users.orgId)
          )
        : and(
            eq(users.email, attrs.email.toLowerCase()),
            inArray(
              users.id,
              db
                .select({ userId: organizationUsers.userId })
                .from(organizationUsers)
                .where(eq(organizationUsers.orgId, provider.orgId!))
            )
          );
      const [byEmail] = await withSystemDbAccessContext(async () =>
        db.select().from(users).where(emailCondition).limit(1)
      );

      if (byEmail) {
        const hasPassword = byEmail.passwordHash != null;
        // Only consulted on the passwordless path below — the ceremony entry
        // is decided by the password alone, so skip the read when it can't
        // change the outcome.
        const [otherProviderLink] = hasPassword ? [undefined] : await withSystemDbAccessContext(async () =>
          db
            .select({ id: userSsoIdentities.id })
            .from(userSsoIdentities)
            .where(and(
              eq(userSsoIdentities.userId, byEmail.id),
              ne(userSsoIdentities.providerId, provider.id)
            ))
            .limit(1)
        );
        if (hasPassword) {
          // Preserve mainline's link-on-first-login ceremony while keeping the
          // branch's guarded issuer: park the verified IdP assertion together
          // with the exact browser generation claimed by this callback. The
          // delayed password/MFA finalizer must reclaim that generation before
          // it can issue a Breeze session.
          try {
            const ipDecision = await enforceIpAllowlist(c, {
              partnerId: byEmail.partnerId,
              isPlatformAdmin: byEmail.isPlatformAdmin === true,
              actorId: byEmail.id,
              actorEmail: byEmail.email,
            });
            if (isBlocked(ipDecision)) {
              throw new SsoLoginFinalizationError('/login?error=ip_not_allowed');
            }
            const { rawToken } = await createSsoPendingLink({
              userId: byEmail.id,
              userEmail: byEmail.email,
              authEpoch: byEmail.authEpoch,
              mfaEpoch: byEmail.mfaEpoch,
              browserTransitionId: loginCapability!.transitionId,
              browserGeneration: loginCapability!.generation,
              providerId: provider.id,
              providerOrgId: provider.orgId ?? null,
              providerPartnerId: provider.partnerId ?? null,
              providerConfigVersion: provider.configVersion ?? 0,
              externalSub,
              email: attrs.email,
              name: attrs.name ?? null,
              profile: userInfo,
              encryptedAccessToken: encryptSecret(tokens.access_token),
              encryptedRefreshToken: encryptSecret(tokens.refresh_token),
              tokenExpiresAt: tokens.expires_in
                ? new Date(Date.now() + tokens.expires_in * 1000).toISOString()
                : null,
              idpMfaAsserted: idpAssertedMfa(idClaims),
              emailVerifiedClaim,
              redirectUrl: session.redirectUrl ?? null,
            });
            writeRouteAudit(c, {
              orgId: provider.orgId,
              partnerId: provider.partnerId,
              action: 'sso.link.ceremony_started',
              resourceType: 'sso_provider',
              resourceId: provider.id,
              resourceName: provider.name,
              result: 'success',
              details: {
                mode: callbackMode,
                userId: byEmail.id,
                partnerId: provider.partnerId,
              },
            });
            clearStateCookie();
            c.header('Set-Cookie', buildSsoPendingLinkCookie(rawToken), { append: true });
            throw new SsoLoginFinalizationError('/auth/connect-sso');
          } catch (error) {
            if (error instanceof SsoLoginFinalizationError) throw error;
            console.error('[sso/callback] failed to park pending link; falling back to sso_link_required:', error);
            captureException(error, c);
            throw new SsoLoginFinalizationError('/login?error=sso_link_required');
          }
        }
        if (otherProviderLink) {
          throw new SsoLoginFinalizationError('/login?error=sso_link_required');
        }
        // Safe: an SSO-only account with no conflicting credential.
        user = byEmail;
      }
    }

    // Partner axis: identity-first, NO JIT. A user was neither linked by
    // (provider, sub) nor matched to an existing passwordless staff account, so
    // there is no account to log in — the tech must be invited/provisioned out
    // of band. Never auto-provision on the partner axis.
    if (!user && provider.partnerId) {
      throw new SsoLoginFinalizationError('/login?error=invite_required');
    }

    if (!user) {
      if (!provider.autoProvision) {
        throw new SsoLoginFinalizationError('/login?error=user_not_found');
      }

      // No account is ever created on a Breeze-managed org (the holding org, a
      // partner's Quick Support org), including through a provider that was
      // set up there before provider setup on those orgs was refused, or a
      // sign-in started before that.
      if (provider.orgId && await managedOrgRefusal(provider.orgId)) {
        writeRouteAudit(c, {
          orgId: provider.orgId,
          partnerId: provider.partnerId,
          action: 'sso.callback.rejected',
          resourceType: 'sso_provider',
          resourceId: provider.id,
          resourceName: provider.name,
          result: 'denied',
          details: {
            mode: 'login',
            phase: 'managed_org',
            partnerId: provider.partnerId,
          },
        });
        throw new SsoLoginFinalizationError('/login?error=invalid_provider_configuration');
      }

      if (!validatedDefaultRoleId) {
        throw new SsoLoginFinalizationError('/login?error=default_role_required');
      }

      // SR2-10: re-validate the standing delegation against LIVE state at the
      // moment of provisioning. The config-time ceiling ran when the provider was
      // saved — possibly months ago, by an admin who has since been demoted or
      // offboarded. Fails CLOSED: no resolvable configurer ⇒ no ceiling ⇒ no
      // provisioning (a structural check would wave a SYSTEM wildcard role
      // straight through — see revalidateSsoDefaultRole).
      //
      // System DB context: the callback is unauthenticated and has no request
      // context, so these reads would otherwise be denied by forced RLS.
      const jitScope = providerScopeContext(provider);
      const jitRole = jitScope
        ? await withSystemDbAccessContext(() =>
            revalidateSsoDefaultRole({
              roleId: validatedDefaultRoleId!,
              scopeContext: jitScope,
              // The admin who last SET the delegated role; fall back to the
              // original creator for rows predating that column.
              configuredByUserId: provider.defaultRoleConfiguredBy ?? provider.createdBy ?? null,
            }),
          )
        : ({ ok: false, reason: 'provider_axis_missing' } as const);

      if (!jitRole.ok) {
        writeRouteAudit(c, {
          orgId: provider.orgId,
          partnerId: provider.partnerId,
          action: 'sso.callback.rejected',
          resourceType: 'sso_provider',
          resourceId: provider.id,
          resourceName: provider.name,
          result: 'denied',
          details: {
            mode: 'login',
            phase: 'jit_default_role',
            reason: jitRole.reason,
            roleId: validatedDefaultRoleId,
            partnerId: provider.partnerId,
            remediation: 're-save the provider defaultRoleId as a current admin entitled to grant it',
          },
        });
        throw new SsoLoginFinalizationError('/login?error=invalid_provider_configuration');
      }

      // Reachable on the ORG axis ONLY — the partner axis returned
      // invite_required above. The org XOR partner invariant guarantees
      // org_id is set here.
      const provisionOrgId = provider.orgId!;

      // SSO callback runs without authMiddleware; wrap the provisioning
      // in system scope so users + organization_users writes pass RLS.
      // SSO-provisioned users are customer-org members: partner_id is
      // inherited from the provider's org's owning partner, org_id is
      // the provider's org.
      //
      // SR2-10 Fix 4: `provisionOrgPartnerId` is the SAME `organizations.partnerId`
      // for this SAME provisionOrgId that revalidateSsoDefaultRole already fetched
      // a few lines up — reused here instead of round-tripping the identical select
      // again. `null` there means the org row didn't exist at that read (the
      // NOT NULL `organizations.partner_id` column guarantees a real row is never
      // null), so it fails closed exactly like the old re-query's `!providerOrg` did.
      const provisionOrgPartnerId: string | null = jitRole.orgPartnerId;
      const newUser = provisionOrgPartnerId === null ? null : await (async () => {
        const [created] = await tx
          .insert(users)
          .values({
            partnerId: provisionOrgPartnerId,
            orgId: provisionOrgId,
            email: attrs.email.toLowerCase(),
            name: attrs.name,
            status: 'active',
            passwordHash: null // SSO users don't have passwords
          })
          .returning();

        if (!created) {
          return null;
        }

        return created;
      })();

      if (!newUser) {
        throw new SsoLoginFinalizationError('/login?error=user_creation_failed');
      }

      user = newUser;
      provisionedRoleId = validatedDefaultRoleId;
    }

    // IdP-asserted MFA — axis-independent, so it is
    // computed here (above the membership branch) and shared by both the org
    // and partner token payloads. When the provider opts in via `trustsIdpMfa`
    // AND the verified id_token's `amr` attests multi-factor (`mfa`) or
    // phishing-resistant (`phr`, #6137) authentication, propagate
    // mfa:true so the tenant can satisfy Breeze's MFA-gated routes via their
    // IdP. Fail-safe: any provider that hasn't opted in, or an assertion
    // without an `mfa`/`phr` amr, earns NO IdP credit (`idpMfa` false); the
    // session can still be policy-admitted (#11889, below). This claim never
    // satisfies the L4 step-up (requireFreshMfaStepUp re-verifies a Breeze-held
    // TOTP).
    //
    // BUT: trusting an IdP's MFA assertion is NOT the same as the user holding
    // a factor under OUR policy (the adjudicated rule the CF-Access mint sites
    // already follow). An UNENROLLED user whose effective policy REQUIRES MFA
    // must not get mfa:true, however loudly the IdP asserts `amr:mfa` — that
    // would walk them straight past authMiddleware's forced-enrollment gate and
    // every hasSatisfiedMfa() route, permanently, through refresh rotation.
    // `trustsIdpMfa` satisfies MFA for a user who actually HAS a factor. An
    // unenrolled user under a policy that does not require one is
    // policy-admitted whether or not the assertion is present (mfa_src 'idp'
    // only when it is). The callback is unauthenticated (no ambient DB context), so
    // getEffectiveMfaPolicy's own runOutsideDbContext+withSystemDbAccessContext
    // read resolves live policy for existing users. Newly provisioned users
    // conservatively receive mfa:false until their membership commits.
    //
    // The read is fail-closed, as at accept-invite: a policy-admitted session
    // is only granted on a policy that was actually read. If the settings read
    // fails, `required` resolves true and a no-factor user gets mfa:false (held
    // to enrollment) rather than a session the tenant's policy might refuse.
    // Sign-in itself still succeeds, and the IdP arm for an enrolled user does
    // not depend on this read.
    //
    // #11889: the IdP assertion is NOT a precondition of every mfa:true. A
    // user who holds NO Breeze factor under a policy that does not require
    // one is policy-admitted, exactly like the password login
    // (routes/auth/login.ts) and the requireMfa contract (middleware/auth.ts).
    // Before this, a tenant with MFA off got 403 MFA_REQUIRED on every
    // MFA-gated route after an SSO sign-in. A user who DOES hold a factor
    // proved none of it here (the callback runs no Breeze challenge), so only
    // the trusted IdP assertion can assure them.
    const idpMfa = provider.trustsIdpMfa === true && idpAssertedMfa(idClaims);
    const ssoPolicy = await getEffectiveMfaPolicy({
      scope: provider.partnerId ? 'partner' : 'organization',
      userId: user.id,
      orgId: provider.partnerId ? null : provider.orgId,
      partnerId: provider.partnerId ?? null,
    }, { failClosed: true });
    const ssoPolicyAdmitted = user.mfaEnabled !== true
      && provisionedRoleId === null
      && !ssoPolicy.required;
    const ssoMfa = (idpMfa && user.mfaEnabled === true) || ssoPolicyAdmitted;
    // 'idp' whenever the trusted assertion is present; otherwise the session
    // is assured only because policy admits a no-factor user (spec D6).
    const ssoMfaSrc = mfaSrcFor(ssoMfa, idpMfa ? 'idp' : 'policy');

    // Membership resolution + guarded session identity, keyed on the provider's axis.
    let sessionIdentity: UserSessionIdentity;
    if (provider.partnerId) {
      // Defense-in-depth: a partner token is ONLY for partner STAFF
      // (users.orgId IS NULL). Re-assert the invariant at the MINT gate, not
      // just at link/email-resolution time — so even a resolved user reached
      // via a pre-existing (provider, sub) link cannot mint a scope:'partner'
      // / orgId:null token if their row is org-bound. Org-bound users never
      // authenticate through a partner provider.
      if (user.orgId != null) {
        throw new SsoLoginFinalizationError('/login?error=no_partner_access');
      }

      // Partner axis (#2183): the tech's role membership lives in partner_users
      // and MUST be partner-scoped. A user with NO partner_users membership is
      // REJECTED (no_partner_access) — it never falls back to the provider
      // defaultRoleId, which would recreate the membershipless-user
      // system-scope-token bug class. defaultRoleId is NEVER applied at login in
      // v1. orgId is always null on a partner token.
      const providerPartnerId = provider.partnerId;
      const [partnerMembership] = await withSystemDbAccessContext(async () =>
        db
          .select({ roleId: partnerUsers.roleId, roleScope: roles.scope })
          .from(partnerUsers)
          .innerJoin(roles, eq(roles.id, partnerUsers.roleId))
          .where(and(
            eq(partnerUsers.userId, user.id),
            eq(partnerUsers.partnerId, providerPartnerId)
          ))
          .limit(1)
      );
      if (!partnerMembership) {
        throw new SsoLoginFinalizationError('/login?error=no_partner_access');
      }
      if (partnerMembership.roleScope !== 'partner') {
        throw new SsoLoginFinalizationError('/login?error=invalid_role_scope');
      }
      sessionIdentity = {
        userId: user.id,
        email: user.email,
        roleId: partnerMembership.roleId,
        orgId: null,
        partnerId: providerPartnerId,
        scope: 'partner' as const,
        mfa: ssoMfa,
        mfaSrc: ssoMfaSrc
      };
    } else {
      // System context required: same class of bug as the "Get provider"
      // fix above — the callback is unauthenticated (no request scope), so a
      // bare `db` read here silently 0-rows under RLS and every org-axis
      // login would fail with no_org_access regardless of real membership.
      // Pre-existing (predates #2183, confirmed via git blame); fixed here
      // alongside the provider-read fix since both are shared callback
      // plumbing and the org-axis e2e regression case now exercises this
      // exact path (see ssoPartnerLogin.integration.test.ts).
      const orgUser = provisionedRoleId
        ? {
            orgId: provider.orgId!,
            roleId: provisionedRoleId,
            roleName: null,
            roleScope: 'organization' as const,
          }
        : (await withSystemDbAccessContext(async () =>
            db
              .select({
                orgId: organizationUsers.orgId,
                roleId: organizationUsers.roleId,
                roleName: roles.name,
                roleScope: roles.scope
              })
              .from(organizationUsers)
              .innerJoin(roles, eq(roles.id, organizationUsers.roleId))
              .where(
                and(
                  eq(organizationUsers.userId, user.id),
                  eq(organizationUsers.orgId, provider.orgId!)
                )
              )
              .limit(1)
          ))[0];

      if (!orgUser) {
        throw new SsoLoginFinalizationError('/login?error=no_org_access');
      }

      if (orgUser.roleScope !== 'organization') {
        throw new SsoLoginFinalizationError('/login?error=invalid_role_scope');
      }

      // #12246: an org session carries its org's owning partner, exactly as a
      // password login does, so the partner-wide config SELECT branches apply.
      const orgPartnerId = await resolveOrganizationSessionPartnerId(tx, provider.orgId!);
      if (!orgPartnerId) {
        throw new SsoLoginFinalizationError('/login?error=no_org_access');
      }

      sessionIdentity = {
        userId: user.id,
        email: user.email,
        roleId: orgUser.roleId,
        orgId: provider.orgId!,
        partnerId: orgPartnerId,
        scope: 'organization' as const,
        mfa: ssoMfa,
        mfaSrc: ssoMfaSrc
      };
    }

    const ipDecision = await enforceIpAllowlist(c, {
      partnerId: user.partnerId,
      isPlatformAdmin: user.isPlatformAdmin === true,
      actorId: user.id,
      actorEmail: user.email,
    });
    if (isBlocked(ipDecision)) {
      throw new SsoLoginFinalizationError('/login?error=ip_not_allowed');
    }

    // Issue first to preserve transition -> user -> family ordering. Identity,
    // membership, last-login, and grant writes then share this same system
    // transaction, so any route-specific failure rolls authority back.
    const issued = await issueUserSession(sessionIdentity, {
      tx,
      capability: loginCapability!,
      expectedEpochs: {
        authEpoch: user.authEpoch,
        mfaEpoch: user.mfaEpoch,
      },
    });

    // The IdP exchange and assertion verification intentionally happen before
    // this transaction. Re-lock the provider only after the guarded issuer has
    // established transition -> user -> family order, then fail closed before
    // membership, identity, last-login, or exchange-grant writes.
    const liveProviderAuthority = await lockSsoProviderAuthority(tx, {
      providerId: provider.id,
      providerVersion: session.providerVersion,
      mode: 'login',
    });
    if (!liveProviderAuthority.ok) {
      writeRouteAudit(c, {
        orgId: provider.orgId,
        partnerId: provider.partnerId,
        action: 'sso.callback.rejected',
        resourceType: 'sso_provider',
        resourceId: provider.id,
        resourceName: provider.name,
        result: 'denied',
        details: {
          mode: 'login',
          phase: 'provider_generation_finalization',
          reason: liveProviderAuthority.reason,
          partnerId: provider.partnerId,
          sessionVersion: session.providerVersion,
        },
      });
      throw new SsoLoginFinalizationError(
        liveProviderAuthority.reason === 'provider_inactive'
          || liveProviderAuthority.reason === 'provider_not_found'
          || liveProviderAuthority.reason === 'provider_not_usable'
          ? '/login?error=sso_provider_inactive'
          : '/login?error=sso_config_changed',
      );
    }

    if (provisionedRoleId) {
      await tx.insert(organizationUsers).values({
        orgId: provider.orgId!,
        userId: user.id,
        roleId: provisionedRoleId,
      });
    }

    const identityOutcome = await (async () => {
      const [existingIdentity] = await tx
        .select({ id: userSsoIdentities.id, userId: userSsoIdentities.userId })
        .from(userSsoIdentities)
        .where(and(
          eq(userSsoIdentities.providerId, provider.id),
          eq(userSsoIdentities.externalId, externalSub)
        ))
        .limit(1);

      if (existingIdentity) {
        if (existingIdentity.userId !== user.id) {
          return { error: 'identity_in_use' as const };
        }
        await tx
          .update(userSsoIdentities)
          .set({
            email: attrs.email,
            profile: userInfo,
            accessToken: encryptSecret(tokens.access_token),
            refreshToken: encryptSecret(tokens.refresh_token),
            tokenExpiresAt: tokens.expires_in
              ? new Date(Date.now() + tokens.expires_in * 1000)
              : null,
            lastLoginAt: new Date(),
            updatedAt: new Date()
          })
          .where(eq(userSsoIdentities.id, existingIdentity.id));
      } else {
        // Race-safe against the unique (provider_id, external_id) index
        // (#2195): a concurrent callback that linked this subject first turns
        // this INSERT into a no-op rather than a 23505 throw — postgres.js
        // rethrows errors through the transaction wrapper even when caught,
        // so ON CONFLICT is the only clean path here.
        const inserted = await tx
          .insert(userSsoIdentities)
          .values({
            userId: user.id,
            providerId: provider.id,
            externalId: externalSub,
            email: attrs.email,
            profile: userInfo,
            accessToken: encryptSecret(tokens.access_token),
            refreshToken: encryptSecret(tokens.refresh_token),
            tokenExpiresAt: tokens.expires_in
              ? new Date(Date.now() + tokens.expires_in * 1000)
              : null,
            lastLoginAt: new Date()
          })
          .onConflictDoNothing({
            target: [userSsoIdentities.providerId, userSsoIdentities.externalId]
          })
          .returning({ id: userSsoIdentities.id });

        if (inserted.length === 0) {
          // Conflict row already exists. Same user (two parallel logins) →
          // the link is in place, proceed. Different user → this (provider,
          // sub) identity belongs to someone else; never mint tokens for it.
          const [conflict] = await tx
            .select({ userId: userSsoIdentities.userId })
            .from(userSsoIdentities)
            .where(and(
              eq(userSsoIdentities.providerId, provider.id),
              eq(userSsoIdentities.externalId, externalSub)
            ))
            .limit(1);
          if (conflict && conflict.userId !== user.id) {
            return { error: 'identity_in_use' as const };
          }
          if (!conflict) {
            // Anomaly: the insert reported a conflict but the conflicting row
            // vanished before the re-select (concurrent unlink/revocation).
            // Proceeding is safe — the user was already resolved — but this
            // login completes WITHOUT a persisted identity row, so leave a
            // trace for anyone debugging a future linkage report.
            console.warn(
              `[sso/callback] identity insert conflicted but conflicting row vanished: provider=${provider.id} user=${user.id}`
            );
          }
        }
      }

      // Update last login
      await tx
        .update(users)
        .set({ lastLoginAt: new Date() })
        .where(eq(users.id, user.id));
      return { ok: true as const };
    })();

    if ('error' in identityOutcome) {
      throw new SsoLoginFinalizationError(`/login?error=${identityOutcome.error}`);
    }

    // The SSO state was durably consumed with operation admission before IdP
    // work, so cancellation or lease expiry can never make it replayable.
    const ip = getClientIP(c);
    const userAgent = c.req.header('user-agent') || 'unknown';

    const tokenExchangeCode = await createDurableSsoExchangeGrant(tx, {
      capability: loginCapability!,
      userId: user.id,
      familyId: issued.familyId,
      tokens: {
        accessToken: issued.accessToken,
        refreshToken: issued.refreshToken,
        expiresInSeconds: issued.expiresInSeconds,
      },
    });
      return { user, issued, tokenExchangeCode, ip, userAgent, ssoMfa, ssoMfaSrc };
    });
    loginCapability = undefined;
    await bindIssuedUserSession(finalized.issued);

    await createSession({
      userId: finalized.user.id,
      ipAddress: finalized.ip,
      userAgent: finalized.userAgent,
    });

    // Partner-axis logins are audited as user.login with method 'sso-partner'
    // (org-axis SSO keeps its existing audit path). orgId is null on a partner
    // token, matching the audit row's tenancy.
    if (provider.partnerId) {
      auditLogin(c, {
        orgId: null,
        partnerId: provider.partnerId,
        userId: finalized.user.id,
        email: finalized.user.email,
        name: finalized.user.name,
        // The audit `mfa` records a presented factor or trusted IdP assertion,
        // as the password login does; a policy-admitted session logs false.
        mfa: finalized.ssoMfa && finalized.ssoMfaSrc !== 'policy',
        scope: 'partner',
        ip: finalized.ip,
        method: 'sso-partner'
      });
    }

    const redirectPath = normalizeRedirectPath(session.redirectUrl ?? '/');
    clearStateCookie();
    return c.redirect(`${redirectPath}#ssoCode=${encodeURIComponent(finalized.tokenExchangeCode)}`);

  } catch (error: any) {
    if (error instanceof SsoLoginFinalizationError) {
      clearStateCookie();
      return c.redirect(error.location);
    }
    // State was durably consumed with operation admission, so even a failed
    // IdP exchange cannot replay it. The user simply re-initiates.
    // Sentry too (#2195): this catch wraps the account-takeover-critical
    // identity-linking path, so failures need more visibility than stderr.
    console.error('SSO callback error:', error);
    captureException(error, c);
    clearStateCookie();
    return c.redirect(`/login?error=sso_error&message=${encodeURIComponent(error.message || 'Authentication failed')}`);
  } finally {
    // Every claimed-but-uncommitted login path releases its short issuance
    // lease, including early redirects before and after the IdP exchange.
    // Successful finalization clears loginCapability immediately after commit.
    await abandonLoginClaim();
  }
}

ssoRoutes.post('/exchange', zValidator('json', tokenExchangeSchema), async (c) => {
  const { code } = c.req.valid('json');
  const grant = await consumeDurableSsoExchangeGrant(code);
  if (!grant) {
    return c.json({ error: 'Invalid or expired token exchange code' }, 400);
  }

  // The callback can admit this browser grant before an allowlist change.
  // Re-evaluate against the user's live owning partner immediately before the
  // refresh cookie/access-token handoff. The grant is already single-use, so a
  // denied/error response cannot be replayed later to retrieve the tokens.
  let ipDecision;
  try {
    ipDecision = await enforceIpAllowlist(c, {
      partnerId: grant.identity.partnerId,
      isPlatformAdmin: grant.identity.isPlatformAdmin,
      actorId: grant.identity.userId,
      actorEmail: grant.identity.email,
    });
  } catch (error) {
    console.error('[sso/exchange] IP allowlist check failed:', error);
    captureException(error, c);
    return c.json({ code: 'ip_check_failed', error: 'Access temporarily unavailable' }, 503);
  }
  if (isBlocked(ipDecision)) {
    return c.json(IP_NOT_ALLOWED_BODY, 403);
  }

  setRefreshTokenCookie(c, grant.refreshToken);

  return c.json({
    accessToken: grant.accessToken,
    expiresInSeconds: grant.expiresInSeconds,
  });
});

// ============================================
// #4067 — link-on-first-SSO-login ceremony
// ============================================
//
// Both endpoints are public (the user is mid-login) and bound to the browser
// that completed the OIDC round-trip via the HttpOnly pending-link cookie set
// by the callback. The password verification here deliberately does NOT call
// assertPasswordAuthAllowedBySso: it only ever runs downstream of a verified
// IdP assertion, so it is a link-authorization proof, not a password login —
// see routes/auth/ssoPolicy.ts.

const ssoLinkConfirmSchema = z.object({
  password: z.string().min(1).max(1024),
});

// Timing-equalizer dummy hash for the "record names a vanished user" branch —
// same idiom as /auth/login's enumeration resistance.
let ssoLinkDummyHashPromise: Promise<string> | null = null;
function getSsoLinkDummyPasswordHash(): Promise<string> {
  if (!ssoLinkDummyHashPromise) {
    ssoLinkDummyHashPromise = hashPassword('__sso-link-timing-dummy-never-matches__');
  }
  return ssoLinkDummyHashPromise;
}

// Describe the pending ceremony so the "connect your sign-in" page can render
// the account email + provider name. Non-consuming; requires the cookie.
ssoRoutes.get('/link/pending', async (c) => {
  c.header('Cache-Control', 'no-store');
  const redis = getRedis();
  if (!redis) {
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }
  const ip = getClientIP(c);
  const rate = await rateLimiter(redis, `ssolink:describe:${rateLimitIpKey(ip)}`, 30, 5 * 60);
  if (!rate.allowed) {
    return c.json({ error: 'Too many requests' }, 429);
  }

  const rawToken = getCookieValue(c.req.header('cookie'), SSO_PENDING_LINK_COOKIE_NAME);
  if (!rawToken) {
    return c.json({ error: 'sso_link_expired' }, 404);
  }
  const record = await peekSsoPendingLink(hashSsoPendingLinkToken(rawToken));
  if (!record) {
    c.header('Set-Cookie', buildClearSsoPendingLinkCookie(), { append: true });
    return c.json({ error: 'sso_link_expired' }, 404);
  }

  const [provider] = await withSystemDbAccessContext(async () =>
    db
      .select({ name: ssoProviders.name })
      .from(ssoProviders)
      .where(eq(ssoProviders.id, record.providerId))
      .limit(1)
  );

  return c.json({
    email: record.userEmail,
    providerName: provider?.name ?? null,
  });
});

// Complete the ceremony: verify the account password; for MFA-enrolled users
// hand off to the standard pending-MFA continuation (the mfa.ts/passkeys.ts
// completion endpoints finalize the link); otherwise link + mint immediately.
ssoRoutes.post('/link/confirm', zValidator('json', ssoLinkConfirmSchema), async (c) => {
  c.header('Cache-Control', 'no-store');
  const { password } = c.req.valid('json');

  // Same wall-clock floor discipline as /auth/login: every response —
  // including the cheap denials — waits out the shared budget so outcomes
  // are not distinguishable by latency.
  const floorPromise = authResponseFloorPromise();
  const clearLinkCookie = () =>
    c.header('Set-Cookie', buildClearSsoPendingLinkCookie(), { append: true });

  const redis = getRedis();
  if (!redis) {
    await floorPromise;
    return c.json({ error: 'Service temporarily unavailable' }, 503);
  }

  // Per-IP bucket first — this endpoint is an unauthenticated password
  // oracle of the same class as /login (same 10-per-5-min budget).
  const ip = getClientIP(c);
  const ipRate = await rateLimiter(redis, `ssolink:confirm:ip:${rateLimitIpKey(ip)}`, 10, 5 * 60);
  if (!ipRate.allowed) {
    await floorPromise;
    return c.json({ error: 'Too many attempts. Please try again later.' }, 429);
  }

  const rawToken = getCookieValue(c.req.header('cookie'), SSO_PENDING_LINK_COOKIE_NAME);
  if (!rawToken) {
    await floorPromise;
    return c.json({ error: 'sso_link_expired' }, 401);
  }
  const tokenHash = hashSsoPendingLinkToken(rawToken);

  const record = await peekSsoPendingLink(tokenHash);
  if (!record) {
    clearLinkCookie();
    await floorPromise;
    return c.json({ error: 'sso_link_expired' }, 401);
  }

  // Per-token attempt cap (atomic bucket, window = record TTL). Exhaustion
  // destroys the record: a brute-forcer gets 5 password guesses per FULL IdP
  // round-trip, on top of the per-IP bucket and the account lockout below.
  const attempt = await rateLimiter(redis, `ssolink:confirm:token:${tokenHash}`, 5, SSO_PENDING_LINK_TTL_SECONDS);
  if (!attempt.allowed) {
    await deleteSsoPendingLink(tokenHash);
    clearLinkCookie();
    writeRouteAudit(c, {
      orgId: record.providerOrgId,
      partnerId: record.providerPartnerId,
      action: 'sso.link.ceremony_rejected',
      resourceType: 'sso_provider',
      resourceId: record.providerId,
      result: 'denied',
      details: { reason: 'attempts_exhausted', userId: record.userId, partnerId: record.providerPartnerId },
    });
    await floorPromise;
    return c.json({ error: 'sso_link_expired' }, 401);
  }

  // Live account read. A vanished/passwordless account still burns a real
  // argon2 verify (timing) and voids the ceremony.
  const [user] = await withSystemDbAccessContext(async () =>
    db.select().from(users).where(eq(users.id, record.userId)).limit(1)
  );
  if (!user || !user.passwordHash) {
    await verifyPassword(await getSsoLinkDummyPasswordHash(), password).catch(() => false);
    await deleteSsoPendingLink(tokenHash);
    clearLinkCookie();
    await floorPromise;
    return c.json({ error: 'sso_link_expired' }, 401);
  }

  const normalizedEmail = user.email.toLowerCase();

  // Same discipline as /auth/login: the attempt is reserved on the
  // account before the password is checked (concurrent guesses each take
  // their own slot), the reservation never short-circuits the argon2 verify,
  // and a locked account is denied with the same generic 401 even on a correct
  // password. Attempts while locked never move the window's expiry.
  const reservation = await reserveAccountAttempt(redis, normalizedEmail);
  const validPassword = await verifyPassword(user.passwordHash, password);

  if (!reservation.allowed) {
    void auditUserLoginFailure(c, {
      userId: user.id,
      email: user.email,
      name: user.name,
      reason: 'account_locked',
      result: 'denied',
      details: { method: 'sso-link-confirm' },
    });
    await floorPromise;
    return c.json(genericAuthError(), 401);
  }

  if (!validPassword) {
    if (reservation.reachesLimit) void notifyAccountLocked(c, user, reservation.count);
    void auditUserLoginFailure(c, {
      userId: user.id,
      email: user.email,
      name: user.name,
      reason: 'invalid_password',
      details: { method: 'sso-link-confirm' },
    });
    await floorPromise;
    return c.json(genericAuthError(), 401);
  }

  // Correct password: give the reserved attempt back so the counter keeps
  // measuring failed passwords only.
  void releaseAccountAttempt(redis, normalizedEmail);

  // Cheap stale-state guards before any continuation (the finalizer re-checks
  // everything again atomically after consuming the record).
  if (user.status !== 'active' || user.email !== record.userEmail) {
    await deleteSsoPendingLink(tokenHash);
    clearLinkCookie();
    void auditUserLoginFailure(c, {
      userId: user.id,
      email: user.email,
      name: user.name,
      reason: user.status !== 'active' ? 'account_inactive' : 'sso_link_binding_changed',
      result: 'denied',
      details: { method: 'sso-link-confirm' },
    });
    await floorPromise;
    return c.json({ error: 'sso_link_expired' }, 401);
  }

  let ipDecision;
  try {
    ipDecision = await enforceIpAllowlist(c, {
      partnerId: user.partnerId,
      isPlatformAdmin: user.isPlatformAdmin === true,
      actorId: user.id,
      actorEmail: user.email,
    });
  } catch (err) {
    console.error('[sso/link/confirm] IP allowlist check failed:', err);
    await floorPromise;
    return c.json({ code: 'ip_check_failed', error: 'Access temporarily unavailable' }, 503);
  }
  if (isBlocked(ipDecision)) {
    await floorPromise;
    return c.json(IP_NOT_ALLOWED_BODY, 403);
  }

  void clearAccountFailures(redis, normalizedEmail).catch((err) => {
    console.error('[sso/link/confirm] clear failures failed:', err);
  });

  // MFA-enrolled users must ALSO prove a Breeze-held factor before the link
  // is created: the existing Connect SSO flow runs behind requireMfa(), and
  // a stolen password + a malicious/misconfigured IdP must not be able to
  // attach a durable credential past the victim's MFA. Reuses the standard
  // mfa:pending continuation so all factor types (TOTP/SMS/recovery/passkey)
  // work; the completion endpoints see ssoLinkTokenHash and finalize the
  // link instead of the password-login mint.
  if (ENABLE_2FA && user.mfaEnabled && (hasActiveTotpFactor(user) || user.mfaMethod === 'sms' || user.mfaMethod === 'passkey')) {
    const tempToken = nanoid(32);
    const mfaMethod = user.mfaMethod || 'totp';
    const passkeyAvailable = await userHasUsablePasskey(user.id);

    const pendingEpochs = await getUserEpochs(user.id);
    if (!pendingEpochs) {
      await floorPromise;
      return c.json(genericAuthError(), 401);
    }
    const pendingPolicy = await getEffectiveMfaPolicy({
      scope: record.providerPartnerId ? 'partner' : 'organization',
      userId: user.id,
      orgId: record.providerPartnerId ? null : record.providerOrgId,
      partnerId: record.providerPartnerId,
    });
    const allowedMethods = {
      totp: hasActiveTotpFactor(user) && pendingPolicy.allowedMethods.totp,
      sms: user.mfaMethod === 'sms' && Boolean(user.phoneNumber) && pendingPolicy.allowedMethods.sms,
      passkey: passkeyAvailable && pendingPolicy.allowedMethods.passkey,
    };
    const recoveryAvailable = Array.isArray(user.mfaRecoveryCodes)
      && user.mfaRecoveryCodes.length > 0;
    if (!allowedMethods.totp && !allowedMethods.sms && !allowedMethods.passkey && !recoveryAvailable) {
      await floorPromise;
      return c.json(genericAuthError(), 401);
    }
    const PENDING_TTL_SECONDS = 300;
    const pendingRecord: PendingMfaRecord = {
      userId: user.id,
      mfaMethod,
      passkeyAvailable,
      recoveryAvailable,
      authEpoch: pendingEpochs.authEpoch,
      mfaEpoch: pendingEpochs.mfaEpoch,
      transitionId: record.browserTransitionId,
      browserGeneration: record.browserGeneration,
      statusExpectation: user.status,
      allowedMethods,
      expiresAt: Date.now() + PENDING_TTL_SECONDS * 1000,
      ssoLinkTokenHash: tokenHash,
    };
    await redis.setex(`mfa:pending:${tempToken}`, PENDING_TTL_SECONDS, JSON.stringify(pendingRecord));
    // Re-arm the link record's TTL and the cookie's Max-Age to the fresh MFA
    // window (rationale on touchSsoPendingLink's doc).
    await touchSsoPendingLink(tokenHash);
    c.header('Set-Cookie', buildSsoPendingLinkCookie(rawToken), { append: true });

    await floorPromise;
    return c.json({
      mfaRequired: true,
      tempToken,
      mfaMethod,
      allowedMethods,
      recoveryAvailable,
      passkeyAvailable,
      phoneLast4: user.phoneNumber?.slice(-4) || null,
      user: null,
      tokens: null,
    });
  }

  const outcome = await finalizeSsoPendingLink(c, tokenHash, { breezeMfaVerified: false });
  clearLinkCookie();
  if (!outcome.ok) {
    await floorPromise;
    if (outcome.error === 'identity_in_use') {
      return c.json({ error: 'identity_in_use' }, 409);
    }
    if (outcome.error === 'link_expired') {
      return c.json({ error: 'sso_link_expired' }, 401);
    }
    return c.json({ error: 'completion_failed' }, 403);
  }

  installAuthorizedUserSessionCookies(c, outcome.session);
  await floorPromise;
  return c.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      mfaEnabled: user.mfaEnabled === true,
      avatarUrl: user.avatarUrl,
      isPlatformAdmin: user.isPlatformAdmin === true,
    },
    tokens: { accessToken: outcome.accessToken, expiresInSeconds: outcome.expiresInSeconds },
    mfaRequired: false,
    // Same field the MFA continuation returns — without it a requires-setup
    // user completing on the password-only path skipped the /setup wizard.
    requiresSetup: userRequiresSetup(user),
    redirectPath: outcome.redirectPath,
  });
});

// Get SSO login URL for organization (public endpoint for login page).
// System DB context required (#2195): this runs pre-auth, so a bare `db`
// read 0-rows under breeze_app RLS and the login page never shows the SSO
// button (`ssoEnabled` was always false in production-shaped deployments).
ssoRoutes.get('/check/:orgId', zValidator('param', orgIdParamSchema), async (c) => {
  const { orgId } = c.req.valid('param');

  const [provider] = await withSystemDbAccessContext(async () =>
    db
      .select({
        id: ssoProviders.id,
        name: ssoProviders.name,
        type: ssoProviders.type,
        enforceSSO: ssoProviders.enforceSSO
      })
      .from(ssoProviders)
      .where(and(
        eq(ssoProviders.orgId, orgId),
        eq(ssoProviders.status, 'active')
      ))
      .orderBy(ssoProviders.createdAt, ssoProviders.id)
      .limit(1)
  );

  // A Breeze-managed org is never an SSO sign-in target (GET /login 404s), so
  // it reads as "no provider" here too.
  if (!provider || await managedOrgRefusal(orgId)) {
    return c.json({ ssoEnabled: false });
  }

  return c.json({
    ssoEnabled: true,
    provider: {
      id: provider.id,
      name: provider.name,
      type: provider.type
    },
    enforceSSO: provider.enforceSSO,
    loginUrl: `/api/v1/sso/login/${orgId}`
  });
});
