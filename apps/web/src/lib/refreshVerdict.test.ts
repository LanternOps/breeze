import { describe, expect, it } from 'vitest';
import {
  classifyRefreshStatus,
  RECONNECT_MAX_DELAY_MS,
  reconnectDelayMs,
  RETRY_JITTER_FACTOR,
  verdictOfRefreshOutcome,
} from './refreshVerdict';

describe('classifyRefreshStatus (#13507)', () => {
  // Status of POST /auth/refresh (null: no HTTP answer reached the client).
  const table: Array<[number | null, ReturnType<typeof classifyRefreshStatus>]> = [
    [200, 'refreshed'],
    [201, 'refreshed'],
    [401, 'refused'],
    [403, 'refused'],
    [400, 'refused'],
    [404, 'refused'],
    [409, 'refused'],
    [408, 'no_verdict'],
    [425, 'no_verdict'],
    [429, 'no_verdict'],
    [500, 'no_verdict'],
    [502, 'no_verdict'],
    [503, 'no_verdict'],
    [504, 'no_verdict'],
    [null, 'no_verdict'],
  ];
  it.each(table)('status %s -> %s', (status, verdict) => {
    expect(classifyRefreshStatus(status)).toBe(verdict);
  });
});

describe('verdictOfRefreshOutcome', () => {
  it.each([
    ['restored', 'refreshed'],
    ['auth-failed', 'refused'],
    ['origin-rejected', 'refused'],
    ['transient', 'no_verdict'],
    ['throttled', 'no_verdict'],
  ] as const)('%s -> %s', (outcome, verdict) => {
    expect(verdictOfRefreshOutcome(outcome)).toBe(verdict);
  });
});

describe('reconnectDelayMs', () => {
  it('doubles from one second; the base is capped so the jittered wait never exceeds thirty seconds', () => {
    const noJitter = () => 0;
    expect([0, 1, 2, 3, 4, 5, 6, 20].map((n) => reconnectDelayMs(n, noJitter))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 24_000, 24_000, 24_000,
    ]);
  });

  // Tabs pushed into reconnect by the same outage must not wake in phase:
  // additive jitter of up to 25%, the same factor as the throttle path.
  it('adds up to 25% jitter and never exceeds the thirty-second cap', () => {
    const maxJitter = () => 0.999_999;
    expect(reconnectDelayMs(0, maxJitter)).toBe(1_249);
    expect(reconnectDelayMs(4, maxJitter)).toBe(19_999);
    expect(reconnectDelayMs(20, maxJitter)).toBe(29_999);
    for (let n = 0; n < 30; n += 1) {
      const d = reconnectDelayMs(n, Math.random);
      const base = reconnectDelayMs(n, () => 0);
      expect(d).toBeGreaterThanOrEqual(base);
      expect(d).toBeLessThanOrEqual(Math.floor(base * (1 + RETRY_JITTER_FACTOR)));
      expect(d).toBeLessThanOrEqual(RECONNECT_MAX_DELAY_MS);
    }
  });
});
