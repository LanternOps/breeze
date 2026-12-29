import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock sendCommandToAgent before importing the module under test
vi.mock('../routes/agentWs', () => ({
  sendCommandToAgent: vi.fn(),
}));

import { randomUUID } from 'node:crypto';
import { sendCommandToAgentAwaitResult, resolvePendingAgentCommand, cancelPendingAgentCommandsByPrefix } from './agentCommandAwait';
import { sendCommandToAgent } from '../routes/agentWs';
import { applyClusterWaiterMessage } from './clusterWaiters';
import { CLUSTER_WAITER_RECEIVED_METRIC } from './clusterWaitersMetrics';
import { metricsRegistry } from './metricsRegistry';
import { tunnelHttpCommandPrefix } from './tunnelHttpCommandId';

const mockSendCommandToAgent = vi.mocked(sendCommandToAgent);

const testCommand = { id: 'test-cmd-id-001', type: 'http_request', payload: { url: 'http://example.com' } };

describe('agentCommandAwait', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves with result when resolvePendingAgentCommand is called with matching id', async () => {
    mockSendCommandToAgent.mockReturnValue(true);

    const promise = sendCommandToAgentAwaitResult('agent-001', testCommand, 5000);

    // Agents put structured output as a JSON string in `stdout` — assert it
    // survives the round-trip so awaited callers can read the response body.
    const expectedResult = {
      status: 'completed',
      result: { statusCode: 200 },
      stdout: JSON.stringify({ status: 200, headers: {}, bodyB64: 'b2s=', truncated: false }),
    };
    const consumed = resolvePendingAgentCommand(testCommand.id, expectedResult);
    expect(consumed).toBe(true);

    const resolved = await promise;
    expect(resolved).toEqual(expectedResult);
    expect(resolved.stdout).toBe(expectedResult.stdout);
  });

  it('returns {status:"failed"} on timeout without actually sleeping', async () => {
    mockSendCommandToAgent.mockReturnValue(true);

    const promise = sendCommandToAgentAwaitResult('agent-001', testCommand, 3000);

    vi.advanceTimersByTime(3000);

    const result = await promise;
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/timeout/i);
  });

  it('returns {status:"failed", error:"agent offline"} immediately when sendCommandToAgent returns false', async () => {
    mockSendCommandToAgent.mockReturnValue(false);

    const result = await sendCommandToAgentAwaitResult('agent-001', testCommand, 5000);

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/offline/i);
  });

  it('resolvePendingAgentCommand for unknown id is a no-op, returns false, and does not throw', () => {
    let returned: boolean | undefined;
    expect(() => {
      returned = resolvePendingAgentCommand('no-such-id', { status: 'completed' });
    }).not.toThrow();
    expect(returned).toBe(false);
  });

  it('does not leak timers — calling resolve before timeout clears the timer', async () => {
    mockSendCommandToAgent.mockReturnValue(true);

    const cmd = { id: 'cmd-timer-leak', type: 'http_request', payload: {} };
    const promise = sendCommandToAgentAwaitResult('agent-001', cmd, 10000);

    resolvePendingAgentCommand(cmd.id, { status: 'completed' });
    // Positive assertion: it resolves with the supplied result (not the timeout value)
    await expect(promise).resolves.toEqual({ status: 'completed' });

    // Advance past the timeout — should not resolve again or throw
    vi.advanceTimersByTime(15000);
    // The timer was cleared on resolve, so advancing does nothing (no double-resolve).
  });

  it('passes the agentId and command through to sendCommandToAgent', async () => {
    mockSendCommandToAgent.mockReturnValue(true);

    const cmd = { id: 'cmd-passthrough', type: 'http_request', payload: { url: 'http://test' } };
    const p = sendCommandToAgentAwaitResult('my-agent-id', cmd, 1000);

    resolvePendingAgentCommand(cmd.id, { status: 'completed' });
    await p;

    expect(mockSendCommandToAgent).toHaveBeenCalledWith('my-agent-id', cmd);
  });

  it('cancelPendingAgentCommandsByPrefix resolves only the matching in-flight commands', async () => {
    mockSendCommandToAgent.mockReturnValue(true);
    const closing = sendCommandToAgentAwaitResult('agent-1', { id: 'http-req-T1-a', type: 'http_request', payload: {} }, 60_000);
    const other = sendCommandToAgentAwaitResult('agent-1', { id: 'http-req-T2-b', type: 'http_request', payload: {} }, 60_000);

    expect(cancelPendingAgentCommandsByPrefix('http-req-T1-', 'tunnel_closed')).toBe(1);
    await expect(closing).resolves.toEqual({ status: 'failed', error: 'tunnel_closed' });
    // A late result for the cancelled id is a no-op; the other tunnel is untouched.
    expect(resolvePendingAgentCommand('http-req-T1-a', { status: 'completed' })).toBe(false);
    expect(resolvePendingAgentCommand('http-req-T2-b', { status: 'completed' })).toBe(true);
    await expect(other).resolves.toEqual({ status: 'completed' });
  });

  it('cancellation leaves no state behind: a later send with the same prefix reaches the agent', async () => {
    // Replica-safe Close is the dispatch-time status re-read (tunnelHttpCore),
    // not a process-local tombstone here.
    mockSendCommandToAgent.mockReturnValue(true);
    cancelPendingAgentCommandsByPrefix('http-req-T3-', 'tunnel_closed');
    const p = sendCommandToAgentAwaitResult('agent-1', { id: 'http-req-T3-x', type: 'http_request', payload: {} }, 1000);
    expect(mockSendCommandToAgent).toHaveBeenCalledTimes(1);
    resolvePendingAgentCommand('http-req-T3-x', { status: 'completed' });
    await expect(p).resolves.toEqual({ status: 'completed' });
  });
});

// #13656 W2d: what a cancel from another API process may look like for this
// waiter set. Only the tunnel Close shape: `http-req-<canonical uuid>-` with
// `tunnel_closed` (routes/tunnels.ts; the integration suite sends the real
// TUNNEL_CLOSED_ERROR). Anything else is rejected, counted, and settles nothing.
describe('a cancel from another API process', () => {
  const fromPeer = (prefix: string, code: string) =>
    JSON.stringify({ v: 1, op: 'cancel', origin: 'instance-peer', ns: 'agent-command', prefix, code });
  async function rejected(): Promise<number> {
    const metric = await metricsRegistry.getSingleMetric(CLUSTER_WAITER_RECEIVED_METRIC)!.get();
    return metric.values.find((v) => v.labels.ns === 'agent-command' && v.labels.op === 'cancel' && v.labels.result === 'rejected')?.value ?? 0;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockSendCommandToAgent.mockReturnValue(true);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a tunnel Close prefix with tunnel_closed cancels that tunnel\'s waiters only', async () => {
    const prefix = tunnelHttpCommandPrefix(randomUUID());
    const closing = sendCommandToAgentAwaitResult('agent-1', { id: `${prefix}${randomUUID()}`, type: 'http_request', payload: {} }, 60_000);
    const otherId = `${tunnelHttpCommandPrefix(randomUUID())}${randomUUID()}`;
    const other = sendCommandToAgentAwaitResult('agent-1', { id: otherId, type: 'http_request', payload: {} }, 60_000);
    applyClusterWaiterMessage(fromPeer(prefix, 'tunnel_closed'));
    await expect(closing).resolves.toEqual({ status: 'failed', error: 'tunnel_closed' });
    expect(resolvePendingAgentCommand(otherId, { status: 'completed' })).toBe(true);
    await expect(other).resolves.toEqual({ status: 'completed' });
  });

  it('any other prefix or code is rejected and counted, and no waiter settles', async () => {
    const tunnel = randomUUID();
    const id = `${tunnelHttpCommandPrefix(tunnel)}${randomUUID()}`;
    let settled: unknown = 'pending';
    void sendCommandToAgentAwaitResult('agent-1', { id, type: 'http_request', payload: {} }, 60_000).then((r) => { settled = r; });
    const cases: Array<[string, string, string]> = [
      ['bare tunnel prefix, no tunnel id', 'http-req-', 'tunnel_closed'],
      ['tunnel id not a uuid', 'http-req-T1-', 'tunnel_closed'],
      ['tunnel id prefix of the uuid', `http-req-${tunnel.slice(0, 8)}`, 'tunnel_closed'],
      ['uuid without the closing dash', `http-req-${tunnel}`, 'tunnel_closed'],
      ['upper-case uuid', `http-req-${tunnel.toUpperCase()}-`, 'tunnel_closed'],
      ['another namespace\'s prefix', `probe-${tunnel}-`, 'tunnel_closed'],
      ['an unknown code', tunnelHttpCommandPrefix(tunnel), 'timeout'],
      ['longer than the exact shape', `${tunnelHttpCommandPrefix(tunnel)}${id.slice(-36)}`, 'tunnel_closed'],
      ['a full command id', id, 'tunnel_closed'],
    ];
    for (const [label, prefix, code] of cases) {
      const before = await rejected();
      applyClusterWaiterMessage(fromPeer(prefix, code));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled, label).toBe('pending');
      expect(await rejected(), label).toBe(before + 1);
    }
    // The waiter is still there for its own result.
    expect(resolvePendingAgentCommand(id, { status: 'completed' })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual({ status: 'completed' });
  });

  it('a local cancel is unchanged: any prefix and any error string', async () => {
    const waiting = sendCommandToAgentAwaitResult('agent-1', { id: 'http-req-T9-a', type: 'http_request', payload: {} }, 60_000);
    expect(cancelPendingAgentCommandsByPrefix('http-req-', 'Free text error')).toBe(1);
    await expect(waiting).resolves.toEqual({ status: 'failed', error: 'Free text error' });
  });
});
