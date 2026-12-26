import { useCallback, useReducer, useRef } from 'react';
import { connectionStatus } from './deviceConnection';
import type { Device } from './deviceTypes';

/**
 * The connection state of each device as the page heard it last, for a question that
 * stays open over a change: the question holds the device as it was when the
 * action was picked. An event or a new read of the rows draws the page again
 * only when it is about a device in `asked`. A list without an event stream
 * (a pinned or hosted one) follows new reads only.
 *
 * Whether a device in maintenance is connected is decided when its row is read:
 * no event says that it reported again, so its last contact only grows older here.
 */
export function useLatestDeviceStatus(asked: readonly Device[]) {
  const latest = useRef(new Map<string, Device['status']>());
  const askedIds = useRef(new Set<string>());
  askedIds.current = new Set(asked.map(({ id }) => id));
  const [, redraw] = useReducer((drawn: number) => drawn + 1, 0);

  const noteRows = useCallback((rows: Iterable<Device>) => {
    let open = false;
    for (const row of rows) {
      latest.current.set(row.id, connectionStatus(row));
      open ||= askedIds.current.has(row.id);
    }
    if (open) redraw();
  }, []);

  const noteEvent = useCallback(({ type, payload }: { type: string; payload: Record<string, unknown> }) => {
    if ((type !== 'device.online' && type !== 'device.offline') || typeof payload.deviceId !== 'string') return;
    latest.current.set(payload.deviceId, type === 'device.online' ? 'online' : 'offline');
    if (askedIds.current.has(payload.deviceId)) redraw();
  }, []);

  const withLatest = (device: Device): Device => ({ ...device, status: latest.current.get(device.id) ?? device.status });
  return { noteRows, noteEvent, withLatest };
}
