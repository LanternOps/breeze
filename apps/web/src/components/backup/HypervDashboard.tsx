import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Database,
  Filter,
  HardDrive,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { formatTime } from './backupDashboardHelpers';
import HypervVMActions, { useVmActionLabel } from './HypervVMActions';
import { useHypervHosts } from './useHypervHosts';
import MaturityBadge from '../shared/MaturityBadge';
import { useFeatureAvailable } from '../../lib/featureMaturity';
import { useTranslation } from 'react-i18next';
import { asList } from '@/lib/asList';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ActionError } from '@/lib/runAction';
import { readCheckpointTime, type VmAction, type VmActionKey, type VmActionRequest } from '@/lib/unansweredActions';
import { showToast } from '../shared/Toast';
import '../../lib/i18n';

// ── Types ──────────────────────────────────────────────────────────

type VmState = 'Running' | 'Off' | 'Saved' | 'Paused' | 'Starting' | 'Stopping' | 'Unknown';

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

const vmStateConfig = {
  Running: { labelKey: 'hypervDashboard.running', className: 'text-success-ink bg-success/10' },
  Off: { labelKey: 'hypervDashboard.off', className: 'text-muted-foreground bg-muted' },
  Saved: { labelKey: 'hypervDashboard.saved', className: 'text-warning-ink bg-warning/10' },
  Paused: { labelKey: 'hypervDashboard.paused', className: 'text-warning-ink bg-warning/10' },
  Starting: { labelKey: 'hypervDashboard.vmState.starting', className: 'text-primary-ink bg-primary/10' },
  Stopping: { labelKey: 'hypervDashboard.vmState.stopping', className: 'text-destructive-ink bg-destructive/10' },
  Unknown: { labelKey: 'common:states.unknown', className: 'text-muted-foreground bg-muted' },
} as const satisfies Record<VmState, { labelKey: string; className: string }>;

function normalizeVmState(state?: string): VmState {
  if (!state) return 'Unknown';
  const s = state.charAt(0).toUpperCase() + state.slice(1).toLowerCase();
  if (s in vmStateConfig) return s as VmState;
  return 'Unknown';
}

// ── Component ─────────────────────────────────────────────────────

export default function HypervDashboard({ orgId }: { orgId: string }) {
  const { t } = useTranslation(['backup', 'common']);
  const instantBoot = useFeatureAvailable('backup_instant_boot');
  const [vms, setVms] = useState<HypervVm[]>([]);
  const [discoveryTargets, setDiscoveryTargets] = useState<DeviceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const lastLoad = useRef<{ result: Promise<boolean> }>(undefined);
  const [expandedVmId, setExpandedVmId] = useState<string | null>(null);
  const [discoveringDeviceId, setDiscoveringDeviceId] = useState<string | null>(null);
  const [discoverTargetDeviceId, setDiscoverTargetDeviceId] = useState('');
  const [query, setQuery] = useState('');
  const [stateFilter, setStateFilter] = useState<VmState | 'all'>('all');
  const [hostFilter, setHostFilter] = useState('all');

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
          throw new Error('Failed to fetch Hyper-V VMs');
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

        if (deviceResponse.ok) {
          const devicePayload = await deviceResponse.json();
          const rawTargets = asList(devicePayload);
          const targets = Array.isArray(rawTargets) ? rawTargets as DeviceSummary[] : [];
          setDiscoveryTargets(targets);
          setDiscoverTargetDeviceId((current) => {
            if (current && targets.some((device) => device.id === current)) {
              return current;
            }
            return targets.find((device) => device.eligible)?.id ?? targets[0]?.id ?? '';
          });
        } else {
          console.warn('[HypervDashboard] Failed to load discovery targets:', deviceResponse.status);
          setError('Loaded VMs but could not load Hyper-V discovery targets.');
        }
        return true;
      } catch (err) {
        const later = overtaken();
        if (later) return await later;
        console.error('[HypervDashboard] fetchData:', err);
        setError(err instanceof Error ? err.message : 'An error occurred');
        return false;
      } finally {
        setLoading(false);
      }
    };
    load.result = run();
    return load.result;
  }, []);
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
      setMessage('Hyper-V discovery completed.');
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      showToast({ type: 'error', message: err instanceof ActionError ? err.message : t('hypervDashboard.discoveryFailed') });
    } finally {
      setDiscoveringDeviceId(null);
    }
  }, [discover, t]);

  const hostDeviceIds = useMemo(() => {
    const unique = new Set(vms.map((vm) => vm.deviceId));
    return Array.from(unique);
  }, [vms]);

  const deviceNameById = useMemo(() => {
    return new Map(
      discoveryTargets.map((device) => [device.id, device.displayName ?? device.hostname ?? device.id] as const)
    );
  }, [discoveryTargets]);

  const selectedDiscoveryTarget = useMemo(
    () => discoveryTargets.find((device) => device.id === discoverTargetDeviceId) ?? null,
    [discoveryTargets, discoverTargetDeviceId]
  );

  const eligibleDiscoveryTargets = useMemo(
    () => discoveryTargets.filter((device) => device.eligible),
    [discoveryTargets]
  );

  const singleEligibleDiscoveryTarget =
    eligibleDiscoveryTargets.length === 1 ? eligibleDiscoveryTargets[0] ?? null : null;

  const filteredVms = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return vms.filter((vm) => {
      const displayName = (vm.vmName ?? vm.name ?? '').toLowerCase();
      const matchesQuery = normalizedQuery
        ? displayName.includes(normalizedQuery) ||
          vm.deviceId.toLowerCase().includes(normalizedQuery)
        : true;
      const matchesState =
        stateFilter === 'all' ? true : normalizeVmState(vm.state) === stateFilter;
      const matchesHost = hostFilter === 'all' ? true : vm.deviceId === hostFilter;
      return matchesQuery && matchesState && matchesHost;
    });
  }, [vms, query, stateFilter, hostFilter]);

  const toggleExpand = (id: string) => {
    setExpandedVmId((prev) => (prev === id ? null : id));
  };

  if (loading) {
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
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchData}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('hypervDashboard.tryAgain')} </button>
      </div>
    );
  }

  // Empty state
  if (!error && vms.length === 0) {
    const emptyStateTitle = discoveryTargets.length === 0
      ? 'No Hyper-V discovery targets available'
      : 'No Hyper-V VMs found';
    const emptyStateDescription = discoveryTargets.length === 0
      ? 'Assign a Hyper-V backup policy to a Windows host before running discovery.'
      : singleEligibleDiscoveryTarget
        ? `Run discovery on ${singleEligibleDiscoveryTarget.displayName ?? singleEligibleDiscoveryTarget.hostname ?? 'the protected host'} to detect virtual machines.`
        : 'Choose a protected Windows host and run discovery to detect virtual machines.';

    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        <Monitor className="h-12 w-12 text-muted-foreground/40" />
        <h3 className="mt-4 text-base font-semibold text-foreground">{emptyStateTitle}</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {emptyStateDescription}
        </p>
        {discoveryTargets.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {singleEligibleDiscoveryTarget ? (
              <div className="min-w-64 rounded-md border bg-background px-3 py-2 text-left text-sm">
                <div className="font-medium text-foreground">
                  {singleEligibleDiscoveryTarget.displayName ?? singleEligibleDiscoveryTarget.hostname ?? singleEligibleDiscoveryTarget.id}
                </div>
                <div className="text-xs text-muted-foreground">{t('hypervDashboard.protectedHyperVHost')}</div>
              </div>
            ) : (
              <select
                className="min-w-64 rounded-md border bg-background px-3 py-2 text-sm"
                value={discoverTargetDeviceId}
                onChange={(event) => setDiscoverTargetDeviceId(event.target.value)}
              >
                <option value="">{t('hypervDashboard.selectAProtectedWindowsHost')}</option>
                {discoveryTargets.map((device) => (
                  <option key={device.id} value={device.id}>
                    {`${device.displayName ?? device.hostname ?? device.id}${device.eligible ? '' : ' — offline'}`}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={() => void handleDiscover(discoverTargetDeviceId)}
              disabled={!discoverTargetDeviceId || discoveringDeviceId === discoverTargetDeviceId || !selectedDiscoveryTarget?.eligible}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {discoveringDeviceId === discoverTargetDeviceId ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Search className="h-4 w-4" />
              )}
              {t('hypervDashboard.runDiscovery')} </button>
          </div>
        )}
        {discoveryTargets.length > 0 && !eligibleDiscoveryTargets.length && (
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
          <h2 className="text-xl font-semibold text-foreground">{t('hypervDashboard.hyperVBackup')}</h2>
          <p className="text-sm text-muted-foreground">
            {instantBoot.available
              ? t('hypervDashboard.manageVmsCheckpointsRestoreAsVmAndInstant')
              : t('hypervDashboard.manageVmsCheckpointsAndRestoreAsVm')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {discoveryTargets.length > 0 ? (
            singleEligibleDiscoveryTarget ? (
              <div className="hidden h-9 min-w-56 items-center rounded-md border bg-background px-3 text-xs text-foreground md:flex">
                {singleEligibleDiscoveryTarget.displayName ?? singleEligibleDiscoveryTarget.hostname ?? singleEligibleDiscoveryTarget.id}
              </div>
            ) : (
              <select
                aria-label={t('hypervDashboard.discoverHyperVHost')}
                className="h-9 min-w-56 rounded-md border bg-background px-3 text-xs"
                value={discoverTargetDeviceId}
                onChange={(event) => setDiscoverTargetDeviceId(event.target.value)}
              >
                <option value="">{t('hypervDashboard.selectProtectedHost')}</option>
                {discoveryTargets.map((device) => (
                  <option key={device.id} value={device.id}>
                    {`${device.displayName ?? device.hostname ?? device.id}${device.eligible ? '' : ' — offline'}`}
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
            onClick={() => void handleDiscover(discoverTargetDeviceId)}
            disabled={!discoverTargetDeviceId || discoveringDeviceId !== null || !selectedDiscoveryTarget?.eligible}
            className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
          >
            {discoveringDeviceId ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Search className="h-3.5 w-3.5" />
            )}
            {t('hypervDashboard.discoverVms')} </button>
          <button
            type="button"
            onClick={fetchData}
            className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('hypervDashboard.refresh')} </button>
        </div>
      </div>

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

      {/* Filters */}
      <div className="grid gap-3 rounded-lg border bg-card p-4 shadow-xs md:grid-cols-3">
        <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
          <Search className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <label htmlFor="hyperv-search" className="sr-only">{t('hypervDashboard.searchVms')}</label>
          <input
            id="hyperv-search"
            className="w-full bg-transparent text-sm outline-hidden"
            placeholder={t('hypervDashboard.searchVmName')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
          <Filter className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <label htmlFor="hyperv-state-filter" className="sr-only">{t('hypervDashboard.filterByState')}</label>
          <select
            id="hyperv-state-filter"
            className="w-full appearance-none bg-transparent text-sm outline-hidden"
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value as VmState | 'all')}
          >
            <option value="all">{t('hypervDashboard.allStates')}</option>
            <option value="Running">{t('hypervDashboard.running')}</option>
            <option value="Off">{t('hypervDashboard.off')}</option>
            <option value="Saved">{t('hypervDashboard.saved')}</option>
            <option value="Paused">{t('hypervDashboard.paused')}</option>
          </select>
        </div>
        <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
          <Server className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <label htmlFor="hyperv-host-filter" className="sr-only">{t('hypervDashboard.filterByHost')}</label>
          <select
            id="hyperv-host-filter"
            className="w-full appearance-none bg-transparent text-sm outline-hidden"
            value={hostFilter}
            onChange={(e) => setHostFilter(e.target.value)}
          >
            <option value="all">{t('hypervDashboard.allHosts')}</option>
            {hostDeviceIds.map((id) => (
              <option key={id} value={id}>
                {deviceNameById.get(id) ?? `${id.slice(0, 8)}...`}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* VM Table */}
      <div className="overflow-x-auto rounded-lg border bg-card shadow-xs">
        <table className="w-full text-sm">
          <thead className="bg-muted/40 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-4 py-3 w-8" />
              <th className="px-4 py-3">{t('hypervDashboard.vmName')}</th>
              <th className="px-4 py-3">{t('hypervDashboard.state')}</th>
              <th className="px-4 py-3">{t('hypervDashboard.gen')}</th>
              <th className="px-4 py-3">{t('hypervDashboard.memory')}</th>
              <th className="px-4 py-3">{t('hypervDashboard.cpu')}</th>
              <th className="px-4 py-3">{t('hypervDashboard.vhds')}</th>
              <th className="px-4 py-3">{t('hypervDashboard.rct')}</th>
              <th className="px-4 py-3">{t('hypervDashboard.warnings')}</th>
              <th className="px-4 py-3 text-right">{t('hypervDashboard.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {filteredVms.length === 0 ? (
              <tr>
                <td colSpan={10} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t('hypervDashboard.noVmsMatchYourFilters')} </td>
              </tr>
            ) : (
              filteredVms.map((vm) => {
                const vmState = normalizeVmState(vm.state);
                const stateCfg = vmStateConfig[vmState];
                const isExpanded = expandedVmId === vm.id;
                return (
                  <VmRow
                    key={vm.id}
                    vm={vm}
                    vmState={vmState}
                    stateCfg={stateCfg}
                    isExpanded={isExpanded}
                    onToggle={() => toggleExpand(vm.id)}
                    refreshing={refreshingHosts.includes(vm.deviceId)}
                    pendingAction={pending[vm.id] ?? null}
                    unknownActions={unknown.filter((action) => action.vmId === vm.id)}
                    onRefresh={() => refreshHost(vm.deviceId)}
                    onAction={startAction}
                  />
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── VM Row Sub-component ──────────────────────────────────────────

type VmRowProps = {
  vm: HypervVm;
  vmState: VmState;
  stateCfg: (typeof vmStateConfig)[VmState];
  isExpanded: boolean;
  refreshing: boolean;
  onToggle: () => void;
  pendingAction: VmActionKey | null;
  unknownActions: VmAction[];
  onRefresh: () => Promise<void>;
  onAction: (request: VmActionRequest, onDone?: () => void) => Promise<void>;
};

function VmRow({
  vm, vmState, stateCfg, isExpanded, refreshing, pendingAction, unknownActions, onToggle, onRefresh, onAction,
}: VmRowProps) {
  const { t } = useTranslation(['backup', 'common']);
  const actionLabel = useVmActionLabel();
  const displayName = vm.vmName ?? vm.name ?? 'Unnamed VM';
  const cpuCount = vm.processorCount ?? vm.cpuCount ?? null;
  const vhdCount = Array.isArray(vm.vhdPaths) ? vm.vhdPaths.length : (vm.vhdCount ?? null);
  const hasPassthroughDisk = vm.hasPassthroughDisks ?? vm.hasPassthroughDisk ?? false;

  return (
    <>
      <tr className="text-sm text-foreground">
        <td className="px-4 py-3">
          <button
            type="button"
            onClick={onToggle}
            className="text-muted-foreground hover:text-foreground"
            aria-label={isExpanded ? 'Collapse' : 'Expand'}
          >
            {isExpanded ? (
              <ChevronDown className="h-4 w-4" />
            ) : (
              <ChevronRight className="h-4 w-4" />
            )}
          </button>
        </td>
        <td className="px-4 py-3 font-medium">
          <div className="flex items-center gap-2">
            <Monitor className="h-4 w-4 text-muted-foreground" />
            {displayName}
          </div>
        </td>
        <td className="px-4 py-3">
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium',
              stateCfg.className
            )}
          >
            {t(/* i18n-dynamic */ stateCfg.labelKey)}
          </span>
          <p data-testid="hyperv-state-time" className="mt-1 text-xs text-muted-foreground">
            {refreshing
              ? t('hypervDashboard.refreshingState')
              : vm.lastDiscoveredAt
                ? t('hypervDashboard.stateFrom', { time: formatDateTime(vm.lastDiscoveredAt) })
                : t('hypervDashboard.stateTimeUnknown')}
          </p>
          {pendingAction && (
            <p data-testid="hyperv-action-running" className="mt-1 flex items-center gap-1 text-xs text-primary">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              {t('hypervVMActions.waitingFor', { action: actionLabel(pendingAction) })}
            </p>
          )}
        </td>
        <td className="px-4 py-3 text-muted-foreground">{vm.generation ?? '--'}</td>
        <td className="px-4 py-3 text-muted-foreground">
          {vm.memoryMb != null ? `${vm.memoryMb} MB` : '--'}
        </td>
        <td className="px-4 py-3 text-muted-foreground">{cpuCount ?? '--'}</td>
        <td className="px-4 py-3 text-muted-foreground">{vhdCount ?? '--'}</td>
        <td className="px-4 py-3">
          {vm.rctEnabled ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success-ink">
              <ShieldCheck className="h-3 w-3" />
              {t('hypervDashboard.on')} </span>
          ) : (
            <span className="text-xs text-muted-foreground">{t('hypervDashboard.off')}</span>
          )}
        </td>
        <td className="px-4 py-3">
          {hasPassthroughDisk ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning-ink">
              <AlertTriangle className="h-3 w-3" />
              {t('hypervDashboard.passThrough')} </span>
          ) : (
            <span className="text-xs text-muted-foreground">-</span>
          )}
        </td>
        <td className="px-4 py-3">
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onToggle}
              className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium text-primary hover:bg-primary/10"
            >
              <HardDrive className="h-3.5 w-3.5" />
              {t('hypervDashboard.manage')} </button>
          </div>
        </td>
      </tr>
      {unknownActions.length > 0 && (
        <tr>
          <td colSpan={10} className="px-4 pb-3">
            <div
              role="alert"
              data-testid="hyperv-outcome-unknown"
              className="flex flex-wrap items-center gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
            >
              <div className="min-w-0 flex-1">
                {unknownActions.map(({ key }) => (
                  <p key={key}>
                    {key === 'checkpoint-apply'
                      ? t('hypervVMActions.outcomeUnknownApply', { action: actionLabel(key), vm: displayName })
                      : t('hypervVMActions.outcomeUnknown', { action: actionLabel(key), vm: displayName })}
                  </p>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void onRefresh()}
                disabled={refreshing}
                className="rounded-md border border-warning/40 px-2.5 py-1 text-xs font-medium hover:bg-warning/10 disabled:opacity-50"
              >
                {t('hypervVMActions.askHostAgain')}
              </button>
            </div>
          </td>
        </tr>
      )}
      {isExpanded && (
        <tr>
          <td colSpan={10} className="bg-muted/20 px-8 py-4">
            <div className="space-y-4">
              {/* VM Actions */}
              <HypervVMActions
                vmName={displayName}
                vmId={vm.id}
                hostVmId={vm.vmId ?? undefined}
                deviceId={vm.deviceId}
                currentState={vmState}
                checkpoints={vm.checkpoints}
                pendingAction={pendingAction}
                unknownActions={unknownActions}
                onAction={onAction}
              />

              {/* Checkpoints */}
              {vm.checkpoints && vm.checkpoints.length > 0 && (
                <div>
                  <h4 className="mb-2 text-sm font-semibold text-foreground">{t('hypervDashboard.checkpoints')}</h4>
                  <CheckpointTree checkpoints={vm.checkpoints} depth={0} />
                </div>
              )}

              {(!vm.checkpoints || vm.checkpoints.length === 0) && (
                <p className="text-xs text-muted-foreground">{t('hypervDashboard.noCheckpointsForThisVm')}</p>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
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
