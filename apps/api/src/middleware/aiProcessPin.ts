/**
 * AI sessions on one process (#13656 W4d; the contract is item 8 of
 * services/apiSlots.ts). A live AI session, its event stream and its tool and
 * plan waiters exist only in the memory of the process that runs it. With
 * several API processes the proxy therefore sends every AI session route to
 * the AI slot's process, and this middleware makes every other process refuse
 * one that reaches it anyway (a caller that bypasses the proxy, a proxy file
 * rendered from other values), before any session work: a retryable 503, never
 * a session started or served where the rest of it cannot be found.
 *
 * Mounted by each router that serves those routes, after its authentication,
 * on exactly the paths of AI_PINNED_PATHS. So an unauthenticated caller gets
 * the answer it gets today; an authenticated one gets the same refusal for
 * every request of the family, which says nothing of the session or of its own
 * permissions. Those are checked on the AI process, as before.
 *
 * With BREEZE_API_SLOTS unset, which is every one-process install, it passes
 * every request through: it reads no store and adds nothing to the answer.
 */
import { Counter } from 'prom-client';
import type { MiddlewareHandler } from 'hono';
import { breezeAiSlot, breezeInstanceSlot, isAiProcess } from '../config/env';
import { metricsRegistry } from '../services/metricsRegistry';

export const AI_PROCESS_ELSEWHERE = 'AI_PROCESS_ELSEWHERE';
export const AI_PIN_METRIC = 'breeze_ai_pin_refusals_total';

/** Seconds. The proxy sends the next attempt to the AI process; this only paces a misrouted client. */
const RETRY_AFTER_SECONDS = '5';
/** At most one warning per minute per process: a proxy rendered from other values refuses every AI request. */
const WARN_INTERVAL_MS = 60_000;
let lastWarnAt = 0;

const refusals: Counter =
  (metricsRegistry.getSingleMetric(AI_PIN_METRIC) as Counter | undefined)
  ?? new Counter({
    name: AI_PIN_METRIC,
    help: 'AI session requests refused because this API process is not the AI slot (BREEZE_AI_SLOT); each one bypassed or missed the proxy pin (#13656 W4d)',
    registers: [metricsRegistry],
  });

export function aiProcessPin(): MiddlewareHandler {
  return async (c, next) => {
    if (isAiProcess()) return next();
    refusals.inc();
    const now = Date.now();
    if (now - lastWarnAt >= WARN_INTERVAL_MS) {
      lastWarnAt = now;
      console.warn('[ai-pin] refused an AI session request: this process is not the AI slot. A refusal through the proxy means it was rendered with other BREEZE_API_SLOTS or BREEZE_AI_SLOT values than this process.', {
        thisSlot: breezeInstanceSlot(), aiSlot: breezeAiSlot(), method: c.req.method, path: c.req.path,
      });
    }
    c.header('Retry-After', RETRY_AFTER_SECONDS);
    return c.json({
      error: 'AI sessions are served by another API process. Please try again.',
      code: AI_PROCESS_ELSEWHERE,
      retryable: true,
    }, 503);
  };
}
