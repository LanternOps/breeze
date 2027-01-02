import { useCallback, useReducer, useRef } from 'react';
import { rebootTiming, type RebootTiming } from './rebootQuestion';
import type { Device } from './deviceTypes';

/**
 * When a reboot of each device would run, as the page heard it last, for a
 * question that stays open over a change: the question holds the device as it
 * was when the action was picked. An event or a new read of the rows draws the
 * page again only when it is about a device in `asked`. A list without an event
 * stream (a pinned or hosted one) follows new reads only.
 *
 * Whether a device in maintenance is connected is decided when its row is read:
 * no event says that it reported again, so its last contact only grows older here.
 */
export function useRebootTimings(asked: readonly Device[]) {
  const latest = useRef(new Map<string, RebootTiming>());
  const updating = useRef(new Set<string>());
  const askedIds = useRef(new Set<string>());
  askedIds.current = new Set(asked.map(({ id }) => id));
  const [, redraw] = useReducer((drawn: number) => drawn + 1, 0);

  const noteRows = useCallback((rows: Iterable<Device>) => {
    let open = false;
    for (const row of rows) {
      latest.current.set(row.id, rebootTiming(row));
      if (row.status === 'updating') updating.current.add(row.id);
      else updating.current.delete(row.id);
      open ||= askedIds.current.has(row.id);
    }
    if (open) redraw();
  }, []);

  const noteEvent = useCallback(({ type, payload }: { type: string; payload: Record<string, unknown> }) => {
    if ((type !== 'device.online' && type !== 'device.offline') || typeof payload.deviceId !== 'string') return;
    // A device that connects during an update stays `updating`, so the server still queues for it.
    if (type === 'device.online' && updating.current.has(payload.deviceId)) return;
    // Losing its connection takes no device out of quarantine.
    if (type === 'device.offline' && latest.current.get(payload.deviceId) === 'waits-for-approval') return;
    latest.current.set(payload.deviceId, type === 'device.online' ? 'now' : 'waits');
    if (askedIds.current.has(payload.deviceId)) redraw();
  }, []);

  const timingOf = (device: Device): RebootTiming => latest.current.get(device.id) ?? rebootTiming(device);
  return { noteRows, noteEvent, timingOf };
}
