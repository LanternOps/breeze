import type { PresenceResult } from '../../services/assistPresence';

export const LIVE_HEARTBEAT_MS = 20_000;
export const LIVE_REFRESH_MS = 3_000;
export const LIVE_HIDDEN_MS = 25_000;
export const LIVE_TTL_MS = 45_000;

type Holder = { name: string; self: boolean };
export type LiveState =
  | { kind: 'idle' }
  | { kind: 'joining' }
  | { kind: 'live'; claimId: string }
  | ({ kind: 'held' } & Holder)
  | { kind: 'elsewhere'; ticketId: string | null; ticketNumber: string | null }
  | { kind: 'ended'; reason: 'left' | 'away' | 'moved' | 'taken' | 'closed' | 'unavailable'; name?: string };

interface LiveDeps {
  api: typeof import('../../services/assistPresence');
  ticketId: string;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  now: () => number;
  onChange: (state: LiveState) => void;
  onRefresh: () => void;
}

export function createLiveSession(deps: LiveDeps) {
  const { api, ticketId } = deps;
  let state: LiveState = { kind: 'idle' };
  let disposed = false;
  let leaving = false;
  let takeoverOnSwitch = false;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let hidden: ReturnType<typeof setTimeout> | undefined;
  // The screen can be hidden before a join resolves; live then starts its hidden countdown at once.
  let screenHidden = false;

  function clearHidden() {
    deps.clearTimeout(hidden);
    hidden = undefined;
  }

  function armHidden() {
    if (!screenHidden || state.kind !== 'live' || !isCurrent(state) || hidden !== undefined) return;
    hidden = deps.setTimeout(() => { void leave('away'); }, LIVE_HIDDEN_MS);
  }

  function stopTimers() {
    clearHidden();
    deps.clearTimeout(heartbeat);
    deps.clearTimeout(refresh);
    deps.clearTimeout(expiry);
  }

  // A new join or live state owns its own requests, even on the same ticket.
  function isCurrent(owner: LiveState) {
    return !disposed && !leaving && state === owner;
  }

  function change(next: LiveState) {
    if (disposed) return;
    state = next;
    deps.onChange(state);
  }

  async function release(claimId: string) {
    try {
      await api.leavePresence(ticketId, claimId);
    } catch {
      // Offline claims expire on the server once heartbeats stop.
    }
  }

  function start(claimId: string) {
    const active = { kind: 'live', claimId } as const;
    let deadline = deps.now() + LIVE_TTL_MS;

    function end(reason: 'closed' | 'unavailable' | 'moved' | 'taken', name?: string) {
      stopTimers();
      change({ kind: 'ended', reason, ...(name !== undefined && { name }) });
    }

    function valid() {
      if (!isCurrent(active)) return false;
      if (deps.now() < deadline) return true;
      end('unavailable');
      return false;
    }

    function scheduleExpiry() {
      deps.clearTimeout(expiry);
      expiry = deps.setTimeout(() => {
        if (valid()) scheduleExpiry();
      }, deadline - deps.now());
    }

    async function renew() {
      if (!valid()) return;
      let result: PresenceResult;
      try {
        result = await api.renewPresence(ticketId, claimId);
      } catch {
        result = { ok: false, code: 'error' };
      }
      if (!valid()) return;
      if (result.ok) {
        deadline = deps.now() + LIVE_TTL_MS;
        scheduleExpiry();
      } else {
        switch (result.code) {
          case 'presence_moved': return end('moved');
          case 'presence_taken': return end('taken', result.liveName);
          case 'ticket_closed': return end('closed');
          case 'error':
          case 'unavailable': break;
          default: return end('unavailable');
        }
      }
      heartbeat = deps.setTimeout(renew, LIVE_HEARTBEAT_MS);
    }

    function refreshThread() {
      if (!valid()) return;
      refresh = deps.setTimeout(refreshThread, LIVE_REFRESH_MS);
      deps.onRefresh();
    }

    heartbeat = deps.setTimeout(renew, LIVE_HEARTBEAT_MS);
    refresh = deps.setTimeout(refreshThread, LIVE_REFRESH_MS);
    scheduleExpiry();
    change(active);
    armHidden();
  }

  async function join(opts?: Parameters<typeof api.joinPresence>[1]) {
    if (disposed || state.kind === 'joining' || state.kind === 'live') return;
    takeoverOnSwitch = false;
    const joining = { kind: 'joining' } as const;
    change(joining);
    if (!isCurrent(joining)) return;
    let result: PresenceResult;
    try {
      result = await (opts ? api.joinPresence(ticketId, opts) : api.joinPresence(ticketId));
    } catch {
      result = { ok: false, code: 'error' };
    }
    // A join that lost its owner (left, backgrounded or disposed) gives its claim back.
    if (!isCurrent(joining)) {
      if (result.ok) await release(result.claimId);
      return;
    }
    if (result.ok) return start(result.claimId);
    switch (result.code) {
      case 'presence_held':
        return change({ kind: 'held', name: result.liveName, self: false });
      case 'live_elsewhere':
        // The server checks the target holder first. Dropping a confirmed
        // takeover here would send the next switch back to presence_held.
        takeoverOnSwitch = opts?.takeover === true;
        return change({ kind: 'elsewhere', ticketId: result.ticketId, ticketNumber: result.ticketNumber });
      case 'ticket_closed':
        return change({ kind: 'ended', reason: 'closed' });
      default:
        return change({ kind: 'ended', reason: 'unavailable' });
    }
  }

  async function leave(reason: 'left' | 'away') {
    if (disposed || leaving) return;
    // Leaving or backgrounding mid-join ends it; the late join releases any claim it got.
    if (state.kind === 'joining') return change({ kind: 'ended', reason });
    if (state.kind !== 'live') return;
    leaving = true;
    stopTimers();
    await release(state.claimId);
    leaving = false;
    change({ kind: 'ended', reason });
  }

  return {
    get state() { return state; },
    join: () => join(),
    takeOver: () => join({ takeover: true }),
    continueHere: () => join(),
    switchHere: () => join(takeoverOnSwitch ? { takeover: true, switchTicket: true } : { switchTicket: true }),
    leave: () => leave('left'),
    onBackground: () => leave('away'),
    onHidden() {
      screenHidden = true;
      armHidden();
    },
    onVisible() {
      screenHidden = false;
      clearHidden();
    },
    dispose() {
      disposed = true;
      stopTimers();
    },
  };
}

const labels = {
  join: 'Join live',
  take_over: 'Take over live',
  continue_here: 'Continue live here',
  leave: 'Leave live',
  switch: 'Continue live here',
};

function bar(line: string, action: keyof typeof labels | null) {
  return { line, action, actionLabel: action ? labels[action] : null };
}

function idleBar(holder: Holder | null) {
  if (!holder) return bar('', 'join');
  if (holder.self) return bar('You are live on another device', 'continue_here');
  return bar(`${holder.name || 'Another technician'} is live`, 'take_over');
}

export function liveBarCopy(state: LiveState, holder: Holder | null) {
  switch (state.kind) {
    case 'idle': return idleBar(holder);
    case 'held': return idleBar(state);
    case 'joining': return bar('Joining live', null);
    case 'live': return bar('Live', 'leave');
    case 'elsewhere': return bar(`You are live on ${state.ticketNumber ?? 'another ticket'}`, 'switch');
    case 'ended':
      switch (state.reason) {
        // The ticket's holder is not refreshed after leaving and may still name us.
        case 'left': return bar('', 'join');
        case 'away': return bar('You left live when the app went to the background', 'join');
        case 'moved': return bar('Live moved to another device', 'continue_here');
        case 'taken': return bar(`${state.name || 'Another technician'} took over live`, 'take_over');
        case 'closed': return bar('This ticket is closed', null);
        case 'unavailable': return bar('Live is unavailable right now', 'join');
      }
  }
}
