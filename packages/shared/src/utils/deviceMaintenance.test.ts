import { describe, expect, it } from 'vitest';
import { isInMaintenance, shownDeviceStatus } from './deviceMaintenance';

const NOW = Date.parse('2026-12-24T10:00:00Z');
const running = '2026-12-24T10:00:01Z';
const ended = '2026-12-24T10:00:00Z';

describe('isInMaintenance', () => {
  it('is the maintenance status or a lease that still runs', () => {
    expect(isInMaintenance({ status: 'maintenance' }, NOW)).toBe(true);
    expect(isInMaintenance({ status: 'maintenance', maintenanceUntil: ended }, NOW)).toBe(true);
    expect(isInMaintenance({ status: 'online', maintenanceUntil: running }, NOW)).toBe(true);
    expect(isInMaintenance({ status: 'online', maintenanceUntil: ended }, NOW)).toBe(false);
    expect(isInMaintenance({ status: 'online', maintenanceUntil: null }, NOW)).toBe(false);
    expect(isInMaintenance({ status: 'online', maintenanceUntil: 'not a date' }, NOW)).toBe(false);
  });
});

describe('shownDeviceStatus', () => {
  it('shows a running lease as maintenance, and the real status once it ended', () => {
    expect(shownDeviceStatus({ status: 'online', maintenanceUntil: running }, NOW)).toBe('maintenance');
    expect(shownDeviceStatus({ status: 'offline', maintenanceUntil: running }, NOW)).toBe('maintenance');
    expect(shownDeviceStatus({ status: 'online', maintenanceUntil: ended }, NOW)).toBe('online');
  });
  it('keeps a removed and a quarantined device as they are', () => {
    expect(shownDeviceStatus({ status: 'decommissioned', maintenanceUntil: running }, NOW)).toBe('decommissioned');
    expect(shownDeviceStatus({ status: 'quarantined', maintenanceUntil: running }, NOW)).toBe('quarantined');
  });
});
