import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import MssqlBackupChains, { readMssqlChains, type MssqlChainsRead } from './MssqlBackupChains';
import { EntityLink } from '../shared/EntityLink';
import HashLink from '../shared/HashLink';
import { usePermissions } from '@/lib/permissions';
import { LinkNotFound, useLinkNotFound } from './LinkNotFound';
import MaturityBadge from '../shared/MaturityBadge';
import { MissingValue } from '../shared/states/MissingValue';
import { useTranslation } from 'react-i18next';
import { useHashParam } from '@/lib/useHashParam';
import { useStableT } from '@/lib/i18n/useStableT';
import { asList } from '@/lib/asList';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import '../../lib/i18n';

// ── Types ──────────────────────────────────────────────────────────

type MssqlDatabase = {
  name: string;
  recoveryModel: string;
  sizeMb?: number | null;
  tdeEnabled?: boolean;
};

type DeviceSummary = {
  id: string;
  hostname?: string | null;
  displayName?: string | null;
  osType?: string | null;
  status?: string | null;
  eligible?: boolean;
};

type MssqlInstance = {
  id: string;
  deviceId: string;
  /** Display name of the device, else its hostname. Absent on an older API. */
  deviceName?: string | null;
  instanceName: string;
  version?: string | null;
  edition?: string | null;
  port?: number | null;
  status: string;
  databases: MssqlDatabase[];
};

/** What POST /backup/mssql/discover says became of the result. */
type DiscoveryResponse = {
  data?: unknown;
  discovery?: { outcome: 'stored' | 'not_stored' | 'unreadable'; found?: number };
};

type Notice = {
  tone: 'success' | 'info' | 'warning' | 'error';
  text: string;
  /** The outcome is not known here; the backup jobs say what became of it. `id` when the server named the job. */
  jobs?: { id: string | null };
};

const NOTICE_CLASS: Record<Notice['tone'], string> = {
  success: 'border-success/40 bg-success/10 text-success-ink',
  info: 'bg-muted/40 text-foreground',
  warning: 'border-warning/40 bg-warning/10 text-foreground',
  error: 'border-destructive/40 bg-destructive/10 text-destructive-ink',
};

/** The route waits up to 60 seconds for the device, longer than a request normally may take. */
const DISCOVERY_TIMEOUT_MS = 75_000;

/** No answer that says how the discovery ended. A device that did not answer the API is known. */
const isDiscoveryUnknown = (status: number, code: string | undefined, body: unknown): boolean =>
  code !== 'command_timeout' && isUnknownOutcome(status, code, body);

/** Chains that were read stay when a later read fails; an old "none" does not. */
const keepReadChains = (current: MssqlChainsRead | null) => (current?.chains.length ? current : null);

const backupKeyOf = (instanceId: string, database: string) => `${instanceId}:${database}`;

const deviceName = (device: DeviceSummary) => device.displayName ?? device.hostname ?? device.id;

type InstanceStatus = 'online' | 'offline' | 'unknown';

const instanceStatusConfig: Record<InstanceStatus, { labelKey: string; className: string }> = {
  online: { labelKey: 'common:states.online', className: 'text-success-ink bg-success/10' },
  offline: { labelKey: 'common:states.offline', className: 'text-destructive-ink bg-destructive/10' },
  unknown: { labelKey: 'common:states.unknown', className: 'text-muted-foreground bg-muted' },
};

function normalizeInstanceStatus(status?: string): InstanceStatus {
  if (!status) return 'unknown';
  const s = status.toLowerCase();
  if (s === 'online' || s === 'running') return 'online';
  if (s === 'offline' || s === 'stopped') return 'offline';
  return 'unknown';
}

// ── Component ─────────────────────────────────────────────────────

interface MssqlDashboardProps {
  /** The organization the page shows: every request goes to it, also when the choice at the top changes meanwhile. */
  orgId?: string;
  /** The way to the backup jobs was taken; what the page around this one read before is old. */
  onSeeJobs?: () => void;
}

export default function MssqlDashboard({ orgId, onSeeJobs }: MssqlDashboardProps) {
  const { t } = useTranslation(['backup', 'common']);
  const stableT = useStableT(t);
  const [instances, setInstances] = useState<MssqlInstance[]>([]);
  /** Null until the server answered with a list: that is unknown, not "no chain". */
  const [chains, setChains] = useState<MssqlChainsRead | null>(null);
  const [discoveryTargets, setDiscoveryTargets] = useState<DeviceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  /** The last read of the instances came through: one that is not in the list is not there. */
  const [instancesRead, setInstancesRead] = useState(false);
  // Discovery and backup both ask for this one.
  const canExecute = usePermissions().can('devices', 'execute');
  const [error, setError] = useState<string>();
  const [discoveryNotice, setDiscoveryNotice] = useState<Notice>();
  /** How the last Backup Now of each database ended. A read of the lists or a discovery does not take it away. */
  const [backupNotices, setBackupNotices] = useState<Record<string, Notice>>({});
  const [expandedInstanceId, setExpandedInstanceId] = useHashParam('instance');
  const [discoveringDeviceId, setDiscoveringDeviceId] = useState<string | null>(null);
  const [backingUp, setBackingUp] = useState<ReadonlySet<string>>(new Set());
  const backupsInFlight = useRef(new Set<string>());
  const [discoveryDeviceId, setDiscoveryDeviceId] = useState('');
  const [query, setQuery] = useHashParam('q');
  const discoveryInFlight = useRef(false);
  const latestRead = useRef<{ id: number; done: Promise<boolean> }>({ id: 0, done: Promise.resolve(true) });

  /** One read; undefined when a newer one has begun, whose answer counts then. */
  const readLists = useCallback(async (read: number): Promise<boolean | undefined> => {
    // A newer read has begun: its answer counts, not this one. Asked again after
    // every body, because a newer read can begin and end while one arrives.
    const replaced = () => read !== latestRead.current.id;
    try {
      setLoading(true);
      setError(undefined);
      const [instRes, chainRes, deviceRes] = await Promise.all([
        fetchWithAuth('/backup/mssql/instances', { orgIdOverride: orgId }),
        fetchWithAuth('/backup/mssql/chains', { orgIdOverride: orgId }),
        fetchWithAuth('/backup/mssql/discovery-targets', { orgIdOverride: orgId }),
      ]);

      if (replaced()) return undefined;

      if (instRes.ok) {
        const payload = await instRes.json();
        if (replaced()) return undefined;
        setInstances(Array.isArray(payload?.data) ? payload.data : []);
      }

      setInstancesRead(instRes.ok);

      const chainRead = chainRes.ok ? readMssqlChains(await chainRes.json()) : null;
      if (replaced()) return undefined;
      setChains((current) => chainRead ?? keepReadChains(current));

      if (deviceRes.ok) {
        const payload = await deviceRes.json();
        if (replaced()) return undefined;
        const data = asList(payload);
        const targets = Array.isArray(data) ? data as DeviceSummary[] : [];
        setDiscoveryTargets(targets);
        setDiscoveryDeviceId((current) => {
          if (current && targets.some((device) => device.id === current)) {
            return current;
          }
          return targets.find((device) => device.eligible)?.id ?? targets[0]?.id ?? '';
        });
      }

      const failures: string[] = [];
      if (!instRes.ok) failures.push(`${stableT('mssqlDashboard.partInstances')} (${instRes.status})`);
      if (!chainRead) failures.push(`${stableT('mssqlDashboard.partChains')} (${chainRes.status})`);
      if (!deviceRes.ok) failures.push(`${stableT('mssqlDashboard.partTargets')} (${deviceRes.status})`);
      if (failures.length > 0) {
        setError(stableT('mssqlDashboard.loadFailed', { parts: failures.join(', ') }));
      }
      return instRes.ok;
    } catch (err) {
      if (replaced()) return undefined;
      console.error('[MssqlDashboard] fetchData:', err);
      setChains(keepReadChains);
      setInstancesRead(false);
      setError(stableT('mssqlDashboard.loadFailed', { parts: stableT('mssqlDashboard.partInstances') }));
      return false;
    } finally {
      if (!replaced()) setLoading(false);
    }
  }, [orgId, stableT]);

  /** True when the instances were read. A read that a newer one replaced ends as that one does. */
  const fetchData = useCallback((): Promise<boolean> => {
    const id = latestRead.current.id + 1;
    const latest = { id, done: Promise.resolve(false) };
    latestRead.current = latest;
    latest.done = readLists(id).then((read) => read ?? latestRead.current.done);
    return latest.done;
  }, [readLists]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleDiscover = useCallback(async (deviceId: string) => {
    // Read at the press: a second press comes before the next render.
    if (discoveryInFlight.current) return;
    discoveryInFlight.current = true;
    // The device as it was at the press; the choice can change while it answers.
    const target = discoveryTargets.find((device) => device.id === deviceId);
    const notify = (tone: Notice['tone'], text: string) =>
      setDiscoveryNotice({ tone, text: target ? `${deviceName(target)}: ${text}` : text });
    try {
      setDiscoveringDeviceId(deviceId);
      setError(undefined);
      setDiscoveryNotice(undefined);
      const { data, discovery } = await runAction<DiscoveryResponse>({
        request: () => fetchWithAuth(`/backup/mssql/discover/${deviceId}`, {
          method: 'POST',
          orgIdOverride: orgId,
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        }),
        errorFallback: t('mssqlDashboard.discoveryFailed'),
        friendly: (code) => (code === 'command_timeout' ? t('mssqlDashboard.discoveryNoAnswer') : undefined),
        suppressErrorToast: isDiscoveryUnknown,
        parseSuccess: (body) => (body ?? {}) as DiscoveryResponse,
      });
      const outcome = discovery?.outcome ?? (Array.isArray(data) ? 'stored' : 'unreadable');
      const found = discovery?.found ?? (Array.isArray(data) ? data.length : 0);
      if (outcome === 'stored') await fetchData();
      if (outcome === 'unreadable') notify('error', t('mssqlDashboard.discoveryUnreadable'));
      else if (outcome === 'not_stored') notify('error', t('mssqlDashboard.discoveryNotStored'));
      else if (found === 0) notify('info', t('mssqlDashboard.discoveryNothingFound'));
      else notify('success', t('mssqlDashboard.discoveryFound', { count: found }));
    } catch (err) {
      if (err instanceof ActionError && isDiscoveryUnknown(err.status, err.code, err.body)) {
        const readAgain = await fetchData();
        notify('warning', readAgain ? t('mssqlDashboard.discoveryUnknown') : t('mssqlDashboard.discoveryUnknownUnread'));
      } else handleActionError(err, t('mssqlDashboard.discoveryFailed'));
    } finally {
      discoveryInFlight.current = false;
      setDiscoveringDeviceId(null);
    }
  }, [discoveryTargets, fetchData, orgId, t]);

  const filteredInstances = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) return instances;
    return instances.filter(
      (inst) =>
        inst.instanceName.toLowerCase().includes(normalizedQuery) ||
        inst.version?.toLowerCase().includes(normalizedQuery) ||
        inst.edition?.toLowerCase().includes(normalizedQuery)
    );
  }, [instances, query]);

  const eligibleDiscoveryTargets = useMemo(
    () => discoveryTargets.filter((device) => device.eligible),
    [discoveryTargets]
  );

  const singleEligibleDiscoveryTarget =
    eligibleDiscoveryTargets.length === 1 ? eligibleDiscoveryTargets[0] ?? null : null;
  // One device that can answer is shown without a choice; the button must then mean that one.
  const selectedDiscoveryTarget =
    singleEligibleDiscoveryTarget ?? discoveryTargets.find((device) => device.id === discoveryDeviceId) ?? null;
  const canDiscover = !!selectedDiscoveryTarget?.eligible && discoveringDeviceId === null;
  const discoverSelected = () => {
    if (selectedDiscoveryTarget) void handleDiscover(selectedDiscoveryTarget.id);
  };

  const emptyStateTitle = discoveryTargets.length === 0
    ? t('mssqlDashboard.noTargetsTitle')
    : t('mssqlDashboard.noInstancesTitle');

  const emptyStateDescription = discoveryTargets.length === 0
    ? t('mssqlDashboard.noTargetsHint')
    : singleEligibleDiscoveryTarget
      ? t('mssqlDashboard.noInstancesHintDevice', { device: deviceName(singleEligibleDiscoveryTarget) })
      : t('mssqlDashboard.noInstancesHint');

  const nameOfDevice = (instance: MssqlInstance): string =>
    instance.deviceName || t('bareMetalRecovery.subject.unnamedDevice', { id: instance.deviceId.slice(0, 8) });

  const handleBackupDb = async (instance: MssqlInstance, database: string) => {
    const key = backupKeyOf(instance.id, database);
    // Read at the press: a second press comes before the next render.
    if (backupsInFlight.current.has(key)) return;
    backupsInFlight.current.add(key);
    setBackingUp(new Set(backupsInFlight.current));
    const name = t('mssqlDashboard.backupName', { database, instance: instance.instanceName, device: nameOfDevice(instance) });
    // A start that was read already goes with the next press; what went wrong elsewhere stays.
    setBackupNotices((prev) => Object.fromEntries(Object.entries(prev).filter(([other, notice]) => other !== key && notice.tone !== 'success')));
    const notify = (tone: Notice['tone'], text: string, jobs?: Notice['jobs']) =>
      setBackupNotices((prev) => ({ ...prev, [key]: { tone, text, jobs } }));
    try {
      await runAction({
        request: () => fetchWithAuth('/backup/mssql/backup', {
          method: 'POST',
          orgIdOverride: orgId,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId: instance.deviceId,
            instance: instance.instanceName,
            database,
            backupType: 'full',
          }),
        }),
        errorFallback: t('mssqlDashboard.backupFailed'),
        friendly: (code) => (code === 'command_not_sent' ? t('mssqlDashboard.backupNotSent') : undefined),
        // Said in the page, where it stays.
        suppressErrorToast: () => true,
        parseSuccess: requireApiAnswer,
      });
      await fetchData();
      notify('success', t('mssqlDashboard.backupStarted', { name }));
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (err instanceof ActionError && isUnknownOutcome(err.status, err.code, err.body)) {
        const readAgain = await fetchData();
        const job = (err.body as { backupJobId?: unknown } | null | undefined)?.backupJobId;
        notify(
          'warning',
          readAgain ? t('mssqlDashboard.backupUnknown', { name }) : t('mssqlDashboard.backupUnknownUnread', { name }),
          { id: typeof job === 'string' && job !== '' ? job : null },
        );
      } else {
        const reason = err instanceof ActionError ? err.message : t('mssqlDashboard.backupFailed');
        notify('error', t('mssqlDashboard.backupRefused', { name, reason }));
      }
    } finally {
      backupsInFlight.current.delete(key);
      setBackingUp(new Set(backupsInFlight.current));
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedInstanceId(expandedInstanceId === id ? '' : id);
  };

  const closeInstance = useCallback(() => setExpandedInstanceId(''), [setExpandedInstanceId]);
  const [linkNotFound, dismissLinkNotFound] = useLinkNotFound({
    id: expandedInstanceId,
    found: instances.some((instance) => instance.id === expandedInstanceId),
    listed: instancesRead && !loading,
    clear: closeInstance,
  });
  const linkNotice = linkNotFound && (
    <LinkNotFound text={t('mssqlDashboard.linkedInstanceNotFound')} onClose={dismissLinkNotFound} testId="mssql-linked-instance-not-found" />
  );

  const discoveryResult = discoveryNotice && (
    <div
      role="status"
      data-testid="mssql-discovery-result"
      data-tone={discoveryNotice.tone}
      className={cn('rounded-md border px-3 py-2 text-sm', NOTICE_CLASS[discoveryNotice.tone])}
    >
      {discoveryNotice.text}
    </div>
  );
  const backupResults = Object.entries(backupNotices).map(([key, notice]) => (
    <div
      key={key}
      role="status"
      data-testid="mssql-backup-result"
      data-tone={notice.tone}
      className={cn('rounded-md border px-3 py-2 text-sm', NOTICE_CLASS[notice.tone])}
    >
      {notice.text}
      {notice.jobs && (
        <>
          {' '}
          {notice.jobs.id && `${t('mssqlDashboard.backupJobNamed', { job: notice.jobs.id })} `}
          <HashLink
            // With `job` the list opens that job (BackupJobList).
            hash={notice.jobs.id ? `overview&job=${encodeURIComponent(notice.jobs.id)}` : 'overview'}
            onClick={(event) => {
              // A click that opens a new tab or window leaves this page as it is.
              if (!(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) onSeeJobs?.();
            }}
            className="font-medium underline underline-offset-4">
            {t('mssqlDashboard.viewBackupJobs')}
          </HashLink>
        </>
      )}
    </div>
  ));
  const chainList = chains && <MssqlBackupChains read={chains} />;
  // Chains outlive the instances: a page without instances shows them, but does not add "no chain yet".
  const chainsWithoutInstances = !!chains?.chains.length && <div className="mt-6 w-full">{chainList}</div>;

  // Only the first read has nothing to show; a later one keeps the page.
  if (loading && instances.length === 0 && !discoveringDeviceId) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('mssqlDashboard.loadingSqlServerInstances')}</p>
        </div>
      </div>
    );
  }

  if (error && instances.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        {linkNotice && <div className="mt-4">{linkNotice}</div>}
        {discoveryResult && <div className="mt-4 text-left">{discoveryResult}</div>}
        {backupResults.length > 0 && <div className="mt-4 space-y-2 text-left">{backupResults}</div>}
        <button
          type="button"
          onClick={fetchData}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('mssqlDashboard.tryAgain')} </button>
        {chainsWithoutInstances}
      </div>
    );
  }

  // Empty state
  if (!error && instances.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        <Database className="h-12 w-12 text-muted-foreground/40" />
        <h3 className="mt-4 text-base font-semibold text-foreground">{emptyStateTitle}</h3>
        {canExecute && (
          <p className="mt-1 text-sm text-muted-foreground">
            {emptyStateDescription}
          </p>
        )}
        {linkNotice && <div className="mt-4 max-w-lg">{linkNotice}</div>}
        {discoveryResult && <div className="mt-4 max-w-lg">{discoveryResult}</div>}
        {backupResults.length > 0 && <div className="mt-4 max-w-lg space-y-2">{backupResults}</div>}
        {canExecute && discoveryTargets.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {singleEligibleDiscoveryTarget ? (
              <div className="min-w-64 rounded-md border bg-background px-3 py-2 text-left text-sm">
                <div className="font-medium text-foreground">
                  {singleEligibleDiscoveryTarget.displayName ?? singleEligibleDiscoveryTarget.hostname ?? singleEligibleDiscoveryTarget.id}
                </div>
                <div className="text-xs text-muted-foreground">{t('mssqlDashboard.protectedWindowsDevice')}</div>
              </div>
            ) : (
              <select
                className="min-w-64 rounded-md border bg-background px-3 py-2 text-sm"
                value={discoveryDeviceId}
                onChange={(event) => setDiscoveryDeviceId(event.target.value)}
              >
                <option value="">{t('mssqlDashboard.selectAProtectedWindowsDevice')}</option>
                {discoveryTargets.map((device) => (
                  <option key={device.id} value={device.id}>
                    {device.eligible ? deviceName(device) : t('mssqlDashboard.offlineOption', { name: deviceName(device) })}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={discoverSelected}
              disabled={!canDiscover}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {discoveringDeviceId ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {t('mssqlDashboard.runDiscovery')} </button>
          </div>
        )}
        {canExecute && discoveryTargets.length > 0 && !eligibleDiscoveryTargets.length && (
          <p className="mt-3 text-xs text-muted-foreground">
            {t('mssqlDashboard.aProtectedTargetExistsButDiscoveryRequiresThe')} </p>
        )}
        {chainsWithoutInstances}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <MaturityBadge feature="backup_mssql" variant="banner" disclaimer={t('mssqlDashboard.earlyAccess')} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-foreground">{t('mssqlDashboard.sqlServerBackup')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('mssqlDashboard.manageMssqlInstancesDatabasesAndBackupChains')} </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canExecute && <>
          {discoveryTargets.length === 0 ? (
            <div className="rounded-md border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
              {t('mssqlDashboard.noProtectedDevices')}
            </div>
          ) : singleEligibleDiscoveryTarget ? (
            <div className="rounded-md border bg-muted/30 px-3 py-1.5 text-xs">{deviceName(singleEligibleDiscoveryTarget)}</div>
          ) : (
            <select
              aria-label={t('mssqlDashboard.deviceToDiscover')}
              className="h-9 min-w-56 rounded-md border bg-background px-3 text-xs"
              value={discoveryDeviceId}
              onChange={(event) => setDiscoveryDeviceId(event.target.value)}
            >
              <option value="">{t('mssqlDashboard.selectAProtectedWindowsDevice')}</option>
              {discoveryTargets.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.eligible ? deviceName(device) : t('mssqlDashboard.offlineOption', { name: deviceName(device) })}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={discoverSelected}
            disabled={!canDiscover}
            className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
          >
            {discoveringDeviceId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
            {t('mssqlDashboard.discoverInstances')} </button>
          </>}
          <button
            type="button"
            onClick={fetchData}
            className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('mssqlDashboard.refresh')} </button>
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {error}
        </div>
      )}
      {linkNotice}
      {discoveryResult}
      {backupResults}

      {/* Search */}
      <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
        <Search className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        <label htmlFor="mssql-search" className="sr-only">{t('mssqlDashboard.searchInstances')}</label>
        <input
          id="mssql-search"
          className="w-full bg-transparent text-sm outline-hidden"
          placeholder={t('mssqlDashboard.searchByInstanceNameVersionOrEdition')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {/* Instance Table */}
      <div className="overflow-x-auto rounded-lg border bg-card shadow-xs">
        <table className="w-full text-sm">
          <thead className="bg-muted/40 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-4 py-3 w-8" />
              <th className="px-4 py-3">{t('mssqlDashboard.instance')}</th>
              <th className="px-4 py-3">{t('mssqlDashboard.version')}</th>
              <th className="px-4 py-3">{t('mssqlDashboard.edition')}</th>
              <th className="px-4 py-3">{t('mssqlDashboard.port')}</th>
              <th className="px-4 py-3">{t('mssqlDashboard.status')}</th>
              <th className="px-4 py-3">{t('mssqlDashboard.databases')}</th>
              {canExecute && <th className="px-4 py-3 text-right">{t('mssqlDashboard.actions')}</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {filteredInstances.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t('mssqlDashboard.noInstancesMatchYourSearch')} </td>
              </tr>
            ) : (
              filteredInstances.map((inst) => {
                const statusNorm = normalizeInstanceStatus(inst.status);
                const cfg = instanceStatusConfig[statusNorm];
                const isExpanded = expandedInstanceId === inst.id;
                return (
                  <InstanceRow
                    key={inst.id}
                    instance={inst}
                    device={nameOfDevice(inst)}
                    statusConfig={cfg}
                    isExpanded={isExpanded}
                    onToggle={() => toggleExpand(inst.id)}
                    onDiscover={() => handleDiscover(inst.deviceId)}
                    discoverDisabled={discoveringDeviceId !== null}
                    discovering={discoveringDeviceId === inst.deviceId}
                    onBackupDb={(dbName) => handleBackupDb(inst, dbName)}
                    backingUp={backingUp}
                    canExecute={canExecute}
                  />
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {chainList}
    </div>
  );
}

// ── Instance Row Sub-component ────────────────────────────────────

type InstanceRowProps = {
  instance: MssqlInstance;
  /** The name of its device. */
  device: string;
  statusConfig: { labelKey: string; className: string };
  isExpanded: boolean;
  onToggle: () => void;
  onDiscover: () => void;
  discovering: boolean;
  /** One discovery runs at a time, for whichever device. */
  discoverDisabled: boolean;
  onBackupDb: (dbName: string) => void;
  /** The databases (`backupKeyOf`) whose Backup Now runs. */
  backingUp: ReadonlySet<string>;
  /** The person may discover and back up. */
  canExecute: boolean;
};

function InstanceRow({
  instance,
  device,
  statusConfig: cfg,
  isExpanded,
  onToggle,
  onDiscover,
  discovering,
  discoverDisabled,
  onBackupDb,
  backingUp,
  canExecute,
}: InstanceRowProps) {
  const { t } = useTranslation(['backup', 'common']);
  return (
    <>
      <tr className="text-sm text-foreground">
        <td className="px-4 py-3">
          <button
            type="button"
            onClick={onToggle}
            className="text-muted-foreground hover:text-foreground"
            aria-expanded={isExpanded}
            aria-label={t('mssqlDashboard.showDatabases', { name: instance.instanceName })}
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
            <Server className="h-4 w-4 text-muted-foreground" />
            {instance.instanceName}
          </div>
          <div className="pl-6 text-xs font-normal">
            <EntityLink kind="device" id={instance.deviceId} name={device} />
          </div>
        </td>
        <td className="px-4 py-3 text-muted-foreground">{instance.version ?? '--'}</td>
        <td className="px-4 py-3 text-muted-foreground">{instance.edition ?? '--'}</td>
        <td className="px-4 py-3 text-muted-foreground">{instance.port || <MissingValue reason="unknown" />}</td>
        <td className="px-4 py-3">
          <span
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium',
              cfg.className
            )}
          >
            {t(/* i18n-dynamic */ cfg.labelKey)}
          </span>
        </td>
        <td className="px-4 py-3 text-muted-foreground">{instance.databases.length}</td>
        {canExecute && <td className="px-4 py-3">
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onDiscover}
              disabled={discoverDisabled}
              className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent disabled:opacity-50"
            >
              {discovering ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              {t('mssqlDashboard.discover')} </button>
          </div>
        </td>}
      </tr>
      {isExpanded && instance.databases.length > 0 && (
        <tr>
          <td colSpan={8} className="bg-muted/20 px-8 py-3">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="pb-2 pr-4 font-medium">{t('mssqlDashboard.database')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('mssqlDashboard.recoveryModel')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('mssqlDashboard.size')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('mssqlDashboard.tde')}</th>
                  {canExecute && <th className="pb-2 text-right font-medium">{t('mssqlDashboard.actions')}</th>}
                </tr>
              </thead>
              <tbody>
                {instance.databases.map((db) => {
                  const busy = backingUp.has(backupKeyOf(instance.id, db.name));
                  return (
                    <tr key={db.name} className="border-b last:border-0">
                      <td className="py-2 pr-4 font-medium text-foreground">
                        <div className="flex items-center gap-2">
                          <Database className="h-3.5 w-3.5 text-muted-foreground" />
                          {db.name}
                        </div>
                      </td>
                      <td className="py-2 pr-4 text-muted-foreground capitalize">{db.recoveryModel}</td>
                      <td className="py-2 pr-4 text-muted-foreground">
                        {db.sizeMb != null ? `${db.sizeMb} MB` : '--'}
                      </td>
                      <td className="py-2 pr-4">
                        {db.tdeEnabled ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success-ink">
                            <ShieldCheck className="h-3 w-3" />
                            {t('mssqlDashboard.enabled')} </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t('mssqlDashboard.off')}</span>
                        )}
                      </td>
                      {canExecute && <td className="py-2 text-right">
                        <button
                          type="button"
                          onClick={() => onBackupDb(db.name)}
                          disabled={busy}
                          className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium text-primary hover:bg-primary/10 disabled:opacity-50"
                        >
                          {busy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Play className="h-3.5 w-3.5" />
                          )}
                          {t('mssqlDashboard.backupNow')} </button>
                      </td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </td>
        </tr>
      )}
    </>
  );
}
