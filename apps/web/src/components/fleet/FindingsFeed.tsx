import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Info, Loader2, Sparkles, ChevronRight } from 'lucide-react';
import { cn, formatRelativeTime } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/format';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { usePermissions } from '@/lib/permissions';
import { useHashState } from '@/lib/useHashState';
import { useOrgScope } from '@/hooks/useOrgScope';
import type { FleetFinding, FleetFindingDetail } from '@/services/fleetFindings';
import {
  KIND_LABEL_KEYS, SEVERITY_ICONS, SEVERITY_ICON_CLASSES,
  SEVERITY_LABEL_KEYS, STATUS_CHIP_CLASSES, STATUS_LABEL_KEYS,
} from './findingLabels';
import FindingDrawer from './FindingDrawer';
import FindingFilterBar from './FindingFilterBar';
import DismissFindingsDialog from './DismissFindingsDialog';
import { dismissFindings, showDismissOutcome } from './dismissFindings';
import {
  ACTIVE_STATUSES, RESOLVED_WINDOW, findingFilterSupports, findingHashAcrossOrgSwitch, findingIdFromHash, findingListQuery,
  hashWithFinding, hashWithoutFinding, withoutOrganization,
} from './findingFilterQuery';
import { useFindingsList } from './useFindingsList';
import { replaceUrl } from '../../lib/replaceUrl';
import { EmptyState } from '../shared/EmptyState';
import { EntityLink } from '../shared/EntityLink';
import ReadFailed from '../shared/ReadFailed';
import { UnreadableFilterState } from '../shared/filter/UnreadableFilterState';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import { BulkBar, gateBulkAction } from '../shared/list/BulkBar';
import type { ObjectAction } from '../shared/list/types';
import { useListFocus } from '../shared/list/useListFocus';
import { useListSelection } from '../shared/list/useListSelection';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { NoMatchState } from '../shared/states/NoMatchState';
import { StateRegion, borrow } from '../shared/states/StateRegion';
import { showToast } from '../shared/Toast';

const findingId = (finding: FleetFinding): string => finding.id;
const isDismissable = (finding: FleetFinding): boolean => ACTIVE_STATUSES.includes(finding.status);

interface FindingsFeedProps {
  /** Task 10 owns the remediation picker; the drawer only raises the intent. */
  onRemediate?: (finding: FleetFindingDetail) => void;
  /** Opens one run of the open finding, and `runsRevision` says when to read its history again. */
  onOpenRun?: (runId: string) => void;
  runsRevision?: number;
  /** Counts up when the page's Refresh was pressed; `onReading` says whether the list is being read. */
  refreshes?: number;
  onReading?: (reading: boolean) => void;
}

/** The findings of the page that names them: the heading and Refresh are the page's. */
export default function FindingsFeed({ onRemediate, onOpenRun, runsRevision, refreshes = 0, onReading }: FindingsFeedProps) {
  const { t } = useTranslation('common');

  // The list follows the organization switcher (#13852). With one organization
  // picked there, every request names it and the filter bar offers none; on
  // "All organizations" the filter can name one. Nothing is requested until the
  // switcher has resolved, so a cold load never shows every organization's
  // findings and then narrows.
  const orgScope = useOrgScope();
  const scopeResolved = orgScope.status !== 'loading';
  const switcherOrgId = orgScope.scope === 'org' ? orgScope.orgId : null;

  // One rule for what the bar offers and what the list is asked for.
  const byOrganization = switcherOrgId === null;
  const supports = useMemo(() => findingFilterSupports(t, { byOrganization }), [t, byOrganization]);
  const filterHash = useListFilterHash({ supports });
  const { filter, held, setFilter, clearFilters } = filterHash;

  // The filter's organization goes with the organizations it was chosen among;
  // the other conditions mean the same in each. The switcher itself remounts
  // the page and takes the hash along; this is for a change without that.
  useEffect(() => keepHashAcrossOrgSwitch(() => findingHashAcrossOrgSwitch(window.location.hash)), []);
  const settledScope = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!scopeResolved) return;
    const switched = settledScope.current !== undefined && settledScope.current !== switcherOrgId;
    settledScope.current = switcherOrgId;
    const kept = filter && withoutOrganization(filter);
    if (switched && kept !== filter && JSON.stringify(kept) !== JSON.stringify(filter)) setFilter(kept);
  }, [scopeResolved, switcherOrgId, filter, setFilter]);

  const view = JSON.stringify([switcherOrgId, filter, filterHash.unreadableFilter ?? null]);
  const query = findingListQuery(held ? null : filter, switcherOrgId);
  const list = useFindingsList({ view, query, canRead: filterHash.ready && scopeResolved && !held });
  const { applyChanges, reading } = list;
  const findings = held ? null : list.rows;

  const reload = useRef(list.reload);
  reload.current = list.reload;
  const shownRefreshes = useRef(refreshes);
  useEffect(() => {
    if (shownRefreshes.current === refreshes) return;
    shownRefreshes.current = refreshes;
    reload.current();
  }, [refreshes]);
  useEffect(() => onReading?.(reading), [onReading, reading]);

  // ─── The open finding ───────────────────────────────────────────────────

  // Hash-derived, but adopted post-mount: reading the fragment in a useState
  // initializer is an SSR hydration mismatch (#2421). useHashState also owns
  // the `hashchange` subscription for back/forward navigation. The drawer reads
  // the finding by its id, so one that the filter leaves out opens as well.
  const [selectedId, setSelectedId] = useHashState<string | null>(null, findingIdFromHash);
  // The organization of the open finding, learnt from the clicked row or from
  // the drawer's loaded detail (a hash deep link carries only the id).
  const [selectedOrg, setSelectedOrg] = useState<{ findingId: string; orgId: string } | null>(null);

  const selectFinding = useCallback((finding: FleetFinding) => {
    setSelectedOrg({ findingId: finding.id, orgId: finding.orgId });
    setSelectedId(finding.id);
    window.location.hash = hashWithFinding(window.location.hash, finding.id);
  }, [setSelectedId]);

  const closeDrawer = useCallback(() => {
    setSelectedId(null);
    replaceUrl(window.location.pathname + window.location.search + hashWithoutFinding(window.location.hash));
  }, [setSelectedId]);

  const noteLoadedFinding = useCallback((detail: FleetFindingDetail) => {
    setSelectedOrg({ findingId: detail.id, orgId: detail.orgId });
  }, []);

  // An open finding of another organization than the switcher's closes: on a
  // switch, and when a detail still loading at the switch turns out to be
  // another organization's. On "All organizations" every finding belongs.
  const selectedFindingOrgId =
    selectedId && selectedOrg?.findingId === selectedId ? selectedOrg.orgId : null;
  useEffect(() => {
    if (!switcherOrgId || !selectedFindingOrgId) return;
    if (selectedFindingOrgId !== switcherOrgId) closeDrawer();
  }, [switcherOrgId, selectedFindingOrgId, closeDrawer]);

  const applyStatusChange = useCallback((updated: FleetFinding) => applyChanges([updated]), [applyChanges]);

  // ─── Dismissing several ─────────────────────────────────────────────────

  const { can } = usePermissions();
  // The right that the drawer's Dismiss needs. A list of closed findings has nothing to dismiss.
  const selectable = can('devices', 'write') && query.statuses.some((s) => ACTIVE_STATUSES.includes(s));
  const isSelectable = useCallback(
    (finding: FleetFinding) => isDismissable(finding) || { reason: t('fleetFindingFilters.dismiss.onlyActive') },
    [t],
  );
  // A ticked finding that left the list, or was closed while it stays in it, is unticked.
  const dismissableIds = useMemo(() => (findings ? new Set(findings.filter(isDismissable).map(findingId)) : undefined), [findings]);
  const selection = useListSelection<FleetFinding>({ getRowId: findingId, isSelectable, resetKey: view, presentIds: dismissableIds });
  // Only what is on screen, as it is now: never a row as it was when it was ticked.
  const ticked = selectable ? (findings ?? []).filter((f) => selection.isSelected(f.id)) : [];

  const [question, setQuestion] = useState<{ view: string; findings: FleetFinding[]; gone: number } | null>(null);
  const [dismissing, setDismissing] = useState(false);
  // The question goes with the list it was asked on. A new read of that list only
  // takes out the findings that are no longer there to dismiss, and counts them.
  const stands = question !== null && question.view === view && selectable && findings !== null;
  if (question && !dismissing) {
    const left = question.findings.filter((f) => dismissableIds?.has(f.id));
    if (!stands) setQuestion(null);
    else if (left.length < question.findings.length) {
      setQuestion({ view, findings: left, gone: question.gone + question.findings.length - left.length });
    }
  }
  const asked = question !== null && question.findings.length > 0 && (stands || (dismissing && question.view === view)) ? question : null;

  const dismissAction: ObjectAction<FleetFinding, unknown> = {
    id: 'dismiss',
    label: t('fleetFindingFilters.dismiss.action'),
    appliesTo: isSelectable,
    surfaces: ['bulk'],
    matching: false,
    run: async () => setQuestion({ view, findings: ticked.filter(isDismissable), gone: 0 }),
  };
  const tickedRows = new Map(ticked.map((f) => [f.id, { row: f, facts: null }]));

  const focusRoot = useRef<HTMLDivElement>(null);
  useListFocus(focusRoot, t('longTail.fleet.FindingsFeed.title'));

  // The button that opened the question goes with the ticks: focus stays in this part of the page.
  const answered = useRef(false);
  const nothingLeft = question?.findings.length === 0;
  useEffect(() => {
    if (!nothingLeft) return;
    answered.current = true;
    showToast({ type: 'warning', message: t('fleetFindingFilters.dismiss.allGone') });
    setQuestion(null);
  }, [nothingLeft, t]);
  useEffect(() => {
    if (question || !answered.current) return;
    answered.current = false;
    const root = focusRoot.current;
    if (!root || (document.activeElement && document.activeElement !== document.body)) return;
    borrow(root, { tabindex: '-1', role: 'group', 'aria-label': t('longTail.fleet.FindingsFeed.title') });
    root.focus();
  }, [question, t]);

  const dismissAsked = async (note: string) => {
    if (!question || dismissing) return;
    setDismissing(true);
    let refused: FleetFinding[] = [];
    try {
      const outcome = await dismissFindings(question.findings, note, t);
      if (!outcome.signedOut) refused = outcome.failed.map(({ finding }) => finding);
      selection.untickRows(outcome.dismissed);
      applyChanges(outcome.dismissed, { reread: outcome.failed.length > 0 });
      showDismissOutcome(outcome, t);
    } finally {
      answered.current = refused.length === 0;
      setDismissing(false);
      // What was refused is asked about again, with the reason.
      setQuestion(refused.length > 0 ? { ...question, findings: refused, gone: 0 } : null);
    }
  };

  // ─── What the list shows ────────────────────────────────────────────────

  // One organization in scope and no filter: the list is empty for that
  // organization only, so the title must not speak for the whole fleet.
  const scopedOrgName = orgScope.scope === 'org' ? orgScope.org?.name : undefined;
  let cleanTitle: string;
  if (switcherOrgId === null) cleanTitle = t('longTail.fleet.FindingsFeed.empty.title');
  else if (scopedOrgName) cleanTitle = t('longTail.fleet.FindingsFeed.empty.orgTitle', { name: scopedOrgName });
  else cleanTitle = t('longTail.fleet.FindingsFeed.empty.orgTitleNameless');

  const loadedState = selection.pageState(findings ?? []);

  let content;
  if (held) {
    content = <div className="p-4"><UnreadableFilterState onClear={clearFilters} testId="findings-held" /></div>;
  } else if (findings === null && list.error) {
    content = (
      <div className="p-4">
        <LoadErrorState error={list.error} onRetry={list.reload} title={t('longTail.fleet.FindingsFeed.errors.banner')} testId="findings-error" />
      </div>
    );
  } else if (findings === null) {
    content = <LoadingState layout="rows" columns={3} testId="findings-loading" />;
  } else if (findings.length === 0) {
    content = (
      <div className="p-4">
        {filter ? (
          <NoMatchState object={t('fleetFindingFilters.object')} onClearFilters={clearFilters} variant="plain" testId="findings-no-match" />
        ) : (
          <EmptyState
            icon={<Sparkles className="h-7 w-7 text-success-ink" />}
            title={cleanTitle}
            description={t('longTail.fleet.FindingsFeed.empty.bodyClean')}
            variant="plain"
            headingLevel={2}
            testId="findings-empty"
          />
        )}
      </div>
    );
  } else {
    content = (
      <>
        {selectable && (
          <div className="flex items-center gap-3 border-b px-4 py-2">
            <label className="flex items-center gap-3 text-xs text-muted-foreground">
              <input
                type="checkbox"
                ref={(el) => { if (el) el.indeterminate = loadedState === 'some'; }}
                checked={loadedState === 'all'}
                onChange={() => selection.togglePage(findings)}
                data-testid="findings-select-loaded"
                className="h-4 w-4 max-sm:h-5 max-sm:w-5"
              />
              {t('fleetFindingFilters.selectLoaded')}
            </label>
          </div>
        )}
        {ticked.length > 0 && (
          <BulkBar
            selectedLabel={t('list.selection.announceSelected', { count: ticked.length, formatted: formatNumber(ticked.length) })}
            actions={[dismissAction]}
            gateFor={(action) => gateBulkAction(action, { mode: 'ids', rows: tickedRows })}
            onRun={(action) => action.run({ mode: 'ids', ids: ticked.map(findingId), facts: [] })}
            onClear={selection.clear}
            // One run at a time: the filter can change while one is on its way.
            unavailable={dismissing ? t('states.processing') : null}
            testId="findings-bulk"
          />
        )}
        <ul className="divide-y">
          {findings.map((f) => (
            <li key={f.id} data-focus-row={f.id}>
              <FindingRow
                finding={f}
                onSelect={selectFinding}
                box={selectable ? {
                  ticked: selection.isSelected(f.id),
                  reason: selection.selectableReason(f),
                  onToggle: (shiftKey) => selection.toggleRow(f, { shiftKey, pageRows: findings }),
                } : null}
              />
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t p-3 text-xs text-muted-foreground">
          <span>
            {t('longTail.fleet.FindingsFeed.showing', {
              shown: formatNumber(findings.length),
              total: formatNumber(list.total),
            })}
            {query.statuses.every((s) => s === 'resolved') && list.total >= RESOLVED_WINDOW && (
              <span className="block" data-testid="findings-newest-only">
                {t('fleetFindingFilters.newestOnly', { formatted: formatNumber(RESOLVED_WINDOW) })}
              </span>
            )}
          </span>
          {findings.length < list.total && (
            <button
              type="button"
              onClick={list.loadMore}
              // Not `disabled`, which would drop focus.
              aria-disabled={list.loadingMore || list.reading || undefined}
              data-testid="findings-load-more"
              className="flex items-center gap-1 rounded-md border px-2 py-1 text-xs transition-colors hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {list.loadingMore && <Loader2 className="h-3 w-3 animate-spin" />}
              {t('longTail.fleet.FindingsFeed.loadMore')}
            </button>
          )}
        </div>
        {list.loadMoreError && (
          <p role="alert" className="border-t p-3 text-xs text-destructive" data-testid="findings-load-more-error">
            {list.loadMoreError.message ?? t('longTail.fleet.FindingsFeed.errors.loadFailed')}
          </p>
        )}
      </>
    );
  }

  return (
    <div ref={focusRoot} className="rounded-lg border bg-card shadow-xs" data-testid="findings-feed">
      {/* Stays mounted and usable whatever becomes of the list under it. */}
      <div className="flex border-b p-4">
        <FindingFilterBar state={filterHash} supports={supports} byOrganization={byOrganization} />
      </div>

      <span role="status" aria-live="polite" className="sr-only">{selection.announcement}</span>
      <StateRegion label={t('longTail.fleet.FindingsFeed.title')} className={ticked.length > 0 ? 'pb-20 sm:pb-0' : undefined}>
        {findings !== null && list.error && (
          <div className="p-4 pb-0">
            {list.error.retryable ? (
              <ReadFailed
                variant="warning"
                message={t('stateParts.error.refreshFailed')}
                onRetry={list.reload}
                testId="findings-refresh-failed"
                retryTestId="findings-refresh-failed-retry"
              />
            ) : (
              <p role="alert" data-testid="findings-refresh-failed" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
                {t('stateParts.error.refreshFailed')} {list.error.message}
              </p>
            )}
          </div>
        )}
        {content}
      </StateRegion>

      {asked && (
        <DismissFindingsDialog
          count={asked.findings.length}
          gone={asked.gone}
          severalOrganizations={new Set(asked.findings.map((f) => f.orgId)).size > 1}
          running={dismissing}
          onConfirm={(note) => void dismissAsked(note)}
          onClose={() => setQuestion(null)}
        />
      )}

      {selectedId && (
        <FindingDrawer
          findingId={selectedId}
          onClose={closeDrawer}
          onStatusChange={applyStatusChange}
          onRemediate={onRemediate}
          onOpenRun={onOpenRun}
          runsRevision={runsRevision}
          onLoaded={noteLoadedFinding}
        />
      )}
    </div>
  );
}

// ─── Sub-components ─────────────────────────────────────────────────────

function FindingRow({ finding, onSelect, box }: {
  finding: FleetFinding;
  onSelect: (finding: FleetFinding) => void;
  /** The row's checkbox; null for a person who cannot dismiss, or a list with nothing to dismiss. */
  box: { ticked: boolean; reason: string | null; onToggle: (shiftKey: boolean) => void } | null;
}) {
  const { t } = useTranslation('common');
  const SeverityIcon = SEVERITY_ICONS[finding.severity] ?? Info;
  const contentId = `finding-${finding.id}-content`;

  return (
    <div className={cn('flex items-start', box?.ticked && 'bg-primary/5')}>
      {box && (
        <input
          type="checkbox"
          checked={box.ticked}
          disabled={box.reason !== null}
          title={box.reason ?? undefined}
          // Controlled: the click handler owns the toggle so shiftKey is available.
          onChange={() => {}}
          onClick={(event) => box.onToggle(event.shiftKey)}
          aria-label={t('list.selection.selectRow', { name: finding.title })}
          data-testid={`finding-select-${finding.id}`}
          className="ml-4 mt-4.5 h-4 w-4 shrink-0 disabled:opacity-50 max-sm:h-5 max-sm:w-5"
        />
      )}
      <div className="relative min-w-0 flex-1">
        {/* Under what the row says, which is its name: the organization is a link, and none stands inside a button. */}
        <button
          type="button"
          onClick={() => onSelect(finding)}
          aria-labelledby={contentId}
          data-focus-first=""
          data-testid={`finding-row-${finding.id}`}
          className="absolute inset-0 transition-colors hover:bg-muted/50"
        />
        <div id={contentId} className="pointer-events-none relative flex items-start gap-3 p-4">
          <SeverityIcon
            className={cn('mt-0.5 h-5 w-5 shrink-0', SEVERITY_ICON_CLASSES[finding.severity])}
            aria-label={t(/* i18n-dynamic */ SEVERITY_LABEL_KEYS[finding.severity])}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 wrap-break-word text-sm font-medium">{finding.title}</span>
              <span className="rounded-full border px-2 py-0.5 text-xs text-foreground/70 dark:text-muted-foreground">
                {t(/* i18n-dynamic */ KIND_LABEL_KEYS[finding.kind])}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground/70 dark:text-muted-foreground">
              {finding.orgName && (
                <EntityLink kind="org" id={finding.orgId} name={finding.orgName} tone="muted" className="pointer-events-auto" />
              )}
              <span>
                {t('longTail.fleet.FindingsFeed.deviceCount', { count: finding.deviceCount })}
              </span>
              <span>{formatRelativeTime(new Date(finding.lastSeenAt))}</span>
            </div>
          </div>
          <span
            className={cn(
              'shrink-0 rounded-full px-2 py-0.5 text-xs font-medium',
              STATUS_CHIP_CLASSES[finding.status]
            )}
          >
            {t(/* i18n-dynamic */ STATUS_LABEL_KEYS[finding.status])}
          </span>
          <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/60" aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}
