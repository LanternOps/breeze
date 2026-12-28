import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ends = vi.hoisted(() => ({
  terminal: vi.fn(), desktop: vi.fn(), tunnel: vi.fn(), unattached: vi.fn(), http: vi.fn(), outside: vi.fn((fn: () => unknown) => fn()),
}));
const holds = vi.hoisted(() => ({
  terminal: vi.fn(() => false), desktop: vi.fn(() => false), tunnel: vi.fn(() => false), unattached: vi.fn(() => false), http: vi.fn(() => false),
}));
const readAgentPresenceBatch = vi.hoisted(() => vi.fn(async (ids: string[]): Promise<Map<string, unknown>> => new Map(ids.map((id) => [id, null]))));
vi.mock('../db', () => ({ runOutsideDbContext: ends.outside }));
vi.mock('../services/agentPresence', () => ({ readAgentPresenceBatch }));
vi.mock('./terminalWs', () => ({ endTerminalsOnAgentMove: ends.terminal, holdsTerminals: holds.terminal }));
vi.mock('./desktopWs', () => ({ endDesktopRelaysOnAgentMove: ends.desktop, holdsDesktopRelays: holds.desktop }));
vi.mock('./tunnelWs', () => ({ endTunnelsOnAgentMove: ends.tunnel, holdsTunnels: holds.tunnel }));
vi.mock('./tunnelRelayState', () => ({ endUnattachedTunnelsOnAgentMove: ends.unattached, holdsTunnelRelays: holds.unattached }));
vi.mock('./tunnelHttpSessions', () => ({ endHttpTunnelsOnAgentMove: ends.http, servesHttpTunnels: holds.http }));

import { __resetAgentReconnectGraceForTest, AGENT_RECONNECT_GRACE_MS, agentReturnedHere, isAwaitingAgentReturn } from '../services/agentReconnectGrace';
import { agentSocketEnded, endRemoteSessionsOnAgentMove } from './agentMoveTeardown';

const kinds = [ends.terminal, ends.desktop, ends.tunnel, ends.unattached, ends.http];

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2'); });
afterEach(() => { __resetAgentReconnectGraceForTest(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('endRemoteSessionsOnAgentMove (#13656 W3b)', () => {
  it('with no slots configured nothing ends: a session outlives its agent\'s reconnect, as on main', () => {
    vi.stubEnv('BREEZE_API_SLOTS', '');
    endRemoteSessionsOnAgentMove('agent-1');
    for (const end of [...kinds, ends.outside]) expect(end).not.toHaveBeenCalled();
  });

  it('ends every kind before it returns, outside a DB context, and one that throws keeps none of the others', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    ends.terminal.mockImplementationOnce(() => { throw new Error('boom'); });
    endRemoteSessionsOnAgentMove('agent-1');
    for (const end of kinds) expect(end).toHaveBeenCalledExactlyOnceWith('agent-1');
    expect(ends.outside).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('leaves no wait behind', () => {
    agentSocketEnded('agent-1');
    endRemoteSessionsOnAgentMove('agent-1');
    expect(isAwaitingAgentReturn('agent-1')).toBe(false);
  });
});

describe('agentSocketEnded (#13656 W3b)', () => {
  it('with no slots configured: no wait, no scan, no read', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', '');
    agentSocketEnded('agent-1');
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS);
    for (const call of [...kinds, ...Object.values(holds), ends.outside, readAgentPresenceBatch]) expect(call).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an agent that is back in time finds its sessions as they were', async () => {
    holds.terminal.mockReturnValueOnce(true);
    agentSocketEnded('agent-1');
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS - 1);
    agentReturnedHere('agent-1');
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS);
    for (const end of kinds) expect(end).not.toHaveBeenCalled();
  });

  it('one that is not ends them after the grace', async () => {
    agentSocketEnded('agent-1');
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS - 1);
    for (const end of kinds) expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    for (const end of kinds) expect(end).toHaveBeenCalledExactlyOnceWith('agent-1');
  });

  it.each(Object.keys(holds) as Array<keyof typeof holds>)('a session of any kind (%s) makes it look for the agent on another process', async (kind) => {
    readAgentPresenceBatch.mockResolvedValueOnce(new Map([['agent-1', { instanceId: 'other', connectionToken: 't' }]]));
    holds[kind].mockReturnValueOnce(true);
    agentSocketEnded('agent-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(holds[kind]).toHaveBeenCalledWith('agent-1');
    for (const end of kinds) expect(end).toHaveBeenCalledExactlyOnceWith('agent-1');
  });

  it('with no session it does not look', async () => {
    agentSocketEnded('agent-1');
    await vi.advanceTimersByTimeAsync(AGENT_RECONNECT_GRACE_MS);
    expect(readAgentPresenceBatch).not.toHaveBeenCalled();
  });
});
