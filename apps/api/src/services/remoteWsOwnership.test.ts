import type { WSContext } from 'hono/ws';
import { describe, expect, it, vi } from 'vitest';
import {
  bindRemoteConnection,
  expireExactRemoteConnectionForwarding,
  expireOpeningRemoteConnection,
  holdsRemoteConnection,
  installLocalRemoteConnection,
  ownsSafeRemoteConnection,
  pongOverdue,
  remoteCheckTick,
  removeExactLocalRemoteConnection,
  renewExactRemoteConnectionLease,
  updateExactRemoteConnectionDeadline,
  type RemoteConnectionIdentity,
  type RemoteConnectionLease,
} from './remoteWsOwnership';
import type { RemoteWsSharedLeaseClaim } from './remoteWsSharedLease';

function claim(overrides: Partial<RemoteWsSharedLeaseClaim> = {}): RemoteWsSharedLeaseClaim {
  return {
    kind: 'terminal',
    sessionId: 'session-1',
    connectionId: '11111111-1111-4111-8111-111111111111',
    generation: 1,
    instanceId: '22222222-2222-4222-8222-222222222222',
    leaseToken: '33333333-3333-4333-8333-333333333333',
    ownerValue: 'opaque-owner',
    safeForwardingUntilMonotonicMs: 20_000,
    ...overrides,
  };
}

function identity(shared: RemoteWsSharedLeaseClaim): RemoteConnectionIdentity {
  return {
    connectionId: shared.connectionId,
    generation: shared.generation,
    instanceId: shared.instanceId,
    leaseToken: shared.leaseToken,
  };
}

function fakeWs(): WSContext {
  return { send: vi.fn(), close: vi.fn() } as unknown as WSContext;
}

describe('the ticks of a session\'s regular check', () => {
  function connected() {
    const sessions = new Map<string, RemoteConnectionLease>();
    const shared = claim();
    const ws = fakeWs();
    sessions.set(shared.sessionId, { ...shared, state: 'active', userWs: ws });
    const tick = (now: number, who = identity(shared), socket = ws) =>
      remoteCheckTick(sessions, shared.sessionId, who, socket, now);
    return { sessions, session: sessions.get(shared.sessionId)!, shared, ws, tick };
  }

  it('runs before the deadline, skips once without one, and reports the ownership lost at the second time in a row', () => {
    const { session, tick } = connected();
    expect(tick(19_999)).toBe('run');
    expect(tick(20_000)).toBe('skip');
    expect(tick(50_000)).toBe('lost');
    // A renewal that succeeds in between starts the count again.
    session.ticksWithoutDeadline = 0;
    expect(tick(20_000)).toBe('skip');
    session.safeForwardingUntilMonotonicMs = 60_000;
    expect(tick(50_000)).toBe('run');
    expect(tick(80_000)).toBe('skip');
  });

  it('is over for a socket that is gone, replaced or closing, and only then', () => {
    const { sessions, session, shared, ws, tick } = connected();
    expect(tick(0, identity(shared), fakeWs())).toBe('gone');
    expect(tick(0, { ...identity(shared), generation: 2 })).toBe('gone');
    expect(holdsRemoteConnection(sessions, shared.sessionId, identity(shared), ws)).toBe(true);
    session.state = 'closing';
    expect(tick(0)).toBe('gone');
    sessions.clear();
    expect(tick(0)).toBe('gone');
  });
});

describe('pongOverdue (30 s interval, 10 s timeout)', () => {
  const at = (session: { lastPongAt: number; lastPingAt?: number }, seconds: number) =>
    pongOverdue({ lastPongAt: session.lastPongAt * 1000, ...(session.lastPingAt === undefined ? {} : { lastPingAt: session.lastPingAt * 1000 }) }, seconds * 1000, 30_000, 10_000);

  it.each([
    ['a client that left its last ping unanswered', { lastPongAt: 0, lastPingAt: 30 }, 60, true],
    ['a client that answered the last ping before a tick that sent none', { lastPongAt: 30, lastPingAt: 30 }, 90, false],
    ['a client that was never pinged', { lastPongAt: 0 }, 60, false],
    ['a client that pings by itself and answers nothing', { lastPongAt: 59, lastPingAt: 60 }, 90, false],
    ['a ping that went out just now', { lastPongAt: 0, lastPingAt: 55 }, 60, false],
  ])('%s', (_label, session, seconds, expected) => {
    expect(at(session, seconds)).toBe(expected);
  });
});

describe('remote websocket local ownership', () => {
  it('installs only a Redis-issued claim and never replaces an existing local owner', () => {
    const sessions = new Map<string, RemoteConnectionLease>();
    const first = claim();

    expect(
      installLocalRemoteConnection(sessions, first.sessionId, first, (shared) => ({
        ...shared,
        state: 'opening',
        userWs: null,
      })),
    ).toEqual({ ok: true });

    expect(
      installLocalRemoteConnection(
        sessions,
        first.sessionId,
        claim({ generation: 2, ownerValue: 'new-owner' }),
        (shared) => ({ ...shared, state: 'opening', userWs: null }),
      ),
    ).toEqual({ ok: false, reason: 'already_owned' });
    expect(sessions.get(first.sessionId)?.generation).toBe(1);
  });

  it('refuses to install a claim under a different session key', () => {
    const sessions = new Map<string, RemoteConnectionLease>();
    const shared = claim({ sessionId: 'session-a' });

    expect(
      installLocalRemoteConnection(sessions, 'session-b', shared, (value) => ({
        ...value,
        state: 'opening',
        userWs: null,
      })),
    ).toEqual({ ok: false, reason: 'already_owned' });
    expect(sessions.size).toBe(0);
  });

  it('binds only the matching identity and requires exact socket plus a live deadline', () => {
    const sessions = new Map<string, RemoteConnectionLease>();
    const shared = claim();
    const ws = fakeWs();
    const foreignWs = fakeWs();
    const expected = identity(shared);
    installLocalRemoteConnection(sessions, shared.sessionId, shared, (value) => ({
      ...value,
      state: 'opening',
      userWs: null,
    }));

    expect(bindRemoteConnection(sessions, shared.sessionId, { ...expected, generation: 2 }, ws)).toBe(false);
    expect(bindRemoteConnection(sessions, shared.sessionId, expected, ws)).toBe(true);
    expect(ownsSafeRemoteConnection(sessions, shared.sessionId, expected, foreignWs, 10_000)).toBe(false);
    expect(
      ownsSafeRemoteConnection(
        sessions,
        shared.sessionId,
        { ...expected, leaseToken: 'foreign-token' },
        ws,
        10_000,
      ),
    ).toBe(false);
    expect(ownsSafeRemoteConnection(sessions, shared.sessionId, expected, ws, 19_999)).toBe(true);
    expect(ownsSafeRemoteConnection(sessions, shared.sessionId, expected, ws, 20_000)).toBe(false);
  });

  it('updates or expires forwarding only for the exact identity', () => {
    const sessions = new Map<string, RemoteConnectionLease>();
    const shared = claim();
    const expected = identity(shared);
    installLocalRemoteConnection(sessions, shared.sessionId, shared, (value) => ({
      ...value,
      state: 'active',
      userWs: fakeWs(),
    }));

    expect(
      updateExactRemoteConnectionDeadline(
        sessions,
        shared.sessionId,
        { ...expected, connectionId: 'foreign' },
        40_000,
      ),
    ).toBe(false);
    expect(updateExactRemoteConnectionDeadline(sessions, shared.sessionId, expected, 40_000)).toBe(true);
    expect(sessions.get(shared.sessionId)?.safeForwardingUntilMonotonicMs).toBe(40_000);
    expect(
      expireExactRemoteConnectionForwarding(
        sessions,
        shared.sessionId,
        { ...expected, generation: 9 },
      ),
    ).toBe(false);
    expect(expireExactRemoteConnectionForwarding(sessions, shared.sessionId, expected)).toBe(true);
    expect(sessions.get(shared.sessionId)?.safeForwardingUntilMonotonicMs).toBe(0);
  });

  it('keeps the current deadline during a renewal, ends it on failure and moves it on success', async () => {
    const sessions = new Map<string, RemoteConnectionLease>();
    const shared = claim();
    const expected = identity(shared);
    const ws = fakeWs();
    installLocalRemoteConnection(sessions, shared.sessionId, shared, (value) => ({
      ...value,
      state: 'active',
      userWs: ws,
    }));

    let rejectRenewal!: (error: Error) => void;
    const failedRenewal = new Promise<RemoteWsSharedLeaseClaim>((_resolve, reject) => {
      rejectRenewal = reject;
    });
    const failed = renewExactRemoteConnectionLease(
      sessions,
      shared.sessionId,
      expected,
      ws,
      () => failedRenewal,
    );
    // A renewal in flight does not interrupt the session; the deadline of the
    // lease it already holds still ends it.
    expect(ownsSafeRemoteConnection(sessions, shared.sessionId, expected, ws, 19_999)).toBe(true);
    expect(ownsSafeRemoteConnection(sessions, shared.sessionId, expected, ws, 20_000)).toBe(false);
    rejectRenewal(new Error('redis unavailable'));
    await expect(failed).resolves.toBe(false);
    expect(sessions.get(shared.sessionId)?.safeForwardingUntilMonotonicMs).toBe(0);

    const renewed = { ...shared, safeForwardingUntilMonotonicMs: 45_000 };
    expect(
      await renewExactRemoteConnectionLease(
        sessions,
        shared.sessionId,
        expected,
        ws,
        async () => renewed,
      ),
    ).toBe(true);
    expect(sessions.get(shared.sessionId)?.safeForwardingUntilMonotonicMs).toBe(45_000);
  });

  it('ends forwarding when a renewal answers for another connection', async () => {
    const sessions = new Map<string, RemoteConnectionLease>();
    const shared = claim();
    const expected = identity(shared);
    const ws = fakeWs();
    installLocalRemoteConnection(sessions, shared.sessionId, shared, (value) => ({
      ...value,
      state: 'active',
      userWs: ws,
    }));

    expect(
      await renewExactRemoteConnectionLease(
        sessions,
        shared.sessionId,
        expected,
        ws,
        async () => ({ ...shared, generation: 9, safeForwardingUntilMonotonicMs: 45_000 }),
      ),
    ).toBe(false);
    expect(ownsSafeRemoteConnection(sessions, shared.sessionId, expected, ws, 10_000)).toBe(false);
  });

  it('a stale close cannot remove a newer generation', () => {
    const sessions = new Map<string, RemoteConnectionLease>();
    const newer = claim({ generation: 2, ownerValue: 'new-owner' });
    installLocalRemoteConnection(sessions, newer.sessionId, newer, (value) => ({
      ...value,
      state: 'active',
      userWs: fakeWs(),
    }));

    expect(
      removeExactLocalRemoteConnection(
        sessions,
        newer.sessionId,
        identity(claim({ generation: 1 })),
      ),
    ).toBe(false);
    expect(sessions.get(newer.sessionId)?.generation).toBe(2);
    expect(removeExactLocalRemoteConnection(sessions, newer.sessionId, identity(newer))).toBe(true);
  });

  it('opening expiry releases only the same still-unbound generation', async () => {
    const sessions = new Map<string, RemoteConnectionLease>();
    const opening = claim();
    const release = vi.fn(async () => true);
    installLocalRemoteConnection(sessions, opening.sessionId, opening, (value) => ({
      ...value,
      state: 'opening',
      userWs: null,
    }));

    expect(
      await expireOpeningRemoteConnection(
        sessions,
        opening.sessionId,
        identity(opening),
        release,
      ),
    ).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(sessions.has(opening.sessionId)).toBe(false);

    const replacement = claim({ generation: 2, ownerValue: 'replacement' });
    installLocalRemoteConnection(sessions, replacement.sessionId, replacement, (value) => ({
      ...value,
      state: 'opening',
      userWs: null,
    }));
    expect(
      await expireOpeningRemoteConnection(
        sessions,
        replacement.sessionId,
        identity(opening),
        release,
      ),
    ).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
    expect(sessions.get(replacement.sessionId)?.generation).toBe(2);
  });
});
