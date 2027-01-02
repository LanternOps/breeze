import '@/lib/i18n';
import { usePageHistory } from '@/lib/usePageHistory';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { showToast } from '@/components/shared/Toast';
import { usePermissions } from '@/lib/permissions';
import { ActionError } from '@/lib/runAction';
import { useHashState } from '@/lib/useHashState';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useOrgStore } from '@/stores/orgStore';
import {
  getEndpointMessage,
  listEndpointMessages,
  resendEndpointMessage,
  retractEndpointMessage,
  type EndpointMessageDetail,
  type EndpointMessageListItem,
} from '@/lib/endpointMessages';
import EndpointMessageDetailView from './EndpointMessageDetailView';
import { RetractBadge, SeverityBadge, StatusSummary } from './messageBadges';
import { useMessageErrorText } from './useMessageErrorText';
import { randomUuid } from '@/lib/randomUuid';
import MaturityBadge from '../shared/MaturityBadge';
import { AccessDenied, loadErrorFromThrown, LoadErrorState, type LoadError } from '../shared/states';

const PAGE_SIZE = 50;
const UNREAD: LoadError = { kind: 'error', retryable: true };
const RESEND_ERROR_CODES = new Set(['retracted', 'body_purged', 'in_progress', 'idempotency_conflict', 'nothing_to_resend']);

// The selected batch lives in the URL hash (`#<id>`), per CLAUDE.md.
const idFromHash = (hash: string): string | null => (/^[0-9a-zA-Z-]{1,64}$/.test(hash) ? hash : null);

function toListItem(d: EndpointMessageDetail): EndpointMessageListItem {
  const { body: _body, deliveries: _deliveries, ...item } = d;
  return item;
}

export default function EndpointMessagesPage() {
  usePageHistory();
  const { t } = useTranslation('devices');
  const { can } = usePermissions();
  const canRead = can('endpoint_messages', 'read');
  const canSend = can('endpoint_messages', 'send');
  const errorText = useMessageErrorText();
  const organizations = useOrgStore((s) => s.organizations);
  const showOrg = useOrgScope().scope === 'all' && organizations.length > 1;

  const [items, setItems] = useState<EndpointMessageListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [listError, setListError] = useState<LoadError>(UNREAD);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedId, setSelectedId] = useHashState<string | null>(null, idFromHash);
  const [detail, setDetail] = useState<EndpointMessageDetail | null>(null);
  const [detailState, setDetailState] = useState<'idle' | 'loading' | 'ready' | 'error' | 'missing'>('idle');
  const [detailError, setDetailError] = useState<LoadError>(UNREAD);
  const [confirmRetract, setConfirmRetract] = useState(false);
  const [busy, setBusy] = useState(false);
  const detailSeq = useRef(0);
  // The selection after an await: a mutation's refresh must not replace a
  // different message the user selected meanwhile.
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;

  // Below `lg` the message stands under the whole list. A press leads to it, and
  // goes on leading there until its answer is drawn.
  const listRef = useRef<HTMLDivElement>(null);
  const shownRef = useRef<HTMLElement>(null);
  const [pressed, setPressed] = useState<{ id: string } | null>(null);
  const selectedRow = () => listRef.current?.querySelector<HTMLElement>('[aria-current="true"]') ?? null;

  const loadFirstPage = useCallback(async () => {
    try {
      const page = await listEndpointMessages({ limit: PAGE_SIZE });
      setItems(page.items);
      setNextCursor(page.nextCursor);
      setListState('ready');
    } catch (err) {
      setListError(loadErrorFromThrown(err) ?? UNREAD);
      setListState('error');
    }
  }, []);

  useEffect(() => {
    if (!canRead) return;
    setListState('loading');
    void loadFirstPage();
  }, [canRead, loadFirstPage]);

  const loadMore = async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const page = await listEndpointMessages({ limit: PAGE_SIZE, cursor: nextCursor });
      setItems((prev) => [...prev, ...page.items]);
      setNextCursor(page.nextCursor);
    } catch {
      showToast({ message: t('endpointMessages.history.loadFailed'), type: 'error' });
    } finally {
      setLoadingMore(false);
    }
  };

  const loadDetail = useCallback(async (id: string) => {
    const seq = ++detailSeq.current;
    try {
      const d = await getEndpointMessage(id);
      if (seq !== detailSeq.current) return;
      if (!d) {
        setDetail(null);
        setDetailState('missing');
        return;
      }
      setDetail(d);
      setDetailState('ready');
      // Keep the list row's counts and retracted flag in step with the detail.
      setItems((prev) => prev.map((i) => (i.id === d.id ? toListItem(d) : i)));
    } catch (err) {
      if (seq !== detailSeq.current) return;
      setDetailError(loadErrorFromThrown(err) ?? UNREAD);
      setDetailState('error');
    }
  }, []);

  useEffect(() => {
    if (!canRead || !selectedId) {
      detailSeq.current++;
      setDetail(null);
      setDetailState('idle');
      return;
    }
    setDetailState('loading');
    void loadDetail(selectedId);
  }, [canRead, selectedId, loadDetail]);

  useEffect(() => {
    const shown = shownRef.current;
    if (!pressed || !shown) return undefined;
    // Back or Forward chose another one meanwhile.
    if (pressed.id !== selectedId) { setPressed(null); return undefined; }
    const active = document.activeElement;
    // Some browsers do not focus a button that is tapped.
    const stillThere = active === selectedRow() || active === document.body;
    if (stillThere) scrollWithinNearest(shown, { block: 'start' });
    if (detailState === 'loading') {
      // Whoever scrolls while it is read is not brought back by the answer.
      const stay = () => setPressed(null);
      window.addEventListener('wheel', stay, { passive: true });
      window.addEventListener('touchmove', stay, { passive: true });
      return () => {
        window.removeEventListener('wheel', stay);
        window.removeEventListener('touchmove', stay);
      };
    }
    if (stillThere) shown.focus({ preventScroll: true });
    setPressed(null);
    return undefined;
  }, [pressed, detailState, selectedId]);

  const select = (id: string) => {
    window.location.hash = id;
    setSelectedId(id);
    // Not only in the effect that reads it: until then the state is of the message before.
    if (id !== selectedId) setDetailState('loading');
    if (window.matchMedia?.('(min-width: 1024px)').matches === false) setPressed({ id });
  };

  const backToList = () => {
    setPressed(null);
    // A message opened from its address can be missing in the list, or the list itself.
    const row = selectedRow();
    const target = row ?? listRef.current;
    if (!target) return;
    target.focus({ preventScroll: true });
    if (row) scrollWithinNearest(row);
    else scrollWithinNearest(target, { block: 'start' });
  };

  const handleRetract = async () => {
    if (!detail) return;
    setConfirmRetract(false);
    setBusy(true);
    try {
      await retractEndpointMessage(detail.id, {
        errorFallback: t('endpointMessages.history.messages.retractFailed'),
        friendly: errorText,
        successMessage: (data) => {
          const failed = data.results.filter((r) => r.status === 'failed').length;
          // Queued for the device: it is retracted once the device answers.
          const waiting = data.results.filter((r) => r.status === 'retracted' && r.via === 'command').length;
          if (waiting > 0) {
            return failed > 0
              ? t('endpointMessages.history.messages.retractWaitingPartial', { waiting, failed })
              : t('endpointMessages.history.messages.retractWaiting', { waiting });
          }
          return failed > 0
            ? t('endpointMessages.history.messages.retractPartial', { count: failed })
            : t('endpointMessages.history.messages.retractSuccess');
        },
      });
      if (selectedRef.current === detail.id) await loadDetail(detail.id);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ message: t('endpointMessages.history.messages.retractFailed'), type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleResend = async () => {
    if (!detail) return;
    setBusy(true);
    try {
      await resendEndpointMessage(detail.id, randomUuid(), {
        errorFallback: t('endpointMessages.history.messages.resendFailed'),
        friendly: (code) => (RESEND_ERROR_CODES.has(code) ? t(/* i18n-dynamic */ `endpointMessages.history.resendErrors.${code}`) : errorText(code)),
        successMessage: (data) => t('endpointMessages.history.messages.resendSuccess', { count: data.deviceCount }),
      });
      await Promise.all([selectedRef.current === detail.id ? loadDetail(detail.id) : Promise.resolve(), loadFirstPage()]);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ message: t('endpointMessages.history.messages.resendFailed'), type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  if (!canRead || (listState === 'error' && listError.kind === 'forbidden')) {
    return <AccessDenied message={t('endpointMessages.history.noAccess')} testId="endpoint-messages-no-access" />;
  }

  // What a screen reader says when the focus comes here.
  const shownLabel = detailState === 'missing' ? t('endpointMessages.history.notFound')
    : detailState === 'error' ? t('endpointMessages.history.detailLoadFailed')
    : detailState === 'ready' && detail ? detail.title ?? t('endpointMessages.history.purgedListTitle')
    : t('endpointMessages.history.title');

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">
          {t('endpointMessages.history.title')}
          <MaturityBadge feature="endpoint_messages" className="ml-2 align-middle" />
        </h1>
        <p className="text-sm text-muted-foreground">{t('endpointMessages.history.description')}</p>
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <div ref={listRef} tabIndex={-1} className="scroll-mt-4 space-y-2 focus:outline-hidden" data-testid="endpoint-message-list">
          {listState === 'loading' && <p className="text-sm text-muted-foreground">{t('endpointMessages.history.loading')}</p>}
          {listState === 'error' && (
            <LoadErrorState
              error={listError}
              title={t('endpointMessages.history.loadFailed')}
              onRetry={() => { setListState('loading'); void loadFirstPage(); }}
              testId="endpoint-messages-error"
            />
          )}
          {listState === 'ready' && items.length === 0 && <p className="text-sm text-muted-foreground">{t('endpointMessages.history.empty')}</p>}
          <ul className="space-y-2">
            {items.map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  data-testid={`endpoint-message-row-${m.id}`}
                  aria-current={m.id === selectedId ? 'true' : undefined}
                  onClick={() => select(m.id)}
                  className={`w-full rounded-md border px-3 py-2 text-left hover:bg-muted/50 ${m.id === selectedId ? 'border-primary bg-muted/40' : 'bg-background'}`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{m.title ?? t('endpointMessages.history.purgedListTitle')}</span>
                    <SeverityBadge severity={m.severity} />
                    <RetractBadge message={m} />
                    {m.aiInitiated && <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground/70 dark:text-muted-foreground">{t('endpointMessages.history.badgeAi')}</span>}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {formatDateTime(m.createdAt)} · {t('endpointMessages.history.devicesLabel', { count: m.deviceCount })}
                  </p>
                  {showOrg && (
                    <p className="break-words text-xs text-muted-foreground">{organizations.find((org) => org.id === m.orgId)?.name}</p>
                  )}
                  <StatusSummary message={m} />
                </button>
              </li>
            ))}
          </ul>
          {nextCursor && (
            <button
              type="button"
              data-testid="endpoint-message-load-more"
              disabled={loadingMore}
              onClick={() => void loadMore()}
              className="h-9 w-full rounded-md border text-sm hover:bg-muted disabled:opacity-50"
            >
              {loadingMore ? t('endpointMessages.history.loading') : t('endpointMessages.history.loadMore')}
            </button>
          )}
        </div>

        <section
          ref={shownRef}
          tabIndex={-1}
          aria-label={shownLabel}
          className="scroll-mt-4 focus:outline-hidden"
          data-testid="endpoint-message-shown"
        >
          {detailState !== 'idle' && (
            <button
              type="button"
              onClick={backToList}
              className="mb-4 inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted lg:hidden"
              data-testid="endpoint-message-back"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              {t('endpointMessages.history.backToList')}
            </button>
          )}
          {detailState === 'idle' && <p className="text-sm text-muted-foreground">{t('endpointMessages.history.selectPrompt')}</p>}
          {detailState === 'loading' && <p className="text-sm text-muted-foreground">{t('endpointMessages.history.loading')}</p>}
          {detailState === 'missing' && <p className="text-sm text-muted-foreground">{t('endpointMessages.history.notFound')}</p>}
          {detailState === 'error' && selectedId && (
            <LoadErrorState
              error={detailError}
              title={t('endpointMessages.history.detailLoadFailed')}
              onRetry={() => { setDetailState('loading'); void loadDetail(selectedId); }}
              testId="endpoint-message-error"
            />
          )}
          {detailState === 'ready' && detail && (
            <EndpointMessageDetailView
              detail={detail}
              showOrg={showOrg}
              canSend={canSend}
              busy={busy}
              onRetract={() => setConfirmRetract(true)}
              onResend={() => void handleResend()}
            />
          )}
        </section>
      </div>

      <ConfirmDialog
        open={confirmRetract}
        onClose={() => setConfirmRetract(false)}
        onConfirm={() => void handleRetract()}
        title={t('endpointMessages.history.retractConfirm.title')}
        message={t('endpointMessages.history.retractConfirm.message')}
        confirmLabel={t('endpointMessages.history.retractConfirm.confirm')}
        variant="warning"
        confirmTestId="endpoint-message-retract-confirm"
      />
    </div>
  );
}
