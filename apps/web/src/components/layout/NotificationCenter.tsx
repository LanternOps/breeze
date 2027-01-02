import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CreditCard,
  Bot,
  CircleAlert,
  FileCode,
  Monitor,
  Plug,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Ticket,
  UserRound,
  Volume2,
  VolumeX,
  Workflow
} from 'lucide-react';
import { NOTIFICATION_TYPES, type NotificationType } from '@breeze/shared';
import { cn, formatRelativeTime } from '@/lib/utils';
import { runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import ReadFailed from '../shared/ReadFailed';
import { ErrorState, LoadErrorState, LoadingState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { replyArrivalCounts, replyHref, replyToastsFor, type ReplyFields } from './replyToast';
import { NOTIFICATIONS_CHANGED_EVENT, announceTicketRepliesArrived } from '@/lib/notificationsChanged';
import { navigateTo } from '@/lib/navigation';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { hashForConcern } from '@/components/wisp/wispThreadHash';
import { playNotificationChime } from '@/lib/notificationChime';
import { fetchWithAuth } from '../../stores/auth';
import { useEventStream } from '../../hooks/useEventStream';
import { useTranslation } from 'react-i18next';
import { useStableT } from '@/lib/i18n/useStableT';

const POLL_INTERVAL_MS = 30000;
// What GET /notifications gives when no limit is asked for.
const PAGE_ROWS = 50;
const LIVE_REFETCH_DEBOUNCE_MS = 750;
const NOTIFICATION_EVENTS = ['notification.created'];
// = the bell-ring animation in globals.css (0.8s × 2).
const RING_DURATION_MS = 1600;
// Per-browser on purpose, unlike the theme (a synced user preference): muting
// the office PC must not silence the same user's laptop.
const SOUND_STORAGE_KEY = 'breeze-notification-sound';

const readSoundEnabled = (): boolean => {
  try {
    return window.localStorage.getItem(SOUND_STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
};

type NotificationDisplayType = NotificationType | 'unknown';

type NotificationItem = ReplyFields & {
  id: string;
  type: NotificationDisplayType;
  title: string;
  message: string;
  createdAt: string;
  read: boolean;
  href?: string;
  // An approval-type row that reports what happened to a request ("granted",
  // "denied", "expired", a script proposal's result) rather than asking for a
  // decision. The API marks those with `metadata.outcome`.
  isOutcome?: boolean;
  // True when the payload carried no usable timestamp and createdAt fell back to
  // the SSR reference date — so the UI can avoid rendering a misleading
  // "2 years ago" relative time.
  timeUnknown?: boolean;
};

type RawNotification = Record<string, unknown>;

const typeConfig: Record<
  NotificationDisplayType,
  {
    label: string;
    icon: typeof AlertTriangle;
    className: string;
  }
> = {
  alert: {
    label: 'layout.notifications.types.alert',
    icon: AlertTriangle,
    className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-200'
  },
  device: {
    label: 'layout.notifications.types.device',
    icon: Monitor,
    className: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-200'
  },
  script: {
    label: 'layout.notifications.types.script',
    icon: FileCode,
    className: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-200'
  },
  automation: {
    label: 'layout.notifications.types.automation',
    icon: Workflow,
    className: 'bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-200'
  },
  system: {
    label: 'layout.notifications.types.system',
    icon: Settings,
    className: 'bg-slate-100 text-slate-700 dark:bg-slate-900/40 dark:text-slate-200'
  },
  user: {
    label: 'layout.notifications.types.user',
    icon: UserRound,
    className: 'bg-cyan-100 text-cyan-700 dark:bg-cyan-900/40 dark:text-cyan-200'
  },
  security: {
    label: 'layout.notifications.types.security',
    icon: ShieldAlert,
    className: 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-200'
  },
  ticket: {
    label: 'layout.notifications.types.ticket',
    icon: Ticket,
    className: 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-200'
  },
  approval: {
    label: 'layout.notifications.types.approval',
    icon: ShieldCheck,
    className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-200'
  },
  ai: {
    label: 'layout.notifications.types.ai',
    icon: Bot,
    className: 'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-200'
  },
  billing: {
    label: 'nav.billing',
    icon: CreditCard,
    className: 'bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-200'
  },
  integration: {
    label: 'nav.integrations',
    icon: Plug,
    className: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200'
  },
  unknown: {
    label: 'layout.notifications.types.unknown',
    icon: Bell,
    className: 'bg-slate-100 text-slate-700 dark:bg-slate-900/40 dark:text-slate-200'
  }
};

const notificationTypes = new Set<string>(NOTIFICATION_TYPES);

const getString = (value: unknown) =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined;

const getBoolean = (value: unknown) =>
  typeof value === 'boolean' ? value : undefined;

const getNotificationType = (value: unknown): NotificationDisplayType => {
  if (typeof value === 'string' && notificationTypes.has(value)) {
    return value as NotificationType;
  }
  return 'unknown';
};

const getTargetId = (raw: RawNotification) =>
  getString(raw.deviceId) ||
  getString(raw.device_id) ||
  getString(raw.scriptId) ||
  getString(raw.script_id) ||
  getString(raw.alertId) ||
  getString(raw.alert_id) ||
  getString(raw.entityId) ||
  getString(raw.entity_id) ||
  getString(raw.targetId) ||
  getString(raw.target_id);

// The `metadata` jsonb column producers stash ids in (runId, intentId,
// proposalId, alertId, agentId, …) — see the producer table on #4461. Not
// every notification carries a raw column for its id (an intent's run id, for
// instance, has no top-level column), so `buildHref` must look here before
// falling back to a type-generic list page.
const getMetadata = (raw: RawNotification): Record<string, unknown> => {
  const metadata = raw.metadata;
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {};
};

const buildHref = (type: NotificationDisplayType, raw: RawNotification, fields: ReplyFields) => {
  const targetId = getTargetId(raw);
  const metadata = getMetadata(raw);
  const runId = getString(metadata.runId) || getString(metadata.agentRunId);
  const intentId = getString(metadata.intentId);
  const proposalId = getString(metadata.proposalId);
  const alertId = targetId || getString(metadata.alertId);
  const agentId = getString(metadata.agentId);
  const wispThreadId = getString(metadata.wispThreadId);
  const concernId = getString(metadata.concernId);

  switch (type) {
    case 'device':
      return targetId ? `/devices/${targetId}` : '/devices';
    case 'script':
      return targetId ? `/scripts/${targetId}` : '/scripts';
    case 'alert':
      return alertId ? `/alerts/${alertId}` : '/alerts';
    case 'automation':
      return '/jobs';
    case 'user':
      return '/settings/users';
    case 'security':
      return '/security';
    case 'ticket':
      return replyHref({ type, ...fields }) ?? '/tickets';
    case 'approval':
      if (intentId) return `/approvals#intent-${intentId}`;
      if (proposalId) return `/approvals#proposal-${proposalId}`;
      return '/approvals';
    case 'ai':
      // No stored link and no id to deep-link with: `/ai-risk` is a dead end
      // for a specific run/agent notification, so surface nothing rather than
      // send the user somewhere unrelated (#4461).
      // A Wisp nudge (W06) names its thread; it outranks a runId because the
      // thread page is where the user answers it. Reached only for a row with
      // no stored `link` (normalizeNotification prefers raw.link).
      if (wispThreadId) return `/ai/wisp/thread/${encodeURIComponent(wispThreadId)}${hashForConcern(concernId ?? null)}`;
      if (runId) return `/ai-agents/runs/${runId}`;
      if (agentId) return `/ai-agents/runs#agent=${agentId}`;
      return undefined;
    case 'integration':
      return '/integrations';
    case 'system':
      // Covers unrelated subjects (policies, contracts, patches, deploy keys)
      // and each producer stores its own link. Without one there is no page to
      // guess, as for 'ai' above (#15408).
    case 'unknown':
      return undefined;
  }
};

// Fixed reference date for SSR hydration consistency
const REFERENCE_DATE_ISO = '2024-01-15T12:00:00.000Z';

export const normalizeNotification = (raw: RawNotification, index: number): NotificationItem => {
  const type = getNotificationType(raw.type);
  const rawCreatedAt =
    getString(raw.createdAt) ||
    getString(raw.created_at) ||
    getString(raw.timestamp);
  const createdAt = rawCreatedAt || REFERENCE_DATE_ISO;
  const timeUnknown = !rawCreatedAt;
  const id = getString(raw.id) || `${type}-${createdAt}-${index}`;
  const title =
    getString(raw.title) ||
    getString(raw.summary) ||
    getString(raw.subject) ||
    '';
  const message =
    getString(raw.message) ||
    getString(raw.description) ||
    getString(raw.details) ||
    '';
  const read = getBoolean(raw.read) ?? getBoolean(raw.isRead) ?? false;
  const metadata = getMetadata(raw);
  const fields = {
    reason: getString(metadata.reason),
    ticketId: getString(metadata.ticketId),
    commentId: getString(metadata.commentId),
  };
  const href =
    replyHref({ type, ...fields, link: getString(raw.link) }) ||
    getString(raw.href) ||
    getString(raw.link) ||
    getString(raw.url) ||
    getString(raw.targetUrl) ||
    buildHref(type, raw, fields);
  const isOutcome = typeof metadata.outcome === 'string';

  return {
    id,
    type,
    title,
    message,
    createdAt,
    read,
    href,
    ...fields,
    ...(isOutcome ? { isOutcome } : {}),
    timeUnknown
  };
};

export default function NotificationCenter() {
  const { t } = useTranslation('common');
  // The texts arrive after the page: what reads the rows must not start over with them.
  const stableT = useStableT(t);
  const [isOpen, setIsOpen] = useState(false);
  /** Once true, a failed read leaves the rows and the number as they are. */
  const [loaded, setLoaded] = useState(false);
  const [readError, setReadError] = useState<LoadError | null>(null);
  const [retrying, setRetrying] = useState(false);
  const lastAsked = useRef(0);
  const lastAnswered = useRef(0);
  const changing = useRef(0);
  const mustReadAgain = useRef(false);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  // Unread and stored rows that the loaded page does not hold; null when the
  // server did not count them.
  const [beyond, setBeyond] = useState<{ unread: number; rows: number } | null>(null);
  // Two-step guard on the destructive Clear all: first click arms, second
  // confirms. Reset whenever the panel closes.
  const [confirmClear, setConfirmClear] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const notificationsRef = useRef<NotificationItem[]>([]);
  const liveDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isRinging, setIsRinging] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const soundEnabledRef = useRef(true);
  const ringTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastToastAt = useRef(new Map<string, number>());
  // Ids seen so far. Null until the first successful load, so the backlog that
  // was already waiting never rings. Only ever grows: a row that scrolls out of
  // the list and back must not ring twice.
  const seenIdsRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    const enabled = readSoundEnabled();
    soundEnabledRef.current = enabled;
    setSoundEnabled(enabled);
    return () => {
      if (ringTimerRef.current) clearTimeout(ringTimerRef.current);
    };
  }, []);

  const toggleSound = useCallback(() => {
    const next = !soundEnabledRef.current;
    soundEnabledRef.current = next;
    setSoundEnabled(next);
    try {
      window.localStorage.setItem(SOUND_STORAGE_KEY, next ? 'on' : 'off');
    } catch {
      // Storage blocked: the choice lasts for this page only.
    }
  }, []);

  const ringForArrivals = useCallback((items: NotificationItem[]) => {
    const seen = seenIdsRef.current;
    const arrivals = seen ? items.filter((item) => !item.read && !seen.has(item.id)) : [];
    const nextSeen = seen ?? new Set<string>();
    for (const item of items) nextSeen.add(item.id);
    seenIdsRef.current = nextSeen;
    if (arrivals.length === 0) return;

    setIsRinging(true);
    if (ringTimerRef.current) clearTimeout(ringTimerRef.current);
    ringTimerRef.current = setTimeout(() => setIsRinging(false), RING_DURATION_MS);

    // Sound is reserved for approval REQUESTS: something is blocked on this
    // person. An outcome notice shares the type but asks for nothing.
    const approval = arrivals.find((item) => item.type === 'approval' && !item.isOutcome);
    if (approval && soundEnabledRef.current) playNotificationChime(approval.id);

    if (!arrivals.some(replyHref)) return;
    // An open ticket list raises its unread-reply badges from the same rows (#14032).
    announceTicketRepliesArrived(replyArrivalCounts(arrivals));

    // A reply toasts unless its thread is already in front of the user (the
    // ticket on the page, or the reply carried in the dock). The session store
    // is loaded on demand: ordinary bell updates do not need it. A failure here
    // costs a toast, never the bell's own state.
    void import('../../stores/ticketSessionStore').then(({ useTicketSessionStore }) => {
      const { carried, pageTicketId } = useTicketSessionStore.getState();
      for (const { title, href } of replyToastsFor(arrivals, {
        carriedTicketId: carried?.ticketId ?? null, pageTicketId, lastToastAt: lastToastAt.current, now: Date.now(),
      })) {
        showToast({
          type: 'info', message: title,
          action: { label: stableT('layout.notifications.replyToast.open'), onClick: () => void navigateTo(href) },
        });
      }
    }).catch((err: unknown) => {
      console.warn('[NotificationCenter] reply toast skipped', err);
    });
  }, [stableT]);

  const fetchNotifications = useCallback(async () => {
    const mine = (lastAsked.current += 1);
    // Of two reads under way the later one wins, whichever answers first. Neither
    // may undo a change that is on its way: `change` reads again after it.
    const isOld = () => {
      if (changing.current > 0 || mine <= lastAnswered.current) return true;
      lastAnswered.current = mine;
      return false;
    };
    try {
      const response = await fetchWithAuth('/notifications');
      // Null for an ended session: the sign-in redirect handles it.
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      const data = await response.json();
      if (isOld()) return;
      const items = Array.isArray(data)
        ? data
        : Array.isArray(data?.notifications)
          ? data.notifications
          : [];
      const normalized = items.map((item: RawNotification, index: number) =>
        normalizeNotification(item, index)
      );
      normalized.sort(
        (a: NotificationItem, b: NotificationItem) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
      setNotifications(normalized);
      const loadedUnread = normalized.filter((item: NotificationItem) => !item.read).length;
      setBeyond(typeof data?.unreadCount === 'number'
        ? {
            unread: Math.max(0, data.unreadCount - loadedUnread),
            rows: Math.max(0, (typeof data.total === 'number' ? data.total : normalized.length) - normalized.length),
          }
        : null);
      setLoaded(true);
      setReadError(null);
      ringForArrivals(normalized);
    } catch (err) {
      // What was read before stays on screen.
      if (!isOld()) setReadError((before) => loadErrorFromThrown(err) ?? before);
    }
  }, [ringForArrivals]);

  const retry = useCallback(async () => {
    setRetrying(true);
    try {
      await fetchNotifications();
    } finally {
      setRetrying(false);
    }
  }, [fetchNotifications]);

  const { subscribe, unsubscribe } = useEventStream({
    onEvent: (event) => {
      if (event.type !== 'notification.created') return;
      // The event payload is intentionally content-free. It is only a nudge
      // to refetch the authoritative notification row from the API.
      if (liveDebounceRef.current) clearTimeout(liveDebounceRef.current);
      liveDebounceRef.current = setTimeout(() => {
        void fetchNotifications();
      }, LIVE_REFETCH_DEBOUNCE_MS);
    }
  });

  // Another surface read some of these rows (a thread marking its replies read).
  useEffect(() => {
    const refetch = () => { void fetchNotifications(); };
    window.addEventListener(NOTIFICATIONS_CHANGED_EVENT, refetch);
    return () => window.removeEventListener(NOTIFICATIONS_CHANGED_EVENT, refetch);
  }, [fetchNotifications]);

  useEffect(() => {
    fetchNotifications();
    // Keep polling as the reconnect and missed-while-offline reconciliation path.
    const interval = setInterval(fetchNotifications, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [fetchNotifications]);

  useEffect(() => {
    subscribe(NOTIFICATION_EVENTS);
    return () => {
      unsubscribe(NOTIFICATION_EVENTS);
      if (liveDebounceRef.current) clearTimeout(liveDebounceRef.current);
    };
  }, [subscribe, unsubscribe]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Reset the Clear-all arm state whenever the panel closes.
  useEffect(() => {
    if (!isOpen) setConfirmClear(false);
  }, [isOpen]);

  // Escape closes the panel and returns focus to the bell.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen]);

  useEffect(() => {
    notificationsRef.current = notifications;
  }, [notifications]);

  const loadedUnread = useMemo(
    () => notifications.filter((notification) => !notification.read).length,
    [notifications]
  );
  const unreadCount = loadedUnread + (beyond?.unread ?? 0);
  // A full page that nobody counted may not be all of them.
  const uncounted = beyond === null && loadedUnread >= PAGE_ROWS;
  const unreadDisplay = unreadCount > 99 ? '99+' : uncounted ? `${loadedUnread}+` : unreadCount.toString();
  /** Nothing was ever read, and the last try failed: no number may stand for that. */
  const unknown = !loaded && readError !== null;
  const totalRows = notifications.length + (beyond?.rows ?? 0);
  // Two literal calls, not one with a ternary key: the key-usage check reads literals.
  const soundLabel = soundEnabled ? t('layout.notifications.muteSound') : t('layout.notifications.unmuteSound');

  /** Sends a change whose result is already on screen, and takes it back if it fails. */
  const change = async (method: 'PATCH' | 'DELETE', body: unknown, undo: () => void) => {
    changing.current += 1;
    let failed = false;
    try {
      await runAction({
        request: () => method === 'DELETE'
          ? fetchWithAuth('/notifications', { method })
          : fetchWithAuth('/notifications/read', { method, body: JSON.stringify(body) }),
        errorFallback: method === 'DELETE' ? t('layout.notifications.clearFailed') : t('layout.notifications.changeFailed'),
      });
    } catch {
      // `runAction` said what went wrong, or the sign-in redirect is under way.
      undo();
      failed = true;
    } finally {
      changing.current -= 1;
      if (failed) mustReadAgain.current = true;
      // Reads from before or during the change do not count: make up for them. After
      // a failure only the server knows how the rows stand.
      if (changing.current === 0 && (mustReadAgain.current || lastAsked.current > lastAnswered.current)) {
        mustReadAgain.current = false;
        lastAnswered.current = lastAsked.current;
        void fetchNotifications();
      }
    }
  };

  const markNotificationRead = async (id: string, read: boolean) => {
    const previous = notificationsRef.current;
    const shouldUpdate = previous.some((notification) => notification.id === id && notification.read !== read);
    if (!shouldUpdate) return;

    setNotifications((prev) =>
      prev.map((notification) =>
        notification.id === id ? { ...notification, read } : notification
      )
    );

    await change('PATCH', { ids: [id], read }, () => {
      // Only this row: another change may have gone through meanwhile.
      setNotifications((now) => now.map((row) => (row.id === id ? { ...row, read: !read } : row)));
    });
  };

  const markAllRead = async () => {
    const previous = notificationsRef.current;
    if (previous.length === 0 || unreadCount === 0) return;

    setBeyond((prev) => prev && { ...prev, unread: 0 });
    setNotifications((prev) => prev.map((notification) => ({ ...notification, read: true })));

    await change('PATCH', { all: true, read: true }, () => {
      setNotifications(previous);
      setBeyond(beyond);
    });
  };

  const markAllUnread = async () => {
    const previous = notificationsRef.current;
    if (previous.length === 0 || unreadCount === totalRows) return;

    setBeyond((prev) => prev && { ...prev, unread: prev.rows });
    setNotifications((prev) => prev.map((notification) => ({ ...notification, read: false })));

    await change('PATCH', { all: true, read: false }, () => {
      setNotifications(previous);
      setBeyond(beyond);
    });
  };

  const clearAll = async () => {
    const previous = notificationsRef.current;
    if (previous.length === 0) return;

    setNotifications([]);
    setBeyond((prev) => prev && { unread: 0, rows: 0 });

    await change('DELETE', undefined, () => {
      setNotifications(previous);
      setBeyond(beyond);
    });
  };

  const handleNavigate = async (notification: NotificationItem) => {
    if (!notification.href) return;
    // The header persists across page changes, so the panel would stay open
    // over the page it just opened.
    setIsOpen(false);
    if (!notification.read) {
      await markNotificationRead(notification.id, true);
    }
    await navigateTo(notification.href);
  };

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        type="button"
        ref={triggerRef}
        onClick={() => setIsOpen(!isOpen)}
        className="relative rounded-md p-2 hover:bg-muted"
        aria-label={unknown ? t('layout.notifications.unknown') : unreadCount > 0 ? t('layout.notifications.ariaUnread', { count: unreadCount }) : t('layout.notifications.title')}
        title={unknown ? t('layout.notifications.unknown') : readError ? t('stateParts.error.refreshFailed') : undefined}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        data-ringing={isRinging ? 'true' : undefined}
      >
        <Bell className={cn('h-5 w-5', isRinging && 'bell-ring')} />
        {unknown && (
          <span className="absolute right-1 top-1 rounded-full bg-card text-muted-foreground" data-testid="notifications-unknown">
            <CircleAlert className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        )}
        {unreadCount > 0 && (
          <span className="absolute right-1 top-1 flex u-min-h-px-18 min-w-[18px] items-center justify-center rounded-full bg-destructive px-1 text-xs font-semibold text-destructive-foreground">
            {unreadDisplay}
          </span>
        )}
      </button>

      {isOpen && (
        // Below sm the bell is not the rightmost header control, so a panel
        // anchored to it ran off the left edge: span the viewport under the
        // header instead (h-16).
        <div
          data-testid="notification-panel"
          className="fixed inset-x-3 top-16 z-50 mt-2 rounded-md border bg-popover shadow-lg sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:w-[380px] sm:max-w-[calc(100vw-1.5rem)]"
        >
          <div className="flex items-start justify-between gap-4 border-b px-4 py-3">
            <div>
              <p className="text-sm font-semibold text-foreground">{t('layout.notifications.title')}</p>
              {loaded && (
                <p className="text-xs text-muted-foreground">
                  {t('layout.notifications.unread', { count: unreadCount })}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
              <button
                type="button"
                onClick={toggleSound}
                aria-pressed={!soundEnabled}
                aria-label={soundLabel}
                title={soundLabel}
                className="rounded-md border p-1 transition hover:bg-muted"
              >
                {soundEnabled ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
              </button>
              <button
                type="button"
                onClick={() => {
                  void markAllRead();
                }}
                disabled={notifications.length === 0 || unreadCount === 0}
                className={cn(
                  'rounded-md border px-2 py-1 transition hover:bg-muted',
                  (notifications.length === 0 || unreadCount === 0) &&
                    'cursor-not-allowed opacity-50'
                )}
              >
                {t('layout.notifications.markAllRead')}
              </button>
              <button
                type="button"
                onClick={() => {
                  void markAllUnread();
                }}
                disabled={notifications.length === 0 || unreadCount === totalRows}
                className={cn(
                  'rounded-md border px-2 py-1 transition hover:bg-muted',
                  (notifications.length === 0 || unreadCount === totalRows) &&
                    'cursor-not-allowed opacity-50'
                )}
              >
                {t('layout.notifications.markAllUnread')}
              </button>
              {confirmClear ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmClear(false);
                      void clearAll();
                    }}
                    className="rounded-md border border-destructive bg-destructive/10 px-2 py-1 font-medium text-destructive transition hover:bg-destructive/20"
                  >
                    {t('layout.notifications.confirmClear')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="rounded-md border px-2 py-1 transition hover:bg-muted"
                  >
                    {t('actions.cancel')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClear(true)}
                  disabled={notifications.length === 0}
                  className={cn(
                    'rounded-md border border-destructive/30 px-2 py-1 text-destructive transition hover:bg-destructive/10',
                    notifications.length === 0 && 'cursor-not-allowed opacity-50'
                  )}
                >
                  {t('layout.notifications.clearAll')}
                </button>
              )}
            </div>
          </div>

          <div className="max-h-96 overflow-y-auto">
            <StateRegion label={t('layout.notifications.title')}>
            {loaded && readError && (
              <div className="border-b p-3">
                {readError.retryable ? (
                  <ReadFailed
                    variant="warning"
                    message={t('stateParts.error.refreshFailed')}
                    onRetry={retry}
                    retrying={retrying}
                    testId="notifications-stale"
                  />
                ) : (
                  <ErrorState size="sm" title={t('stateParts.error.refreshFailed')} testId="notifications-stale" />
                )}
              </div>
            )}
            {!loaded && readError && !retrying ? (
              <div className="p-3">
                <LoadErrorState error={readError} onRetry={() => void retry()} title={t('layout.notifications.loadFailed')} size="sm" testId="notifications-error" />
              </div>
            ) : !loaded ? (
              <div className="px-4 py-6">
                <LoadingState layout="block" label={t('layout.notifications.loading')} testId="notifications-loading" />
              </div>
            ) : notifications.length === 0 ? (
              <div className="px-4 py-6 text-center text-sm text-muted-foreground">
                {t('layout.notifications.empty')}
              </div>
            ) : (
              notifications.map((notification) => {
                const config = typeConfig[notification.type];
                const Icon = config.icon;
                const timeLabel = notification.timeUnknown
                  ? t('layout.notifications.recently')
                  : formatRelativeTime(new Date(notification.createdAt));

                return (
                  // Plain row container: the navigation control and the
                  // mark-read control are siblings, never nested, so neither is
                  // an interactive element inside another (valid ARIA).
                  <div
                    key={notification.id}
                    className={cn(
                      'flex items-start gap-3 border-b px-4 py-3 transition hover:bg-muted/60',
                      !notification.read && 'bg-muted/40'
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        void handleNavigate(notification);
                      }}
                      className="flex min-w-0 flex-1 items-start gap-3 text-left"
                    >
                      <div
                        className={cn(
                          'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full',
                          config.className
                        )}
                      >
                        <Icon className="h-4 w-4" />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center justify-between gap-3">
                          <p className="truncate text-sm font-medium text-foreground">
                            {notification.title ||
                              t(/* i18n-dynamic */ typeConfig[notification.type].label)}
                          </p>
                          {!notification.read && (
                            <span className="h-2 w-2 shrink-0 rounded-full bg-primary" />
                          )}
                        </div>
                        {notification.message && (
                          // Clamped: a Wisp run report's body is the whole report (#11673); the thread shows it in full.
                          <p className="line-clamp-3 break-words text-xs text-muted-foreground">
                            {notification.message}
                          </p>
                        )}
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                          <span>{t(/* i18n-dynamic */ config.label)}</span>
                          <span aria-hidden="true">&middot;</span>
                          <span>{timeLabel}</span>
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void markNotificationRead(
                          notification.id,
                          !notification.read
                        );
                      }}
                      className="mt-0.5 shrink-0 rounded-md border px-2 py-1 text-xs transition hover:bg-muted"
                    >
                      {notification.read ? t('layout.notifications.markUnread') : t('layout.notifications.markRead')}
                    </button>
                  </div>
                );
              })
            )}
            </StateRegion>
          </div>

          <div className="border-t px-4 py-2">
            <a
              href="/settings/profile#notifications"
              onClick={(event) => {
                // Read before the claim: the hash that is already there fires no
                // hashchange, so the profile page would not scroll back to it.
                const alreadyThere = window.location.hash === event.currentTarget.hash;
                const section = document.getElementById(event.currentTarget.hash.slice(1));
                if (claimSamePageHashClick(event) && alreadyThere && section) {
                  scrollWithinNearest(section, { block: 'start' });
                }
                // As in handleNavigate: the panel would stay open over the page.
                // A modified click opens a tab and leaves this page as it is.
                if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) setIsOpen(false);
              }}
              className="text-xs font-medium text-primary hover:underline"
            >
              {t('layout.notifications.preferences')}
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
