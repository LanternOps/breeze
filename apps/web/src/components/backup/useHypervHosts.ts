import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import {
  applyDiscovery,
  beginVmAction,
  type DiscoveredVm,
  dropVmAction,
  endVmActionRefresh,
  getServerUnanswered,
  getUnanswered,
  nextMoment,
  onUnansweredCleared,
  setHostStale,
  settleVmAction,
  subscribeUnanswered,
  unansweredGeneration,
  type VmActionKey,
  type VmActionRequest,
} from '@/lib/unansweredActions';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import '../../lib/i18n';

// Longer than the API waits for the host (60 and 120 seconds). The default of
// fetchWithAuth is shorter, and would give up on an action that is going well.
const HOST_TIMEOUT_MS = 75_000;
const CHECKPOINT_TIMEOUT_MS = 135_000;
/** On top of these: signing in again before the request. After that nobody waits for the answer. */
const RUNNING_MARGIN_MS = 30_000;

/** `not_shown`: the host answered, but the list could not be read, so the table is still the old one. */
export type DiscoveryResult = 'done' | 'unreadable' | 'not_shown';

type HostQueue = { running: Promise<DiscoveryResult>; next?: Promise<DiscoveryResult> };

// Outside the hook: a discovery goes on, and counts, when its page is gone.
const queues = new Map<string, HostQueue>();
/** Reads the list on screen, per organization; false when that failed. */
const readers = new Map<string, () => Promise<boolean>>();
let refreshing: readonly string[] = [];
const refreshingListeners = new Set<() => void>();
const NONE: readonly string[] = [];

function setRefreshing(next: readonly string[]): void {
  refreshing = next;
  for (const listener of [...refreshingListeners]) listener();
}
onUnansweredCleared(() => {
  queues.clear();
  setRefreshing(NONE);
});
const subscribeRefreshing = (listener: () => void) => {
  refreshingListeners.add(listener);
  return () => { refreshingListeners.delete(listener); };
};

const hostKey = (orgId: string, deviceId: string) => `${orgId}/${deviceId}`;

/**
 * The discoveries and VM actions of one organization's Hyper-V hosts. They live
 * outside the page (lib/unansweredActions.ts), which goes away when the user
 * opens another tab or page or changes the organization.
 */
export function useHypervHosts(orgId: string) {
  const { t } = useTranslation('backup');
  const state = useSyncExternalStore(subscribeUnanswered, getUnanswered, getServerUnanswered);
  const refreshingAll = useSyncExternalStore(subscribeRefreshing, () => refreshing, () => NONE);

  const connect = useCallback((read: () => Promise<boolean>) => {
    readers.set(orgId, read);
    return () => { if (readers.get(orgId) === read) readers.delete(orgId); };
  }, [orgId]);

  const runDiscovery = useCallback(async (deviceId: string): Promise<DiscoveryResult> => {
    // Without a table there is nothing old on screen, and the next one reads the list when it opens.
    const loadData = async () => readers.get(orgId)?.() ?? true;
    const key = hostKey(orgId, deviceId);
    const askedAt = nextMoment();
    setRefreshing([...refreshing, key]);
    try {
      let vms: DiscoveredVm[] | null = null;
      try {
        const result = await runAction<{ vms?: unknown; discovery?: { outcome?: string } } | null>({
          request: () => fetchWithAuth(`/backup/hyperv/discover/${deviceId}`, {
            method: 'POST',
            orgIdOverride: orgId,
            signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
          }),
          errorFallback: t('hypervDashboard.discoveryFailed'),
          // Several callers can wait for this one; each reports it in its own way.
          suppressErrorToast: () => true,
          friendly: (code) => (code === 'command_timeout' ? t('hypervDashboard.discoveryNoAnswer') : undefined),
        });
        if (Array.isArray(result?.vms) && result?.discovery?.outcome !== 'unreadable') vms = result.vms as DiscoveredVm[];
      } catch (err) {
        if (!(err instanceof ActionError && err.status === 401)) await loadData();
        throw err;
      }
      const shown = await loadData();
      if (vms && shown) {
        setHostStale(orgId, deviceId, false);
        applyDiscovery(orgId, deviceId, askedAt, vms);
      }
      if (!vms) return 'unreadable';
      return shown ? 'done' : 'not_shown';
    } finally {
      const index = refreshing.indexOf(key);
      if (index >= 0) setRefreshing(refreshing.filter((_, i) => i !== index));
    }
  }, [orgId, t]);

  /**
   * Asks a host for its VMs: one discovery per host at a time. One that already
   * runs may have read the VMs before the caller's action, so the caller waits
   * for the next one, which everybody who asks meanwhile shares.
   */
  const discover = useCallback((deviceId: string): Promise<DiscoveryResult> => {
    const key = hostKey(orgId, deviceId);
    const start = (): Promise<DiscoveryResult> => {
      const queue: HostQueue = { running: runDiscovery(deviceId) };
      queues.set(key, queue);
      const done = () => {
        if (!queue.next && queues.get(key) === queue) queues.delete(key);
      };
      queue.running.then(done, done);
      return queue.running;
    };
    const queue = queues.get(key);
    if (!queue) return start();
    queue.next ??= queue.running.then(() => undefined, () => undefined)
      // Signed out meanwhile: nobody waits for it any more.
      .then(() => (queues.get(key) === queue ? start() : 'unreadable'));
    return queue.next;
  }, [orgId, runDiscovery]);

  // Only a discovery writes the stored state, so an action is followed by one.
  const refreshHost = useCallback(async (deviceId: string): Promise<void> => {
    const generation = unansweredGeneration();
    let done = false;
    try {
      done = (await discover(deviceId)) === 'done';
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      console.warn('[useHypervHosts] state not refreshed after an action:', err);
    }
    // Signed out meanwhile: this belongs to nobody any more.
    if (!done && generation === unansweredGeneration()) setHostStale(orgId, deviceId, true);
  }, [discover, orgId]);

  /** `onDone` runs only when the action was carried out. */
  const sendAction = useCallback(async (request: VmActionRequest, onDone?: () => void): Promise<void> => {
    const { vmId, deviceId, vmName, hostName, key, checkpointName } = request;
    const vm = hostName ? t('hypervVMActions.vmOnHost', { vm: vmName, host: hostName }) : vmName;
    const checkpointAction = key.startsWith('checkpoint-') ? key.slice('checkpoint-'.length) : null;
    const timeoutMs = checkpointAction ? CHECKPOINT_TIMEOUT_MS : HOST_TIMEOUT_MS;
    // The checkpoints on screen are older than an action on this host: one that turns up later is not proven new.
    const isStale = getUnanswered().staleHosts.some((host) => host.orgId === orgId && host.deviceId === deviceId);
    const at = beginVmAction(orgId, isStale ? { ...request, knownCheckpointIds: undefined } : request, timeoutMs + RUNNING_MARGIN_MS);
    if (at === null) return;
    const [path, body] = checkpointAction
      ? [`/backup/hyperv/checkpoints/${deviceId}/${vmId}`, { action: checkpointAction, checkpointName }]
      : [`/backup/hyperv/vm-state/${deviceId}/${vmId}`, { state: key }];
    try {
      await runAction({
        request: () => fetchWithAuth(path, {
          method: 'POST',
          body: JSON.stringify(body),
          orgIdOverride: orgId,
          signal: AbortSignal.timeout(timeoutMs),
        }),
        errorFallback: t('hypervVMActions.actionFailed', { vm }),
        successMessage: t('hypervVMActions.actionDone', { vm }),
        parseSuccess: requireApiAnswer,
        suppressErrorToast: isUnknownOutcome,
      });
    } catch (err) {
      if (!(err instanceof ActionError && isUnknownOutcome(err.status, err.code, err.body))) {
        dropVmAction(at);
        handleActionError(err, t('hypervVMActions.actionFailed', { vm }));
        return;
      }
      if (!settleVmAction(at, 'unknown')) return;
      showToast({ type: 'error', message: t('hypervVMActions.actionNoAnswer', { vm }) });
      await refreshHost(deviceId);
      endVmActionRefresh(at);
      return;
    }
    if (!settleVmAction(at, 'done')) return;
    onDone?.();
    await refreshHost(deviceId);
    endVmActionRefresh(at);
  }, [orgId, refreshHost, t]);

  // Only this organization's.
  const view = useMemo(() => {
    const actions = state.actions.filter((action) => action.orgId === orgId);
    const waiting = actions.filter((action) => action.status === 'running' || action.refreshing);
    return {
      pending: Object.fromEntries(waiting.map((action) => [action.vmId, action.key])) as Record<string, VmActionKey | undefined>,
      unknown: actions.filter((action) => action.status === 'unknown'),
      staleHosts: state.staleHosts.filter((host) => host.orgId === orgId).map((host) => host.deviceId),
    };
  }, [orgId, state]);
  const refreshingHosts = useMemo(
    () => refreshingAll.filter((key) => key.startsWith(hostKey(orgId, ''))).map((key) => key.slice(hostKey(orgId, '').length)),
    [orgId, refreshingAll],
  );

  return { connect, discover, refreshHost, sendAction, refreshingHosts, ...view };
}
