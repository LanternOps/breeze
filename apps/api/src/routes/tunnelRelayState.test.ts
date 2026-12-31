import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Rows the relay-state sweep reads back for its tunnel ids, and the rows an
// end-of-tunnel UPDATE reports as changed. Tests drive both.
const h = vi.hoisted(() => ({
  statusRows: [] as Array<{ id: string; status: string }>,
  statusSelectError: null as Error | null,
  updateReturning: [] as Array<{ id: string }>,
  updateSets: [] as Array<Record<string, unknown>>,
  updateError: null as Error | null,
  pendingUpdate: null as Promise<Array<{ id: string }>> | null,
  /** Runs while the sweep's session status read is in flight. */
  duringStatusRead: null as (() => void) | null,
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            h.duringStatusRead?.();
            if (h.statusSelectError) throw h.statusSelectError;
            return h.statusRows;
          }),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((values: Record<string, unknown>) => {
        h.updateSets.push(values);
        return {
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              if (h.pendingUpdate) return h.pendingUpdate;
              if (h.updateError) throw h.updateError;
              return h.updateReturning;
            }),
          })),
        };
      }),
    })),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  runOutsideDbContext: vi.fn(async (fn: () => unknown) => fn()),
}));

vi.mock('../db/schema', () => ({
  tunnelSessions: { id: 'tunnel_sessions.id', status: 'tunnel_sessions.status' },
  devices: 'devices',
  users: 'users',
}));

vi.mock('../services/remoteSessionAuth', () => ({ consumeWsTicket: vi.fn() }));
vi.mock('./agentWs', () => ({
  sendCommandToAgent: vi.fn(() => true),
  isAgentConnected: vi.fn(() => true),
}));
vi.mock('../services/agentCommandRelay', () => ({
  dispatchCommandToAgent: vi.fn(async () => ({ status: 'sent', via: 'local' })),
}));
vi.mock('../services/agentStopDelivery', () => ({ deliverAgentStop: vi.fn(() => true) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/remoteAccessPolicy', () => ({
  checkRemoteAccess: vi.fn(async () => ({ allowed: true })),
}));
vi.mock('./remote/vncConsentGate', () => ({ checkVncConsentGate: vi.fn(async () => ({ ok: true })) }));
vi.mock('../services/viewerTokenRevocation', () => ({
  revokeViewerSession: vi.fn(async () => undefined),
  isViewerSessionRevoked: vi.fn(async () => false),
}));
vi.mock('../services/redis', () => ({ getRedis: vi.fn(() => 'redis-client') }));
vi.mock('../services/tokenRevocation', () => ({
  isUserTokenRevoked: vi.fn(async () => false),
  lookupTimestampRevocation: vi.fn(async () => 'clear'),
}));
vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true, remaining: 9, resetAt: new Date() })),
}));

import { db } from '../db';
import { registerLocalAgentSockets, type LocalAgentSockets } from '../services/localAgentSockets';
import { isAgentConnected, sendCommandToAgent } from './agentWs';
import { dispatchCommandToAgent } from '../services/agentCommandRelay';
import { deliverAgentStop } from '../services/agentStopDelivery';
import { revokeViewerSession } from '../services/viewerTokenRevocation';
import {
  closeTunnelSession,
  handleTunnelDataFromAgent,
  isTunnelOwnedByAgent,
  registerTunnelOwnership,
} from './tunnelWs';
import {
  EARLY_FRAME_BYTES_RESERVED_PER_TUNNEL,
  EARLY_FRAME_OVERHEAD_BYTES,
  MAX_EARLY_FRAME_BYTES_PER_DEVICE,
  MAX_EARLY_FRAME_BYTES_PER_PROCESS,
  MAX_EARLY_FRAME_BYTES_PER_TUNNEL,
  TUNNEL_AGENT_RECONNECT_GRACE_MS,
  TUNNEL_ATTACH_DEADLINE_MS,
  TUNNEL_CLOSE_MAX_ATTEMPTS,
  TUNNEL_EARLY_DATA_LIMIT_REASON,
  __resetTunnelRelayStateForTest,
  getTunnelRelayStats,
  noteTunnelAgentDisconnected,
  noteTunnelAgentReconnected,
  releaseTunnelRelayState,
  sweepTunnelRelayState,
  takeTunnelEarlyFramesOnAttach,
  trackOpeningTunnel,
  endTunnelWithoutViewer,
  endUnattachedTunnelsOnAgentMove,
  holdsTunnelRelays,
} from './tunnelRelayState';

let seq = 0;
function tunnelId(): string {
  seq += 1;
  return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
}

function frame(bytes: number): Uint8Array {
  return new Uint8Array(bytes);
}

/** A frame that counts as `bytes`, with the fixed amount for holding it. */
const counted = (bytes: number): Uint8Array => frame(bytes - EARLY_FRAME_OVERHEAD_BYTES);

function tunnelCloseCalls() {
  return vi.mocked(dispatchCommandToAgent).mock.calls
    .filter(([, cmd]) => (cmd as { type?: string }).type === 'tunnel_close')
    .map(([agentId, cmd]) => [agentId, cmd]);
}

/** Let fire-and-forget work started by a synchronous call settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetTunnelRelayStateForTest();
  h.statusRows = [];
  h.statusSelectError = null;
  h.updateReturning = [];
  h.updateSets = [];
  h.updateError = null;
  h.pendingUpdate = null;
  h.duringStatusRead = null;
  vi.mocked(dispatchCommandToAgent).mockResolvedValue({ status: 'sent', via: 'local' });
  vi.mocked(revokeViewerSession).mockResolvedValue(undefined);
  vi.mocked(isAgentConnected).mockReturnValue(true);
  vi.mocked(sendCommandToAgent).mockReturnValue(true);
});

describe('early-frame buffer caps', () => {
  it('counts early frames buffered for an opened tunnel that no browser has attached to', () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');

    handleTunnelDataFromAgent(id, frame(100));

    expect(getTunnelRelayStats('dev-1')).toEqual({ tunnels: 1, bufferedBytes: 356, deviceBufferedBytes: 356 });
  });

  it('holds at most the per-tunnel limit for one tunnel; a frame past it drops the buffer', () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.pendingUpdate = new Promise(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    handleTunnelDataFromAgent(id, counted(MAX_EARLY_FRAME_BYTES_PER_TUNNEL));
    expect(getTunnelRelayStats('dev-1').bufferedBytes).toBe(MAX_EARLY_FRAME_BYTES_PER_TUNNEL);
    handleTunnelDataFromAgent(id, frame(1));

    expect(getTunnelRelayStats('dev-1').bufferedBytes).toBe(0);
    expect(takeTunnelEarlyFramesOnAttach(id)).toBeNull();
    warn.mockRestore();
  });

  it('holds at most the per-device limit across all tunnels of one device', () => {
    const perDeviceTunnels = MAX_EARLY_FRAME_BYTES_PER_DEVICE / MAX_EARLY_FRAME_BYTES_PER_TUNNEL;
    for (let i = 0; i < perDeviceTunnels + 2; i += 1) {
      const id = tunnelId();
      registerTunnelOwnership(id, 'agent-1', 'dev-1');
      handleTunnelDataFromAgent(id, counted(MAX_EARLY_FRAME_BYTES_PER_TUNNEL));
    }

    expect(getTunnelRelayStats('dev-1').deviceBufferedBytes).toBe(MAX_EARLY_FRAME_BYTES_PER_DEVICE);
  });

  it('holds at most the per-process limit across all devices', () => {
    const perDeviceTunnels = MAX_EARLY_FRAME_BYTES_PER_DEVICE / MAX_EARLY_FRAME_BYTES_PER_TUNNEL;
    const tunnelsToFill = MAX_EARLY_FRAME_BYTES_PER_PROCESS / MAX_EARLY_FRAME_BYTES_PER_TUNNEL + 3;
    for (let i = 0; i < tunnelsToFill; i += 1) {
      const id = tunnelId();
      const device = `dev-${Math.floor(i / perDeviceTunnels)}`;
      registerTunnelOwnership(id, `agent-${device}`, device);
      handleTunnelDataFromAgent(id, counted(MAX_EARLY_FRAME_BYTES_PER_TUNNEL));
    }

    expect(getTunnelRelayStats().bufferedBytes).toBe(MAX_EARLY_FRAME_BYTES_PER_PROCESS);
  });

  it('still buffers a new tunnel\'s opening bytes when other devices have filled the per-process limit', () => {
    const perDeviceTunnels = MAX_EARLY_FRAME_BYTES_PER_DEVICE / MAX_EARLY_FRAME_BYTES_PER_TUNNEL;
    const tunnelsToFill = MAX_EARLY_FRAME_BYTES_PER_PROCESS / MAX_EARLY_FRAME_BYTES_PER_TUNNEL;
    for (let i = 0; i < tunnelsToFill; i += 1) {
      const id = tunnelId();
      const device = `busy-${Math.floor(i / perDeviceTunnels)}`;
      registerTunnelOwnership(id, `agent-${device}`, device);
      handleTunnelDataFromAgent(id, counted(MAX_EARLY_FRAME_BYTES_PER_TUNNEL));
    }
    expect(getTunnelRelayStats().bufferedBytes).toBe(MAX_EARLY_FRAME_BYTES_PER_PROCESS);

    const quiet = tunnelId();
    registerTunnelOwnership(quiet, 'agent-quiet', 'dev-quiet');
    handleTunnelDataFromAgent(quiet, frame(12));
    handleTunnelDataFromAgent(quiet, counted(EARLY_FRAME_BYTES_RESERVED_PER_TUNNEL - 12 - EARLY_FRAME_OVERHEAD_BYTES));

    expect(getTunnelRelayStats('dev-quiet').deviceBufferedBytes).toBe(EARLY_FRAME_BYTES_RESERVED_PER_TUNNEL);
  });

  it('gives the bytes back to the device and process totals when the tunnel is released', () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    handleTunnelDataFromAgent(id, frame(4096));

    expect(releaseTunnelRelayState(id)).toBe(true);

    expect(getTunnelRelayStats('dev-1')).toEqual({ tunnels: 0, bufferedBytes: 0, deviceBufferedBytes: 0 });
  });

  it('accepts and buffers no frames for a tunnel after it is released', () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    releaseTunnelRelayState(id);

    handleTunnelDataFromAgent(id, frame(10));

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(getTunnelRelayStats('dev-1')).toEqual({ tunnels: 0, bufferedBytes: 0, deviceBufferedBytes: 0 });
  });
});

describe('tunnel end paths release ownership and buffered frames', () => {
  it('session row ended by a teardown: closing a tunnel with no browser socket here releases it', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    handleTunnelDataFromAgent(id, frame(64));

    await expect(closeTunnelSession(id)).resolves.toBe(false);

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(getTunnelRelayStats('dev-1').bufferedBytes).toBe(0);
  });

  it('never attached: past the attach deadline the tunnel is released and ended', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    handleTunnelDataFromAgent(id, frame(64));
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];

    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(getTunnelRelayStats('dev-1').bufferedBytes).toBe(0);
    expect(h.updateSets).toEqual([expect.objectContaining({ status: 'disconnected' })]);
    expect(revokeViewerSession).toHaveBeenCalledWith(id);
    expect(tunnelCloseCalls()).toEqual([
      ['agent-1', expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: id } })],
    ]);
  });

  it('never attached: before the deadline an open tunnel is kept', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];

    await sweepTunnelRelayState(Date.now() + 1_000);

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('session row ended elsewhere: the sweep releases a tunnel whose row is no longer open', async () => {
    const ended = tunnelId();
    const missing = tunnelId();
    const open = tunnelId();
    registerTunnelOwnership(ended, 'agent-1', 'dev-1');
    registerTunnelOwnership(missing, 'agent-1', 'dev-1');
    registerTunnelOwnership(open, 'agent-1', 'dev-1');
    h.statusRows = [
      { id: ended, status: 'disconnected' },
      { id: open, status: 'connecting' },
    ];

    await sweepTunnelRelayState(Date.now() + 1_000);

    expect(isTunnelOwnedByAgent(ended, 'agent-1')).toBe(false);
    expect(isTunnelOwnedByAgent(missing, 'agent-1')).toBe(false);
    expect(isTunnelOwnedByAgent(open, 'agent-1')).toBe(true);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('keeps entries when the status read fails; the attach deadline still bounds them', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusSelectError = new Error('db down');

    await sweepTunnelRelayState(Date.now() + 1_000);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);

    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
  });

  it('agent socket dropped: an unattached tunnel is released once the agent stays away past the grace', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    handleTunnelDataFromAgent(id, frame(64));
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];

    noteTunnelAgentDisconnected('agent-1');
    vi.mocked(isAgentConnected).mockReturnValue(false);
    await sweepTunnelRelayState(Date.now() + TUNNEL_AGENT_RECONNECT_GRACE_MS + 1);

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(getTunnelRelayStats('dev-1').bufferedBytes).toBe(0);
    expect(h.updateSets).toEqual([expect.objectContaining({ status: 'disconnected' })]);
    // The agent may already be connected to another API process; the relayed
    // close reaches it there so its tunnel socket does not wait for the idle reap.
    expect(tunnelCloseCalls()).toEqual([
      ['agent-1', expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: id } })],
    ]);
  });

  it('agent socket dropped: a tunnel is kept within the grace and when the agent reconnects', async () => {
    const withinGrace = tunnelId();
    registerTunnelOwnership(withinGrace, 'agent-1', 'dev-1');
    const reconnected = tunnelId();
    registerTunnelOwnership(reconnected, 'agent-2', 'dev-2');
    h.statusRows = [
      { id: withinGrace, status: 'connecting' },
      { id: reconnected, status: 'connecting' },
    ];

    noteTunnelAgentDisconnected('agent-1');
    noteTunnelAgentDisconnected('agent-2');
    vi.mocked(isAgentConnected).mockImplementation((agentId: string) => agentId === 'agent-2');
    await sweepTunnelRelayState(Date.now() + 1_000);
    expect(isTunnelOwnedByAgent(withinGrace, 'agent-1')).toBe(true);

    await sweepTunnelRelayState(Date.now() + TUNNEL_AGENT_RECONNECT_GRACE_MS + 1);
    expect(isTunnelOwnedByAgent(reconnected, 'agent-2')).toBe(true);
    expect(isTunnelOwnedByAgent(withinGrace, 'agent-1')).toBe(false);
  });
});

describe('agent reconnects', () => {
  it('a reconnect clears the recorded disconnect, so a later drop gets the full grace', async () => {
    const id = tunnelId();
    const start = Date.now();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];

    noteTunnelAgentDisconnected('agent-1', start);
    noteTunnelAgentReconnected('agent-1');
    noteTunnelAgentDisconnected('agent-1', start + TUNNEL_AGENT_RECONNECT_GRACE_MS - 5_000);
    vi.mocked(isAgentConnected).mockReturnValue(false);
    await sweepTunnelRelayState(start + TUNNEL_AGENT_RECONNECT_GRACE_MS + 1);

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe('agent reconnects during a sweep', () => {
  it('a tunnel picked for ending because its agent stayed away is kept when the agent comes back while the sweep reads session rows', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];

    noteTunnelAgentDisconnected('agent-1');
    vi.mocked(isAgentConnected).mockReturnValue(false);
    h.duringStatusRead = () => {
      noteTunnelAgentReconnected('agent-1');
      vi.mocked(isAgentConnected).mockReturnValue(true);
    };
    await sweepTunnelRelayState(Date.now() + TUNNEL_AGENT_RECONNECT_GRACE_MS + 1);

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);
    expect(db.update).not.toHaveBeenCalled();
    expect(tunnelCloseCalls()).toEqual([]);
  });

  it('is kept when the agent is connected again by the time the sweep ends it, even before the reconnect is noted', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];

    noteTunnelAgentDisconnected('agent-1');
    vi.mocked(isAgentConnected).mockReturnValue(false);
    h.duringStatusRead = () => { vi.mocked(isAgentConnected).mockReturnValue(true); };
    await sweepTunnelRelayState(Date.now() + TUNNEL_AGENT_RECONNECT_GRACE_MS + 1);

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);
    expect(tunnelCloseCalls()).toEqual([]);
  });
});

describe('agent drops again during a sweep', () => {
  it('a tunnel picked because its agent stayed away gets a new grace when the agent reconnects and drops again while the sweep reads session rows', async () => {
    const id = tunnelId();
    const start = Date.now();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];

    noteTunnelAgentDisconnected('agent-1', start);
    vi.mocked(isAgentConnected).mockReturnValue(false);
    h.duringStatusRead = () => {
      h.duringStatusRead = null;
      noteTunnelAgentReconnected('agent-1');
      noteTunnelAgentDisconnected('agent-1', start + TUNNEL_AGENT_RECONNECT_GRACE_MS);
    };
    await sweepTunnelRelayState(start + TUNNEL_AGENT_RECONNECT_GRACE_MS + 1);

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);
    expect(db.update).not.toHaveBeenCalled();
    expect(tunnelCloseCalls()).toEqual([]);

    // The new drop's own grace still ends it.
    await sweepTunnelRelayState(start + 2 * TUNNEL_AGENT_RECONNECT_GRACE_MS + 1);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(tunnelCloseCalls()).toHaveLength(1);
  });
});

describe('sweep timer', () => {
  it('stops when the last tunnel is released and starts again for the next tunnel', () => {
    vi.useFakeTimers();
    try {
      __resetTunnelRelayStateForTest();
      expect(vi.getTimerCount()).toBe(0);

      const first = tunnelId();
      registerTunnelOwnership(first, 'agent-1', 'dev-1');
      expect(vi.getTimerCount()).toBe(1);

      releaseTunnelRelayState(first);
      expect(vi.getTimerCount()).toBe(0);

      registerTunnelOwnership(tunnelId(), 'agent-1', 'dev-1');
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      __resetTunnelRelayStateForTest();
      vi.useRealTimers();
    }
  });
});

describe('ending a tunnel from the sweep', () => {
  it('keeps the tunnel until its session row is ended, and ends it on the next pass when the update failed', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateError = new Error('db down');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);

    h.updateError = null;
    h.updateReturning = [{ id }];
    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(tunnelCloseCalls()).toHaveLength(1);
    errors.mockRestore();
  });
});

describe('after the session row of an unattached tunnel is ended', () => {
  it('keeps the tunnel when revoking its viewer tokens fails, sends the close anyway, and retries only the revocation', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];
    vi.mocked(revokeViewerSession).mockRejectedValueOnce(new Error('cache unavailable'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);
    // The close does not wait on the revocation.
    expect(tunnelCloseCalls()).toEqual([
      ['agent-1', expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: id } })],
    ]);

    // The row is no longer open; the entry is kept for the revocation all the same.
    h.statusRows = [{ id, status: 'disconnected' }];
    h.updateReturning = [];
    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);

    expect(revokeViewerSession).toHaveBeenCalledTimes(2);
    expect(tunnelCloseCalls()).toEqual([
      ['agent-1', expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: id } })],
    ]);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(h.updateSets).toHaveLength(1);
    errors.mockRestore();
  });

  it('keeps the tunnel while the close cannot reach the agent, and releases it once the close is sent', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];
    vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status: 'offline' });

    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);

    h.statusRows = [{ id, status: 'disconnected' }];
    h.updateReturning = [];
    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);

    expect(tunnelCloseCalls()).toHaveLength(2);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
  });

  it('a close that cannot reach the agent is retried without revoking the viewer tokens again', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];
    vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status: 'offline' });

    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    h.statusRows = [{ id, status: 'disconnected' }];
    h.updateReturning = [];
    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);

    expect(revokeViewerSession).toHaveBeenCalledTimes(1);
    expect(tunnelCloseCalls()).toHaveLength(2);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
  });

  it('a revocation that keeps failing never keeps the close from being sent before the tunnel is released', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];
    vi.mocked(revokeViewerSession).mockRejectedValue(new Error('cache unavailable'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    h.statusRows = [{ id, status: 'disconnected' }];
    for (let pass = 1; pass < TUNNEL_CLOSE_MAX_ATTEMPTS; pass += 1) {
      expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);
      await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    }

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(revokeViewerSession).toHaveBeenCalledTimes(TUNNEL_CLOSE_MAX_ATTEMPTS);
    expect(tunnelCloseCalls()).toHaveLength(1);
    errors.mockRestore();
    warn.mockRestore();
  });

  it('stops trying after a bounded number of passes', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];
    vi.mocked(dispatchCommandToAgent).mockResolvedValue({ status: 'offline' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    h.statusRows = [{ id, status: 'disconnected' }];
    for (let pass = 1; pass < TUNNEL_CLOSE_MAX_ATTEMPTS; pass += 1) {
      expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);
      await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    }

    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(tunnelCloseCalls()).toHaveLength(TUNNEL_CLOSE_MAX_ATTEMPTS);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('keeps retrying the close for a tunnel ended because its agent stayed away, after the agent comes back', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];
    noteTunnelAgentDisconnected('agent-1');
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(dispatchCommandToAgent).mockResolvedValueOnce({ status: 'offline' });

    await sweepTunnelRelayState(Date.now() + TUNNEL_AGENT_RECONNECT_GRACE_MS + 1);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);

    noteTunnelAgentReconnected('agent-1');
    vi.mocked(isAgentConnected).mockReturnValue(true);
    h.statusRows = [{ id, status: 'disconnected' }];
    h.updateReturning = [];
    await sweepTunnelRelayState(Date.now() + 1_000);

    expect(tunnelCloseCalls()).toHaveLength(2);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
  });
});

describe('a tunnel whose early frames passed a limit', () => {
  it('refuses every later frame, logs once and ends the tunnel with a reason', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.updateReturning = [{ id }];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    handleTunnelDataFromAgent(id, frame(100));
    handleTunnelDataFromAgent(id, counted(MAX_EARLY_FRAME_BYTES_PER_TUNNEL));
    handleTunnelDataFromAgent(id, frame(10));
    handleTunnelDataFromAgent(id, frame(10));

    expect(getTunnelRelayStats('dev-1').bufferedBytes).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    await settle();
    expect(h.updateSets).toEqual([
      expect.objectContaining({ status: 'disconnected', errorMessage: TUNNEL_EARLY_DATA_LIMIT_REASON }),
    ]);
    expect(revokeViewerSession).toHaveBeenCalledWith(id);
    expect(tunnelCloseCalls()).toEqual([
      ['agent-1', expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: id } })],
    ]);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    warn.mockRestore();
  });

  it('stays refused when the device limit frees up after other tunnels end', async () => {
    const perDeviceTunnels = MAX_EARLY_FRAME_BYTES_PER_DEVICE / MAX_EARLY_FRAME_BYTES_PER_TUNNEL;
    const others: string[] = [];
    for (let i = 0; i < perDeviceTunnels; i += 1) {
      const other = tunnelId();
      others.push(other);
      registerTunnelOwnership(other, 'agent-1', 'dev-1');
      handleTunnelDataFromAgent(other, counted(MAX_EARLY_FRAME_BYTES_PER_TUNNEL));
    }
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.pendingUpdate = new Promise(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    handleTunnelDataFromAgent(id, counted(EARLY_FRAME_BYTES_RESERVED_PER_TUNNEL + 1));
    for (const other of others) releaseTunnelRelayState(other);
    handleTunnelDataFromAgent(id, frame(10));

    expect(getTunnelRelayStats('dev-1').deviceBufferedBytes).toBe(0);
    expect(takeTunnelEarlyFramesOnAttach(id)).toBeNull();
    warn.mockRestore();
  });
});

describe('many tiny early frames', () => {
  const TINY = 1 + 256; // a 1-byte frame, and what holding it costs
  const nothing = { tunnels: 0, bufferedBytes: 0, deviceBufferedBytes: 0 };

  /** Send 1-byte frames for a new tunnel of `device` until one is not held. */
  function fill(device: string, atMost = Infinity): { id: string; held: number } {
    const id = tunnelId();
    registerTunnelOwnership(id, `agent-${device}`, device);
    let held = 0;
    for (let before = -1; held < atMost; held += 1) {
      before = getTunnelRelayStats().bufferedBytes;
      handleTunnelDataFromAgent(id, frame(1));
      if (getTunnelRelayStats().bufferedBytes !== before + TINY) break;
    }
    return { id, held };
  }

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.pendingUpdate = new Promise(() => undefined);
  });
  afterEach(() => { vi.mocked(console.warn).mockRestore(); });

  it('meet the limit of their tunnel', () => {
    expect(fill('dev-1').held).toBe(Math.floor(MAX_EARLY_FRAME_BYTES_PER_TUNNEL / TINY));
  });

  it('meet the limit of the device', () => {
    const perTunnel = Math.floor(MAX_EARLY_FRAME_BYTES_PER_TUNNEL / TINY);
    const tunnels = MAX_EARLY_FRAME_BYTES_PER_DEVICE / MAX_EARLY_FRAME_BYTES_PER_TUNNEL;
    for (let i = 0; i < tunnels; i += 1) expect(fill('dev-1', perTunnel).held).toBe(perTunnel);
    const left = MAX_EARLY_FRAME_BYTES_PER_DEVICE - tunnels * perTunnel * TINY;
    expect(fill('dev-1').held).toBe(Math.floor(Math.max(left, EARLY_FRAME_BYTES_RESERVED_PER_TUNNEL) / TINY));
  });

  it('meet the limit of the process', () => {
    const perTunnel = Math.floor(MAX_EARLY_FRAME_BYTES_PER_TUNNEL / TINY);
    const tunnels = MAX_EARLY_FRAME_BYTES_PER_PROCESS / MAX_EARLY_FRAME_BYTES_PER_TUNNEL;
    for (let i = 0; i < tunnels; i += 1) expect(fill(`dev-${i}`, perTunnel).held).toBe(perTunnel);
    const left = MAX_EARLY_FRAME_BYTES_PER_PROCESS - tunnels * perTunnel * TINY;
    expect(fill('dev-last').held).toBe(Math.floor(Math.max(left, EARLY_FRAME_BYTES_RESERVED_PER_TUNNEL) / TINY));
  });

  it('are given back in full when a browser attaches, on release and at the end', async () => {
    const attached = fill('dev-1', 100);
    expect(getTunnelRelayStats('dev-1').deviceBufferedBytes).toBe(100 * TINY);
    expect(takeTunnelEarlyFramesOnAttach(attached.id)).toHaveLength(100);
    expect(getTunnelRelayStats('dev-1')).toEqual({ ...nothing, tunnels: 1 });
    releaseTunnelRelayState(attached.id);

    releaseTunnelRelayState(fill('dev-1', 100).id);
    expect(getTunnelRelayStats('dev-1')).toEqual(nothing);

    h.pendingUpdate = null;
    h.updateReturning = [{ id: 'row' }];
    fill('dev-1'); // goes over the limit, which ends it
    await settle();
    expect(getTunnelRelayStats('dev-1')).toEqual(nothing);
  });
});

describe('endTunnelWithoutViewer', () => {
  it('ends the row with the reason, frees the frames and tells the agent', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    handleTunnelDataFromAgent(id, frame(10));
    h.updateReturning = [{ id }];
    const ending = endTunnelWithoutViewer(id, 'too much');
    expect(getTunnelRelayStats('dev-1').bufferedBytes).toBe(0);
    expect(takeTunnelEarlyFramesOnAttach(id), 'a browser gets no stream with a gap').toBeNull();
    expect(await ending).toBe(true);
    expect(h.updateSets).toEqual([expect.objectContaining({ status: 'disconnected', errorMessage: 'too much' })]);
    expect(tunnelCloseCalls()).toHaveLength(1);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
  });

  it('is tried again by the sweep, with the same reason, when the row cannot be written', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.updateError = new Error('no database');
    expect(await endTunnelWithoutViewer(id, 'too much')).toBe(true);
    expect(isTunnelOwnedByAgent(id, 'agent-1'), 'kept, or nobody would close the row').toBe(true);
    expect(tunnelCloseCalls()).toHaveLength(0);

    h.updateError = null;
    h.updateSets = [];
    h.statusRows = [{ id, status: 'connecting' }];
    h.updateReturning = [{ id }];
    await sweepTunnelRelayState();
    expect(h.updateSets).toEqual([expect.objectContaining({ status: 'disconnected', errorMessage: 'too much' })]);
    expect(tunnelCloseCalls()).toHaveLength(1);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    error.mockRestore();
  });

  it('leaves a tunnel to the caller when a browser holds it or it is not known', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    takeTunnelEarlyFramesOnAttach(id);
    expect(await endTunnelWithoutViewer(id, 'too much')).toBe(false);
    expect(await endTunnelWithoutViewer(tunnelId(), 'too much')).toBe(false);
    expect(h.updateSets).toEqual([]);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);
  });
});

describe('with slots configured, a tunnel no browser has opened yet ends when its agent leaves (#13656 W3b)', () => {
  /** The connection token of the agent's live socket here, or null. */
  let socket: string | null;
  beforeEach(() => {
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    socket = 's1';
    registerLocalAgentSockets({
      hasLiveSocket: (_agentId: string, token?: string) => socket !== null && (token === undefined || token === socket),
    } as unknown as LocalAgentSockets);
    h.updateReturning = [{ id: 'row' }];
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  const stop = (id: string) => ['agent-1', { id: `tun-close-${id}`, type: 'tunnel_close', payload: { tunnelId: id } }];

  it('at once: its frames are freed, its row ended, its viewer tokens revoked, and the agent told', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    const other = tunnelId();
    registerTunnelOwnership(other, 'agent-2', 'dev-2');
    handleTunnelDataFromAgent(id, frame(64));
    expect(holdsTunnelRelays('agent-1')).toBe(true);
    endUnattachedTunnelsOnAgentMove('agent-1');
    expect(getTunnelRelayStats('dev-1').bufferedBytes, 'before anything is awaited').toBe(0);
    handleTunnelDataFromAgent(id, frame(8));
    expect(getTunnelRelayStats('dev-1').bufferedBytes, 'nothing more is held').toBe(0);
    expect(takeTunnelEarlyFramesOnAttach(id), 'a browser that attaches now gets no stream with a gap').toBeNull();
    endUnattachedTunnelsOnAgentMove('agent-1');
    await settle();
    expect(h.updateSets).toEqual([expect.objectContaining({ status: 'disconnected', errorMessage: 'Agent disconnected' })]);
    expect(revokeViewerSession).toHaveBeenCalledExactlyOnceWith(id);
    expect(vi.mocked(deliverAgentStop).mock.calls, 'repeated until the agent answers').toEqual([stop(id)]);
    expect(tunnelCloseCalls()).toEqual([]);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(holdsTunnelRelays('agent-1')).toBe(false);
    expect(isTunnelOwnedByAgent(other, 'agent-2')).toBe(true);
  });

  it('the end of the agent\'s socket alone ends nothing: it may be back, as on main', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    handleTunnelDataFromAgent(id, frame(64));
    noteTunnelAgentDisconnected('agent-1');
    await settle();
    noteTunnelAgentReconnected('agent-1');
    expect(h.updateSets).toEqual([]);
    expect(takeTunnelEarlyFramesOnAttach(id)).toHaveLength(1);
  });

  it('one a browser holds is left to its own socket\'s end', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    expect(takeTunnelEarlyFramesOnAttach(id)).toEqual([]);
    endUnattachedTunnelsOnAgentMove('agent-1');
    await settle();
    expect(h.updateSets).toEqual([]);
  });

  it('a row that could not be ended is ended by the next sweep, with the same reason', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.updateError = new Error('database down');
    endUnattachedTunnelsOnAgentMove('agent-1');
    await settle();
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(true);
    h.updateError = null;
    h.updateSets = [];
    h.statusRows = [{ id, status: 'connecting' }];
    await sweepTunnelRelayState(Date.now());
    expect(h.updateSets).toEqual([expect.objectContaining({ errorMessage: 'Agent disconnected' })]);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
  });

  it('a close that every cap refuses to take is kept, and offered again by the next sweep (#14399 item 3)', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    vi.mocked(deliverAgentStop).mockReturnValueOnce(false);
    endUnattachedTunnelsOnAgentMove('agent-1');
    await settle();
    expect(vi.mocked(deliverAgentStop).mock.calls).toEqual([stop(id)]);
    expect(isTunnelOwnedByAgent(id, 'agent-1'), 'not done: the close did not go anywhere').toBe(true);
    h.statusRows = [{ id, status: 'disconnected' }];
    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    expect(vi.mocked(deliverAgentStop).mock.calls).toEqual([stop(id), stop(id)]);
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
  });

  it('is held from the moment its open was sent: a move before the agent\'s answer ends it', async () => {
    const id = tunnelId();
    trackOpeningTunnel(id, 'agent-1', 'dev-1', 's1');
    await settle();
    expect(h.updateSets).toEqual([]);
    endUnattachedTunnelsOnAgentMove('agent-1');
    await settle();
    expect(h.updateSets).toEqual([expect.objectContaining({ status: 'disconnected' })]);
    expect(vi.mocked(deliverAgentStop).mock.calls).toEqual([stop(id)]);
  });

  it.each([
    ['is gone', null, 's1'], ['was replaced by another one on this process', 's2', 's1'], ['was not there', 's1', null],
  ])('when the socket its open went out on %s before the commit, only that tunnel ends, as soon as it is tracked', async (_name, now, sentOn) => {
    const open = tunnelId();
    registerTunnelOwnership(open, 'agent-1', 'dev-1');
    socket = now;
    const id = tunnelId();
    trackOpeningTunnel(id, 'agent-1', 'dev-1', sentOn);
    await settle();
    expect(vi.mocked(deliverAgentStop).mock.calls).toEqual([stop(id)]);
    expect(isTunnelOwnedByAgent(open, 'agent-1')).toBe(true);
  });

  it('tracking keeps the frames of an agent that answered first', async () => {
    const id = tunnelId();
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    handleTunnelDataFromAgent(id, frame(64));
    trackOpeningTunnel(id, 'agent-1', 'dev-1', 's1');
    expect(getTunnelRelayStats('dev-1').bufferedBytes).toBe(64 + EARLY_FRAME_OVERHEAD_BYTES);
  });

  it('the agent\'s answer keeps the bytes the device sent before it: the VNC banner reaches the browser', () => {
    const id = tunnelId();
    trackOpeningTunnel(id, 'agent-1', 'dev-1', 's1');
    const banner = new TextEncoder().encode('RFB 003.008\n');
    handleTunnelDataFromAgent(id, banner);
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    handleTunnelDataFromAgent(id, frame(8));
    expect(getTunnelRelayStats('dev-1').bufferedBytes).toBe(banner.length + 8 + 2 * EARLY_FRAME_OVERHEAD_BYTES);
    expect(takeTunnelEarlyFramesOnAttach(id)).toEqual([banner, frame(8)]);
  });

  it('the agent\'s answer does not undo an end that is in flight', async () => {
    const id = tunnelId();
    trackOpeningTunnel(id, 'agent-1', 'dev-1', 's1');
    endUnattachedTunnelsOnAgentMove('agent-1');
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    expect(takeTunnelEarlyFramesOnAttach(id)).toBeNull();
    await settle();
    expect(isTunnelOwnedByAgent(id, 'agent-1')).toBe(false);
    expect(getTunnelRelayStats().tunnels).toBe(0);
  });

  it('a browser may wait for the agent\'s answer as long as with no slots: the deadline counts from it', async () => {
    const id = tunnelId();
    trackOpeningTunnel(id, 'agent-1', 'dev-1', 's1');
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    registerTunnelOwnership(id, 'agent-1', 'dev-1');
    h.statusRows = [{ id, status: 'connecting' }];
    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS - 1);
    expect(h.updateSets).toEqual([]);
    now.mockRestore();
  });
});
