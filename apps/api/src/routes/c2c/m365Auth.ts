import { Hono, type Context } from 'hono';
import { pgErrorCode } from '@breeze/shared/pgErrors';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { eq, and, gt } from 'drizzle-orm';
import { db, withSystemDbAccessContext, withDbTransaction } from '../../db';
import { c2cConnections, c2cConsentSessions } from '../../db/schema';
import { requireMfa, requirePermission } from '../../middleware/auth';
import { requireFeature } from '../../middleware/requireFeature';
import { writeAuditEvent } from '../../services/auditEvents';
import { captureException } from '../../services/sentry';
import { encryptSecret } from '../../services/secretCrypto';
import {
  getPlatformConfig,
  buildAdminConsentUrl,
  getCallbackUri,
  getFrontendBaseUrl,
  acquireClientCredentialsToken,
  testGraphAccess,
  isM365TenantId,
  type M365TenantId,
} from '../../services/c2cM365';
import {
  buildMicrosoftAuthorizationUrl,
  exchangeMicrosoftAuthorizationCode,
  verifyMicrosoftAdminIdToken,
  hasMailboxConsentAdminRole,
  checkMailboxConsentAdminRoleViaGraph,
} from '../../services/ticketMailbox/microsoftIdentity';
import { resolveScopedOrgId } from './helpers';
import { getCookieValue } from '../auth/helpers';
import { PERMISSIONS } from '../../services/permissions';

import { managedOrgRefusal } from '../../services/unassignedPool/protectedOrg';
const M365_CONSENT_COOKIE_NAME = 'breeze_c2c_m365_consent';
const M365_CONSENT_COOKIE_PATH = '/api/v1/c2c/m365/callback';
const M365_CONSENT_COOKIE_MAX_AGE_SECONDS = 10 * 60;

function isSecureCookieEnvironment(): boolean {
  return process.env.NODE_ENV === 'production';
}

function buildCookieSecuritySuffix(): string {
  return `; SameSite=Lax${isSecureCookieEnvironment() ? '; Secure' : ''}`;
}

/**
 * The consent flow has two legs, each with its own single-use session row:
 *  1. Microsoft's admin-consent redirect. Its `tenant` value is unsigned, so it
 *     is only a hint: it decides which tenant the next leg signs in to.
 *  2. An OpenID Connect sign-in pinned to that tenant. The tenant that gets
 *     linked is the `tid` of the ID token Microsoft signs for this sign-in,
 *     and it must equal the consented tenant. The signer must also hold a
 *     directory admin role in it (Global Administrator or Privileged Role
 *     Administrator).
 * The session row's `provider` value records which leg it belongs to.
 */
const ADMIN_CONSENT_SESSION_PROVIDER = 'microsoft_365';
const SIGN_IN_SESSION_PROVIDER = 'microsoft_365_identity';
// Directory.Read.All (delegated) lets the admin-role check fall back to a live
// Graph lookup when the ID token carries no `wids` claim. It must also be a
// Delegated permission on the platform app registration.
const SIGN_IN_SCOPE = 'openid profile Directory.Read.All';

function consentSigningSecret(): string | null {
  // Use only secrets intended for server-side cryptographic operations.
  // JWT_SECRET and AGENT_ENROLLMENT_SECRET are excluded to maintain key
  // separation — using enrollment secrets for cookie signing would let a
  // compromise of either system compromise both.
  return getPlatformConfig()?.clientSecret?.trim()
    || process.env.APP_ENCRYPTION_KEY?.trim()
    || process.env.SECRET_ENCRYPTION_KEY?.trim()
    || null;
}

function signConsentValue(payload: string, encoding: 'hex' | 'base64url' = 'hex'): string | null {
  const secret = consentSigningSecret();
  if (!secret) return null;
  return createHmac('sha256', secret).update(payload).digest(encoding);
}

function buildConsentCookieValue(state: string): string | null {
  return signConsentValue(`c2c-m365-consent:${state}`);
}

function buildSignInCookieValue(state: string, tenantId: M365TenantId): string | null {
  const tenant = tenantId.toLowerCase();
  const signature = signConsentValue(`c2c-m365-identity:${state}:${tenant}`);
  return signature ? `identity.${tenant}.${signature}` : null;
}

/**
 * Nonce and PKCE verifier for the sign-in leg, derived from the server secret
 * and that leg's random single-use state, so neither has to be stored.
 */
function deriveSignInProof(state: string): { nonce: string; codeVerifier: string; codeChallenge: string } | null {
  const nonce = signConsentValue(`c2c-m365-nonce:${state}`, 'base64url');
  const codeVerifier = signConsentValue(`c2c-m365-pkce:${state}`, 'base64url');
  if (!nonce || !codeVerifier) return null;
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { nonce, codeVerifier, codeChallenge };
}

function formatConsentCookie(value: string): string {
  return `${M365_CONSENT_COOKIE_NAME}=${encodeURIComponent(value)}; Path=${M365_CONSENT_COOKIE_PATH}; HttpOnly${buildCookieSecuritySuffix()}; Max-Age=${M365_CONSENT_COOKIE_MAX_AGE_SECONDS}`;
}

function buildConsentCookie(state: string): string | null {
  const value = buildConsentCookieValue(state);
  return value ? formatConsentCookie(value) : null;
}

function buildClearConsentCookie(): string {
  return `${M365_CONSENT_COOKIE_NAME}=; Path=${M365_CONSENT_COOKIE_PATH}; HttpOnly${buildCookieSecuritySuffix()}; Max-Age=0`;
}

function constantTimeTextEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

type ConsentBinding =
  | { phase: 'admin_consent' }
  | { phase: 'sign_in'; tenantId: M365TenantId };

/** Which leg the browser's signed cookie says this callback belongs to, or null. */
function readConsentBinding(state: string, cookieHeader: string | undefined): ConsentBinding | null {
  const cookieValue = getCookieValue(cookieHeader, M365_CONSENT_COOKIE_NAME);
  if (!cookieValue) return null;

  if (cookieValue.startsWith('identity.')) {
    const parts = cookieValue.split('.');
    const tenant = (parts[1] ?? '').toLowerCase();
    if (parts.length !== 3 || !isM365TenantId(tenant)) return null;
    const expected = buildSignInCookieValue(state, tenant);
    return expected && constantTimeTextEqual(cookieValue, expected)
      ? { phase: 'sign_in', tenantId: tenant }
      : null;
  }

  const expected = buildConsentCookieValue(state);
  return expected && constantTimeTextEqual(cookieValue, expected) ? { phase: 'admin_consent' } : null;
}

function buildStoredScopeMetadata(requestedScopes: string | null | undefined): string {
  const requested = requestedScopes?.trim();
  return [
    'token_scope=https://graph.microsoft.com/.default',
    `requested_display_scopes=${requested && requested.length > 0 ? requested : 'none'}`,
    'actual_grants=Entra admin-consented application permissions'
  ].join('; ');
}

// ── Authenticated routes (behind authMiddleware) ───────────────────────────

export const m365AuthRoutes = new Hono();
const requireC2cRead = requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action);
const requireC2cWrite = requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action);

/** Check whether the platform multi-tenant app is configured. */
m365AuthRoutes.get('/m365/config', requireC2cRead, async (c) => {
  const config = getPlatformConfig();
  return c.json({ platformAppAvailable: !!config });
});

/** Generate a Microsoft admin consent URL with CSRF state. */
m365AuthRoutes.get('/m365/consent-url', requireC2cWrite, requireMfa(), async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
  if (!orgId) return c.json({ error: 'orgId is required for this scope' }, 400);
  // Neither Breeze-managed org is a target: canAccessOrg is true for the
  // holding org under system scope, and the Quick Support org is in every
  // partner member's accessible set.
  const managedOrg = await managedOrgRefusal(orgId);
  if (managedOrg) return c.json(managedOrg, 409);
  const config = getPlatformConfig();
  if (!config) {
    return c.json({ error: 'Multi-tenant app is not configured on this instance' }, 400);
  }

  const displayName = c.req.query('displayName') || 'Microsoft 365';
  const scopes = c.req.query('scopes') || '';

  const state = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

  await db.insert(c2cConsentSessions).values({
    orgId,
    userId: auth.user?.id ?? null,
    state,
    provider: 'microsoft_365',
    displayName,
    scopes: scopes || null,
    expiresAt,
  });

  const url = buildAdminConsentUrl({
    clientId: config.clientId,
    state,
    redirectUri: getCallbackUri(),
  });

  const consentCookie = buildConsentCookie(state);
  if (!consentCookie) {
    return c.json({ error: 'Consent flow cookie secret is not configured on this instance' }, 500);
  }
  c.header('Set-Cookie', consentCookie, { append: true });

  return c.json({ url });
});

// ── Public callback (mounted separately, no auth middleware) ───────────────

export const m365CallbackRoute = new Hono();

/** Truncate error messages for safe URL embedding. */
function safeErrorMsg(msg: string, maxLen = 400): string {
  return msg.length > maxLen ? msg.slice(0, maxLen) + '...' : msg;
}

type ConsentSessionRow = typeof c2cConsentSessions.$inferSelect;

const SIGN_IN_NOT_CONFIRMED_MESSAGE = 'Microsoft sign-in did not confirm the consented tenant';

/**
 * Microsoft redirects here twice.
 *  Admin consent: ?tenant=GUID&admin_consent=True&state=STATE
 *  Sign-in:       ?code=CODE&state=STATE
 *  Either error:  ?error=CODE&error_description=DESC&state=STATE
 */
// Gated as its first handler (Cloud Backup is a hidden feature): this router is mounted at '/' of
// the API, so a use('*') here would reach every route.
m365CallbackRoute.get('/c2c/m365/callback', requireFeature('c2c_backup'), async (c) => {
  // Public callback — no authMiddleware runs, so no db scope is set.
  // The handler writes to c2c_consent_sessions and c2c_connections, both
  // under RLS, so each database step runs in its own short system-scope
  // context; the OAuth state cookie + signed state value provide
  // authentication. The remote Microsoft calls between them (code exchange,
  // ID token check, Graph role lookup) run with no database context held, so
  // a slow Microsoft answer never holds a pooled connection.
  const frontendBase = getFrontendBaseUrl();
  const state = c.req.query('state');
  const error = c.req.query('error');
  const errorDescription = c.req.query('error_description');

  const clearCookie = () => {
    c.header('Set-Cookie', buildClearConsentCookie(), { append: true });
  };
  const redirectError = (message: string) => {
    clearCookie();
    return c.redirect(`${frontendBase}/c2c?c2c_error=${encodeURIComponent(message)}`);
  };

  if (error) {
    console.warn('[c2c/m365/callback] Microsoft returned OAuth error', { error, errorDescription, state: state ?? 'missing' });
    // Only this browser's own flow may cancel its pending session or clear its
    // cookie: the state value alone is not proof, so the signed cookie must
    // match it too.
    const errorBinding = state ? readConsentBinding(state, c.req.header('cookie')) : null;
    if (state && errorBinding) {
      clearCookie();
      await withSystemDbAccessContext(() => db
        .delete(c2cConsentSessions)
        .where(and(
          eq(c2cConsentSessions.state, state),
          eq(
            c2cConsentSessions.provider,
            errorBinding.phase === 'sign_in' ? SIGN_IN_SESSION_PROVIDER : ADMIN_CONSENT_SESSION_PROVIDER,
          ),
        )));
    }
    const msg = encodeURIComponent(safeErrorMsg(errorDescription || error));
    return c.redirect(`${frontendBase}/c2c?c2c_error=${msg}`);
  }

  if (!state) {
    return redirectError('Missing state parameter');
  }

  const binding = readConsentBinding(state, c.req.header('cookie'));
  if (!binding) {
    console.warn('[c2c/m365/callback] Missing or invalid consent binding cookie', { state });
    return redirectError('Invalid or expired consent session');
  }

  // Validate and consume the session for this leg atomically (single use). A
  // row is only ever consumed by the leg that created it. The consume commits
  // on its own, before any remote work: a request that fails later has still
  // spent the session.
  const [session] = await withSystemDbAccessContext(() => db
    .delete(c2cConsentSessions)
    .where(
      and(
        eq(c2cConsentSessions.state, state),
        eq(
          c2cConsentSessions.provider,
          binding.phase === 'sign_in' ? SIGN_IN_SESSION_PROVIDER : ADMIN_CONSENT_SESSION_PROVIDER,
        ),
        gt(c2cConsentSessions.expiresAt, new Date())
      )
    )
    .returning());

  if (!session) {
    return redirectError('Invalid or expired consent session');
  }

  if (session.userId) {
    console.warn('[c2c/m365/callback] Consent session user binding is advisory only on public callback', {
      orgId: session.orgId,
      userId: session.userId,
      provider: session.provider,
      reason: 'jwt_unavailable_on_public_callback',
    });
  }

  const config = getPlatformConfig();
  if (!config) {
    console.error('[c2c/m365/callback] Platform app env vars missing during callback', { orgId: session.orgId });
    return redirectError('Platform app no longer configured');
  }

  if (binding.phase === 'admin_consent') {
    return withSystemDbAccessContext(() => startTenantSignIn(c, session, config.clientId, redirectError));
  }

  // ── Sign-in leg: the tenant comes from Microsoft's signed ID token ──
  const consentedTenantId = binding.tenantId;
  const code = c.req.query('code');
  if (!code || c.req.query('tenant') !== undefined || c.req.query('admin_consent') !== undefined) {
    console.warn('[c2c/m365/callback] Sign-in callback without an authorization code', { orgId: session.orgId });
    return redirectError('Invalid consent callback');
  }

  const proof = deriveSignInProof(state);
  if (!proof) {
    return redirectError('Consent flow cookie secret is not configured on this instance');
  }

  const refuse = (reason: 'tenant_mismatch' | 'identity_verification_failed', signedInTenantId?: string) => {
    console.warn('[c2c/m365/callback] Refused tenant link: sign-in did not confirm the consented tenant', {
      orgId: session.orgId,
      reason,
    });
    writeAuditEvent(c, {
      orgId: session.orgId,
      actorType: 'system',
      actorId: session.orgId,
      action: 'c2c.connection.tenant_verification_failed',
      resourceType: 'c2c_connection',
      result: 'failure',
      errorMessage: SIGN_IN_NOT_CONFIRMED_MESSAGE,
      details: {
        provider: 'microsoft_365',
        authMethod: 'platform_app',
        consentedTenantId,
        ...(signedInTenantId ? { signedInTenantId } : {}),
        reason,
        userId: session.userId ?? null,
      },
    });
    return redirectError(SIGN_IN_NOT_CONFIRMED_MESSAGE);
  };

  let verified: { tid: string; oid: string; wids: string[] };
  let delegatedAccessToken: string | null;
  try {
    const exchanged = await exchangeMicrosoftAuthorizationCode({
      tenantHint: consentedTenantId,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri: getCallbackUri(),
      code,
      codeVerifier: proof.codeVerifier,
    });
    delegatedAccessToken = exchanged.accessToken;
    verified = await verifyMicrosoftAdminIdToken(exchanged.idToken, {
      tenantHint: consentedTenantId,
      clientId: config.clientId,
      nonce: proof.nonce,
    });
  } catch (err) {
    const mismatch = err instanceof Error && err.message === 'Microsoft tenant mismatch';
    return refuse(mismatch ? 'tenant_mismatch' : 'identity_verification_failed');
  }

  // verifyMicrosoftAdminIdToken already enforces this; keep the comparison
  // next to the write so the linked tenant is visibly the signed one.
  const verifiedTenantId = verified.tid.toLowerCase();
  if (verifiedTenantId !== consentedTenantId || !isM365TenantId(verifiedTenantId)) {
    return refuse('tenant_mismatch', verifiedTenantId);
  }

  // Signing in to the tenant is not enough: only a directory admin may link
  // it. Fast path: the ID token's wids claim. Fallback: a Graph role lookup
  // with the delegated token from the same exchange, bound to the ID token's
  // oid and tid.
  if (!hasMailboxConsentAdminRole(verified.wids)) {
    const graphCheck = await checkMailboxConsentAdminRoleViaGraph(
      delegatedAccessToken,
      { tid: verified.tid, oid: verified.oid },
    );
    if (!graphCheck.ok) {
      console.warn('[c2c/m365/callback] Sign-in admin-role check failed', {
        orgId: session.orgId,
        widsPresent: verified.wids.length > 0,
        graphCheck: graphCheck.reason,
        ...(graphCheck.status !== undefined ? { graphStatus: graphCheck.status } : {}),
      });
      // A genuine non-admin is a user outcome; anything else (missing
      // Directory.Read.All consent, Graph outage, binding mismatch) is an
      // operator problem that should alert.
      if (graphCheck.reason !== 'no_accepted_role') {
        captureException(new Error(`C2C consent admin-role check failed via Graph: ${graphCheck.reason}`));
      }
      return refuse('identity_verification_failed');
    }
  }

  return withSystemDbAccessContext(() =>
    linkVerifiedTenant(c, session, verifiedTenantId, verified.oid, config, frontendBase, clearCookie));
});

/**
 * Admin consent finished. Its `tenant` value is not signed, so nothing is
 * linked yet: open a single-use sign-in session and send the browser to a
 * Microsoft sign-in pinned to that tenant.
 */
async function startTenantSignIn(
  c: Context,
  session: ConsentSessionRow,
  clientId: string,
  redirectError: (message: string) => Response,
): Promise<Response> {
  const tenantId = c.req.query('tenant');
  const adminConsent = c.req.query('admin_consent');

  if (!tenantId || adminConsent !== 'True') {
    console.warn('[c2c/m365/callback] Admin consent not granted', { tenantId, adminConsent, orgId: session.orgId });
    return redirectError('Admin consent was not granted');
  }

  // Microsoft returns the concrete Entra tenant GUID here; reject anything
  // else before it is used to pin the sign-in.
  if (!isM365TenantId(tenantId)) {
    console.warn('[c2c/m365/callback] Rejected non-GUID tenant in callback', { orgId: session.orgId });
    return redirectError('Invalid tenant identifier');
  }
  const consentedTenantId = tenantId.toLowerCase() as M365TenantId;

  const signInState = randomBytes(32).toString('hex');
  const proof = deriveSignInProof(signInState);
  const cookieValue = buildSignInCookieValue(signInState, consentedTenantId);
  if (!proof || !cookieValue) {
    return redirectError('Consent flow cookie secret is not configured on this instance');
  }

  try {
    // Savepoint: a failed insert must stop here, not turn the redirect below
    // into a 500 when the surrounding context commits (#11225).
    await withDbTransaction(async () => {
      await db.insert(c2cConsentSessions).values({
        orgId: session.orgId,
        userId: session.userId ?? null,
        state: signInState,
        provider: SIGN_IN_SESSION_PROVIDER,
        displayName: session.displayName,
        scopes: session.scopes,
        expiresAt: new Date(Date.now() + M365_CONSENT_COOKIE_MAX_AGE_SECONDS * 1000),
      });
    });
  } catch (err) {
    console.error('[c2c/m365/callback] Could not open the tenant sign-in session', {
      orgId: session.orgId,
      error: err instanceof Error ? err.message : String(err),
    });
    captureException(err);
    return redirectError('Could not continue the consent flow');
  }

  c.header('Set-Cookie', formatConsentCookie(cookieValue), { append: true });
  return c.redirect(buildMicrosoftAuthorizationUrl({
    tenantHint: consentedTenantId,
    clientId,
    redirectUri: getCallbackUri(),
    state: signInState,
    nonce: proof.nonce,
    codeChallenge: proof.codeChallenge,
    scope: SIGN_IN_SCOPE,
  }));
}

/** Store the application token for a tenant proven by the signed sign-in. */
async function linkVerifiedTenant(
  c: Context,
  session: ConsentSessionRow,
  tenantId: M365TenantId,
  signedInObjectId: string,
  config: { clientId: string; clientSecret: string },
  frontendBase: string,
  clearCookie: () => void,
): Promise<Response> {
  try {
    // Savepoint: the catch below answers with a redirect from inside the
    // context, so a failed insert must stop here or the commit turns it into a
    // 500 (#11225). Nothing is stored either way.
    return await withDbTransaction(async () => {
      // Acquire access token via client_credentials grant
      const tokenResult = await acquireClientCredentialsToken({
        tenantId,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
      });

      // Validate token works by calling Graph API
      const graphTest = await testGraphAccess(tokenResult.accessToken);
      const displayName =
        session.displayName ||
        (graphTest.ok && graphTest.orgDisplayName
          ? `Microsoft 365 - ${graphTest.orgDisplayName}`
          : 'Microsoft 365');

      const now = new Date();
      const tokenExpiresAt = new Date(Date.now() + tokenResult.expiresIn * 1000);
      const storedScopeMetadata = buildStoredScopeMetadata(session.scopes);

      const [existing] = await db
        .select()
        .from(c2cConnections)
        .where(and(
          eq(c2cConnections.orgId, session.orgId),
          eq(c2cConnections.provider, 'microsoft_365'),
          eq(c2cConnections.authMethod, 'platform_app'),
          eq(c2cConnections.tenantId, tenantId),
        ))
        .limit(1);

      if (existing && existing.status !== 'revoked') {
        await db
          .update(c2cConnections)
          .set({
            displayName,
            accessToken: encryptSecret(tokenResult.accessToken),
            tokenExpiresAt,
            scopes: storedScopeMetadata,
            status: 'active',
            updatedAt: now,
          })
          .where(eq(c2cConnections.id, existing.id));

        clearCookie();
        return c.redirect(
          `${frontendBase}/c2c?c2c_connected=true&connectionId=${existing.id}`
        );
      }

      // Create the connection
      const [connection] = await db
        .insert(c2cConnections)
        .values({
          orgId: session.orgId,
          provider: 'microsoft_365',
          authMethod: 'platform_app',
          displayName,
          tenantId,
          clientId: null,
          clientSecret: null,
          accessToken: encryptSecret(tokenResult.accessToken),
          tokenExpiresAt,
          scopes: storedScopeMetadata,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!connection) {
        console.error('[c2c/m365/callback] Connection insert returned no row', { orgId: session.orgId, tenantId });
        clearCookie();
        return c.redirect(`${frontendBase}/c2c?c2c_error=${encodeURIComponent('Failed to create connection')}`);
      }

      // Audit log the connection creation
      writeAuditEvent(c, {
        orgId: session.orgId,
        actorType: 'system',
        actorId: session.orgId,
        action: 'c2c.connection.create',
        resourceType: 'c2c_connection',
        resourceId: connection.id,
        resourceName: connection.displayName,
        details: {
          provider: 'microsoft_365',
          authMethod: 'platform_app',
          tenantId,
          verifiedSignInObjectId: signedInObjectId,
          userId: session.userId ?? null,
        },
      });

      clearCookie();
      return c.redirect(
        `${frontendBase}/c2c?c2c_connected=true&connectionId=${connection.id}`
      );
    });
  } catch (err) {
    console.error('[c2c/m365/callback] Consent callback failed', {
      orgId: session.orgId,
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
    captureException(err);

    // A database failure carries the query and its values: never in a browser URL.
    const msg = pgErrorCode(err)
      ? 'Could not save the connection'
      : err instanceof Error ? safeErrorMsg(err.message) : 'Unknown error during consent callback';
    clearCookie();
    return c.redirect(`${frontendBase}/c2c?c2c_error=${encodeURIComponent(msg)}`);
  }
}
