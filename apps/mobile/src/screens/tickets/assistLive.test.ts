import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as Presence from '../../services/assistPresence';
import { createLiveSession, liveBarCopy, type LiveState } from './assistLive';

const claim = { ok: true, claimId: 'c1', liveName: 'Dana', previousName: null, expiresInMs: 45000 } as const;
const live = { kind: 'live', claimId: 'c1' };
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

function setup() {
  const api = {
    joinPresence: vi.fn<typeof Presence.joinPresence>().mockResolvedValue(claim),
    renewPresence: vi.fn<typeof Presence.renewPresence>().mockResolvedValue(claim),
    leavePresence: vi.fn<typeof Presence.leavePresence>().mockResolvedValue(undefined),
  };
  const onRefresh = vi.fn();
  const onChange = vi.fn();
  const now = vi.fn(() => Date.now());
  const session = createLiveSession({ api, ticketId: 't1', setTimeout, clearTimeout, now, onChange, onRefresh });
  return { session, api, onRefresh, onChange, now };
}

function pending() {
  let resolve!: (result: Presence.PresenceResult) => void;
  const promise = new Promise<Presence.PresenceResult>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('never joins on creation and ignores background when idle', async () => {
  const { session, api, onRefresh } = setup();
  await session.onBackground();
  await advance(60000);
  expect(session.state).toEqual({ kind: 'idle' });
  expect(api.joinPresence).not.toHaveBeenCalled();
  expect(api.leavePresence).not.toHaveBeenCalled();
  expect(onRefresh).not.toHaveBeenCalled();
});

it('heartbeats with the claim and waits for settlement before scheduling again', async () => {
  const { session, api } = setup();
  const renew = pending();
  api.renewPresence.mockReturnValueOnce(renew.promise);
  const joining = session.join();
  expect(session.state).toEqual({ kind: 'joining' });
  await session.join();
  await joining;
  await session.join();
  expect(api.joinPresence).toHaveBeenCalledTimes(1);
  expect(session.state).toEqual(live);
  await advance(19999);
  expect(api.renewPresence).not.toHaveBeenCalled();
  await advance(1);
  expect(api.renewPresence).toHaveBeenCalledWith('t1', 'c1');
  await advance(21000);
  expect(api.renewPresence).toHaveBeenCalledTimes(1);
  renew.resolve(claim);
  await advance(19999);
  expect(api.renewPresence).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(api.renewPresence).toHaveBeenCalledTimes(2);
});

it('refreshes every three seconds only while live', async () => {
  const { session, api, onRefresh } = setup();
  await session.join();
  await advance(2999);
  expect(onRefresh).not.toHaveBeenCalled();
  await advance(3001);
  expect(onRefresh).toHaveBeenCalledTimes(2);
  await session.leave();
  expect(api.leavePresence).toHaveBeenCalledWith('t1', 'c1');
  expect(session.state).toEqual({ kind: 'ended', reason: 'left' });
  await advance(60000);
  expect(onRefresh).toHaveBeenCalledTimes(2);
  expect(api.renewPresence).not.toHaveBeenCalled();
});

it('background releases once and ends even on failure', async () => {
  const { session, api } = setup();
  await session.join();
  api.leavePresence.mockRejectedValueOnce(new Error('offline'));
  await session.onBackground();
  await session.onBackground();
  expect(api.leavePresence).toHaveBeenCalledExactlyOnceWith('t1', 'c1');
  expect(session.state).toEqual({ kind: 'ended', reason: 'away' });
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ['presence_moved', { reason: 'moved' }],
  ['presence_taken', { reason: 'taken', name: 'Alex' }],
  ['ticket_closed', { reason: 'closed' }],
] as const)('ends immediately without releasing on %s', async (code, ended) => {
  const { session, api } = setup();
  api.renewPresence.mockResolvedValueOnce({ ok: false, code, liveName: 'Alex' });
  await session.join();
  await advance(20000);
  expect(session.state).toEqual({ kind: 'ended', ...ended });
  expect(api.leavePresence).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['error', 'unavailable'] as const)('retries %s until exactly 45s since last success', async code => {
  const { session, api } = setup();
  await session.join();
  await advance(20000);
  api.renewPresence.mockResolvedValue({ ok: false, code });
  await advance(44999);
  expect(api.renewPresence).toHaveBeenCalledTimes(3);
  expect(session.state).toEqual(live);
  await advance(1);
  expect(session.state).toEqual({ kind: 'ended', reason: 'unavailable' });
  expect(vi.getTimerCount()).toBe(0);
});

it('checks injected time when a heartbeat is delayed', async () => {
  const { session, now } = setup();
  await session.join();
  now.mockReturnValue(Date.now() + 45000);
  await advance(20000);
  expect(session.state).toEqual({ kind: 'ended', reason: 'unavailable' });
});

it.each(['leave', 'onBackground'] as const)('releases a late join after %s', async action => {
  const { session, api } = setup();
  const join = pending();
  api.joinPresence.mockReturnValueOnce(join.promise);
  const joining = session.join();
  await session[action]();
  const reason = action === 'leave' ? 'left' : 'away';
  expect(session.state).toEqual({ kind: 'ended', reason });
  expect(api.leavePresence).not.toHaveBeenCalled();
  join.resolve(claim);
  await joining;
  expect(api.leavePresence).toHaveBeenCalledWith('t1', 'c1');
  expect(session.state).toEqual({ kind: 'ended', reason });
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['join', 'renew'])('ignores late %s after dispose', async operation => {
  const { session, api, onChange } = setup();
  const request = pending();
  if (operation === 'join') api.joinPresence.mockReturnValueOnce(request.promise);
  else api.renewPresence.mockReturnValueOnce(request.promise);
  const joining = session.join();
  if (operation === 'renew') await advance(20000);
  session.dispose();
  expect(vi.getTimerCount()).toBe(0);
  onChange.mockClear();
  request.resolve(operation === 'join' ? claim : { ok: false, code: 'ticket_closed' });
  await joining;
  await advance(60000);
  expect(onChange).not.toHaveBeenCalled();
  // A claim granted after dispose is handed back; a disposed live claim is not touched by a late renew.
  if (operation === 'join') expect(api.leavePresence).toHaveBeenCalledWith('t1', 'c1');
  else expect(api.leavePresence).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('uses explicit takeover and switch and a plain join to continue', async () => {
  const { session, api } = setup();
  api.joinPresence.mockResolvedValueOnce({ ok: false, code: 'presence_held', liveName: 'Sam' })
    .mockResolvedValueOnce(claim)
    .mockResolvedValueOnce({ ok: false, code: 'live_elsewhere', ticketId: 't2', ticketNumber: 'T-1001' });
  await session.join();
  expect(session.state).toEqual({ kind: 'held', name: 'Sam', self: false });
  await session.takeOver();
  expect(session.state).toEqual(live);
  await session.leave();
  await session.join();
  expect(session.state).toEqual({ kind: 'elsewhere', ticketId: 't2', ticketNumber: 'T-1001' });
  await session.switchHere();
  await session.leave();
  await session.continueHere();
  expect(api.joinPresence.mock.calls).toEqual([['t1'], ['t1', { takeover: true }], ['t1'], ['t1', { switchTicket: true }], ['t1']]);
});

it.each(['ticket_closed', 'error', 'unavailable', 'not_assist_ticket'] as const)('handles join %s', async code => {
  const { session, api } = setup();
  api.joinPresence.mockResolvedValueOnce({ ok: false, code });
  await session.join();
  expect(session.state).toEqual({ kind: 'ended', reason: code === 'ticket_closed' ? 'closed' : 'unavailable' });
});

const sam = { name: 'Sam', self: false };
const self = { name: 'Dana', self: true };
const cases: [LiveState, typeof sam | null, string, string | null, string | null][] = [
  [{ kind: 'idle' }, null, '', 'join', 'Join live'],
  [{ kind: 'idle' }, self, 'You are live on another device', 'continue_here', 'Continue live here'],
  [{ kind: 'idle' }, sam, 'Sam is live', 'take_over', 'Take over live'],
  [{ kind: 'held', ...sam }, null, 'Sam is live', 'take_over', 'Take over live'],
  [{ kind: 'held', ...self }, null, 'You are live on another device', 'continue_here', 'Continue live here'],
  [{ kind: 'joining' }, sam, 'Joining live', null, null],
  [{ kind: 'live', claimId: 'c1' }, sam, 'Live', 'leave', 'Leave live'],
  [{ kind: 'elsewhere', ticketId: 't2', ticketNumber: 'T-1001' }, null, 'You are live on T-1001', 'switch', 'Continue live here'],
  [{ kind: 'elsewhere', ticketId: null, ticketNumber: null }, null, 'You are live on another ticket', 'switch', 'Continue live here'],
  [{ kind: 'ended', reason: 'away' }, null, 'You left live when the app went to the background', 'join', 'Join live'],
  [{ kind: 'ended', reason: 'moved' }, null, 'Live moved to another device', 'continue_here', 'Continue live here'],
  [{ kind: 'ended', reason: 'taken', name: 'Alex' }, null, 'Alex took over live', 'take_over', 'Take over live'],
  [{ kind: 'ended', reason: 'closed' }, null, 'This ticket is closed', null, null],
  [{ kind: 'ended', reason: 'unavailable' }, null, 'Live is unavailable right now', 'join', 'Join live'],
  [{ kind: 'ended', reason: 'left' }, sam, '', 'join', 'Join live'],
];
it.each(cases)('renders %j with holder %j', (state, holder, line, action, actionLabel) => {
  expect(liveBarCopy(state, holder)).toEqual({ line, action, actionLabel });
});

it('expires a stalled renewal and ignores a success after expiry', async () => {
  const { session, api } = setup();
  const renew = pending();
  api.renewPresence.mockReturnValueOnce(renew.promise);
  await session.join();
  await advance(45000);
  expect(session.state).toEqual({ kind: 'ended', reason: 'unavailable' });
  renew.resolve(claim);
  await advance(20000);
  expect(api.renewPresence).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores a previous claim’s renew after leaving and rejoining', async () => {
  const { session, api } = setup();
  const renew = pending();
  api.renewPresence.mockReturnValueOnce(renew.promise);
  await session.join();
  await advance(20000);
  await session.leave();
  api.joinPresence.mockResolvedValueOnce({ ...claim, claimId: 'c2' });
  await session.join();
  renew.resolve({ ok: false, code: 'presence_moved' });
  await advance(20000);
  expect(session.state).toEqual({ kind: 'live', claimId: 'c2' });
  expect(api.renewPresence).toHaveBeenLastCalledWith('t1', 'c2');
});

it('keeps an explicit takeover when the server also requires a switch', async () => {
  const { session, api } = setup();
  api.joinPresence.mockResolvedValueOnce({ ok: false, code: 'presence_held', liveName: 'Sam' })
    .mockResolvedValueOnce({ ok: false, code: 'live_elsewhere', ticketId: 't2', ticketNumber: 'T-1001' });
  await session.join();
  await session.takeOver();
  expect(session.state).toEqual({ kind: 'elsewhere', ticketId: 't2', ticketNumber: 'T-1001' });
  expect(api.leavePresence).not.toHaveBeenCalled();
  await session.switchHere();
  expect(api.joinPresence).toHaveBeenLastCalledWith('t1', { takeover: true, switchTicket: true });
  expect(session.state).toEqual(live);
});

it('keeps renewing when visible again after 24,999 ms', async () => {
  const { session, api } = setup();
  await session.join();
  session.onHidden();
  await advance(24_999);
  session.onVisible();
  await advance(15_001);
  expect(session.state).toEqual(live);
  expect(api.renewPresence).toHaveBeenCalledTimes(2);
  expect(api.leavePresence).not.toHaveBeenCalled();
});

it('releases once at 25,000 ms from the first blur and stops all timers', async () => {
  const { session, api } = setup();
  await session.join();
  session.onHidden();
  await advance(10_000);
  session.onHidden();
  await advance(14_999);
  expect(api.leavePresence).not.toHaveBeenCalled();
  await advance(1);
  expect(api.leavePresence).toHaveBeenCalledExactlyOnceWith('t1', 'c1');
  expect(session.state).toEqual({ kind: 'ended', reason: 'away' });
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores blur while idle', async () => {
  const { session, api } = setup();
  session.onHidden();
  expect(vi.getTimerCount()).toBe(0);
  await advance(25_000);
  for (const call of Object.values(api)) expect(call).not.toHaveBeenCalled();
});

it.each(['live', 'joining'])('releases on unmount while %s without notifying after disposal', async phase => {
  const { session, api, onChange } = setup();
  const request = pending();
  if (phase === 'joining') api.joinPresence.mockReturnValueOnce(request.promise);
  const joining = session.join();
  if (phase === 'live') await joining;
  void session.leave();
  session.dispose();
  onChange.mockClear();
  if (phase === 'joining') request.resolve(claim);
  await joining;
  await advance(0);
  expect(api.leavePresence).toHaveBeenCalledExactlyOnceWith('t1', 'c1');
  expect(onChange).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('starts the hidden countdown when a join resolves while the screen is hidden', async () => {
  const { session, api } = setup();
  const join = pending();
  api.joinPresence.mockReturnValueOnce(join.promise);
  const joining = session.join();
  session.onHidden();
  join.resolve(claim);
  await joining;
  expect(session.state).toEqual(live);
  await advance(25000);
  expect(api.leavePresence).toHaveBeenCalledWith('t1', 'c1');
  expect(session.state).toEqual({ kind: 'ended', reason: 'away' });
  expect(vi.getTimerCount()).toBe(0);
});

it('does not start a countdown after the screen is visible again', async () => {
  const { session, api } = setup();
  session.onHidden();
  session.onVisible();
  await session.join();
  await advance(25000);
  expect(api.leavePresence).not.toHaveBeenCalled();
  expect(session.state).toEqual(live);
  session.dispose();
});
