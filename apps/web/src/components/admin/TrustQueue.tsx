import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, ShieldCheck } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { ErrorState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
// Initializes the shared i18next singleton before the island renders translated text.
import '../../lib/i18n';
import {
  TrustClassifierBanner,
  blockerLabel,
  signupSourceLabel,
  type RecordedPromotionBlockers,
  type TrustQueueClassifier,
} from './TrustClassifierBanner';
import { TrustActionDialog, type TrustAction } from './TrustActionDialog';
import { DialogError, useDialogAction, type DialogActionOptions } from './useDialogAction';

type EvidenceCard = {
  partner: {
    id: string;
    name: string;
    slug: string;
    plan: string;
    status: string;
    trustState: string;
  };
  signup: { ip: string | null; ipClass: string; asn: number | null; source?: string | null };
  emailDomain: { domain: string | null; ageDays: null; hasMx: boolean | null };
  identity: {
    userName: string | null;
    userEmail: string | null;
    cardholderName: string | null;
    namesMatch: boolean | null;
  };
  billing: {
    distinctPaymentMethods: number;
    failedAttempts: number;
    region: string | null;
  };
  devices: Array<{
    hostname: string;
    enrollmentIpClass: string;
    isVirtual: boolean;
    enrollmentIp: string | null;
  }>;
  denials24h: number;
  sendingDomains: Array<{ domain: string; status: string; verifiedAt: string | null }>;
  matchedSuspendedAxes: Array<'email_domain' | 'billing_card_fingerprint'>;
};

type TrustQueueRow = {
  id: string;
  name: string;
  slug: string;
  plan: string;
  status: string;
  trustState: string;
  trustReason: string | null;
  trustChangedAt: string | null;
  trustReviewRequestedAt: string | null;
  createdAt: string;
  signupIp: string | null;
  signupIpClass: string;
  signupIpAsn: number | null;
  signupIpClassSource?: string | null;
  deviceCount: number;
  promotionBlockers?: RecordedPromotionBlockers | null;
  card?: EvidenceCard;
  /** A restriction from a billing fraud flag that Restore can undo (billing#51). */
  fraudFlagRestore?: FraudFlagRestore | null;
};

type FraudFlagRestore = {
  previousTrustState: string;
  restrictedAt: string;
  /** Exactly the restriction's flag rows; the restore must name all of them. */
  flags: Array<{ id: string; kind: string; stripeObjectId: string; outcome: string }>;
};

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

function BlockersCell({ row }: { row: TrustQueueRow }) {
  if (row.trustState !== 'probation') return <span className="text-muted-foreground">Held by restriction</span>;
  if (!row.promotionBlockers) return <span className="text-muted-foreground">Not evaluated yet</span>;
  const asOf = <div className="mt-1 text-muted-foreground">as of {formatDate(row.promotionBlockers.evaluatedAt)}</div>;
  if (row.promotionBlockers.blockers.length === 0) return <><span className="text-muted-foreground">None</span>{asOf}</>;
  return (
    <>
      <ul className="space-y-0.5">
        {row.promotionBlockers.blockers.map((blocker) => <li key={blocker}>{blockerLabel(blocker)}</li>)}
      </ul>
      {asOf}
    </>
  );
}

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'error';

/** What waits for a yes: the partner as it was when it was asked. */
type Question =
  | { kind: 'action'; row: TrustQueueRow; action: TrustAction }
  | { kind: 'override'; row: TrustQueueRow; reason: string }
  | { kind: 'restore'; row: TrustQueueRow; restorable: FraudFlagRestore };

function formatDate(value: string | null): string {
  if (!value) return 'Not requested';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Not available';
  return date.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

const displayValue = (value: string | number | null) => value ?? 'Not available';
const displayBoolean = (value: boolean | null) => value === null ? 'Not available' : value ? 'Yes' : 'No';

function EvidenceCardDetails({ card }: { card: EvidenceCard }) {
  return (
    <div className="space-y-5" data-testid={`trust-queue-card-${card.partner.id}`}>
      <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <div><dt className="text-muted-foreground">User name</dt><dd className="font-medium">{displayValue(card.identity.userName)}</dd></div>
        <div><dt className="text-muted-foreground">Cardholder name</dt><dd className="font-medium">{displayValue(card.identity.cardholderName)}</dd></div>
        <div><dt className="text-muted-foreground">Names match</dt><dd className="font-medium">{displayBoolean(card.identity.namesMatch)}</dd></div>
        <div><dt className="text-muted-foreground">Billing region</dt><dd className="font-medium">{displayValue(card.billing.region)}</dd></div>
        <div><dt className="text-muted-foreground">Payment methods</dt><dd className="font-medium">{card.billing.distinctPaymentMethods}</dd></div>
        <div><dt className="text-muted-foreground">Payment failures</dt><dd className="font-medium">{card.billing.failedAttempts}</dd></div>
        <div><dt className="text-muted-foreground">Denials in last 24 h</dt><dd className="font-medium">{card.denials24h}</dd></div>
        <div>
          <dt className="text-muted-foreground">Matched suspended axes</dt>
          <dd className="font-medium">
            {card.matchedSuspendedAxes.length
              ? card.matchedSuspendedAxes.map((axis) => axis === 'email_domain' ? 'Email domain' : 'Billing card fingerprint').join(', ')
              : 'None'}
          </dd>
        </div>
        <div data-testid={`trust-queue-sending-domains-${card.partner.id}`}>
          <dt className="text-muted-foreground">Sending domains</dt>
          <dd className="font-medium">
            {card.sendingDomains.length
              ? card.sendingDomains.map((d) => `${d.domain} (${d.status})`).join(', ')
              : 'None'}
          </dd>
        </div>
      </dl>

      <div>
        <h3 className="text-sm font-semibold">Devices</h3>
        {card.devices.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">No enrolled devices</p>
        ) : (
          <div className="mt-2 overflow-x-auto rounded-md border">
            <table className="w-full text-left text-sm">
              <thead className="bg-muted/40 text-xs uppercase text-muted-foreground">
                <tr><th className="px-3 py-2">Hostname</th><th className="px-3 py-2">Enrollment IP class</th><th className="px-3 py-2">Virtual</th></tr>
              </thead>
              <tbody className="divide-y">
                {card.devices.map((device, index) => (
                  <tr key={`${device.hostname}-${index}`}>
                    <td className="px-3 py-2 font-medium">{device.hostname}</td>
                    <td className="px-3 py-2">{device.enrollmentIpClass}</td>
                    <td className="px-3 py-2">{device.isVirtual ? 'Yes' : 'No'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export default function TrustQueue() {
  const { t } = useTranslation('admin');
  const [rows, setRows] = useState<TrustQueueRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [loadingMore, setLoadingMore] = useState(false);
  /** A further page that could not be read; the rows already loaded stay. */
  const [moreError, setMoreError] = useState<LoadError | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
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

  if (loadState === 'loading') {
    return <p className="py-12 text-center text-sm text-muted-foreground">Loading partner trust queue…</p>;
  }
  if (loadState === 'unauthorized') {
    return <p className="rounded-lg border bg-card p-6" data-testid="trust-queue-requires-platform-admin">Sign in as a platform admin</p>;
  }
  if (loadState === 'error') {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center" role="alert">
        <p className="text-sm text-destructive">Unable to load the partner trust queue</p>
        <button type="button" onClick={() => void loadPage()} className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">Retry</button>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Partner trust queue</h1>
        <p className="mt-1 text-sm text-muted-foreground">Review partner evidence and take an operator action.</p>
      </div>

      <TrustClassifierBanner classifier={classifier} />

      <StateRegion label="Partner trust queue" className="space-y-6">
      {readOn ? (
        !moreError && <p className="py-12 text-center text-sm text-muted-foreground">Loading partner trust queue…</p>
      ) : rows.length === 0 ? (
        <div className="rounded-lg border bg-card p-12 text-center" data-testid="trust-queue-empty">
          <ShieldCheck className="mx-auto h-12 w-12 text-muted-foreground/40" />
          <h2 className="mt-4 text-lg font-semibold">The trust queue is empty</h2>
          <p className="mt-2 text-sm text-muted-foreground">There are no partners awaiting trust review.</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full min-w-[1240px] border-collapse text-left text-sm">
            <thead className="bg-muted/40 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="w-10 px-3 py-3"><span className="sr-only">Evidence</span></th>
                <th className="px-3 py-3">Partner</th>
                <th className="px-3 py-3">Plan</th>
                <th className="px-3 py-3">Trust state</th>
                <th className="px-3 py-3">Reason</th>
                <th className="px-3 py-3">Changed</th>
                <th className="px-3 py-3">Signup IP</th>
                <th className="px-3 py-3">Promotion blockers</th>
                <th className="px-3 py-3">Devices</th>
                <th className="px-3 py-3">Review requested</th>
                <th className="px-3 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const isExpanded = expanded.has(row.id);
                return (
                  <Fragment key={row.id}>
                    <tr className="border-t" data-testid={`trust-queue-row-${row.id}`}>
                      <td className="px-3 py-3 align-top">
                        <button
                          type="button"
                          onClick={() => setExpanded((current) => {
                            const next = new Set(current);
                            if (next.has(row.id)) next.delete(row.id); else next.add(row.id);
                            return next;
                          })}
                          aria-expanded={isExpanded}
                          aria-label={`${isExpanded ? 'Hide' : 'Show'} evidence for ${row.name}`}
                          data-testid={`trust-queue-expand-${row.id}`}
                          className="rounded p-1 hover:bg-muted"
                        >
                          {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                        </button>
                      </td>
                      <td className="px-3 py-3 align-top"><span className="font-medium">{row.name}</span><div className="text-xs text-muted-foreground">{row.slug}</div></td>
                      <td className="px-3 py-3 align-top">{row.plan}</td>
                      <td className="px-3 py-3 align-top">
                        {row.trustState}
                        {row.fraudFlagRestore && (
                          <div className="text-xs text-muted-foreground" data-testid={`trust-queue-fraud-restore-${row.id}`}>
                            Billing fraud flag ({row.fraudFlagRestore.flags.length}); was {row.fraudFlagRestore.previousTrustState}
                          </div>
                        )}
                      </td>
                      <td className="max-w-56 px-3 py-3 align-top text-muted-foreground">{row.trustReason ?? 'Not available'}</td>
                      <td className="px-3 py-3 align-top text-muted-foreground">{formatDate(row.trustChangedAt)}</td>
                      <td className="px-3 py-3 align-top">
                        <span>{row.signupIpClass}</span>
                        <div className="text-xs text-muted-foreground">ASN {displayValue(row.signupIpAsn)}</div>
                        <div className="text-xs text-muted-foreground" data-testid={`trust-queue-ip-source-${row.id}`}>{signupSourceLabel(row.signupIpClass, row.signupIpClassSource)}</div>
                      </td>
                      <td className="max-w-56 px-3 py-3 align-top text-xs" data-testid={`trust-queue-blockers-${row.id}`}><BlockersCell row={row} /></td>
                      <td className="px-3 py-3 align-top">{row.deviceCount}</td>
                      <td className="px-3 py-3 align-top text-muted-foreground">{formatDate(row.trustReviewRequestedAt)}</td>
                      <td className="px-3 py-3 align-top">
                        <div className="flex justify-end gap-2">
                          {row.fraudFlagRestore && (
                            <button type="button" onClick={() => askRestore(row)} className="rounded-md border border-emerald-600 px-3 py-2 text-xs font-medium text-emerald-700">Restore</button>
                          )}
                          <button type="button" onClick={() => ask(row, 'approve')} className="rounded-md bg-emerald-600 px-3 py-2 text-xs font-medium text-white">Approve</button>
                          <button type="button" onClick={() => ask(row, 'restrict')} className="rounded-md border px-3 py-2 text-xs font-medium">Restrict</button>
                          <button type="button" onClick={() => ask(row, 'suspend')} className="rounded-md bg-destructive px-3 py-2 text-xs font-medium text-destructive-foreground">Suspend</button>
                        </div>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr className="border-t bg-muted/20">
                        <td colSpan={11} className="px-6 py-5">
                          {row.card ? <EvidenceCardDetails card={row.card} /> : <p className="text-sm text-muted-foreground">Evidence is not available.</p>}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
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

      {nextCursor && !readOn && !moreError && (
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
