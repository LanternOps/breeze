import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import type { DeviceListQuery, DevicePageBulkActionId } from '@breeze/shared';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { navigateTo } from '@/lib/navigation';
import { replaceUrl } from '@/lib/replaceUrl';
import { handleActionError } from '@/lib/runAction';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth } from '../../stores/auth';
import { useReadOrgId } from '../../hooks/useReadOrgId';
import { useOrgStore } from '../../stores/orgStore';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import type { DeviceRow } from '../../lib/deviceList/types';
import { DeviceListView, type DeviceMatchingHandler } from '../devices/list/DeviceListView';
import type { DeviceAction } from '../devices/list/deviceActions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { showToast } from '../shared/Toast';
import { opensPage } from '../shared/list/opensPage';
import type { ActionTargets } from '../shared/list/types';
import { useListSetChange } from '../shared/list/useListSetChange';
import { HeldPatchesNote } from './HeldPatchesNote';
import { MissingPatchSection, useMissingPatch } from './MissingPatchSection';
import { PatchComplianceSummaryBar, EMPTY_SUMMARY, parseComplianceSummary, type ComplianceSummary } from './PatchComplianceSummaryBar';
import { queuePatchInstall, queuePatchScan, type PatchInstallOutcome } from './patchBulkRequests';
import {
  PATCH_COMPLIANCE_DEFAULT_COLUMNS,
  PATCH_COMPLIANCE_DEFAULT_SORT,
  PATCH_COMPLIANCE_LIST_ID,
  adoptStatusLink,
  complianceQuickFilters,
  hasInstallablePatches,
  missingPatchFilter,
  patchComplianceColumns,
  patchFilterFields,
  patchInclude,
} from './patchDeviceList';
import { COMPLIANCE_LIST_HASH_PREFIX, PATCHES_TABS } from './patchesHash';
import { usePatchComplianceExport } from './usePatchComplianceExport';

export interface PatchComplianceDeviceListProps {
  /** Counts only the patches approved for this update ring. */
  ringId?: string | null;
  /** Opens a patch job's per-device results. */
  onOpenJob?(jobId: string): void;
  /** Patches chosen with “Choose devices to patch” on the Patches tab; the install confirmation repeats them. */
  chosenPatchTitles?: string[];
}

/** Ticked rows waiting for the user's confirmation. */
interface PendingAction {
  id: DevicePageBulkActionId;
  deviceIds: string[];
  orgNames: string[];
  /** Every ticked row, also those the action does not take. */
  ticked: number;
  /** Why rows are left out, one entry per reason. */
  leftOut: Array<{ reason: string; count: number }>;
}

const LIST_TEST_ID = 'patch-compliance-list';
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * The Patches page's Compliance tab on the shared device list (#13868): the
 * `patch` projection of the selected update ring, with Scan and Install as page
 * actions. Both run on ticked rows (confirmed here) and on "all matching"
 * (resolved and confirmed by the list). The summary strip and the compliance
 * report export keep their own endpoints. `#compliance&patch=<id>` narrows the
 * list to the devices missing that patch.
 */
export function PatchComplianceDeviceList({ ringId, onOpenJob, chosenPatchTitles = [] }: PatchComplianceDeviceListProps) {
  const { t } = useTranslation('patches');
  const { t: tDevices } = useTranslation('devices');
  const stableT = useStableT(t);
  const { organizations, currentOrgId } = useOrgStore();
  const readOrgId = useReadOrgId();
  // The report needs one organization: the switcher's, or the ring's.
  const canExport = currentOrgId !== null || !!ringId;
  const { permissions, can } = usePermissions();
  /** The report and its download ask for reports:export, its state for reports:read. Not said while the permissions are still being read. */
  const exportDenied = permissions !== undefined && !(can('reports', 'export') && can('reports', 'read'));
  const context = useMemo<DeviceListContext>(
    () => (currentOrgId ? { scope: 'org', orgId: currentOrgId } : { scope: 'all' }),
    [currentOrgId],
  );

  // A `#compliance&status=…` link becomes the list's own filter before the list
  // reads the URL, and again when one is followed while the tab is open (the
  // list then starts over from the URL).
  const [linkKey, setLinkKey] = useState(0);
  useIsomorphicLayoutEffect(() => {
    const page = window.location.pathname;
    const adopt = () => {
      // Back or Forward to another page: its address, and a `status` of its own.
      if (window.location.pathname !== page) return false;
      const next = adoptStatusLink(window.location.hash);
      if (next === null) return false;
      replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
      return true;
    };
    adopt();
    setLinkKey(1);
    const onHashChange = () => {
      if (adopt()) setLinkKey((key) => key + 1);
    };
    // In the capture phase: before the list reads a hash whose status is not its filter yet.
    window.addEventListener('hashchange', onHashChange, true);
    return () => window.removeEventListener('hashchange', onHashChange, true);
  }, []);

  // --- One patch: the list holds only the devices missing it.
  const missing = useMissingPatch();
  const { patchId: missingPatchId, title: missingPatchTitle, remove: removeMissingPatch } = missing;
  const listRef = useRef<HTMLDivElement>(null);
  const showAllDevices = useCallback(() => {
    removeMissingPatch();
    // The button pressed goes away with the filter.
    listRef.current?.focus();
  }, [removeMissingPatch]);
  const preset = useMemo(
    () => missingPatchId
      ? {
          filter: missingPatchFilter(missingPatchId),
          label: missingPatchTitle
            ? t('missingPatch.chip', { patch: missingPatchTitle })
            : t('missingPatch.chipUnnamed'),
          openInDevicesFilter: null,
          onRemove: showAllDevices,
        }
      : undefined,
    [missingPatchId, missingPatchTitle, showAllDevices, t],
  );
  const orgName = currentOrgId ? organizations.find((org) => org.id === currentOrgId)?.name ?? null : null;

  // --- Summary strip: totals over every device in scope, not the loaded page.
  const [summary, setSummary] = useState<ComplianceSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(true);
  // It stays while the totals are read again, so that its Retry keeps focus.
  const [summaryFailure, setSummaryFailure] = useState<LoadError | null>(null);
  const summarySeq = useRef(0);
  const loadSummary = useCallback(async () => {
    const seq = ++summarySeq.current;
    setSummaryLoading(true);
    try {
      // The endpoint's own device rows are not used: one is the fewest it sends.
      const params = new URLSearchParams({ limit: '1' });
      if (ringId) params.set('ringId', ringId);
      const response = await fetchWithAuth(`/patches/compliance?${params}`);
      if (seq !== summarySeq.current) return;
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => null));
      const data = (await response.json())?.data;
      if (seq !== summarySeq.current) return;
      // An answer without the total must not read as an empty fleet.
      if (typeof data?.totalDevices !== 'number') throw new Error('patch compliance summary has no data');
      setSummary(parseComplianceSummary(data));
      setSummaryFailure(null);
    } catch (err) {
      if (seq !== summarySeq.current) return;
      // Counts of another ring or organization must not stay beside this list.
      setSummary(null);
      setSummaryFailure(loadErrorFromThrown(err));
    } finally {
      if (seq === summarySeq.current) setSummaryLoading(false);
    }
    // readOrgId: fetchWithAuth adds the switcher's organization to the request.
  }, [ringId, readOrgId]);
  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const [listKey, setListKey] = useState(0);
  const refresh = useCallback(() => {
    setListKey((key) => key + 1);
    void loadSummary();
  }, [loadSummary]);

  // --- Report export banners
  const [exportError, setExportError] = useState<string>();
  const [exportSuccess, setExportSuccess] = useState<string>();
  const { exporting, handleExport } = usePatchComplianceExport({
    ringId, canExport, setError: setExportError, setSuccess: setExportSuccess, t,
  });
  useEffect(() => {
    if (!exportSuccess) return undefined;
    const timer = setTimeout(() => setExportSuccess(undefined), 5000);
    return () => clearTimeout(timer);
  }, [exportSuccess]);

  // --- Scan and Install
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [running, setRunning] = useState(false);
  const [install, setInstall] = useState<PatchInstallOutcome | null>(null);
  // Devices chosen in another organization's view, or by another ring's counts,
  // are not confirmed in this one; nor do the other view's job links open here.
  // A confirmed action can finish after the user has left its ring or organization.
  const actionScope = useRef(0);
  useIsomorphicLayoutEffect(() => {
    setPending(null);
    return () => { actionScope.current += 1; };
  }, [currentOrgId, ringId, missing.key]);
  // Nor devices chosen under another filter of the list.
  useListSetChange(() => setPending(null), { hashPrefix: COMPLIANCE_LIST_HASH_PREFIX, knownTabs: PATCHES_TABS });
  useEffect(() => setInstall(null), [currentOrgId]);

  // One request at a time: the rows stay ticked until it answers, and a second
  // one would queue the same devices again.
  const runningRef = useRef(false);
  const run = useCallback(async (id: DevicePageBulkActionId, deviceIds: string[]) => {
    if (runningRef.current) {
      showToast({ type: 'warning', message: stableT('patchComplianceView.install.busy') });
      return;
    }
    const scope = actionScope.current;
    runningRef.current = true;
    setRunning(true);
    try {
      if (id === 'patch-scan') {
        const result = await queuePatchScan(deviceIds, t);
        if (result === 'queued' && scope === actionScope.current) refresh();
        return;
      }
      const outcome = await queuePatchInstall(deviceIds, t);
      if (!outcome || scope !== actionScope.current) return;
      setInstall(outcome);
      refresh();
    } catch (err) {
      // The requests tell their own failures; this is a fault in the page.
      console.error(`[patches] "${id}" failed`, err);
      handleActionError(err, stableT('common:list.actionFailed'));
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, [refresh, t, stableT]);

  const handleMatching = useCallback<DeviceMatchingHandler>(
    async (id, targets) => {
      if (id === 'patch-scan' || id === 'patch-install') await run(id, targets.deviceIds);
    },
    [run],
  );

  // Every row the list has shown, by row id: a ticked row's page may be gone.
  const seenRows = useRef(new Map<string, DeviceRow>());
  const handleRowsLoaded = useCallback((rows: DeviceRow[]) => {
    for (const row of rows) seenRows.current.set(row.rowId, row);
  }, []);

  const pageActions = useMemo<DeviceAction[]>(() => {
    const isAgent = (row: DeviceRow) => row.class === 'agent';
    const agentOnly = tDevices('deviceList.agentOnlyBulkAction');
    const rowsOf = (targets: ActionTargets<DeviceListQuery>, applies: DeviceAction['appliesTo']) =>
      targets.mode !== 'ids'
        ? []
        : targets.ids
            .map((id) => seenRows.current.get(id))
            .filter((row): row is DeviceRow => row !== undefined && applies(row) === true);
    const bulk = (id: DevicePageBulkActionId, label: string, appliesTo: DeviceAction['appliesTo']): DeviceAction => ({
      id,
      label,
      appliesTo,
      visibleFor: isAgent,
      surfaces: ['row', 'bulk'],
      run: async (targets) => {
        const rows = rowsOf(targets, appliesTo);
        if (rows.length === 0) return;
        const leftOut = new Map<string, number>();
        for (const row of rowsOf(targets, () => true)) {
          const verdict = appliesTo(row);
          if (verdict !== true) leftOut.set(verdict.reason, (leftOut.get(verdict.reason) ?? 0) + 1);
        }
        setPending({
          id,
          deviceIds: rows.map((row) => row.id),
          orgNames: [...new Set(rows.map((row) => row.orgName))],
          ticked: targets.mode === 'ids' ? targets.ids.length : rows.length,
          leftOut: [...leftOut].map(([reason, count]) => ({ reason, count })),
        });
      },
    });
    return [
      {
        id: 'view-patches',
        label: t('patchComplianceView.actions.view'),
        appliesTo: () => true,
        visibleFor: isAgent,
        surfaces: ['row'],
        primary: true,
        ...opensPage((row) => `/devices/${row.id}#patches`),
      },
      bulk('patch-scan', t('patchComplianceView.confirm.scanAction'), (row) => (isAgent(row) ? true : { reason: agentOnly })),
      bulk('patch-install', t('patchComplianceView.confirm.installAction'), (row) => {
        if (!isAgent(row)) return { reason: agentOnly };
        return hasInstallablePatches(row) ? true : { reason: t('patchComplianceView.install.nothingApproved') };
      }),
    ];
  }, [t, tDevices]);

  const include = useMemo(() => patchInclude(ringId), [ringId]);
  const columns = useMemo(() => patchComplianceColumns(t), [t]);
  const filterFields = useMemo(() => patchFilterFields(t), [t]);
  // The totals are of every device in scope, so they are not the counts of a list narrowed to one patch.
  const quickFilters = useMemo(
    () => complianceQuickFilters(t, missingPatchId ? null : summary?.counts ?? null),
    [t, summary, missingPatchId],
  );

  const pendingLabel = pending?.id === 'patch-scan'
    ? t('patchComplianceView.confirm.scanAction')
    : t('patchComplianceView.confirm.installAction');

  // Both confirmations of an install repeat the patches chosen on the Patches tab.
  const chosenNote = (action: string) =>
    action === 'patch-install' && chosenPatchTitles.length > 0 ? (
      <div data-testid="patch-install-chosen" className="mt-3 max-h-48 space-y-1 overflow-y-auto text-sm text-muted-foreground">
        <p className="break-words">{t('patchComplianceView.confirm.chosen', { patches: chosenPatchTitles.join(', ') })}</p>
        <p>{t('patchesPage.installChoice.installsAllApproved')}</p>
      </div>
    ) : null;

  // The list confirms "all matching" itself and does not say here which devices
  // it resolved, so held versions cannot be named there.
  const matchingNote = (action: string) => (
    <>
      {chosenNote(action)}
      {action === 'patch-install' && (
        <p data-testid="patch-install-held-matching" className="mt-3 text-sm text-muted-foreground">{t('patchComplianceView.held.matching')}</p>
      )}
    </>
  );

  return (
    <div className="space-y-4">
      <PatchComplianceSummaryBar
        summary={summary ?? EMPTY_SUMMARY}
        loading={summaryLoading}
        exporting={exporting}
        canExport={canExport}
        exportDenied={exportDenied}
        onExport={() => void handleExport()}
        onRefresh={refresh}
      />
      <StateRegion label={t('patchesPage.tabs.compliance')}>
        {summaryFailure?.kind === 'forbidden' ? (
          <p role="alert" className="text-sm text-muted-foreground" data-testid="patch-compliance-summary-denied">
            {t('patchComplianceView.errors.summary')} {t('common:shared.accessDenied.message')}
          </p>
        ) : summaryFailure ? (
          <ReadFailed
            variant="warning"
            message={t('patchComplianceView.errors.summary')}
            onRetry={loadSummary}
            retrying={summaryLoading}
            testId="patch-compliance-summary-failed"
          />
        ) : null}
      </StateRegion>
      {exportError && (
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive-ink">
          {exportError}
        </div>
      )}
      {exportSuccess && (
        <div role="status" className="rounded-md border border-success/40 bg-success/10 px-4 py-2 text-sm text-success-ink">
          {exportSuccess}
        </div>
      )}
      {install && (
        <InstallResult
          outcome={install}
          orgNameOf={(orgId) => organizations.find((org) => org.id === orgId)?.name ?? orgId}
          onOpenJob={onOpenJob}
          onDismiss={() => setInstall(null)}
        />
      )}

      {missing.active && <MissingPatchSection missing={missing} orgName={orgName} onShowAll={showAllDevices} />}

      {missing.listed && (
        <p className="text-sm text-muted-foreground" data-testid="patch-compliance-counted">
          {ringId
            ? t('patchComplianceView.counted.ring', { ok: t('patchComplianceView.status.ok') })
            : t('patchComplianceView.counted.allRings')}
        </p>
      )}
      <div ref={listRef} tabIndex={-1} className="outline-none" data-testid="patch-compliance-devices">
      {linkKey > 0 && missing.listed && (
        <DeviceListView
          key={linkKey}
          listId={PATCH_COMPLIANCE_LIST_ID}
          hashPrefix={COMPLIANCE_LIST_HASH_PREFIX}
          label={t('patchesPage.tabs.compliance')}
          context={context}
          preset={preset}
          include={include}
          defaultSort={PATCH_COMPLIANCE_DEFAULT_SORT}
          extraColumns={columns}
          defaultColumns={PATCH_COMPLIANCE_DEFAULT_COLUMNS}
          filterFields={filterFields}
          quickFilters={quickFilters}
          handlers={{}}
          pageActions={pageActions}
          onMatchingTargets={handleMatching}
          matchingNote={matchingNote}
          onRowsLoaded={handleRowsLoaded}
          refreshKey={listKey}
          messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
          emptyState={
            <p className="px-6 py-8 text-center text-sm text-muted-foreground">
              {!missingPatchId ? t('patchComplianceView.empty')
                : orgName ? t('missingPatch.emptyOrg', { org: orgName })
                  : t('missingPatch.empty')}
            </p>
          }
          testId={LIST_TEST_ID}
        />
      )}
      </div>

      {pending && (
        <ConfirmDialog
          open
          onClose={() => setPending(null)}
          onConfirm={() => void run(pending.id, pending.deviceIds).then(() => setPending(null))}
          title={t('patchComplianceView.confirm.title')}
          variant="warning"
          confirmLabel={pendingLabel}
          confirmTestId="confirm-fleet-action"
          isLoading={running}
          message={
            pending.orgNames.length === 1
              ? t(
                  /* i18n-dynamic */ pending.deviceIds.length === 1
                    ? 'patchComplianceView.confirm.messageOne'
                    : 'patchComplianceView.confirm.messageMany',
                  { action: pendingLabel, count: pending.deviceIds.length, org: pending.orgNames[0] },
                )
              : t('patchComplianceView.confirm.messageMultiOrg', {
                  action: pendingLabel,
                  count: pending.deviceIds.length,
                  orgCount: pending.orgNames.length,
                  orgNames: pending.orgNames.join(', '),
                })
          }
        >
          {pending.leftOut.length > 0 && (
            <div data-testid="patch-install-left-out" className="mt-3 space-y-1 text-sm text-muted-foreground">
              {pending.leftOut.map(({ reason, count }) => (
                <p key={reason}>{t('patchComplianceView.confirm.leftOut', { count, ticked: pending.ticked, reason })}</p>
              ))}
            </div>
          )}
          {pending.id === 'patch-install' && <HeldPatchesNote deviceIds={pending.deviceIds} />}
          {chosenNote(pending.id)}
        </ConfirmDialog>
      )}
    </div>
  );
}

/** What a bulk install queued and skipped, with each organization's job to open. */
function InstallResult({ outcome, orgNameOf, onOpenJob, onDismiss }: {
  outcome: PatchInstallOutcome;
  orgNameOf(orgId: string): string;
  onOpenJob?(jobId: string): void;
  onDismiss(): void;
}) {
  const { t } = useTranslation('patches');
  const { noApprovedPatches, unavailable, decommissioned } = outcome.skipped;
  const oneJob = outcome.jobs.length === 1;
  const notStarted = outcome.jobs.filter((job) => !job.enqueued).length;
  return (
    <div role="status" data-testid="patch-install-result" className="flex items-start gap-3 rounded-md border bg-muted/40 px-4 py-3 text-sm">
      <div className="min-w-0 flex-1 space-y-1">
        {outcome.queued > 0 && <p className="font-medium">{t('patchComplianceView.install.queued', { count: outcome.queued })}</p>}
        {notStarted > 0 && (
          <p className="font-medium text-destructive">
            {t('patchComplianceView.install.notStarted', { count: notStarted, total: outcome.jobs.length })}
          </p>
        )}
        {noApprovedPatches > 0 && <p>{t('patchComplianceView.install.skippedNoApproved', { count: noApprovedPatches })}</p>}
        {unavailable > 0 && <p>{t('patchComplianceView.install.skippedUnavailable', { count: unavailable })}</p>}
        {decommissioned > 0 && <p>{t('patchComplianceView.install.skippedRemoved', { count: decommissioned })}</p>}
        <p className="text-muted-foreground">{t('patchComplianceView.install.ringNote')}</p>
        {onOpenJob && (
          <div className="flex max-h-32 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
            {outcome.jobs.map((job) => (
              <button
                key={job.jobId}
                type="button"
                data-testid={`patch-install-result-job-${job.jobId}`}
                className="font-medium text-primary underline-offset-2 hover:underline"
                onClick={() => onOpenJob(job.jobId)}
              >
                {oneJob
                  ? t('patchComplianceView.install.viewResults')
                  : t('patchComplianceView.install.viewResultsFor', { org: orgNameOf(job.orgId) })}
              </button>
            ))}
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('patchComplianceView.install.dismiss')}
        data-testid="patch-install-result-dismiss"
        className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
