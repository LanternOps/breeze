/**
 * The stop of a session whose agent may be anywhere (#13656 W3b): where it is
 * sent, how long it is retried, and that no timer outlives it. That a real
 * shell is stopped on the new owner is in __tests__/multiApi/agentMove.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { dispatch, readAgentPresence, order } = vi.hoisted(() => ({ dispatch: vi.fn(), readAgentPresence: vi.fn(), order: [] as string[] }));
vi.mock('../db', () => ({ runOutsideDbContext: (fn: () => unknown) => { order.push('outside'); return fn(); } }));
vi.mock('./agentPresence', () => ({ readAgentPresence }));
vi.mock('./agentRouting', () => ({ dispatch }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import {
  __resetAgentStopDeliveryForTest, AGENT_STOP_RETRY_WINDOW_MS, deliverAgentStop, pendingAgentStops, stopAgentStopDelivery, type AgentStopCommand,
} from './agentStopDelivery';
import { INSTANCE_ID } from './instanceIdentity';
import { captureException } from './sentry';
import { registerLocalAgentSockets, type LocalAgentSockets } from './localAgentSockets';

const STOP: AgentStopCommand = { id: 'term-stop-1', type: 'terminal_stop', payload: { sessionId: '1' } };
const sendHere = vi.fn<() => boolean>();
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  order.length = 0;
  __resetAgentStopDeliveryForTest();
  registerLocalAgentSockets({ sendCommandToAgent: sendHere } as unknown as LocalAgentSockets);
  sendHere.mockReturnValue(false);
  dispatch.mockResolvedValue({ status: 'offline' });
});
afterEach(() => { __resetAgentStopDeliveryForTest(); vi.useRealTimers(); });

describe('deliverAgentStop', () => {
  it('sends to the process the lease names when the socket here is gone, outside any DB context', async () => {
    dispatch.mockResolvedValue({ status: 'sent', via: 'relay' });
    deliverAgentStop('agent-1', STOP);
    await flush();
    expect(order).toEqual(['outside']);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('agent-1', STOP, { forceRelay: true });
    expect(pendingAgentStops()).toBe(0);
  });

  it.each([
    ['the lease names this process', { instanceId: INSTANCE_ID, connectionToken: 't' }],
    ['no lease can be read', null],
  ])('a write to the socket here is enough when %s', async (_name, lease) => {
    sendHere.mockReturnValue(true);
    readAgentPresence.mockResolvedValue(lease);
    deliverAgentStop('agent-1', STOP);
    await flush();
    expect(dispatch).not.toHaveBeenCalled();
    expect(pendingAgentStops()).toBe(0);
  });

  it('a write to a half-open socket is not: the lease names another process, which gets it too', async () => {
    sendHere.mockReturnValue(true);
    readAgentPresence.mockResolvedValue({ instanceId: 'other', connectionToken: 't' });
    dispatch.mockResolvedValue({ status: 'sent', via: 'relay' });
    deliverAgentStop('agent-1', STOP);
    await flush();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith('agent-1', STOP, { forceRelay: true });
  });

  it('is tried again while the agent is connected nowhere, and an uncertain send is not taken as sent', async () => {
    dispatch.mockResolvedValueOnce({ status: 'offline' }).mockResolvedValueOnce({ status: 'indeterminate' }).mockResolvedValue({ status: 'sent' });
    deliverAgentStop('agent-1', STOP);
    await flush();
    await vi.advanceTimersByTimeAsync(999);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(dispatch.mock.calls.every(([, command]) => command === STOP), 'always the same command id').toBe(true);
    expect(pendingAgentStops()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an attempt that throws is tried again like any other', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    dispatch.mockRejectedValueOnce(new Error('broken')).mockResolvedValue({ status: 'sent' });
    deliverAgentStop('agent-1', STOP);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(pendingAgentStops()).toBe(0);
  });

  it.each([['offline', 0], ['indeterminate', 1]])('gives up after its window, says so once with the last answer (%s), and leaves no timer', async (status, reported) => {
    dispatch.mockResolvedValue({ status });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    deliverAgentStop('agent-1', STOP);
    await vi.advanceTimersByTimeAsync(AGENT_STOP_RETRY_WINDOW_MS * 2);
    expect(dispatch).toHaveBeenCalledTimes(15);
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`after 15 attempts (last answer: ${status})`));
    expect(captureException).toHaveBeenCalledTimes(reported);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shutdown clears what is waiting, and an attempt still running schedules no more', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    deliverAgentStop('agent-1', STOP);
    await flush();
    expect(pendingAgentStops()).toBe(1);
    let answer!: (outcome: unknown) => void;
    dispatch.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    deliverAgentStop('agent-2', STOP);
    await flush();
    await stopAgentStopDelivery();
    expect(warn, 'what is dropped is named').toHaveBeenCalledExactlyOnceWith(expect.stringContaining('terminal_stop term-stop-1 for agent agent-1 is given up'));
    answer({ status: 'offline' });
    await flush();
    expect(pendingAgentStops()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
