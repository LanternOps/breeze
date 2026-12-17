import type { MiddlewareHandler } from 'hono';
import { foldKey } from '../../services/restartSuspendFence';

/**
 * #13203 — the per-restart BitLocker choice has exactly one spelling: a
 * top-level `bitLockerChoice` on the console restart routes. This runs on the
 * raw body, before validation, so a near-miss (`bitlockerChoice`, `bitLocker`)
 * or a copy tucked into `payload` is refused loudly instead of being stripped
 * or forwarded to the agent as an unknown payload key.
 *
 * Keys are folded exactly as the suspend-key fence folds them.
 */
// Case-folded like the fence, then separators dropped, so `bit_locker_choice`,
// `bit-locker` and `Bit Locker Choice` read as the near-misses they are.
const norm = (k: string): string => foldKey(k).replace(/[^a-z0-9]/g, '');
const FOLDED_BITLOCKER = norm('bitlocker');
const FOLDED_CHOICE = norm('bitLockerChoice');

const RESTART_ROUTE_MESSAGE =
  'Send the BitLocker choice as "bitLockerChoice" at the top level of the request, not inside "payload" and not under another name. Its values are "policy" or "none".';
const REFUSE_ALL_MESSAGE =
  'This route does not take a BitLocker choice; use POST /devices/:id/commands.';

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export function refuseBitLockerChoiceMisuse(mode: 'restart-route' | 'refuse-all'): MiddlewareHandler {
  return async (c, next) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return next(); }
    if (!isPlainObject(body)) return next();

    const payloadKeys = isPlainObject(body.payload) ? Object.keys(body.payload) : [];
    const refuse = mode === 'refuse-all'
      ? [...Object.keys(body), ...payloadKeys].some((k) => norm(k).includes(FOLDED_BITLOCKER))
      : Object.keys(body).some((k) => k !== 'bitLockerChoice' && norm(k).includes(FOLDED_BITLOCKER)) ||
        payloadKeys.some((k) => norm(k).includes(FOLDED_CHOICE));
    if (!refuse) return next();
    return c.json({ error: mode === 'refuse-all' ? REFUSE_ALL_MESSAGE : RESTART_ROUTE_MESSAGE }, 400);
  };
}
