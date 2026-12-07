import { useCallback, useEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import type { TicketDetail } from './ticketConfig';

/** The console re-sends its presence this often while joined (#13240 W08). */
export const ASSIST_LIVE_HEARTBEAT_MS = 20_000;
/** The ticket feed is reloaded this often while joined and the page is visible. */
export const ASSIST_LIVE_FEED_MS = 3_000;
/** The presence key's lifetime on the server: past this without a heartbeat it is gone. */
export const ASSIST_LIVE_TTL_MS = 45_000;

/** Why the joined state ended without the technician choosing to leave. */
export type AssistLiveEnd =
  | 'not_found'
  | 'forbidden'
  | 'not_assist_ticket'
  | 'ticket_closed'
  | 'unavailable'
  | 'connection'
  | 'away';

export type AssistLiveTicket = Pick<TicketDetail, 'id' | 'status' | 'assist'>;

export interface AssistLive {
  /** The ticket is one a technician can join: a live Assist request that is not closed. */
  available: boolean;
  joined: boolean;
  joining: boolean;
  /** Set when the joined state ended by itself; cleared on the next join. */
  error: AssistLiveEnd | null;
  join: () => Promise<void>;
  leave: () => Promise<void>;
}

interface Session {
  ticketId: string;
  ended: boolean;
  heartbeatTimer: ReturnType<typeof setTimeout> | null;
  feedTimer: ReturnType<typeof setTimeout> | null;
  beating: boolean;
  reloading: boolean;
  failures: number;
  lastBeatAt: number;
  hiddenAt: number | null;
  detach: () => void;
}

const presenceUrl = (ticketId: string) => `/tickets/${ticketId}/assist-presence`;

const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

function retryAfterMs(res: Response): number | null {
  const raw = res.headers?.get?.('Retry-After');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

async function refusalReason(res: Response): Promise<AssistLiveEnd | null> {
  if (res.status === 404) return 'not_found';
  if (res.status === 403) return 'forbidden';
  if (res.status !== 409) return null;
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  return body?.code === 'ticket_closed' ? 'ticket_closed' : 'not_assist_ticket';
}

/** Best effort: the key expires by itself 45 s after the last heartbeat. */
function clearPresence(ticketId: string, keepalive = false) {
  // runaction-exempt: not a user action (unmount, ticket switch, page unload or
  // an automatic end); the DELETE is idempotent and its outcome changes nothing
  // the technician can act on, because the presence key expires by itself.
  void fetchWithAuth(presenceUrl(ticketId), { method: 'DELETE', ...(keepalive ? { keepalive: true } : {}) }).catch(() => undefined);
}

/**
 * Join live on an Assist ticket (#13240 W08): while joined, re-send presence
 * every 20 s and reload the ticket feed every 3 s, so the person in Assist sees
 * the technician is here and the technician sees their replies as they come.
 * `reloadFeed` must be a background reload that keeps the composer mounted.
 */
export function useAssistLive({ ticketId, ticket, reloadFeed }: {
  ticketId: string;
  ticket: AssistLiveTicket | null;
  reloadFeed: () => Promise<unknown> | unknown;
}): AssistLive {
  const { t } = useTranslation('tickets');
  const [joined, setJoined] = useState(false);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<AssistLiveEnd | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const joiningRef = useRef(false);
  const mountedRef = useRef(true);
  const ticketIdRef = useRef(ticketId);
  ticketIdRef.current = ticketId;
  const reloadFeedRef = useRef(reloadFeed);
  reloadFeedRef.current = reloadFeed;

  const current = ticket && ticket.id === ticketId ? ticket : null;
  const available = Boolean(current?.assist) && current?.status !== 'closed';

  const end = useCallback((s: Session, reason: AssistLiveEnd | null, clear: 'none' | 'delete') => {
    if (s.ended) return;
    s.ended = true;
    if (s.heartbeatTimer) clearTimeout(s.heartbeatTimer);
    if (s.feedTimer) clearTimeout(s.feedTimer);
    s.heartbeatTimer = null;
    s.feedTimer = null;
    s.detach();
    if (sessionRef.current === s) sessionRef.current = null;
    if (clear === 'delete') clearPresence(s.ticketId);
    if (mountedRef.current) {
      setJoined(false);
      setError(reason);
    }
  }, []);

  const start = useCallback((ticketIdJoined: string) => {
    const s: Session = {
      ticketId: ticketIdJoined, ended: false, heartbeatTimer: null, feedTimer: null,
      beating: false, reloading: false, failures: 0, lastBeatAt: Date.now(), hiddenAt: isHidden() ? Date.now() : null,
      detach: () => undefined,
    };

    const scheduleBeat = (ms: number) => {
      if (s.ended) return;
      s.heartbeatTimer = setTimeout(() => { s.heartbeatTimer = null; void beat(); }, ms);
    };
    const beat = async () => {
      if (s.ended || s.beating) return;
      s.beating = true;
      let res: Response | null = null;
      try {
        // runaction-exempt: the 20 s presence heartbeat is not a user action; a
        // success must stay silent and failures end the joined state with an
        // inline line (handled below), so a toast per tick would be noise.
        res = await fetchWithAuth(presenceUrl(s.ticketId), { method: 'PUT' });
      } catch {
        res = null;
      } finally {
        s.beating = false;
      }
      if (s.ended) return;
      if (res?.ok) {
        s.failures = 0;
        s.lastBeatAt = Date.now();
        scheduleBeat(ASSIST_LIVE_HEARTBEAT_MS);
        return;
      }
      if (res?.status === 401) { end(s, null, 'none'); return; }
      const refused = res ? await refusalReason(res) : null;
      if (s.ended) return;
      if (refused) { end(s, refused, 'none'); return; }
      if (res && (res.status === 429 || res.status === 503)) {
        const wait = retryAfterMs(res) ?? ASSIST_LIVE_HEARTBEAT_MS;
        if (Date.now() + wait < s.lastBeatAt + ASSIST_LIVE_TTL_MS) scheduleBeat(wait);
        else end(s, 'unavailable', 'delete');
        return;
      }
      s.failures += 1;
      if (s.failures >= 2) end(s, 'connection', 'delete');
      else scheduleBeat(ASSIST_LIVE_HEARTBEAT_MS);
    };

    const scheduleFeed = () => {
      if (s.ended || s.feedTimer || isHidden()) return;
      s.feedTimer = setTimeout(() => { s.feedTimer = null; void reload(); }, ASSIST_LIVE_FEED_MS);
    };
    const reload = async () => {
      if (s.ended || isHidden()) return;
      if (!s.reloading) {
        s.reloading = true;
        try { await reloadFeedRef.current(); } catch { /* the next tick tries again */ } finally { s.reloading = false; }
      }
      scheduleFeed();
    };

    const onVisibility = () => {
      if (s.ended) return;
      if (isHidden()) {
        s.hiddenAt = Date.now();
        if (s.feedTimer) { clearTimeout(s.feedTimer); s.feedTimer = null; }
        return;
      }
      const away = s.hiddenAt !== null && Date.now() - s.hiddenAt > ASSIST_LIVE_TTL_MS;
      s.hiddenAt = null;
      if (away) { end(s, 'away', 'delete'); return; }
      scheduleFeed();
    };
    // The page going away: clear the presence with keepalive so the request
    // outlives the page. If the page comes back from the back/forward cache,
    // the next heartbeat sets it again.
    const onPageHide = () => { if (!s.ended) clearPresence(s.ticketId, true); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    s.detach = () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
    };

    sessionRef.current = s;
    setJoined(true);
    scheduleBeat(ASSIST_LIVE_HEARTBEAT_MS);
    scheduleFeed();
  }, [end]);

  const join = useCallback(async () => {
    if (joiningRef.current || sessionRef.current) return;
    const target = ticketIdRef.current;
    joiningRef.current = true;
    setJoining(true);
    setError(null);
    try {
      await runAction({
        request: () => fetchWithAuth(presenceUrl(target), { method: 'PUT' }),
        errorFallback: t('ticketWorkbench.assistLive.joinFailed'),
        friendly: (code) => {
          if (code === 'ticket_closed') return t('ticketWorkbench.assistLive.refused.ticket_closed');
          if (code === 'not_assist_ticket') return t('ticketWorkbench.assistLive.refused.not_assist_ticket');
          if (code === 'presence_unavailable') return t('ticketWorkbench.assistLive.refused.presence_unavailable');
          return undefined;
        },
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true }),
      });
      if (!mountedRef.current || ticketIdRef.current !== target) {
        // The technician moved on while the join was in flight: let go of the
        // ticket that was joined.
        clearPresence(target);
        return;
      }
      start(target);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    } finally {
      joiningRef.current = false;
      if (mountedRef.current) setJoining(false);
    }
  }, [start, t]);

  const leave = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    end(s, null, 'none');
    try {
      await runAction({
        request: () => fetchWithAuth(presenceUrl(s.ticketId), { method: 'DELETE' }),
        errorFallback: t('ticketWorkbench.assistLive.leaveFailed'),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true }),
      });
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
    }
  }, [end, t]);

  // Another ticket, or unmount: leave the one that was joined.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      const s = sessionRef.current;
      if (s) end(s, null, 'delete');
    };
  }, [ticketId, end]);
  useEffect(() => () => { mountedRef.current = false; }, []);

  // The ticket stopped being joinable while joined (closed, or no longer an
  // Assist request): end now rather than at the next refused heartbeat.
  const loadedStatus = current?.status;
  const loadedAssist = Boolean(current?.assist);
  useEffect(() => {
    const s = sessionRef.current;
    if (!s || !current) return;
    if (loadedStatus === 'closed') end(s, 'ticket_closed', 'delete');
    else if (!loadedAssist) end(s, 'not_assist_ticket', 'delete');
    // `current` is covered by the two derived values
  }, [loadedStatus, loadedAssist, end]);

  // A switch resets what was said about the previous ticket.
  useEffect(() => { setError(null); }, [ticketId]);

  return { available, joined, joining, error, join, leave };
}
