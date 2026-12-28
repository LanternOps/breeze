import { beforeEach, describe, expect, it, vi } from 'vitest';

// #13656 W2c: services/agentRouting.ts, the one module every agent send,
// online check and disconnect outside the socket owner goes through. Its
// edges (the socket map, the relay facade, the evict fan-out, the DB) are
// mocked; what is asserted is what reaches each edge, and in what order.

const local = vi.hoisted(() => ({
  sockets: {
    isAgentConnected: vi.fn((_agentId: string) => false),
    writeCommandToLocalSocket: vi.fn((_agentId: string, _command: unknown): unknown => 'not_connected'),
    disconnectAgent: vi.fn((_agentId: string, _code: number, _reason: string) => 'closed'),
    disconnectAgentCredentialGeneration: vi.fn((..._args: unknown[]) => 'closed'),
    getAgentPresenceEpoch: vi.fn(() => null),
    revalidateLocalAgentSockets: vi.fn(),
  },
  registered: true,
}));
const publish = vi.hoisted(() => vi.fn(async (_event: unknown) => 'published'));
vi.mock('./agentCredentialRevocation', () => ({ publishAgentCredentialRevocation: publish }));
vi.mock('./localAgentSockets', () => ({
  localAgentSockets: () => (local.registered ? local.sockets : null),
  registerLocalAgentSockets: vi.fn(),
}));
vi.mock('./agentCommandRelay', () => ({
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
vi.mock('./instanceRegistry', () => ({ provenPeerInstances: vi.fn(() => [] as string[]) }));

import {
  disconnect,
  disconnectGeneration,
  disconnectWhere,
  dispatch,
  isOnline,
  otherSocketOwnersKnown,
  sendIfConnected,
} from './agentRouting';

const { disconnectAgentCredentialGeneration, disconnectAgent } = local.sockets;
const publishAgentCredentialRevocation = publish;
import { dispatchCommandToAgent, isAgentConnectedAnywhere } from './agentCommandRelay';
import { broadcastAgentDisconnect } from './agentCommandRelayEvict';
import { hasDbAccessContext, runAfterDbContextCommit, withDbTransaction } from '../db';
import { captureException } from './sentry';
import { provenPeerInstances } from './instanceRegistry';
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
  local.registered = true;
  vi.mocked(hasDbAccessContext).mockReturnValue(false);
  vi.mocked(provenPeerInstances).mockReturnValue([]);
  disconnectAgentCredentialGeneration.mockReturnValue('closed');
  publishAgentCredentialRevocation.mockResolvedValue('published');
  disconnectAgent.mockReturnValue('closed');
  local.sockets.isAgentConnected.mockReturnValue(false);
  vi.mocked(broadcastAgentDisconnect).mockResolvedValue('published');
});

/** Run what the caller's commit released (the db mock records it). */
async function commit(): Promise<void> {
  for (const task of afterCommit.splice(0)) await task.work();
}

describe('disconnectGeneration', () => {
  it('disconnectGeneration closes locally inside the call and publishes once, after commit', async () => {
    const result = disconnectGeneration('agent-1', [HASH_A, HASH_B], 'Agent credentials rotated');

    // Synchronous: the answer and the close are there before anything is awaited.
    expect(result).toBe('closed');
    expect(disconnectAgentCredentialGeneration).toHaveBeenCalledTimes(1);
    expect(disconnectAgentCredentialGeneration).toHaveBeenCalledWith('agent-1', [HASH_A, HASH_B], 'Agent credentials rotated');
    // Finding 6: the revocation goes to the other processes only after commit.
    expect(publishAgentCredentialRevocation).not.toHaveBeenCalled();
    expect(afterCommit.map((t) => t.label)).toEqual(['agentRouting.disconnectGeneration']);
    await commit();
    expect(publishAgentCredentialRevocation).toHaveBeenCalledTimes(1);
    expect(publishAgentCredentialRevocation).toHaveBeenCalledWith({ agentId: 'agent-1', revokedTokenHashes: [HASH_A, HASH_B] });
  });

  it('carries an explicit close code and the reason to the other processes', async () => {
    disconnectGeneration('agent-1', [HASH_A], 'Device reattached, reconnect required', 4040);
    await commit();

    expect(disconnectAgentCredentialGeneration).toHaveBeenCalledWith('agent-1', [HASH_A], 'Device reattached, reconnect required', 4040);
    expect(publishAgentCredentialRevocation).toHaveBeenCalledWith({
      agentId: 'agent-1', revokedTokenHashes: [HASH_A], closeCode: 4040, closeReason: 'Device reattached, reconnect required',
    });
  });

  it('with no hashes closes nothing remotely (nothing to publish)', async () => {
    disconnectAgentCredentialGeneration.mockReturnValue('not-connected');
    expect(disconnectGeneration('agent-1', [], 'Agent credentials replaced by re-enrollment')).toBe('not-connected');
    expect(afterCommit).toHaveLength(0);
    expect(publishAgentCredentialRevocation).not.toHaveBeenCalled();
  });

  it('a local close that throws propagates, as the direct call did, and the publish still goes out once', async () => {
    disconnectAgentCredentialGeneration.mockImplementation(() => { throw new Error('boom'); });

    expect(() => disconnectGeneration('agent-1', [HASH_A], 'Agent credentials rotated')).toThrow('boom');
    await commit();
    expect(publishAgentCredentialRevocation).toHaveBeenCalledTimes(1);
  });

  it('counts a publish that failed', async () => {
    publishAgentCredentialRevocation.mockResolvedValue('failed');
    const before = await fanoutCount('credential_revocation', 'failed');

    disconnectGeneration('agent-1', [HASH_A], 'Agent credentials rotated');
    await commit();
    await vi.waitFor(async () => expect(await fanoutCount('credential_revocation', 'failed')).toBe(before + 1));
  });

  it('on a process with no socket map (the worker role): not-connected, and the revocation still goes out', async () => {
    local.registered = false;
    expect(disconnectGeneration('agent-1', [HASH_A], 'Agent credentials rotated')).toBe('not-connected');
    await commit();
    expect(publishAgentCredentialRevocation).toHaveBeenCalledTimes(1);
  });
});

describe('disconnect', () => {
  it('closes this process\'s socket inside the call and fans out to every process after commit', async () => {
    const result = disconnect('agent-1', 4041, 'Device decommissioned');

    expect(result).toBe('closed');
    expect(disconnectAgent).toHaveBeenCalledWith('agent-1', 4041, 'Device decommissioned');
    expect(broadcastAgentDisconnect).not.toHaveBeenCalled();
    expect(afterCommit.map((t) => t.label)).toEqual(['agentRouting.disconnect']);

    await commit();
    expect(broadcastAgentDisconnect).toHaveBeenCalledTimes(1);
    expect(broadcastAgentDisconnect).toHaveBeenCalledWith([{ agentId: 'agent-1', code: 4041, reason: 'Device decommissioned' }]);
  });

  it('closes locally before the fan-out is even registered (outside a context it starts at once)', () => {
    disconnect('agent-1', 4040, 'device moved to a different organization, reconnecting');
    expect(disconnectAgent.mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(runAfterDbContextCommit).mock.invocationCallOrder[0]!);
  });

  it('a successful local close does not end the fan-out', () => {
    disconnect('agent-1', 4040, 'device moved to a different organization, reconnecting');
    expect(afterCommit).toHaveLength(1);
  });

  it('answers not-connected on a process that holds no sockets (worker role), and still fans out', () => {
    local.registered = false;
    expect(disconnect('agent-1', 4041, 'Device decommissioned')).toBe('not-connected');
    expect(afterCommit).toHaveLength(1);
  });

  it('passes through close-failed', () => {
    disconnectAgent.mockReturnValue('close-failed');
    expect(disconnect('agent-1', 4041, 'Device quarantined: mTLS cert expired')).toBe('close-failed');
  });
});

describe('disconnectWhere', () => {
  it('closes the orgs\' agents here at once and on every process after commit', async () => {
    dbRows.rows = [{ agentId: 'agent-1' }, { agentId: 'agent-2' }, { agentId: 'agent-1' }, { agentId: null }];

    expect(await disconnectWhere(['org-1'], 4001, 'Tenant suspended')).toEqual({ status: 'scheduled', agentCount: 2 });
    expect(disconnectAgent.mock.calls).toEqual([
      ['agent-1', 4001, 'Tenant suspended'],
      ['agent-2', 4001, 'Tenant suspended'],
    ]);
    expect(afterCommit.map((t) => t.label)).toEqual(['agentRouting.disconnectWhere']);
    await commit();
    expect(broadcastAgentDisconnect).toHaveBeenCalledWith([
      { agentId: 'agent-1', code: 4001, reason: 'Tenant suspended' },
      { agentId: 'agent-2', code: 4001, reason: 'Tenant suspended' },
    ]);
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
    expect(disconnectAgent).not.toHaveBeenCalled();
    expect(afterCommit).toHaveLength(0);
  });

  it('reports a failed read and closes nothing', async () => {
    dbRows.fail = new Error('read failed');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await disconnectWhere(['org-1'], 4001, 'Tenant suspended')).toEqual({ status: 'read_failed' });
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(disconnectAgent).not.toHaveBeenCalled();
    expect(afterCommit).toHaveLength(0);
    error.mockRestore();
  });
});

describe('dispatch and isOnline', () => {
  // The real socket map's answers are in agentRouting.parity.test.ts.
  it('with one API process, dispatch is the direct local send and never reaches the relay facade', async () => {
    const command = { id: 'c1', type: 'network_ping', payload: {} };
    local.sockets.writeCommandToLocalSocket.mockReturnValueOnce('written');
    expect(await dispatch('agent-1', command)).toEqual({ status: 'sent', via: 'local' });
    expect(await dispatch('agent-1', command)).toEqual({ status: 'offline' });
    expect(local.sockets.writeCommandToLocalSocket).toHaveBeenCalledWith('agent-1', command, { recordUnder: undefined });
    expect(dispatchCommandToAgent).not.toHaveBeenCalled();
  });

  it('passes the claim of a row\'s command on to the write, for its delivery record (#14621)', async () => {
    const command = { id: 'c1', type: 'wake_on_lan', payload: {} };
    const recordUnder = new Date('2027-03-01T10:00:00.123Z');
    local.sockets.isAgentConnected.mockReturnValue(true);
    local.sockets.writeCommandToLocalSocket.mockReturnValue('written');
    await dispatch('agent-1', command, { recordUnder });
    await sendIfConnected('agent-1', command, { recordUnder });
    expect(local.sockets.writeCommandToLocalSocket.mock.calls).toEqual([
      ['agent-1', command, { recordUnder }], ['agent-1', command, { recordUnder }],
    ]);
  });

  it('dispatch never rejects: a local send that throws is infrastructure_error, as the facade answers it', async () => {
    local.sockets.writeCommandToLocalSocket.mockImplementationOnce(() => { throw new Error('boom'); });
    expect(await dispatch('agent-1', { id: 'c1', type: 'network_ping', payload: {} }))
      .toEqual({ status: 'infrastructure_error', message: 'local send threw: boom' });
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('waits for the write of a command that is recorded first; one that could not be recorded was not sent (#14621)', async () => {
    const command = { id: 'c1', type: 'network_ping', payload: {} };
    local.sockets.isAgentConnected.mockReturnValue(true);
    local.sockets.writeCommandToLocalSocket.mockResolvedValueOnce('written').mockResolvedValueOnce('not_recorded')
      .mockResolvedValueOnce('written').mockResolvedValueOnce('not_recorded');
    expect(await dispatch('agent-1', command)).toEqual({ status: 'sent', via: 'local' });
    expect(await dispatch('agent-1', command)).toMatchObject({ status: 'infrastructure_error' });
    expect(await sendIfConnected('agent-1', command)).toBe('delivered');
    expect(await sendIfConnected('agent-1', command)).toBe('not_delivered');
  });

  it.each([
    ['another API process known', () => { vi.mocked(provenPeerInstances).mockReturnValue(['peer-1']); }],
    ['no socket map here (the worker role)', () => { local.registered = false; }],
  ])('%s: dispatch is the relay facade\'s dispatch', async (_label, arrange) => {
    arrange();
    vi.mocked(dispatchCommandToAgent).mockResolvedValue({ status: 'sent', via: 'local' });
    const command = { id: 'c1', type: 'network_ping', payload: {} };
    expect(await dispatch('agent-1', command, { priority: 'probe' })).toEqual({ status: 'sent', via: 'local' });
    expect(dispatchCommandToAgent).toHaveBeenCalledWith('agent-1', command, { priority: 'probe' });
  });

  it('isOnline answers from this process first, without reading the lease', async () => {
    local.sockets.isAgentConnected.mockReturnValue(true);
    expect(await isOnline('agent-1')).toBe(true);
    expect(isAgentConnectedAnywhere).not.toHaveBeenCalled();
  });

  // #13656 W2b: one API process holds every socket, so its map is the whole
  // answer, as the direct isAgentConnected call's was: no Redis read.
  it('with one API process, an agent not connected here is offline without reading the lease', async () => {
    vi.mocked(isAgentConnectedAnywhere).mockResolvedValue(true);
    expect(await isOnline('agent-1')).toBe(false);
    expect(isAgentConnectedAnywhere).not.toHaveBeenCalled();
  });

  it('with another API process known, isOnline reads the lease for an agent not connected here, outside a DB context', async () => {
    vi.mocked(provenPeerInstances).mockReturnValue(['peer-1']);
    vi.mocked(isAgentConnectedAnywhere).mockResolvedValue(true);
    expect(await isOnline('agent-1')).toBe(true);
    vi.mocked(isAgentConnectedAnywhere).mockResolvedValue(false);
    expect(await isOnline('agent-2')).toBe(false);
  });

  it('otherSocketOwnersKnown is the instance registry\'s proven peers, nothing else', () => {
    expect(otherSocketOwnersKnown()).toBe(false);
    vi.mocked(provenPeerInstances).mockReturnValue(['peer-1']);
    expect(otherSocketOwnersKnown()).toBe(true);
  });

  it('inside a held DB context isOnline answers as the local map did and reads no lease (#1105)', async () => {
    vi.mocked(hasDbAccessContext).mockReturnValue(true);
    vi.mocked(provenPeerInstances).mockReturnValue(['peer-1']);
    vi.mocked(isAgentConnectedAnywhere).mockResolvedValue(true);
    expect(await isOnline('agent-elsewhere')).toBe(false);
    expect(isAgentConnectedAnywhere).not.toHaveBeenCalled();
  });

  it('a process with no socket map asks the lease', async () => {
    local.registered = false;
    vi.mocked(isAgentConnectedAnywhere).mockResolvedValue(true);
    expect(await isOnline('agent-1')).toBe(true);
    expect(isAgentConnectedAnywhere).toHaveBeenCalledWith('agent-1');
  });
});
