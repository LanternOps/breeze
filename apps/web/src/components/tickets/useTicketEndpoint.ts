import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DesktopAccessState, RemoteAccessPolicy } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { asList } from '@/lib/asList';
import { deviceLabelWithHostname } from '@/lib/deviceDisplayLabel';
import type { Device } from '../devices/deviceTypes';
import { toRecordDevice, untilNewestRead } from '../devices/deviceRecordRead';
import { showToast } from '../shared/Toast';
import { hasNoDefaultTool } from '../remote/connectMenuModel';
import { selectIdleSession, type ActiveSession } from '../devices/DeviceUserIdleStat';
import { loadErrorFromThrown } from '../shared/states/loadError';

/** The GET /devices/:id fields this panel reads (PUBLIC_DEVICE_FIELDS). */
export interface EndpointDevice {
  id: string;
  hostname: string | null;
  displayName: string | null;
  status: string | null;
  osType: string | null;
  osVersion: string | null;
  lastSeenAt: string | null;
  lastUser: string | null;
  uptimeSeconds: number | null;
  pendingReboot: boolean;
  desktopAccess: DesktopAccessState | null;
  isHeadless: boolean;
  remoteAccessPolicy: RemoteAccessPolicy | null;
  helperLifecycleMode: 'always-on' | 'on-demand' | null;
  /** The tool Connect launches (null: the built-in viewer). */
  remoteAccessDefaultProviderId?: string | null;
  /** The API says that no default tool is set up (`hasNoDefaultTool`). */
  noDefaultRemoteTool?: boolean;
}

export type ActiveAlert = { id: string; title: string; severity: string; /** Set once it was acted on here; as read, it is active. */ status?: string };

export type DeviceState =
  | { kind: 'loading' }
  | { kind: 'ready'; device: EndpointDevice; /** The same answer as the device's own menu reads it. */ record?: Device }
  | { kind: 'denied' } // 403/404: show what the ticket already knows (the hostname)
  | { kind: 'failed' };

export interface TicketEndpoint {
  state: DeviceState;
  /** null until read; `value` null = nobody signed in, unless the read `failed` (`denied`: it was refused). */
  session: { value: ActiveSession | null; failed: boolean; denied?: boolean } | null;
  /** `denied`: the server refused the read, so asking again is no use. */
  alerts: ActiveAlert[] | 'failed' | 'denied' | null;
  /** After the first read of the device failed: reads it again. */
  retryDevice?: () => Promise<void>;
  /** Reads who is signed in again. */
  refreshSession?: () => Promise<void>;
  /** Reads the device again, in place: after an action, or (`look`) because its state is needed now. */
  refreshDevice?: (why?: 'look') => Promise<void>;
  /** Reads the active alerts again, in place. */
  refreshAlerts?: () => Promise<void>;
  /** Shows the status an alert was given here until the next read. */
  patchAlert?: (alertId: string, status: string) => void;
}

const LOADING: DeviceState = { kind: 'loading' };

/** A failed response, for `loadErrorFromThrown` to read. */
const httpFailure = (res: Response): Error => Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
const isRefusal = (err: unknown): boolean => loadErrorFromThrown(err)?.kind === 'forbidden';

function toDevice(raw: Record<string, unknown>): EndpointDevice | null {
  if (typeof raw?.id !== 'string' || raw.id.length === 0) return null;
  const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);
  const mode = raw.helperLifecycleMode;
  return {
    id: raw.id,
    hostname: str(raw.hostname),
    displayName: str(raw.displayName),
    status: str(raw.status),
    osType: str(raw.osType),
    osVersion: str(raw.osVersion),
    lastSeenAt: str(raw.lastSeenAt),
    lastUser: str(raw.lastUser),
    uptimeSeconds: typeof raw.uptimeSeconds === 'number' ? raw.uptimeSeconds : null,
    pendingReboot: raw.pendingReboot === true,
    desktopAccess: (raw.desktopAccess as DesktopAccessState | null | undefined) ?? null,
    isHeadless: raw.isHeadless === true,
    remoteAccessPolicy: (raw.remoteAccessPolicy as RemoteAccessPolicy | null | undefined) ?? null,
    helperLifecycleMode: mode === 'always-on' || mode === 'on-demand' ? mode : null,
    remoteAccessDefaultProviderId: str(raw.remoteAccessDefaultProviderId),
    noDefaultRemoteTool: hasNoDefaultTool(raw),
  };
}

/**
 * The live state of a ticket's device: GET /devices/:id, then (only once that
 * answered) the signed-in session and up to three active alerts. Needs
 * devices:read (`enabled`); a 403/404 becomes `denied`, never a fan-out of
 * refusals.
 *
 * Every piece of state remembers the device it was read for, and a mismatch
 * reads as loading: on j/k to another ticket the first render with the new
 * device id would otherwise still paint the previous ticket's device.
 */
export function useTicketEndpoint(deviceId: string | null, enabled: boolean): TicketEndpoint {
  const { t } = useTranslation(['devices', 'remote']);
  const [device, setDevice] = useState<{ forId: string; state: DeviceState } | null>(null);
  const [session, setSession] = useState<{ forId: string; value: NonNullable<TicketEndpoint['session']> } | null>(null);
  const [alerts, setAlerts] = useState<{ forId: string; value: ActiveAlert[] | 'failed' | 'denied' } | null>(null);
  // Every read takes a number and only the newest may land. A new device, the
  // end of the panel and a change made here take one too, so that an answer
  // from before them is dropped.
  const deviceTurn = useRef(0);
  // An action can answer after its ticket was left: what it then asks for is not wanted.
  const shownId = useRef(deviceId);
  shownId.current = deviceId;
  const alertsTurn = useRef(0);
  const sessionTurn = useRef(0);

  // What the device was called when it was last read, for a message about it.
  const nameRef = useRef('');
  const readDevice = useCallback(async (again: false | 'acted' | 'look') => {
    if (!deviceId || !enabled || shownId.current !== deviceId) return;
    const turn = ++deviceTurn.current;
    const settle = (next: DeviceState) => { if (turn === deviceTurn.current) setDevice({ forId: deviceId, state: next }); };
    // The state on screen was true a moment ago: it stays, and the person is told.
    const fail = () => {
      if (!again) settle({ kind: 'failed' });
      else if (turn === deviceTurn.current) showToast({
        type: 'warning',
        message: again === 'look'
          ? t('remote:sessionHistory.connectAgain.readFailed', { device: nameRef.current })
          : t('devices:deviceDetailPage.refreshAfterEditFailed'),
      });
    };
    try {
      const res = await fetchWithAuth(`/devices/${deviceId}`);
      if (turn !== deviceTurn.current) return;
      if (res.status === 403 || res.status === 404) {
        // The menu goes with it, and what was chosen there.
        if (again === 'look') fail();
        settle({ kind: 'denied' });
        return;
      }
      if (!res.ok) { fail(); return; }
      const raw = (await res.json()) as Record<string, unknown>;
      const read = toDevice(raw);
      if (read && turn === deviceTurn.current) nameRef.current = deviceLabelWithHostname(read.displayName, read.hostname, read.id);
      if (read) settle({ kind: 'ready', device: read, record: toRecordDevice(raw) });
      else fail();
    } catch {
      fail();
    }
  }, [deviceId, enabled, t]);
  const newestRead = useRef<Promise<unknown> | null>(null);
  const readDeviceRef = useRef(readDevice);
  readDeviceRef.current = readDevice;

  useEffect(() => {
    void readDeviceRef.current(false);
    return () => { deviceTurn.current += 1; };
  }, [deviceId, enabled]);

  const state: DeviceState = device && device.forId === deviceId ? device.state : LOADING;

  // Who is signed in and what is alerting: read only once the device itself
  // answered, so a 403 never fans out into two more refusals.
  const readyId = state.kind === 'ready' ? state.device.id : null;

  const readyIdRef = useRef(readyId);
  readyIdRef.current = readyId;
  const readAlerts = useCallback(async () => {
    if (!readyId || readyIdRef.current !== readyId) return;
    const turn = ++alertsTurn.current;
    try {
      const res = await fetchWithAuth(`/devices/${readyId}/alerts?status=active&limit=3`);
      if (!res.ok) throw httpFailure(res);
      const body = (await res.json()) as { data?: unknown } | null;
      if (!Array.isArray(body) && !Array.isArray(body?.data)) throw new Error('device alerts: malformed answer');
      const raw = asList(body) as Array<Record<string, unknown>>;
      const list = raw
        .filter((a) => typeof a?.id === 'string')
        .map((a) => ({
          id: a.id as string,
          // '' = untitled; the renderer supplies the localized fallback.
          title: String(a.title || a.message || a.summary || ''),
          severity: String(a.severity || 'info').toLowerCase(),
        }));
      if (turn === alertsTurn.current) setAlerts({ forId: readyId, value: list.slice(0, 3) });
    } catch (err) {
      // Never "No active alerts" on a failed read: a false all-clear is the
      // worst answer on a triage surface.
      if (turn === alertsTurn.current) setAlerts({ forId: readyId, value: isRefusal(err) ? 'denied' : 'failed' });
    }
  }, [readyId]);

  const readSession = useCallback(async () => {
    if (!readyId || readyIdRef.current !== readyId) return;
    const turn = ++sessionTurn.current;
    try {
      const res = await fetchWithAuth(`/devices/${readyId}/sessions/active`);
      if (!res.ok) throw httpFailure(res);
      const body = (await res.json()) as { data?: { activeUsers?: ActiveSession[] } };
      const value = selectIdleSession(body?.data?.activeUsers ?? []);
      if (turn === sessionTurn.current) setSession({ forId: readyId, value: { value, failed: false } });
    } catch (err) {
      if (turn === sessionTurn.current) setSession({ forId: readyId, value: { value: null, failed: true, denied: isRefusal(err) } });
    }
  }, [readyId]);

  useEffect(() => {
    if (!readyId) return;
    void readSession();
    void readAlerts();
    return () => {
      sessionTurn.current += 1;
      alertsTurn.current += 1;
    };
  }, [readyId, readSession, readAlerts]);

  const patchAlert = useCallback((alertId: string, status: string) => {
    if (readyIdRef.current !== readyId) return;
    alertsTurn.current += 1;
    setAlerts((now) => (now && Array.isArray(now.value)
      ? { ...now, value: now.value.map((a) => (a.id === alertId ? { ...a, status } : a)) }
      : now));
  }, [readyId]);

  return {
    state,
    session: readyId && session?.forId === readyId ? session.value : null,
    alerts: readyId && alerts?.forId === readyId ? alerts.value : null,
    refreshDevice: useCallback((why?: 'look') => untilNewestRead(newestRead, readDevice(why ?? 'acted')), [readDevice]),
    retryDevice: useCallback(() => readDevice(false), [readDevice]),
    refreshSession: readSession,
    refreshAlerts: readAlerts,
    patchAlert,
  };
}
