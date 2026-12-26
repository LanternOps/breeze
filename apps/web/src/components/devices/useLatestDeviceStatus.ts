import { useCallback, useReducer, useRef } from 'react';
import type { Device } from './deviceTypes';

type Status = Pick<Device, 'status' | 'lastSeen'>;

/**
 * The status of each device as the page heard it last, for a question that
 * stays open over a change: the question holds the device as it was when the
 * action was picked. An event or a new read of the rows draws the page again
 * only when it is about a device in `asked`.
 */
export function useLatestDeviceStatus(asked: readonly Device[]) {
  const latest = useRef(new Map<string, Partial<Status>>());
  const askedIds = useRef(new Set<string>());
  askedIds.current = new Set(asked.map(({ id }) => id));
  const [, redraw] = useReducer((drawn: number) => drawn + 1, 0);

  const noteRows = useCallback((rows: Iterable<Device>) => {
    let open = false;
    for (const { id, status, lastSeen } of rows) {
      latest.current.set(id, { status, lastSeen });
      open ||= askedIds.current.has(id);
    }
    if (open) redraw();
  }, []);

  const noteEvent = useCallback(({ type, payload }: { type: string; payload: Record<string, unknown> }) => {
    if ((type !== 'device.online' && type !== 'device.offline') || typeof payload.deviceId !== 'string') return;
    const online = type === 'device.online';
    latest.current.set(payload.deviceId, {
      ...latest.current.get(payload.deviceId),
      status: typeof payload.status === 'string' ? (payload.status as Device['status']) : online ? 'online' : 'offline',
      // Going offline is the absence of a heartbeat: the last one stays what it was.
      ...(online ? { lastSeen: new Date().toISOString() } : {}),
    });
    if (askedIds.current.has(payload.deviceId)) redraw();
  }, []);

  const withLatest = (device: Device): Device => ({ ...device, ...latest.current.get(device.id) });
  return { noteRows, noteEvent, withLatest };
}
