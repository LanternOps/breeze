import { Provider, type Configuration } from 'oidc-provider';
import { OIDC_PROVIDER_ROUTES } from './providerRoutes';
import * as Sentry from '@sentry/node';
import {
  OAUTH_COOKIE_SECRET,
  OAUTH_CONSENT_URL_BASE,
  OAUTH_DCR_ENABLED,
  OAUTH_CIMD_ENABLED,
  OAUTH_DCR_REQUIRE_IAT,
  OAUTH_ISSUER,
  OAUTH_RESOURCE_URL,
} from '../config/env';
import { BreezeOidcAdapter } from './adapter';
import { createOauthErrorRenderer } from './errorPage';
import { cimdAllowFetch, createOidcProviderFetch } from './cimdPolicy';
import { cimdAllowClient } from './cimdClients';
import { findAccount } from './findAccount';
import { loadJwks } from './keys';
import {
  writeOAuthRevocationMarkerDurably,
  type OAuthRevocationMarkerResult,
} from './revocationRetry';
import { ALL_MCP_SCOPES, computeEffectiveMcpScopes, resolveGrantContext } from './effectiveScopes';
import { isSentryEnabled } from '../services/sentry';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  approvalRequests,
  oauthAuthorizationCodes,
  oauthClientBlocks,
  oauthClientPartnerGrants,
  oauthClients,
  oauthGrants,
  oauthInteractions,
  oauthRefreshTokens,
  oauthSessions,
  users,
} from '../db/schema';
import { eq, isNull, lt, or, sql, and as drizzleAnd } from 'drizzle-orm';
import { ERROR_IDS, logOauthError } from './log';
import { createGrantErrorLogger, grantErrorContext } from './grantErrorLog';
import { installRotationSuccessorIds } from './refreshRotationGrace';
import { recordRefreshRetry } from '../services/connectionHealth/oauthRetryCounter';
import { assertActiveTenantContext } from '../services/tenantStatus';
import { pruneInCtidBatches, type BatchedPruneResult } from '../jobs/retentionBatch';

let providerInstance: Provider | null = null;
// The hook feeds the connection-health "still retrying" detail (W4).
/** Exported for provider.test.ts (the hook wiring); the provider registers it on `grant.error`. */
export const logProviderGrantError = createGrantErrorLogger({ onRefreshTokenNotFound: (clientId) => recordRefreshRetry(clientId) });

// Shared AccessToken TTL. Used for the JWT exp AND as the TTL for the
// grant-revocation cache marker (see revocationCache.revokeGrant) so the
// marker outlives every JWT derived from the grant.
//
// 30 minutes (#2363): the original 600s meant every MCP client had to run
// a silent refresh 6×/hour, which turned any refresh-path bug into a
// 10-minute session cap and multiplied refresh traffic. Revocation
// latency is bounded by the revocation cache (per-jti + per-grant
// markers checked by bearer middleware on every request), not by this
// TTL, so raising it does not extend the residual-access window after an
// explicit revoke. Keep GRANT_REVOCATION_TTL_SECONDS in adapter.ts >= this
// value (enforced by a test in provider.test.ts).
export const ACCESS_TOKEN_TTL_SECONDS = 1800;
export const REFRESH_TOKEN_TTL_SECONDS = 14 * 24 * 60 * 60;

// DCR cleanup TTL: a registered OAuth client that has never been used and
// is not bound to a partner is considered abandoned after this many ms.
export const DCR_STALE_CLIENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const OAUTH_LIFECYCLE_ROW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// An interaction only bridges /oauth/auth to the consent page and back; 15
// minutes covers signing in and deciding. Each anonymous authorize request
// for a valid client writes one row, so it must not outlive its purpose.
export const OAUTH_INTERACTION_TTL_SECONDS = 15 * 60;

/**
 * Garbage-collect DCR-registered OAuth clients that were never used.
 *
 * M-B5 (audit 2026-04-24): with `OAUTH_DCR_ENABLED=true` and
 * `initialAccessToken: false`, anyone can call POST /oauth/reg and create
 * a new client. Without GC, the table grows unbounded and abandoned client
 * IDs accumulate forever. We delete clients that:
 *   - were created more than DCR_STALE_CLIENT_TTL_MS ago (default 7 days),
 *   - have not been used since that same cutoff — either never
 *     (`last_used_at IS NULL`) or not within the TTL
 *     (`last_used_at < cutoff`). A client that was used once and then
 *     abandoned is just as dead as one that was never used (#5610); the
 *     no-live-credential guards below are what keep an in-use client alive,
 *     and `touchClientLastUsed` re-stamps on every token issuance, AND
 *   - are not bound to a partner (`partner_id IS NULL`) — partner-bound
 *     clients represent a deliberate enterprise registration that should
 *     never be GC'd by time alone.
 *
 * Returns the number of rows deleted. Safe to call concurrently — the
 * SELECT-then-DELETE is a single SQL statement, no locks held across calls.
 *
 * Scheduling: wired via `jobs/oauthCleanup.ts` as a daily BullMQ cron at
 * 03:00 UTC. `initializeOauthCleanupWorker` is registered in the API
 * worker registry (`apps/api/src/index.ts`). Multi-replica safe via a
 * fixed `jobId`. Disable in an emergency with `OAUTH_CLEANUP_ENABLED=false`.
 *
 * Hardening (Task 21, May 2026): the registration endpoint now defaults
 * OFF (`OAUTH_DCR_ENABLED=false`). When ON in production it must declare an
 * anti-spam posture — EITHER `OAUTH_DCR_REQUIRE_IAT=true` (gate on an initial-
 * access-token) OR `OAUTH_DCR_ALLOW_ANONYMOUS=true` (deliberately permit
 * anonymous DCR — the required posture for public MCP clients like Claude,
 * which cannot supply an IAT). This GC is one of the compensating controls
 * that bounds the spam risk when anonymous registration is allowed.
 */
export async function cleanupStaleOauthClients(
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - DCR_STALE_CLIENT_TTL_MS);
  // Date objects bound inside raw `sql` template fragments have no column-type
  // context, so postgres-js cannot serialize them and throws ERR_INVALID_ARG_TYPE.
  // Drizzle helpers like lt() above are fine because they know the column type.
  const nowIso = now.toISOString();
  const deleted = await db
    .delete(oauthClients)
    .where(
      drizzleAnd(
        lt(oauthClients.createdAt, cutoff),
        or(
          isNull(oauthClients.lastUsedAt),
          lt(oauthClients.lastUsedAt, cutoff),
        ),
        isNull(oauthClients.partnerId),
        // B-W03 (#6157, D-B20) tombstones, for every client kind: a disabled
        // client, one an org has blocked, and one an approval request names
        // are never aged out. A stable CIMD URL would otherwise erase its own
        // disable/blocks by re-materialising, and approval_requests'
        // FK has no ON DELETE, so one such row would fail the whole delete.
        isNull(oauthClients.disabledAt),
        sql`NOT EXISTS (
          SELECT 1 FROM ${oauthClientBlocks}
          WHERE ${oauthClientBlocks.clientId} = ${oauthClients.id}
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${approvalRequests}
          WHERE ${approvalRequests.requestingClientId} = ${oauthClients.id}
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${oauthClientPartnerGrants}
          WHERE ${oauthClientPartnerGrants.clientId} = ${oauthClients.id}
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${oauthGrants}
          WHERE ${oauthGrants.clientId} = ${oauthClients.id}
          AND ${oauthGrants.expiresAt} >= ${nowIso}
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${oauthAuthorizationCodes}
          WHERE ${oauthAuthorizationCodes.clientId} = ${oauthClients.id}
          AND ${oauthAuthorizationCodes.expiresAt} >= ${nowIso}
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${oauthRefreshTokens}
          WHERE ${oauthRefreshTokens.clientId} = ${oauthClients.id}
          AND ${oauthRefreshTokens.revokedAt} IS NULL
          AND ${oauthRefreshTokens.expiresAt} >= ${nowIso}
        )`,
      ),
    )
    .returning({ id: oauthClients.id });
  return deleted.length;
}

// Per-run bound on the interaction sweep: 20 batches of 5,000 rows. A larger
// backlog is left for the next run, ten minutes later.
const OAUTH_INTERACTION_CLEANUP_BATCH_SIZE = 5_000;
const OAUTH_INTERACTION_CLEANUP_MAX_BATCHES = 20;

/**
 * Delete interaction rows already past their expiry. Unlike the daily
 * lifecycle prune there is no retention window: an expired interaction can
 * never be resumed. Run every few minutes by jobs/oauthCleanup.ts, in bounded
 * ctid batches that each commit on their own (jobs/retentionBatch.ts); the
 * caller must not wrap it in a DB context.
 */
export async function cleanupExpiredOauthInteractions(now: Date = new Date()): Promise<BatchedPruneResult> {
  return pruneInCtidBatches({
    table: 'oauth_interactions',
    where: sql`expires_at < ${now.toISOString()}::timestamptz`,
    batchSize: OAUTH_INTERACTION_CLEANUP_BATCH_SIZE,
    maxBatches: OAUTH_INTERACTION_CLEANUP_MAX_BATCHES,
    label: 'oauthCleanup.interactions',
  });
}

export type OauthLifecycleCleanupCounts = {
  authCodes: number;
  interactions: number;
  sessions: number;
  grants: number;
  refreshTokens: number;
};

export async function cleanupExpiredOauthLifecycleRows(
  now: Date = new Date(),
  retentionMs: number = OAUTH_LIFECYCLE_ROW_RETENTION_MS,
): Promise<OauthLifecycleCleanupCounts> {
  const cutoff = new Date(now.getTime() - retentionMs);
  // See note in cleanupStaleOauthClients: Dates bound inside raw `sql` need
  // explicit ISO string conversion since postgres-js has no column-type hint.
  const nowIso = now.toISOString();
  const cutoffIso = cutoff.toISOString();

  const [authCodes, interactions, sessions, grants, refreshTokens] = await Promise.all([
    db.delete(oauthAuthorizationCodes)
      .where(lt(oauthAuthorizationCodes.expiresAt, cutoff))
      .returning({ id: oauthAuthorizationCodes.id }),
    db.delete(oauthInteractions)
      .where(lt(oauthInteractions.expiresAt, cutoff))
      .returning({ id: oauthInteractions.id }),
    db.delete(oauthSessions)
      .where(lt(oauthSessions.expiresAt, cutoff))
      .returning({ id: oauthSessions.id }),
    db.delete(oauthGrants)
      .where(drizzleAnd(
        lt(oauthGrants.expiresAt, cutoff),
        sql`NOT EXISTS (
          SELECT 1 FROM ${oauthRefreshTokens}
          WHERE ${oauthRefreshTokens.payload}->>'grantId' = ${oauthGrants.id}
          AND ${oauthRefreshTokens.revokedAt} IS NULL
          AND ${oauthRefreshTokens.expiresAt} >= ${nowIso}
        )`,
      ))
      .returning({ id: oauthGrants.id }),
    db.delete(oauthRefreshTokens)
      .where(sql`(
        ${oauthRefreshTokens.expiresAt} < ${cutoffIso}
        OR (
          ${oauthRefreshTokens.revokedAt} IS NOT NULL
          AND ${oauthRefreshTokens.revokedAt} < ${cutoffIso}
        )
      )`)
      .returning({ id: oauthRefreshTokens.id }),
  ]);

  return {
    authCodes: authCodes.length,
    interactions: interactions.length,
    sessions: sessions.length,
    grants: grants.length,
    refreshTokens: refreshTokens.length,
  };
}

export interface OAuthAccessClaims extends Record<string, unknown> {
  partner_id: string | null;
  org_id: string | null;
  grant_id: string | null;
  auth_epoch: number;
}

export async function buildExtraTokenClaims(
  ctx: any,
  token: any,
): Promise<OAuthAccessClaims> {
  const grant: any = ctx.oidc?.entities?.Grant;
  if (!grant) {
    throw new Error('Could not resolve authoritative OAuth Grant for access token mint');
  }
  // The Grant instance's id is on `.jti` (oidc-provider's BaseToken sets jti
  // on every persisted entity). We can't read meta off `grant.breeze` because
  // Grant.IN_PAYLOAD doesn't include `breeze`, so unknown fields are dropped
  // on save and never restored on find. The side-table in adapter.ts is keyed
  // by that same jti — set in the consent route, read here at token mint.
  const grantId: string | undefined = grant.jti ?? grant.grantId;
  // First try the in-memory cache (warm path: same process as consent), then
  // fall back to the DB row for refresh-token grants that span an API
  // restart between consent and the next token exchange.
  const accountId = typeof grant.accountId === 'string' && grant.accountId.length > 0
    ? grant.accountId
    : null;
  if (!accountId) {
    throw new Error('OAuth Grant has no authoritative account for access token mint');
  }
  const tokenAccountId = typeof token?.accountId === 'string' && token.accountId.length > 0
    ? token.accountId
    : null;
  if (tokenAccountId && tokenAccountId !== accountId) {
    throw new Error('OAuth Grant and access token account mismatch');
  }

  const durableGrant = grantId ? await resolveGrantContext(grantId) : null;
  const meta = durableGrant
    ? { partner_id: durableGrant.partnerId, org_id: durableGrant.orgId }
    : undefined;
  // Invariant: no null-claim JWT EVER leaves the server. If a grant_id is
  // present (the only case that produces a real access token), we must be
  // able to resolve its tenancy — otherwise bearer middleware would later
  // reject every request with a confusing 401 and the JWT itself would be
  // unreachable to refresh. Throw here so token mint fails with
  // `server_error` (surfaced by the `server_error` event listener below)
  // and the client can retry; better an immediate hard failure than a
  // silently broken token.
  if (grantId && (!meta || !meta.partner_id)) {
    const err = new Error(`OAuth grant meta missing for grant_id=${grantId}`);
    logOauthError({
      errorId: ERROR_IDS.OAUTH_GRANT_META_LOOKUP_FAILED,
      message: 'extraTokenClaims could not resolve grant meta; refusing to mint null-claim JWT',
      err,
      context: { grantId },
    });
    throw err;
  }

  // The persisted Grant account is the authoritative user identity for the
  // mint. Resolve its live row under an explicit system context because the
  // oidc-provider callback does not carry the API request's user DB context
  // and users is protected by forced RLS. The primary-key lookup is mandatory:
  // no cache or claim may replace current status/auth_epoch proof.
  const [liveUser] = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          id: users.id,
          status: users.status,
          authEpoch: users.authEpoch,
        })
        .from(users)
        .where(eq(users.id, accountId))
        .limit(1),
    ),
  );
  if (!liveUser || liveUser.status !== 'active') {
    throw new Error('Could not prove an active OAuth user for access token mint');
  }

  if (meta?.partner_id) {
    await assertActiveTenantContext({
      scope: meta.org_id ? 'organization' : 'partner',
      partnerId: meta.partner_id,
      orgId: meta.org_id,
    });
  }
  return {
    partner_id: meta?.partner_id ?? null,
    org_id: meta?.org_id ?? null,
    // Surface the Grant id as a top-level JWT claim so bearer middleware can
    // check it against the grant-revocation cache. Without this, revoking a
    // refresh token (or deleting a connected app) would not invalidate the
    // ~10-minute access tokens already minted from the same grant.
    grant_id: grantId ?? null,
    auth_epoch: liveUser.authEpoch,
  };
}

// Master list of MCP scopes this provider knows how to issue now lives in
// effectiveScopes.ts (the shared home for scope-policy logic); re-exported
// here for backward compatibility with existing importers of `./provider`.
export { ALL_MCP_SCOPES };

/**
 * Resolve the partner_id for a resource-server scope calculation when NO
 * OAuth Grant is present on the request — e.g. the very first `/oauth/auth`
 * resource-indicator check before consent has happened, or a
 * client_credentials-style flow that never creates a Grant. Falls back to
 * the Client entity's partner binding. Our adapter stores that binding on
 * `oauth_clients.partner_id`; oidc-provider doesn't project that onto the
 * Client entity by default but our Client metadata carries `partner_id`
 * where set (see adapter.ts Client projection). Probe a couple of
 * conventional locations defensively. Returns null when no partner binding
 * is resolvable.
 *
 * Grant-bearing requests MUST NOT use this function — `resolveGrantContext`
 * (effectiveScopes.ts) is the only authoritative tenancy source once a
 * Grant exists (MCP-OAUTH-02: a sync, cache-only Grant lookup here missed
 * the async DB fallback and returned null partner after a restart, which
 * `resolveAllowedMcpScopes(null)` then treated as "issue every MCP scope").
 */
export function resolvePartnerIdForResourceServerInfo(
  ctx: any,
  client: any,
): string | null {
  const fromClient =
    client?.partner_id ??
    client?.partnerId ??
    ctx?.oidc?.client?.partner_id ??
    ctx?.oidc?.client?.partnerId;
  if (typeof fromClient === 'string' && fromClient.length > 0) return fromClient;
  return null;
}

/**
 * Compute the effective MCP scope string for a resource-server scope
 * calculation (initial `/oauth/auth` resource check, authorization_code
 * token exchange, and — critically — refresh-token exchange after an API
 * restart). Extracted from the `getResourceServerInfo` closure so it's unit
 * testable in isolation (see provider.test.ts).
 *
 * When a Grant is present, tenancy is resolved via `resolveGrantContext`
 * (async, DB-backed on a cache miss) — never the old sync, cache-only path.
 * A Grant with no durable partner tenancy throws `GrantTenancyError`, which
 * propagates out of this function, out of `getResourceServerInfo`, and
 * becomes a generic `server_error` OAuth response (oidc-provider's
 * `err_out` helper never exposes a thrown Error's message to the client —
 * see `lib/helpers/err_out.js`); the `server_error` listener wired in
 * `getProvider()` below logs the detail for on-call.
 */
export async function resolveMcpResourceServerScope(
  ctx: any,
  client: any,
): Promise<{ scope: string; partnerId: string | null; reduced: boolean }> {
  const grant: any = ctx?.oidc?.entities?.Grant;
  const grantId: string | undefined = grant ? (grant.jti ?? grant.grantId) : undefined;
  const hasGrant = !!grantId;

  const partnerId = hasGrant
    ? (await resolveGrantContext(grantId!))?.partnerId ?? null
    : resolvePartnerIdForResourceServerInfo(ctx, client);

  const allowed = await computeEffectiveMcpScopes({
    requested: [...ALL_MCP_SCOPES],
    partnerId,
    hasGrant,
  });

  return {
    scope: allowed.join(' '),
    partnerId,
    reduced: allowed.length < ALL_MCP_SCOPES.length,
  };
}

export async function handleRevocationSuccess(
  ctx: any,
  token: { sub?: string; accountId?: string; jti?: string; exp?: number },
  deps: {
    writeMarker?: typeof writeOAuthRevocationMarkerDurably;
    now?: () => number;
  } = {},
): Promise<void> {
  if (!token.jti || !token.exp) return;
  const nowMs = deps.now?.() ?? Date.now();
  const ttl = Math.max(token.exp - Math.floor(nowMs / 1000), 1);
  const userId = token.sub ?? token.accountId;
  if (!userId) {
    throw new Error('OAuth revocation marker owner is unavailable');
  }
  const writeMarker = deps.writeMarker ?? writeOAuthRevocationMarkerDurably;
  const result = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      writeMarker(db, {
        userId,
        markerType: 'jti',
        markerId: token.jti!,
        expiresAt: new Date((Math.floor(nowMs / 1000) + ttl) * 1000),
      }),
    ),
  ) as OAuthRevocationMarkerResult;
  if (result.status === 'retry_queued') {
    const clientId = (ctx?.oidc?.client?.clientId as string | undefined)
      ?? (ctx?.oidc?.entities?.Client?.clientId as string | undefined);
    logOauthError({
      errorId: ERROR_IDS.OAUTH_REVOCATION_CACHE_WRITE_FAILED,
      message: 'Revocation marker queued in handleRevocationSuccess',
      context: {
        markerType: 'jti',
        errorCode: result.errorCode,
        clientIdPresent: Boolean(clientId),
      },
    });
    throw new Error('OAuth revocation cache unavailable; durable retry queued');
  }
}

/**
 * The oidc-provider configuration, as a pure function of the key set (B-W03
 * #6157: extracted so the CIMD feature, the fetch wrapper and the RFC 9207
 * `iss` posture are testable without constructing a Provider).
 *
 * `iss` (RFC 9207): oidc-provider adds it to every code-flow success and
 * error redirect; nothing here may enable JARM (`jwtResponseModes`) or a
 * non-`code` response type, which is what keeps that true (provider.test.ts
 * pins it).
 */
export function buildOidcProviderConfiguration(
  jwks: Awaited<ReturnType<typeof loadJwks>>,
  opts: { cimdEnabled?: boolean; consentUrlBase?: string } = {},
): Configuration {
  const { cimdEnabled = OAUTH_CIMD_ENABLED, consentUrlBase = OAUTH_CONSENT_URL_BASE } = opts;
  return {
  adapter: BreezeOidcAdapter,
  clients: [],
  jwks,
  cookies: {
    keys: [OAUTH_COOKIE_SECRET],
    // Widen the interaction cookie path so the consent UI (`/oauth/consent`)
    // AND the consent backend (`/api/v1/oauth/interaction/...`) both receive
    // it. Without this, the browser would scope the cookie to /oauth/consent
    // only and the API endpoint that resumes the flow would never see it.
    short: { path: '/' },
    long: { path: '/' },
  },
  findAccount,
  enabledJWA: {
    idTokenSigningAlgValues: ['EdDSA'],
    requestObjectSigningAlgValues: ['EdDSA'],
    userinfoSigningAlgValues: ['EdDSA'],
    introspectionSigningAlgValues: ['EdDSA'],
    authorizationSigningAlgValues: ['EdDSA'],
  },
  // DCR clients (Claude.ai, ChatGPT, etc.) typically omit
  // id_token_signed_response_alg and inherit oidc-provider's default of
  // 'RS256'. Since enabledJWA only permits EdDSA, that default fails
  // validation with `invalid_client_metadata`. Override the per-client
  // defaults so DCR registrations succeed without the client knowing the
  // algorithm preference.
  clientDefaults: {
    id_token_signed_response_alg: 'EdDSA',
    // Force every DCR and CIMD client to be PUBLIC. The pre-handler in routes/oauth.ts
    // rejects an explicit non-`none` token_endpoint_auth_method, but a client
    // that OMITS the field would otherwise inherit oidc-provider's built-in
    // default of `client_secret_basic` and become CONFIDENTIAL — which is
    // exempt from the introspection deny-policy's `none` branch (a confidential
    // client may introspect other clients' tokens). Defaulting an omitted
    // value to `none` here keeps the "all DCR clients are public" invariant
    // whole alongside the explicit-rejection gate.
    token_endpoint_auth_method: 'none',
  },
  // oidc-provider's default `issueRefreshToken` returns false unless the
  // auth code's scopes include `offline_access`. The OIDC core spec then
  // silently drops `offline_access` from the request scope unless the
  // request explicitly carries `prompt=consent` (see oidc-provider's
  // `lib/actions/authorization/check_scope.js` and the `prompt` getter on
  // OIDCContext — `PARAM_LIST` always contains `'prompt'`, so the gate
  // simplifies to "did the request send prompt=consent?"). MCP clients in
  // the wild rarely send `prompt=consent`, so by default they never get a
  // refresh token, forcing re-consent every 10 minutes when the access
  // token expires. We override the gate to issue a refresh token whenever
  // the client is registered for the `refresh_token` grant — DCR-registered
  // clients default to `['authorization_code', 'refresh_token']` so this
  // covers everything the MCP installer registers, while still respecting
  // confidential-client config that explicitly disables refresh.
  issueRefreshToken: async (_ctx: any, client: any, _code: any) =>
    client.grantTypeAllowed('refresh_token'),
  features: {
    devInteractions: { enabled: false },
    // B-W03 (#6157, D-B20): Client ID Metadata Documents next to DCR. The
    // Breeze trust policy lives in cimdPolicy.ts / cimdClients.ts. The cache
    // floor is 5 min: Cache-Control no-store/no-cache below that is NOT
    // honoured, on purpose, to bound fetch amplification.
    clientIdMetadataDocument: {
      enabled: cimdEnabled,
      ack: 'draft-02',
      allowFetch: cimdAllowFetch,
      allowClient: cimdAllowClient,
      cacheDuration: { min: 300, max: 86400 },
    },
    // When OAUTH_DCR_REQUIRE_IAT=true, oidc-provider requires a valid
    // InitialAccessToken (issued out-of-band, e.g. via the dashboard) for
    // every POST /oauth/reg. This closes the public-spam vector that
    // ungated DCR opens up. validateConfig refuses boot in production if DCR
    // is enabled with neither OAUTH_DCR_REQUIRE_IAT nor
    // OAUTH_DCR_ALLOW_ANONYMOUS set (see config/validate.ts). Note runtime
    // gating here is driven SOLELY by OAUTH_DCR_REQUIRE_IAT —
    // OAUTH_DCR_ALLOW_ANONYMOUS is inert at this layer; it only satisfies
    // the boot-time anti-spam check, so don't wire it into this line.
    registration: { enabled: OAUTH_DCR_ENABLED, initialAccessToken: OAUTH_DCR_REQUIRE_IAT },
    registrationManagement: { enabled: OAUTH_DCR_ENABLED },
    revocation: { enabled: true },
    introspection: { enabled: true },
    resourceIndicators: {
      enabled: true,
      defaultResource: () => OAUTH_RESOURCE_URL,
      // M-B3 follow-up (audit 2026-04-24), hardened for MCP-OAUTH-01/02
      // (2026-07-11): per-tenant scope policy applied through the single
      // authoritative resolver in effectiveScopes.ts. If the partner has
      // `settings.oauth_scope_policy.mcp_allowed_scopes` set, we intersect
      // it with the issuable scope set; otherwise we issue all scopes
      // (back-compat). Partner lookup uses a short-TTL process-local
      // cache (see partnerScopePolicy.ts) so the hot path is still O(1)
      // after the first call per partner per minute. Grant tenancy
      // resolution (`resolveMcpResourceServerScope` -> `resolveGrantContext`)
      // is async and DB-backed on a cache miss — this is what makes a
      // refresh-token exchange after an API restart resolve the CURRENT
      // partner policy instead of silently reverting to "all scopes".
      getResourceServerInfo: async (ctx: any, resource: string, client: any) => {
        const { scope, partnerId, reduced } = await resolveMcpResourceServerScope(ctx, client);
        if (isSentryEnabled()) {
          Sentry.addBreadcrumb({
            category: 'oauth.scope',
            level: 'info',
            message: 'mcp_scope_issued',
            data: { resource, scope, partnerId, policyApplied: reduced },
          });
          if (reduced) {
            Sentry.addBreadcrumb({
              category: 'oauth.scope_policy',
              level: 'info',
              message: 'mcp_scope_reduced',
              data: {
                partnerId,
                resource,
                requested: ALL_MCP_SCOPES.join(' '),
                allowed: scope,
              },
            });
          }
          if (!partnerId) {
            // Only reachable for the documented grantless-legacy case
            // (no Grant yet, e.g. the initial /oauth/auth resource-
            // indicator check, or a client with no partner binding) —
            // a Grant with unresolvable tenancy now throws instead of
            // reaching here. Still worth a breadcrumb so operators
            // notice if this becomes a common case for the wrong reason.
            Sentry.addBreadcrumb({
              category: 'oauth.scope_policy',
              level: 'warning',
              message: 'mcp_scope_policy_no_partner',
              data: { resource, clientId: client?.clientId },
            });
          }
        }
        return {
          scope,
          accessTokenFormat: 'jwt' as const,
          accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
          audience: resource,
          jwt: { sign: { alg: 'EdDSA' as const } },
        };
      },
      useGrantedResource: (_ctx: any, _model: any) => true,
    },
  },
  scopes: ['openid', 'offline_access', 'mcp:read', 'mcp:write', 'mcp:execute'],
  // S256 is the only PKCE method supported in oidc-provider v8 (the spec
  // dropped `plain`); pass only `required`.
  pkce: { required: () => true },
  ttl: {
    AccessToken: ACCESS_TOKEN_TTL_SECONDS,
    AuthorizationCode: 600,
    RefreshToken: REFRESH_TOKEN_TTL_SECONDS,
    Session: 14 * 24 * 60 * 60,
    Interaction: OAUTH_INTERACTION_TTL_SECONDS,
    Grant: 14 * 24 * 60 * 60,
  },
  claims: {
    openid: ['sub'],
    profile: ['name', 'email'],
    breeze_tenant: ['partner_id', 'org_id'],
  },
  extraTokenClaims: buildExtraTokenClaims,
  // Tell the provider its endpoints sit under /oauth so it sets cookies
  // with the right path. Without this, _interaction_resume's path would
  // be /auth/<uid> and the browser would never send it back to
  // /oauth/auth/<uid>, breaking the flow on consent submission.
  // Exact spellings only: routes/oauth.ts refuses any other spelling.
  routes: { ...OIDC_PROVIDER_ROUTES },
  interactions: {
    url: (_ctx: any, interaction: any) =>
      `${consentUrlBase}/oauth/consent?uid=${interaction.uid}`,
  },
  // #9938: errors that must not go back to the client (unknown/refused
  // client_id, unregistered redirect_uri) used to land on oidc-provider's
  // unbranded "oops! something went wrong" page; send them to the web app's
  // /oauth/consent/error page instead. See errorPage.ts.
  renderError: createOauthErrorRenderer(consentUrlBase),
    // B-W03 (#6157): every outbound fetch the provider makes (CIMD documents,
    // and anything a document might name) must be a URL cimdAllowFetch just
    // approved; it then goes through safeFetch.
    fetch: createOidcProviderFetch() as unknown as Configuration['fetch'],
  };
}

export async function getProvider(): Promise<Provider> {
  if (providerInstance) return providerInstance;
  if (!OAUTH_COOKIE_SECRET) {
    throw new Error('OAUTH_COOKIE_SECRET is required when MCP_OAUTH_ENABLED is true (set a strong random string in env)');
  }
  if (!OAUTH_ISSUER) {
    throw new Error('OAUTH_ISSUER is required when MCP_OAUTH_ENABLED is true (set the issuer URL in env)');
  }
  if (!OAUTH_RESOURCE_URL) {
    throw new Error('OAUTH_RESOURCE_URL is required when MCP_OAUTH_ENABLED is true (typically `${OAUTH_ISSUER}/mcp/server`)');
  }
  if (!OAUTH_CONSENT_URL_BASE) {
    throw new Error(
      'OAUTH_CONSENT_URL_BASE is required when MCP_OAUTH_ENABLED is true. ' +
      'For a single-origin deployment this should equal OAUTH_ISSUER; for cross-origin dev ' +
      'set it to the web app origin that hosts /oauth/consent (e.g. http://localhost:4321).',
    );
  }

  const jwks = await loadJwks();

  providerInstance = new Provider(OAUTH_ISSUER, buildOidcProviderConfiguration(jwks));
  // #10301: rotated refresh tokens are minted with the successor the adapter's
  // consume() sealed onto the parent, so a racing duplicate of the same
  // client's refresh receives the same token (refreshRotationGrace.ts).
  installRotationSuccessorIds(providerInstance, OAUTH_COOKIE_SECRET);

  providerInstance.proxy = true;
  // NOTE: oidc-provider 8.x does NOT emit `revocation.success`. We previously
  // attached `handleRevocationSuccess` here, but the event never fired so
  // revoked tokens kept passing the bearer middleware until they expired.
  // Revocation is now wired via the adapter's `destroy()` method (see
  // adapter.ts), which oidc-provider DOES call on revoke. The
  // `handleRevocationSuccess` helper is retained because its tests cover the
  // TTL-clamp logic we want to keep verified.
  // Surface OIDC error events to stderr. These are otherwise swallowed by
  // oidc-provider's debug() logging (only visible with DEBUG=oidc-provider:*),
  // and the JSON error responses sent to clients deliberately omit the
  // detail string for security — so without these listeners, on-call has
  // no way to diagnose a 400/500 from the OAuth endpoints.
  (providerInstance as any).on('server_error', (ctx: any, err: any) => {
    logOauthError({
      errorId: ERROR_IDS.OAUTH_PROVIDER_SERVER_ERROR,
      message: 'oidc-provider server_error',
      err,
      context: grantErrorContext(ctx),
    });
  });
  (providerInstance as any).on('authorization.error', (_ctx: any, err: any) => {
    logOauthError({
      errorId: ERROR_IDS.OAUTH_PROVIDER_AUTHORIZATION_ERROR,
      message: 'oidc-provider authorization.error',
      err,
    });
  });
  (providerInstance as any).on('grant.error', logProviderGrantError);
  return providerInstance;
}
