import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./wakeAttempts', () => ({
  openOrJoinWakeAttempt: vi.fn(async () => ({ attemptId: '11111111-1111-4111-8111-111111111111', joined: false })),
  recordWakeRefusal: vi.fn(async () => {}),
  applyWakeRelayResult: vi.fn(async () => {}),
}));
import { computeBroadcast, intToIpv4, ipv4ToInt, isApipaIpv4, isWakeableMac } from './wakeOnLan';

describe('ipv4ToInt', () => {
  it('converts dotted-quad to 32-bit int', () => {
    expect(ipv4ToInt('0.0.0.0')).toBe(0);
    expect(ipv4ToInt('255.255.255.255')).toBe(0xffffffff);
    expect(ipv4ToInt('192.168.1.42')).toBe(0xc0a8012a);
    expect(ipv4ToInt('10.0.0.1')).toBe(0x0a000001);
  });

  it('rejects malformed input', () => {
    expect(ipv4ToInt('192.168.1')).toBeNull();
    expect(ipv4ToInt('192.168.1.256')).toBeNull();
    expect(ipv4ToInt('192.168.1.-1')).toBeNull();
    expect(ipv4ToInt('not-an-ip')).toBeNull();
    expect(ipv4ToInt('192.168.1.42.5')).toBeNull();
    expect(ipv4ToInt('::1')).toBeNull();
  });
});

describe('intToIpv4', () => {
  it('round-trips with ipv4ToInt', () => {
    const samples = ['0.0.0.0', '255.255.255.255', '192.168.1.42', '10.0.0.1'];
    for (const ip of samples) {
      const n = ipv4ToInt(ip);
      expect(n).not.toBeNull();
      expect(intToIpv4(n!)).toBe(ip);
    }
  });
});

describe('computeBroadcast', () => {
  it('computes /24', () => {
    expect(computeBroadcast('192.168.1.42', '255.255.255.0')).toEqual({
      network: '192.168.1.0',
      broadcast: '192.168.1.255',
    });
  });

  it('computes /16', () => {
    expect(computeBroadcast('10.5.7.42', '255.255.0.0')).toEqual({
      network: '10.5.0.0',
      broadcast: '10.5.255.255',
    });
  });

  it('computes /23', () => {
    expect(computeBroadcast('192.168.0.42', '255.255.254.0')).toEqual({
      network: '192.168.0.0',
      broadcast: '192.168.1.255',
    });
  });

  it('computes /32 (host route)', () => {
    expect(computeBroadcast('192.168.1.42', '255.255.255.255')).toEqual({
      network: '192.168.1.42',
      broadcast: '192.168.1.42',
    });
  });

  it('computes /8', () => {
    expect(computeBroadcast('10.5.7.42', '255.0.0.0')).toEqual({
      network: '10.0.0.0',
      broadcast: '10.255.255.255',
    });
  });

  it('returns null when ip or mask is invalid', () => {
    expect(computeBroadcast('not-an-ip', '255.255.255.0')).toBeNull();
    expect(computeBroadcast('192.168.1.42', 'not-a-mask')).toBeNull();
    expect(computeBroadcast('192.168.1.42', '')).toBeNull();
  });

  it('handles a non-contiguous mask (network is still ip & mask)', () => {
    // Real networks never use this, but the function should still produce
    // a deterministic result rather than crashing.
    const out = computeBroadcast('192.168.1.42', '255.0.255.0');
    expect(out).not.toBeNull();
    expect(out!.network).toBe('192.0.1.0');
  });
});

describe('isApipaIpv4', () => {
  it('returns true for IPs in 169.254.0.0/16', () => {
    expect(isApipaIpv4('169.254.0.0')).toBe(true);
    expect(isApipaIpv4('169.254.1.1')).toBe(true);
    expect(isApipaIpv4('169.254.148.52')).toBe(true);   // Trevor-Legion PdaNet
    expect(isApipaIpv4('169.254.213.223')).toBe(true);  // Trevor-Legion Wi-Fi
    expect(isApipaIpv4('169.254.255.255')).toBe(true);  // upper bound
  });

  it('returns false for adjacent ranges and real LAN IPs', () => {
    // 169.253.0.0 and 169.255.0.0 are just outside the APIPA /16.
    expect(isApipaIpv4('169.253.255.255')).toBe(false);
    expect(isApipaIpv4('169.255.0.0')).toBe(false);
    // Real LAN ranges must never be classified as APIPA.
    expect(isApipaIpv4('10.10.10.50')).toBe(false);
    expect(isApipaIpv4('192.168.1.1')).toBe(false);
    expect(isApipaIpv4('172.19.64.1')).toBe(false);
  });

  it('returns false for invalid input', () => {
    expect(isApipaIpv4('not-an-ip')).toBe(false);
    expect(isApipaIpv4('')).toBe(false);
    expect(isApipaIpv4('::1')).toBe(false);
  });
});


const { selectMock, insertMock, updateMock } = vi.hoisted(() => ({ selectMock: vi.fn(), insertMock: vi.fn(), updateMock: vi.fn() }));
vi.mock('../db', () => ({ db: { select: selectMock, insert: insertMock, update: updateMock }, withSystemDbAccessContext: (fn: () => unknown) => fn() }));
vi.mock('./unassignedPool/deliveryEligibility', () => ({ isParkedDevice: vi.fn(() => false) }));
vi.mock('./commandDispatch', () => ({
  claimPendingCommandForDelivery: vi.fn(async () => ({ status: 'claimed', agentId: 'relay-agent' })),
  releaseClaimedCommandDelivery: vi.fn(),
}));
vi.mock('./agentRouting', () => ({
  isOnline: vi.fn(async () => true),
  isConnectedHere: vi.fn(() => true),
  otherSocketOwnersKnown: vi.fn(() => false),
  sendIfConnected: vi.fn(async () => 'delivered'),
}));
vi.mock('./commandQueue', () => ({ CommandTypes: { WAKE_ON_LAN: 'wake_on_lan' } }));
vi.mock('./wakeAvailability', async () => ({
  ...(await vi.importActual<typeof import('./wakeAvailability')>('./wakeAvailability')),
  resolveWakeAvailability: vi.fn(),
}));
import { resolveWakeAvailability, WAKE_LOOKUP_FAILED_AVAILABILITY, type WakeAvailability } from './wakeAvailability';
import { openOrJoinWakeAttempt, applyWakeRelayResult, recordWakeRefusal } from './wakeAttempts';
import { claimPendingCommandForDelivery, releaseClaimedCommandDelivery } from './commandDispatch';
import { dispatchWake } from './wakeOnLan';
import { isConnectedHere, isOnline, otherSocketOwnersKnown, sendIfConnected } from './agentRouting';
import { deviceStatusEnum } from '../db/schema/devices';

function chain(rows: unknown[]) {
  const result = Object.assign(Promise.resolve(rows), {
    limit: async () => rows,
    groupBy: () => ({ orderBy: () => ({ limit: async () => rows }) }),
    orderBy: () => Object.assign(Promise.resolve(rows), { limit: async () => rows }),
  });
  return { from: () => ({ where: () => result }) };
}

function seedWake(status: string, network: unknown[] = [], history: unknown[] = [], lastSeenAt: Date | null = new Date()) {
  selectMock
    .mockReturnValueOnce(chain([{ id: 'target', orgId: 'org', siteId: 'site', hostname: 'target', status, lastSeenAt }]))
    .mockReturnValueOnce(chain(network))
    .mockReturnValueOnce(chain(history))
    .mockReturnValueOnce(chain([{ ip: '192.0.2.20', mask: '255.255.255.0', lastSeen: new Date() }]))
    .mockReturnValueOnce(chain([{ id: 'relay', agentId: 'relay-agent', hostname: 'relay', siteId: 'site', status: 'online' }]));
}

const avail = (over: Partial<WakeAvailability> = {}): WakeAvailability =>
  ({ show: true, mode: 'none', state: 'no_data', testWakeAllowed: false, flaggedTimeouts: false, ...over });
const networkMac = { mac: 'AA:BB:CC:DD:EE:01', isPrimary: true, updatedAt: new Date() };
const wake = async () => {
  const prepared = await dispatchWake('target', 'user', { relayDeviceIdOverride: 'relay' });
  return prepared.ok ? prepared.deliver() : prepared;
};

describe('dispatchWake target eligibility and MAC ordering', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    vi.mocked(resolveWakeAvailability).mockReset();
    vi.mocked(resolveWakeAvailability).mockResolvedValue(new Map([['target', avail()]]));
    updateMock.mockReturnValue({ set: () => ({ where: async () => {} }) });
    insertMock.mockReturnValue({ values: () => Object.assign(Promise.resolve(), {
      returning: async () => [{ id: 'command' }],
    }) });
  });

  it('returns TARGET_ONLINE and sends nothing when target status is online', async () => {
    seedWake('online', [networkMac]);
    expect(await wake()).toMatchObject({ ok: false, code: 'TARGET_ONLINE' });
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(insertMock).not.toHaveBeenCalled();
    expect(sendIfConnected).not.toHaveBeenCalled();
  });

  it.each([119_999, 120_000, 120_001, null])('only refuses a recent online target (age %s)', async age => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-31T12:00:00Z'));
    seedWake('online', [networkMac], [], age === null ? null : new Date(Date.now() - age));
    const recent = age !== null && age <= 120_000;
    expect(await wake()).toMatchObject(recent ? { ok: false, code: 'TARGET_ONLINE' } : { ok: true });
    expect(sendIfConnected).toHaveBeenCalledTimes(recent ? 0 : 1);
  });

  it('keeps all live MACs even when there are more than eight', async () => {
    const live = Array.from({ length: 10 }, (_, i) => ({ ...networkMac, mac: `aa:bb:cc:dd:ee:${i.toString(16).padStart(2, '0')}` }));
    seedWake('offline', live);
    expect(await wake()).toMatchObject({ ok: true, macs: live.map(row => row.mac) });
  });

  it.each([false, true])('preserves an existing attempt on failed WebSocket send (joined %s)', async joined => {
    seedWake('offline', [networkMac]);
    vi.mocked(openOrJoinWakeAttempt).mockResolvedValueOnce({ attemptId: 'attempt', joined });
    vi.mocked(sendIfConnected).mockResolvedValueOnce('not_delivered');
    expect(await wake()).toMatchObject({ ok: false, code: 'WS_SEND_FAILED' });
    expect(applyWakeRelayResult).toHaveBeenCalledTimes(joined ? 0 : 1);
  });

  // #13656 W2b: every send outcome. With one API process, not connected and
  // not delivered are main's one answer (attempt send_failed, claim released).
  // `uncertain` (a relay to another API process that could not confirm the
  // write) is a sent-shaped answer that says so: the attempt stays pending and
  // the claim is kept, for the relay's result or the attempt sweep to settle.
  const OFFLINE = { ok: false, code: 'WS_SEND_FAILED', message: 'Relay agent went offline before the command could be sent. Try again.' };
  it.each([
    ['delivered', { ok: true }, 0, 0],
    ['not_connected', OFFLINE, 1, 1],
    ['not_delivered', OFFLINE, 1, 1],
  ] as const)('one API process: send %s → its result, attempt and claim', async (outcome, result, attemptFailed, claimReleased) => {
    seedWake('offline', [networkMac]);
    vi.mocked(sendIfConnected).mockResolvedValueOnce(outcome);
    const answered = await wake();
    expect(answered).toMatchObject(result);
    expect(answered).not.toHaveProperty('delivery');
    expect(applyWakeRelayResult).toHaveBeenCalledTimes(attemptFailed);
    // Its own command (still claimed) is not one that keeps the attempt open (#14332 item 2).
    if (attemptFailed) expect(applyWakeRelayResult).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', false, expect.any(String));
    expect(releaseClaimedCommandDelivery).toHaveBeenCalledTimes(claimReleased);
  });

  describe('another API process known', () => {
    beforeEach(() => { vi.mocked(otherSocketOwnersKnown).mockReturnValue(true); });
    afterEach(() => { vi.mocked(otherSocketOwnersKnown).mockReturnValue(false); });

    it('send uncertain → the sent answer marked unconfirmed, with the attempt id; attempt open, claim kept', async () => {
      seedWake('offline', [networkMac]);
      vi.mocked(sendIfConnected).mockResolvedValueOnce('uncertain');
      expect(await wake()).toMatchObject({
        ok: true, delivery: 'unconfirmed', commandId: 'command', wakeAttemptId: '11111111-1111-4111-8111-111111111111',
      });
      expect(applyWakeRelayResult).not.toHaveBeenCalled();
      expect(releaseClaimedCommandDelivery).not.toHaveBeenCalled();
    });

    // A command that can still be delivered by a heartbeat never sits behind a
    // terminal attempt: a later relay result only moves a pending one.
    it.each(['not_connected', 'not_delivered'] as const)('send %s → the claim is released for the heartbeat and the attempt stays open', async outcome => {
      seedWake('offline', [networkMac]);
      vi.mocked(sendIfConnected).mockResolvedValueOnce(outcome);
      expect(await wake()).toMatchObject({ ok: false, code: 'WS_SEND_FAILED', message: expect.stringContaining('next check-in') });
      expect(releaseClaimedCommandDelivery).toHaveBeenCalledTimes(1);
      expect(applyWakeRelayResult).not.toHaveBeenCalled();
    });
  });

  // `held` leaves the row for the next heartbeat claim, `not_claimable` can be
  // a heartbeat that already claimed it: neither ends delivery. With one API
  // process main's answer stands.
  it.each([
    ['held', false, 1], ['not_claimable', false, 1], ['held', true, 0], ['not_claimable', true, 0],
  ] as const)('a push claim answered %s (another API process known: %s) closes the attempt %d time(s)', async (status, others, closed) => {
    seedWake('offline', [networkMac]);
    vi.mocked(otherSocketOwnersKnown).mockReturnValue(others);
    vi.mocked(claimPendingCommandForDelivery).mockResolvedValueOnce({ status, id: 'command', reason: 'claim_lock_conflict' } as never);
    try {
      expect(await wake()).toMatchObject({ ok: false, code: 'WS_SEND_FAILED' });
      expect(applyWakeRelayResult).toHaveBeenCalledTimes(closed);
      expect(sendIfConnected).not.toHaveBeenCalled();
    } finally {
      vi.mocked(otherSocketOwnersKnown).mockReturnValue(false);
    }
  });

  it('a cancelled command closes the attempt with another API process known too: it is never delivered', async () => {
    seedWake('offline', [networkMac]);
    vi.mocked(otherSocketOwnersKnown).mockReturnValue(true);
    vi.mocked(claimPendingCommandForDelivery).mockResolvedValueOnce({ status: 'cancelled', id: 'command', reason: 'requester_inactive' });
    try {
      expect(await wake()).toMatchObject({ ok: false, code: 'COMMAND_CANCELLED' });
      expect(applyWakeRelayResult).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(otherSocketOwnersKnown).mockReturnValue(false);
    }
  });

  // Relay selection over two candidate subnets, in priority order.
  describe('relay selection across candidate subnets', () => {
    const FIRST = '192.0.2'; // the preferred subnet
    const SECOND = '198.51.100';
    const peer = (id: string, net: string, lastSeen = new Date()) =>
      ({ deviceId: id, agentId: `${id}-agent`, hostname: id, ip: `${net}.9`, mask: '255.255.255.0', lastSeen });
    const joined = (rows: unknown[]) => ({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: async () => rows }) }) }) });

    async function select(peers: unknown[], here: string[], others: boolean, connectedHere?: (id: string) => boolean) {
      selectMock
        .mockReturnValueOnce(chain([{ id: 'target', orgId: 'org', siteId: 'site', hostname: 'target', status: 'offline', lastSeenAt: null }]))
        .mockReturnValueOnce(chain([networkMac]))
        .mockReturnValueOnce(chain([]))
        .mockReturnValueOnce(chain([FIRST, SECOND].map(net => ({ ip: `${net}.20`, mask: '255.255.255.0', lastSeen: new Date() }))))
        .mockReturnValue(joined(peers));
      vi.mocked(isOnline).mockImplementation(async id => here.includes(id));
      vi.mocked(isConnectedHere).mockImplementation(connectedHere ?? (id => here.includes(id)));
      vi.mocked(otherSocketOwnersKnown).mockReturnValue(others);
      return dispatchWake('target', 'user');
    }
    afterEach(() => {
      vi.mocked(isOnline).mockImplementation(async () => true);
      vi.mocked(isConnectedHere).mockImplementation(() => true);
      vi.mocked(otherSocketOwnersKnown).mockReturnValue(false);
    });

    it.each([false, true])('a relay connected here on a later subnet wins over one only online in the database on the first (another process known: %s)', async others => {
      const result = await select([peer('db-online', FIRST), peer('connected', SECOND)], ['connected-agent'], others);
      expect(result).toMatchObject({ ok: true, relayDeviceId: 'connected', network: '198.51.100.0', broadcast: '198.51.100.255' });
    });

    it('with none connected here, the first subnet\'s online device stands in, only with another API process known', async () => {
      const peers = [peer('later', SECOND), peer('first', FIRST)];
      expect(await select(peers, [], true)).toMatchObject({ ok: true, relayDeviceId: 'first', network: '192.0.2.0' });
      selectMock.mockReset();
      expect(await select(peers, [], false)).toMatchObject({ ok: false, code: 'NO_RELAY' });
    });

    // #14332 item 4: the scan reads this process's socket map in one tick, as
    // main did, never yielding between candidates (inside the caller's
    // transaction `isOnline` answered from the same map, a tick later each).
    it.each([false, true])('reads this process\'s sockets synchronously, with no await per candidate (another process known: %s)', async others => {
      // A microtask queued at the first check runs at the first yield: any
      // candidate checked after it was checked in a later tick.
      let yielded = false;
      let armed = false;
      const checkedAfterAYield: string[] = [];
      const connectedHere = (id: string) => {
        if (!armed) { armed = true; queueMicrotask(() => { yielded = true; }); }
        if (yielded) checkedAfterAYield.push(id);
        return id === 'c-agent';
      };
      // Three candidates on the first subnet, none connected here; one connected on the second.
      const result = await select([peer('a', FIRST), peer('b', FIRST), peer('d', FIRST), peer('c', SECOND)], [], others, connectedHere);
      expect(result).toMatchObject({ ok: true, relayDeviceId: 'c' });
      // The second subnet's scan follows its own query, a yield; within each subnet, none.
      expect(checkedAfterAYield).toEqual(['c-agent']);
      expect(isOnline).not.toHaveBeenCalled();
    });

    it('with one API process the choice is main\'s: first subnet with a connected relay, newest address there', async () => {
      const result = await select([
        peer('older', FIRST, new Date(1_000)), peer('newer', FIRST, new Date(2_000)), peer('not-connected', FIRST), peer('second', SECOND),
      ], ['older-agent', 'newer-agent', 'second-agent'], false);
      expect(result).toMatchObject({ ok: true, relayDeviceId: 'newer', network: '192.0.2.0' });
    });
  });

  // The integration suite (wakeOnLanMacTargeting) has the outcomes on real Postgres.
  it('leaves VPN tunnels out of every address it reads: target IPv4, target IPv6, relays', async () => {
    const conditions: string[] = [];
    const reads = (rows: unknown[]) => {
      const where = (condition: SQL) => {
        const { sql, params } = new PgDialect().sqlToQuery(condition);
        conditions.push(`${sql} ${JSON.stringify(params)}`);
        return Object.assign(Promise.resolve(rows), { limit: async () => rows, orderBy: async () => rows });
      };
      return { from: () => ({ where, innerJoin: () => ({ where }) }) };
    };
    const target = [{ id: 'target', orgId: 'org', siteId: 'site', hostname: 'target', status: 'offline', lastSeenAt: null }];
    const seed = () => selectMock
      .mockReturnValueOnce(chain(target)).mockReturnValueOnce(chain([networkMac])).mockReturnValueOnce(chain([]));

    seed().mockReturnValue(reads([])); // no IPv4 row, so the IPv6 read follows
    expect(await dispatchWake('target', 'user')).toMatchObject({ ok: false, code: 'NO_SUBNET' });
    selectMock.mockReset();
    seed().mockReturnValueOnce(chain([{ ip: '192.0.2.20', mask: '255.255.255.0', lastSeen: new Date() }])).mockReturnValue(reads([]));
    expect(await dispatchWake('target', 'user')).toMatchObject({ ok: false, code: 'NO_RELAY' });

    expect(conditions).toHaveLength(3);
    for (const condition of conditions) {
      expect(condition).toMatch(/"assignment_type" <> \$\d+.*"vpn"/);
    }
  });

  // Selection runs inside the caller's transaction, so it sees this process's
  // sockets only (no Redis, #1105). With one API process that is main's
  // answer; with another known, an online relay not connected here stands in
  // and delivery, after commit, reaches it through routing.
  it.each([
    ['one API process', false, { ok: false, code: 'RELAY_OVERRIDE_INVALID' }],
    ['another API process known', true, { ok: true }],
  ] as const)('an override relay not connected here: %s', async (_label, others, expected) => {
    seedWake('offline', [networkMac]);
    vi.mocked(isOnline).mockResolvedValue(false);
    vi.mocked(isConnectedHere).mockReturnValue(false);
    vi.mocked(otherSocketOwnersKnown).mockReturnValue(others);
    try {
      expect(await wake()).toMatchObject(expected);
      expect(sendIfConnected).toHaveBeenCalledTimes(others ? 1 : 0);
    } finally {
      vi.mocked(isOnline).mockResolvedValue(true);
      vi.mocked(isConnectedHere).mockReturnValue(true);
      vi.mocked(otherSocketOwnersKnown).mockReturnValue(false);
    }
  });

  it.each([false, true])('preserves an existing attempt on command cancellation (joined %s)', async joined => {
    seedWake('offline', [networkMac]);
    vi.mocked(openOrJoinWakeAttempt).mockResolvedValueOnce({ attemptId: 'attempt', joined });
    vi.mocked(claimPendingCommandForDelivery).mockResolvedValueOnce({ status: 'cancelled', id: 'command', reason: 'requester_inactive' });
    expect(await wake()).toMatchObject({ ok: false, code: 'COMMAND_CANCELLED' });
    expect(applyWakeRelayResult).toHaveBeenCalledTimes(joined ? 0 : 1);
  });

  it('reports a queued wake and leaves the attempt open when the claim throws', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      seedWake('offline', [networkMac]);
      vi.mocked(claimPendingCommandForDelivery).mockRejectedValueOnce(new Error('db down'));
      expect(await wake()).toMatchObject({ ok: false, code: 'WS_SEND_FAILED', message: expect.stringContaining('next check-in') });
      expect(applyWakeRelayResult).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('does not claim or send until the caller runs deliver', async () => {
    seedWake('offline', [networkMac]);
    const result = await dispatchWake('target', 'user', { relayDeviceIdOverride: 'relay' });
    expect(result.ok).toBe(true);
    expect(claimPendingCommandForDelivery).not.toHaveBeenCalled();
    expect(sendIfConnected).not.toHaveBeenCalled();
    if (!result.ok) throw new Error('Expected prepared wake');
    expect(await result.deliver()).toMatchObject({ ok: true, commandId: 'command' });
    expect(sendIfConnected).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('records the command reference only for the first send (joined %s)', async joined => {
    seedWake('offline', [networkMac]);
    vi.mocked(openOrJoinWakeAttempt).mockResolvedValueOnce({ attemptId: 'attempt', joined });
    const set = vi.fn(() => ({ where: async () => {} }));
    updateMock.mockReturnValue({ set });
    expect(await wake()).toMatchObject({ ok: true });
    expect(set).toHaveBeenCalledTimes(joined ? 0 : 1);
    if (!joined) expect(set).toHaveBeenCalledWith({ deviceCommandId: 'command' });
  });

  it.each(deviceStatusEnum.enumValues.filter(status => status !== 'online'))('still sends for status %s', async status => {
    seedWake(status, [networkMac]);
    expect(await wake()).toMatchObject({ ok: true, macs: [networkMac.mac] });
    expect(sendIfConnected).toHaveBeenCalledTimes(1);
  });

  it('keeps primary then newest network MACs and skips rivals for network-only history', async () => {
    const older = { mac: 'aa:bb:cc:dd:ee:02', isPrimary: false, updatedAt: new Date(1) };
    const newer = { mac: 'aa:bb:cc:dd:ee:03', isPrimary: false, updatedAt: new Date(2) };
    seedWake('offline', [older, newer, networkMac], [{ mac: networkMac.mac.toLowerCase(), lastSeen: new Date() }]);
    expect(await wake()).toMatchObject({ ok: true, macs: [networkMac.mac, newer.mac, older.mac] });
    expect(selectMock).toHaveBeenCalledTimes(5);
  });
});

describe('dispatchWake Wake-on-LAN policy gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    vi.mocked(resolveWakeAvailability).mockReset();
    updateMock.mockReturnValue({ set: () => ({ where: async () => {} }) });
    insertMock.mockReturnValue({ values: () => Object.assign(Promise.resolve(), {
      returning: async () => [{ id: 'command' }],
    }) });
  });
  const hidden = avail({ show: false, mode: 'verified', state: 'not_configured' });
  const resolveTo = (a: WakeAvailability) =>
    vi.mocked(resolveWakeAvailability).mockResolvedValue(new Map([['target', a]]));

  it('refuses WAKE_NOT_READY under verified when the device is not ready, and records the refusal', async () => {
    resolveTo(hidden);
    seedWake('offline', [networkMac]);
    expect(await wake()).toMatchObject({ ok: false, code: 'WAKE_NOT_READY' });
    expect(recordWakeRefusal).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'target', code: 'WAKE_NOT_READY' }));
    expect(sendIfConnected).not.toHaveBeenCalled();
    // Only the target read ran: no MAC/subnet/relay work.
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('returns WAKE_LOOKUP_FAILED without recording when the availability lookup failed', async () => {
    vi.mocked(resolveWakeAvailability).mockResolvedValue(new Map([['target', WAKE_LOOKUP_FAILED_AVAILABILITY]]));
    seedWake('offline', [networkMac]);
    expect(await wake()).toMatchObject({ ok: false, code: 'WAKE_LOOKUP_FAILED' });
    expect(recordWakeRefusal).not.toHaveBeenCalled();
    expect(sendIfConnected).not.toHaveBeenCalled();
  });

  it('fails closed when the device is missing from the availability map', async () => {
    vi.mocked(resolveWakeAvailability).mockResolvedValue(new Map());
    seedWake('offline', [networkMac]);
    expect(await wake()).toMatchObject({ ok: false, code: 'WAKE_LOOKUP_FAILED' });
  });

  it('testWake bypasses the gate only when testWakeAllowed', async () => {
    resolveTo(avail({ show: false, mode: 'verified', state: 'unproven', testWakeAllowed: true }));
    seedWake('offline', [networkMac]);
    const prepared = await dispatchWake('target', 'user', { relayDeviceIdOverride: 'relay', testWake: true });
    expect(prepared.ok).toBe(true);

    resolveTo(hidden);
    seedWake('offline', [networkMac]);
    expect(await dispatchWake('target', 'user', { relayDeviceIdOverride: 'relay', testWake: true }))
      .toMatchObject({ ok: false, code: 'WAKE_NOT_READY' });
  });

  it('does not honour testWake without the flag even when testWakeAllowed', async () => {
    resolveTo(avail({ show: false, mode: 'verified', state: 'unproven', testWakeAllowed: true }));
    seedWake('offline', [networkMac]);
    expect(await wake()).toMatchObject({ ok: false, code: 'WAKE_NOT_READY' });
  });

  it('dispatches with no policy (mode none) and under always', async () => {
    for (const a of [avail(), avail({ mode: 'always', state: 'not_configured' })]) {
      resolveTo(a);
      seedWake('offline', [networkMac]);
      expect(await wake()).toMatchObject({ ok: true });
    }
  });

  it('uses pre-resolved availability without a lookup (bulk)', async () => {
    seedWake('offline', [networkMac]);
    const result = await dispatchWake('target', 'user', { relayDeviceIdOverride: 'relay', availability: hidden });
    expect(result).toMatchObject({ ok: false, code: 'WAKE_NOT_READY' });
    expect(resolveWakeAvailability).not.toHaveBeenCalled();
  });
});

describe('isWakeableMac', () => {
  it.each(['aa:bb:cc:dd:ee:ff', 'aa-bb-cc-dd-ee-ff', 'AABB.CCDD.EEFF', ' \taa:bb:cc:dd:ee:ff\n'])('accepts %s', mac => {
    expect(isWakeableMac(mac)).toBe(true);
  });
  it.each(['aa:bb:cc:dd:ee:ff:00:11', 'garbage text', '', '00:00:00:00:00:00',
    'ff:ff:ff:ff:ff:ff', '01:00:5e:00:00:01', 'aabbccddeeff', 'aa:bb-cc:dd:ee:ff',
    'aa:bb:cc:dd:ee:f', '0000.0000.0000', '0100.5e00.0001'])('rejects %s', mac => {
    expect(isWakeableMac(mac)).toBe(false);
  });
});
