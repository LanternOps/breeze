import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const held = vi.hoisted(() => ({ tasks: undefined as Array<() => unknown> | undefined }));
vi.mock('../db', () => ({
  // With no context held the work starts at once; inside one, when that commits.
  runAfterDbContextCommit: (_label: string, work: () => unknown) => {
    if (held.tasks) held.tasks.push(work);
    else void work();
  },
}));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { RELAY_TRANSPORT_DEADLINE_MS } from './agentCommandRelay';
import { earlierFollowUps, FOLLOW_UP_TURN_MS, followUpAfterCommit } from './commandResultFollowUp';
import type { DispatchDeviceCommandResult } from './dispatchDeviceCommand';
import { captureException } from './sentry';

const DELIVERED = { ok: true, delivery: 'delivered' } as DispatchDeviceCommandResult;
const settle = () => vi.advanceTimersByTimeAsync(0);

/** A delivery under way that ends when told to, and waits its turn as the queue's does. */
function push(deviceId: string, log: string[], name: string) {
  let end!: () => void;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const answered = vi.fn();
  void followUpAfterCommit({
    label: name, deviceId,
    deliver: async () => {
      await earlierFollowUps(deviceId);
      log.push(`${name} begins`);
      await ended;
      log.push(`${name} ends`);
      return DELIVERED;
    },
  })!.run().then(answered);
  return { end, answered };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  held.tasks = undefined;
});
afterEach(() => {
  expect(vi.getTimerCount(), 'no timer outlives its delivery').toBe(0);
  vi.useRealTimers();
});

describe('followUpAfterCommit (#14401)', () => {
  it('owes nothing when there is nothing to push', () => {
    expect(followUpAfterCommit({ label: 'none', deviceId: 'd', deliver: undefined })).toBeUndefined();
  });

  it('pushes nothing until it is run; run ends with the delivery and reports its result', async () => {
    const onDelivered = vi.fn();
    const deliver = vi.fn(async () => DELIVERED);
    const owed = followUpAfterCommit({ label: 'next', deviceId: 'd', deliver, onDelivered })!;
    expect(deliver).not.toHaveBeenCalled();
    await owed.run();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(onDelivered).toHaveBeenCalledWith(DELIVERED);
    expect(earlierFollowUps('d')).toBeUndefined();
  });

  it('another command to the device waits for the delivery; another device\'s does not', async () => {
    const first = push('d', [], 'first');
    const later = vi.fn();
    void earlierFollowUps('d')!.then(later);
    expect(earlierFollowUps('other')).toBeUndefined();
    await settle();
    expect([later.mock.calls.length, first.answered.mock.calls.length]).toEqual([0, 0]);
    first.end();
    await settle();
    expect([later.mock.calls.length, first.answered.mock.calls.length]).toEqual([1, 1]);
    expect(earlierFollowUps('d')).toBeUndefined();
  });

  it('two deliveries to one device keep the order in which they were run', async () => {
    const log: string[] = [];
    const [first, second] = [push('d', log, 'first'), push('d', log, 'second')];
    second.end();
    await settle();
    expect(log).toEqual(['first begins']);
    first.end();
    await settle();
    expect(log).toEqual(['first begins', 'first ends', 'second begins', 'second ends']);
  });

  it('a delivery that does not end holds the transport and later commands only for the relay\'s own deadline', async () => {
    expect(FOLLOW_UP_TURN_MS).toBe(RELAY_TRANSPORT_DEADLINE_MS);
    const stuck = push('d', [], 'stuck');
    const later = vi.fn();
    void earlierFollowUps('d')!.then(later);
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_TURN_MS - 1);
    expect([later.mock.calls.length, stuck.answered.mock.calls.length]).toEqual([0, 0]);
    await vi.advanceTimersByTimeAsync(1);
    expect([later.mock.calls.length, stuck.answered.mock.calls.length]).toEqual([1, 1]);
    expect(earlierFollowUps('d')).toBeUndefined();
    stuck.end();
  });

  it('a delivery that throws is reported, ends its turn, and does not reach the transport', async () => {
    const owed = followUpAfterCommit({ label: 'next', deviceId: 'd', deliver: async () => { throw new Error('unexpected'); } })!;
    await expect(owed.run()).resolves.toBeUndefined();
    expect(captureException).toHaveBeenCalledWith(new Error('unexpected'));
    expect(earlierFollowUps('d')).toBeUndefined();
  });

  it('run inside a held context waits for that to commit, and does not hold its caller', async () => {
    held.tasks = [];
    const deliver = vi.fn(async () => DELIVERED);
    await followUpAfterCommit({ label: 'next', deviceId: 'd', deliver })!.run();
    expect(deliver).not.toHaveBeenCalled();
    await held.tasks[0]!();
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
