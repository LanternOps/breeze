/**
 * #13889: `rateLimiter` (services/rate-limit.ts) sends its sliding-window step
 * as one EVAL of SLIDING_WINDOW_CHARGE_SCRIPT instead of a MULTI chain. Unit
 * fakes that model the sorted set behind a `multi()` chain answer that EVAL
 * with this adapter: it replays the script's five commands, in order, through
 * the fake's own chain and returns the script's ten-slot reply (five replies,
 * then five error messages, `false` where there is none). The fake's sliding
 * window semantics are therefore exactly what they were.
 *
 * Any other script returns `undefined`, so a fake can fall through to its own
 * handling (or rateLimiter fails closed on the unexpected reply, as it would
 * against a real Redis that answered oddly).
 *
 * The real script's behaviour is proven against real Redis by
 * __tests__/integration/rateLimiterEquivalence.integration.test.ts.
 */
import { SLIDING_WINDOW_CHARGE_SCRIPT } from '../../services/rate-limit';

interface MultiChain {
  zremrangebyscore(key: string, min: string, max: number): MultiChain;
  zadd(key: string, ...args: Array<string | number>): MultiChain;
  zcard(key: string): MultiChain;
  zrange(key: string, start: number, stop: number, withScores: 'WITHSCORES'): MultiChain;
  expire(key: string, seconds: number): MultiChain;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}

export function isSlidingWindowChargeScript(script: unknown): boolean {
  return script === SLIDING_WINDOW_CHARGE_SCRIPT;
}

export async function slidingWindowEvalViaMulti(
  multi: () => unknown,
  script: unknown,
  ...args: Array<string | number>
): Promise<unknown[] | null | undefined> {
  if (!isSlidingWindowChargeScript(script)) return undefined;
  const [, key, windowStart, windowSeconds, ...pairs] = args;
  const results = await (multi() as MultiChain)
    .zremrangebyscore(String(key), '-inf', Number(windowStart))
    .zadd(String(key), ...pairs)
    .zcard(String(key))
    .zrange(String(key), 0, 0, 'WITHSCORES')
    .expire(String(key), Number(windowSeconds))
    .exec();
  if (!results) return null;
  return [
    ...results.map(([, reply]) => reply ?? false),
    ...results.map(([error]) => (error ? error.message : false)),
  ];
}
