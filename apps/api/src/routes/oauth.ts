import { Hono } from 'hono';
import { OAUTH_REJECTED_CLIENT_METADATA } from '../oauth/cimdPolicy';
import type { HttpBindings } from '@hono/node-server';
import { createHash } from 'node:crypto';
import { createLocalJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { getProvider } from '../oauth/provider';
import { MCP_OAUTH_ENABLED, OAUTH_DCR_ENABLED, OAUTH_ISSUER, OAUTH_RESOURCE_URL } from '../config/env';
import { loadPublicJwks } from '../oauth/keys';
import { db, withDbAccessContext } from '../db';
import { GRANT_REVOCATION_TTL_SECONDS } from '../oauth/adapter';
import { writeOAuthRevocationMarkerDurably } from '../oauth/revocationRetry';
import { normalizeFormEncodedResource, normalizeResourceParams } from '../oauth/resourceIndicators';
import { ERROR_IDS, logOauthDebug, logOauthError } from '../oauth/log';
// Import getRedis/rateLimiter from their specific modules (NOT the services
// barrel) to avoid pulling in the rest of services/index.ts at module load —
// barrel re-exports include modules with side effects (eventBus,
// commandQueue, etc.) that hang in unit-test sandboxes lacking Redis. The
// rate-limit middleware itself only ever runs at request time.
import { getRedis } from '../services/redis';
import { rateLimiter, refundRateLimitEntries, reserveRateLimitSlot, restampRateLimitSlot } from '../services/rate-limit';
import { getTrustedClientIp, rateLimitIpKey } from '../services/clientIp';
import { validateRedirectUris } from '../oauth/redirectUriPolicy';
import { isServableProviderRequest } from '../oauth/providerRoutes';

export const oauthRoutes = new Hono<{ Bindings: HttpBindings }>();

/**
 * What the provider bridge actually wrote to a Node response, recorded when the
 * bridge settles. `completed` is true only when the response finished (Node's
 * `finish`: every byte handed to the socket); a client that disconnects first,
 * a response error, or a provider that throws leaves it false. Keyed on the
 * Node ServerResponse, so it lives exactly as long as the request.
 */
type ProviderResponseOutcome = { completed: boolean; status: number };
const providerResponseOutcomes = new WeakMap<object, ProviderResponseOutcome>();

/** True only when the provider finished writing a 2xx response on `outgoing`. */
function providerCompletedSuccess(outgoing: unknown): boolean {
  if (!outgoing || typeof outgoing !== 'object') return false;
  const outcome = providerResponseOutcomes.get(outgoing);
  return !!outcome && outcome.completed && outcome.status >= 200 && outcome.status < 300;
}

/**
 * Node requests on which the provider issued a token. The provider emits
 * `grant.success` with the request's context only after a grant handler has
 * accepted the grant and set the token response, so a caller without a valid
 * grant cannot put a request here.
 */
const tokenIssuedRequests = new WeakSet<object>();
const providersWatchedForIssuance = new WeakSet<object>();
function watchTokenIssuance(provider: unknown): void {
  if (!provider || typeof provider !== 'object' || providersWatchedForIssuance.has(provider)) return;
  const on = (provider as { on?: unknown }).on;
  if (typeof on !== 'function') return;
  providersWatchedForIssuance.add(provider);
  on.call(provider, 'grant.success', (ctx: { req?: unknown } | undefined) => {
    if (ctx?.req && typeof ctx.req === 'object') tokenIssuedRequests.add(ctx.req);
  });
}

/** True only when the provider issued a token on `incoming` and finished writing it on `outgoing`. */
function providerIssuedToken(incoming: unknown, outgoing: unknown): boolean {
  if (!incoming || typeof incoming !== 'object') return false;
  return tokenIssuedRequests.has(incoming) && providerCompletedSuccess(outgoing);
}

if (MCP_OAUTH_ENABLED) {
  const REVOCATION_BODY_MAX_BYTES = 64 * 1024;
  const TOKEN_BODY_MAX_BYTES = 64 * 1024;
  const REGISTRATION_BODY_MAX_BYTES = 64 * 1024;
  // Tokens issued per client per window, across all of that client's users.
  const TOKEN_CLIENT_LIMIT = 30;
  const TOKEN_CLIENT_WINDOW_SECONDS = 60;
  const OAUTH_ALLOWED_DCR_SCOPES = new Set(['openid', 'offline_access', 'mcp:read', 'mcp:write', 'mcp:execute']);
  const OAUTH_ALLOWED_DCR_GRANT_TYPES = new Set(['authorization_code', 'refresh_token']);
  const OAUTH_ALLOWED_DCR_RESPONSE_TYPES = new Set(['code']);
  const OAUTH_ALLOWED_DCR_TOKEN_AUTH_METHODS = new Set(['none']);
  // Shared with CIMD (oauth/cimdPolicy.ts) so the two self-registration
  // paths can never diverge. LOW-B6 (audit 2026-04-24): `software_id` is
  // opaque and unauthenticated, so it is rejected too.
  const OAUTH_REJECTED_DCR_METADATA = OAUTH_REJECTED_CLIENT_METADATA;
  let cachedRevocationJwks: ReturnType<typeof createLocalJWKSet> | null = null;

  function rateLimitKeyPart(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 32);
  }

  async function getRevocationJwks() {
    if (!cachedRevocationJwks) {
      cachedRevocationJwks = createLocalJWKSet(await loadPublicJwks());
    }
    return cachedRevocationJwks;
  }

  oauthRoutes.use('*', async (c, next) => {
    // The provider also answers other spellings of its paths (letter case, a
    // trailing slash); every check below compares exact paths. Refuse those
    // spellings here so the provider only ever serves a path these checks saw.
    const rawTarget = (c.env?.incoming as { url?: unknown } | undefined)?.url;
    if (!isServableProviderRequest(typeof rawTarget === 'string' ? rawTarget : undefined, c.req.path)) {
      return c.json({ error: 'invalid_request', error_description: 'unrecognized route' }, 404);
    }

    // Rate-limit BUCKET IDENTITY, not the client's address: rateLimitIpKey folds
    // IPv6 to its /64 so a client that owns the whole subnet can't mint a fresh
    // bucket per request. Named `ipKey` so it is never mistaken for an address
    // and reused for audit attribution — nothing on this path records one.
    const ipKey = rateLimitIpKey(getTrustedClientIp(c, c.env?.incoming?.socket?.remoteAddress ?? 'unknown'));
    const sub = c.req.path.replace(/^\/oauth/, '');
    const isRegistrationPath = sub === '/reg' || sub.startsWith('/reg/');
    const hasRegistrationBody =
      isRegistrationPath && (c.req.method === 'POST' || c.req.method === 'PUT' || c.req.method === 'PATCH');

    let limit = 0;
    let windowSeconds = 0;
    let key = '';

    // HEAD is listed wherever GET is: the provider answers HEAD on its GET routes.
    if (isRegistrationPath && (c.req.method === 'POST' || c.req.method === 'PUT' || c.req.method === 'PATCH' || c.req.method === 'DELETE' || c.req.method === 'GET' || c.req.method === 'HEAD')) {
      limit = 10;
      windowSeconds = 3600;
      key = `oauth:register:${ipKey}`;
    } else if (c.req.method === 'POST' && sub === '/token') {
      limit = 60;
      windowSeconds = 60;
      key = `oauth:token:ip:${ipKey}`;
    } else if (c.req.method === 'POST' && sub === '/token/revocation') {
      limit = 60;
      windowSeconds = 60;
      key = `oauth:revocation:ip:${ipKey}`;
    } else if ((c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'POST') && sub === '/auth') {
      limit = 20;
      windowSeconds = 60;
      key = `oauth:authorize:${ipKey}`;
    } else if (c.req.method === 'POST' && sub === '/par') {
      // A pushed authorization request needs only a public client id and is
      // held in process memory until it expires, so it gets its own
      // per-source bucket at the authorize rate.
      limit = 20;
      windowSeconds = 60;
      key = `oauth:par:${ipKey}`;
    }

    if (limit) {
      const result = await rateLimiter(getRedis(), key, limit, windowSeconds);
      if (!result.allowed) return c.json({ error: 'rate_limited' }, 429);
    }

    if (isRegistrationPath && !OAUTH_DCR_ENABLED) {
      return c.json({ error: 'registration_disabled' }, 404);
    }

    if (hasRegistrationBody) {
      // Pre-buffer the body into `incoming.rawBody` so the oidc-provider
      // bridge (which reads from the underlying Node IncomingMessage, not
      // the Web Request stream) can replay it. Mirrors the /token fix:
      // draining `c.req.raw.clone().body` here also drains the underlying
      // socket stream under @hono/node-server, leaving the bridge with an
      // empty body — which oidc-provider reports as `invalid_redirect_uri`
      // ("redirect_uris is mandatory property") regardless of what was
      // actually sent.
      const incoming = c.env?.incoming as
        | (NodeJS.ReadableStream & { headers?: Record<string, unknown>; rawBody?: Buffer; body?: Buffer })
        | undefined;
      const hasNodeStream = !!incoming && typeof (incoming as { on?: unknown }).on === 'function';
      let raw: string;
      try {
        if (hasNodeStream) {
          const buf = await readRawBodyToBuffer(incoming!, REGISTRATION_BODY_MAX_BYTES);
          (incoming as unknown as { rawBody?: Buffer }).rawBody = buf;
          // oidc-provider's selective_body falls back to `req.body` when the
          // underlying IncomingMessage stream is no longer `readable`. After
          // we drain via readRawBodyToBuffer, the stream is exhausted, so we
          // must hand oidc-provider the parsed bytes here. `selective_body`
          // accepts a Buffer and JSON.parses it for application/json clients.
          (incoming as unknown as { body?: Buffer }).body = buf;
          raw = buf.toString('utf8');
        } else {
          const out = await readClonedBodyWithLimit(c.req.raw, REGISTRATION_BODY_MAX_BYTES);
          if (out === null) {
            return c.json({ error: 'invalid_client_metadata', error_description: 'registration request body too large' }, 413);
          }
          raw = out;
        }
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          return c.json({ error: 'invalid_client_metadata', error_description: 'registration request body too large' }, 413);
        }
        logOauthError({
          errorId: ERROR_IDS.OAUTH_REGISTRATION_BODY_READ_FAILED,
          message: 'Failed to buffer registration request body',
          err,
        });
        return c.json({ error: 'invalid_client_metadata', error_description: 'registration request body unreadable' }, 400);
      }
      if (raw.trim().length > 0) {
        let metadata: Record<string, unknown>;
        try {
          metadata = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // Reject malformed JSON outright — silently treating an
          // unparseable body as `{}` would let oidc-provider's bridge run
          // with no metadata at all, producing a confusing 400 from the
          // bridge instead of the precise client-facing error here.
          return c.json({
            error: 'invalid_client_metadata',
            error_description: 'malformed JSON',
          }, 400);
        }

        const redirectUris = metadata.redirect_uris;
        if (Array.isArray(redirectUris) && redirectUris.length > 10) {
          return c.json({
            error: 'invalid_client_metadata',
            error_description: 'too many redirect_uris; maximum is 10',
          }, 400);
        }

        // MCP-OAUTH-09: enforce the redirect-URI transport policy on BOTH
        // registration creation (POST /oauth/reg) and registration-management
        // updates (PUT /oauth/reg/:id — this pre-handler runs on `*`, and
        // `hasRegistrationBody` is true for PUT/PATCH on /reg paths). oidc-
        // provider validated redirect_uris by shape only; without this an
        // `http://` remote callback would be accepted, letting an attacker
        // exfiltrate the authorization code over cleartext to a host they
        // control. One invalid URI rejects the whole registration (fail
        // closed). Only validate when the client actually supplied the field —
        // absence is left to oidc-provider's own mandatory-field handling.
        if (redirectUris !== undefined) {
          const redirectCheck = validateRedirectUris(redirectUris);
          if (!redirectCheck.ok) {
            return c.json({
              error: 'invalid_redirect_uri',
              error_description: redirectCheck.reason,
            }, 400);
          }
        }

        if (typeof metadata.client_name === 'string' && metadata.client_name.length > 128) {
          return c.json({
            error: 'invalid_client_metadata',
            error_description: 'client_name too long; maximum is 128 characters',
          }, 400);
        }

        for (const key of OAUTH_REJECTED_DCR_METADATA) {
          if (metadata[key] !== undefined) {
            return c.json({
              error: 'invalid_client_metadata',
              error_description: `${key} is not supported`,
            }, 400);
          }
        }

        const tokenEndpointAuthMethod = metadata.token_endpoint_auth_method;
        if (
          typeof tokenEndpointAuthMethod === 'string' &&
          !OAUTH_ALLOWED_DCR_TOKEN_AUTH_METHODS.has(tokenEndpointAuthMethod)
        ) {
          return c.json({
            error: 'invalid_client_metadata',
            error_description: 'token_endpoint_auth_method must be none',
          }, 400);
        }

        const grantTypes = metadata.grant_types;
        if (Array.isArray(grantTypes)) {
          const unsupportedGrant = grantTypes.find((grant) =>
            typeof grant !== 'string' || !OAUTH_ALLOWED_DCR_GRANT_TYPES.has(grant),
          );
          if (unsupportedGrant !== undefined) {
            return c.json({
              error: 'invalid_client_metadata',
              error_description: `unsupported grant_type: ${String(unsupportedGrant)}`,
            }, 400);
          }
        }

        const responseTypes = metadata.response_types;
        if (Array.isArray(responseTypes)) {
          const unsupportedResponse = responseTypes.find((response) =>
            typeof response !== 'string' || !OAUTH_ALLOWED_DCR_RESPONSE_TYPES.has(response),
          );
          if (unsupportedResponse !== undefined) {
            return c.json({
              error: 'invalid_client_metadata',
              error_description: `unsupported response_type: ${String(unsupportedResponse)}`,
            }, 400);
          }
        }

        if (typeof metadata.scope === 'string') {
          const unknownScopes = metadata.scope.split(/\s+/).filter((scope) =>
            scope.length > 0 && !OAUTH_ALLOWED_DCR_SCOPES.has(scope),
          );
          if (unknownScopes.length > 0) {
            return c.json({
              error: 'invalid_client_metadata',
              error_description: `unsupported scope: ${unknownScopes[0]}`,
            }, 400);
          }
        }
      }
    }

    if (sub === '/auth') {
      // #2363: normalize known resource-indicator aliases (`<resource>/sse`,
      // trailing slash, `<resource>/message`) in the authorization request's
      // query string BEFORE the oidc-provider bridge reads `incoming.url`.
      // MCP clients are configured with the SSE transport URL and some send
      // it as the RFC 8707 `resource` param; normalizing here keeps the
      // Grant's stored resource canonical so the later refresh-token
      // exchange (normalized the same way below) can never mismatch it.
      // Exact-string allowlist only — see oauth/resourceIndicators.ts.
      const incoming = c.env?.incoming as { url?: string } | undefined;
      if (incoming?.url) {
        const queryIndex = incoming.url.indexOf('?');
        if (queryIndex !== -1) {
          const params = new URLSearchParams(incoming.url.slice(queryIndex + 1));
          if (normalizeResourceParams(params)) {
            incoming.url = `${incoming.url.slice(0, queryIndex)}?${params.toString()}`;
            logOauthDebug({
              errorId: ERROR_IDS.OAUTH_RESOURCE_ALIAS_NORMALIZED,
              message: 'Normalized resource indicator alias on authorization request',
            });
          }
        }
      }
    }

    if (c.req.method === 'POST' && sub === '/token') {
      // Pre-buffer the body into `incoming.rawBody` so the oidc-provider
      // bridge (which reads from the underlying Node IncomingMessage, not
      // the Web Request stream) can replay it. @hono/node-server's
      // request.js exposes a `rawBody` Buffer branch specifically for this.
      // Without pre-buffering, draining `c.req.raw` here would leave the
      // socket empty and the bridge would hang or fail. See finding #1.
      //
      // In unit tests Hono's `app.request()` runs without a real Node
      // IncomingMessage, so we fall back to the Web Request body clone
      // path used elsewhere; production traffic goes through the Node
      // path and gets `rawBody` set for the bridge to replay.
      const incoming = c.env?.incoming as
        | (NodeJS.ReadableStream & { headers?: Record<string, unknown>; rawBody?: Buffer; body?: Buffer })
        | undefined;
      const hasNodeStream = !!incoming && typeof (incoming as any).on === 'function';
      let buf: Buffer;
      try {
        if (hasNodeStream) {
          buf = await readRawBodyToBuffer(incoming!, TOKEN_BODY_MAX_BYTES);
          (incoming as unknown as { rawBody?: Buffer }).rawBody = buf;
          // oidc-provider's selective_body falls back to `req.body` once the
          // IncomingMessage stream is exhausted (see shared/selective_body.js).
          // Without this, the token endpoint reports "no client authentication
          // mechanism provided" because client_id is parsed from an empty body.
          (incoming as unknown as { body?: Buffer }).body = buf;
        } else {
          const raw = await readClonedBodyWithLimit(c.req.raw, TOKEN_BODY_MAX_BYTES);
          if (raw === null) {
            return c.json({ error: 'invalid_request', error_description: 'token request body too large' }, 413);
          }
          buf = Buffer.from(raw, 'utf8');
        }
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          return c.json({ error: 'invalid_request', error_description: 'token request body too large' }, 413);
        }
        // Fail loud: legitimate clients don't send malformed bodies, and a
        // silent fallthrough would let attackers bypass per-client RL by
        // sending bodies designed to fail parsing. See finding #3.
        logOauthError({
          errorId: ERROR_IDS.OAUTH_TOKEN_BODY_READ_FAILED,
          message: 'Failed to buffer token request body for per-client rate limit',
          err,
        });
        return c.json({ error: 'invalid_request', error_description: 'token request body unreadable' }, 400);
      }
      const contentType = c.req.header('content-type') ?? '';
      // #2363: normalize known resource-indicator aliases in the token
      // request body before the oidc-provider bridge replays it. Prod logs
      // proved Claude Code's silent refresh carries a `resource` param that
      // differs from the RT's stored canonical OAUTH_RESOURCE_URL (the
      // exact wrong value wasn't captured; the configured `/sse` transport
      // URL is the overwhelmingly likely candidate, and the alias set
      // covers all plausible variants) — oidc-provider's resolve_resource
      // then throws `invalid_target`, and because the library rotates the
      // refresh token BEFORE resolving the resource, the failed exchange
      // also burned the RT and killed the session.
      // Rewriting the buffered bytes is safe: the pre-buffering above
      // drained the socket, so oidc-provider's selective_body uses the
      // `req.body` Buffer fallback (which ignores content-length; we still
      // patch the header for consistency). Exact-alias allowlist only —
      // an unrelated resource value passes through unchanged and still
      // fails invalid_target, preserving RFC 8707 audience binding.
      if (/application\/x-www-form-urlencoded/i.test(contentType) || !contentType) {
        const rewritten = normalizeFormEncodedResource(buf.toString('utf8'));
        if (rewritten !== null) {
          buf = Buffer.from(rewritten, 'utf8');
          if (hasNodeStream) {
            (incoming as unknown as { rawBody?: Buffer }).rawBody = buf;
            (incoming as unknown as { body?: Buffer }).body = buf;
            if (incoming!.headers) {
              incoming!.headers['content-length'] = String(buf.byteLength);
            }
          }
          logOauthDebug({
            errorId: ERROR_IDS.OAUTH_RESOURCE_ALIAS_NORMALIZED,
            message: 'Normalized resource indicator alias on token request',
          });
        }
      }
      let clientId: string | null = null;
      const raw = buf.toString('utf8');
      if (/application\/x-www-form-urlencoded/i.test(contentType) || !contentType) {
        try {
          clientId = new URLSearchParams(raw).get('client_id');
        } catch {
          clientId = null;
        }
      } else if (/application\/json/i.test(contentType)) {
        // Token endpoint per RFC 6749 is form-urlencoded; clients sending
        // JSON are non-conformant. Don't crash on parse — fall through to
        // IP-only RL but log so per-client RL bypass via JSON is visible.
        try {
          const parsed = JSON.parse(raw) as { client_id?: unknown };
          if (typeof parsed.client_id === 'string') clientId = parsed.client_id;
        } catch (err) {
          logOauthError({
            errorId: ERROR_IDS.OAUTH_TOKEN_BODY_READ_FAILED,
            message: 'Token body JSON parse failed; falling back to IP-only rate limit',
            err,
          });
        }
      }
      if (clientId) {
        // The client-wide budget bounds tokens ISSUED per client, not
        // attempts. Anyone can put a public client_id in a request body, so
        // keeping a charge for a request whose grant fails would let one
        // source spend the budget of every user of that client. Reserve a
        // slot now, atomically (refused only when issued tokens and requests
        // in flight already fill it, so concurrent exchanges cannot pass the
        // limit together), and give it back below unless the provider issued
        // a token and finished writing it: the provider's `grant.success` for
        // this request, plus what the bridge recorded on the Node response
        // (not `c.res.status`: a response nobody wrote reports Node's default
        // 200, so a client that disconnects mid-request must not look like an
        // issued token). Unauthenticated attempts stay bounded by the
        // per-address bucket above.
        const clientKey = `oauth:token:client:${rateLimitKeyPart(clientId)}`;
        const reservation = await reserveRateLimitSlot(getRedis(), clientKey, TOKEN_CLIENT_LIMIT, TOKEN_CLIENT_WINDOW_SECONDS);
        if (!reservation.allowed || !reservation.member) return c.json({ error: 'rate_limited' }, 429);
        let issued = false;
        try {
          await next();
          issued = providerIssuedToken(c.env?.incoming, c.env?.outgoing);
        } finally {
          if (!issued) await refundRateLimitEntries(getRedis(), clientKey, [reservation.member]);
        }
        // The slot was scored at admission; a kept charge counts from when
        // the token was issued, so the window cannot run short by the time
        // the exchange took.
        if (issued) await restampRateLimitSlot(getRedis(), clientKey, reservation.member, TOKEN_CLIENT_WINDOW_SECONDS);
        return;
      }
    }

    return next();
  });

  class BodyTooLargeError extends Error {
    constructor() {
      super('body too large');
      this.name = 'BodyTooLargeError';
    }
  }

  /**
   * Read the underlying Node IncomingMessage body into a Buffer up to
   * `maxBytes`, throwing `BodyTooLargeError` on overflow. Used to pre-buffer
   * the token endpoint body once so we can both (a) parse client_id for
   * per-client rate limiting and (b) hand the raw bytes to the oidc-provider
   * bridge via `incoming.rawBody`. See finding #1.
   */
  async function readRawBodyToBuffer(
    incoming: { headers?: Record<string, unknown>; on?: any; once?: any } | undefined,
    maxBytes: number,
  ): Promise<Buffer> {
    if (!incoming || typeof (incoming as any).on !== 'function') {
      // No Node stream (e.g. Hono in-memory test request). Fall back to the
      // Web Request body via the surrounding Hono Context — but we don't
      // have that handle here, so callers that pass `undefined` accept an
      // empty buffer. Tests that exercise the rawBody path mount through
      // the Node-server test harness which DOES expose `incoming`.
      return Buffer.alloc(0);
    }
    const contentLengthRaw = (incoming as any).headers?.['content-length'];
    if (typeof contentLengthRaw === 'string') {
      const parsed = Number.parseInt(contentLengthRaw, 10);
      if (Number.isFinite(parsed) && parsed > maxBytes) {
        throw new BodyTooLargeError();
      }
    }
    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const onData = (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > maxBytes) {
          (incoming as any).removeListener?.('data', onData);
          (incoming as any).removeListener?.('end', onEnd);
          (incoming as any).removeListener?.('error', onError);
          reject(new BodyTooLargeError());
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => resolve(Buffer.concat(chunks));
      const onError = (err: Error) => reject(err);
      (incoming as any).on('data', onData);
      (incoming as any).once('end', onEnd);
      (incoming as any).once('error', onError);
    });
  }

  async function readClonedBodyWithLimit(req: Request, maxBytes: number): Promise<string | null> {
    const contentLength = req.headers.get('content-length');
    if (contentLength) {
      const parsed = Number.parseInt(contentLength, 10);
      if (Number.isFinite(parsed) && parsed > maxBytes) {
        return null;
      }
    }

    const clone = req.clone();
    if (!clone.body) {
      return '';
    }

    const reader = clone.body.getReader();
    const decoder = new TextDecoder();
    let bytesRead = 0;
    let out = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytesRead += value.byteLength;
        if (bytesRead > maxBytes) {
          return null;
        }
        out += decoder.decode(value, { stream: true });
      }
      out += decoder.decode();
      return out;
    } finally {
      reader.releaseLock();
    }
  }

  // JWT access-token revocation pre-handler.
  //
  // oidc-provider 8.x's revocation endpoint calls AccessToken.find(rawToken).
  // For JWT-format access tokens the raw token IS NOT the jti, so the lookup
  // fails, the adapter's destroy() never fires, and the Redis revocation
  // cache stays empty — revoked JWTs keep working until natural expiry.
  //
  // We sniff the request body BEFORE the oidc-provider bridge runs, verify
  // JWT access tokens locally, and write the revocation cache ourselves.
  // The bridge then runs normally for opaque refresh tokens.
  //
  // We read via `c.req.raw.clone()` so the underlying Node IncomingMessage
  // stream isn't drained — the bridge needs to re-read the body in callback()
  // when we fall through for non-JWT tokens.
  //
  // For successfully cached JWTs we short-circuit with 200: RFC 7009 says
  // the endpoint MUST respond 200 for any well-formed request including
  // unknown tokens (clients shouldn't be able to probe token validity).
  // Letting the bridge run after we've cached would yield a 400 because
  // oidc-provider can't `find()` the JWT in its store — non-spec-compliant
  // and confusing for clients that follow up with the cache check above.
  oauthRoutes.use('/token/revocation', async (c, next) => {
    if (c.req.method !== 'POST') return next();
    let params: URLSearchParams;
    let token: string | null;
    try {
      // Buffer the body via the underlying Node IncomingMessage when present
      // so the oidc-provider bridge (which reads from the same stream) can
      // replay it via the `selective_body` `req.body` fallback. Mirrors the
      // /reg and /token fixes: draining `c.req.raw.clone()` exhausts the
      // socket and oidc-provider sees an empty body, returning
      // "no client authentication mechanism provided" for opaque tokens.
      const incoming = c.env?.incoming as
        | (NodeJS.ReadableStream & { headers?: Record<string, unknown>; rawBody?: Buffer; body?: Buffer })
        | undefined;
      const hasNodeStream = !!incoming && typeof (incoming as { on?: unknown }).on === 'function';
      let raw: string;
      if (hasNodeStream) {
        const buf = await readRawBodyToBuffer(incoming!, REVOCATION_BODY_MAX_BYTES);
        (incoming as unknown as { rawBody?: Buffer }).rawBody = buf;
        (incoming as unknown as { body?: Buffer }).body = buf;
        raw = buf.toString('utf8');
      } else {
        const out = await readClonedBodyWithLimit(c.req.raw, REVOCATION_BODY_MAX_BYTES);
        if (out === null) {
          return c.json({ error: 'invalid_request', error_description: 'revocation request body too large' }, 413);
        }
        raw = out;
      }
      params = new URLSearchParams(raw);
      token = params.get('token');
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return c.json({ error: 'invalid_request', error_description: 'revocation request body too large' }, 413);
      }
      // Body unreadable (rare; malformed transfer-encoding etc). Let the
      // bridge respond — it will produce the spec-compliant error.
      logOauthError({
        errorId: ERROR_IDS.OAUTH_REVOCATION_BODY_PARSE,
        message: 'Revocation body parse failed; falling through to bridge',
        err,
      });
      return next();
    }
    if (!token) return next();
    // Skip non-JWTs (opaque refresh tokens) — those go through the adapter's
    // destroy() path correctly.
    if (token.split('.').length !== 3) return next();

    let payload: JWTPayload & { client_id?: string; azp?: string; grant_id?: unknown };
    try {
      const result = await jwtVerify(token, await getRevocationJwks(), {
        issuer: OAUTH_ISSUER,
        audience: OAUTH_RESOURCE_URL,
        algorithms: ['EdDSA'],
      });
      payload = result.payload as typeof payload;
    } catch (err) {
      // Signature / claim verification failed. CRITICAL: do NOT write the
      // revocation cache here — otherwise an attacker could revoke any
      // user's token by forging unsigned JWTs with their jti/grant_id.
      // Fall through to the oidc-provider bridge which will produce the
      // spec-compliant unauthenticated response without leaking which
      // tokens exist.
      logOauthError({
        errorId: ERROR_IDS.OAUTH_REVOCATION_VERIFY_FAILED,
        message: 'Revocation JWT verify failed; falling through to bridge',
        err,
      });
      return next();
    }

    // Client binding: a client may only revoke its own tokens. Without this,
    // any DCR client could revoke any other client's tokens just by knowing
    // (or guessing) the jti / grant_id. Since DCR clients are public
    // (token_endpoint_auth_method=none), this binding via the JWT's own
    // client_id claim is the strongest authorization available here.
    //
    // RFC 7009 §2.2: "The authorization server responds with HTTP status code
    // 200 if the token has been revoked successfully or if the client
    // submitted an invalid token." It MUST NOT leak token validity to clients
    // that aren't authorized to act on the token. So when the JWT is
    // signature- and claim-valid but `client_id` doesn't match, we short-
    // circuit with 200 OK and an empty body — same response shape as the
    // success path. Crucially we do NOT write the revocation cache (the
    // legitimate owner can still use the token), and we log a probe-detector
    // breadcrumb so operators can spot enumeration attempts.
    const requestClientId = params.get('client_id');
    const tokenClientId = typeof payload.client_id === 'string' ? payload.client_id
      : typeof payload.azp === 'string' ? payload.azp
      : null;
    if (!requestClientId || !tokenClientId || tokenClientId !== requestClientId) {
      logOauthError({
        errorId: ERROR_IDS.OAUTH_REVOCATION_CLIENT_BINDING,
        message: 'Revocation client_id mismatch; returning 200 per RFC 7009 (no cache write)',
        context: {
          requestClientId,
          tokenClientIdPresent: Boolean(tokenClientId),
        },
      });
      return c.body(null, 200);
    }

    const jti = typeof payload.jti === 'string' ? payload.jti : null;
    const exp = typeof payload.exp === 'number' ? payload.exp : null;
    if (!jti || !exp) return next();
    const userId = typeof payload.sub === 'string' && payload.sub.length > 0
      ? payload.sub
      : null;
    if (!userId) {
      logOauthError({
        errorId: ERROR_IDS.OAUTH_REVOCATION_CACHE_WRITE_FAILED,
        message: 'Revocation JWT missing authoritative subject owner',
      });
      return c.json({ error: 'server_error', error_description: 'revocation cache unavailable' }, 503);
    }
    const ttl = Math.max(exp - Math.floor(Date.now() / 1000), 1);
    const expiresAt = new Date((Math.floor(Date.now() / 1000) + ttl) * 1000);
    // The jti marker only has to outlive the ONE token being revoked, so its
    // own `exp` is the right TTL. The grant marker has to outlive every access
    // token minted under that Grant — including ones issued after this
    // request — so it takes the grant-wide TTL instead. Using the presented
    // token's remaining lifetime here left a sibling JWT usable after the
    // marker lapsed and before the durable sweep was consulted.
    const grantMarkerExpiresAt = new Date(Date.now() + GRANT_REVOCATION_TTL_SECONDS * 1000);
    let retryQueued = false;
    try {
      await withDbAccessContext({
        scope: 'organization',
        orgId: null,
        accessibleOrgIds: [],
        accessiblePartnerIds: [],
        userId,
        currentPartnerId: null,
        label: 'oauth.revocation',
      }, async () => {
        const jtiResult = await writeOAuthRevocationMarkerDurably(db, {
          userId,
          markerType: 'jti',
          markerId: jti,
          expiresAt,
        });
        retryQueued ||= jtiResult.status === 'retry_queued';

        const grantId = payload.grant_id;
        if (typeof grantId === 'string' && grantId.length > 0) {
          const grantResult = await writeOAuthRevocationMarkerDurably(db, {
            userId,
            markerType: 'grant',
            markerId: grantId,
            expiresAt: grantMarkerExpiresAt,
          });
          retryQueued ||= grantResult.status === 'retry_queued';
        }
      });
    } catch (err) {
      logOauthError({
        errorId: ERROR_IDS.OAUTH_REVOCATION_CACHE_WRITE_FAILED,
        message: 'Durable revocation marker transaction failed in pre-handler',
        err,
        context: { markerTypes: typeof payload.grant_id === 'string' ? 2 : 1 },
      });
      return c.json({ error: 'server_error', error_description: 'revocation cache unavailable' }, 503);
    }
    if (retryQueued) {
      return c.json({ error: 'server_error', error_description: 'revocation cache unavailable' }, 503);
    }
    return c.body(null, 200);
  });

  oauthRoutes.all('/*', async (c) => {
    const provider = await getProvider();
    watchTokenIssuance(provider);
    const callback = provider.callback();
    const req = c.env.incoming;
    const res = c.env.outgoing;

    // The provider is configured with `routes` that already include the
    // `/oauth` prefix (see provider.ts), so we pass req.url through as-is.
    // Stripping the prefix here would cause oidc-provider to set Set-Cookie
    // paths like `/auth/<uid>` that the browser would never send back to our
    // mounted `/oauth/auth/<uid>` endpoint.
    const originalUrl = req.url ?? '/';

    // The `x-hono-already-sent` header is @hono/node-server's escape hatch:
    // when present on the returned Response, the runtime skips its own
    // writeHead/end on the underlying ServerResponse. Without it we hit
    // ERR_HTTP_HEADERS_SENT because oidc-provider already wrote the response.
    const alreadySent = (status: number) =>
      new Response(null, { status, headers: { 'x-hono-already-sent': '1' } });

    // Node's `res.statusCode` is 200 until something writes a status, so it
    // says nothing on its own about whether a response was sent. Every
    // settle path below reports what was actually written: the provider's
    // status once the response finished, 499 when the client went away first,
    // 500 when the response failed or the provider threw. Later readers
    // (the token budget, the request log, metrics) rely on this.
    const settle = (resolve: (r: Response) => void, completed: boolean, status: number, response?: Response) => {
      providerResponseOutcomes.set(res, { completed, status });
      resolve(response ?? alreadySent(status));
    };

    return new Promise<Response>((resolve) => {
      const cleanup = () => {
        res.removeListener('finish', onFinish);
        res.removeListener('close', onClose);
        res.removeListener('error', onError);
      };
      const onFinish = () => {
        cleanup();
        settle(resolve, true, res.statusCode);
      };
      const onClose = () => {
        cleanup();
        if (res.writableFinished) settle(resolve, true, res.statusCode);
        else settle(resolve, false, 499);
      };
      const onError = (err: unknown) => {
        cleanup();
        logOauthError({
          errorId: ERROR_IDS.OAUTH_BRIDGE_RESPONSE_ERROR,
          message: 'oidc-provider bridge response error',
          err,
          context: { path: originalUrl },
        });
        if (res.writableFinished) settle(resolve, true, res.statusCode);
        else settle(resolve, false, 500);
      };
      res.on('finish', onFinish);
      res.on('close', onClose);
      res.on('error', onError);
      try {
        callback(req, res);
      } catch (err) {
        cleanup();
        logOauthError({
          errorId: ERROR_IDS.OAUTH_BRIDGE_CALLBACK_THREW,
          message: 'oidc-provider bridge callback threw synchronously',
          err,
          context: { path: originalUrl },
        });
        if (res.writableFinished) {
          settle(resolve, true, res.statusCode);
        } else if (res.headersSent) {
          // Part of a response is already on the wire; it cannot be replaced.
          settle(resolve, false, 500);
          res.destroy();
        } else {
          // Nothing was written: answer 500 here. The already-sent marker
          // would leave Node's default status, an empty 200.
          settle(resolve, false, 500, new Response(JSON.stringify({ error: 'server_error' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }));
        }
      }
    });
  });
}
