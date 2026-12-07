import { useCallback, useEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import type { TicketDetail } from './ticketConfig';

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
  | 'away';

export type AssistLiveTicket = Pick<TicketDetail, 'id' | 'status' | 'assist'>;

export interface AssistLive {
  /** The ticket is one a technician can join: a live Assist request that is not closed. */
  available: boolean;
  joined: boolean;
  /** A join for this ticket is in flight. */
  joining: boolean;
  /** Set when the joined state ended by itself; cleared on the next join. */
  error: AssistLiveEnd | null;
  /** With `presence_taken`: the technician who joined. */
  takenBy: string | null;
  /** While joined: the technician this join took over from, if any. */
  tookOverFrom: string | null;
  join: () => Promise<void>;
  leave: () => Promise<void>;
}

interface PresenceAnswer {
  live?: { name?: string } | null;
  previous?: { name?: string } | null;
  expiresInMs?: number;
}

type RenewAnswer = PresenceAnswer & { code?: unknown };

interface Session {
  ticketId: string;
  ended: boolean;
  heartbeatTimer: ReturnType<typeof setTimeout> | null;
  feedTimer: ReturnType<typeof setTimeout> | null;
  awayTimer: ReturnType<typeof setTimeout> | null;
  /** The heartbeat in flight, so leaving can wait for it. */
  beat: Promise<void> | null;
  reloading: boolean;
  /** When the presence key expires, from the last successful answer. */
  deadline: number;
  hiddenAt: number | null;
  detach: () => void;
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

/** Best effort: the key expires by itself shortly after the last heartbeat. */
function clearPresence(ticketId: string, keepalive = false) {
  // runaction-exempt: not a user action (unmount, ticket switch, page unload or
  // an automatic end); the DELETE is idempotent and its outcome changes nothing
  // the technician can act on, because the presence key expires by itself.
  void fetchWithAuth(presenceUrl(ticketId), { method: 'DELETE', ...(keepalive ? { keepalive: true } : {}) }).catch(() => undefined);
}

/**
 * Join live on an Assist ticket (#13240 W08). `join()` takes the presence
 * over; while joined the hook renews it every 20 s (`?renew=1`, which never
 * takes it from another technician) and reloads the ticket feed every 3 s, so
 * the person in Assist sees the technician is here and the technician sees
 * their replies as they come. `reloadFeed` must be a background reload that
 * keeps the composer mounted; `reloadTicket` is called when a join is refused,
 * so the page matches the server.
 */
export function useAssistLive({ ticketId, ticket, reloadFeed, reloadTicket }: {
  ticketId: string;
  ticket: AssistLiveTicket | null;
  reloadFeed: () => Promise<unknown> | unknown;
  reloadTicket?: () => void;
}): AssistLive {
  const { t } = useTranslation('tickets');
  const [joined, setJoined] = useState(false);
  const [joiningFor, setJoiningFor] = useState<string | null>(null);
  const [error, setError] = useState<AssistLiveEnd | null>(null);
  const [takenBy, setTakenBy] = useState<string | null>(null);
  const [tookOverFrom, setTookOverFrom] = useState<string | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const joiningRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const ticketIdRef = useRef(ticketId);
  ticketIdRef.current = ticketId;
  const reloadFeedRef = useRef(reloadFeed);
  reloadFeedRef.current = reloadFeed;
  const reloadTicketRef = useRef(reloadTicket);
  reloadTicketRef.current = reloadTicket;

  const current = ticket && ticket.id === ticketId ? ticket : null;
  const available = Boolean(current?.assist) && current?.status !== 'closed';

  const end = useCallback((s: Session, reason: AssistLiveEnd | null, clear: 'none' | 'delete', name: string | null = null) => {
    if (s.ended) return;
    s.ended = true;
    for (const timer of [s.heartbeatTimer, s.feedTimer, s.awayTimer]) if (timer) clearTimeout(timer);
    s.heartbeatTimer = null;
    s.feedTimer = null;
    s.awayTimer = null;
    s.detach();
    if (sessionRef.current === s) sessionRef.current = null;
    if (clear === 'delete') {
      // A renew still in flight could set the presence again after the DELETE: clear after it.
      if (s.beat) void s.beat.then(() => clearPresence(s.ticketId));
      else clearPresence(s.ticketId);
    }
    if (mountedRef.current) {
      setJoined(false);
      setError(reason);
      setTakenBy(name);
      setTookOverFrom(null);
    }
  }, []);

  const start = useCallback((ticketIdJoined: string, answer: PresenceAnswer | null) => {
    const s: Session = {
      ticketId: ticketIdJoined, ended: false, heartbeatTimer: null, feedTimer: null, awayTimer: null,
      beat: null, reloading: false, deadline: Date.now() + expiresIn(answer), hiddenAt: null,
      detach: () => undefined,
    };

    const scheduleBeat = (ms: number) => {
      if (s.ended) return;
      s.heartbeatTimer = setTimeout(() => {
        s.heartbeatTimer = null;
        s.beat = renew().finally(() => { s.beat = null; });
      }, ms);
    };
    /** After a failure that is not a refusal: retry while the key still stands, else end. */
    const retryOrEnd = (reason: 'connection' | 'unavailable', retryAfter: number | null) => {
      const room = s.deadline - Date.now() - DEADLINE_MARGIN_MS;
      const wait = retryAfter !== null && retryAfter > 0 ? retryAfter : Math.min(ASSIST_LIVE_HEARTBEAT_MS, room);
      if (wait > 0 && wait <= room) scheduleBeat(wait);
      else end(s, reason, 'delete');
    };
    const renew = async () => {
      if (s.ended) return;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), ASSIST_LIVE_HEARTBEAT_TIMEOUT_MS);
      let res: Response | null = null;
      let body = null as RenewAnswer | null;
      try {
        // runaction-exempt: the 20 s presence heartbeat is not a user action; a
        // success must stay silent and failures end the joined state with an
        // inline line (handled below), so a toast per tick would be noise.
        res = await fetchWithAuth(`${presenceUrl(s.ticketId)}?renew=1`, { method: 'PUT', signal: controller.signal });
        body = (await res.json().catch(() => null)) as RenewAnswer | null;
      } catch {
        res = null;
      } finally {
        clearTimeout(timeout);
      }
      if (s.ended) return;
      if (res?.ok) {
        s.deadline = Date.now() + expiresIn(body);
        scheduleBeat(ASSIST_LIVE_HEARTBEAT_MS);
        return;
      }
      if (!res) { retryOrEnd('connection', null); return; }
      if (res.status === 401) { end(s, null, 'none'); return; }
      if (res.status === 404) { end(s, 'not_found', 'none'); return; }
      if (res.status === 403) { end(s, 'forbidden', 'none'); return; }
      if (res.status === 409) {
        // Another technician holds it now: theirs, not ours to clear.
        if (body?.code === 'presence_taken') { end(s, 'presence_taken', 'none', body.live?.name ?? null); return; }
        end(s, body?.code === 'ticket_closed' ? 'ticket_closed' : 'not_assist_ticket', 'none');
        return;
      }
      if (res.status === 429 || res.status === 503) { retryOrEnd('unavailable', retryAfterMs(res)); return; }
      retryOrEnd('connection', null);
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

    // Hidden: the feed stops; after 25 s the session ends, without waiting for
    // the tab to come back (a throttled timer is caught on return as well).
    const goneAway = () => end(s, 'away', 'delete');
    const onHidden = () => {
      s.hiddenAt = Date.now();
      if (s.feedTimer) { clearTimeout(s.feedTimer); s.feedTimer = null; }
      if (!s.awayTimer) s.awayTimer = setTimeout(() => { s.awayTimer = null; goneAway(); }, ASSIST_LIVE_HIDDEN_MS);
    };
    const onVisibility = () => {
      if (s.ended) return;
      if (isHidden()) { onHidden(); return; }
      if (s.awayTimer) { clearTimeout(s.awayTimer); s.awayTimer = null; }
      const away = s.hiddenAt !== null && Date.now() - s.hiddenAt >= ASSIST_LIVE_HIDDEN_MS;
      s.hiddenAt = null;
      if (away) { goneAway(); return; }
      scheduleFeed();
    };
    // The page going away: clear the presence with keepalive so the request
    // outlives the page. If the page comes back from the back/forward cache,
    // the next renew sets it again.
    const onPageHide = () => { if (!s.ended) clearPresence(s.ticketId, true); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    s.detach = () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
    };

    sessionRef.current = s;
    setJoined(true);
    setTookOverFrom(answer?.previous?.name?.trim() || null);
    scheduleBeat(ASSIST_LIVE_HEARTBEAT_MS);
    if (isHidden()) onHidden();
    else scheduleFeed();
  }, [end]);

  const join = useCallback(async () => {
    const target = ticketIdRef.current;
    if (joiningRef.current === target || sessionRef.current) return;
    joiningRef.current = target;
    setJoiningFor(target);
    setError(null);
    setTakenBy(null);
    try {
      const answer = await runAction<PresenceAnswer | null>({
        request: () => fetchWithAuth(presenceUrl(target), { method: 'PUT' }),
        errorFallback: t('ticketWorkbench.assistLive.joinFailed'),
        parseSuccess: (data) => (data && typeof data === 'object' ? data as PresenceAnswer : null),
        friendly: (code) => {
          if (code === 'ticket_closed') return t('ticketWorkbench.assistLive.refused.ticket_closed');
          if (code === 'not_assist_ticket') return t('ticketWorkbench.assistLive.refused.not_assist_ticket');
          if (code === 'presence_unavailable') return t('ticketWorkbench.assistLive.refused.presence_unavailable');
          return undefined;
        },
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true }),
      });
      if (!mountedRef.current || ticketIdRef.current !== target || sessionRef.current) {
        // The technician moved on while the join was in flight: let go of the
        // ticket that was joined.
        clearPresence(target);
        return;
      }
      start(target, answer);
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
      // Refused: the ticket changed under us (closed, no request, no access)
      // or presence is down; show the server's current ticket.
      if ([403, 404, 409, 503].includes(err.status) && mountedRef.current && ticketIdRef.current === target) {
        reloadTicketRef.current?.();
      }
    } finally {
      if (joiningRef.current === target) joiningRef.current = null;
      if (mountedRef.current) setJoiningFor((f) => (f === target ? null : f));
    }
  }, [start, t]);

  const leave = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    const inFlight = s.beat;
    end(s, null, 'none');
    // A renew still in flight would set the presence again after the DELETE.
    if (inFlight) await inFlight;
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
  // Assist request): end now rather than at the next refused renew.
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
  useEffect(() => { setError(null); setTakenBy(null); }, [ticketId]);

  return { available, joined, joining: joiningFor === ticketId, error, takenBy, tookOverFrom, join, leave };
}
