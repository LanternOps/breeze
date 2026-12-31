import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const evalMock = vi.fn();
let redisClient: { eval: typeof evalMock } | null = { eval: evalMock };
vi.mock('../../services/redis', () => ({ getRedis: () => redisClient }));
const warnStoreMock = vi.fn();
vi.mock('../../services/redisStoreWarning', () => ({ warnRedisStoreError: (...a: unknown[]) => warnStoreMock(...a) }));

import {
  evaluateLowReadinessInMemory,
  evaluateLowReadinessInRedis,
  readinessLowStateKey,
  READINESS_LOW_STATE_TTL_SECONDS,
} from './readinessLowState';

const T = { low: 70, recovery: 75 };
const AT = { previousAtMs: 1000, nextAtMs: 2000 };

describe('readinessLowState (memory backend, as on main)', () => {
  // Each row: [previousScore for the first call, scores, expected emissions]
  const table: Array<[string, number | null, number[], boolean[]]> = [
    ['first low from no history', null, [10], [true]],
    ['stays low emits once', null, [10, 20, 30], [true, false, false]],
    ['gap between low and recovery keeps low', null, [10, 72, 74, 60], [true, false, false, false]],
    ['recovery then drop emits again', null, [10, 80, 10], [true, false, true]],
    ['previous score low suppresses', 40, [10], [false]],
    ['previous score ok emits', 90, [10], [true]],
    ['high stays high', 90, [95, 80], [false, false]],
    ['boundary 70 is not low', 90, [70], [false]],
    ['recovery exactly 75', 40, [75, 10], [false, true]],
  ];
  it.each(table)('%s', (name, previous, scores, expected) => {
    const org = `org-${name}`;
    const out = scores.map((s, i) => evaluateLowReadinessInMemory(org, 'dev', i === 0 ? previous : null, s, T));
    expect(out).toEqual(expected);
  });

  it('never calls Redis', () => {
    evalMock.mockClear();
    evaluateLowReadinessInMemory('o2', 'd2', null, 5, T);
    expect(evalMock).not.toHaveBeenCalled();
  });
});

describe('readinessLowState (Redis backend)', () => {
  beforeEach(() => { evalMock.mockReset(); warnStoreMock.mockReset(); redisClient = { eval: evalMock }; });
  afterEach(() => { redisClient = { eval: evalMock }; });

  it('uses the documented key and one eval with all inputs', async () => {
    evalMock.mockResolvedValue(1);
    expect(await evaluateLowReadinessInRedis('org', 'dev', 90, 10, T, AT)).toBe(true);
    expect(evalMock).toHaveBeenCalledTimes(1);
    const args = evalMock.mock.calls[0]!;
    expect(args[1]).toBe(1);
    expect(args[2]).toBe('backup:readiness-low:org:dev');
    expect(readinessLowStateKey('org', 'dev')).toBe('backup:readiness-low:org:dev');
    expect(args.slice(3)).toEqual(['90', '10', '70', '75', String(READINESS_LOW_STATE_TTL_SECONDS), '1000', '2000']);
  });

  it('sends an empty previous score and time for null', async () => {
    evalMock.mockResolvedValue(0);
    expect(await evaluateLowReadinessInRedis('org', 'dev', null, 10, T, { previousAtMs: null, nextAtMs: 2000 })).toBe(false);
    expect(evalMock.mock.calls[0]![3]).toBe('');
    expect(evalMock.mock.calls[0]![8]).toBe('');
  });

  it('TTL is longer than the daily recompute', () => {
    expect(READINESS_LOW_STATE_TTL_SECONDS).toBeGreaterThanOrEqual(2 * 24 * 3600);
  });

  const failing: Array<[string, () => void]> = [
    ['eval rejects', () => { evalMock.mockRejectedValue(new Error('Command timed out')); }],
    ['getRedis null', () => { redisClient = null; }],
  ];
  it.each(failing)('%s: decides from previousScore alone, no throw', async (_n, arrange) => {
    arrange();
    expect(await evaluateLowReadinessInRedis('o', 'd', 90, 10, T, AT)).toBe(true);
    expect(await evaluateLowReadinessInRedis('o', 'd', 40, 10, T, AT)).toBe(false);
    expect(await evaluateLowReadinessInRedis('o', 'd', null, 10, T, AT)).toBe(true);
    expect(await evaluateLowReadinessInRedis('o', 'd', 90, 80, T, AT)).toBe(false);
    expect(warnStoreMock).toHaveBeenCalled();
  });

  it('a failing Redis does not write the memory map', async () => {
    evalMock.mockRejectedValue(new Error('Command timed out'));
    await evaluateLowReadinessInRedis('orgM', 'devM', 90, 10, T, AT);
    // Memory map untouched: with previous 90 and no memory state, a memory call emits.
    expect(evaluateLowReadinessInMemory('orgM', 'devM', 90, 10, T)).toBe(true);
  });
});
