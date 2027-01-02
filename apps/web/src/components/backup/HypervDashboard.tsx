import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  AlertTriangle,
  Database,
  Loader2,
  Monitor,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { formatTime } from './backupDashboardHelpers';
import HypervVMActions, { useVmActionLabel } from './HypervVMActions';
import { useHypervHosts } from './useHypervHosts';
import { useDiscoveryFocus } from './useDiscoveryFocus';
import { LinkNotFound, useLinkNotFound } from './LinkNotFound';
import MaturityBadge from '../shared/MaturityBadge';
import { useFeatureAvailable } from '../../lib/featureMaturity';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useHashParam } from '@/lib/useHashParam';
import { useStableT } from '@/lib/i18n/useStableT';
import { asList } from '@/lib/asList';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { SNAPSHOT_TIME } from './snapshotCards';
import { usePermissions } from '@/lib/permissions';
import { ActionError } from '@/lib/runAction';
import { readCheckpointTime, type VmAction, type VmActionKey, type VmActionRequest } from '@/lib/unansweredActions';
import { showToast } from '../shared/Toast';
import { Drawer } from '../shared/Drawer';
import { EntityLink } from '../shared/EntityLink';
import { DeviceNameLink } from './DeviceNameLink';
import { MissingValue } from '../shared/states/MissingValue';
import { FilterBar } from '../shared/filter/FilterBar';
import { ObjectList, type ListColumn, type ObjectAction } from '../shared/list';
import {
  hypervVmFilterFields, hypervVmFilterSupports, hypervVmQuickFilters, matchesHypervVm, normalizeVmState, vmStateLabels, type VmState,
} from './hypervVmFilter';
import '../../lib/i18n';

// ── Types ──────────────────────────────────────────────────────────

export type HypervCheckpoint = {
  id: string;
  name: string;
  createdAt: string;
  parentId?: string | null;
  children?: HypervCheckpoint[];
};

type HypervVm = {
  id: string;
  deviceId: string;
  /** The host's name; absent from an older API. */
  deviceName?: string | null;
  deviceHostname?: string | null;
  vmId?: string | null;
  vmName?: string | null;
  name?: string | null;
  state: string;
  generation?: number | null;
  memoryMb?: number | null;
  processorCount?: number | null;
  cpuCount?: number | null;
  vhdPaths?: string[] | null;
  vhdCount?: number | null;
  rctEnabled?: boolean;
  hasPassthroughDisks?: boolean;
  hasPassthroughDisk?: boolean;
  checkpoints?: HypervCheckpoint[];
  /** When the host last reported this VM: its state and checkpoints are from then. */
  lastDiscoveredAt?: string | null;
};

type DeviceSummary = {
  id: string;
  hostname?: string | null;
  displayName?: string | null;
  osType?: string | null;
  status?: string | null;
  eligible?: boolean;
};

const vmStateClass: Record<VmState, string> = {
  Running: 'text-success-ink bg-success/10',
  Off: 'text-muted-foreground bg-muted',
  Saved: 'text-warning-ink bg-warning/10',
  Paused: 'text-warning-ink bg-warning/10',
  Starting: 'text-primary-ink bg-primary/10',
  Stopping: 'text-destructive-ink bg-destructive/10',
  Unknown: 'text-muted-foreground bg-muted',
};

/** The machine whose details are open, as `vm=<id>` in the address. */
const VM_KEY = 'vm';

// ── Component ─────────────────────────────────────────────────────

/** Around all states of the page, so that the focus can be brought to a place in the one that is shown. */
export default function HypervDashboard({ orgId }: { orgId: string }) {
  const root = useRef<HTMLDivElement>(null);
  return <div ref={root}><HypervPage orgId={orgId} root={root} /></div>;
}

function HypervPage({ orgId, root }: { orgId: string; root: RefObject<HTMLDivElement | null> }) {
  const { t } = useTranslation(['backup', 'common']);
  const stableT = useStableT(t);
  const instantBoot = useFeatureAvailable('backup_instant_boot');
  const [vms, setVms] = useState<HypervVm[]>([]);
  const [discoveryTargets, setDiscoveryTargets] = useState<DeviceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  /** The last read of the machines came through: one that is not in the list is not there. */
  const [vmsRead, setVmsRead] = useState(false);
  /** The last read of the hosts came through; the state of a host is not known otherwise. */
  const [targetsRead, setTargetsRead] = useState(false);
  // Discovery, power and checkpoint actions all ask for this one.
  const canExecute = usePermissions().can('devices', 'execute');
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const lastLoad = useRef<{ result: Promise<boolean> }>(undefined);
  const [openVmId, setOpenVmId] = useHashParam(VM_KEY);
  const [discoveringDeviceId, setDiscoveringDeviceId] = useState<string | null>(null);
  const [discoverTargetDeviceId, setDiscoverTargetDeviceId] = useState('');
  // `silent` keeps the table and the open row on screen while it is read again.
  // False when the VMs could not be read: the table then shows the old ones.
  // A read that a later one has overtaken gives way to it, also in its result.
  const loadData = useCallback((silent: boolean): Promise<boolean> => {
    const load: { result: Promise<boolean> } = { result: Promise.resolve(false) };
    lastLoad.current = load;
    const overtaken = () => (lastLoad.current !== load ? lastLoad.current?.result : undefined);
    const run = async (): Promise<boolean> => {
      try {
        if (!silent) setLoading(true);
        setError(undefined);
        const [vmResponse, deviceResponse] = await Promise.all([
          fetchWithAuth('/backup/hyperv/vms'),
          fetchWithAuth('/backup/hyperv/discovery-targets'),
        ]);

        if (!vmResponse.ok) {
          throw new Error(`Hyper-V VMs: ${vmResponse.status}`);
        }

        const vmPayload = await vmResponse.json();
        const vmData = Array.isArray(vmPayload?.data)
          ? vmPayload.data
          : Array.isArray(vmPayload?.vms)
            ? vmPayload.vms
            : [];
        const later = overtaken();
        if (later) return await later;
        setVms(vmData);
        setVmsRead(true);

        if (deviceResponse.ok) {
          const devicePayload = await deviceResponse.json();
          const rawTargets = asList(devicePayload);
          const targets = Array.isArray(rawTargets) ? rawTargets as DeviceSummary[] : [];
          const laterTargets = overtaken();
          if (laterTargets) return await laterTargets;
          setDiscoveryTargets(targets);
          setTargetsRead(true);
          setDiscoverTargetDeviceId((current) => {
            if (current && targets.some((device) => device.id === current)) {
              return current;
            }
            return targets.find((device) => device.eligible)?.id ?? targets[0]?.id ?? '';
          });
        } else {
          console.warn('[HypervDashboard] Failed to load discovery targets:', deviceResponse.status);
          setError(stableT('hypervDashboard.targetsFailed'));
          setTargetsRead(false);
        }
        return true;
      } catch (err) {
        const later = overtaken();
        if (later) return await later;
        console.error('[HypervDashboard] fetchData:', err);
        setError(stableT('hypervDashboard.vmsFailed'));
        setVmsRead(false);
        setTargetsRead(false);
        return false;
      } finally {
        setLoading(false);
      }
    };
    load.result = run();
    return load.result;
  }, [stableT]);
  const fetchData = useCallback(() => loadData(false), [loadData]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const reloadSilently = useCallback(() => loadData(true), [loadData]);
  const {
    connect, discover, refreshHost, sendAction, refreshingHosts, staleHosts, pending, unknown,
  } = useHypervHosts(orgId);
  useEffect(() => connect(reloadSilently), [connect, reloadSilently]);
  const startAction = useCallback((request: VmActionRequest, onDone?: () => void) => {
    setMessage(undefined);
    return sendAction(request, onDone);
  }, [sendAction]);

  const handleDiscover = useCallback(async (deviceId: string) => {
    try {
      setDiscoveringDeviceId(deviceId);
      setError(undefined);
      setMessage(undefined);
      const result = await discover(deviceId);
      if (result === 'not_shown') return; // the failed read of the list says so
      if (result === 'unreadable') {
        setError(t('hypervDashboard.discoveryUnreadable'));
        return;
      }
      setMessage(t('hypervDashboard.discoveryDone'));
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      showToast({ type: 'error', message: err instanceof ActionError ? err.message : t('hypervDashboard.discoveryFailed') });
    } finally {
      setDiscoveringDeviceId(null);
    }
  }, [discover, t]);

  /** Every machine with the names it is searched, sorted and shown by. */
  const rows = useMemo<VmListRow[]>(() => {
    const names = new Map(discoveryTargets.map((device) => [device.id, device.displayName ?? device.hostname] as const));
    return vms.map((vm) => ({
      ...vm,
      name: vm.vmName ?? vm.name ?? t('hypervDashboard.unnamedVm'),
      hostName: vm.deviceName || vm.deviceHostname || names.get(vm.deviceId) || t('bareMetalRecovery.subject.unnamedDevice', { id: vm.deviceId.slice(0, 8) }),
    }));
  }, [vms, discoveryTargets, t]);
  const openVm = rows.find((vm) => vm.id === openVmId);
  const closeVm = useCallback(() => setOpenVmId(''), [setOpenVmId]);
  const [linkNotFound, dismissLinkNotFound] = useLinkNotFound({
    id: openVmId, found: !!openVm, listed: vmsRead && !loading, clear: closeVm,
  });
  const linkNotice = linkNotFound && (
    <LinkNotFound text={t('hypervDashboard.linkedVmNotFound')} onClose={dismissLinkNotFound} testId="hyperv-linked-vm-not-found" />
  );
  // Only the hosts that a policy protects tell their state; of another one nothing is said.
  const openHostStatus = targetsRead && discoveryTargets.find((device) => device.id === openVm?.deviceId)?.status;

  const selectedDiscoveryTarget = useMemo(
    () => discoveryTargets.find((device) => device.id === discoverTargetDeviceId) ?? null,
    [discoveryTargets, discoverTargetDeviceId]
  );

  const discovering = discoveringDeviceId !== null;
  const discoveringSelected = discovering && discoveringDeviceId === discoverTargetDeviceId;
  useDiscoveryFocus(root, discovering || refreshingHosts.length > 0);

  const eligibleDiscoveryTargets = useMemo(
    () => discoveryTargets.filter((device) => device.eligible),
    [discoveryTargets]
  );

  const singleEligibleDiscoveryTarget =
    eligibleDiscoveryTargets.length === 1 ? eligibleDiscoveryTargets[0] ?? null : null;

  const supports = useMemo(() => hypervVmFilterSupports(t('hypervDashboard.filterNotHere')), [t]);
  const quickFilters = useMemo(() => hypervVmQuickFilters(t), [t]);
  const filterFields = useMemo(() => hypervVmFilterFields(t).map((field) => {
    if (field.key !== 'host') return field;
    const hosts = new Map(rows.map((vm) => [vm.deviceId, vm.hostName] as const));
    return { ...field, enumValues: [...hosts.keys()], enumLabels: Object.fromEntries(hosts) };
  }), [t, rows]);

  const columns = useMemo(() => vmColumns({
    t,
    isRefreshing: (deviceId) => refreshingHosts.includes(deviceId),
    pendingAction: (vmId) => pending[vmId] ?? null,
  }), [t, refreshingHosts, pending]);
  const rowActions = useMemo<ObjectAction<VmListRow, unknown>[]>(() => [{
    id: 'manage',
    label: canExecute ? t('hypervDashboard.manage') : t('hypervDashboard.view'),
    appliesTo: () => true,
    run: async (targets) => {
      if (targets.mode === 'ids' && targets.ids[0]) setOpenVmId(targets.ids[0]);
    },
    surfaces: ['row'],
    primary: true,
  }], [t, setOpenVmId, canExecute]);

  /** Beside the list, and for the open machine in its details: the list lies behind them. */
  const outcomeUnknown = (vm: VmListRow | undefined) => {
    const actions = vm ? unknown.filter((action) => action.vmId === vm.id) : [];
    if (!vm || actions.length === 0) return null;
    return (
      <OutcomeUnknown
        key={vm.id}
        vmName={t('hypervVMActions.vmOnHost', { vm: vm.name, host: vm.hostName })}
        actions={actions}
        refreshing={refreshingHosts.includes(vm.deviceId)}
        onRefresh={canExecute ? () => refreshHost(vm.deviceId) : undefined}
      />
    );
  };

  // There before its text, or a screen reader may miss it. The key keeps it the
  // same one when the first machines replace the empty page.
  const results = (
    <div key="results" role="status" className="space-y-6 empty:sr-only" data-testid="hyperv-results">
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {error}
        </div>
      )}
      {message && (
        <div className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success-ink">
          {message}
        </div>
      )}
    </div>
  );

  if (loading && vms.length === 0) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('hypervDashboard.loadingHyperVVms')}</p>
        </div>
      </div>
    );
  }

  if (error && vms.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p role="alert" className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchData}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        >
          {t('hypervDashboard.tryAgain')} </button>
        {linkNotice && <div className="mt-4">{linkNotice}</div>}
      </div>
    );
  }

  const targetOption = (device: DeviceSummary): string => {
    const name = device.displayName ?? device.hostname ?? device.id;
    return device.eligible ? name : t('mssqlDashboard.offlineOption', { name });
  };

  // Empty state
  if (!error && vms.length === 0) {
    const emptyStateTitle = discoveryTargets.length === 0
      ? t('hypervDashboard.noTargetsTitle')
      : t('hypervDashboard.noVmsTitle');
    const emptyStateDescription = discoveryTargets.length === 0
      ? t('hypervDashboard.noTargetsHint')
      : singleEligibleDiscoveryTarget
        ? t('hypervDashboard.noVmsHintHost', { host: singleEligibleDiscoveryTarget.displayName ?? singleEligibleDiscoveryTarget.hostname ?? singleEligibleDiscoveryTarget.id })
        : t('hypervDashboard.noVmsHint');

    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        {results}
        <Monitor className="mt-4 h-12 w-12 text-muted-foreground/40" />
        <h3 className="mt-4 text-base font-semibold text-foreground">{emptyStateTitle}</h3>
        {canExecute && (
          <p className="mt-1 text-sm text-muted-foreground">
            {emptyStateDescription}
          </p>
        )}
        {linkNotice && <div className="mt-4 max-w-lg">{linkNotice}</div>}
        {canExecute && discoveryTargets.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {singleEligibleDiscoveryTarget ? (
              <div className="min-w-64 rounded-md border bg-background px-3 py-2 text-left text-sm">
                <div className="font-medium text-foreground">
                  <DeviceNameLink id={singleEligibleDiscoveryTarget.id} name={singleEligibleDiscoveryTarget.displayName ?? singleEligibleDiscoveryTarget.hostname ?? singleEligibleDiscoveryTarget.id} />
                </div>
                <div className="text-xs text-muted-foreground">{t('hypervDashboard.protectedHyperVHost')}</div>
              </div>
            ) : (
              <select
                aria-label={t('hypervDashboard.discoverHyperVHost')}
                className="min-w-64 rounded-md border bg-background px-3 py-2 text-sm"
                value={discoverTargetDeviceId}
                onChange={(event) => setDiscoverTargetDeviceId(event.target.value)}
              >
                <option value="">{t('hypervDashboard.selectAProtectedWindowsHost')}</option>
                {discoveryTargets.map((device) => (
                  <option key={device.id} value={device.id}>
                    {targetOption(device)}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={() => { if (!discoveringSelected) void handleDiscover(discoverTargetDeviceId); }}
              disabled={!discoveringSelected && !selectedDiscoveryTarget?.eligible}
              aria-disabled={discoveringSelected || undefined}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {discoveringSelected ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Search className="h-4 w-4" />
              )}
              {t('hypervDashboard.runDiscovery')} </button>
          </div>
        )}
        {canExecute && discoveryTargets.length > 0 && !eligibleDiscoveryTargets.length && (
          <p className="mt-3 text-xs text-muted-foreground">
            {t('hypervDashboard.aProtectedHyperVHostExistsButDiscovery')} </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <MaturityBadge feature="backup_hyperv" variant="banner" disclaimer={t('hypervDashboard.earlyAccess')} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-foreground">{t('hypervDashboard.hyperVBackup')}</h2>
          <p className="text-sm text-muted-foreground">
            {instantBoot.available
              ? t('hypervDashboard.manageVmsCheckpointsRestoreAsVmAndInstant')
              : t('hypervDashboard.manageVmsCheckpointsAndRestoreAsVm')}
          </p>
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          {canExecute && <>
          {discoveryTargets.length > 0 ? (
            singleEligibleDiscoveryTarget ? (
              <div className="hidden h-9 min-w-56 items-center rounded-md border bg-background px-3 text-xs text-foreground md:flex">
                <DeviceNameLink id={singleEligibleDiscoveryTarget.id} name={singleEligibleDiscoveryTarget.displayName ?? singleEligibleDiscoveryTarget.hostname ?? singleEligibleDiscoveryTarget.id} />
              </div>
            ) : (
              <select
                aria-label={t('hypervDashboard.discoverHyperVHost')}
                className="h-9 min-w-56 max-w-full rounded-md border bg-background px-3 text-xs"
                value={discoverTargetDeviceId}
                onChange={(event) => setDiscoverTargetDeviceId(event.target.value)}
              >
                <option value="">{t('hypervDashboard.selectProtectedHost')}</option>
                {discoveryTargets.map((device) => (
                  <option key={device.id} value={device.id}>
                    {targetOption(device)}
                  </option>
                ))}
              </select>
            )
          ) : (
            <div className="hidden rounded-md border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground md:block">
              {t('hypervDashboard.noProtectedHyperVHosts')} </div>
          )}
          <button
            type="button"
            onClick={() => { if (!discovering) void handleDiscover(discoverTargetDeviceId); }}
            disabled={!discovering && !selectedDiscoveryTarget?.eligible}
            aria-disabled={discovering || undefined}
            className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {discovering ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Search className="h-3.5 w-3.5" />
            )}
            {t('hypervDashboard.discoverVms')} </button>
          </>}
          <button
            type="button"
            onClick={fetchData}
            className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} aria-hidden="true" />
            {t('hypervDashboard.refresh')} </button>
        </div>
      </div>

      {results}

      {linkNotice}
      {staleHosts.length > 0 && (
        <div
          role="alert"
          data-testid="hyperv-state-not-refreshed"
          className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
        >
          {t('hypervDashboard.stateNotRefreshed')}
        </div>
      )}
      <p className="text-sm text-muted-foreground">{t('hypervDashboard.stateIsFromDiscovery')}</p>

      {rows.filter((vm) => vm.id !== openVm?.id).map(outcomeUnknown)}

      <ObjectList<VmListRow, unknown>
        listId="backup-hyperv-vms"
        label={t('hypervDashboard.hyperVBackup')}
        object={t('common:stateParts.objects.virtualMachines')}
        columns={columns}
        defaultColumns={['vm', 'host', 'state', 'memory', 'cpu', 'rct', 'warnings']}
        source={{ kind: 'static', rows, matches: matchesHypervVm, supports }}
        getRowId={(vm) => vm.id}
        getRowLabel={(vm) => vm.name}
        rowSelection={false}
        actions={rowActions}
        toolbar={(api) => (
          <FilterBar
            state={api}
            fields={filterFields}
            quickFilters={quickFilters}
            supports={supports}
            search={{ scope: t('hypervDashboard.searchByVmOrHost'), wait: false }}
            testId="hyperv-vm-filter"
          />
        )}
        testId="hyperv-vms"
      />

      <Drawer open={!!openVm} onClose={closeVm} title={openVm?.name ?? ''} width="max-w-2xl" dataTestId="hyperv-vm-details">
        {openVm && (
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <p data-testid="hyperv-vm-host" className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <span>{t('hypervDashboard.host')}:</span>
              <EntityLink kind="device" id={openVm.deviceId} name={openVm.hostName} />
            </p>
            <VmStateNow vm={openVm} refreshing={refreshingHosts.includes(openVm.deviceId)} running={pending[openVm.id] ?? null} />
            {staleHosts.includes(openVm.deviceId) && (
              <p role="alert" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground">
                {t('hypervDashboard.stateNotRefreshed')}
              </p>
            )}
            {outcomeUnknown(openVm)}
            {canExecute && <HypervVMActions
              key={`actions-${openVm.id}`}
              vmName={openVm.name}
              vmId={openVm.id}
              hostVmId={openVm.vmId ?? undefined}
              deviceId={openVm.deviceId}
              hostName={openVm.hostName}
              hostNotOnline={!!openHostStatus && openHostStatus !== 'online'}
              currentState={normalizeVmState(openVm.state)}
              checkpoints={openVm.checkpoints}
              pendingAction={pending[openVm.id] ?? null}
              unknownActions={unknown.filter((action) => action.vmId === openVm.id)}
              onCheckHost={() => void reloadSilently()}
              onAction={startAction}
            />}
            {openVm.checkpoints && openVm.checkpoints.length > 0 ? (
              <div>
                <h4 className="mb-2 text-sm font-semibold text-foreground">{t('hypervDashboard.checkpoints')}</h4>
                <CheckpointTree checkpoints={openVm.checkpoints} depth={0} />
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">{t('hypervDashboard.noCheckpointsForThisVm')}</p>
            )}
          </div>
        )}
      </Drawer>
    </div>
  );
}

// ── State ─────────────────────────────────────────────────────────

/** The state from the last discovery, when that was, and the action under way. */
function VmStateNow({ vm, refreshing, running }: { vm: VmListRow; refreshing: boolean; running: VmActionKey | null }) {
  const { t } = useTranslation(['backup', 'common']);
  const actionLabel = useVmActionLabel();
  const state = normalizeVmState(vm.state);
  return (
    <div>
      <span className={cn('inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium', vmStateClass[state])}>
        {vmStateLabels(t)[state]}
      </span>
      <p data-testid="hyperv-state-time" className="mt-1 text-xs text-muted-foreground">
        {refreshing
          ? t('hypervDashboard.refreshingState')
          : vm.lastDiscoveredAt
            ? t('hypervDashboard.stateFrom', { time: formatDateTime(vm.lastDiscoveredAt, SNAPSHOT_TIME) })
            : t('hypervDashboard.stateTimeUnknown')}
      </p>
      {running && (
        <p data-testid="hyperv-action-running" className="mt-1 flex items-center gap-1 text-xs text-primary-ink">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          {t('hypervVMActions.waitingFor', {
            action: actionLabel(running), vm: t('hypervVMActions.vmOnHost', { vm: vm.name, host: vm.hostName }),
          })}
        </p>
      )}
    </div>
  );
}

// ── Columns ───────────────────────────────────────────────────────

type VmListRow = HypervVm & { name: string; hostName: string };

function vmColumns({ t, isRefreshing, pendingAction }: {
  t: TFunction<['backup', 'common']>;
  isRefreshing: (deviceId: string) => boolean;
  pendingAction: (vmId: string) => VmActionKey | null;
}): ListColumn<VmListRow>[] {
  const stateLabels = vmStateLabels(t);
  const cpus = (vm: VmListRow) => vm.processorCount ?? vm.cpuCount ?? null;
  const vhds = (vm: VmListRow) => (Array.isArray(vm.vhdPaths) ? vm.vhdPaths.length : vm.vhdCount ?? null);
  const passThrough = (vm: VmListRow) => vm.hasPassthroughDisks ?? vm.hasPassthroughDisk ?? false;
  const plain = (value: number | string | null | undefined) => value ?? <MissingValue reason="notReported" />;
  return [
    {
      id: 'vm', label: t('hypervDashboard.vmName'), sortKey: 'vm', locked: true, card: 'title',
      cell: (vm) => <span className="font-medium">{vm.name}</span>,
      exportValue: (vm) => vm.name,
    },
    {
      id: 'host', label: t('hypervDashboard.host'), sortKey: 'host', card: 'subtitle',
      // A long host name is cut, so that the state stays in view beside the action column.
      cell: (vm) => (
        <span className="block sm:max-w-48 2xl:max-w-80">
          <EntityLink kind="device" id={vm.deviceId} name={vm.hostName} />
        </span>
      ),
      exportValue: (vm) => vm.hostName,
    },
    {
      id: 'state', label: t('hypervDashboard.state'), sortKey: 'state', card: 'field',
      cell: (vm) => <VmStateNow vm={vm} refreshing={isRefreshing(vm.deviceId)} running={pendingAction(vm.id)} />,
      exportValue: (vm) => stateLabels[normalizeVmState(vm.state)],
    },
    { id: 'gen', label: t('hypervDashboard.gen'), sortKey: 'gen', card: 'field', cell: (vm) => plain(vm.generation), exportValue: (vm) => vm.generation ?? null },
    {
      id: 'memory', label: t('hypervDashboard.memory'), sortKey: 'memory', card: 'field',
      cell: (vm) => plain(vm.memoryMb != null ? `${formatNumber(vm.memoryMb)} MB` : null),
      exportValue: (vm) => vm.memoryMb ?? null,
    },
    { id: 'cpu', label: t('hypervDashboard.cpu'), sortKey: 'cpu', card: 'field', cell: (vm) => plain(cpus(vm)), exportValue: cpus },
    { id: 'vhds', label: t('hypervDashboard.vhds'), sortKey: 'vhds', card: 'field', cell: (vm) => plain(vhds(vm)), exportValue: vhds },
    {
      id: 'rct', label: t('hypervDashboard.rct'), sortKey: 'rct', card: 'field',
      cell: (vm) => (vm.rctEnabled ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success-ink">
          <ShieldCheck className="h-3 w-3" aria-hidden="true" />
          {t('hypervDashboard.on')}
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">{t('hypervDashboard.off')}</span>
      )),
      exportValue: (vm) => (vm.rctEnabled ? t('hypervDashboard.on') : t('hypervDashboard.off')),
    },
    {
      id: 'warnings', label: t('hypervDashboard.warnings'), sortKey: 'warnings', card: 'field',
      cell: (vm) => (passThrough(vm) ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning-ink">
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          {t('hypervDashboard.passThrough')}
        </span>
      ) : <MissingValue reason="none" />),
      exportValue: (vm) => (passThrough(vm) ? t('hypervDashboard.passThrough') : null),
    },
  ];
}

// ── An action without an answer ───────────────────────────────────

function OutcomeUnknown({ vmName, actions, refreshing, onRefresh }: {
  vmName: string;
  actions: VmAction[];
  refreshing: boolean;
  /** Absent when the person may not ask the host. */
  onRefresh?: () => Promise<void>;
}) {
  const { t } = useTranslation('backup');
  const actionLabel = useVmActionLabel();
  return (
    <div
      role="alert"
      data-testid="hyperv-outcome-unknown"
      className="flex flex-wrap items-center gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
    >
      <div className="min-w-0 flex-1">
        {actions.map(({ key }) => (
          <p key={key}>
            {key === 'checkpoint-apply'
              ? t('hypervVMActions.outcomeUnknownApply', { action: actionLabel(key), vm: vmName })
              : t('hypervVMActions.outcomeUnknown', { action: actionLabel(key), vm: vmName })}
          </p>
        ))}
      </div>
      {onRefresh && <button
        type="button"
        onClick={() => { if (!refreshing) void onRefresh(); }}
        aria-disabled={refreshing || undefined}
        className="rounded-md border border-warning/40 px-2.5 py-1 text-xs font-medium hover:bg-warning/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
      >
        {t('hypervVMActions.askHostAgain')}
      </button>}
    </div>
  );
}

// ── Checkpoint Tree ───────────────────────────────────────────────

type CheckpointTreeProps = {
  checkpoints: HypervCheckpoint[];
  depth: number;
};

function CheckpointTree({ checkpoints, depth }: CheckpointTreeProps) {
  return (
    <div className={cn('space-y-1', depth > 0 && 'ml-6 border-l border-border pl-3')}>
      {checkpoints.map((cp) => (
        <div key={cp.id}>
          <div className="flex items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-muted/40">
            <Database className="h-3.5 w-3.5 text-muted-foreground" />
            <span className="font-medium text-foreground">{cp.name}</span>
            <span className="text-muted-foreground">{formatTime(readCheckpointTime(cp.createdAt))}</span>
          </div>
          {cp.children && cp.children.length > 0 && (
            <CheckpointTree checkpoints={cp.children} depth={depth + 1} />
          )}
        </div>
      ))}
    </div>
  );
}
