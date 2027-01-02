import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { softwareRemovalTitleKey, type FilterConditionGroup, type SoftwareRemovalSummary, type SoftwareRemovalTitleSummary } from '@breeze/shared';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { usePermissions } from '@/lib/permissions';
import { ActionError, runAction } from '@/lib/runAction';
import { SOFTWARE_LIST_PATHS } from '@/lib/listReturn';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
import type { DeviceRow } from '@/lib/deviceList/types';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Drawer } from '../shared/Drawer';
import { showToast } from '../shared/Toast';
import { useRemovedDeviceSkip } from '../devices/useRemovedDeviceSkip';
import { useTicksForReturn } from '../devices/useTicksForReturn';
import { useScriptRun, type ScriptTarget } from '../devices/useScriptRun';
import { DeviceListView, type DeviceMatchingHandler, type DeviceRowsHandler } from '../devices/list/DeviceListView';
import {
  SOFTWARE_APP_DEVICES_DEFAULT_COLUMNS,
  SOFTWARE_APP_DEVICES_HASH_PREFIX,
  SOFTWARE_APP_DEVICES_LIST_ID,
  softwareAppDevicesPageActions,
  hasProjectionField,
  softwareInclude,
  softwareInstalledPreset,
  softwareVersionColumn,
  applicationDeviceFilterFields,
} from './softwareDeviceList';
import { softwareRemovalColumn, softwareRemovalInclude } from './removal/removalColumn';
import SoftwareRemovalDialog, { type SoftwareRemovalDialogProps } from './removal/SoftwareRemovalDialog';

type Props = {
  softwareName: string;
  vendor?: string | null;
  /** One site's devices only (#14521): the inventory's resolved site filter. */
  siteId?: string;
  onClose: () => void;
};

const toScriptTarget = (row: DeviceRow): ScriptTarget => ({
  id: row.id,
  hostname: row.hostname,
  displayName: row.displayName ?? undefined,
  os: (row.os ?? '') as ScriptTarget['os'],
  orgId: row.orgId,
  siteId: row.siteId,
  status: row.status as ScriptTarget['status'],
});

/** How often the drawer re-reads the removal progress while a removal or an automatic uninstall of the title is under way. */
const SUMMARY_POLL_MS = 15_000;

/**
 * The removal progress of the drawer's title (`POST /removals/summary`): the
 * server's counts for the caller's sites, re-read while a removal runs. A
 * failed read keeps the last answer, is logged, sets `failed` (the drawer says
 * so, since Stop depends on this read) and is tried again on the poll.
 * `reads` counts successful reads, so a caller can tell a fresh answer that
 * happens to equal the last one.
 */
function useRemovalSummary(name: string, vendor: string | null, orgId: string | null, siteId: string | null, reloadKey: number) {
  // Each answer names the title, organization and site it was read for, so another site's
  // (or a refused read's) counts and runs are never shown for the one now in view.
  const scopeKey = JSON.stringify([name, vendor, orgId, siteId]);
  const [answer, setAnswer] = useState<{ key: string; summary: SoftwareRemovalTitleSummary | null } | null>(null);
  const summary = answer?.key === scopeKey ? answer.summary : null;
  const [failed, setFailed] = useState(false);
  const [reads, setReads] = useState(0);
  const [poll, setPoll] = useState(0);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetchWithAuth('/software-inventory/removals/summary', {
          method: 'POST',
          orgIdOverride: orgId,
          body: JSON.stringify({
            ...(orgId ? { orgId } : {}),
            ...(siteId ? { siteId } : {}),
            titles: [{ name, ...(vendor ? { vendor } : {}) }],
          }),
        });
        const body = (await res.json().catch(() => null)) as { data?: SoftwareRemovalSummary } | null;
        if (cancelled) return;
        if (!res.ok || !body?.data) {
          console.warn('[ApplicationDevicesDrawer] the removal summary failed', res.status);
          setFailed(true);
          return;
        }
        setAnswer({ key: scopeKey, summary: body.data[softwareRemovalTitleKey(name, vendor)] ?? null });
        setFailed(false);
        setReads((n) => n + 1);
      } catch (err) {
        if (cancelled) return;
        console.warn('[ApplicationDevicesDrawer] the removal summary failed', err);
        setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [name, vendor, orgId, siteId, scopeKey, reloadKey, poll]);

  const moving = summary
    ? Object.values(summary.stoppedCounts ?? {}).some((n) => n > 0)
      || Object.values(summary.finishedCounts ?? {}).some((n) => n > 0)
      || (summary.automatic?.queued ?? 0) + (summary.automatic?.waiting ?? 0) + (summary.automatic?.running ?? 0) > 0
    : false;
  const active = (summary?.activeRunIds.length ?? 0) > 0 || moving || failed;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setPoll((n) => n + 1), SUMMARY_POLL_MS);
    return () => clearInterval(timer);
  }, [active]);
  return { summary, failed, reads };
}

/**
 * The Software Inventory application drawer on the shared device list (#13115):
 * the devices that have the application, with the list's selection, bulk bar,
 * row menu, sorts, columns and "Open in Devices". "Select all matching" hands
 * its query to the deploy wizard, which confirms it (and says the software
 * filter is what devices report about themselves). The list's keys use the
 * `devices.` hash prefix, so they do not collide with the inventory's.
 *
 * Removal (#14640 W5): Remove from devices on the row menu and the bulk bar
 * (ticked rows or a confirmed "all matching") opens the removal dialog; the
 * Removal column and its filter show each device's latest removal of the
 * title; Stop removal cancels what no device has picked up yet. While a
 * removal runs the drawer re-reads its progress and offers Refresh when it
 * moved, rather than reloading the list under the pointer. On one site the
 * progress, the preview and the removal cover that site only (#14786). A
 * protected application (the Breeze agent, Breeze Assist) is offered no removal.
 *
 * Run script is the Devices page's own (`useScriptRun`).
 */
export default function ApplicationDevicesDrawer({ softwareName, vendor, siteId, onClose }: Props) {
  const { t } = useTranslation('policies');
  const { can } = usePermissions();
  const canExecute = can('devices', 'execute');
  const vendorOrNull = vendor ?? null;
  const include = useMemo(
    () => [...softwareInclude(softwareName, vendor), softwareRemovalInclude(softwareName, vendor)],
    [softwareName, vendor],
  );
  const preset = useMemo(
    () => {
      const installed = softwareInstalledPreset(softwareName, vendor, siteId);
      return {
        ...installed,
        // The catalog has no exact match for a version of this publisher's application, nor for a removal.
        openInDevicesFilter: (own: FilterConditionGroup | null) => (hasProjectionField(own) ? null : installed.openInDevicesFilter),
      };
    },
    [softwareName, vendor, siteId],
  );
  const extraColumns = useMemo(() => [softwareVersionColumn(), softwareRemovalColumn()], [t]);
  const filterFields = useMemo(() => applicationDeviceFilterFields(t), [t]);
  // The inventory row counts the header's organization; the drawer lists the same
  // organization's devices, so the number clicked is the number shown (#14312).
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  const context = useMemo<DeviceListContext>(
    () => (currentOrgId ? { scope: 'org', orgId: currentOrgId } : { scope: 'all' }),
    [currentOrgId],
  );

  const [listKey, setListKey] = useState(0);
  const [summaryKey, setSummaryKey] = useState(0);
  const { summary, failed: summaryFailed, reads: summaryReads } = useRemovalSummary(
    softwareName,
    vendorOrNull,
    currentOrgId,
    siteId ?? null,
    summaryKey,
  );

  // The progress the list was last read at: a different answer offers Refresh.
  // After a reload the next successful read sets it, even when it equals the last.
  const seenProgress = useRef<string | null>(null);
  const progress = summary ? JSON.stringify([summary.counts, summary.stoppedCounts, summary.finishedCounts, summary.automatic]) : null;
  const [progressMoved, setProgressMoved] = useState(false);
  useEffect(() => {
    if (progress === null) return;
    if (seenProgress.current === null) seenProgress.current = progress;
    else if (seenProgress.current !== progress) setProgressMoved(true);
  }, [progress, summaryReads]);
  // Another organization or site starts the progress over: its first answer is not a move.
  useEffect(() => {
    seenProgress.current = null;
    setProgressMoved(false);
  }, [currentOrgId, siteId]);
  const reload = useCallback(() => {
    seenProgress.current = null;
    setProgressMoved(false);
    setListKey((n) => n + 1);
    setSummaryKey((n) => n + 1);
  }, []);

  // Every row the list has shown, by row id: a ticked row's page may be gone.
  const seenRows = useRef(new Map<string, DeviceRow>());
  const handleRowsLoaded = useCallback((rows: DeviceRow[]) => {
    for (const row of rows) seenRows.current.set(row.rowId, row);
  }, []);

  // The removal the user is confirming, pinned to the organization they saw.
  const [removal, setRemoval] = useState<{ orgId: string | null; selection: NonNullable<SoftwareRemovalDialogProps['selection']> } | null>(null);
  const openRemoval = useCallback((rows: DeviceRow[], deviceIds?: string[]) => {
    setRemoval({
      orgId: currentOrgId,
      selection: {
        deviceIds: deviceIds ?? rows.map((row) => row.id),
        rows: rows.map((row) => ({ id: row.id, hostname: row.displayName || row.hostname, status: row.status })),
      },
    });
  }, [currentOrgId]);
  const protectedTitle = summary?.refusal === 'protected';
  const pageActions = useMemo(
    () => protectedTitle ? [] : softwareAppDevicesPageActions((rowIds) => {
      const rows = rowIds.map((id) => seenRows.current.get(id)).filter((row): row is DeviceRow => row !== undefined);
      if (rows.length !== rowIds.length) {
        // Every ticked row was read by this list, so this is a fault: say so rather than doing nothing.
        console.error('[ApplicationDevicesDrawer] could not resolve the ticked rows', { ticked: rowIds.length, resolved: rows.length });
        showToast({ type: 'error', message: t('common:list.actionFailed') });
        return;
      }
      openRemoval(rows);
    }),
    [openRemoval, protectedTitle, t],
  );
  // Run script, as on the Devices page: a removed device among the ticked ones is skipped, after a question.
  const [scriptBusy, setScriptBusy] = useState(false);
  const scriptScope = JSON.stringify([softwareName, vendorOrNull, currentOrgId, siteId ?? null]);
  // Scripts are offered for the one organization of the devices, as on the Devices page:
  // `null` when they have several, `undefined` when it is not known.
  const [scriptOrgId, setScriptOrgId] = useState<string | null>();
  // Back from the flow editor ticks the devices again (#15675); a drawer that the person closed is over.
  const ticksForReturn = useTicksForReturn(true, SOFTWARE_LIST_PATHS);
  const close = () => {
    ticksForReturn.store?.onChanged?.();
    onClose();
  };
  const scriptRun = useScriptRun({
    scopeKey: scriptScope,
    orgId: scriptOrgId,
    busy: scriptBusy,
    setBusy: setScriptBusy,
    leaving: ticksForReturn.leaving,
  });
  const openScriptRun = (targets: ScriptTarget[]) => {
    const [orgId, ...others] = new Set(targets.map((target) => target.orgId));
    setScriptOrgId(targets.some((target) => !target.orgId) ? undefined : others.length > 0 ? null : orgId);
    scriptRun.open(targets);
  };
  const removedSkip = useRemovedDeviceSkip<DeviceRow>({
    scopeKey: scriptScope,
    onProceed: (_action, rows) => openScriptRun(rows.map(toScriptTarget)),
  });
  const handlers: Record<string, DeviceRowsHandler> = {
    // Deploy software hands the selection to the deploy wizard through the
    // registry; the handler only has to exist.
    'deploy-software': () => undefined,
    'run-script': (rows) => removedSkip.start('run-script', rows),
  };
  const handleMatching: DeviceMatchingHandler = (id, targets) => {
    if (id === 'software-remove') openRemoval(targets.knownRows, targets.deviceIds);
    if (id === 'run-script') {
      const known = new Map(targets.knownRows.map((row) => [row.id, toScriptTarget(row)]));
      openScriptRun(targets.deviceIds.map((deviceId) =>
        known.get(deviceId) ?? { id: deviceId, hostname: deviceId, os: '' as ScriptTarget['os'], orgId: currentOrgId ?? '' }));
    }
  };

  const [stopping, setStopping] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const activeRunIds = summary?.activeRunIds ?? [];
  const canStop = canExecute && activeRunIds.length > 0 && (summary?.counts.queued ?? 0) > 0;
  const handleStop = async () => {
    setStopping(true);
    try {
      const result = await runAction<{ runs?: Array<{ cancelled?: number }> }>({
        request: () =>
          fetchWithAuth('/software-inventory/removals/stop', {
            method: 'POST',
            orgIdOverride: currentOrgId,
            body: JSON.stringify({ runIds: activeRunIds }),
          }),
        errorFallback: t('software.removal.stopFailed'),
      });
      const cancelled = (result?.runs ?? []).reduce((n, r) => n + (r.cancelled ?? 0), 0);
      showToast({ type: 'success', message: t('software.removal.stopped', { count: cancelled }) });
      setStopOpen(false);
      reload();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        console.error('[ApplicationDevicesDrawer] stopping the removal failed', err);
        showToast({ type: 'error', message: t('software.removal.stopFailed') });
      }
    } finally {
      setStopping(false);
    }
  };

  return (
    <Drawer
      open
      onClose={close}
      width="max-w-5xl"
      dataTestId="software-app-devices-drawer"
      title={
        <span className="block min-w-0">
          <span className="block truncate">{t('software.deviceDrawer.devicesWith', { name: softwareName })}</span>
          {vendor && (
            <span className="block truncate text-sm font-normal text-muted-foreground">
              {t('software.deviceDrawer.by', { vendor })}
            </span>
          )}
        </span>
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4" data-testid="software-app-devices-body">
        {(canStop || progressMoved || summaryFailed) && (
          <div className="mb-3 flex flex-wrap items-center justify-end gap-2" data-testid="software-removal-bar">
            {summaryFailed && (
              <span data-testid="software-removal-summary-failed" className="mr-auto flex items-center gap-2 text-sm text-warning">
                {t('software.removal.summaryFailed')}
                <button
                  type="button"
                  onClick={() => setSummaryKey((n) => n + 1)}
                  data-testid="software-removal-summary-retry"
                  className="rounded-md border px-3 py-1.5 text-sm text-foreground hover:bg-muted"
                >
                  {t('common:actions.retry')}
                </button>
              </span>
            )}
            {progressMoved && (
              <button
                type="button"
                onClick={reload}
                data-testid="software-removal-refresh"
                className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
              >
                {t('common:actions.refresh')}
              </button>
            )}
            {canStop && (
              <button
                type="button"
                onClick={() => setStopOpen(true)}
                data-testid="software-removal-stop"
                className="rounded-md border border-destructive/40 px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10"
              >
                {t('software.removal.stop')}
              </button>
            )}
          </div>
        )}
        <DeviceListView
          key={listKey}
          listId={SOFTWARE_APP_DEVICES_LIST_ID}
          hashPrefix={SOFTWARE_APP_DEVICES_HASH_PREFIX}
          context={context}
          preset={preset}
          include={include}
          extraColumns={extraColumns}
          filterFields={filterFields}
          defaultColumns={SOFTWARE_APP_DEVICES_DEFAULT_COLUMNS}
          handlers={handlers}
          pageActions={pageActions}
          onMatchingTargets={handleMatching}
          selectionStore={ticksForReturn.store}
          onRowsLoaded={handleRowsLoaded}
          messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
          emptyState={
            <p className="px-6 py-8 text-center text-sm text-muted-foreground">
              {t('software.deviceDrawer.noDevicesFoundWithThisSoftware')}
            </p>
          }
          testId="software-app-devices-list"
        />
      </div>
      {removedSkip.dialog}
      {scriptRun.dialogs}
      <SoftwareRemovalDialog
        open={removal !== null}
        title={{ name: softwareName, vendor: vendorOrNull }}
        orgId={removal?.orgId ?? null}
        selection={removal?.selection ?? null}
        siteId={siteId ?? null}
        summary={summary}
        onClose={() => setRemoval(null)}
        onQueued={reload}
      />
      <ConfirmDialog
        open={stopOpen}
        onClose={() => setStopOpen(false)}
        onConfirm={() => void handleStop()}
        title={t('software.removal.stopTitle', { name: softwareName })}
        message={t('software.removal.stopMessage')}
        confirmLabel={t('software.removal.stop')}
        variant="warning"
        isLoading={stopping}
        confirmTestId="software-removal-stop-confirm"
        dialogTestId="software-removal-stop-dialog"
      />
    </Drawer>
  );
}
