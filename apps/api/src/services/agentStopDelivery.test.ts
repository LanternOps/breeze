/**
 * The stop of a session whose agent may be anywhere (#13656 W3b): where it is
 * sent, what confirms it, how long it is repeated, and that no timer outlives
 * it. That a real shell is stopped on the new owner is in
 * __tests__/multiApi/agentMove.test.ts.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { dispatch, readAgentPresence, publish, peers, order, redisGet } = vi.hoisted(() => ({
  dispatch: vi.fn(), readAgentPresence: vi.fn(), publish: vi.fn(), peers: vi.fn(), order: [] as string[], redisGet: vi.fn(),
}));
vi.mock('../db', () => ({
  runOutsideDbContext: (fn: () => unknown) => { order.push('outside'); return fn(); },
  runAfterDbContextCommit: (_label: string, fn: () => unknown) => fn(),
}));
vi.mock('./agentPresence', () => ({ readAgentPresence }));
vi.mock('./agentRouting', () => ({ dispatch }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('./redis', () => ({ getRedis: () => ({ publish, get: redisGet }) }));
vi.mock('./instanceRegistry', () => ({ provenPeerInstances: peers }));

import {
  __agentStopDeliveryStateForTest, __resetAgentStopDeliveryForTest, AGENT_STOP_ANSWER_WAIT_MS, AGENT_STOP_MAX_CONCURRENT, AGENT_STOP_MAX_PENDING,
  AGENT_STOP_MAX_PENDING_PER_AGENT, AGENT_STOP_RETRY_WINDOW_MS, deliverAgentStop, noteAgentStopAnswer, pendingAgentStops, stopAgentStopDelivery,
  type AgentStopCommand,
} from './agentStopDelivery';
import { applyClusterWaiterMessage } from './clusterWaiters';
import { INSTANCE_ID } from './instanceIdentity';
import { registerLocalAgentSockets, type LocalAgentSockets } from './localAgentSockets';
import { metricsRegistry } from './metricsRegistry';
import { captureException } from './sentry';

const STOP: AgentStopCommand = { id: 'term-stop-1', type: 'terminal_stop', payload: { sessionId: '1' } };
const sendHere = vi.fn<(agentId: string, command: AgentStopCommand) => boolean>();
const flush = () => vi.advanceTimersByTimeAsync(0);
const relayedIds = () => dispatch.mock.calls.map(([, command]) => command.id);
const counted = async (result: string) => {
  const metric = await metricsRegistry.getSingleMetric('breeze_agent_session_stops_total')!.get();
  return metric.values.find((v) => v.labels.result === result)!.value;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
  order.length = 0;
  __resetAgentStopDeliveryForTest();
  registerLocalAgentSockets({ sendCommandToAgent: sendHere } as unknown as LocalAgentSockets);
  sendHere.mockReturnValue(false);
  peers.mockReturnValue(['other']);
  publish.mockResolvedValue(1);
  dispatch.mockResolvedValue({ status: 'offline' });
  redisGet.mockResolvedValue(null);
});
afterEach(() => { __resetAgentStopDeliveryForTest(); vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('where a stop is sent', () => {
  it('to the process the lease names when the socket here is gone, outside any DB context', async () => {
    dispatch.mockResolvedValue({ status: 'sent', via: 'relay' });
    deliverAgentStop('agent-1', STOP);
    await flush();
    expect(order).toEqual(['outside']);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('agent-1', STOP, { forceRelay: true });
  });

  it.each([
    ['the lease names this process', { instanceId: INSTANCE_ID, connectionToken: 't' }],
    ['no lease can be read', null],
  ])('a write to the socket here is not relayed when %s', async (_name, lease) => {
    sendHere.mockReturnValue(true);
    readAgentPresence.mockResolvedValue(lease);
    deliverAgentStop('agent-1', STOP);
    await flush();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('a write to a half-open socket is not enough: the lease names another process, which gets it too', async () => {
    sendHere.mockReturnValue(true);
    readAgentPresence.mockResolvedValue({ instanceId: 'other', connectionToken: 't' });
    deliverAgentStop('agent-1', STOP);
    await flush();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('agent-1', STOP, { forceRelay: true });
  });
});

describe('what confirms a stop', () => {
  const sent = async () => {
    sendHere.mockReturnValue(true);
    deliverAgentStop('agent-1', STOP);
    await flush();
    expect(pendingAgentStops(), 'written is not done').toBe(1);
  };
  const isDone = () => { expect(pendingAgentStops()).toBe(0); expect(vi.getTimerCount()).toBe(0); };

  it('the agent says it is done', async () => {
    const before = await counted('confirmed');
    await sent();
    expect(noteAgentStopAnswer('agent-1', 'term-stop-1', 'completed')).toBe(true);
    isDone();
    expect(publish, 'nobody else has to be told').not.toHaveBeenCalled();
    expect(await counted('confirmed')).toBe(before + 1);
  });

  it('the agent says it knows no such session, in the words of the Go agent: a repeated stop is harmless', async () => {
    const go = readFileSync(path.resolve(__dirname, '../../../../agent/internal/terminal/terminal.go'), 'utf8');
    expect(go).toMatch(/func \(m \*Manager\) StopSession[\s\S]{0,300}fmt\.Errorf\("session %s not found", id\)/);
    await sent();
    noteAgentStopAnswer('agent-1', 'term-stop-1', 'failed', 'session 1 not found');
    isDone();
  });

  it('a refusal does not: the stop is repeated under an id the agent has not seen, at the next wait', async () => {
    await sent();
    noteAgentStopAnswer('agent-1', 'term-stop-1', 'failed', 'command rejected, worker pool full');
    expect(pendingAgentStops()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(sendHere).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sendHere.mock.calls.map(([, command]) => command)).toEqual([STOP, { ...STOP, id: 'term-stop-1-r1' }]);
    noteAgentStopAnswer('agent-1', 'term-stop-1-r1', 'completed');
    isDone();
  });

  it('a refusal that comes while the lease is still read is not forgotten', async () => {
    let lease!: (value: null) => void;
    sendHere.mockReturnValue(true);
    readAgentPresence.mockReturnValueOnce(new Promise((resolve) => { lease = resolve; }));
    deliverAgentStop('agent-1', STOP);
    noteAgentStopAnswer('agent-1', 'term-stop-1', 'failed', 'command rejected, worker pool full');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sendHere, 'one attempt at a time').toHaveBeenCalledTimes(1);
    lease(null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sendHere).toHaveBeenCalledTimes(2);
  });

  it('no answer does not: it is repeated after the answer wait', async () => {
    await sent();
    await vi.advanceTimersByTimeAsync(AGENT_STOP_ANSWER_WAIT_MS - 1);
    expect(sendHere).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sendHere).toHaveBeenCalledTimes(2);
  });

  it('an answer to an earlier attempt counts, and one from another agent never does', async () => {
    await sent();
    await vi.advanceTimersByTimeAsync(AGENT_STOP_ANSWER_WAIT_MS);
    noteAgentStopAnswer('agent-2', 'term-stop-1', 'completed');
    await flush();
    expect(pendingAgentStops()).toBe(1);
    noteAgentStopAnswer('agent-1', 'term-stop-1', 'completed');
    isDone();
  });

  it('an answer on the process the agent moved to reaches the one that waits, as an id only', async () => {
    noteAgentStopAnswer('agent-1', 'term-stop-1-r2', 'completed', 'secret');
    expect(publish).toHaveBeenCalledExactlyOnceWith('breeze:cluster-waiters', JSON.stringify({
      v: 1, op: 'resolved', origin: INSTANCE_ID, ns: 'agent-stop', id: 'agent-1:term-stop-1',
    }));
    await sent();
    applyClusterWaiterMessage(JSON.stringify({ v: 1, op: 'resolved', origin: 'other', ns: 'agent-stop', id: 'agent-1:term-stop-1' }));
    isDone();
  });

  it('only answers to a stop are taken, and none with no slots configured', () => {
    expect(noteAgentStopAnswer('agent-1', 'term-start-1', 'failed', 'x')).toBe(false);
    vi.stubEnv('BREEZE_API_SLOTS', '');
    expect(noteAgentStopAnswer('agent-1', 'term-stop-1', 'completed')).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('how long a stop is repeated', () => {
  it('while the agent is connected nowhere, or the send is uncertain, each time with its own id', async () => {
    dispatch.mockResolvedValueOnce({ status: 'offline' }).mockResolvedValueOnce({ status: 'indeterminate' }).mockResolvedValue({ status: 'sent' });
    deliverAgentStop('agent-1', STOP);
    await vi.advanceTimersByTimeAsync(999);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(relayedIds()).toEqual(['term-stop-1', 'term-stop-1-r1', 'term-stop-1-r2']);
  });

  it('with jitter: up to a quarter longer', async () => {
    vi.mocked(Math.random).mockReturnValue(0.999);
    deliverAgentStop('agent-1', STOP);
    await vi.advanceTimersByTimeAsync(1_240);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('an attempt that throws is repeated like any other', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    dispatch.mockRejectedValueOnce(new Error('broken'));
    deliverAgentStop('agent-1', STOP);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it.each([['offline', 0], ['indeterminate', 1]])('for its window, then says so once with the last answer (%s), and leaves no timer', async (status, reported) => {
    const before = await counted('given_up');
    dispatch.mockResolvedValue({ status });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    deliverAgentStop('agent-1', STOP);
    await vi.advanceTimersByTimeAsync(AGENT_STOP_RETRY_WINDOW_MS * 2);
    expect(dispatch.mock.calls.length).toBeGreaterThan(12);
    expect(dispatch.mock.calls.length).toBeLessThan(17);
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`(last answer: ${status})`));
    expect(captureException).toHaveBeenCalledTimes(reported);
    expect(await counted('given_up')).toBe(before + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('one that is already being delivered is not started again', async () => {
    deliverAgentStop('agent-1', STOP);
    deliverAgentStop('agent-1', STOP);
    deliverAgentStop('agent-2', STOP);
    await flush();
    expect(dispatch.mock.calls.map(([agentId]) => agentId)).toEqual(['agent-1', 'agent-2']);
  });
});

describe('how many stops', () => {
  const many = (count: number) => {
    for (let i = 0; i < count; i += 1) deliverAgentStop('agent-1', { ...STOP, id: `term-stop-s${i}` });
  };

  it('are attempted at once: the rest wait their turn, and one confirmed meanwhile is not sent', async () => {
    const done: Array<() => void> = [];
    dispatch.mockImplementation(() => new Promise((resolve) => { done.push(() => resolve({ status: 'sent' })); }));
    many(AGENT_STOP_MAX_CONCURRENT + 3);
    await flush();
    expect(dispatch).toHaveBeenCalledTimes(AGENT_STOP_MAX_CONCURRENT);
    noteAgentStopAnswer('agent-1', `term-stop-s${AGENT_STOP_MAX_CONCURRENT}`, 'completed');
    done[0]!();
    await flush();
    expect(relayedIds().slice(AGENT_STOP_MAX_CONCURRENT)).toEqual([`term-stop-s${AGENT_STOP_MAX_CONCURRENT + 1}`]);
    for (const finish of done.splice(0)) finish();
    await flush();
    for (const finish of done.splice(0)) finish();
    await flush();
    expect(dispatch).toHaveBeenCalledTimes(AGENT_STOP_MAX_CONCURRENT + 2);
  });

  /** The process's cap, filled by enough agents that none reaches its own share. */
  const fill = () => {
    for (let i = 0; i < AGENT_STOP_MAX_PENDING; i += 1) {
      deliverAgentStop(`agent-f${Math.floor(i / (AGENT_STOP_MAX_PENDING_PER_AGENT / 2))}`, { ...STOP, id: `term-stop-f${i}` });
    }
  };
  const sentFor = (agentId: string) => dispatch.mock.calls.filter(([id]) => id === agentId).map(([, command]) => command.id);

  it('may wait for an answer: one more gets one attempt through the agent\'s owner, not repeated, counted, and logged once a minute (#14399 item 3)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = await counted('overflow');
    // The tracked ones stay in flight, so that only the one past the cap could repeat.
    dispatch.mockImplementation(async (agentId: string) => (agentId === 'agent-9' ? { status: 'sent', via: 'relay' } : new Promise(() => {})));
    fill();
    deliverAgentStop('agent-9', STOP);
    deliverAgentStop('agent-9', { ...STOP, id: 'term-stop-2' });
    await flush();
    expect(pendingAgentStops()).toBe(AGENT_STOP_MAX_PENDING);
    // The agent is on another process: a write here would not reach it.
    expect(sentFor('agent-9')).toEqual(['term-stop-1', 'term-stop-2']);
    expect(dispatch.mock.calls.find(([id]) => id === 'agent-9')![2]).toEqual({ forceRelay: true });
    // A tracked stop is repeated after 1 s, or 10 s once sent.
    await vi.advanceTimersByTimeAsync(AGENT_STOP_ANSWER_WAIT_MS * 1.25);
    expect(sentFor('agent-9'), 'not repeated').toHaveLength(2);
    expect(await counted('overflow')).toBe(before + 2);
    expect(error.mock.calls.filter(([line]) => String(line).includes('stops are waiting'))).toEqual([
      [expect.stringContaining(`${AGENT_STOP_MAX_PENDING} stops are waiting`)],
    ]);
  }, 60_000);

  it.each([['offline', 0], ['indeterminate', 1], ['failed', 1]])('one that does not reach the agent (%s) is counted, logged once a minute, and reported unless the agent is connected nowhere (#14399 item 3)', async (status, reported) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = { sent: await counted('overflow'), unsent: await counted('overflow_unsent') };
    dispatch.mockImplementation(async (agentId: string) => (agentId === 'agent-9' ? { status } : new Promise(() => {})));
    fill();
    deliverAgentStop('agent-9', STOP);
    deliverAgentStop('agent-9', { ...STOP, id: 'term-stop-2' });
    await flush();
    expect(await counted('overflow_unsent')).toBe(before.unsent + 2);
    expect(await counted('overflow'), 'uncertain is not sent').toBe(before.sent);
    expect(error.mock.calls.filter(([line]) => String(line).includes('did not reach the agent'))).toEqual([
      [expect.stringContaining(`(${status})`)],
    ]);
    expect(captureException).toHaveBeenCalledTimes(reported);
  });

  it('those attempts are bounded too: past the limit in flight, one direct write here (#14399 item 3)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = await counted('overflow_direct');
    const unsent = await counted('overflow_unsent');
    fill();
    dispatch.mockReturnValue(new Promise(() => {}));
    sendHere.mockClear();
    for (let i = 0; i <= AGENT_STOP_MAX_CONCURRENT; i += 1) deliverAgentStop('agent-9', { ...STOP, id: `term-stop-o${i}` });
    await flush();
    const last = `term-stop-o${AGENT_STOP_MAX_CONCURRENT}`;
    expect(sentFor('agent-9')).toHaveLength(AGENT_STOP_MAX_CONCURRENT);
    expect(sentFor('agent-9')).not.toContain(last);
    expect(sendHere.mock.calls.filter(([, command]) => command.id === last)).toHaveLength(1);
    // The socket here took it.
    expect(await counted('overflow_direct')).toBe(before);
    expect(await counted('overflow_unsent'), 'there is no socket here: nothing was written').toBe(unsent + 1);
    sendHere.mockReturnValue(true);
    deliverAgentStop('agent-9', { ...STOP, id: 'term-stop-written' });
    expect(await counted('overflow_direct')).toBe(before + 1);
  });

  it('one agent cannot fill the process\'s cap: past its own share its stops overflow, and the others\' are still tracked (#14399 item 3)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    many(AGENT_STOP_MAX_PENDING_PER_AGENT + 1);
    expect(pendingAgentStops()).toBe(AGENT_STOP_MAX_PENDING_PER_AGENT);
    deliverAgentStop('agent-2', STOP);
    expect(pendingAgentStops()).toBe(AGENT_STOP_MAX_PENDING_PER_AGENT + 1);
    noteAgentStopAnswer('agent-1', 'term-stop-s0', 'completed');
    deliverAgentStop('agent-1', { ...STOP, id: 'term-stop-again' });
    expect(pendingAgentStops(), 'its share is free again once one is done').toBe(AGENT_STOP_MAX_PENDING_PER_AGENT + 1);
  });

  it('a stop given up while it waits for its turn leaves the queue at once (#14399 item 3)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    dispatch.mockReturnValue(new Promise(() => {}));
    many(AGENT_STOP_MAX_CONCURRENT + 5);
    await flush();
    expect(__agentStopDeliveryStateForTest()).toEqual({ pending: AGENT_STOP_MAX_CONCURRENT + 5, queued: 5, perAgent: 1 });
    await vi.advanceTimersByTimeAsync(AGENT_STOP_RETRY_WINDOW_MS);
    expect(__agentStopDeliveryStateForTest()).toEqual({ pending: 0, queued: 0, perAgent: 0 });
  });
});

describe('a stop of a session whose id was taken again (#14399 item 2)', () => {
  const FENCE = { kind: 'terminal' as const, sessionId: '1', generation: 3 };
  const GEN_KEY = 'remote:ws:{terminal:1}:generation';

  it('is not repeated once a newer generation holds the id: that would stop the new shell', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = await counted('superseded');
    deliverAgentStop('agent-1', STOP, FENCE);
    await flush();
    expect(redisGet, 'the first attempt goes before the id is given up, and is not fenced').not.toHaveBeenCalled();
    expect(relayedIds()).toEqual(['term-stop-1']);
    redisGet.mockResolvedValue('4');
    await vi.advanceTimersByTimeAsync(AGENT_STOP_RETRY_WINDOW_MS);
    expect(redisGet).toHaveBeenCalledWith(GEN_KEY);
    expect(relayedIds()).toEqual(['term-stop-1']);
    expect(pendingAgentStops()).toBe(0);
    expect(await counted('superseded')).toBe(before + 1);
    expect(captureException).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is repeated while the id is still at its generation', async () => {
    redisGet.mockResolvedValue('3');
    deliverAgentStop('agent-1', STOP, FENCE);
    await vi.advanceTimersByTimeAsync(1_000 + 2_000);
    expect(relayedIds()).toEqual(['term-stop-1', 'term-stop-1-r1', 'term-stop-1-r2']);
  });

  it('a generation that cannot be read holds the repeat back, and it is tried at the next wait', async () => {
    redisGet.mockRejectedValueOnce(new Error('Command timed out'));
    redisGet.mockResolvedValue('3');
    deliverAgentStop('agent-1', STOP, FENCE);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(relayedIds()).toEqual(['term-stop-1']);
    expect(pendingAgentStops()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(relayedIds()).toEqual(['term-stop-1', 'term-stop-1-r1']);
  });

  it('a generation key that is absent is no newer owner: the repeat is sent', async () => {
    redisGet.mockResolvedValue(null);
    deliverAgentStop('agent-1', STOP, FENCE);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(relayedIds()).toEqual(['term-stop-1', 'term-stop-1-r1']);
  });

  it('a stop without a fence reads nothing', async () => {
    deliverAgentStop('agent-1', STOP);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(redisGet).not.toHaveBeenCalled();
    expect(relayedIds()).toHaveLength(3);
  });
});

describe('shutdown', () => {
  it('clears what is waiting, and an attempt still running schedules no more', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    deliverAgentStop('agent-1', STOP);
    await flush();
    let answer!: (outcome: unknown) => void;
    dispatch.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    deliverAgentStop('agent-2', STOP);
    await flush();
    await stopAgentStopDelivery();
    expect(warn.mock.calls.map(([line]) => line), 'what is dropped is named').toEqual([
      expect.stringContaining('terminal_stop term-stop-1 for agent agent-1 is given up'),
      expect.stringContaining('for agent agent-2 is given up'),
    ]);
    answer({ status: 'offline' });
    await flush();
    expect(pendingAgentStops()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a session that ends after it gets one direct write', async () => {
    await stopAgentStopDelivery();
    deliverAgentStop('agent-1', STOP);
    expect(sendHere).toHaveBeenCalledExactlyOnceWith('agent-1', STOP);
    expect(pendingAgentStops()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
