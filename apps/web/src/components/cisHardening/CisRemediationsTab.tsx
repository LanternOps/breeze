import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { X } from 'lucide-react';
import { formatNumber } from '@/lib/i18n/format';
import { cn } from '@/lib/utils';
import { orgScopeKey, useOrgScope } from '@/hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { FilterSelect } from '../shared/FilterSelect';
import { usePermissions } from '@/lib/permissions';
import { CisListSearch, CisListView } from './CisListView';
import { CIS_FILTERS, REMEDIATION_STATUSES, useCisList } from './useCisList';
import HelpTooltip from '../shared/HelpTooltip';
import { BulkBar, gateBulkAction } from '../shared/list/BulkBar';
import type { ListRowSelection } from '../shared/list/parts';
import { SelectPageBox } from '../shared/list/SelectBoxes';
import type { ObjectAction } from '../shared/list/types';
import { useListSelection } from '../shared/list/useListSelection';
import CisRemediationDecision, { type Decision } from './CisRemediationDecision';
import { DECISION_TH, DEVICE_TH, RemediationCard, RemediationRow } from './CisRemediationRow';
import {
  DECISIONS_MAX, deviceLabel, isApprovable, isDecidable, type DecisionOutcome, type RefusalReason, type Remediation,
} from './cisRemediation';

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

  /** What the row of the table and the card on a phone draw. */
  const partsOf = (rem: Remediation) => ({
    rem,
    orgName: organizations.find((org) => org.id === rem.orgId)?.name,
    boxes: canDecide ? boxes : null,
    refusal: refusalOn(rem),
    expanded: expandedId === rem.id,
    onToggle: () => setExpandedId(expandedId === rem.id ? null : rem.id),
    reading: list.read.loading,
    onAsk: (approved: boolean) => ask([rem], approved),
  });

  return (
    <div className={cn('rounded-lg border bg-card p-6 shadow-xs max-sm:p-4', ticked.length > 0 && 'max-sm:pb-24')} data-testid="cis-remediations-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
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
        columnCount={canDecide ? 11 : 9}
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
            <th className={DEVICE_TH}>{t('cisHardeningCisRemediationsTab.table.device')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.baseline')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.action')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.status')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.approval')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.requested')}</th>
            <th className="px-4 py-3">{t('cisHardeningCisRemediationsTab.table.completed')}</th>
            {canDecide && (
              <th className={DECISION_TH}>{t('cisHardeningCisRemediationsTab.table.decision')}</th>
            )}
          </>
        }
        cardsHead={canDecide && (
          // In line with the boxes of the cards.
          <SelectPageBox selection={boxes} testId="cis-remediations-cards-select-page" disabled={list.read.loading} className="mb-1 flex min-h-11 gap-3 px-4" />
        )}
        card={(rem) => <RemediationCard key={rem.id} {...partsOf(rem)} />}
      >
        {(rem) => <RemediationRow key={rem.id} {...partsOf(rem)} />}
      </CisListView>

      {question && <CisRemediationDecision decision={question} onClose={closeQuestion} onAnswered={afterAnswer} />}
    </div>
  );
}
