import { fetchWithAuth, useAuthStore } from '../stores/auth';
import { loginPathWithNext } from './authNext';
import { i18n } from '@/lib/i18n';
import { navigateTo } from './navigation';
import { ActionError, runAction } from './runAction';

/** The console renews its presence this often while joined (#13240 W08). */
export const ASSIST_LIVE_HEARTBEAT_MS = 20_000;
/** The ticket feed is reloaded this often while joined and the page is visible. */
export const ASSIST_LIVE_FEED_MS = 3_000;
/** The presence key's lifetime when an answer does not say (`expiresInMs`). */
export const ASSIST_LIVE_TTL_MS = 45_000;
/** A page hidden this long stops being live: nobody is watching the thread. */
export const ASSIST_LIVE_HIDDEN_MS = 25_000;
/** A heartbeat gives up after this long and counts as failed. */
export const ASSIST_LIVE_HEARTBEAT_TIMEOUT_MS = 10_000;
/** A retry must land this long before the key expires. */
const DEADLINE_MARGIN_MS = 5_000;

/** Why the joined state ended without the technician choosing to leave. */
export type AssistLiveEnd =
  | 'not_found'
  | 'forbidden'
  | 'not_assist_ticket'
  | 'ticket_closed'
  | 'presence_taken'
  | 'unavailable'
  | 'connection'
  | 'away'
  | 'presence_moved'
  | 'scope_changed'
  | 'ticket_merged'
  | 'ticket_continued';

export type JoinResult =
  | { ok: true; claimId: string; holderName: string; tookOverFrom: string | null }
  | { ok: false; code: 'presence_held'; holderName: string }
  | { ok: false; code: 'live_elsewhere'; ticket: { id: string; number: string } | null }
  | { ok: false; code: 'not_assist_ticket' | 'ticket_closed' | 'unavailable' | 'error' };

interface PresenceAnswer {
  claimId?: unknown;
  code?: unknown;
  live?: { name?: string } | null;
  previous?: { name?: string } | null;
  ticket?: { id?: unknown; number?: unknown } | null;
  expiresInMs?: number;
}

const presenceUrl = (ticketId: string) => `/tickets/${ticketId}/assist-presence`;

const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

function expiresIn(body: PresenceAnswer | null | undefined): number {
  const ms = body?.expiresInMs;
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : ASSIST_LIVE_TTL_MS;
}

function retryAfterMs(res: Response): number | null {
  const raw = res.headers?.get?.('Retry-After');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

const onUnauthorized = () => void navigateTo(loginPathWithNext(), { replace: true });
const pendingJoins = new Map<string, Promise<JoinResult>>();

export function joinAssistLive(ticketId: string, opts?: { takeover?: boolean; switchTicket?: boolean }): Promise<JoinResult> {
  let url = presenceUrl(ticketId) + '?client=web';
  if (opts?.takeover) url += '&takeover=1';
  if (opts?.switchTicket) url += '&switch=1';

  // Two clicks on the same action must not issue competing claims.
  // The page survives sign-out. A new sign-in cannot inherit a pending claim.
  const key = useAuthStore.getState().sessionGeneration + ':' + url;
  const pending = pendingJoins.get(key);
  if (pending) return pending;
  const joining = requestJoin(url).finally(() => pendingJoins.delete(key));
  pendingJoins.set(key, joining);
  return joining;
}

async function requestJoin(url: string): Promise<JoinResult> {
  try {
    const body = await runAction<PresenceAnswer | null>({
      request: () => fetchWithAuth(url, { method: 'PUT' }),
      onUnauthorized,
      errorFallback: i18n.t('tickets:ticketWorkbench.assistLive.joinFailed'),
      suppressErrorToast: (status, code) => status === 409 && (code === 'presence_held' || code === 'live_elsewhere'),
      friendly: (code) => {
        if (code === 'ticket_closed') return i18n.t('tickets:ticketWorkbench.assistLive.refused.ticket_closed');
        if (code === 'not_assist_ticket') return i18n.t('tickets:ticketWorkbench.assistLive.refused.not_assist_ticket');
        if (code === 'presence_unavailable') return i18n.t('tickets:ticketWorkbench.assistLive.refused.presence_unavailable');
        return undefined;
      },
    });
    if (typeof body?.claimId !== 'string') return { ok: false, code: 'error' };
    return {
      ok: true, claimId: body.claimId, holderName: body.live?.name ?? '',
      tookOverFrom: body.previous?.name?.trim() || null,
    };
  } catch (err) {
    if (!(err instanceof ActionError)) throw err;
    if (err.status === 409) {
      const body = err.body as PresenceAnswer | null;
      switch (body?.code) {
        case 'presence_held':
          return { ok: false, code: body.code, holderName: body.live?.name ?? '' };
        case 'live_elsewhere': {
          const { id, number } = body.ticket ?? {};
          const ticket = typeof id === 'string' && typeof number === 'string' ? { id, number } : null;
          return { ok: false, code: body.code, ticket };
        }
        case 'ticket_closed':
        case 'not_assist_ticket':
          return { ok: false, code: body.code };
      }
    }
    return { ok: false, code: err.status === 503 || err.status === 429 ? 'unavailable' : 'error' };
  }
}

type Timer = ReturnType<typeof setTimeout>;

export function createAssistLiveSession({ ticketId, claimId, onEnd, onRefresh }: {
  ticketId: string;
  claimId: string;
  onEnd: (end: AssistLiveEnd, name?: string) => void;
  onRefresh: () => void;
}) {
  const base = presenceUrl(ticketId);
  const claim = 'claim=' + encodeURIComponent(claimId);
  const leaveUrl = base + '?' + claim;
  let ended = false;
  let canRelease = true;
  let heartbeatTimer: Timer | undefined;
  let feedTimer: Timer | undefined;
  let awayTimer: Timer | undefined;
  let timeout: Timer | undefined;
  let controller: AbortController | undefined;
  let beat: Promise<void> | undefined;
  let refreshing = false;
  let hiddenAt: number | undefined;
  let deadline = Date.now() + ASSIST_LIVE_TTL_MS;

  function stop() {
    ended = true;
    clearTimeout(heartbeatTimer);
    clearTimeout(feedTimer);
    clearTimeout(awayTimer);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
  }

  function dispose() {
    if (ended) return;
    stop();
    clearTimeout(timeout);
    canRelease = false;
    controller?.abort();
  }

  async function clearPresence(keepalive = false) {
    // The page going away cannot wait for a renew in flight: send at once.
    if (beat && !keepalive) await beat;
    if (!canRelease || (keepalive && ended)) return;
    // runaction-exempt: automatic cleanup is best effort. The claim also expires on its own.
    void fetchWithAuth(leaveUrl, { method: 'DELETE', ...(keepalive ? { keepalive: true } : {}) }).catch(() => undefined);
  }

  function end(reason: AssistLiveEnd, name?: string) {
    if (ended) return;
    stop();
    if (reason === 'away' || reason === 'connection' || reason === 'unavailable') {
      void clearPresence();
    }
    if (name === undefined) onEnd(reason);
    else onEnd(reason, name);
  }

  /** Manual leave is silent to onEnd. Wait for a pending PUT before releasing the claim. */
  async function leave() {
    if (ended) return;
    stop();
    if (beat) await beat;
    if (!canRelease) return;
    try {
      await runAction({
        request: () => fetchWithAuth(leaveUrl, { method: 'DELETE' }),
        errorFallback: i18n.t('tickets:ticketWorkbench.assistLive.leaveFailed'),
        onUnauthorized,
      });
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    }
  }

  function scheduleBeat(ms: number) {
    heartbeatTimer = setTimeout(() => {
      beat = renew().finally(() => { beat = undefined; });
    }, ms);
  }

  function retryOrEnd(reason: 'connection' | 'unavailable', retryAfter: number | null = null) {
    const room = deadline - Date.now() - DEADLINE_MARGIN_MS;
    const wait = retryAfter !== null && retryAfter > 0 ? retryAfter : Math.min(ASSIST_LIVE_HEARTBEAT_MS, room);
    if (wait > 0 && wait <= room) scheduleBeat(wait);
    else end(reason);
  }

  async function renew() {
    controller = new AbortController();
    timeout = setTimeout(() => controller?.abort(), ASSIST_LIVE_HEARTBEAT_TIMEOUT_MS);
    let res: Response;
    let body: PresenceAnswer | null;
    try {
      // runaction-exempt: background heartbeat failures retry silently or end live inline.
      res = await fetchWithAuth(`${base}?renew=1&${claim}`, { method: 'PUT', signal: controller.signal });
      body = await res.json().catch(() => null);
    } catch {
      if (!ended) retryOrEnd('connection');
      return;
    } finally {
      clearTimeout(timeout);
      controller = undefined;
    }
    // Even a leave already waiting on this PUT must respect loss of ownership.
    if ([401, 403, 404, 409].includes(res.status)) canRelease = false;
    if (ended) return;
    if (res.ok) {
      deadline = Date.now() + expiresIn(body);
      return scheduleBeat(ASSIST_LIVE_HEARTBEAT_MS);
    }
    // Not renewable and not ours to release (canRelease is false): end visibly
    // so no view keeps showing Live. A real sign-out resets the store as well.
    if (res.status === 401) return end('connection');
    if (res.status === 404) return end('not_found');
    if (res.status === 403) return end('forbidden');
    if (res.status === 409) {
      if (body?.code === 'presence_taken' || body?.code === 'presence_moved') return end(body.code, body.live?.name);
      return end(body?.code === 'ticket_closed' ? 'ticket_closed' : 'not_assist_ticket');
    }
    if (res.status === 429 || res.status === 503) return retryOrEnd('unavailable', retryAfterMs(res));
    retryOrEnd('connection');
  }

  function scheduleFeed() {
    if (ended || refreshing || feedTimer !== undefined || isHidden()) return;
    feedTimer = setTimeout(async () => {
      feedTimer = undefined;
      if (isHidden()) return;
      refreshing = true;
      try { await onRefresh(); } catch { /* The next tick retries. */ } finally { refreshing = false; }
      scheduleFeed();
    }, ASSIST_LIVE_FEED_MS);
  }

  function onVisibility() {
    if (isHidden()) {
      if (hiddenAt !== undefined) return;
      hiddenAt = Date.now();
      clearTimeout(feedTimer);
      feedTimer = undefined;
      awayTimer = setTimeout(() => end('away'), ASSIST_LIVE_HIDDEN_MS);
      return;
    }
    clearTimeout(awayTimer);
    // Hidden tabs can throttle timers. Check elapsed time again on return.
    if (hiddenAt !== undefined && Date.now() - hiddenAt >= ASSIST_LIVE_HIDDEN_MS) return end('away');
    hiddenAt = undefined;
    scheduleFeed();
  }

  function onPageHide() {
    void clearPresence(true);
  }

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);
  scheduleBeat(ASSIST_LIVE_HEARTBEAT_MS);
  onVisibility();
  return { leave, dispose };
}
