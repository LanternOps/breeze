import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Copy, Headphones, Link2, Plus, RefreshCw, X } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { runAction, ActionError } from '@/lib/runAction';
import { showToast } from '@/components/shared/Toast';
import { useDiscardGuard } from '@/components/settings/useDiscardGuard';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { Dialog } from '@/components/shared/Dialog';
import { EntityLink } from '@/components/shared/EntityLink';
import { OrgChoice } from '@/components/shared/OrgChoice';
import {
  ErrorState,
  LoadingState,
  StateRegion,
  loadErrorFromStatus,
  loadErrorFromThrown,
  type LoadError,
} from '@/components/shared/states';
import { formatNumber } from '@/lib/i18n/format';
import { formatDateTime, formatTime } from '@/lib/dateTimeFormat';
import { useHashState } from '@/lib/useHashState';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import AccessDenied from '@/components/shared/AccessDenied';
import { PageHeader } from '@/components/shared/PageHeader';
import { PermissionsRegion } from '@/components/shared/states/PermissionsRegion';
import ConnectDesktopButton from './ConnectDesktopButton';
import { useMayQuickSupport } from './remoteAccess';
import { useStableT } from '@/lib/i18n/useStableT';
import { replaceUrl } from '../../lib/replaceUrl';

/**
 * The copied link is pasted into email/chat, so it must be absolute. An API
 * without a configured public base returns a bare `/quick?code=…` path (#10508);
 * resolve it against this page's origin, which serves `/quick`.
 */
function toAbsoluteUrl(url: string): string {
  try {
    return new URL(url, window.location.origin).toString();
  } catch {
    return url;
  }
}

export type SupportSessionStatus =
  | 'pending'
  | 'claimed'
  | 'ready'
  | 'active'
  | 'ended'
  | 'expired';

export interface SupportSessionView {
  id: string;
  status: SupportSessionStatus;
  createdAt: string;
  codeExpiresAt: string;
  hardExpiresAt: string;
  deviceId: string | null;
  deviceOnline: boolean;
  attributedOrgId: string | null;
  attributionLabel: string | null;
  endedAt: string | null;
  endedReason: string | null;
  createdByUserId: string | null;
  /**
   * Present only while the session is pending and its code is inside its
   * TTL, only for a caller allowed to create Quick Support sessions, and only
   * for the caller's own partner's sessions (#11836). Absent otherwise — never null-with-a-meaning.
   */
  code?: string;
  landingUrl?: string;
  /** The caller may replace this session's code ("New code"). */
  canIssueNewCode?: boolean;
}

/** The create and "New code" responses. */
interface CreatedSupportSession {
  id: string;
  code: string;
  codeExpiresAt: string;
  hardExpiresAt: string;
  landingUrl: string;
}

/** What names a session in a question about it. */
interface SessionName {
  id: string;
  attributionLabel: string | null;
  attributedOrgId: string | null;
  createdAt: string | null;
}

/** A session whose code was made on this page. It is named by what was sent, for as long as it could not be read. */
type SessionMadeHere = CreatedSupportSession & SessionName;

/** What is known of a session at the moment End is pressed. */
type StatusRead =
  | { kind: 'read'; session: SupportSessionView }
  | { kind: 'gone' }
  | { kind: 'unknown' }
  /** The console session is over: the auth redirect handles it. */
  | { kind: 'signedOut' };

/** How many of the newest sessions are asked for; the server gives no more than 100. */
const LIST_LIMIT = 50;
const LIST_LIMIT_MAX = 100;

/** mm:ss for the code countdown; never negative. */
function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

const TERMINAL_STATUSES: ReadonlySet<SupportSessionStatus> = new Set<SupportSessionStatus>([
  'ended',
  'expired',
]);

/** A person's device is connected, or connecting right now: ending it cuts them off. */
const LIVE_STATUSES: ReadonlySet<SupportSessionStatus> = new Set<SupportSessionStatus>([
  'claimed',
  'ready',
  'active',
]);

/** `SupportSessionEndReason` of the API. A reason that is not here is not shown. */
const END_REASON_KEYS: Readonly<Record<string, string>> = {
  tech: 'sessionHistory.endReasons.operatorEnded',
  // The server infers this one from a device that stayed offline.
  end_user: 'quickSupport.endReasons.endUser',
  expired: 'quickSupport.endReasons.expired',
  error: 'quickSupport.endReasons.error',
};

const POLL_INTERVAL_MS = 3000;

/** End does not wait longer than this for the status; it asks instead. */
const END_READ_TIMEOUT_MS = 5000;

async function readStatus(sessionId: string): Promise<StatusRead> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<StatusRead>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: 'unknown' });
      abort.abort();
    }, END_READ_TIMEOUT_MS);
  });
  const read = async (): Promise<StatusRead> => {
    try {
      const response = await fetchWithAuth(`/remote/support-sessions/${sessionId}`, { signal: abort.signal });
      if (response.status === 404 || response.status === 403) return { kind: 'gone' };
      if (response.status === 401) return { kind: 'signedOut' };
      const session = response.ok ? ((await response.json()) as SupportSessionView | null) : null;
      return session && typeof session.status === 'string' ? { kind: 'read', session } : { kind: 'unknown' };
    } catch (err) {
      return { kind: loadErrorFromThrown(err) ? 'unknown' : 'signedOut' };
    }
  };
  try {
    return await Promise.race([read(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Technician-facing Quick Support console. A tech mints a one-time code, reads
 * it to the end user, and connects with the normal remote desktop viewer once
 * the ephemeral client has enrolled.
 *
 * The selected session lives in `window.location.hash` (repo convention for
 * transient selection state), so a tech who navigates away and comes back —
 * or reloads — lands back on the same session. Selection drives ONE detail
 * panel: the one-time code block is layered on top while the selected session
 * is pending and its code is live; the status/connect/end block below it is
 * shared by every state.
 *
 * Where the code comes from (#11836): the list and detail responses carry
 * `code` + `landingUrl` for as long as the session is pending and the code is
 * inside its TTL, so a reload no longer loses it. The create / "New code"
 * response is held in `created` only to show the code before the first poll
 * lands. Once the countdown reaches zero the code is hidden and "New code"
 * is offered (when the server says `canIssueNewCode`).
 *
 * Polling uses a recursive `setTimeout` held in a ref (same shape as
 * ConnectDesktopButton) rather than setInterval: it self-terminates on a
 * terminal status and never overlaps requests, so a session that ends while
 * the page stays open cannot leave a timer polling forever.
 */
function QuickSupportSessions() {
  const { t } = useTranslation('remote');
  // Effects use the stable translator so a locale change does not re-run them
  // (#3632); JSX keeps the plain `t` so rendered text still re-translates.
  const stableT = useStableT(t);
  const { organizations, currentOrgId } = useOrgStore();
  const ownUserId = useAuthStore((state) => state.user?.id);

  const [sessions, setSessions] = useState<SupportSessionView[]>([]);
  const [listLoaded, setListLoaded] = useState(false);
  const [listError, setListError] = useState<LoadError | null>(null);
  // Set when the list ends at the limit it was asked with: there may be more.
  const [listCutAt, setListCutAt] = useState<number | null>(null);
  const listLimitRef = useRef(LIST_LIMIT);
  const listRequestRef = useRef(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [attributedOrgId, setAttributedOrgId] = useState('');
  const [attributionLabel, setAttributionLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const formTitleId = useId();
  const { requestClose: closeForm, discardDialog } = useDiscardGuard({
    dirty: dialogOpen && attributionLabel.trim() !== '',
    busy: creating,
    // The address names the session beside the list; the window stays over each of them.
    closesOnHash: false,
    onClose: () => {
      setDialogOpen(false);
      setAttributionLabel('');
    },
  });
  const [ending, setEnding] = useState(false);
  // The status is being read once more because End was pressed.
  const [endReading, setEndReading] = useState(false);
  const endReadingRef = useRef(false);
  // The session the question "end it?" is about. `live` only when the page has just read that.
  const [endAsk, setEndAsk] = useState<(SessionName & { live: boolean }) | null>(null);
  const [reissuing, setReissuing] = useState(false);
  // Bumped by "New code": a reaper-expired session is pending again, and its
  // poller had stopped on the terminal status, so it must start over.
  const [pollNonce, setPollNonce] = useState(0);
  const [created, setCreated] = useState<SessionMadeHere | null>(null);
  // Wall clock for the code countdown; only ticks while a code is on screen.
  const [now, setNow] = useState(() => Date.now());
  // Freshest server view of the selected session, refreshed by the poller.
  // The last poll of the selected session failed; it is repeated all the same.
  const [detailError, setDetailError] = useState<LoadError | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<SupportSessionView | null>(null);
  // Selected session id, adopted from the hash post-mount (#2421 — never in a
  // useState initializer) and kept in sync with back/forward navigation.
  const [selectedId, setSelectedId] = useHashState<string | null>(null, (hash) => hash || undefined);

  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadSessions = useCallback(async () => {
    const request = ++listRequestRef.current;
    const limit = listLimitRef.current;
    try {
      const response = await fetchWithAuth(`/remote/support-sessions?limit=${limit}`);
      const data = await response.json().catch(() => null);
      if (!response.ok) throw loadErrorFromStatus(response.status, data);
      if (!Array.isArray(data?.sessions)) throw new Error('unexpected answer for the support sessions');
      if (request !== listRequestRef.current) return;
      setSessions(data.sessions);
      setListCutAt(data.sessions.length >= limit ? limit : null);
      setListError(null);
      setListLoaded(true);
    } catch (err) {
      if (request === listRequestRef.current) setListError(loadErrorFromThrown(err));
    }
  }, []);

  const showMoreSessions = () => {
    listLimitRef.current = LIST_LIMIT_MAX;
    void loadSessions();
  };

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  // Drop a detail payload belonging to a previously selected session so the
  // panel never shows one session's status under another's heading.
  useEffect(() => {
    setSelectedDetail((current) => (current && current.id === selectedId ? current : null));
    setDetailError(null);
  }, [selectedId]);

  const closeDetail = useCallback(() => {
    setSelectedDetail(null);
    setSelectedId(null);
    // Strip the fragment without leaving a bare "#" (and without a hashchange
    // round-trip — the state is already cleared above).
    replaceUrl(`${window.location.pathname}${window.location.search}`);
  }, [setSelectedId]);

  // Poll the selected session until it reaches a terminal state. The first pass
  // doubles as the loader for a hash-restored selection.
  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;

    const stopTimer = () => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };

    const poll = async () => {
      let terminal = false;
      try {
        const response = await fetchWithAuth(`/remote/support-sessions/${selectedId}`);
        if (response.ok) {
          const data = (await response.json()) as SupportSessionView;
          if (cancelled) return;
          if (data && typeof data.status === 'string') {
            setSelectedDetail(data);
            setDetailError(null);
            terminal = TERMINAL_STATUSES.has(data.status);
          } else {
            setDetailError({ kind: 'error', retryable: true });
          }
        } else if (response.status === 404 || response.status === 403) {
          // The hash now seeds selection on mount, so it can point at a session
          // that was deleted, hard-expired, or belongs to another org. Those
          // are definitively terminal — not transient — so give up polling,
          // clear the dead selection (closing the panel and stripping the
          // hash), and tell the tech why the panel vanished. Anything else
          // (5xx, and the network `catch` below) stays on the retry path.
          if (cancelled) return;
          stopTimer();
          closeDetail();
          showToast({ message: stableT('quickSupport.errors.notFound'), type: 'warning' });
          return;
        } else {
          const failure = loadErrorFromStatus(response.status, await response.json().catch(() => null));
          if (!cancelled) setDetailError(failure);
        }
      } catch (err) {
        // Transient: the panel says so, and the poll goes on.
        if (!cancelled) setDetailError(loadErrorFromThrown(err));
      }
      if (cancelled) return;
      if (terminal) {
        // Terminal: stop polling entirely and refresh the history list once.
        stopTimer();
        loadSessions();
        return;
      }
      pollTimerRef.current = setTimeout(poll, POLL_INTERVAL_MS);
    };

    poll();

    return () => {
      cancelled = true;
      stopTimer();
    };
  }, [selectedId, loadSessions, closeDetail, stableT, pollNonce]);

  const openSession = useCallback(
    (session: SupportSessionView) => {
      // Seed from the list row so the panel is populated before the first poll.
      setSelectedDetail(session);
      setSelectedId(session.id);
      window.location.hash = session.id;
    },
    [setSelectedId],
  );

  const copy = useCallback(
    async (value: string, successMessage: string) => {
      try {
        await navigator.clipboard.writeText(value);
        showToast({ message: successMessage, type: 'success' });
      } catch {
        showToast({ message: t('quickSupport.code.copyFailed'), type: 'error' });
      }
    },
    [t],
  );

  // The chosen organization can leave the list while the form is open: the form then shows none, and none is sent.
  const formOrgId = organizations.some((org) => org.id === attributedOrgId) ? attributedOrgId : '';

  const handleCreate = useCallback(async () => {
    setCreating(true);
    try {
      const trimmedLabel = attributionLabel.trim();
      const body: { attributedOrgId?: string; attributionLabel?: string } = {};
      if (formOrgId) body.attributedOrgId = formOrgId;
      if (trimmedLabel) body.attributionLabel = trimmedLabel;

      const session = await runAction<CreatedSupportSession>({
        request: () =>
          fetchWithAuth('/remote/support-sessions', {
            method: 'POST',
            body: JSON.stringify(body),
          }),
        errorFallback: t('quickSupport.errors.create'),
        parseSuccess: (data) => {
          const parsed = data as CreatedSupportSession | null;
          if (!parsed?.id || !parsed?.code) throw new Error('malformed_create_response');
          return parsed;
        },
      });

      setCreated({
        ...session,
        attributionLabel: trimmedLabel || null,
        attributedOrgId: formOrgId || null,
        createdAt: new Date().toISOString(),
      });
      setSelectedDetail(null);
      setSelectedId(session.id);
      window.location.hash = session.id;
      setDialogOpen(false);
      setAttributionLabel('');
      loadSessions();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ message: t('quickSupport.errors.create'), type: 'error' });
      }
    } finally {
      setCreating(false);
    }
  }, [formOrgId, attributionLabel, loadSessions, setSelectedId, t]);

  const handleEnd = useCallback(
    async (sessionId: string) => {
      setEnding(true);
      try {
        await runAction({
          request: () =>
            fetchWithAuth(`/remote/support-sessions/${sessionId}/end`, { method: 'POST' }),
          errorFallback: t('quickSupport.end.error'),
          successMessage: t('quickSupport.end.success'),
        });
        setSelectedDetail((current) =>
          current && current.id === sessionId
            ? { ...current, status: 'ended' as const }
            : current,
        );
        loadSessions();
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) return;
        if (err instanceof ActionError && err.status === 409) {
          // Already ended server-side — reconcile the view instead of leaving a
          // stale "in progress" panel with a dead End button.
          showToast({ message: t('quickSupport.end.alreadyEnded'), type: 'warning' });
          loadSessions();
          return;
        }
        if (!(err instanceof ActionError)) {
          showToast({ message: t('quickSupport.end.error'), type: 'error' });
        }
      } finally {
        setEnding(false);
      }
    },
    [loadSessions, t],
  );

  // Somebody may have joined since the last poll, so the status is read once
  // more. Only a session that is still waiting is ended without a question.
  const askOrEnd = async (known: SessionName) => {
    if (endReadingRef.current) return;
    endReadingRef.current = true;
    setEndReading(true);
    const outcome = await readStatus(known.id);
    endReadingRef.current = false;
    setEndReading(false);

    if (outcome.kind === 'signedOut') return;
    if (outcome.kind === 'gone') {
      if (selectedIdRef.current === known.id) closeDetail();
      showToast({ message: t('quickSupport.errors.notFound'), type: 'warning' });
      return;
    }
    if (outcome.kind === 'unknown') {
      setEndAsk({ ...known, live: false });
      return;
    }
    const { session } = outcome;
    if (selectedIdRef.current === session.id) {
      setSelectedDetail(session);
      setDetailError(null);
    }
    if (TERMINAL_STATUSES.has(session.status)) {
      showToast({ message: t('quickSupport.end.alreadyEnded'), type: 'warning' });
      loadSessions();
      return;
    }
    if (session.status === 'pending') await handleEnd(session.id);
    else setEndAsk({ ...session, live: LIVE_STATUSES.has(session.status) });
  };

  const handleNewCode = useCallback(
    async (sessionId: string) => {
      setReissuing(true);
      try {
        const fresh = await runAction<CreatedSupportSession>({
          request: () =>
            fetchWithAuth(`/remote/support-sessions/${sessionId}/code`, { method: 'POST' }),
          errorFallback: t('quickSupport.code.newCodeError'),
          successMessage: t('quickSupport.code.newCodeSuccess'),
          parseSuccess: (data) => {
            const parsed = data as CreatedSupportSession | null;
            if (!parsed?.id || !parsed?.code) throw new Error('malformed_new_code_response');
            return parsed;
          },
        });
        setCreated((current) => ({
          attributionLabel: null,
          attributedOrgId: null,
          createdAt: null,
          ...(current?.id === sessionId ? current : {}),
          ...fresh,
        }));
        setNow(Date.now());
        setPollNonce((n) => n + 1);
        // A reaper-expired session is pending again; reflect it before the
        // next poll so the panel does not flash the old state.
        setSelectedDetail((current) =>
          current && current.id === sessionId
            ? {
                ...current,
                status: 'pending' as const,
                code: fresh.code,
                landingUrl: fresh.landingUrl,
                codeExpiresAt: fresh.codeExpiresAt,
                endedAt: null,
                endedReason: null,
                canIssueNewCode: true,
              }
            : current,
        );
        loadSessions();
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) return;
        if (err instanceof ActionError && err.status === 409) {
          // Claimed or ended in the meantime: refresh so the panel shows why.
          loadSessions();
          return;
        }
        if (!(err instanceof ActionError)) {
          showToast({ message: t('quickSupport.code.newCodeError'), type: 'error' });
        }
      } finally {
        setReissuing(false);
      }
    },
    [loadSessions, t],
  );

  // The form starts from the organization in the header, never from the last session's.
  const openForm = () => {
    setAttributedOrgId(organizations.some((org) => org.id === currentOrgId) ? (currentOrgId ?? '') : '');
    setDialogOpen(true);
  };

  const orgNameOf = (session: Pick<SessionName, 'attributedOrgId'>): string | undefined =>
    organizations.find((org) => org.id === session.attributedOrgId)?.name;

  const statusLabel = (status: SupportSessionStatus): string => {
    switch (status) {
      case 'pending':
        return t('quickSupport.status.pending');
      case 'claimed':
        return t('quickSupport.status.claimed');
      case 'ready':
        return t('quickSupport.status.ready');
      case 'active':
        return t('quickSupport.status.active');
      case 'ended':
        return t('quickSupport.status.ended');
      case 'expired':
        return t('quickSupport.status.expired');
      default:
        return status;
    }
  };

  const statusClass = (status: SupportSessionStatus): string => {
    if (status === 'ready' || status === 'active') return 'text-green-600 dark:text-green-500';
    if (status === 'ended' || status === 'expired') return 'text-muted-foreground';
    return 'text-amber-600 dark:text-amber-500';
  };

  // Poll payload wins; the list row is the stand-in while a hash-restored
  // selection waits for its first detail response.
  const selectedSession: SupportSessionView | null =
    selectedDetail && selectedDetail.id === selectedId
      ? selectedDetail
      : (sessions.find((session) => session.id === selectedId) ?? null);

  // The code on screen: the server's copy (survives reloads) or the one just
  // minted in this page load, whichever expires later — so a poll that left
  // before a "New code" landed cannot put the replaced code back up.
  const createdForSelected = created && created.id === selectedId ? created : null;
  const serverCode =
    selectedSession?.code && selectedSession.landingUrl
      ? {
          code: selectedSession.code,
          landingUrl: selectedSession.landingUrl,
          codeExpiresAt: selectedSession.codeExpiresAt,
        }
      : null;
  const createdStillPending =
    createdForSelected && (selectedSession?.status ?? 'pending') === 'pending' ? createdForSelected : null;
  const codeSource =
    serverCode && createdStillPending
      ? Date.parse(createdStillPending.codeExpiresAt) > Date.parse(serverCode.codeExpiresAt)
        ? createdStillPending
        : serverCode
      : (serverCode ?? createdStillPending);
  const codeMsLeft = codeSource ? Date.parse(codeSource.codeExpiresAt) - now : 0;
  const shownCode = codeSource && codeMsLeft > 0 ? codeSource : null;

  // A session from a link is not known until it has been read: it has no status yet.
  // One that was just created here is pending.
  const isKnown = selectedSession !== null || createdForSelected !== null;
  const currentStatus: SupportSessionStatus = selectedSession?.status ?? 'pending';
  const isTerminal = TERMINAL_STATUSES.has(currentStatus);
  const canIssueNewCode = selectedSession?.canIssueNewCode ?? Boolean(createdForSelected);
  // The session is waiting on a code that has run out (whether or not the
  // server has expired the session yet), as opposed to one that never had a
  // readable code here (created before codes were kept, or not ours to read).
  const codeLapsed =
    !shownCode
    && (currentStatus === 'pending' || canIssueNewCode)
    && (codeSource !== null
      || (selectedSession ? Date.parse(selectedSession.codeExpiresAt) <= now : false));

  // Tick the countdown (and the lapse check) only while it can change.
  const clockRunning =
    (Boolean(selectedId) && (currentStatus === 'pending' || canIssueNewCode))
    || sessions.some((session) => Boolean(session.code));
  useEffect(() => {
    if (!clockRunning) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [clockRunning]);
  const canConnect = Boolean(
    selectedSession?.deviceId && selectedSession.deviceOnline && !isTerminal,
  );

  const endReasonKey =
    isTerminal && selectedSession?.endedReason && Object.hasOwn(END_REASON_KEYS, selectedSession.endedReason)
      ? END_REASON_KEYS[selectedSession.endedReason]
      : undefined;

  return (
    <div className="space-y-6">
      {endAsk && (
        <ConfirmDialog
          open
          onClose={() => setEndAsk(null)}
          onConfirm={() => void handleEnd(endAsk.id).then(() => setEndAsk(null))}
          title={endAsk.live ? t('quickSupport.end.confirmTitle') : t('quickSupport.end.confirmUnknownTitle')}
          message={
            <>
              <span className="block font-medium text-foreground">
                {[
                  endAsk.attributionLabel || t('quickSupport.list.unlabeled'),
                  orgNameOf(endAsk),
                  endAsk.createdAt && formatDateTime(endAsk.createdAt),
                ].filter(Boolean).join(' · ')}
              </span>
              <span className="mt-2 block">
                {endAsk.live ? t('quickSupport.end.confirmMessage') : t('quickSupport.end.confirmUnknownMessage')}
              </span>
            </>
          }
          confirmLabel={t('quickSupport.end.button')}
          isLoading={ending}
          confirmTestId="quick-support-end-confirm"
          dialogTestId="quick-support-end-dialog"
        />
      )}
      <PageHeader
        title={t('quickSupport.title')}
        description={t('quickSupport.subtitle')}
        actions={
          <button
            type="button"
            data-testid="quick-support-new"
            onClick={openForm}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
          >
            <Plus className="h-4 w-4" />
            {t('quickSupport.newSession')}
          </button>
        }
      />

      <Dialog
        open={dialogOpen}
        onClose={closeForm}
        title={t('quickSupport.form.title')}
        labelledBy={formTitleId}
        maxWidth="md"
        className="p-6"
      >
        <div className="flex items-start justify-between gap-4">
          <h2 id={formTitleId} className="flex items-center gap-2 text-lg font-semibold">
            <Headphones className="h-5 w-5" />
            {t('quickSupport.form.title')}
          </h2>
          <button
            type="button"
            onClick={closeForm}
            aria-disabled={creating || undefined}
            aria-label={t('common:actions.close')}
            className="text-muted-foreground transition hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 space-y-4">
          <div>
            <OrgChoice
              id="quick-support-org"
              label={t('quickSupport.form.attributionOrg')}
              options={organizations}
              first={{ id: '', name: t('quickSupport.form.attributionOrgNone') }}
              value={formOrgId}
              onChange={setAttributedOrgId}
              className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              {t('quickSupport.form.attributionOrgHint')}
            </p>
          </div>

          <div>
            <label
              htmlFor="quick-support-label"
              className="block text-sm font-medium"
            >
              {t('quickSupport.form.attributionLabel')}
            </label>
            <input
              id="quick-support-label"
              type="text"
              maxLength={200}
              value={attributionLabel}
              onChange={(e) => setAttributionLabel(e.target.value)}
              placeholder={t('quickSupport.form.attributionLabelPlaceholder')}
              className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
            />
          </div>
        </div>

        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={closeForm}
            aria-disabled={creating || undefined}
            className="rounded-md border px-4 py-2 text-sm transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            data-testid="quick-support-create"
            disabled={creating}
            onClick={handleCreate}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:opacity-50"
          >
            {creating ? t('quickSupport.form.submitting') : t('quickSupport.form.submit')}
          </button>
        </div>
      </Dialog>
      {discardDialog}

      {selectedId && (
        <div data-testid="quick-support-detail" className="rounded-lg border bg-card p-6">
          <div className="flex items-start justify-between gap-4">
            <h2 className="text-lg font-semibold">
              {shownCode ? t('quickSupport.code.heading') : t('quickSupport.detail.heading')}
            </h2>
            <button
              type="button"
              onClick={closeDetail}
              aria-label={t('quickSupport.detail.close')}
              className="text-muted-foreground transition hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <StateRegion label={t('quickSupport.detail.heading')}>
          {!isKnown && (
            <div className="mt-4">
              {detailError ? (
                <ErrorState
                  testId="quick-support-detail-error"
                  title={t('quickSupport.errors.detail')}
                  message={detailError.message}
                  kind={detailError.kind === 'timeout' ? 'timeout' : 'error'}
                  onRetry={() => {
                    setDetailError(null);
                    setPollNonce((n) => n + 1);
                  }}
                />
              ) : (
                <LoadingState layout="record" testId="quick-support-detail-loading" />
              )}
            </div>
          )}

          {isKnown && (
          <>
          {shownCode ? (
            <>
              <div
                data-testid="quick-support-code"
                className="mt-4 font-mono text-4xl font-bold tracking-[0.2em] sm:text-5xl"
              >
                {shownCode.code}
              </div>

              <p className="mt-3 text-sm text-muted-foreground">
                {t('quickSupport.code.visibleWhilePending')}
              </p>

              <p className="mt-3 text-sm text-muted-foreground">
                <span data-testid="quick-support-code-countdown" className="font-medium text-foreground">
                  {t('quickSupport.code.expiresIn', { time: formatCountdown(codeMsLeft) })}
                </span>
                {' · '}
                {t('quickSupport.code.expires', {
                  time: formatDateTime(shownCode.codeExpiresAt),
                })}
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                {t('quickSupport.code.instructions')}
              </p>
              <p
                data-testid="quick-support-landing-link"
                className="mt-2 break-all font-mono text-xs text-muted-foreground"
              >
                {toAbsoluteUrl(shownCode.landingUrl)}
              </p>

              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  data-testid="quick-support-copy-code"
                  onClick={() => copy(shownCode.code, t('quickSupport.code.copiedCode'))}
                  className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm transition hover:bg-muted"
                >
                  <Copy className="h-4 w-4" />
                  {t('quickSupport.code.copyCode')}
                </button>
                <button
                  type="button"
                  data-testid="quick-support-copy-link"
                  onClick={() => copy(toAbsoluteUrl(shownCode.landingUrl), t('quickSupport.code.copiedLink'))}
                  className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm transition hover:bg-muted"
                >
                  <Link2 className="h-4 w-4" />
                  {t('quickSupport.code.copyLink')}
                </button>
                {canIssueNewCode && selectedId && (
                  <button
                    type="button"
                    data-testid="quick-support-new-code"
                    disabled={reissuing}
                    onClick={() => handleNewCode(selectedId)}
                    className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm transition hover:bg-muted disabled:opacity-50"
                  >
                    <RefreshCw className="h-4 w-4" />
                    {reissuing ? t('quickSupport.code.newCodeSubmitting') : t('quickSupport.code.newCode')}
                  </button>
                )}
              </div>
            </>
          ) : codeLapsed || currentStatus === 'pending' ? (
            <div className="mt-2 space-y-3">
              {codeLapsed ? (
                <div
                  data-testid="quick-support-code-expired"
                  className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{t('quickSupport.code.expired')}</span>
                </div>
              ) : (
                <p data-testid="quick-support-no-code" className="text-sm text-muted-foreground">
                  {t('quickSupport.detail.noCode')}
                </p>
              )}
              {canIssueNewCode && selectedId && (
                <button
                  type="button"
                  data-testid="quick-support-new-code"
                  disabled={reissuing}
                  onClick={() => handleNewCode(selectedId)}
                  className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:opacity-50"
                >
                  <RefreshCw className="h-4 w-4" />
                  {reissuing ? t('quickSupport.code.newCodeSubmitting') : t('quickSupport.code.newCode')}
                </button>
              )}
            </div>
          ) : null}

          {selectedSession && (
            <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
              <div>
                <dt className="text-xs text-muted-foreground">
                  {t('quickSupport.detail.attribution')}
                </dt>
                <dd className="mt-0.5 truncate font-medium">
                  {selectedSession.attributionLabel || t('quickSupport.list.unlabeled')}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">
                  {t('quickSupport.list.columnCreated')}
                </dt>
                <dd className="mt-0.5">{formatDateTime(selectedSession.createdAt)}</dd>
              </div>
              {selectedSession.createdByUserId && (
                <div>
                  <dt className="text-xs text-muted-foreground">{t('quickSupport.detail.startedBy')}</dt>
                  <dd className="mt-0.5" data-testid="quick-support-started-by">
                    {selectedSession.createdByUserId === ownUserId
                      ? t('quickSupport.detail.you')
                      : t('quickSupport.detail.anotherUser')}
                  </dd>
                </div>
              )}
              {selectedSession.attributedOrgId && orgNameOf(selectedSession) && (
                <div>
                  <dt className="text-xs text-muted-foreground">{t('common:labels.organization')}</dt>
                  <dd className="mt-0.5">
                    <EntityLink kind="org" id={selectedSession.attributedOrgId} name={orgNameOf(selectedSession)!} />
                  </dd>
                </div>
              )}
              {selectedSession.endedAt && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('quickSupport.list.columnEnded')}
                  </dt>
                  <dd className="mt-0.5">{formatDateTime(selectedSession.endedAt)}</dd>
                </div>
              )}
              {endReasonKey && (
                <div>
                  <dt className="text-xs text-muted-foreground">{t('quickSupport.detail.endReason')}</dt>
                  <dd className="mt-0.5" data-testid="quick-support-end-reason">{t(/* i18n-dynamic */ endReasonKey)}</dd>
                </div>
              )}
            </dl>
          )}

          <div className="mt-6 border-t pt-4">
            <h3 className="text-sm font-medium text-muted-foreground">
              {t('quickSupport.status.heading')}
            </h3>
            <p
              data-testid="quick-support-status"
              className={`mt-1 text-base font-medium ${statusClass(currentStatus)}`}
            >
              {statusLabel(currentStatus)}
            </p>
            {detailError && !isTerminal && (
              <p role="status" data-testid="quick-support-status-stale" className="mt-1 text-sm text-warning">
                {t('quickSupport.status.stale')}
              </p>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-2">
              {canConnect && selectedSession?.deviceId ? (
                <span data-testid="quick-support-connect">
                  <ConnectDesktopButton deviceId={selectedSession.deviceId} compact standalone />
                </span>
              ) : (
                !isTerminal && (
                  <span className="text-sm text-muted-foreground">
                    {t('quickSupport.connect.waitingForDevice')}
                  </span>
                )
              )}
              {!isTerminal && (
                <button
                  type="button"
                  data-testid="quick-support-end"
                  disabled={ending}
                  // Not `disabled`: the focus stays here while the status is read, and comes back after the question.
                  aria-disabled={endReading || undefined}
                  aria-busy={endReading || undefined}
                  onClick={() => {
                    const known = selectedSession ?? createdForSelected;
                    if (known) void askOrEnd(known);
                  }}
                  className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm text-red-600 transition hover:bg-red-50 disabled:opacity-50 aria-disabled:opacity-50 dark:text-red-400 dark:hover:bg-red-950"
                >
                  <X className="h-4 w-4" />
                  {t('quickSupport.end.button')}
                </button>
              )}
            </div>
          </div>
          </>
          )}
          </StateRegion>
        </div>
      )}

      <div className="rounded-lg border bg-card">
        <div className="border-b px-6 py-4">
          <h2 className="font-semibold">{t('quickSupport.list.heading')}</h2>
        </div>
        <div data-testid="quick-support-list" className="divide-y">
          <StateRegion label={t('quickSupport.list.heading')}>
            {listError && (
              <div className="px-6 py-4">
                <ErrorState
                  testId="quick-support-list-error"
                  title={t('quickSupport.errors.list')}
                  message={listError.message}
                  kind={listError.kind === 'timeout' ? 'timeout' : 'error'}
                  onRetry={
                    listError.retryable
                      ? () => {
                          setListError(null);
                          void loadSessions();
                        }
                      : undefined
                  }
                />
              </div>
            )}
            {!listError && !listLoaded && (
              <LoadingState layout="rows" columns={2} testId="quick-support-list-loading" />
            )}
          </StateRegion>
          {!listError && listLoaded && sessions.length === 0 && (
            <p className="px-6 py-4 text-sm text-muted-foreground">
              {t('quickSupport.list.empty')}
            </p>
          )}
          {sessions.map((session) => (
            <button
              key={session.id}
              type="button"
              data-testid="quick-support-row"
              title={t('quickSupport.list.openSession')}
              aria-current={session.id === selectedId ? 'true' : undefined}
              onClick={() => openSession(session)}
              className={`flex w-full flex-wrap items-center justify-between gap-3 px-6 py-3 text-left text-sm transition hover:bg-muted ${
                session.id === selectedId ? 'bg-muted' : ''
              }`}
            >
              {/* Spans, not <p>: a button may only contain phrasing content. */}
              <span className="min-w-0">
                <span className="block truncate font-medium">
                  {session.attributionLabel || t('quickSupport.list.unlabeled')}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {t('quickSupport.list.columnCreated')}: {formatDateTime(session.createdAt)}
                  {session.endedAt
                    ? ` · ${t('quickSupport.list.columnEnded')}: ${formatTime(session.endedAt)}`
                    : ''}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-3">
                {session.code && Date.parse(session.codeExpiresAt) > now && (
                  <span
                    data-testid="quick-support-row-code"
                    className="font-mono text-sm font-semibold tracking-wider"
                  >
                    {session.code}
                  </span>
                )}
                <span className={`text-xs font-medium ${statusClass(session.status)}`}>
                  {statusLabel(session.status)}
                </span>
              </span>
            </button>
          ))}
          {listCutAt !== null && (
            <div
              data-testid="quick-support-list-cut"
              className="flex flex-wrap items-center justify-between gap-3 px-6 py-3 text-sm text-muted-foreground"
            >
              <span>{t('quickSupport.list.cut', { shown: formatNumber(listCutAt) })}</span>
              {listCutAt < LIST_LIMIT_MAX && (
                <button
                  type="button"
                  data-testid="quick-support-list-more"
                  onClick={showMoreSessions}
                  className="rounded-md border px-3 py-1.5 transition hover:bg-muted"
                >
                  {t('quickSupport.list.more')}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The page for those who may make a code. Nothing is asked for anyone else. */
export default function QuickSupportPage() {
  const { t } = useTranslation('remote');
  const may = useMayQuickSupport();
  return (
    <div className={may ? undefined : 'space-y-6'}>
      {!may && <PageHeader title={t('quickSupport.title')} description={t('quickSupport.subtitle')} />}
      {/* Around the page as well: after a Retry the keyboard goes on from its heading. */}
      <PermissionsRegion label={t('quickSupport.title')} pending={may === undefined} testId="quick-support">
        {may ? <QuickSupportSessions /> : <AccessDenied testId="quick-support-denied" />}
      </PermissionsRegion>
    </div>
  );
}
