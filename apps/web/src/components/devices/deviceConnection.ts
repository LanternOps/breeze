import { useEffect, useReducer } from 'react';
import { isInMaintenance } from '../../lib/maintenanceResource';
import type { Device, DeviceStatus } from './deviceTypes';

/** After this long without a sign of life the server calls a device offline (`services/deviceLiveness.ts`). */
const OFFLINE_AFTER_MS = 5 * 60 * 1000;

/**
 * Whether the device is connected, for a page that shows maintenance beside it.
 *
 * Putting a device into maintenance writes `maintenance` over its connection
 * state until its next heartbeat. Until then, when the device was last seen
 * says whether it is there, by the rule the server uses when maintenance ends.
 */
export function connectionStatus(device: Pick<Device, 'status' | 'lastSeen'>, now: number = Date.now()): DeviceStatus {
  if (device.status !== 'maintenance') return device.status;
  const seen = new Date(device.lastSeen).getTime();
  return !Number.isNaN(seen) && now - seen <= OFFLINE_AFTER_MS ? 'online' : 'offline';
}

/** Whether the record shows maintenance: not for a device that is removed or quarantined, which says more. */
export function showsMaintenance(device: Pick<Device, 'status' | 'maintenanceUntil'>): boolean {
  return device.status !== 'decommissioned' && device.status !== 'quarantined' && isInMaintenance(device);
}

/** The end of the running maintenance window; `null` when none runs or it carries no end. */
export function maintenanceEnd(device: Pick<Device, 'maintenanceUntil'>, now: number = Date.now()): string | null {
  const until = device.maintenanceUntil ? new Date(device.maintenanceUntil).getTime() : NaN;
  return until > now ? device.maintenanceUntil! : null;
}

/** The longest wait a browser timer holds; a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Draws the component again when the maintenance window ends. The page does not
 * read the device again by itself, so without this it would show maintenance,
 * and offer to end it, for as long as it stays open.
 */
export function useRedrawAtMaintenanceEnd({ maintenanceUntil }: Pick<Device, 'maintenanceUntil'>): void {
  const [, redraw] = useReducer((drawn: number) => drawn + 1, 0);
  useEffect(() => {
    const left = maintenanceUntil ? new Date(maintenanceUntil).getTime() - Date.now() : NaN;
    if (!(left > 0)) return;
    const timer = setTimeout(redraw, Math.min(left + 100, MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [maintenanceUntil]);
}

/**
 * The facts a device menu decides on, with the connection state in place of
 * `maintenance`: maintenance takes no action away. A device whose status says
 * maintenance without an end keeps "End maintenance", which the menu reads
 * from the window.
 */
export function withConnection<T extends { status: string; maintenanceUntil?: string | null }>(facts: T, device: Device): T {
  if (device.status !== 'maintenance') return facts;
  return {
    ...facts,
    status: connectionStatus(device),
    maintenanceUntil: maintenanceEnd(device) ?? new Date(Date.now() + 60_000).toISOString(),
  };
}
