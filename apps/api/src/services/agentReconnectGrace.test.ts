import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { readAgentPresence } = vi.hoisted(() => ({ readAgentPresence: vi.fn() }));
vi.mock('./agentPresence', () => ({ readAgentPresence }));

import {
  AGENT_LEASE_POLL_MS, AGENT_RECONNECT_GRACE_MS, agentReturnedHere, awaitAgentReturn, isAwaitingAgentReturn, stopAgentReconnectGrace,
} from './agentReconnectGrace';
import { INSTANCE_ID } from './instanceIdentity';

const elsewhere = { instanceId: 'other', connectionToken: 't' };
const gone = vi.fn();

describe('the wait for an agent whose socket here ended (#13656 W3b)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); readAgentPresence.mockResolvedValue(null); });
  afterEach(async () => { await stopAgentReconnectGrace(); vi.useRealTimers(); });

  it('is over at once when the lease already names another process', async () => {
    readAgentPresence.mockResolvedValue(elsewhere);
    awaitAgentReturn('agent-1', true, gone);
    await vi.advanceTimersByTimeAsync(0);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(isAwaitingAgentReturn('agent-1')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is over within one poll of the lease naming another process', async () => {
    awaitAgentReturn('agent-1', true, gone);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(gone).not.toHaveBeenCalled();
    readAgentPresence.mockResolvedValue(elsewhere);
    await vi.advanceTimersByTimeAsync(AGENT_LEASE_POLL_MS);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no lease, or one that cannot be read', async () => null],
    ['a lease that still names this process', async () => ({ ...elsewhere, instanceId: INSTANCE_ID })],
    ['a read that never answers', () => new Promise(() => {})],
  ])('with %s it ends after the grace, not before, and once', async (_name, read) => {
    readAgentPresence.mockImplementation(read);
    awaitAgentReturn('agent-1', true, gone);
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS - 1);
    expect(gone).not.toHaveBeenCalled();
    expect(isAwaitingAgentReturn('agent-1')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(gone).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a read that hangs is not joined by more reads', async () => {
    readAgentPresence.mockReturnValue(new Promise(() => {}));
    awaitAgentReturn('agent-1', true, gone);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readAgentPresence).toHaveBeenCalledTimes(1);
  });

  it('ends without a word when the agent is back here, also when a read answers late', async () => {
    let answer!: (lease: unknown) => void;
    readAgentPresence.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    awaitAgentReturn('agent-1', true, gone);
    agentReturnedHere('agent-1');
    answer(elsewhere);
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS * 2);
    expect(gone).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a late answer to an earlier wait does not end the next one', async () => {
    let answer!: (lease: unknown) => void;
    readAgentPresence.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    awaitAgentReturn('agent-1', true, gone);
    agentReturnedHere('agent-1');
    awaitAgentReturn('agent-1', true, gone);
    answer(elsewhere);
    await vi.advanceTimersByTimeAsync(0);
    expect(gone).not.toHaveBeenCalled();
    expect(isAwaitingAgentReturn('agent-1')).toBe(true);
  });

  it('one timer per agent: a second end of the same agent counts from the first', async () => {
    awaitAgentReturn('agent-1', true, gone);
    await vi.advanceTimersByTimeAsync(6_000);
    awaitAgentReturn('agent-1', true, gone);
    awaitAgentReturn('agent-2', false, vi.fn());
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('an agent without sessions costs no read', async () => {
    awaitAgentReturn('agent-1', false, gone);
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS);
    expect(readAgentPresence).not.toHaveBeenCalled();
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('shutdown clears every wait', async () => {
    awaitAgentReturn('agent-1', true, gone);
    awaitAgentReturn('agent-2', false, gone);
    await stopAgentReconnectGrace();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS);
    expect(gone).not.toHaveBeenCalled();
  });
});
