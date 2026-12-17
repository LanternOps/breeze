import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ends = vi.hoisted(() => ({
  terminal: vi.fn(), desktop: vi.fn(), tunnel: vi.fn(), unattached: vi.fn(), http: vi.fn(), outside: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../db', () => ({ runOutsideDbContext: ends.outside }));
vi.mock('./terminalWs', () => ({ endTerminalsOnAgentMove: ends.terminal }));
vi.mock('./desktopWs', () => ({ endDesktopRelaysOnAgentMove: ends.desktop }));
vi.mock('./tunnelWs', () => ({ endTunnelsOnAgentMove: ends.tunnel }));
vi.mock('./tunnelRelayState', () => ({ noteTunnelAgentDisconnected: ends.unattached }));
vi.mock('./tunnelHttpSessions', () => ({ endHttpTunnelsOnAgentMove: ends.http }));

import { endRemoteSessionsOnAgentMove } from './agentMoveTeardown';

const kinds = [ends.terminal, ends.desktop, ends.tunnel, ends.unattached, ends.http];

describe('endRemoteSessionsOnAgentMove (#13656 W3b)', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2'); });
  afterEach(() => { vi.unstubAllEnvs(); });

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
});
