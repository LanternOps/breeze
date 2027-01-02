import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { runAction, handleActionError } from '../../lib/runAction';
import { watchOutcome } from '../../lib/billingWrite';
import { requireApiAnswer } from '../../lib/unknownOutcome';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '../../lib/permissions';
import { loginPathWithNext } from '../../lib/authScope';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { entityHref } from '../shared/EntityLink';
import { lastPage, ListPager } from '../shared/list/ListPager';
import MaturityBadge from '../shared/MaturityBadge';
import ReadFailed from '../shared/ReadFailed';
import AccessDenied from '../shared/AccessDenied';
import { EmptyState } from '../shared/EmptyState';
import { inboundReviewReason } from './inboundReviewReason';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';

// Inbound review queue: quarantined (unknown sender) and failed inbound emails.
// Convert to a ticket or dismiss. Restricted surface — the backing routes need
// tickets:email_review (admins hold it via *:*), so a caller without it gets a
// 403 and the graceful "admins only" message (the parent tab also hides itself).
//
// Extracted out of settings/InboundEmailCard so it can live under the Tickets
// area (the dismiss/convert workflow is a ticketing task, not a settings task).

interface QueueRow {
  id: string;
  fromAddress: string | null;
  toAddress: string | null;
  subject: string | null;
  // The list endpoint only ever returns review-queue rows, so the union is the
  // two review statuses. convert/dismiss responses carry the resolved status
  // ('created'/'ignored'), and of those this component reads only the ticket, so
  // they never widen this type.
  parseStatus: 'quarantined' | 'failed';
  error: string | null;
  ticketId: string | null;
  createdAt: string;
}

interface OrgOption {
  id: string;
  name: string;
}

/** What is done with an email; 44 px high for a finger. */
const ROW_BUTTON = 'inline-flex items-center rounded-md border px-2.5 py-1 text-sm font-medium hover:bg-muted pointer-coarse:min-h-11';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

const PAGE_SIZE = 50;

interface InboundReviewQueueProps {
  /** Notified with the authoritative pending total after every (re)load, so the
   *  parent's tab badge stays in sync as rows are converted/dismissed. */
  onTotalChange?: (total: number) => void;
}

export default function InboundReviewQueue({ onTotalChange }: InboundReviewQueueProps) {
  const { t } = useTranslation('tickets');
  const mayReadTickets = usePermissions().can('tickets', 'read');
  const [rows, setRows] = useState<QueueRow[]>([]);
  const [orgs, setOrgs] = useState<OrgOption[]>([]);
  const [orgsError, setOrgsError] = useState<LoadError | null>(null);
  const [page, setPage] = useState(1);
  // The page as of now: it can be turned while an email is being handled.
  const livePage = useRef(1);
  const [turning, setTurning] = useState(false);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const forbidden = error?.kind === 'forbidden';
  const [convertOpenId, setConvertOpenId] = useState<string | null>(null);
  const [convertOrgId, setConvertOrgId] = useState('');
  // The email the Dismiss question is about, and whether its request runs.
  const [dismissing, setDismissing] = useState<QueueRow | null>(null);
  const [dismissBusy, setDismissBusy] = useState(false);

  const friendlyCode = useCallback((code: string): string | undefined => {
    const friendlyCodes: Record<string, string> = {
      ORG_NOT_ACCESSIBLE: t('inboundReviewQueue.friendly.orgNotAccessible'),
      INBOUND_ROW_NOT_FOUND: t('inboundReviewQueue.friendly.rowNotFound'),
      INBOUND_ROW_ALREADY_RESOLVED: t('inboundReviewQueue.friendly.rowAlreadyResolved'),
      INBOUND_ROW_NO_SENDER: t('inboundReviewQueue.friendly.noSender'),
    };
    return friendlyCodes[code];
  }, [t]);

  // Never throws: a failed read is a state of the queue. Only the newest read may land.
  const queueTurn = useRef(0);
  const loadQueue = useCallback(
    async (p: number): Promise<void> => {
      livePage.current = p;
      setPage(p);
      const turn = ++queueTurn.current;
      try {
        const res = await fetchWithAuth(`/ticket-config/email-inbound?page=${p}&limit=${PAGE_SIZE}`);
        if (!res.ok) throw loadErrorFromStatus(res.status, await res.json().catch(() => null));
        const body = (await res.json()) as { data: QueueRow[]; pagination: { total: number } };
        if (turn !== queueTurn.current) return;
        if (!Array.isArray(body.data)) throw new Error('inbound queue: malformed answer');
        const pending = body.pagination.total;
        const last = lastPage(pending, PAGE_SIZE);
        // The emails of this page are handled, and others still wait: the last page there is now is shown.
        if (body.data.length === 0 && pending > 0 && p > last) return loadQueue(last);
        setRows(body.data);
        setTotal(pending);
        setError(null);
        onTotalChange?.(pending);
      } catch (err) {
        if (turn !== queueTurn.current) return;
        const failure = loadErrorFromThrown(err);
        // Null: the session ended and the auth redirect takes over.
        if (!failure) return;
        setError(failure);
      }
      setTurning(false);
      setLoading(false);
    },
    [onTotalChange],
  );

  const loadOrgs = useCallback(async () => {
    try {
      setOrgs(await fetchAllOrganizationsFrom<OrgOption>('/orgs/organizations'));
      setOrgsError(null);
    } catch (err) {
      // Said beside the choice it is for: the queue itself, and Dismiss, work without it.
      setOrgsError(loadErrorFromThrown(err));
    }
  }, []);

  useEffect(() => {
    void loadQueue(1);
    void loadOrgs();
  }, [loadQueue, loadOrgs]);

  const convert = useCallback(
    async (id: string) => {
      if (!convertOrgId) {
        showToast({ type: 'error', message: t('inboundReviewQueue.pickOrgFirst') });
        return;
      }
      try {
        const answer = await runAction<{ data?: { ticketId?: string | null } } | null>({
          request: () =>
            fetchWithAuth(`/ticket-config/email-inbound/${id}/convert`, {
              method: 'POST',
              body: JSON.stringify({ orgId: convertOrgId }),
            }),
          errorFallback: t('inboundReviewQueue.convertFailed'),
          friendly: friendlyCode,
          onUnauthorized: UNAUTHORIZED,
        });
        const ticketId = answer?.data?.ticketId;
        showToast({
          type: 'success',
          message: t('inboundReviewQueue.ticketCreated'),
          ...(ticketId && mayReadTickets && {
            action: { label: t('ticketQueueList.menu.open'), onClick: () => void navigateTo(entityHref('ticket', ticketId)) },
          }),
        });
        // Another email's form may have been opened meanwhile.
        setConvertOpenId((open) => (open === id ? null : open));
        await loadQueue(livePage.current);
      } catch (err) {
        handleActionError(err, t('inboundReviewQueue.convertFailed'));
        // An already-resolved row (409) means the list is stale — refresh so it clears.
        await loadQueue(livePage.current);
      }
    },
    [convertOrgId, friendlyCode, mayReadTickets, loadQueue, t],
  );

  const dismiss = useCallback(
    async (id: string) => {
      const outcome = watchOutcome();
      setDismissBusy(true);
      try {
        await runAction({
          request: () =>
            fetchWithAuth(`/ticket-config/email-inbound/${id}/dismiss`, { method: 'PATCH' }),
          errorFallback: t('inboundReviewQueue.dismissFailed'),
          successMessage: t('inboundReviewQueue.dismissed'),
          friendly: friendlyCode,
          parseSuccess: requireApiAnswer,
          suppressErrorToast: outcome.suppressErrorToast,
          onUnauthorized: UNAUTHORIZED,
        });
      } catch (err) {
        if (!outcome.saidNotKnown(t('inboundReviewQueue.dismissDialog.notKnown'))) {
          handleActionError(err, t('inboundReviewQueue.dismissFailed'));
        }
      }
      // Read again in every case: a refused email may be handled already.
      await loadQueue(livePage.current);
      setDismissBusy(false);
      setDismissing(null);
    },
    [friendlyCode, loadQueue, t],
  );

  const goPage = (p: number) => {
    setTurning(true);
    void loadQueue(p);
  };

  let content: ReactNode;
  if (loading) content = <LoadingState layout="rows" columns={2} label={t('inboundReviewQueue.loading')} testId="inbound-review-loading" />;
  else if (error && !forbidden) {
    content = (
      <LoadErrorState
        error={error}
        title={t('inboundReviewQueue.loadFailed')}
        // The page that failed; the organizations have a Retry of their own.
        onRetry={() => {
          setLoading(true);
          void loadQueue(page);
        }}
        testId="inbound-review-error"
      />
    );
  } else content = (
    <section className="rounded-lg border p-4" data-testid="inbound-review-queue">
      <h2 className="mb-1 text-sm font-semibold">
        {t('inboundReviewQueue.title')}
        <MaturityBadge feature="email_to_ticket" className="ml-2 align-middle" />
      </h2>
      <p className="mb-3 text-xs text-muted-foreground">
        {t('inboundReviewQueue.description')}
      </p>
      {forbidden ? (
        <AccessDenied message={t('inboundReviewQueue.adminsOnly')} testId="inbound-review-forbidden" />
      ) : rows.length === 0 ? (
        <EmptyState size="sm" variant="plain" title={t('inboundReviewQueue.empty')} testId="inbound-review-empty" />
      ) : (
        <table className="min-w-full divide-y text-sm">
          <tbody className="divide-y">
            {rows.map((r) => (
              <tr key={r.id} className="max-sm:block" data-testid={`inbound-row-${r.id}`}>
                <td className="px-2 py-2 align-top max-sm:block [overflow-wrap:anywhere]">
                  <div className="font-medium">{r.fromAddress ?? t('inboundReviewQueue.unknownSender')}</div>
                  <div className="text-muted-foreground">{r.subject ?? t('inboundReviewQueue.noSubject')}</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    <span className="rounded border px-1 py-0.5">{t(/* i18n-dynamic */ `inboundReviewQueue.parseStatus.${r.parseStatus}`)}</span>{' '}
                    {formatDateTime(r.createdAt)}
                  </div>
                  <p
                    className={`mt-0.5 text-xs ${r.parseStatus === 'failed' ? 'text-destructive-ink' : 'text-muted-foreground'}`}
                    data-testid={`inbound-reason-${r.id}`}
                  >
                    {inboundReviewReason(t, r)}
                  </p>
                  {convertOpenId === r.id && (
                    <div
                      className="mt-2 flex flex-wrap items-center gap-2"
                      data-testid={`inbound-convert-form-${r.id}`}
                    >
                      <StateRegion label={t('common:labels.organization')}>
                        {!orgsError ? (
                          <select
                            value={convertOrgId}
                            onChange={(e) => setConvertOrgId(e.target.value)}
                            className="w-40 rounded-md border bg-background px-2 py-1 text-sm sm:w-56"
                            data-testid={`inbound-convert-org-${r.id}`}
                          >
                            <option value="">{t('inboundReviewQueue.selectOrganization')}</option>
                            {orgs.map((o) => (
                              <option key={o.id} value={o.id}>
                                {o.name}
                              </option>
                            ))}
                          </select>
                        ) : orgsError.retryable ? (
                          <ReadFailed
                            message={t('inboundReviewQueue.orgsFailed')}
                            onRetry={loadOrgs}
                            testId={`inbound-convert-orgs-failed-${r.id}`}
                            retryTestId={`inbound-convert-orgs-retry-${r.id}`}
                          />
                        ) : (
                          <p role="alert" className="text-xs text-destructive" data-testid={`inbound-convert-orgs-failed-${r.id}`}>
                            {t('inboundReviewQueue.orgsFailed')}
                            {orgsError.kind === 'forbidden' && ` ${t('common:shared.accessDenied.message')}`}
                          </p>
                        )}
                      </StateRegion>
                      <button
                        type="button"
                        onClick={() => void convert(r.id)}
                        disabled={!convertOrgId}
                        className="rounded-md bg-primary px-2.5 py-1 text-sm text-primary-foreground disabled:opacity-50"
                        data-testid={`inbound-convert-submit-${r.id}`}
                      >
                        {t('inboundReviewQueue.createTicket')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConvertOpenId(null)}
                        className="rounded-md border px-2.5 py-1 text-sm"
                      >
                        {t('common:actions.cancel')}
                      </button>
                    </div>
                  )}
                </td>
                {/* On a phone below the email, where both have room. */}
                <td className="px-2 py-2 align-top max-sm:block max-sm:pt-0 sm:whitespace-nowrap">
                  <div className="flex gap-2 max-sm:flex-wrap sm:justify-end">
                    <button
                      type="button"
                      onClick={() => {
                        setConvertOpenId(r.id);
                        setConvertOrgId('');
                      }}
                      className={ROW_BUTTON}
                      data-testid={`inbound-convert-${r.id}`}
                    >
                      {t('inboundReviewQueue.convertToTicket')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setDismissing(r)}
                      className={ROW_BUTTON}
                      data-testid={`inbound-dismiss-${r.id}`}
                    >
                      {t('inboundReviewQueue.dismiss')}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!forbidden && total > PAGE_SIZE && (
        <div className="mt-3">
          <ListPager
            page={page}
            pageSize={PAGE_SIZE}
            pageSizes={[PAGE_SIZE]}
            total={total}
            pageRowCount={rows.length}
            onPageChange={goPage}
            onPageSizeChange={() => {}}
            busy={turning}
            testId="inbound-pager"
          />
        </div>
      )}
      <ConfirmDialog
        open={dismissing !== null}
        onClose={() => { if (!dismissBusy) setDismissing(null); }}
        onConfirm={() => { if (dismissing) void dismiss(dismissing.id); }}
        title={t('inboundReviewQueue.dismissDialog.title')}
        message={t('inboundReviewQueue.dismissDialog.message', {
          subject: dismissing?.subject ?? t('inboundReviewQueue.noSubject'),
          sender: dismissing?.fromAddress ?? t('inboundReviewQueue.unknownSender'),
        })}
        confirmLabel={t('inboundReviewQueue.dismissDialog.confirm')}
        isLoading={dismissBusy}
        dialogTestId="inbound-dismiss-dialog"
        confirmTestId="inbound-dismiss-confirm"
      />
    </section>
  );

  return <StateRegion label={t('inboundReviewQueue.title')}>{content}</StateRegion>;
}
