import type { MiddlewareHandler } from 'hono';
import { isOperatorRestartType } from '@breeze/shared';
import { foldKey, RESTART_SUSPEND_PAYLOAD_KEY } from '../../services/restartSuspendFence';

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
// The agent's own key: the suspend-key fence refuses it with its own code.
const FOLDED_SUSPEND_KEY = norm(RESTART_SUSPEND_PAYLOAD_KEY);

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
    if (mode === 'refuse-all') {
      if ([...Object.keys(body), ...payloadKeys].some((k) => norm(k).includes(FOLDED_BITLOCKER))) {
        return c.json({ error: REFUSE_ALL_MESSAGE, code: 'BITLOCKER_CHOICE_NOT_ACCEPTED' }, 400);
      }
      return next();
    }
    // On an operator restart any BitLocker-like key inside `payload` is a
    // mistake (`bitLocker`, `skipBitLocker`); for other types only the exact
    // choice spelling is.
    const restart = typeof body.type === 'string' && isOperatorRestartType(body.type);
    const misplaced =
      Object.keys(body).some((k) => k !== 'bitLockerChoice' && norm(k).includes(FOLDED_BITLOCKER)) ||
      payloadKeys.some((k) => {
        const n = norm(k);
        return restart ? n.includes(FOLDED_BITLOCKER) && n !== FOLDED_SUSPEND_KEY : n.includes(FOLDED_CHOICE);
      });
    if (!misplaced) return next();
    return c.json({ error: RESTART_ROUTE_MESSAGE, code: 'BITLOCKER_CHOICE_MISPLACED' }, 400);
  };
}
