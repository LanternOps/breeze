import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import '../../lib/i18n';

export type PowerAction = 'start' | 'stop' | 'force_stop' | 'pause' | 'resume' | 'save';
export type CheckpointAction = 'create' | 'delete' | 'apply';
export type VmActionKey = PowerAction | `checkpoint-${CheckpointAction}`;

export type VmActionRequest = {
  vmId: string;
  deviceId: string;
  vmName: string;
  key: VmActionKey;
  /** Checkpoint actions only. */
  checkpointName?: string;
};

/** An action whose answer never came: it may have run, may still run, or may never have started. */
export type UnknownOutcome = VmActionRequest & { at: number };

/** Statuses a gateway in front of the API answers with (and 0: the connection was lost). */
const GATEWAY_STATUSES = new Set([0, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527]);

/**
 * True when the answer does not say whether the action ran: the host stayed
 * silent, or what came back is not from the API. "It failed, try again" would
 * then make the user run it twice.
 */
export function isUnknownOutcome(status: number, code: string | undefined, body: unknown): boolean {
  if (code) return code === 'command_timeout';
  if (GATEWAY_STATUSES.has(status)) return true;
  const isOurs = typeof body === 'object' && body !== null;
  return !isOurs && (status >= 500 || (status >= 200 && status < 300));
}

// Longer than the API waits for the host (60 and 120 seconds). The default of
// fetchWithAuth is shorter, and would give up on an action that is going well.
const HOST_TIMEOUT_MS = 75_000;
const CHECKPOINT_TIMEOUT_MS = 135_000;

/** `not_shown`: the host answered, but the list could not be read, so the table is still the old one. */
export type DiscoveryResult = 'done' | 'unreadable' | 'not_shown';

type HostQueue = { running: Promise<DiscoveryResult>; next?: Promise<DiscoveryResult> };

/**
 * The discoveries and VM actions of the Hyper-V page. They are kept here, by
 * host and by VM, and not in the table row, which goes away when it is closed or
 * the list is read again. The Backup page holds them, so that they also outlive the
 * Hyper-V tab.
 */
export function useHypervHosts() {
  const { t } = useTranslation('backup');
  // Reads the list on screen; false when that failed. Without a table there is
  // nothing old on screen, and the next one reads the list when it opens.
  const reader = useRef<(() => Promise<boolean>) | null>(null);
  const connect = useCallback((read: () => Promise<boolean>) => {
    reader.current = read;
    return () => { if (reader.current === read) reader.current = null; };
  }, []);
  const loadData = useCallback(async () => (reader.current ? reader.current() : true), []);
  const [refreshingHosts, setRefreshingHosts] = useState<string[]>([]);
  const [staleHosts, setStaleHosts] = useState<string[]>([]);
  const [pending, setPending] = useState<Record<string, VmActionKey>>({});
  const [unknown, setUnknown] = useState<UnknownOutcome[]>([]);
  const queues = useRef(new Map<string, HostQueue>());
  const pendingVms = useRef(new Set<string>());
  // Orders actions and discoveries: a discovery says nothing about an action that came later.
  const clock = useRef(0);

  const runDiscovery = useCallback(async (deviceId: string): Promise<DiscoveryResult> => {
    const askedAt = ++clock.current;
    setRefreshingHosts((hosts) => [...hosts, deviceId]);
    try {
      let read = false;
      try {
        const result = await runAction<{ vms?: unknown; discovery?: { outcome?: string } } | null>({
          request: () => fetchWithAuth(`/backup/hyperv/discover/${deviceId}`, { method: 'POST', signal: AbortSignal.timeout(HOST_TIMEOUT_MS) }),
          errorFallback: t('hypervDashboard.discoveryFailed'),
          // Several callers can wait for this one; each reports it in its own way.
          suppressErrorToast: () => true,
          friendly: (code) => (code === 'command_timeout' ? t('hypervDashboard.discoveryNoAnswer') : undefined),
        });
        read = Array.isArray(result?.vms) && result?.discovery?.outcome !== 'unreadable';
      } catch (err) {
        if (!(err instanceof ActionError && err.status === 401)) await loadData();
        throw err;
      }
      const shown = await loadData();
      if (read && shown) {
        setStaleHosts((hosts) => hosts.filter((id) => id !== deviceId));
        setUnknown((list) => list.filter((action) => action.deviceId !== deviceId || action.at > askedAt));
      }
      if (!read) return 'unreadable';
      return shown ? 'done' : 'not_shown';
    } finally {
      setRefreshingHosts((hosts) => hosts.filter((id) => id !== deviceId));
    }
  }, [loadData, t]);

  /**
   * Asks a host for its VMs: one discovery per host at a time. One that already
   * runs may have read the VMs before the caller's action, so the caller waits
   * for the next one, which everybody who asks meanwhile shares.
   */
  const discover = useCallback((deviceId: string): Promise<DiscoveryResult> => {
    const start = (): Promise<DiscoveryResult> => {
      const queue: HostQueue = { running: runDiscovery(deviceId) };
      queues.current.set(deviceId, queue);
      const done = () => {
        if (!queue.next) queues.current.delete(deviceId);
      };
      queue.running.then(done, done);
      return queue.running;
    };
    const queue = queues.current.get(deviceId);
    if (!queue) return start();
    queue.next ??= queue.running.then(() => undefined, () => undefined).then(start);
    return queue.next;
  }, [runDiscovery]);

  // Only a discovery writes the stored state, so an action is followed by one.
  const refreshHost = useCallback(async (deviceId: string): Promise<void> => {
    let done = false;
    try {
      done = (await discover(deviceId)) === 'done';
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      console.warn('[useHypervHosts] state not refreshed after an action:', err);
    }
    if (!done) setStaleHosts((hosts) => [...hosts.filter((id) => id !== deviceId), deviceId]);
  }, [discover]);

  /** `onDone` runs only when the action was carried out. */
  const sendAction = useCallback(async (request: VmActionRequest, onDone?: () => void): Promise<void> => {
    const { vmId, deviceId, vmName, key, checkpointName } = request;
    if (pendingVms.current.has(vmId)) return;
    pendingVms.current.add(vmId);
    setPending((all) => ({ ...all, [vmId]: key }));
    const isSame = (action: UnknownOutcome) => action.vmId === vmId && action.key === key;
    const checkpointAction = key.startsWith('checkpoint-') ? key.slice('checkpoint-'.length) : null;
    const [path, body] = checkpointAction
      ? [`/backup/hyperv/checkpoints/${deviceId}/${vmId}`, { action: checkpointAction, checkpointName }]
      : [`/backup/hyperv/vm-state/${deviceId}/${vmId}`, { state: key }];
    try {
      await runAction({
        request: () => fetchWithAuth(path, {
          method: 'POST',
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(checkpointAction ? CHECKPOINT_TIMEOUT_MS : HOST_TIMEOUT_MS),
        }),
        errorFallback: t('hypervVMActions.actionFailed', { vm: vmName }),
        successMessage: t('hypervVMActions.actionDone', { vm: vmName }),
        // A page of some gateway with status 200 is no answer from the API.
        parseSuccess: (data) => {
          if (typeof data !== 'object' || data === null) throw new Error('not an API answer');
          return data;
        },
        suppressErrorToast: isUnknownOutcome,
      });
      setUnknown((list) => list.filter((action) => !isSame(action)));
      onDone?.();
      await refreshHost(deviceId);
    } catch (err) {
      if (!(err instanceof ActionError && isUnknownOutcome(err.status, err.code, err.body))) {
        handleActionError(err, t('hypervVMActions.actionFailed', { vm: vmName }));
        return;
      }
      showToast({ type: 'error', message: t('hypervVMActions.actionNoAnswer', { vm: vmName }) });
      const at = ++clock.current;
      setUnknown((list) => [...list.filter((action) => !isSame(action)), { ...request, at }]);
      await refreshHost(deviceId);
    } finally {
      pendingVms.current.delete(vmId);
      setPending(({ [vmId]: _done, ...others }) => others);
    }
  }, [refreshHost, t]);

  return { connect, discover, refreshHost, sendAction, refreshingHosts, staleHosts, pending, unknown };
}

export type HypervHosts = ReturnType<typeof useHypervHosts>;
