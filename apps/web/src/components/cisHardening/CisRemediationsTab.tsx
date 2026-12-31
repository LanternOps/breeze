import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Check, ChevronDown, ChevronRight, Loader2, X } from 'lucide-react';
import { formatDateTime, formatRelativeTime } from '@/lib/dateTimeFormat';
import { cn } from '@/lib/utils';
import { useOrgStore } from '../../stores/orgStore';
import { FilterSelect } from '../shared/FilterSelect';
import { DeviceCell } from '../shared/list';
import { MissingValue } from '../shared/states';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { usePermissions } from '@/lib/permissions';
import { runAction, ActionError } from '@/lib/runAction';
import { CisBaselineLink } from './CisBaselineLink';
import { CIS_ACTIONS_TD, CIS_ACTIONS_TH, CisListSearch, CisListView } from './CisListView';
import { CIS_FILTERS, REMEDIATION_STATUSES, useCisList } from './useCisList';
import HelpTooltip from '../shared/HelpTooltip';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';

type Remediation = {
  id: string;
  orgId: string;
  checkId: string;
  deviceId: string;
  baselineId: string | null;
  action: string;
  status: string;
  approvalStatus: string;
  requestedBy: string | null;
  createdAt: string;
  executedAt: string | null;
  deviceHostname: string;
  deviceDisplayName?: string | null;
  baselineName: string | null;
  // Audit evidence the API already stores (#9606).
  approvedBy?: string | null;
  approverName?: string | null;
  approvedAt?: string | null;
  approvalNote?: string | null;
  beforeState?: Record<string, unknown> | null;
  afterState?: Record<string, unknown> | null;
  rollbackHint?: string | null;
  details?: Record<string, unknown> | null;
};

/** What the dispatch writes as `details.returnedForReapprovalReason` (jobs/cisJobs.ts, API). */
const RETURN_REASONS = ['approval_expired', 'approver_lacks_execute'] as const;

/** Why an approved action went back for a new approval, while it waits for one. */
const returnReason = (rem: Remediation) =>
  RETURN_REASONS.find((reason) => rem.status === 'pending_approval' && rem.details?.returnedForReapprovalReason === reason) ?? null;

/** The device moved before the change was sent. The only reason without a text of its own in `details.error`. */
const movedBeforeDispatch = (rem: Remediation) =>
  rem.status === 'cancelled' && rem.details?.cancelledReason === 'device_org_changed_before_dispatch';

/** What the server, the device or the queue says about an action that ended without its change. */
const endText = (rem: Remediation) => {
  const text = rem.status === 'failed' || rem.status === 'cancelled' ? rem.details?.error ?? rem.details?.queueError : null;
  return typeof text === 'string' && text.trim() ? text : null;
};

const deviceLabel = (rem: Remediation) => rem.deviceDisplayName || rem.deviceHostname;

/** What the person who asked for the change wrote. */
const requestReason = (rem: Remediation | undefined) => {
  const reason = rem?.details?.reason;
  return typeof reason === 'string' && reason.trim() ? reason : null;
};

const hasEvidence = (rem: Remediation) =>
  Boolean(requestReason(rem) || rem.approvedBy || rem.approvedAt || rem.approvalNote || rem.beforeState || rem.afterState || rem.rollbackHint);

const statusBadge: Record<string, string> = {
  pending_approval: 'bg-amber-500/20 text-amber-800 border-amber-500/40',
  queued: 'bg-blue-500/20 text-blue-700 border-blue-500/30',
  in_progress: 'bg-sky-500/20 text-sky-700 border-sky-500/30',
  completed: 'bg-emerald-500/20 text-emerald-700 border-emerald-500/30',
  failed: 'bg-red-500/20 text-red-700 border-red-500/40',
  cancelled: 'bg-gray-500/20 text-gray-700 border-gray-500/30',
};

const approvalBadge: Record<string, string> = {
  pending: 'bg-amber-500/20 text-amber-800 border-amber-500/40',
  approved: 'bg-emerald-500/20 text-emerald-700 border-emerald-500/30',
  rejected: 'bg-red-500/20 text-red-700 border-red-500/40',
};

interface CisRemediationsTabProps {
  refreshKey: number;
  /** Called after an approve/reject so the page can refresh its pending-count card. */
  onMutate?: () => void;
}

type Decision = { remediation: Remediation; approved: boolean };

/** `POST /cis/remediate/approve` success bodies (approve and reject branches). */
type DecisionResult = {
  approved: boolean;
  queued?: number;
  rejected?: number;
  failedActionIds?: string[];
};

const isRetryableDecisionError = (err: unknown) =>
  !(err instanceof ActionError) ||
  err.status === 0 ||
  err.status >= 500 ||
  err.code === 'MFA_REQUIRED';

const isDecidable = (rem: Remediation) =>
  rem.status === 'pending_approval' && rem.approvalStatus === 'pending';

export default function CisRemediationsTab({ refreshKey, onMutate }: CisRemediationsTabProps) {
  const { t } = useTranslation('security');
  const currentUserId = useAuthStore((s) => s.user?.id);
  // Mirrors the route's `requireCisExecute` (devices:execute). UX only — the
  // API re-checks it, plus MFA, site scope and maker/checker.
  const { can } = usePermissions();
  const canDecide = can('devices', 'execute');
  const [decision, setDecision] = useState<Decision | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [deciding, setDeciding] = useState(false);
  const list = useCisList<Remediation, typeof CIS_FILTERS.remediations>({ path: '/cis/remediations', filters: CIS_FILTERS.remediations, refreshKey });
  const organizations = useOrgStore((s) => s.organizations);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const openDecision = (remediation: Remediation, approved: boolean) => {
    setDecisionNote('');
    setDecision({ remediation, approved });
  };

  const closeDecision = () => {
    if (deciding) return;
    setDecision(null);
  };

  const handleDecide = async () => {
    if (!decision) return;
    const { remediation, approved } = decision;
    const errorFallback = approved
      ? t('cisHardeningCisRemediationsTab.decision.approveFailed')
      : t('cisHardeningCisRemediationsTab.decision.rejectFailed');
    const note = decisionNote.trim();
    setDeciding(true);
    try {
      const result = await runAction<DecisionResult>({
        request: () => fetchWithAuth('/cis/remediate/approve', {
          method: 'POST',
          body: JSON.stringify({
            actionIds: [remediation.id],
            approved,
            ...(note ? { note } : {}),
          }),
        }),
        errorFallback,
        friendly: (code) =>
          code === 'MFA_REQUIRED' ? t('cisHardeningCisRemediationsTab.decision.mfaRequired') : undefined,
      });
      // The route answers 200 even when the approval was recorded but the job
      // could not be queued — it reverts those rows to pending and lists them in
      // `failedActionIds`. A success toast there would claim a fix is on its way
      // when nothing was dispatched.
      if (approved && (result?.failedActionIds?.length ?? 0) > 0) {
        showToast({ type: 'warning', message: t('cisHardeningCisRemediationsTab.decision.queueFailed') });
      } else {
        showToast({
          type: 'success',
          message: approved
            ? t('cisHardeningCisRemediationsTab.decision.approved', { checkId: remediation.checkId })
            : t('cisHardeningCisRemediationsTab.decision.rejected', { checkId: remediation.checkId }),
        });
      }
      setDecision(null);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: errorFallback });
      // Keep the dialog (and its note) open only when a retry can succeed:
      // network failure, a server error, or MFA (after signing in again).
      // Any other 4xx (already decided by someone else, gone, out of scope,
      // own request) would fail the same way again, so close it.
      if (!isRetryableDecisionError(err)) setDecision(null);
      // The row may have been decided by someone else meanwhile: refetch either way.
    } finally {
      setDeciding(false);
    }
    // The page's refresh bumps `refreshKey`, which refetches this table too.
    if (onMutate) onMutate();
    else list.read.reload();
  };

  const columnCount = canDecide ? 10 : 9;

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="cis-remediations-tab">
      <div className="flex items-center justify-between">
        <h3 className="text-lg font-semibold">
          {t('cisHardeningCisRemediationsTab.title')}
          <HelpTooltip text={t('cisHardeningCisRemediationsTab.tooltip')} />
        </h3>
        <FilterSelect
          label={t('cisHardeningCisRemediationsTab.filters.statusFilterLabel')}
          value={list.view.filters.status ?? 'all'}
          onChange={(e) => list.view.setFilter('status', REMEDIATION_STATUSES.find((status) => status === e.target.value))}
          className="h-10"
        >
          <option value="all">{t('cisHardeningCisRemediationsTab.filters.allStatuses')}</option>
          {REMEDIATION_STATUSES.map((status) => (
            <option key={status} value={status}>
              {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.status.${status}`)}
            </option>
          ))}
        </FilterSelect>
      </div>

      <div className="mt-4 flex">
        <CisListSearch list={list} scope={t('cisHardeningCisRemediationsTab.searchPlaceholder')} testId="cis-remediations" />
      </div>

      <CisListView
        list={list}
        object={t('common:stateParts.objects.remediations')}
        label={t('cisHardeningCisRemediationsTab.title')}
        loadingLabel={t('cisHardeningCisRemediationsTab.loading')}
        emptyText={t('cisHardeningCisRemediationsTab.empty')}
        columnCount={columnCount}
        testId="cis-remediations"
        head={
          <>
            <th className="w-8 px-4 py-3" />
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.checkId')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.device')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.baseline')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.action')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.status')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.approval')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.requested')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.completed')}</th>
            {canDecide && (
              <th className={CIS_ACTIONS_TH}>{t('cisHardeningCisRemediationsTab.table.decision')}</th>
            )}
          </>
        }
      >
        {(rem) => (
          <Fragment key={rem.id}>
          <tr className="text-sm" data-testid={`cis-remediation-row-${rem.id}`}>
            <td className="px-4 py-3">
              <button
                type="button"
                onClick={() => setExpandedId(expandedId === rem.id ? null : rem.id)}
                aria-expanded={expandedId === rem.id}
                aria-label={t('cisHardeningCisRemediationsTab.detail.toggle')}
                data-testid={`cis-remediation-toggle-${rem.id}`}
                className="rounded-md p-1 hover:bg-muted"
              >
                {expandedId === rem.id ? (
                  <ChevronDown className="h-4 w-4 text-muted-foreground" />
                ) : (
                  <ChevronRight className="h-4 w-4 text-muted-foreground" />
                )}
              </button>
            </td>
            <td className="px-4 py-3">
              <code className="font-mono text-xs">{rem.checkId}</code>
            </td>
            <td className="px-4 py-3 font-medium" title={rem.deviceHostname}>
              {/* With all organizations in view the cell names the device's own. */}
              <DeviceCell
                device={{
                  id: rem.deviceId,
                  name: deviceLabel(rem),
                  hostname: rem.deviceHostname,
                  orgId: rem.orgId,
                  orgName: organizations.find((org) => org.id === rem.orgId)?.name,
                }}
              />
            </td>
            <td className="px-4 py-3">
              {rem.baselineId && rem.baselineName ? <CisBaselineLink id={rem.baselineId} name={rem.baselineName} /> : <MissingValue reason="none" />}
            </td>
            <td className="px-4 py-3 capitalize text-muted-foreground">
              {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.actions.${rem.action}`, { defaultValue: rem.action })}
            </td>
            <td className="px-4 py-3">
              <span
                className={cn(
                  'inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold',
                  statusBadge[rem.status] ?? statusBadge.cancelled
                )}
              >
                {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.status.${rem.status}`, {
                  defaultValue: rem.status.replace(/_/g, ' '),
                })}
              </span>
              {movedBeforeDispatch(rem) && (
                <p data-testid={`cis-remediation-cancelled-${rem.id}`} className="mt-1 max-w-56 text-xs text-muted-foreground">
                  {t('cisHardeningCisRemediationsTab.cancelled.device_org_changed_before_dispatch')}
                </p>
              )}
              {endText(rem) && (
                <p data-testid={`cis-remediation-end-${rem.id}`} title={endText(rem)!} className="mt-1 line-clamp-2 max-w-56 text-xs text-muted-foreground">
                  {endText(rem)}
                </p>
              )}
            </td>
            <td className="px-4 py-3">
              <span
                className={cn(
                  'inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold',
                  approvalBadge[rem.approvalStatus] ?? approvalBadge.pending
                )}
              >
                {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.approval.${rem.approvalStatus}`, {
                  defaultValue: rem.approvalStatus.replace(/_/g, ' '),
                })}
              </span>
              {returnReason(rem) && (
                <p data-testid={`cis-remediation-returned-${rem.id}`} className="mt-1 max-w-56 text-xs text-muted-foreground">
                  {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.returned.${returnReason(rem)}`)}
                </p>
              )}
            </td>
            <td className="px-4 py-3 text-xs text-muted-foreground" title={formatDateTime(rem.createdAt)}>
              {formatRelativeTime(rem.createdAt)}
            </td>
            <td className="px-4 py-3 text-xs text-muted-foreground" title={rem.executedAt ? formatDateTime(rem.executedAt) : undefined}>
              {rem.executedAt ? formatRelativeTime(rem.executedAt) : '-'}
            </td>
            {canDecide && (
              <td className={cn(CIS_ACTIONS_TD, 'text-right')}>
                {/* No decision from a row that is being read again: it may be decided already. */}
              {isDecidable(rem) && (() => {
                  // Maker/checker: the route refuses to let the requester
                  // approve their own action (rejecting it is allowed).
                  const ownRequest = !!currentUserId && rem.requestedBy === currentUserId;
                  return (
                    <div className="inline-flex gap-2">
                      {/* The hint sits on a wrapper (the disabled button passes pointer events
                          through to it): a disabled button fires none, so its own `title` is unreliable. */}
                      <span title={ownRequest ? t('cisHardeningCisRemediationsTab.decision.ownRequest') : undefined}>
                        <button
                          type="button"
                          onClick={() => openDecision(rem, true)}
                          disabled={ownRequest || list.read.loading}
                          aria-label={ownRequest
                            ? `${t('cisHardeningCisRemediationsTab.decision.approve')}: ${t('cisHardeningCisRemediationsTab.decision.ownRequest')}`
                            : undefined}
                          data-testid={`cis-remediation-approve-${rem.id}`}
                          className="inline-flex h-8 items-center gap-1 rounded-md border px-2.5 text-xs font-medium hover:bg-muted disabled:pointer-events-none disabled:opacity-50"
                        >
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          {t('cisHardeningCisRemediationsTab.decision.approve')}
                        </button>
                      </span>
                      <button
                        type="button"
                        onClick={() => openDecision(rem, false)}
                        disabled={list.read.loading}
                        data-testid={`cis-remediation-reject-${rem.id}`}
                        className="inline-flex h-8 items-center gap-1 rounded-md border px-2.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                        {t('cisHardeningCisRemediationsTab.decision.reject')}
                      </button>
                    </div>
                  );
                })()}
              </td>
            )}
          </tr>
          {expandedId === rem.id && (
            <tr data-testid={`cis-remediation-detail-${rem.id}`}>
              <td colSpan={columnCount} className="bg-muted/20 px-4 py-3">
                {hasEvidence(rem) ? (
                  <dl className="grid gap-3 text-sm sm:grid-cols-2">
                    {requestReason(rem) && (
                      <div className="sm:col-span-2">
                        <dt className="text-xs font-semibold uppercase text-muted-foreground">
                          {t('cisHardeningCisRemediationsTab.detail.reason')}
                        </dt>
                        <dd className="wrap-break-word">{requestReason(rem)}</dd>
                      </div>
                    )}
                    <div>
                      <dt className="text-xs font-semibold uppercase text-muted-foreground">
                        {t('cisHardeningCisRemediationsTab.detail.approvedBy')}
                      </dt>
                      <dd>{rem.approverName ?? (rem.approvedBy ? t('cisHardeningCisRemediationsTab.detail.unknownApprover') : '-')}</dd>
                    </div>
                    <div>
                      <dt className="text-xs font-semibold uppercase text-muted-foreground">
                        {t('cisHardeningCisRemediationsTab.detail.approvedAt')}
                      </dt>
                      <dd>{rem.approvedAt ? formatDateTime(rem.approvedAt) : '-'}</dd>
                    </div>
                    {rem.approvalNote && (
                      <div className="sm:col-span-2">
                        <dt className="text-xs font-semibold uppercase text-muted-foreground">
                          {t('cisHardeningCisRemediationsTab.detail.note')}
                        </dt>
                        <dd>{rem.approvalNote}</dd>
                      </div>
                    )}
                    <div>
                      <dt className="text-xs font-semibold uppercase text-muted-foreground">
                        {t('cisHardeningCisRemediationsTab.detail.beforeState')}
                      </dt>
                      <dd>
                        <pre className="overflow-x-auto rounded-md border bg-card p-2 text-xs">{rem.beforeState ? JSON.stringify(rem.beforeState, null, 2) : '-'}</pre>
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs font-semibold uppercase text-muted-foreground">
                        {t('cisHardeningCisRemediationsTab.detail.afterState')}
                      </dt>
                      <dd>
                        <pre className="overflow-x-auto rounded-md border bg-card p-2 text-xs">{rem.afterState ? JSON.stringify(rem.afterState, null, 2) : '-'}</pre>
                      </dd>
                    </div>
                    <div className="sm:col-span-2">
                      <dt className="text-xs font-semibold uppercase text-muted-foreground">
                        {t('cisHardeningCisRemediationsTab.detail.rollbackHint')}
                      </dt>
                      <dd>{rem.rollbackHint ?? '-'}</dd>
                    </div>
                  </dl>
                ) : (
                  <p className="text-center text-sm text-muted-foreground">
                    {t('cisHardeningCisRemediationsTab.detail.noEvidence')}
                  </p>
                )}
              </td>
            </tr>
          )}
          </Fragment>
        )}
      </CisListView>

      <ConfirmDialog
        open={decision !== null}
        onClose={closeDecision}
        onConfirm={() => void handleDecide()}
        variant={decision?.approved ? 'warning' : 'destructive'}
        isLoading={deciding}
        confirmTestId="cis-remediation-decision-confirm"
        title={decision?.approved
          ? t('cisHardeningCisRemediationsTab.decision.approveTitle')
          : t('cisHardeningCisRemediationsTab.decision.rejectTitle')}
        message={!decision
          ? ''
          : decision.approved
            ? t('cisHardeningCisRemediationsTab.decision.approveMessage', {
                checkId: decision.remediation.checkId,
                device: deviceLabel(decision.remediation),
              })
            : t('cisHardeningCisRemediationsTab.decision.rejectMessage', {
                checkId: decision.remediation.checkId,
                device: deviceLabel(decision.remediation),
              })}
        confirmLabel={decision?.approved
          ? t('cisHardeningCisRemediationsTab.decision.approve')
          : t('cisHardeningCisRemediationsTab.decision.reject')}
      >
        {requestReason(decision?.remediation) && (
          <p className="mb-3 max-h-32 overflow-y-auto wrap-break-word text-sm" data-testid="cis-remediation-decision-reason">
            <span className="font-medium">{t('cisHardeningCisRemediationsTab.detail.reason')}:</span>{' '}
            {requestReason(decision?.remediation)}
          </p>
        )}
        <label className="block text-sm font-medium" htmlFor="cis-remediation-decision-note">
          {t('cisHardeningCisRemediationsTab.decision.noteLabel')}
        </label>
        <textarea
          id="cis-remediation-decision-note"
          data-testid="cis-remediation-decision-note"
          value={decisionNote}
          onChange={(e) => setDecisionNote(e.target.value)}
          maxLength={1000}
          rows={3}
          className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
        />
      </ConfirmDialog>
    </div>
  );
}
