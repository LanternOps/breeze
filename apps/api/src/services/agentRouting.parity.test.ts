/**
 * #13656 W2c one-process parity: with a single API process, every call a
 * caller moved to services/agentRouting.ts answers as the direct socket call
 * it replaced did on main: the same frames written, the same close codes, the
 * same offline/delivered answer.
 *
 * Each scenario runs twice on the real socket map (`registerConnection`): once
 * through the direct call, once through the routing module, on two agents set
 * up the same way. Only the edges are faked (Redis absent, so no presence
 * lease; role `all`; trust off), as in routes/agentWs.sendOnce.test.ts.
 *
 * The credential group (disconnectGeneration) is held to main by its callers'
 * own suites, whose assertions on the agentWs calls and on the publish are
 * unchanged (routes/agents/enrollment.test.ts, routes/devices/core.decommission.test.ts,
 * and the real publish count in deviceReattachProtocol.integration.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('./redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./redis')>()),
  getRedis: vi.fn(() => null),
  getRedisConnection: vi.fn(() => null),
  isRedisAvailable: vi.fn(() => false),
}));
vi.mock('./agentPresence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agentPresence')>()),
  readAgentPresence: vi.fn(async () => null),
  probeAgentPresence: vi.fn(async () => ({ present: false })),
  setAgentPresence: vi.fn(async () => {}),
  releaseAgentPresence: vi.fn(async () => 'released' as const),
}));
vi.mock('../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db')>()),
  hasDbAccessContext: vi.fn(() => false),
}));
// Another API process known: the lease would be read outside a DB context.
const peers = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('./instanceRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./instanceRegistry')>()),
  provenPeerInstances: vi.fn(() => peers.ids),
}));
vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  breezeRole: vi.fn(() => 'all'),
}));
vi.mock('../config/partnerTrustMode', () => ({ partnerTrustMode: vi.fn(() => 'off') }));
vi.mock('./partnerTrust', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./partnerTrust')>()),
  evaluateCapability: vi.fn(async () => ({ allow: true })),
}));
vi.mock('./sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sentry')>()),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

import {
  disconnectAgent,
  isAgentConnected,
  registerConnection,
  sendCommandToAgent,
  writeCommandToLocalSocket,
  type AgentCommand,
} from '../routes/agentWs';
import { disconnect, disconnectGeneration, dispatch, dispatchDisposition, isConnectedHere, isOnline, sendIfConnected } from './agentRouting';
import { INSTANCE_ID } from './instanceIdentity';
import { metricsRegistry } from './metricsRegistry';
import { hasDbAccessContext } from '../db';
import { readAgentPresence } from './agentPresence';
import { AGENT_SOCKET_RECHECK_INTERVAL_MS } from './agentSocketRecheck';
import { AGENT_CREDENTIAL_RECHECK_TTL_MS } from '../routes/agentWs';
import { AGENT_ROUTING_FANOUT_METRIC } from './agentRoutingMetrics';

type FakeWs = { readyState: number; send: Mock<(data: string) => void>; close: Mock<(code?: number, reason?: string) => void> };

interface Setup {
  /** No socket at all. */
  absent?: boolean;
  readyState?: number;
  parked?: boolean;
  closeThrows?: boolean;
  sendThrows?: boolean;
}

let seq = 0;
function agentWith(setup: Setup): { agentId: string; ws: FakeWs | null } {
  seq += 1;
  const agentId = `parity-${seq}`;
  if (setup.absent) return { agentId, ws: null };
  const ws: FakeWs = {
    readyState: setup.readyState ?? 1,
    send: vi.fn<(data: string) => void>(),
    close: vi.fn<(code?: number, reason?: string) => void>(),
  };
  if (setup.closeThrows) ws.close.mockImplementation(() => { throw new Error('close threw'); });
  if (setup.sendThrows) ws.send.mockImplementation(() => { throw new Error('send threw'); });
  registerConnection(agentId, ws, { partnerId: 'partner-1', trustState: 'trusted', parked: setup.parked });
  return { agentId, ws };
}

function command(): AgentCommand {
  return { id: 'cmd-parity', type: 'network_ping', payload: { target: '192.0.2.1' } };
}

async function fanoutAttempts(): Promise<number> {
  const metric = metricsRegistry.getSingleMetric(AGENT_ROUTING_FANOUT_METRIC);
  if (!metric) return 0;
  const { values } = await metric.get();
  return values.filter((v) => v.labels.op === 'disconnect_broadcast').reduce((sum, v) => sum + v.value, 0);
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

/** [label, setup, what the direct send answered on main, whether the agent counted as connected]. */
const SEND_CASES: Array<[string, Setup, boolean, boolean]> = [
  ['an open socket', {}, true, true],
  ['no socket', { absent: true }, false, false],
  ['a closing socket', { readyState: 2 }, false, true],
  ['a parked socket and a command it may not receive', { parked: true }, false, true],
  ['a socket whose write throws', { sendThrows: true }, false, true],
];

describe('one API process: dispatch answers as sendCommandToAgent did', () => {
  it.each(SEND_CASES)('%s', async (_label, setup, expectedSent) => {
    const direct = agentWith(setup);
    const sent = sendCommandToAgent(direct.agentId, command());
    expect(sent).toBe(expectedSent);

    const routed = agentWith(setup);
    const disposition = dispatchDisposition(await dispatch(routed.agentId, command()));

    // One process answers only delivered or not_delivered: nothing is relayed.
    expect(disposition).toBe(sent ? 'delivered' : 'not_delivered');
    expect(routed.ws?.send.mock.calls ?? []).toEqual(direct.ws?.send.mock.calls ?? []);
  });
});

describe('one API process: isOnline answers as isAgentConnected did', () => {
  it.each(SEND_CASES)('%s', async (_label, setup, _sent, expectedConnected) => {
    const direct = agentWith(setup);
    const routed = agentWith(setup);
    expect(isAgentConnected(direct.agentId)).toBe(expectedConnected);
    expect(await isOnline(routed.agentId)).toBe(expectedConnected);
  });
});

// #14332: Wake-on-LAN relay selection reads this in one tick. It is the local
// map's answer in the caller's tick, with or without another API process known,
// and never reads a lease.
describe('isConnectedHere answers as isAgentConnected did, synchronously', () => {
  afterEach(() => { peers.ids = []; });
  it.each(SEND_CASES)('%s', (_label, setup, _sent, expectedConnected) => {
    vi.mocked(readAgentPresence).mockClear();
    for (const ids of [[], ['inst-b']]) {
      peers.ids = ids;
      const direct = agentWith(setup);
      const routed = agentWith(setup);
      expect(isAgentConnected(direct.agentId)).toBe(expectedConnected);
      expect(isConnectedHere(routed.agentId)).toBe(expectedConnected);
    }
    expect(readAgentPresence).not.toHaveBeenCalled();
  });
});

/**
 * #13656 W2b: what a local write did, on the real socket map. Only `written`
 * put a frame on the wire without a throw; `write_failed` attempted one.
 */
describe('writeCommandToLocalSocket outcomes (#13656 W2b)', () => {
  it.each<[string, Setup & { superseded?: boolean }, string, number]>([
    ['an open socket', {}, 'written', 1],
    ['no socket', { absent: true }, 'not_connected', 0],
    ['a closing socket', { readyState: 2 }, 'not_connected', 0],
    ['a parked socket', { parked: true }, 'refused', 0],
    ['a socket whose write throws', { sendThrows: true }, 'write_failed', 1],
  ])('%s → %s', (_label, setup, expected, attempts) => {
    const { agentId, ws } = agentWith(setup);
    expect(writeCommandToLocalSocket(agentId, command())).toBe(expected);
    expect(ws?.send.mock.calls.length ?? 0).toBe(attempts);
  });

  it('a socket marked superseded (a newer connection holds the lease elsewhere) is skipped, even while still OPEN', () => {
    seq += 1;
    const agentId = `superseded-${seq}`;
    const ws = { readyState: 1, send: vi.fn<(data: string) => void>() };
    registerConnection(agentId, ws, { partnerId: 'partner-1', trustState: 'trusted', superseded: true });
    expect(writeCommandToLocalSocket(agentId, command())).toBe('superseded');
    expect(sendCommandToAgent(agentId, command())).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
  });
});

/**
 * #13656 W2b: the monitor test, dev push and Wake-on-LAN sends go through
 * `sendIfConnected`. On main each asked `isAgentConnected` and then (or only)
 * `sendCommandToAgent`; what each then answered its caller is asserted in its
 * own suite (monitors_actions, devPush, wakeOnLan), from these results. One is
 * no longer main's: a write that throws may have left, so it is `uncertain`,
 * not a send that did not happen (#14831).
 * No Redis read either way: with one API process its socket map is the whole
 * answer.
 */
describe('one API process: sendIfConnected answers as isAgentConnected + sendCommandToAgent did', () => {
  it.each(SEND_CASES)('%s', async (_label, setup, expectedSent, expectedConnected) => {
    const direct = agentWith(setup);
    const connected = isAgentConnected(direct.agentId);
    const sent = connected && sendCommandToAgent(direct.agentId, command());
    expect([connected, sent]).toEqual([expectedConnected, expectedSent]);

    vi.mocked(readAgentPresence).mockClear();
    const routed = agentWith(setup);
    const result = await sendIfConnected(routed.agentId, command());

    expect(result).toBe(!connected ? 'not_connected' : sent ? 'delivered' : setup.sendThrows ? 'uncertain' : 'not_delivered');
    expect(routed.ws?.send.mock.calls ?? []).toEqual(direct.ws?.send.mock.calls ?? []);
    expect(readAgentPresence).not.toHaveBeenCalled();
  });
});

/**
 * With no proven peer a send is main's: one check and one write in the
 * caller's tick. Nothing may run in between, so a socket that goes away right
 * after the call cannot turn a sent command into a relay, and a lease this
 * process left in Redis (a stale self-lease) is never read.
 */
describe('one API process: check and write happen in the caller\'s tick, whatever the lease says', () => {
  const SENDS: Array<[string, (id: string) => Promise<unknown>, unknown, unknown]> = [
    ['sendIfConnected', (id) => sendIfConnected(id, command()), 'delivered', 'not_connected'],
    ['dispatch', (id) => dispatch(id, command()), { status: 'sent', via: 'local' }, { status: 'offline' }],
  ];

  beforeEach(() => {
    vi.mocked(readAgentPresence).mockClear();
    // A stale lease naming this very process.
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: INSTANCE_ID, connectionToken: 'gone', epoch: 1 });
  });
  afterEach(() => { vi.mocked(readAgentPresence).mockResolvedValue(null); });

  it.each(SENDS)('%s: the frame is written before the call returns, so a socket removed next changes nothing', async (_label, send, sent) => {
    const { agentId, ws } = agentWith({});
    const pending = send(agentId);
    expect(ws!.send).toHaveBeenCalledTimes(1);
    disconnectAgent(agentId);
    expect(await pending).toEqual(sent);
    expect(ws!.send).toHaveBeenCalledTimes(1);
    expect(readAgentPresence).not.toHaveBeenCalled();
  });

  it.each(SENDS)('%s: no socket here and a stale self-lease is offline, with no lease read', async (_label, send, _sent, offline) => {
    const { agentId } = agentWith({ absent: true });
    expect(await send(agentId)).toEqual(offline);
    expect(readAgentPresence).not.toHaveBeenCalled();
  });

  // Wake-on-LAN's `delivery: "unconfirmed"` answer comes only from `uncertain`.
  it.each(SEND_CASES)('answers uncertain only for a write that threw: %s', async (_label, setup) => {
    const { agentId } = agentWith(setup);
    expect(await sendIfConnected(agentId, command()) === 'uncertain').toBe(setup.sendThrows === true);
    expect(readAgentPresence).not.toHaveBeenCalled();
  });
});

// #13656 W2b: the Wake-on-LAN relay selection (and any sender) inside the
// caller's transaction: even with another API process known, no lease read
// and no relay: only this process's sockets.
describe('inside a held DB context sendIfConnected waits on no Redis', () => {
  it('an agent not connected here is not_connected, with no lease read, even with another API process known', async () => {
    peers.ids = ['peer-1'];
    vi.mocked(hasDbAccessContext).mockReturnValue(true);
    vi.mocked(readAgentPresence).mockClear();
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'peer-1', connectionToken: 't' } as never);
    try {
      const { agentId } = agentWith({ absent: true });
      expect(await sendIfConnected(agentId, command())).toBe('not_connected');
      expect(await isOnline(agentId)).toBe(false);
      expect(readAgentPresence).not.toHaveBeenCalled();
    } finally {
      peers.ids = [];
      vi.mocked(hasDbAccessContext).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockResolvedValue(null);
    }
  });
});

describe('one API process: disconnect answers and closes as disconnectAgent did', () => {
  it.each<[string, Setup, string]>([
    ['an open socket', {}, 'closed'],
    ['no socket', { absent: true }, 'not-connected'],
    ['a close that throws', { closeThrows: true }, 'close-failed'],
  ])('%s', async (_label, setup, expected) => {
    const reason = 'device moved to a different organization, reconnecting';
    const direct = agentWith(setup);
    const directResult = disconnectAgent(direct.agentId, 4040, reason);
    expect(directResult).toBe(expected);

    const before = await fanoutAttempts();
    const routed = agentWith(setup);
    const routedResult = await disconnect(routed.agentId, 4040, reason);

    expect(routedResult).toBe(directResult);
    expect(routed.ws?.close.mock.calls ?? []).toEqual(direct.ws?.close.mock.calls ?? []);
    // The only addition: one fan-out attempt (here without Redis, so nothing is
    // sent). A process ignores its own fan-out, so no second close follows.
    expect(await fanoutAttempts()).toBe(before + 1);
  });
});

/**
 * Finding 1 of the W2c review: on main each caller closed this process's socket
 * synchronously, so a command send already queued (a continuation that runs on
 * a later microtask) met a CLOSING socket and wrote nothing. Here the send is
 * queued first, then the routing call is made exactly as the caller makes it,
 * and the socket is inspected BEFORE anything is awaited.
 */
const CREDENTIAL_HASH = 'c'.repeat(64);

function closingWs(): FakeWs {
  const ws: FakeWs = {
    readyState: 1,
    send: vi.fn<(data: string) => void>(),
    close: vi.fn<(code?: number, reason?: string) => void>(),
  };
  // The ws library moves to CLOSING inside close(), synchronously.
  ws.close.mockImplementation(() => { ws.readyState = 2; });
  return ws;
}

type SameTickCase = [caller: string, call: (agentId: string) => unknown, code: number, reason: string];
const SAME_TICK_CASES: SameTickCase[] = [
  ['enrollment (re-enroll replaces the credential)', (id) => disconnectGeneration(id, [CREDENTIAL_HASH], 'Agent credentials replaced by re-enrollment'), 4001, 'Agent credentials replaced by re-enrollment'],
  ['deploy-key enrollment (in-place replace)', (id) => disconnectGeneration(id, [CREDENTIAL_HASH], 'Agent credentials replaced by re-enrollment'), 4001, 'Agent credentials replaced by re-enrollment'],
  ['token rotation', (id) => disconnectGeneration(id, [CREDENTIAL_HASH], 'Agent credentials rotated'), 4001, 'Agent credentials rotated'],
  ['reattach confirm', (id) => disconnectGeneration(id, [CREDENTIAL_HASH], 'Device reattached', 4040), 4040, 'Device reattached'],
  ['decommission', (id) => disconnect(id, 4041, 'Device decommissioned'), 4041, 'Device decommissioned'],
  ['mTLS quarantine', (id) => disconnect(id, 4041, 'Device quarantined: mTLS cert expired'), 4041, 'Device quarantined: mTLS cert expired'],
  ['org move', (id) => disconnect(id, 4040, 'device moved to a different organization, reconnecting'), 4040, 'device moved to a different organization, reconnecting'],
  ['parked assignment', (id) => disconnect(id, 4040, 'device assigned to an organization, reconnecting'), 4040, 'device assigned to an organization, reconnecting'],
];

describe('one API process: the local close happens in the caller\'s tick (finding 1)', () => {
  it.each(SAME_TICK_CASES)('%s', async (_caller, call, code, reason) => {
    seq += 1;
    const agentId = `same-tick-${seq}`;
    const ws = closingWs();
    registerConnection(agentId, ws, { partnerId: 'partner-1', trustState: 'trusted', credentialTokenHash: CREDENTIAL_HASH } as never);

    // A send already queued when the caller decides to disconnect.
    const queuedSend = Promise.resolve().then(() => sendCommandToAgent(agentId, command()));
    const result = call(agentId);

    // Inspected before anything is awaited: closed, and answered, already.
    expect(ws.close).toHaveBeenCalledWith(code, reason);
    expect(result).toBe('closed');

    // The queued send then meets a CLOSING socket and writes nothing.
    expect(await queuedSend).toBe(false);
    expect(ws.send).not.toHaveBeenCalled();
  });
});

/**
 * Inside a request's DB transaction, with one API process: no presence lease is
 * read (no Redis wait while the transaction holds a pooled connection), so an
 * agent another process (or a stale lease of this one) claims is offline, as
 * isAgentConnected says. `dispatch` and `isOnline` have no production caller
 * yet: the direct sends move with the relay (W2b, #14249).
 */
describe('one API process, inside a request transaction: main\'s answers, and no presence read', () => {
  const CASES: Array<[string, Setup, boolean, boolean]> = [
    ...SEND_CASES,
    ['a lease elsewhere (or a stale one) and no socket here', { absent: true }, false, false],
  ];
  it.each(CASES)('%s', async (label, setup, expectedSent, expectedConnected) => {
    vi.mocked(hasDbAccessContext).mockReturnValue(true);
    vi.mocked(readAgentPresence).mockResolvedValue({ instanceId: 'another-process', connectionToken: 't', epoch: 1 });
    vi.mocked(readAgentPresence).mockClear();
    try {
      const routed = agentWith(setup);
      expect(await isOnline(routed.agentId)).toBe(expectedConnected);
      const disposition = dispatchDisposition(await dispatch(routed.agentId, command()));
      expect(disposition, label).toBe(expectedSent ? 'delivered' : 'not_delivered');
      expect(readAgentPresence).not.toHaveBeenCalled();
    } finally {
      vi.mocked(hasDbAccessContext).mockReturnValue(false);
      vi.mocked(readAgentPresence).mockResolvedValue(null);
    }
  });
});

describe('the periodic re-check runs on the per-socket re-check clock', () => {
  it('its interval is the credential re-check TTL', () => {
    expect(AGENT_SOCKET_RECHECK_INTERVAL_MS).toBe(AGENT_CREDENTIAL_RECHECK_TTL_MS);
  });
});
