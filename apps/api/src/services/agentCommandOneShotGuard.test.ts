/**
 * #12956 W03b: the one-shot guard's two bounded reads. A read is judged by the
 * monotonic time it took, not only by which promise settled first: after an
 * event-loop stall an answer can be processed before the overdue timer, and
 * it must still count as too late.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const presence = vi.hoisted(() => ({ readLease: vi.fn() }));
vi.mock('./agentPresence', () => ({ readAgentPresenceLease: presence.readLease }));

const dbState = vi.hoisted(() => ({ nowMs: '1700000000000' }));
vi.mock('../db', () => ({
  db: { execute: vi.fn(async () => [{ now_ms: dbState.nowMs }]) },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import {
  ONE_SHOT_GUARD_READ_TIMEOUT_MS,
  readOneShotDatabaseClock,
  verifyOneShotLease,
} from './agentCommandOneShotGuard';

const binding = { agentId: 'agent-1', instanceId: 'inst-a', connectionToken: 'tok-a', deadlineAt: Date.now() + 15_000 };

/** Monotonic time as the guard sees it: `start` before the read, then `afterMs` later once it settles. */
function stalledClock(afterMs: number): void {
  let first = true;
  const start = 1_000;
  vi.spyOn(performance, 'now').mockImplementation(() => {
    if (first) { first = false; return start; }
    return start + afterMs;
  });
}

beforeEach(() => {
  presence.readLease.mockReset();
  presence.readLease.mockResolvedValue({ lease: { instanceId: 'inst-a', connectionToken: 'tok-a' } });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('verifyOneShotLease: the read is judged by the time it took', () => {
  it('a matching lease read within the bound holds', async () => {
    stalledClock(10);
    await expect(verifyOneShotLease(binding)).resolves.toBe('holds');
  });

  it('a matching lease whose read took longer than the bound (a stalled loop let it win the race) is unavailable', async () => {
    stalledClock(ONE_SHOT_GUARD_READ_TIMEOUT_MS + 500);
    await expect(verifyOneShotLease(binding)).resolves.toBe('lease_unavailable');
  });
});

describe('readOneShotDatabaseClock: the read is judged by the time it took', () => {
  it('within the bound: the reading, with the monotonic time taken before the read', async () => {
    stalledClock(10);
    await expect(readOneShotDatabaseClock()).resolves.toEqual({ dbNowMs: 1_700_000_000_000, readStartedAt: 1_000 });
  });

  it('a reading that took longer than the bound is refused', async () => {
    stalledClock(ONE_SHOT_GUARD_READ_TIMEOUT_MS + 500);
    await expect(readOneShotDatabaseClock()).resolves.toBeNull();
  });
});
