import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText } from 'lucide-react';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { useWholeList } from '@/hooks/useWholeList';
import { runAction } from '../../lib/runAction';
import { reportActionError } from '../../lib/reportActionError';
import { isUnknownOutcome, requireApiAnswer } from '../../lib/unknownOutcome';
import {
  listAgreementRequests,
  getAgreementRequestLink,
  voidAgreementRequest,
  deleteAgreementRequest,
  remindAgreementRequest,
  AGREEMENT_EMAIL_REASONS,
  type AgreementEmailReason,
  type RemindAgreementRequestResult,
  type AgreementRequestRow,
  type AgreementRequestStatus,
} from '../../lib/api/agreementRequests';
import { StatusPill } from '../billing/shared/StatusPill';
import type { StatusPillRole } from '../billing/shared/statusPillRoles';
import { formatDate } from '../billing/invoiceTypes';
import { OrgName } from '../scripts/ScriptScope';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { titleWhileCut } from '../shared/titleWhileCut';
import { showToast } from '../shared/Toast';
import { Dialog } from '../shared/Dialog';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter';
import { ObjectList, type ListColumn, type ListQueryState, type ObjectAction } from '../shared/list';
import { EmptyState, loadErrorFromStatus, MissingValue } from '../shared/states';
import { EMBEDDED_PAGE_SIZES } from './SignedAgreementsList';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });
const MAX_INLINE_RECIPIENTS = 2;
const MAX_VOID_RECIPIENTS = 3;

const COLUMNS = ['template', 'organization', 'recipients', 'sent', 'expires', 'status'];

const STATUS_ROLE: Record<AgreementRequestStatus, StatusPillRole> = {
  draft: 'neutral',
  sent: 'info',
  viewed: 'info',
  signed: 'success',
  declined: 'danger',
  voided: 'neutral',
  expired: 'warning',
};
const isLive = (row: AgreementRequestRow) => row.status === 'sent' || row.status === 'viewed';

export interface AgreementRequestsTableProps {
  /** `pending` = draft|sent|viewed; `closed` = declined|voided|expired. */
  bucket: 'pending' | 'closed';
  lockedOrgId?: string;
  lockedContractId?: string;
  /** org id -> name, from the parent's org lookup (cosmetic). */
  orgNames: Record<string, string>;
  /** Bump to force a reload (after a send from the dialog). */
  reloadKey?: number;
}

/** Agreement requests sent (or drafted) for signature — the Awaiting signature
 *  and Declined / voided / expired views of the signed-agreements page. */
export default function AgreementRequestsTable({
  bucket, lockedOrgId, lockedContractId, orgNames, reloadKey = 0,
}: AgreementRequestsTableProps) {
  const { t } = useTranslation('billing');
  const list = useWholeList<AgreementRequestRow>(JSON.stringify([bucket, lockedOrgId, lockedContractId]), async () => {
    const res = await listAgreementRequests({ status: bucket, orgId: lockedOrgId, contractId: lockedContractId });
    if (res.status === 401) UNAUTHORIZED();
    const body = (await res.json().catch(() => null)) as { data?: AgreementRequestRow[] } | null;
    if (!res.ok) throw loadErrorFromStatus(res.status, body);
    if (!body) throw new Error('the agreement requests came without a body');
    return body.data ?? [];
  });
  const { rows } = list.source;
  const { reload } = list.read;
  const seenReload = useRef(reloadKey);
  useEffect(() => {
    if (seenReload.current === reloadKey) return;
    seenReload.current = reloadKey;
    reload();
  }, [reloadKey, reload]);

  const [voiding, setVoiding] = useState<AgreementRequestRow | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [voidBusy, setVoidBusy] = useState(false);
  // Ids of the requests that an open question names. The question is shown only
  // while the list still holds that request in a state the action fits.
  const [deleteAskedFor, setDeleteAskedFor] = useState<string | null>(null);
  const [remindAskedFor, setRemindAskedFor] = useState<string | null>(null);

  const copyLink = async (row: AgreementRequestRow) => {
    try {
      const res = await getAgreementRequestLink(row.id);
      if (res.status === 401) return UNAUTHORIZED();
      const body = (await res.json().catch(() => null)) as { data?: { link?: string }; error?: string } | null;
      const link = body?.data?.link;
      if (!res.ok || !link) {
        showToast({ type: 'error', message: (!res.ok && body?.error) || t('agreements.requests.copyLink.error') });
        return;
      }
      try {
        await navigator.clipboard.writeText(link);
      } catch {
        // Clipboard unavailable/denied: hand the link over so it can be copied by hand.
        showToast({ type: 'error', message: t('agreements.requests.copyLink.clipboardError', { link }) });
        return;
      }
      showToast({ type: 'success', message: t('agreements.requests.copyLink.success') });
    } catch {
      showToast({ type: 'error', message: t('agreements.requests.copyLink.error') });
    }
  };

  // These three answer whether the list has to be read again.
  const remind = async (id: string): Promise<boolean> => {
    try {
      const result = await runAction<RemindAgreementRequestResult>({
        request: () => remindAgreementRequest(id),
        errorFallback: t('agreements.requests.remind.error'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: (data) => (requireApiAnswer(data) as { data: RemindAgreementRequestResult }).data,
        onUnauthorized: UNAUTHORIZED,
      });
      if (result.emailed) {
        showToast({ type: 'success', message: t('agreements.requests.remind.success', { count: result.recipients.length }) });
      } else {
        // The API's enum can grow ahead of this bundle; never build a missing key.
        const reason: AgreementEmailReason =
          result.emailReason && AGREEMENT_EMAIL_REASONS.includes(result.emailReason) ? result.emailReason : 'send_failed';
        showToast({
          type: 'warning',
          // i18n-dynamic: key built from the API's emailReason enum.
          message: t(/* i18n-dynamic */ `agreements.requests.remind.notEmailed.${reason}`),
        });
      }
      return true;
    } catch (err) {
      return reportActionError(err, t('agreements.requests.remind.error'));
    }
  };

  const voidRequest = async (id: string): Promise<boolean> => {
    setVoidBusy(true);
    try {
      await runAction({
        request: () => voidAgreementRequest(id, voidReason),
        errorFallback: t('agreements.requests.void.error'),
        successMessage: t('agreements.requests.void.success'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      setVoiding(null);
      return true;
    } catch (err) {
      if (!reportActionError(err, t('agreements.requests.void.error'))) return false;
      setVoiding(null);
      return true;
    } finally {
      setVoidBusy(false);
    }
  };

  const deleteDraft = async (id: string): Promise<boolean> => {
    try {
      await runAction({
        request: () => deleteAgreementRequest(id),
        errorFallback: t('agreements.requests.deleteDraft.error'),
        successMessage: t('agreements.requests.deleteDraft.success'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      return true;
    } catch (err) {
      return reportActionError(err, t('agreements.requests.deleteDraft.error'));
    }
  };

  const templateLabel = useCallback((row: AgreementRequestRow) => (
    t('contracts.contractDetail.documents.templateVersion', { name: row.templateName, number: row.templateVersionNumber })
  ), [t]);
  /** What a question says about the request besides its template: label and organization. */
  const requestContext = (row: AgreementRequestRow) => {
    const parts = [row.label, orgNames[row.orgId]].filter(Boolean);
    return parts.length > 0 ? <p className="text-sm font-medium">{parts.join(' · ')}</p> : null;
  };
  const draftToDelete = rows.find((row) => row.id === deleteAskedFor && row.status === 'draft');
  const requestToRemind = rows.find((row) => row.id === remindAskedFor && isLive(row));

  const columns = useMemo<ListColumn<AgreementRequestRow>[]>(() => {
    const statusLabel = (row: AgreementRequestRow) => t(/* i18n-dynamic */ `agreements.requests.status.${row.status}`);
    const closedReason = (row: AgreementRequestRow): string | null => {
      if (row.status === 'declined' && row.declineReason) return t('agreements.requests.declinedReason', { reason: row.declineReason });
      if (row.status === 'voided' && row.voidReason) return t('agreements.requests.voidedReason', { reason: row.voidReason });
      return null;
    };
    return [
      {
        id: 'template', label: t('agreements.requests.columns.template'), locked: true, card: 'title',
        sortKey: 'template', exportValue: templateLabel,
        cell: (row) => {
          const reason = closedReason(row);
          return (
            <div className="min-w-44 max-w-80" data-testid="agreement-request-row" data-request-id={row.id}>
              <EntityLink kind="agreementTemplate" id={row.templateId} name={templateLabel(row)} className="[&>span]:whitespace-normal [&>span]:break-words" />
              {row.label && <div className="text-xs text-muted-foreground">{row.label}</div>}
              {reason && <div className="text-xs text-muted-foreground" data-testid="agreement-request-reason">{reason}</div>}
            </div>
          );
        },
      },
      {
        id: 'organization', label: t('agreements.requests.columns.organization'),
        available: (ctx) => !lockedOrgId && !lockedContractId && ctx.scope === 'all',
        sortKey: 'organization', exportValue: (row) => orgNames[row.orgId] ?? null,
        cell: (row) => (orgNames[row.orgId]
          ? <OrgName orgId={row.orgId} name={orgNames[row.orgId]!} />
          : <MissingValue reason="notReported" />),
      },
      {
        id: 'recipients', label: t('agreements.requests.columns.recipients'),
        sortKey: 'recipients', exportValue: (row) => row.recipients.join(', ') || null,
        cell: (row) => {
          const shown = row.recipients.slice(0, MAX_INLINE_RECIPIENTS);
          const more = row.recipients.length - shown.length;
          if (shown.length === 0) return <MissingValue reason="none" />;
          // The flexible track asks for the whole address where there is room, and gives way down to 10rem where there is none.
          return (
            <div className="grid min-w-40 grid-cols-[minmax(0,1fr)] text-muted-foreground">
              {shown.map((email) => <span key={email} className="truncate" onPointerEnter={titleWhileCut}>{email}</span>)}
              {more > 0 && <span>{t('agreements.requests.recipientsMore', { count: more })}</span>}
            </div>
          );
        },
      },
      {
        id: 'sent', label: t('agreements.requests.columns.sent'), sortKey: 'sent', exportValue: (row) => row.sentAt,
        cell: (row) => (
          <div>
            {row.sentAt ? formatDate(row.sentAt) : t('agreements.requests.notSent')}
            {isLive(row) && row.reminderCount > 0 && (
              <div className="text-xs text-muted-foreground" data-testid="agreement-request-reminded">
                {t('agreements.requests.remindedCount', { count: row.reminderCount })}
              </div>
            )}
          </div>
        ),
      },
      {
        id: 'expires', label: t('agreements.requests.columns.expires'), sortKey: 'expires', exportValue: (row) => row.expiresAt,
        cell: (row) => (row.expiresAt ? formatDate(row.expiresAt) : <MissingValue reason="notApplicable" />),
      },
      {
        id: 'status', label: t('agreements.requests.columns.status'), sortKey: 'status', exportValue: statusLabel,
        cell: (row) => <StatusPill role={STATUS_ROLE[row.status]} label={statusLabel(row)} testId="agreement-request-status" />,
      },
    ];
  }, [t, templateLabel, orgNames, lockedOrgId, lockedContractId]);

  const action = (
    id: string,
    label: string,
    permission: ObjectAction<AgreementRequestRow, never>['permission'],
    fits: (row: AgreementRequestRow) => boolean,
    act: (row: AgreementRequestRow) => unknown,
  ): ObjectAction<AgreementRequestRow, never> => ({
    id,
    label,
    permission,
    surfaces: ['row'],
    visibleFor: fits,
    appliesTo: (row) => (list.isBusy(row.id) ? { reason: t('common:states.loading') } : true),
    run: async (targets) => {
      const row = targets.mode === 'ids' ? rows.find((one) => one.id === targets.ids[0]) : undefined;
      if (row) await act(row);
    },
  });
  const actions: ObjectAction<AgreementRequestRow, never>[] = [
    { ...action('remind', t('agreements.requests.remind.label'), 'agreements:send', isLive, (row) => setRemindAskedFor(row.id)), primary: true },
    action('copy-link', t('agreements.requests.copyLink.label'), 'agreements:send', isLive, copyLink),
    {
      ...action('void', t('agreements.requests.void.label'), 'agreements:send', isLive, (row) => { setVoiding(row); setVoidReason(''); }),
      confirm: 'destructive',
    },
    {
      ...action('delete', t('agreements.requests.deleteDraft.label'), 'agreements:write', (row) => row.status === 'draft', (row) => setDeleteAskedFor(row.id)),
      confirm: 'destructive',
    },
  ];
  // Not the recipients: what is searched for stands in the address.
  const matches = useCallback((row: AgreementRequestRow, { search }: ListQueryState) => {
    const needle = search.trim().toLowerCase();
    return needle === '' || [templateLabel(row), row.label, orgNames[row.orgId]].some((text) => text?.toLowerCase().includes(needle));
  }, [templateLabel, orgNames]);

  const { requestClose, discardDialog } = useDiscardGuard({ dirty: voiding !== null && voidReason.trim() !== '', busy: voidBusy, onClose: () => setVoiding(null) });

  return (
    <>
      <ObjectList<AgreementRequestRow, never>
        listId={lockedContractId ? 'agreement-requests-contract' : lockedOrgId ? 'agreement-requests-org' : 'agreement-requests'}
        hashPrefix={lockedOrgId || lockedContractId ? 'agreements' : undefined}
        label={t(/* i18n-dynamic */ `agreements.signedPage.filter.${bucket}`)}
        object={t('agreements.requests.object')}
        columns={columns}
        defaultColumns={COLUMNS}
        source={{ ...list.source, matches }}
        sortAllowed={(key) => COLUMNS.includes(key)}
        pageSizes={lockedContractId ? EMBEDDED_PAGE_SIZES : undefined}
        getRowId={(row) => row.id}
        getRowLabel={templateLabel}
        rowSelection={false}
        actions={actions}
        toolbar={(bar) => (
          <FilterBar state={bar} fields={[]} search={{ scope: t('agreements.requests.search'), wait: false }} testId="agreement-requests-filter" />
        )}
        states={{
          empty: (
            <EmptyState
              icon={<FileText className="h-7 w-7" aria-hidden="true" />}
              title={bucket === 'pending' ? t('agreements.requests.empty.pending.title') : t('agreements.requests.empty.closed.title')}
              description={bucket === 'pending' ? t('agreements.requests.empty.pending.description') : t('agreements.requests.empty.closed.description')}
              testId="agreement-requests-empty"
            />
          ),
        }}
        testId="agreement-requests"
      />

      <ConfirmDialog
        open={draftToDelete !== undefined}
        onClose={() => setDeleteAskedFor(null)}
        onConfirm={() => { setDeleteAskedFor(null); if (draftToDelete) void list.once(draftToDelete.id, () => deleteDraft(draftToDelete.id)); }}
        title={t('agreements.requests.deleteDraft.confirmTitle')}
        message={draftToDelete ? t('agreements.requests.deleteDraft.confirmMessage', { name: templateLabel(draftToDelete) }) : ''}
        confirmLabel={t('agreements.requests.deleteDraft.label')}
        confirmTestId="agreement-request-delete-confirm"
        dialogTestId="agreement-request-delete-question"
      >
        {draftToDelete && requestContext(draftToDelete)}
      </ConfirmDialog>

      <ConfirmDialog
        open={requestToRemind !== undefined}
        onClose={() => setRemindAskedFor(null)}
        onConfirm={() => { setRemindAskedFor(null); if (requestToRemind) void list.once(requestToRemind.id, () => remind(requestToRemind.id)); }}
        variant="warning"
        title={t('agreements.requests.remind.confirmTitle')}
        message={requestToRemind ? t('agreements.requests.remind.confirmMessage', { name: templateLabel(requestToRemind) }) : ''}
        confirmLabel={t('agreements.requests.remind.confirm')}
        confirmTestId="agreement-request-remind-confirm"
        dialogTestId="agreement-request-remind-question"
      >
        {requestToRemind && (
          <>
            {requestContext(requestToRemind)}
            <ul className="mt-1 max-h-48 list-disc overflow-y-auto pl-5 text-sm">
              {requestToRemind.recipients.map((email) => <li key={email} className="break-all">{email}</li>)}
            </ul>
          </>
        )}
      </ConfirmDialog>

      <Dialog
        open={voiding !== null}
        onClose={requestClose}
        title={t('agreements.requests.void.title')}
        labelledBy="agreement-request-void-title"
        describedBy="agreement-request-void-about"
        maxWidth="md"
        className="p-6"
      >
        <div data-testid="agreement-request-void-dialog">
          <h3 id="agreement-request-void-title" className="text-base font-semibold text-foreground">
            {t('agreements.requests.void.title')}
          </h3>
          {/* The focus starts in the field below: this is read out with the name of the window. */}
          <div id="agreement-request-void-about">
            {voiding && (
              <div className="mt-2" data-testid="agreement-request-void-name">
                <p className="text-sm font-medium">{templateLabel(voiding)}</p>
                {requestContext(voiding)}
              </div>
            )}
            <p className="mt-2 text-sm text-muted-foreground">{t('agreements.requests.void.description')}</p>
            {voiding && voiding.recipients.length > 0 && (
              <ul className="mt-1 list-disc pl-5 text-sm">
                {voiding.recipients.slice(0, MAX_VOID_RECIPIENTS).map((email) => <li key={email} className="break-all">{email}</li>)}
                {voiding.recipients.length > MAX_VOID_RECIPIENTS && (
                  <li>{t('agreements.requests.recipientsMore', { count: voiding.recipients.length - MAX_VOID_RECIPIENTS })}</li>
                )}
              </ul>
            )}
          </div>
          <label className="mt-4 block">
            <span className="mb-1 block text-sm font-medium text-foreground">{t('agreements.requests.void.reasonLabel')}</span>
            <textarea
              value={voidReason}
              maxLength={1000}
              rows={3}
              onChange={(e) => setVoidReason(e.target.value)}
              disabled={voidBusy}
              data-testid="agreement-request-void-reason"
              className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </label>
          <div className="mt-6 flex justify-end gap-3">
            <button
              type="button"
              onClick={requestClose}
              disabled={voidBusy}
              className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              onClick={() => { if (voiding) void list.once(voiding.id, () => voidRequest(voiding.id)); }}
              disabled={voidBusy}
              data-testid="agreement-request-void-confirm"
              className="rounded-md bg-destructive px-4 py-2 text-sm font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
            >
              {voidBusy ? t('agreements.requests.void.confirming') : t('agreements.requests.void.confirm')}
            </button>
          </div>
        </div>
      </Dialog>
      {discardDialog}
    </>
  );
}
