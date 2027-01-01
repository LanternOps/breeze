import { useCallback, useEffect, useRef, useState } from 'react';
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
import { DialogError, useDialogAction, type DialogActionOptions } from './useDialogAction';

/** What a suspension could not end, with what to do about it. The server says it beside its yes. */
type SuspendLeftovers = { billingCancelFailed?: boolean; billingCheckoutsCloseFailed?: boolean; remoteSessionTeardownFailures?: number };

function leftoversText(name: string, left: SuspendLeftovers | null | undefined): string | null {
  const sessions = left?.remoteSessionTeardownFailures ?? 0;
  const parts = [
    left?.billingCancelFailed && 'Its subscription could not be canceled and may still be charged. Cancel it in Stripe.',
    left?.billingCheckoutsCloseFailed && 'Its open checkouts could not be closed. Close them in Stripe.',
    sessions > 0 && `The remote sessions of ${sessions} ${sessions === 1 ? 'user' : 'users'} could not be ended. End them by hand.`,
  ].filter(Boolean);
  return parts.length > 0 ? `${name} is suspended, but not everything was ended. ${parts.join(' ')}` : null;
}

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

  const loadPage = useCallback(async (cursor?: string) => {
    // One further page at a time: Load more and reading on can ask for the same one.
    if (cursor && readingMore.current) return;
    if (cursor) readingMore.current = true;
    if (cursor) setLoadingMore(true);
    else setLoadState('loading');
    setMoreError(null);

    try {
      // Cards are requested with each bounded page. Expansion is therefore
      // instant and never triggers an unbounded per-row request waterfall.
      const url = `/admin/trust/queue?limit=50&card=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const response = await fetchWithAuth(url);
      if (cursor && !response.ok) {
        setMoreError(loadErrorFromStatus(response.status, await response.json().catch(() => null)));
        return;
      }
      if (response.status === 401 || response.status === 403) {
        setLoadState('unauthorized');
        return;
      }
      if (!response.ok) {
        setLoadState('error');
        return;
      }
      const body = await response.json() as QueueResponse;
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
  }, []);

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
    const result = await run(`Unable to ${action} partner`, (options) => send(row, action, { reason, confirmEmail }, {
      // A 403 ends the page and the window with it, so a toast says why.
      suppressErrorToast: (status, ...rest) => status !== 403 && (options.suppressErrorToast?.(status, ...rest) ?? false),
    }));
    if (result.ok) setQuestion(null);
    else if (result.status === 401 || result.status === 403) {
      setQuestion(null);
      setLoadState('unauthorized');
    }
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

    const landed = () => setRows((current) => current.map((candidate) => candidate.id === row.id
      ? {
          ...candidate,
          trustState: action === 'restrict' ? 'restricted' : candidate.trustState,
          status: action === 'suspend' ? 'suspended' : candidate.status,
          trustReason: reason,
          trustChangedAt: new Date().toISOString(),
        }
      : candidate));
    /** Stays until it is closed: somebody has to act on it. */
    const sayLeftovers = (answer: unknown) => {
      const message = action === 'suspend' ? leftoversText(row.name, answer as SuspendLeftovers | null) : null;
      if (message) showToast({ type: 'warning', duration: 0, message });
    };

    const answer = await runAction<unknown>({
      ...options,
      request: () => fetchWithAuth(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      errorFallback: `Unable to ${action} partner`,
      friendly: (code) => code === 'partial_suspend'
        ? `${row.name} is suspended, but not every sign-in could be ended. Suspend it again to end the rest.`
        : undefined,
      successMessage: action === 'approve'
        ? 'Partner approved'
        : action === 'restrict'
          ? 'Partner restricted'
          : 'Partner suspended',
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
      errorFallback: 'Unable to restore partner',
      successMessage: 'Partner restored',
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
    const result = asked.kind === 'override'
      ? await run('Unable to approve partner', (options) => send(asked.row, 'approve', { reason: asked.reason, override: true }, options))
      : await run('Unable to restore partner', (options) => sendRestore(asked.row, asked.restorable, options));
    if (result.ok) setQuestion(null);
    else if (result.status === 401) {
      setQuestion(null);
      setLoadState('unauthorized');
    }
  };

  if (loadState === 'unauthorized') {
    return <p className="rounded-lg border bg-card p-6" data-testid="trust-queue-requires-platform-admin">Sign in as a platform admin</p>;
  }

  return (
    <div ref={rootRef} className="space-y-6">
      <PageHeader title="Partner trust queue" description="Review partner evidence and take an operator action." />

      <TrustClassifierBanner classifier={classifier} />

      <StateRegion label="Partner trust queue" className="space-y-6">
      {loadState === 'error' ? (
        <ErrorState testId="trust-queue-error" title="Unable to load the partner trust queue" onRetry={() => void loadPage()} />
      ) : loadState === 'loading' || (readOn && !moreError) ? (
        <LoadingState layout="rows" columns={6} label="Loading partner trust queue…" testId="trust-queue-loading" />
      ) : readOn ? null : rows.length === 0 ? (
        <EmptyState
          icon={<ShieldCheck />}
          title="The trust queue is empty"
          description="There are no partners awaiting trust review."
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
          message={moreError.message}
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
            {loadingMore ? 'Loading…' : 'Load more'}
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
          title={question.kind === 'override' ? `Approve ${question.row.name} with an override?` : `Restore ${question.row.name}?`}
          message={question.kind === 'override'
            ? `${question.row.name} is restricted. An override approves it anyway, and it leaves the queue.`
            : `${question.row.name} goes back to ${question.restorable.previousTrustState}. The billing objects behind this restriction will not restrict it again. Checkouts closed by the restriction are not reopened.`}
          confirmLabel={question.kind === 'override' ? 'Approve with override' : 'Restore'}
          isLoading={busy}
          dialogTestId={`trust-queue-${question.kind}-dialog`}
          confirmTestId={`trust-queue-${question.kind}-confirm`}
        >
          {(question.kind === 'override' || questionError) && (
            <div className="space-y-3 text-sm">
              {question.kind === 'override' && (
                <p className="[overflow-wrap:anywhere]"><span className="font-medium">Reason:</span> {question.reason}</p>
              )}
              <DialogError message={questionError} />
            </div>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
