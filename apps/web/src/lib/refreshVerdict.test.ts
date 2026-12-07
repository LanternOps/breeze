import { describe, expect, it } from 'vitest';
import { classifyRefreshStatus, reconnectDelayMs, verdictOfRefreshOutcome } from './refreshVerdict';

describe('classifyRefreshStatus (#13507)', () => {
  // Status of POST /auth/refresh (null: no HTTP answer reached the client).
  const table: Array<[number | null, ReturnType<typeof classifyRefreshStatus>]> = [
    [200, 'refreshed'],
    [201, 'refreshed'],
    [401, 'refused'],
    [403, 'refused'],
    [400, 'refused'],
    [404, 'refused'],
    [409, 'no_verdict'],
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
  it('doubles from one second and is capped at thirty seconds', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(reconnectDelayMs)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
  });
});
