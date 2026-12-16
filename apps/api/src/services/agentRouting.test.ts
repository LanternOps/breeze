import { beforeEach, describe, expect, it, vi } from 'vitest';

// #13656 W2c: services/agentRouting.ts, the one module every agent send,
// online check and disconnect outside the socket owner goes through. Its
// edges (the socket map, the relay facade, the evict fan-out, the DB) are
// mocked; what is asserted is what reaches each edge, and in what order.

vi.mock('../routes/agentWs', () => ({
  disconnectAgentCredentialGeneration: vi.fn(() => 'closed'),
  publishAgentCredentialRevocation: vi.fn(async () => 'published'),
}));
vi.mock('./agentCommandRelay', () => ({
  closeLocalAgentSockets: vi.fn(),
  dispatchCommandToAgent: vi.fn(),
  isAgentConnectedAnywhere: vi.fn(),
  dispatchDisposition: vi.fn(),
}));
vi.mock('./agentCommandRelayEvict', () => ({
  broadcastAgentDisconnect: vi.fn(async () => 'published'),
}));

const afterCommit: Array<{ label: string; work: () => unknown }> = [];
const dbRows = { rows: [] as Array<{ agentId: string | null }>, fail: null as Error | null };
vi.mock('../db', () => {
  const chain = {
    from: () => chain,
    where: async () => {
      if (dbRows.fail) throw dbRows.fail;
      return dbRows.rows;
    },
  };
  return {
    db: { select: vi.fn(() => chain) },
    hasDbAccessContext: vi.fn(() => false),
    withDbTransaction: vi.fn(async (fn: () => unknown) => fn()),
    runAfterDbContextCommit: vi.fn((label: string, work: () => unknown) => {
      afterCommit.push({ label, work });
    }),
  };
});
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import {
  disconnect,
  disconnectGeneration,
  disconnectWhere,
  dispatch,
  isOnline,
} from './agentRouting';
import { disconnectAgentCredentialGeneration, publishAgentCredentialRevocation } from '../routes/agentWs';
import { closeLocalAgentSockets, dispatchCommandToAgent, isAgentConnectedAnywhere } from './agentCommandRelay';
import { broadcastAgentDisconnect } from './agentCommandRelayEvict';
import { hasDbAccessContext, withDbTransaction } from '../db';
import { captureException } from './sentry';
import { metricsRegistry } from './metricsRegistry';
import { AGENT_ROUTING_FANOUT_METRIC } from './agentRoutingMetrics';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

async function fanoutCount(op: string, result: string): Promise<number> {
  const metric = metricsRegistry.getSingleMetric(AGENT_ROUTING_FANOUT_METRIC);
  if (!metric) return 0;
  const { values } = await metric.get();
  return values.find((v) => v.labels.op === op && v.labels.result === result)?.value ?? 0;
}

beforeEach(() => {
  vi.clearAllMocks();
  afterCommit.length = 0;
  dbRows.rows = [];
  dbRows.fail = null;
  vi.mocked(hasDbAccessContext).mockReturnValue(false);
  vi.mocked(disconnectAgentCredentialGeneration).mockReturnValue('closed');
  vi.mocked(publishAgentCredentialRevocation).mockResolvedValue('published');
  vi.mocked(broadcastAgentDisconnect).mockResolvedValue('published');
  vi.mocked(closeLocalAgentSockets).mockImplementation(async (requests) =>
    new Map(requests.map((r) => [r.agentId, 'closed' as const])));
});

describe('disconnectGeneration', () => {
  it('disconnectGeneration closes locally and publishes once', async () => {
    const result = await disconnectGeneration('agent-1', [HASH_A, HASH_B], 'Agent credentials rotated');

    expect(result).toBe('closed');
    expect(disconnectAgentCredentialGeneration).toHaveBeenCalledTimes(1);
    expect(disconnectAgentCredentialGeneration).toHaveBeenCalledWith('agent-1', [HASH_A, HASH_B], 'Agent credentials rotated', undefined);
    expect(publishAgentCredentialRevocation).toHaveBeenCalledTimes(1);
    expect(publishAgentCredentialRevocation).toHaveBeenCalledWith({ agentId: 'agent-1', revokedTokenHashes: [HASH_A, HASH_B] });
    // The local close runs before the publish, as every caller did on main.
    expect(vi.mocked(disconnectAgentCredentialGeneration).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(publishAgentCredentialRevocation).mock.invocationCallOrder[0]!);
  });

  it('carries an explicit close code and the reason to the other processes', async () => {
    await disconnectGeneration('agent-1', [HASH_A], 'Device reattached, reconnect required', 4040);

    expect(disconnectAgentCredentialGeneration).toHaveBeenCalledWith('agent-1', [HASH_A], 'Device reattached, reconnect required', 4040);
    expect(publishAgentCredentialRevocation).toHaveBeenCalledWith({
      agentId: 'agent-1', revokedTokenHashes: [HASH_A], closeCode: 4040, closeReason: 'Device reattached, reconnect required',
    });
  });

  it('with no hashes closes nothing remotely (nothing to publish)', async () => {
    vi.mocked(disconnectAgentCredentialGeneration).mockReturnValue('not-connected');
    expect(await disconnectGeneration('agent-1', [], 'Agent credentials replaced by re-enrollment')).toBe('not-connected');
    expect(publishAgentCredentialRevocation).not.toHaveBeenCalled();
  });

  it('a local close that throws is close-failed, reported, and the publish still goes out once', async () => {
    vi.mocked(disconnectAgentCredentialGeneration).mockImplementation(() => { throw new Error('boom'); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await disconnectGeneration('agent-1', [HASH_A], 'Agent credentials rotated')).toBe('close-failed');
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(publishAgentCredentialRevocation).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('counts a publish that failed', async () => {
    vi.mocked(publishAgentCredentialRevocation).mockResolvedValue('failed');
    const before = await fanoutCount('credential_revocation', 'failed');

    await disconnectGeneration('agent-1', [HASH_A], 'Agent credentials rotated');
    await vi.waitFor(async () => expect(await fanoutCount('credential_revocation', 'failed')).toBe(before + 1));
  });
});

describe('disconnect', () => {
  it('closes this process\'s socket now and fans out to every process after commit', async () => {
    const result = await disconnect('agent-1', 4041, 'Device decommissioned');

    expect(result).toBe('closed');
    expect(closeLocalAgentSockets).toHaveBeenCalledWith([{ agentId: 'agent-1', code: 4041, reason: 'Device decommissioned' }]);
    expect(broadcastAgentDisconnect).not.toHaveBeenCalled();
    expect(afterCommit.map((t) => t.label)).toEqual(['agentRouting.disconnect']);

    await afterCommit[0]!.work();
    expect(broadcastAgentDisconnect).toHaveBeenCalledTimes(1);
    expect(broadcastAgentDisconnect).toHaveBeenCalledWith([{ agentId: 'agent-1', code: 4041, reason: 'Device decommissioned' }]);
  });

  it('a successful local close does not end the fan-out', async () => {
    await disconnect('agent-1', 4040, 'device moved to a different organization, reconnecting');
    expect(afterCommit).toHaveLength(1);
  });

  it('registers the fan-out before it awaits anything, so an un-awaited call inside a context still defers it', () => {
    void disconnect('agent-1', 4040, 'device assigned to an organization, reconnecting');
    expect(afterCommit).toHaveLength(1);
  });

  it('answers not-connected on a process that holds no sockets (worker role)', async () => {
    vi.mocked(closeLocalAgentSockets).mockResolvedValue(null);
    expect(await disconnect('agent-1', 4041, 'Device decommissioned')).toBe('not-connected');
    expect(afterCommit).toHaveLength(1);
  });

  it('passes through close-failed', async () => {
    vi.mocked(closeLocalAgentSockets).mockResolvedValue(new Map([['agent-1', 'close-failed' as const]]));
    expect(await disconnect('agent-1', 4041, 'Device quarantined: mTLS cert expired')).toBe('close-failed');
  });
});

describe('disconnectWhere', () => {
  it('closes the orgs\' agents here now and on every process after commit', async () => {
    dbRows.rows = [{ agentId: 'agent-1' }, { agentId: 'agent-2' }, { agentId: 'agent-1' }, { agentId: null }];

    expect(await disconnectWhere(['org-1'], 4001, 'Tenant suspended')).toEqual({ status: 'scheduled', agentCount: 2 });
    const expected = [
      { agentId: 'agent-1', code: 4001, reason: 'Tenant suspended' },
      { agentId: 'agent-2', code: 4001, reason: 'Tenant suspended' },
    ];
    expect(closeLocalAgentSockets).toHaveBeenCalledWith(expected);
    expect(afterCommit.map((t) => t.label)).toEqual(['agentRouting.disconnectWhere']);
    await afterCommit[0]!.work();
    expect(broadcastAgentDisconnect).toHaveBeenCalledWith(expected);
  });

  it('reads inside a savepoint when a context is held', async () => {
    vi.mocked(hasDbAccessContext).mockReturnValue(true);
    dbRows.rows = [{ agentId: 'agent-1' }];
    await disconnectWhere(['org-1'], 4001, 'Tenant suspended');
    expect(withDbTransaction).toHaveBeenCalledTimes(1);
  });

  it('does nothing for no orgs, or orgs with no agents', async () => {
    expect(await disconnectWhere([], 4001, 'Tenant suspended')).toEqual({ status: 'scheduled', agentCount: 0 });
    expect(await disconnectWhere(['org-empty'], 4001, 'Tenant suspended')).toEqual({ status: 'scheduled', agentCount: 0 });
    expect(closeLocalAgentSockets).not.toHaveBeenCalled();
    expect(afterCommit).toHaveLength(0);
  });

  it('reports a failed read and closes nothing', async () => {
    dbRows.fail = new Error('read failed');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await disconnectWhere(['org-1'], 4001, 'Tenant suspended')).toEqual({ status: 'read_failed' });
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(closeLocalAgentSockets).not.toHaveBeenCalled();
    expect(afterCommit).toHaveLength(0);
    error.mockRestore();
  });
});

describe('dispatch and isOnline', () => {
  it('dispatch is the relay facade\'s dispatch', async () => {
    vi.mocked(dispatchCommandToAgent).mockResolvedValue({ status: 'sent', via: 'local' });
    const command = { id: 'c1', type: 'network_ping', payload: {} };
    expect(await dispatch('agent-1', command, { priority: 'probe' })).toEqual({ status: 'sent', via: 'local' });
    expect(dispatchCommandToAgent).toHaveBeenCalledWith('agent-1', command, { priority: 'probe' });
  });

  it('isOnline asks this process first, then the presence lease', async () => {
    vi.mocked(isAgentConnectedAnywhere).mockResolvedValue(true);
    expect(await isOnline('agent-1')).toBe(true);
    vi.mocked(isAgentConnectedAnywhere).mockResolvedValue(false);
    expect(await isOnline('agent-2')).toBe(false);
  });
});
