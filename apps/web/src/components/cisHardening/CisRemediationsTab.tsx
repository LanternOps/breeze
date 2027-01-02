import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Check, ChevronDown, ChevronRight, X } from 'lucide-react';
import { formatDateTime, formatRelativeTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { cn } from '@/lib/utils';
import { orgScopeKey, useOrgScope } from '@/hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { FilterSelect } from '../shared/FilterSelect';
import { DeviceCell } from '../shared/list';
import { MissingValue } from '../shared/states';
import { usePermissions } from '@/lib/permissions';
import { CisBaselineLink } from './CisBaselineLink';
import { CIS_ACTIONS_TD, CIS_ACTIONS_TH, CisListSearch, CisListView } from './CisListView';
import { CIS_FILTERS, REMEDIATION_STATUSES, useCisList } from './useCisList';
import HelpTooltip from '../shared/HelpTooltip';
import { BulkBar, gateBulkAction } from '../shared/list/BulkBar';
import type { ListRowSelection } from '../shared/list/parts';
import { SelectPageBox, SelectRowBox } from '../shared/list/SelectBoxes';
import type { ObjectAction } from '../shared/list/types';
import { useListSelection } from '../shared/list/useListSelection';
import CisRemediationDecision, { type Decision } from './CisRemediationDecision';
import {
  DECISIONS_MAX, deviceLabel, isApprovable, isDecidable, requestReason, type DecisionOutcome, type RefusalReason, type Remediation,
} from './cisRemediation';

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

const idOf = (rem: Remediation) => rem.id;

export default function CisRemediationsTab({ refreshKey, onMutate }: CisRemediationsTabProps) {
  const { t } = useTranslation('security');
  // Mirrors the route's `requireCisExecute` (devices:execute). UX only — the
  // API re-checks it, plus MFA and site scope.
  const { can } = usePermissions();
  const canDecide = can('devices', 'execute');
  const list = useCisList<Remediation, typeof CIS_FILTERS.remediations>({ path: '/cis/remediations', filters: CIS_FILTERS.remediations, refreshKey });
  const organizations = useOrgStore((s) => s.organizations);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // ─── Deciding, one or several ───────────────────────────────────────────

  const scopeKey = orgScopeKey(useOrgScope());
  const view = JSON.stringify([scopeKey, list.view.filters, list.view.search.trim(), list.view.page, list.view.pageSize]);
  const isSelectable = useCallback(
    (rem: Remediation) => isDecidable(rem) || { reason: t('cisHardeningCisRemediationsTab.bulk.onlyWaiting') },
    [t],
  );
  // Only what is on screen, as it is now: a request that left the page or was decided loses its tick.
  const waitingIds = useMemo(() => (list.rows ? new Set(list.rows.filter(isDecidable).map(idOf)) : undefined), [list.rows]);
  const selection = useListSelection<Remediation>({ getRowId: idOf, isSelectable, resetKey: view, presentIds: waitingIds });
  const ticked = canDecide ? (list.rows ?? []).filter((rem) => isDecidable(rem) && selection.isSelected(rem.id)) : [];

  // The question goes with the organization it was asked in, and does not come back with it.
  const [asked, setAsked] = useState<{ scopeKey: string; decision: Decision } | null>(null);
  if (asked && asked.scopeKey !== scopeKey) setAsked(null);
  const question = asked?.scopeKey === scopeKey ? asked.decision : null;
  // An answer that comes after the organization was switched closes its own question only.
  const closeQuestion = () => setAsked((now) => (now === asked ? null : now));

  // Why requests were not decided, for the view of the list they were asked in.
  const [refused, setRefused] = useState<{ view: string; byId: ReadonlyMap<string, { rem: Remediation; reason: RefusalReason }> } | null>(null);
  const refusals = refused?.view === view ? refused.byId : null;
  const viewNow = useRef(view);
  useEffect(() => { viewNow.current = view; }, [view]);
  /** The reason to draw on a row: all but one are said of a request that still waits. */
  const refusalOn = (rem: Remediation) => {
    const reason = refusals?.get(rem.id)?.reason;
    return reason && (reason === 'refused.decided' || isDecidable(rem)) ? reason : null;
  };
  // Those that the list, read again, no longer holds.
  const refusedAway = refusals && list.rows && !list.read.loading
    ? [...refusals.values()].filter(({ rem }) => !list.rows!.some((row) => row.id === rem.id))
    : [];

  const ask = (remediations: Remediation[], approved: boolean) => {
    if (remediations.length > 0) setAsked({ scopeKey, decision: { remediations, approved } });
  };

  const afterAnswer = (outcome: DecisionOutcome | null) => {
    if (outcome && viewNow.current === view) {
      selection.settle({ rowIds: outcome.done });
      const byId = new Map(refusals ?? []);
      for (const id of outcome.done) byId.delete(id);
      for (const rem of question?.remediations ?? []) {
        const reason = outcome.refused.get(rem.id);
        if (reason) byId.set(rem.id, { rem, reason });
      }
      setRefused({ view, byId });
    }
    // The page's refresh bumps `refreshKey`, which refetches this table too.
    if (onMutate) onMutate();
    else list.read.reload();
  };

  const rollbackReason = t('cisHardeningCisRemediationsTab.bulk.rollback');
  const bulkActions: ObjectAction<Remediation, unknown>[] = [
    {
      id: 'approve', label: t('cisHardeningCisRemediationsTab.decision.approve'), surfaces: ['bulk'], matching: false, maxTargets: DECISIONS_MAX,
      appliesTo: (rem) => isApprovable(rem) || { reason: rollbackReason },
      explainIneligible: true,
      run: async () => ask(ticked.filter(isApprovable), true),
    },
    {
      id: 'reject', label: t('cisHardeningCisRemediationsTab.decision.reject'), surfaces: ['bulk'], matching: false, maxTargets: DECISIONS_MAX,
      confirm: 'destructive',
      appliesTo: isSelectable,
      run: async () => ask(ticked, false),
    },
  ];
  const tickedRows = new Map(ticked.map((rem) => [rem.id, { row: rem, facts: null }]));
  const pageRows = list.rows ?? [];
  const boxes: ListRowSelection<Remediation> = {
    isSelected: selection.isSelected,
    selectableReason: selection.selectableReason,
    onToggleRow: (rem, shiftKey) => selection.toggleRow(rem, { shiftKey, pageRows }),
    pageState: selection.pageState(pageRows),
    onTogglePage: () => selection.togglePage(pageRows),
    pageReason: pageRows.some(isDecidable) ? null : t('cisHardeningCisRemediationsTab.bulk.onlyWaiting'),
    rowLabel: (rem) => `${rem.checkId}, ${deviceLabel(rem)}`,
  };

  const columnCount = canDecide ? 11 : 9;

  return (
    <div className={cn('rounded-lg border bg-card p-6 shadow-xs', ticked.length > 0 && 'max-sm:pb-24')} data-testid="cis-remediations-tab">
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
        <CisListSearch list={list} scope={t('cisHardeningCisRemediationsTab.searchPlaceholder')} className="sm:w-80" testId="cis-remediations" />
      </div>

      <span role="status" aria-live="polite" className="sr-only">{selection.announcement}</span>
      {ticked.length > 0 && (
        <div className="sm:sticky sm:top-0 sm:z-20 sm:mt-4">
          <BulkBar
            selectedLabel={t('common:list.selection.announceSelected', { count: ticked.length, formatted: formatNumber(ticked.length) })}
            actions={bulkActions}
            gateFor={(action) => gateBulkAction(action, { mode: 'ids', rows: tickedRows })}
            onRun={(action) => action.run({ mode: 'ids', ids: ticked.map(idOf), facts: [] })}
            onClear={selection.clear}
            // No decision from rows that are being read again: they may be decided already.
            unavailable={list.read.loading ? t('cisHardeningCisRemediationsTab.loading') : null}
            testId="cis-remediations-bulk"
          />
        </div>
      )}

      {refusedAway.length > 0 && (
        <div role="status" data-testid="cis-remediations-refused" className="mt-4 flex items-start gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
          <ul className="max-h-40 min-w-0 flex-1 space-y-1 overflow-y-auto wrap-break-word">
            {refusedAway.map(({ rem, reason }) => (
              <li key={rem.id}>{rem.checkId}, {deviceLabel(rem)}: {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.bulk.${reason}`)}</li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => setRefused({ view, byId: new Map([...refusals!].filter(([id]) => !refusedAway.some(({ rem }) => rem.id === id))) })}
            aria-label={t('common:actions.close')}
            title={t('common:actions.close')}
            className="rounded-md p-1 hover:bg-muted"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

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
            {canDecide && (
              <th className="w-8 py-3 pl-4">
                <SelectPageBox selection={boxes} testId="cis-remediations-select-page" hideLabel disabled={list.read.loading} />
              </th>
            )}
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
            {canDecide && (
              <td className="py-3 pl-4">
                <SelectRowBox row={rem} id={rem.id} selection={boxes} testId={`cis-remediation-select-${rem.id}`} />
              </td>
            )}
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
              {refusalOn(rem) && (
                <p data-testid={`cis-remediation-refused-${rem.id}`} className="mt-1 max-w-56 text-xs text-destructive">
                  {t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.bulk.${refusalOn(rem)}`)}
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
                {isDecidable(rem) && (
                  <div className="inline-flex gap-2">
                    <button
                      type="button"
                      onClick={() => ask([rem], true)}
                      disabled={list.read.loading || !isApprovable(rem)}
                      title={isApprovable(rem) ? undefined : rollbackReason}
                      data-testid={`cis-remediation-approve-${rem.id}`}
                      className="inline-flex h-8 items-center gap-1 rounded-md border px-2.5 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      {t('cisHardeningCisRemediationsTab.decision.approve')}
                    </button>
                    <button
                      type="button"
                      onClick={() => ask([rem], false)}
                      disabled={list.read.loading}
                      data-testid={`cis-remediation-reject-${rem.id}`}
                      className="inline-flex h-8 items-center gap-1 rounded-md border px-2.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                      {t('cisHardeningCisRemediationsTab.decision.reject')}
                    </button>
                  </div>
                )}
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

      {question && <CisRemediationDecision decision={question} onClose={closeQuestion} onAnswered={afterAnswer} />}
    </div>
  );
}
