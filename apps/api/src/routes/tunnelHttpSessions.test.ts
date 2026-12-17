import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ set: vi.fn(), where: vi.fn(async (_condition: unknown) => undefined), cancel: vi.fn() }));
vi.mock('../db', () => ({
  db: { update: () => ({ set: (values: unknown) => { h.set(values); return { where: h.where }; } }) },
  withSystemDbAccessContext: async (fn: () => unknown) => fn(),
}));
vi.mock('../db/schema', () => ({ tunnelSessions: { id: 'id', type: 'type', status: 'status' } }));
vi.mock('drizzle-orm', () => ({
  and: (...a: unknown[]) => a, eq: (...a: unknown[]) => ['eq', ...a], inArray: (...a: unknown[]) => ['in', ...a],
}));
vi.mock('../services/agentCommandAwait', () => ({ cancelPendingAgentCommandsByPrefix: h.cancel }));

import { __resetHttpTunnelSessionsForTest, endHttpTunnelsOnAgentMove, noteHttpTunnelServed } from './tunnelHttpSessions';

const ended = () => h.where.mock.calls.map(([condition]) => (condition as unknown[][])[0]![2]);

describe('proxied-page tunnels of an agent that moves (#13656 W3b)', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); __resetHttpTunnelSessionsForTest(); vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2'); });
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

  it('end with a typed reason, only while open, and what they wait for is given up', () => {
    noteHttpTunnelServed('agent-1', 't1');
    noteHttpTunnelServed('agent-1', 't2');
    noteHttpTunnelServed('agent-2', 't3');
    endHttpTunnelsOnAgentMove('agent-1');
    expect(h.set).toHaveBeenCalledExactlyOnceWith({ status: 'disconnected', errorMessage: 'agent_moved', endedAt: expect.any(Date) });
    expect(h.where).toHaveBeenCalledExactlyOnceWith([
      ['in', 'id', ['t1', 't2']], ['eq', 'type', 'proxy'], ['in', 'status', ['pending', 'connecting', 'active']],
    ]);
    expect(h.cancel.mock.calls.map(([, error]) => error)).toEqual(['agent_moved', 'agent_moved']);
    endHttpTunnelsOnAgentMove('agent-1');
    expect(h.where, 'once').toHaveBeenCalledTimes(1);
  });

  it('an agent with none costs no statement, and with no slots nothing is remembered', () => {
    endHttpTunnelsOnAgentMove('agent-1');
    vi.stubEnv('BREEZE_API_SLOTS', '');
    noteHttpTunnelServed('agent-1', 't1');
    endHttpTunnelsOnAgentMove('agent-1');
    expect(h.where).not.toHaveBeenCalled();
  });

  it('a tunnel past the session cap is forgotten when another one is served', () => {
    noteHttpTunnelServed('agent-1', 'old');
    vi.advanceTimersByTime(12 * 60 * 60 * 1000 + 1);
    noteHttpTunnelServed('agent-1', 'new');
    endHttpTunnelsOnAgentMove('agent-1');
    expect(ended()).toEqual([['new']]);
  });
});
