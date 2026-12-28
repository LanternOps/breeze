/**
 * Inbound email webhook route
 *
 * POST /api/v1/webhooks/tickets/email-inbound
 *
 * This endpoint is intentionally unauthenticated (no session auth / no JWT).
 * Security is provided exclusively by HMAC verification (provider.verify).
 * It is mounted OUTSIDE the sessionAuth middleware chain — see index.ts mount point.
 *
 * Flow:
 *   rate-limit (per source IP) → provider.verify (HMAC) → provider.parse → store in Postgres → queue → 202
 *
 * Error semantics chosen for provider retry behaviour:
 *   429 — rate-limit failure: provider SHOULD retry. This also covers a Redis
 *         outage, because rateLimiter fails CLOSED (a failed limiter check returns
 *         not-allowed -> 429), so a Redis-down request never reaches the store.
 *   401 — bad HMAC: provider should NOT retry (signature is permanent)
 *   400 — parse error: provider should NOT retry (payload is malformed)
 *   503 — the message could not be stored: provider SHOULD retry
 *   202 — stored; processed in the background, and found again if its queue job is lost
 */

import { Hono } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import { getRedis } from '../../services/redis';
import { rateLimiter } from '../../services/rate-limit';
import { getTrustedClientIp, rateLimitIpKey } from '../../services/clientIp';
import { MailgunInboundProvider } from '../../services/inboundEmail/mailgun';
import { acceptInboundEmail } from '../../services/inboundEmail/intake';
import { captureException } from '../../services/sentry';

export const emailWebhookRoutes = new Hono<{ Bindings: HttpBindings }>();

const provider = new MailgunInboundProvider();

// 60 requests per minute per source IP — generous to accommodate burst retries
// from the provider, strict enough to limit abuse on an unauthenticated endpoint.
const RATE_LIMIT = 60;
const RATE_WINDOW_SECONDS = 60;

emailWebhookRoutes.post('/email-inbound', async (c) => {
  // 1. Rate limit (keyed by source IP so a single abusive IP can't flood the queue)
  const ip = getTrustedClientIp(c, 'unknown');
  const rate = await rateLimiter(getRedis(), `inbound-email:${rateLimitIpKey(ip)}`, RATE_LIMIT, RATE_WINDOW_SECONDS);
  if (!rate.allowed) {
    return c.json({ error: 'Too Many Requests' }, 429);
  }

  // 2. HMAC verify — provider.verify reads the multipart body via req.parseBody()
  //    (Hono caches the parsed body so the second call in parse() is cheap).
  const valid = await provider.verify(c.req);
  if (!valid) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  // 3. Parse the verified request into a normalized email
  let parsed;
  try {
    parsed = await provider.parse(c.req);
  } catch (err) {
    return c.json({
      error: 'Bad Request',
      detail: err instanceof Error ? err.message : 'parse failed'
    }, 400);
  }

  // 4. Store it, then answer. A 202 ends the provider's retries, so it is only given
  //    once the message is in Postgres; without that the answer is 503 and the
  //    provider delivers it again.
  try {
    await acceptInboundEmail(parsed);
  } catch (err) {
    console.error('[EmailWebhook] Failed to store inbound email:', err instanceof Error ? err.message : err);
    captureException(err);
    return c.json({ error: 'Service Unavailable' }, 503);
  }

  return c.json({ accepted: true }, 202);
});
