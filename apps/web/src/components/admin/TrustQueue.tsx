import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ShieldCheck } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { PageHeader } from '../shared/PageHeader';
import { EmptyState, ErrorState, LoadingState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
// Initializes the shared i18next singleton before the island renders translated text.
import '../../lib/i18n';
import { TrustClassifierBanner, type TrustQueueClassifier } from './TrustClassifierBanner';
import { TrustQueueList, type FraudFlagRestore, type TrustQueueRow } from './TrustQueueList';
import { TrustActionDialog, type TrustAction } from './TrustActionDialog';
import { codeOf, endsAdminPage, needsSecondFactor, secondFactorText } from './secondFactorNeeded';
import { codeLabel } from './serverCodeLabels';
import { DialogError, useDialogAction, type DialogActionOptions } from './useDialogAction';

/** What a suspension could not end, with what to do about it. The server says it beside its yes. */
type SuspendLeftovers = { billingCancelFailed?: boolean; billingCheckoutsCloseFailed?: boolean; remoteSessionTeardownFailures?: number };

function leftoversText(t: TFunction<'admin'>, name: string, left: SuspendLeftovers | null | undefined): string | null {
  const sessions = left?.remoteSessionTeardownFailures ?? 0;
  const parts = [
    left?.billingCancelFailed && t('admin.trustQueue.leftovers.subscription'),
    left?.billingCheckoutsCloseFailed && t('admin.trustQueue.leftovers.checkouts'),
    sessions > 0 && t('admin.trustQueue.leftovers.sessions', { count: sessions }),
  ].filter(Boolean);
  return parts.length > 0 ? t('admin.trustQueue.leftovers.message', { name, rest: parts.join(' ') }) : null;
}

const failedText = (t: TFunction<'admin'>, action: TrustAction): string => action === 'approve'
  ? t('admin.trustQueue.errors.approve')
  : action === 'restrict' ? t('admin.trustQueue.errors.restrict') : t('admin.trustQueue.errors.suspend');

type QueueResponse = {
  partners: TrustQueueRow[];
  nextCursor: string | null;
  classifier?: TrustQueueClassifier;
};

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'error';

/** What waits for a yes: the partner as it was when it was asked. */
type Question =
  | { kind: 'action'; row: TrustQueueRow; action: TrustAction }
  | { kind: 'override'; row: TrustQueueRow; reason: string }
  | { kind: 'restore'; row: TrustQueueRow; restorable: FraudFlagRestore };

export default function TrustQueue() {
  const { t } = useTranslation('admin');
  const [rows, setRows] = useState<TrustQueueRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  /** The last read was refused with this code, which asks for a second factor. */
  const [factorCode, setFactorCode] = useState<unknown>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  /** A further page that could not be read; the rows already loaded stay. */
  const [moreError, setMoreError] = useState<LoadError | null>(null);
  const [classifier, setClassifier] = useState<TrustQueueClassifier | undefined>(undefined);

  const [question, setQuestion] = useState<Question | null>(null);
  const { busy, error: questionError, run, clearError } = useDialogAction();
  const rootRef = useRef<HTMLDivElement>(null);
  // A partner who leaves the queue takes the button with them.
  const keepFocus = useFocusAfterAction(rootRef);
  /** The reasons typed for a question that was answered with no, by partner: offered again. */
  const keptReasons = useRef(new Map<string, string>());

  const readingMore = useRef(false);
  /** A signed-out session, or a 403 that does not ask for a second factor, ended the page. An answer that arrives after it is older, and changes nothing. */
  const lostAccess = useRef(false);
  const endPage = useCallback(() => {
    lostAccess.current = true;
    setQuestion(null);
    setLoadState('unauthorized');
  }, []);
  /** What stands as an error in the open window. */
  const errorInWindow = useRef<string | null>(null);
  useEffect(() => {
    errorInWindow.current = question ? questionError : null;
  }, [question, questionError]);
  /** A refusal is shown in its window. Once the page has ended there is none, so a toast says why. */
  const inWindow = (options: DialogActionOptions): DialogActionOptions => ({
    suppressErrorToast: (status, code, ...rest) =>
      !lostAccess.current && !endsAdminPage(status, code) && (options.suppressErrorToast?.(status, code, ...rest) ?? false),
  });
  /** Sends what the open window asks for. Closes it when that worked, and ends the page when the person may not be here. */
  const attempt = async (fallback: string, request: (options: DialogActionOptions) => Promise<void>) => {
    let code: string | undefined;
    const result = await run(fallback, (options) => request(inWindow(options)).catch((err: unknown) => {
      if (err instanceof ActionError) code = err.code;
      throw err;
    }));
    if (result.ok) setQuestion(null);
    else if (endsAdminPage(result.status, code)) endPage();
  };

  const loadPage = useCallback(async (cursor?: string) => {
    // One further page at a time: Load more and reading on can ask for the same one.
    if (cursor && readingMore.current) return;
    if (cursor) readingMore.current = true;
    if (cursor) setLoadingMore(true);
    else setLoadState('loading');
    setMoreError(null);
    setFactorCode(null);

    try {
      // Cards are requested with each bounded page. Expansion is therefore
      // instant and never triggers an unbounded per-row request waterfall.
      const url = `/admin/trust/queue?limit=50&card=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const response = await fetchWithAuth(url);
      if (lostAccess.current) return;
      const refusal: unknown = response.status === 403 ? await response.json().catch(() => null) : null;
      if (lostAccess.current) return;
      if (needsSecondFactor(response.status, codeOf(refusal))) {
        setFactorCode(codeOf(refusal));
        // Retry works once the person signed in again, in another tab too.
        if (cursor) setMoreError({ kind: 'error', retryable: true });
        else setLoadState('error');
        return;
      }
      if (endsAdminPage(response.status, codeOf(refusal))) {
        // The window goes with the page, and nobody may have read it yet.
        if (errorInWindow.current) showToast({ type: 'error', message: errorInWindow.current });
        endPage();
        return;
      }
      if (cursor && !response.ok) {
        setMoreError(loadErrorFromStatus(response.status, await response.json().catch(() => null)));
        return;
      }
      if (!response.ok) {
        setLoadState('error');
        return;
      }
      const body = await response.json() as QueueResponse;
      if (lostAccess.current) return;
      setRows((current) => cursor ? [...current, ...body.partners] : body.partners);
      setNextCursor(body.nextCursor);
      if (!cursor) setClassifier(body.classifier);
      setLoadState('ready');
    } catch (err) {
      if (cursor) setMoreError(loadErrorFromThrown(err));
      else setLoadState('error');
    } finally {
      if (cursor) readingMore.current = false;
      setLoadingMore(false);
    }
  }, [endPage]);

  useEffect(() => {
    void loadPage();
  }, [loadPage]);

  // No row is left, but the queue goes on: read the next page. A failed read
  // waits for Retry.
  const readOn = loadState === 'ready' && rows.length === 0 && nextCursor !== null;
  useEffect(() => {
    if (readOn && nextCursor) void loadPage(nextCursor);
  }, [readOn, nextCursor, loadPage]);

  const ask = (row: TrustQueueRow, action: TrustAction) => {
    keepFocus();
    clearError();
    setQuestion({ kind: 'action', row, action });
  };

  /** The window of an action was answered: sends it, or asks about the override first. */
  const answered = async ({ row, action }: Extract<Question, { kind: 'action' }>, reason: string, confirmEmail: string | null) => {
    if (action === 'approve' && row.trustState === 'restricted') {
      clearError();
      keptReasons.current.set(row.id, reason);
      setQuestion({ kind: 'override', row, reason });
      return;
    }
    await attempt(failedText(t, action), (options) => send(row, action, { reason, confirmEmail }, options));
  };

  /** Sends the action and shows its outcome in the row. Throws when it is refused. */
  const send = async (
    row: TrustQueueRow,
    action: TrustAction,
    { reason, confirmEmail = null, override }: { reason: string; confirmEmail?: string | null; override?: true },
    options?: DialogActionOptions,
  ) => {
    const endpoint = action === 'approve'
      ? `/admin/partners/${encodeURIComponent(row.id)}/trust/promote`
      : action === 'restrict'
        ? `/admin/partners/${encodeURIComponent(row.id)}/trust/restrict`
        : `/admin/partners/${encodeURIComponent(row.id)}/suspend-for-abuse`;
    const body = action === 'suspend'
      ? { reason, confirmEmail }
      : { reason, ...(override ? { override } : {}) };

    // A suspension is a state of the account. The trust state keeps its reason and its time.
    const change: Partial<TrustQueueRow> = action === 'suspend'
      ? { status: 'suspended' }
      : { trustState: 'restricted', trustReason: reason, trustChangedAt: new Date().toISOString() };
    const landed = () => setRows((current) => current.map((candidate) => candidate.id === row.id ? { ...candidate, ...change } : candidate));
    /** Stays until it is closed: somebody has to act on it. */
    const sayLeftovers = (answer: unknown) => {
      const message = action === 'suspend' ? leftoversText(t, row.name, answer as SuspendLeftovers | null) : null;
      if (message) showToast({ type: 'warning', duration: 0, message });
    };

    const answer = await runAction<unknown>({
      ...options,
      request: () => fetchWithAuth(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      errorFallback: failedText(t, action),
      friendly: (code) => code === 'partial_suspend'
        ? t('admin.trustQueue.partialSuspend', { name: row.name })
        : secondFactorText(t, code),
      successMessage: action === 'approve'
        ? t('admin.trustQueue.done.approve')
        : action === 'restrict'
          ? t('admin.trustQueue.done.restrict')
          : t('admin.trustQueue.done.suspend'),
    }).catch((err: unknown) => {
      // The partner is suspended all the same.
      if (err instanceof ActionError && (err.body as { error?: unknown } | undefined)?.error === 'partial_suspend') {
        landed();
        sayLeftovers(err.body);
      }
      throw err;
    });
    sayLeftovers(answer);

    if (action === 'approve') {
      setRows((current) => current.filter((candidate) => candidate.id !== row.id));
    } else {
      landed();
    }
  };

  // One question, then: returns the partner to the trust state it had before a
  // billing fraud flag restricted it, and stops the same billing objects from
  // restricting it again.
  const sendRestore = async (row: TrustQueueRow, restorable: FraudFlagRestore, options: DialogActionOptions) => {
    const { trustState } = await runAction<{ trustState: string }>({
      ...options,
      request: () => fetchWithAuth(`/admin/partners/${encodeURIComponent(row.id)}/trust/fraud-flag-restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ flagIds: restorable.flags.map((flag) => flag.id) }),
      }),
      errorFallback: t('admin.trustQueue.errors.restore'),
      friendly: (code) => secondFactorText(t, code),
      successMessage: t('admin.trustQueue.done.restore'),
    });
    if (trustState === 'trusted') {
      setRows((current) => current.filter((candidate) => candidate.id !== row.id));
    } else {
      setRows((current) => current.map((candidate) => candidate.id === row.id
        ? { ...candidate, trustState, fraudFlagRestore: null, trustChangedAt: new Date().toISOString() }
        : candidate));
    }
  };

  const askRestore = (row: TrustQueueRow) => {
    if (!row.fraudFlagRestore) return;
    keepFocus();
    clearError();
    setQuestion({ kind: 'restore', row, restorable: row.fraudFlagRestore });
  };

  const confirmed = async (asked: Exclude<Question, { kind: 'action' }>) => {
    if (asked.kind === 'override') await attempt(failedText(t, 'approve'), (options) => send(asked.row, 'approve', { reason: asked.reason, override: true }, options));
    else await attempt(t('admin.trustQueue.errors.restore'), (options) => sendRestore(asked.row, asked.restorable, options));
  };

  if (loadState === 'unauthorized') {
    return <p role="alert" className="rounded-lg border bg-card p-6" data-testid="trust-queue-requires-platform-admin">{t('admin.trustQueue.requiresPlatformAdmin')}</p>;
  }

  return (
    <div ref={rootRef} className="space-y-6">
      <PageHeader title={t('admin.trustQueue.title')} description={t('admin.trustQueue.description')} />

      <TrustClassifierBanner classifier={classifier} />

      <StateRegion label={t('admin.trustQueue.title')} className="space-y-6">
      {loadState === 'error' ? (
        <ErrorState testId="trust-queue-error" title={t('admin.trustQueue.loadFailed')} message={secondFactorText(t, factorCode)} onRetry={() => void loadPage()} />
      ) : loadState === 'loading' || (readOn && !moreError) ? (
        <LoadingState layout="rows" columns={6} label={t('admin.trustQueue.loading')} testId="trust-queue-loading" />
      ) : readOn ? null : rows.length === 0 ? (
        <EmptyState
          icon={<ShieldCheck />}
          title={t('admin.trustQueue.empty')}
          description={t('admin.trustQueue.emptyDescription')}
          testId="trust-queue-empty"
        />
      ) : (
        <TrustQueueList rows={rows} more={nextCursor !== null} onAction={ask} onRestore={askRestore} />
      )}

      {moreError && nextCursor && (
        <ErrorState
          testId="trust-queue-more-error"
          kind={moreError.kind === 'timeout' ? 'timeout' : 'error'}
          title={t('admin.trustQueue.loadMoreFailed')}
          message={secondFactorText(t, factorCode) ?? moreError.message}
          onRetry={moreError.retryable ? () => void loadPage(nextCursor) : undefined}
        />
      )}

      {loadState === 'ready' && nextCursor && !readOn && !moreError && (
        <div className="text-center">
          <button
            type="button"
            onClick={() => void loadPage(nextCursor)}
            disabled={loadingMore}
            className="rounded-md border bg-background px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-60"
          >
            {loadingMore ? t('admin.trustQueue.loadingMore') : t('admin.trustQueue.loadMore')}
          </button>
        </div>
      )}
      </StateRegion>

      {question?.kind === 'action' && (
        <TrustActionDialog
          action={question.action}
          partner={question.row}
          asksAgain={question.action === 'approve' && question.row.trustState === 'restricted'}
          initialReason={(question.action === 'approve' && keptReasons.current.get(question.row.id)) || ''}
          busy={busy}
          error={questionError}
          onClose={() => setQuestion(null)}
          onConfirm={(reason, confirmEmail) => void answered(question, reason, confirmEmail)}
        />
      )}

      {question && question.kind !== 'action' && (
        <ConfirmDialog
          open
          startOnCancel
          scrollBody
          onClose={() => {
            if (!busy) setQuestion(null);
          }}
          onConfirm={() => void confirmed(question)}
          variant="warning"
          title={question.kind === 'override' ? t('admin.trustQueue.override.title', { name: question.row.name }) : t('admin.trustQueue.restore.title', { name: question.row.name })}
          message={question.kind === 'override'
            ? t('admin.trustQueue.override.message', { name: question.row.name })
            : t('admin.trustQueue.restore.message', { name: question.row.name, state: codeLabel(t, 'trustState', question.restorable.previousTrustState) })}
          confirmLabel={question.kind === 'override' ? t('admin.trustQueue.override.confirm') : t('admin.trustQueue.actions.restore')}
          isLoading={busy}
          dialogTestId={`trust-queue-${question.kind}-dialog`}
          confirmTestId={`trust-queue-${question.kind}-confirm`}
        >
          {(question.kind === 'override' || questionError) && (
            <div className="space-y-3 text-sm">
              {question.kind === 'override' && (
                <p className="[overflow-wrap:anywhere]"><span className="font-medium">{t('admin.trustQueue.override.reason')}</span> {question.reason}</p>
              )}
              <DialogError message={questionError} />
            </div>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
