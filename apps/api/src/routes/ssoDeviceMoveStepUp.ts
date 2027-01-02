import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { refreshTokenFamilies, ssoProviders, ssoSessions, userSsoIdentities, users } from '../db/schema';
import {
  authMiddleware, requireInteractiveSession, requireMfa, requirePermission,
  requireScope, withAuthDbAccessContext, type AuthContext,
} from '../middleware/auth';
import { getRedis } from '../services/redis';
import { openServerSealedGrant, sealServerSealedGrant } from '../services/serverSealedGrant';
import { rateLimiter } from '../services/rate-limit';
import {
  buildAuthorizationUrl, exchangeCodeForTokens, generateNonce, generatePKCEChallenge,
  assertFreshIdpAuthentication, idpAssertedMfa, REAUTH_ID_TOKEN_CLOCK_TOLERANCE_SECONDS,
  verifyIdTokenSignature, type IDTokenClaims, type OIDCConfig,
} from '../services/sso';
import { getEffectiveMfaPolicy } from '../services/mfaPolicy';
import { mintStepUpGrant, moveOrgResourceDigest, stepUpGrantTtlSeconds } from '../services/mfaStepUpGrant';
import { authorizationResponseIssuerMatches } from '../services/ssoCallbackBinding';
import { checkSsoCallbackAddress, readSharedCallbackCutoff } from '../services/ssoCallbackAddress';
import { moveOrgStepUpResource } from './auth/schemas';
import { getCookieValue, writeAuthAudit } from './auth/helpers';

type Provider = typeof ssoProviders.$inferSelect;
type Binding = Pick<typeof ssoSessions.$inferSelect,
  'initiatingAuthEpoch' | 'initiatingMfaEpoch' | 'initiatingSessionId'>;
type BindingResult =
  | { ok: true; user: typeof users.$inferSelect; initiating: { authEpoch: number; mfaEpoch: number; sid: string } }
  | { ok: false; reason: string };

interface Dependencies {
  getOIDCConfig: (provider: Provider) => OIDCConfig;
  validateSessionBinding: (binding: Binding, provider: Provider, userId: string) => Promise<BindingResult>;
  signState: (state: string) => string | null;
  callbackUri: (provider: Provider) => string;
}

interface Attempt {
  state: string;
  requestId: string;
  userId: string;
  sid: string;
  partnerId: string;
  authEpoch: number;
  mfaEpoch: number;
  providerId: string;
  providerVersion: number;
  issuer: string;
  acr: string;
  identityId: string;
  externalId: string;
  resourceDigest: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  startedAt: number;
  expiresAt: number;
  result: { status: 'pending' } | { status: 'failed'; unavailable: boolean }
    | { status: 'complete'; stepUpGrantId: string };
}

const PREFIX = 'device-move:';
const TTL = 5 * 60;
const TOKEN_CLOCK_SKEW_SECONDS = 120;
const startSchema = z.object({
  providerId: z.string().uuid(),
  resource: moveOrgStepUpResource.strict(),
}).strict();
const randomHandle = () => randomBytes(32).toString('hex');
const resultKey = (id: string) => `sso:device-move:result:${id}`;
/** The stored attempt, sealed by the API and bound to its key: a value written by anything else reads as expired. */
const sealAttempt = (attempt: Attempt) =>
  sealServerSealedGrant('sso-device-move-attempt', resultKey(attempt.requestId), { ...attempt }, { ttlSeconds: TTL + 1 });
function openAttempt(requestId: string, raw: string): Attempt | null {
  const opened = openServerSealedGrant('sso-device-move-attempt', resultKey(requestId), raw);
  return opened.ok ? opened.claims as unknown as Attempt : null;
}
const stateKey = (state: string) => `sso:device-move:state:${state}`;
const cookieName = (state: string) => `breeze_sso_device_move_${state.slice(PREFIX.length)}`;
const cookiePath = '/api/v1/sso/callback';
const compareDelete = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;
const compareReplace = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
  return 1
end
return 0`;

function eligible(provider: Provider, partnerId: string): boolean {
  return provider.type === 'oidc' && provider.status === 'active'
    && provider.partnerId === partnerId && provider.orgId === null
    && provider.trustsIdpMfa === true && !!provider.issuer
    && typeof provider.stepUpAcr === 'string' && provider.stepUpAcr.trim().length > 0;
}

function validTokenTimes(claims: IDTokenClaims, startedAt: number): boolean {
  const now = Math.floor(Date.now() / 1000);
  // Match re-auth's bounded Entra leeway; auth_time independently proves freshness.
  return Number.isSafeInteger(claims.iat)
    && claims.iat >= Math.floor(startedAt / 1000) - REAUTH_ID_TOKEN_CLOCK_TOLERANCE_SECONDS
    && claims.iat <= now + TOKEN_CLOCK_SKEW_SECONDS
    && Number.isFinite(claims.exp) && claims.exp > now - REAUTH_ID_TOKEN_CLOCK_TOLERANCE_SECONDS
    && claims.exp > claims.iat
    && Number.isSafeInteger(claims.auth_time)
    && assertFreshIdpAuthentication(claims, startedAt).ok;
}

function cookie(state: string, value: string, maxAge: number): string {
  return `${cookieName(state)}=${encodeURIComponent(value)}; Path=${cookiePath}; HttpOnly; SameSite=Lax${process.env.NODE_ENV === 'production' ? '; Secure' : ''}; Max-Age=${maxAge}`;
}

function matchesCaller(attempt: Attempt, auth: AuthContext): boolean {
  return auth.scope === 'partner' && auth.partnerId === attempt.partnerId
    && auth.user.id === attempt.userId && auth.token?.sid === attempt.sid
    && auth.token.aep === attempt.authEpoch && auth.token.mep === attempt.mfaEpoch;
}

function failure(c: Context, error: string, status: 400 | 401 | 403 | 404 | 410 | 429 | 503) {
  const code = status === 503 ? 'SSO_DEVICE_MOVE_UNAVAILABLE'
    : status === 410 ? 'SSO_DEVICE_MOVE_EXPIRED'
      : status === 429 ? 'SSO_DEVICE_MOVE_RATE_LIMITED' : 'SSO_DEVICE_MOVE_REJECTED';
  return c.json({ error, code }, status);
}

/**
 * This ceremony cannot create identities or sessions. Its only output is an
 * existing, resource-bound device_move_org grant for the initiating session.
 */
export function createDeviceMoveSsoStepUp(deps: Dependencies) {
  const routes = new Hono();
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  routes.use('*', authMiddleware);
  routes.use('*', (c, next) => requireInteractiveSession()(c, next));
  // Discovery remains harmless and empty for callers who can only use local
  // verification. The start and result surfaces are strictly partner-only.
  const localDiscovery = (c: Context) =>
    c.req.path.endsWith('/options') && (c.get('auth') as AuthContext).scope !== 'partner';
  const partnerScope = requireScope('partner');
  const devicesWrite = requirePermission('devices', 'write');
  const organizationsWrite = requirePermission('organizations', 'write');
  const mfa = requireMfa();
  routes.use('*', (c, next) => localDiscovery(c) ? next() : partnerScope(c, next));
  routes.use('/options', (c, next) => localDiscovery(c) ? next() : devicesWrite(c, next));
  routes.use('/options', (c, next) => localDiscovery(c) ? next() : organizationsWrite(c, next));
  routes.use('/start', devicesWrite, organizationsWrite);
  routes.use('/result/:requestId', devicesWrite, organizationsWrite);
  routes.use('*', (c, next) => localDiscovery(c) ? next() : mfa(c, next));

  const system = <T>(fn: () => Promise<T>) =>
    runOutsideDbContext(() => withSystemDbAccessContext(fn));

  async function policyAllows(userId: string, partnerId: string): Promise<boolean> {
    const policy = await getEffectiveMfaPolicy(
      { scope: 'partner', userId, partnerId, orgId: null },
      { failClosed: true, failClosedMethods: true },
    );
    return policy.idpStepUpAllowed === true;
  }

  function audit(c: Context, actor: { userId: string; partnerId: string; providerId?: string },
    granted: boolean, reason?: string) {
    writeAuthAudit(c, {
      userId: actor.userId, partnerId: actor.partnerId,
      action: granted ? 'auth.mfa.stepup.granted' : 'auth.mfa.stepup.failed',
      result: granted ? 'success' : 'failure', reason,
      details: { providerId: actor.providerId, method: 'idp_step_up', operation: 'device_move_org' },
    });
  }

  async function providerAndLink(providerId: string, userId: string) {
    // Providers/links can be hidden from the partner request's RLS view.
    // Admission below still requires the exact authenticated partner axis.
    return system(async () => {
      const [provider] = await db.select().from(ssoProviders).where(eq(ssoProviders.id, providerId)).limit(1);
      const identities = await db.select().from(userSsoIdentities).where(and(
        eq(userSsoIdentities.providerId, providerId), eq(userSsoIdentities.userId, userId),
      )).limit(2);
      const identity = identities.length === 1 ? identities[0] : undefined;
      return { provider, identity };
    });
  }

  async function liveBinding(attempt: Attempt, provider: Provider): Promise<boolean> {
    const binding = await deps.validateSessionBinding({
      initiatingAuthEpoch: attempt.authEpoch,
      initiatingMfaEpoch: attempt.mfaEpoch,
      initiatingSessionId: attempt.sid,
    }, provider, attempt.userId);
    if (!binding.ok) return false;
    // The existing helper checks family liveness but predates ownership checks.
    const [family] = await db.select({ userId: refreshTokenFamilies.userId })
      .from(refreshTokenFamilies).where(and(
        eq(refreshTokenFamilies.familyId, attempt.sid),
        eq(refreshTokenFamilies.userId, attempt.userId),
      )).limit(1);
    return family?.userId === attempt.userId;
  }

  async function pinnedAuthority(attempt: Attempt): Promise<Provider | null> {
    if (!await policyAllows(attempt.userId, attempt.partnerId)) return null;
    const { provider, identity } = await providerAndLink(attempt.providerId, attempt.userId);
    if (!provider || !eligible(provider, attempt.partnerId)
      || provider.configVersion !== attempt.providerVersion || provider.issuer !== attempt.issuer
      || provider.stepUpAcr !== attempt.acr || !identity || identity.id !== attempt.identityId
      || identity.externalId !== attempt.externalId) return null;
    return provider;
  }

  routes.get('/options', async (c) => {
    const auth = c.get('auth') as AuthContext;
    if (auth.scope !== 'partner' || !auth.partnerId) return c.json({ providers: [] });
    try {
      if (!await policyAllows(auth.user.id, auth.partnerId)) return c.json({ providers: [] });
      const providers = await system(async () => db.select({ provider: ssoProviders })
        .from(ssoProviders).innerJoin(userSsoIdentities, and(
          eq(userSsoIdentities.providerId, ssoProviders.id),
          eq(userSsoIdentities.userId, auth.user.id),
        )).where(eq(ssoProviders.partnerId, auth.partnerId!)));
      const counts = new Map<string, number>();
      for (const { provider } of providers) counts.set(provider.id, (counts.get(provider.id) ?? 0) + 1);
      return c.json({ providers: providers.filter(({ provider }) =>
        counts.get(provider.id) === 1 && eligible(provider, auth.partnerId!))
        .map(({ provider }) => ({ id: provider.id, name: provider.name })) });
    } catch {
      return failure(c, 'Verification service unavailable', 503);
    }
  });

  routes.post('/start', async (c) => {
    const auth = c.get('auth') as AuthContext;
    const body = await c.req.json().catch(() => null);
    const parsed = startSchema.safeParse(body);
    const reject = (error: string, status: 400 | 401 | 403 | 429 | 503) => {
      audit(c, { userId: auth.user.id, partnerId: auth.partnerId!,
        providerId: parsed.success ? parsed.data.providerId : undefined }, false, error);
      return failure(c, error, status);
    };
    if (!parsed.success) return reject('Invalid device move verification request', 400);
    try {
      if (!await policyAllows(auth.user.id, auth.partnerId!)) {
        return reject('Identity provider step-up is disabled by partner policy', 403);
      }
      const redis = getRedis();
      if (!redis) return reject('Verification service unavailable', 503);
      const rate = await runOutsideDbContext(() => rateLimiter(redis, `sso:device-move:start:${auth.user.id}`, 5, 5 * 60, 1, {
        onStoreUnavailable: () => { throw new Error('Verification throttle unavailable'); },
      }));
      if (!rate.allowed) return reject('Too many verification attempts', 429);
      const { provider, identity } = await providerAndLink(parsed.data.providerId, auth.user.id);
      if (!provider || !eligible(provider, auth.partnerId!) || !identity) {
        return reject('Provider is not eligible for device move verification', 403);
      }
      if (!auth.token?.sid || auth.token.aep == null || auth.token.mep == null) {
        return reject('Live session required', 401);
      }
      const state = `${PREFIX}${randomHandle()}`;
      const signature = deps.signState(state);
      if (!signature) return reject('Verification service unavailable', 503);
      const pkce = generatePKCEChallenge();
      const attempt: Attempt = {
        state, requestId: randomHandle(), userId: auth.user.id, sid: auth.token.sid,
        partnerId: auth.partnerId!, authEpoch: auth.token.aep, mfaEpoch: auth.token.mep,
        providerId: provider.id, providerVersion: provider.configVersion, issuer: provider.issuer!,
        acr: provider.stepUpAcr!, identityId: identity.id, externalId: identity.externalId,
        resourceDigest: moveOrgResourceDigest(parsed.data.resource), nonce: generateNonce(),
        codeVerifier: pkce.codeVerifier, redirectUri: deps.callbackUri(provider),
        startedAt: Date.now(), expiresAt: Date.now() + TTL * 1000, result: { status: 'pending' },
      };
      if (!await withAuthDbAccessContext(auth, () => liveBinding(attempt, provider))) {
        return reject('Live session required', 401);
      }
      const authUrl = buildAuthorizationUrl({
        config: deps.getOIDCConfig(provider), state, nonce: attempt.nonce,
        redirectUri: attempt.redirectUri, pkce, maxAge: 0,
        acrValues: attempt.acr,
        claims: { id_token: { acr: { essential: true, value: attempt.acr }, amr: { essential: true } } },
      });
      await redis.setex(resultKey(attempt.requestId), TTL, sealAttempt(attempt));
      await redis.setex(stateKey(state), TTL, attempt.requestId);
      c.header('Set-Cookie', cookie(state, signature, TTL), { append: true });
      return c.json({ authUrl, requestId: attempt.requestId });
    } catch {
      return reject('Verification service unavailable', 503);
    }
  });

  routes.get('/result/:requestId', async (c) => {
    const auth = c.get('auth') as AuthContext;
    const requestId = c.req.param('requestId');
    if (!/^[a-f0-9]{64}$/.test(requestId)) return failure(c, 'Verification not found', 404);
    try {
      const redis = getRedis();
      if (!redis) return failure(c, 'Verification service unavailable', 503);
      const rate = await runOutsideDbContext(() => rateLimiter(redis, `sso:device-move:poll:${auth.user.id}`, 120, 60, 1, {
        onStoreUnavailable: () => { throw new Error('Verification throttle unavailable'); },
      }));
      if (!rate.allowed) return failure(c, 'Too many verification requests', 429);
      const raw = await redis.get(resultKey(requestId));
      if (!raw) return failure(c, 'Verification expired or already collected', 410);
      const attempt = openAttempt(requestId, raw);
      if (!attempt) return failure(c, 'Verification expired or already collected', 410);
      if (!matchesCaller(attempt, auth)) return failure(c, 'Verification not found', 404);
      if (Date.now() >= attempt.expiresAt) return failure(c, 'Verification expired', 410);
      const provider = await pinnedAuthority(attempt);
      if (!provider || !await withAuthDbAccessContext(auth, () => liveBinding(attempt, provider))) {
        return failure(c, 'Verification no longer authorized', 403);
      }
      if (Date.now() >= attempt.expiresAt) return failure(c, 'Verification expired', 410);
      if (attempt.result.status === 'pending') return c.json({ status: 'pending' }, 202);
      if (!await redis.eval(compareDelete, 1, resultKey(requestId), raw)) {
        return failure(c, 'Verification expired or already collected', 410);
      }
      if (attempt.result.status === 'failed') {
        return c.json({ error: 'Identity provider verification failed', code: 'SSO_DEVICE_MOVE_VERIFICATION_FAILED' },
          attempt.result.unavailable ? 503 : 403);
      }
      return c.json({ stepUpGrantId: attempt.result.stepUpGrantId });
    } catch {
      return failure(c, 'Verification service unavailable', 503);
    }
  });

  const isState = (state: string | undefined): boolean => !!state?.startsWith(PREFIX);

  async function handleCallback(c: Context, routeProviderId: string | null): Promise<Response> {
    c.header('Cache-Control', 'no-store');
    const state = c.req.query('state') ?? '';
    if (!/^device-move:[a-f0-9]{64}$/.test(state)) return c.text('Invalid verification callback.', 400);
    const signature = deps.signState(state);
    const supplied = getCookieValue(c.req.header('cookie'), cookieName(state));
    const expectedBytes = Buffer.from(signature ?? '');
    const suppliedBytes = Buffer.from(supplied ?? '');
    if (!signature || !supplied || expectedBytes.length !== suppliedBytes.length
      || !timingSafeEqual(expectedBytes, suppliedBytes)) {
      return c.text('Invalid verification browser binding.', 403);
    }
    c.header('Set-Cookie', cookie(state, '', 0), { append: true });
    let recordUnavailable: (() => Promise<unknown>) | undefined;
    try {
      const redis = getRedis();
      if (!redis) return c.text('Verification service unavailable.', 503);
      const requestId = await redis.get(stateKey(state));
      if (!requestId) return c.text('Verification expired or already completed.', 410);
      const raw = await redis.get(resultKey(requestId));
      if (!raw) return c.text('Verification expired or already completed.', 410);
      const attempt = openAttempt(requestId, raw);
      if (!attempt) return c.text('Verification expired or already completed.', 410);
      if (attempt.state !== state || attempt.result.status !== 'pending' || Date.now() >= attempt.expiresAt) {
        return c.text('Verification expired or already completed.', 410);
      }
      // Keep the claim through the absolute deadline, even when exchange fails.
      const claim = await redis.set(`${stateKey(state)}:claimed`, '1', 'EX', TTL, 'NX');
      if (claim !== 'OK') return c.text('Verification already completed.', 409);
      let audited = false;
      const recordAudit = (granted: boolean, reason?: string) => {
        if (audited) return;
        audit(c, attempt, granted, reason);
        audited = true;
      };
      recordUnavailable = () => {
        recordAudit(false, 'verification_unavailable');
        return redis.eval(compareReplace, 1, resultKey(requestId), raw,
          sealAttempt({ ...attempt, result: { status: 'failed', unavailable: true } }));
      };
      const fail = async (status: 400 | 403 | 410 | 503, reason = 'verification_rejected') => {
        recordAudit(false, reason);
        attempt.result = { status: 'failed', unavailable: status === 503 };
        await redis.eval(compareReplace, 1, resultKey(requestId), raw, sealAttempt(attempt));
        return c.text(status === 503 ? 'Verification service unavailable.' : 'Identity provider verification failed.', status);
      };
      const provider = await pinnedAuthority(attempt);
      if (!provider) return await fail(403);
      const address = checkSsoCallbackAddress({
        routeProviderId, sessionProviderId: attempt.providerId, providerMode: provider.redirectUriMode,
        isTest: false, now: new Date(), cutoff: readSharedCallbackCutoff(),
      });
      if (!address.ok || deps.callbackUri(provider) !== attempt.redirectUri
        || !authorizationResponseIssuerMatches(attempt.issuer, c.req.query('iss'))
        || c.req.query('error') || !c.req.query('code')) return await fail(400);

      // No request/system DB context spans the IdP's network calls.
      const config = deps.getOIDCConfig(provider);
      let tokens;
      try {
        tokens = await runOutsideDbContext(() => exchangeCodeForTokens({
          config, code: c.req.query('code')!, redirectUri: attempt.redirectUri, codeVerifier: attempt.codeVerifier,
        }));
      } catch {
        return await fail(503, 'token_exchange_unavailable');
      }
      const idToken = tokens.id_token;
      if (!idToken) return await fail(403, 'id_token_missing');
      let claims;
      try {
        claims = await runOutsideDbContext(() => verifyIdTokenSignature(
          idToken, config, attempt.nonce,
          { clockToleranceSeconds: REAUTH_ID_TOKEN_CLOCK_TOLERANCE_SECONDS, mode: 'reauth' },
        ));
      } catch {
        return await fail(403, 'id_token_rejected');
      }
      if (claims.sub !== attempt.externalId || claims.iss !== attempt.issuer
        || !validTokenTimes(claims, attempt.startedAt)
        || claims.acr !== attempt.acr || !idpAssertedMfa(claims)
      ) return await fail(403);
      if (Date.now() >= attempt.expiresAt) return await fail(410);
      const currentProvider = await pinnedAuthority(attempt);
      if (!currentProvider || !await system(() => liveBinding(attempt, currentProvider))) return await fail(403);
      if (Date.now() >= attempt.expiresAt) return await fail(410);
      const stepUpGrantId = await mintStepUpGrant({
        operation: 'device_move_org', userId: attempt.userId, sid: attempt.sid,
        authEpoch: attempt.authEpoch, mfaEpoch: attempt.mfaEpoch, resourceDigest: attempt.resourceDigest,
      });
      if (!stepUpGrantId) return await fail(503);
      attempt.expiresAt = Math.min(attempt.expiresAt, Date.now() + stepUpGrantTtlSeconds('device_move_org') * 1000);
      attempt.result = { status: 'complete', stepUpGrantId };
      if (!await redis.eval(compareReplace, 1, resultKey(requestId), raw, sealAttempt(attempt))) {
        recordAudit(false, 'verification_expired');
        return c.text('Verification expired.', 410);
      }
      recordAudit(true);
      return c.text('Verification complete. You can close this window.');
    } catch {
      // A database/provider failure should terminate the opener's pending
      // state too. If Redis itself is unavailable the poll endpoint gives 503.
      try { await recordUnavailable?.(); } catch { /* Redis failure remains fail-closed. */ }
      return c.text('Verification service unavailable.', 503);
    }
  }

  return { routes, isState, handleCallback };
}
