import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  Database,
  Loader2,
  RefreshCw,
  Search,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import MssqlInstanceDrawer from './MssqlInstanceDrawer';
import MssqlInstanceList from './MssqlInstanceList';
import { backupKeyOf, isBackupOf, nameOfDevice, type MssqlInstance, type MssqlNotice } from './mssqlInstances';
import { watchBackupJob } from './mssqlBackupWatch';
import { saidOnlyWhile, startedInOrg } from './orgOfAction';
import { useDiscoveryFocus } from './useDiscoveryFocus';
import { useInstanceAddress } from './useInstanceAddress';
import MssqlBackupChains, { readMssqlChains, type MssqlChainsRead } from './MssqlBackupChains';
import { DeviceNameLink } from './DeviceNameLink';
import HashLink from '../shared/HashLink';
import { usePermissions } from '@/lib/permissions';
import { LinkNotFound, useLinkNotFound } from './LinkNotFound';
import MaturityBadge from '../shared/MaturityBadge';
import { useTranslation } from 'react-i18next';
import { useStableT } from '@/lib/i18n/useStableT';
import { asList } from '@/lib/asList';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import '../../lib/i18n';

// ── Types ──────────────────────────────────────────────────────────

type DeviceSummary = {
  id: string;
  hostname?: string | null;
  displayName?: string | null;
  osType?: string | null;
  status?: string | null;
  eligible?: boolean;
};

/** What POST /backup/mssql/discover says became of the result. */
type DiscoveryResponse = {
  data?: unknown;
  discovery?: { outcome: 'stored' | 'not_stored' | 'unreadable'; found?: number };
};

const NOTICE_CLASS: Record<MssqlNotice['tone'], string> = {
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

const deviceName = (device: DeviceSummary) => device.displayName ?? device.hostname ?? device.id;

// ── Component ─────────────────────────────────────────────────────

interface MssqlDashboardProps {
  /** The organization the page shows: every request goes to it, also when the choice at the top changes meanwhile. */
  orgId?: string;
  /** The way to the backup jobs was taken; what the page around this one read before is old. */
  onSeeJobs?: () => void;
}

/** Around all states of the page, so that the focus can be brought to a place in the one that is shown. */
export default function MssqlDashboard(props: MssqlDashboardProps) {
  const root = useRef<HTMLDivElement>(null);
  return <div ref={root}><MssqlPage {...props} root={root} /></div>;
}

function MssqlPage({ orgId, onSeeJobs, root }: MssqlDashboardProps & { root: RefObject<HTMLDivElement | null> }) {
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
  const [discoveryNotice, setDiscoveryNotice] = useState<MssqlNotice>();
  /** How the last Backup Now of each database ended. A read of the lists or a discovery does not take it away. */
  const [backupNotices, setBackupNotices] = useState<Record<string, MssqlNotice>>({});
  const { openId: openInstanceId, open: openDatabasesOf, close: closeInstance } = useInstanceAddress();
  const [discoveringDeviceId, setDiscoveringDeviceId] = useState<string | null>(null);
  const [backingUp, setBackingUp] = useState<ReadonlySet<string>>(new Set());
  const backupsInFlight = useRef(new Set<string>());
  /** The stop of each backup job that is read until it has ended. */
  const watches = useRef(new Map<string, () => void>());
  /** The page was left: a backup that is answered now is not watched any more. */
  const left = useRef(false);
  useEffect(() => {
    const running = watches.current;
    left.current = false;
    return () => {
      left.current = true;
      running.forEach((stop) => stop());
      running.clear();
    };
  }, []);
  const [discoveryDeviceId, setDiscoveryDeviceId] = useState('');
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
    const stays = startedInOrg();
    // The device as it was at the press; the choice can change while it answers.
    const target = discoveryTargets.find((device) => device.id === deviceId);
    const notify = (tone: MssqlNotice['tone'], text: string) =>
      setDiscoveryNotice({ tone, text: target ? `${deviceName(target)}: ${text}` : text });
    try {
      setDiscoveringDeviceId(deviceId);
      setError(undefined);
      setDiscoveryNotice(undefined);
      const { data, discovery } = await runAction<DiscoveryResponse>(saidOnlyWhile(stays, {
        request: () => fetchWithAuth(`/backup/mssql/discover/${deviceId}`, {
          method: 'POST',
          orgIdOverride: orgId,
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        }),
        errorFallback: t('mssqlDashboard.discoveryFailed'),
        friendly: (code) => (code === 'command_timeout' ? t('mssqlDashboard.discoveryNoAnswer') : undefined),
        suppressErrorToast: isDiscoveryUnknown,
        parseSuccess: (body) => (body ?? {}) as DiscoveryResponse,
      }));
      if (!stays()) return;
      const outcome = discovery?.outcome ?? (Array.isArray(data) ? 'stored' : 'unreadable');
      const found = discovery?.found ?? (Array.isArray(data) ? data.length : 0);
      if (outcome === 'stored') await fetchData();
      if (outcome === 'unreadable') notify('error', t('mssqlDashboard.discoveryUnreadable'));
      else if (outcome === 'not_stored') notify('error', t('mssqlDashboard.discoveryNotStored'));
      else if (found === 0) notify('info', t('mssqlDashboard.discoveryNothingFound'));
      else notify('success', t('mssqlDashboard.discoveryFound', { count: found }));
    } catch (err) {
      if (!stays()) return;
      if (err instanceof ActionError && isDiscoveryUnknown(err.status, err.code, err.body)) {
        const readAgain = await fetchData();
        notify('warning', readAgain ? t('mssqlDashboard.discoveryUnknown') : t('mssqlDashboard.discoveryUnknownUnread'));
      } else handleActionError(err, t('mssqlDashboard.discoveryFailed'));
    } finally {
      discoveryInFlight.current = false;
      setDiscoveringDeviceId(null);
    }
  }, [discoveryTargets, fetchData, orgId, t]);

  const eligibleDiscoveryTargets = useMemo(
    () => discoveryTargets.filter((device) => device.eligible),
    [discoveryTargets]
  );

  const singleEligibleDiscoveryTarget =
    eligibleDiscoveryTargets.length === 1 ? eligibleDiscoveryTargets[0] ?? null : null;
  // One device that can answer is shown without a choice; the button must then mean that one.
  const selectedDiscoveryTarget =
    singleEligibleDiscoveryTarget ?? discoveryTargets.find((device) => device.id === discoveryDeviceId) ?? null;
  const discovering = discoveringDeviceId !== null;
  // Off for want of a device. While one is asked the button stays, and `handleDiscover` sends nothing again.
  const cannotDiscover = !discovering && !selectedDiscoveryTarget?.eligible;
  useDiscoveryFocus(root, discovering);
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

  const handleBackupDb = async (instance: MssqlInstance, database: string) => {
    const key = backupKeyOf(instance.id, database);
    // Read at the press: a second press comes before the next render.
    if (backupsInFlight.current.has(key)) return;
    backupsInFlight.current.add(key);
    setBackingUp(new Set(backupsInFlight.current));
    const name = t('mssqlDashboard.backupName', { database, instance: instance.instanceName, device: nameOfDevice(instance, t) });
    // A start that was read already goes with the next press; what went wrong elsewhere stays.
    setBackupNotices((prev) => Object.fromEntries(Object.entries(prev).filter(([other, notice]) => other !== key && notice.tone !== 'success')));
    const notify = (tone: MssqlNotice['tone'], text: string, jobs?: MssqlNotice['jobs']) =>
      setBackupNotices((prev) => ({ ...prev, [key]: { tone, text, jobs } }));
    const release = () => {
      watches.current.delete(key);
      backupsInFlight.current.delete(key);
      setBackingUp(new Set(backupsInFlight.current));
    };
    /** Keeps the mark until the job has ended. `started`: the device said so; without that, only the job may know. */
    let reported = false;
    const watch = (jobId: string, started: boolean) => {
      watches.current.set(key, watchBackupJob(jobId, orgId, (result) => {
        if (result.kind === 'notReadable') {
          // The start is known and the end cannot be: it counts as running while the page is open.
          if (started) notify('info', t('mssqlDashboard.backupRunsUnread', { name }), { id: jobId });
          else release();
          return;
        }
        release();
        reported = true;
        if (result.kind === 'unknown') {
          notify('warning', t('mssqlDashboard.backupStateUnknown', { name }), { id: jobId });
          return;
        }
        if (result.status === 'completed') notify('success', t('mssqlDashboard.backupFinished', { name }));
        else {
          const status = t(/* i18n-dynamic */ `recordStatus.${result.status}`, { defaultValue: t('recordStatus.unknown') });
          notify(result.status === 'failed' ? 'error' : 'warning', t('mssqlDashboard.backupEnded', { name, status }), { id: jobId });
        }
        void fetchData();
      }));
    };
    const jobIdOf = (body: unknown): string | null => {
      const id = (body as { backupJobId?: unknown } | null | undefined)?.backupJobId;
      return typeof id === 'string' && id !== '' ? id : null;
    };
    let accepted = false;
    try {
      const answer = await runAction<{ data?: { queued?: unknown } }>({
        request: async () => {
          const response = await fetchWithAuth('/backup/mssql/backup', {
            method: 'POST',
            orgIdOverride: orgId,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              deviceId: instance.deviceId,
              instance: instance.instanceName,
              database,
              backupType: 'full',
            }),
          });
          // 202: the device took it on, and it still runs. 200: it has ended.
          accepted = response.status === 202;
          return response;
        },
        errorFallback: t('mssqlDashboard.backupFailed'),
        friendly: (code) => (code === 'command_not_sent' ? t('mssqlDashboard.backupNotSent') : undefined),
        // Said in the page, where it stays.
        suppressErrorToast: () => true,
        parseSuccess: (body) => requireApiAnswer(body) as { data?: { queued?: unknown } },
      });
      if (left.current) return;
      if (!accepted) {
        release();
        await fetchData();
        notify('success', t('mssqlDashboard.backupFinished', { name }));
        return;
      }
      const job = jobIdOf(answer.data);
      if (job === null) {
        release();
        notify('warning', t('mssqlDashboard.backupStateUnknown', { name }), { id: null });
        return;
      }
      notify('info', answer.data?.queued === true ? t('mssqlDashboard.backupQueued', { name }) : t('mssqlDashboard.backupStarted', { name }), { id: job });
      watch(job, true);
    } catch (err) {
      if (left.current) return;
      if (err instanceof ActionError && isUnknownOutcome(err.status, err.code, err.body)) {
        const job = jobIdOf(err.body);
        if (job === null) release();
        else watch(job, false);
        const readAgain = await fetchData();
        // The job may have ended while the list was read: that says more.
        if (reported) return;
        notify(
          'warning',
          readAgain ? t('mssqlDashboard.backupUnknown', { name }) : t('mssqlDashboard.backupUnknownUnread', { name }),
          { id: job },
        );
        return;
      }
      release();
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      const reason = err instanceof ActionError ? err.message : t('mssqlDashboard.backupFailed');
      notify('error', t('mssqlDashboard.backupRefused', { name, reason }));
    }
  };

  const openInstance = instances.find((instance) => instance.id === openInstanceId);
  const [linkNotFound, dismissLinkNotFound] = useLinkNotFound({
    id: openInstanceId,
    found: !!openInstance,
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
  /** On the page, and for the open instance in its drawer: the page lies behind that. */
  const backupResultsOf = (shown: (key: string) => boolean) => Object.entries(backupNotices).filter(([key]) => shown(key)).map(([key, notice]) => (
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
  const ofOpenInstance = isBackupOf(openInstance?.id ?? '');
  const backupResults = backupResultsOf((key) => !openInstance || !ofOpenInstance(key));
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
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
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
          <div className="mt-4 flex max-w-full flex-wrap items-center justify-center gap-2">
            {singleEligibleDiscoveryTarget ? (
              <div className="min-w-64 rounded-md border bg-background px-3 py-2 text-left text-sm">
                <div className="font-medium text-foreground">
                  <DeviceNameLink id={singleEligibleDiscoveryTarget.id} name={deviceName(singleEligibleDiscoveryTarget)} />
                </div>
                <div className="text-xs text-muted-foreground">{t('mssqlDashboard.protectedWindowsDevice')}</div>
              </div>
            ) : (
              <select
                aria-label={t('mssqlDashboard.deviceToDiscover')}
                className="min-w-64 max-w-full rounded-md border bg-background px-3 py-2 text-sm"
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
              disabled={cannotDiscover}
              aria-disabled={discovering || undefined}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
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
        <div className="flex max-w-full flex-wrap items-center gap-2">
          {canExecute && <>
          {discoveryTargets.length === 0 ? (
            <div className="rounded-md border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
              {t('mssqlDashboard.noProtectedDevices')}
            </div>
          ) : singleEligibleDiscoveryTarget ? (
            <div className="rounded-md border bg-muted/30 px-3 py-1.5 text-xs">
              <DeviceNameLink id={singleEligibleDiscoveryTarget.id} name={deviceName(singleEligibleDiscoveryTarget)} />
            </div>
          ) : (
            <select
              aria-label={t('mssqlDashboard.deviceToDiscover')}
              className="h-9 min-w-56 max-w-full rounded-md border bg-background px-3 text-xs"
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
            disabled={cannotDiscover}
            aria-disabled={discovering || undefined}
            className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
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

      <MssqlInstanceList
        instances={instances}
        backingUp={backingUp}
        discovering={discovering}
        onOpen={openDatabasesOf}
        onDiscover={(deviceId) => void handleDiscover(deviceId)}
      />

      {chainList}

      <MssqlInstanceDrawer
        instance={openInstance}
        backingUp={backingUp}
        results={openInstance && backupResultsOf(ofOpenInstance)}
        onBackup={handleBackupDb}
        onClose={closeInstance}
      />
    </div>
  );
}
