import { describe, it, expect } from 'vitest';

import {
  chipLabel,
  deviceRowMeta,
  emptyListText,
  orderDevices,
  shownOfTotal,
} from './deviceListFilters';
import type { Device } from '../../services/api';

const dev = (over: Partial<Device>): Device =>
  ({
    id: over.id ?? 'd1',
    name: over.name ?? 'BOX-1',
    status: over.status ?? 'online',
    hostname: over.hostname,
    os: over.os,
    siteName: over.siteName,
    lastSeen: over.lastSeen,
    organizationId: over.organizationId,
    organizationName: over.organizationName,
    createdAt: '2026-08-18T00:00:00Z',
    updatedAt: '2026-08-18T00:00:00Z',
  }) as Device;

describe('orderDevices', () => {
  it('sorts problems first, then alphabetically, and leaves the input alone', () => {
    const fleet = [
      dev({ name: 'Zulu' }),
      dev({ name: 'Alpha', status: 'offline' }),
      dev({ name: 'Mike', status: 'maintenance' }),
      dev({ name: 'Bravo' }),
    ];
    expect(orderDevices(fleet).map((d) => d.name)).toEqual(['Alpha', 'Mike', 'Bravo', 'Zulu']);
    expect(fleet[0].name).toBe('Zulu');
  });
});

describe('what the list says about itself', () => {
  it('shows a number only where the server gave one', () => {
    expect(chipLabel('Offline', 0)).toBe('Offline 0');
    expect(chipLabel('Offline', null)).toBe('Offline');
  });

  it('says how many of how many', () => {
    expect(shownOfTotal(100, 240, true)).toBe('Showing 100 of 240 devices');
    expect(shownOfTotal(1, 1, false)).toBe('Showing 1 of 1 device');
    expect(shownOfTotal(101, 100, false)).toBe('Showing 101 of 101 devices');
    expect(shownOfTotal(100, null, true)).toBe('Showing 100 devices, there are more');
  });

  it('says what the empty list was asked for', () => {
    expect(emptyListText('', 'all')).toBe('No devices to show.');
    expect(emptyListText('', 'offline')).toBe('No offline devices.');
    expect(emptyListText(' desk ', 'online')).toBe('No online devices with "desk" in their name.');
  });
});

// #5104: the device list row meta line — the visible fix for "no
// organization on device rows".
describe('deviceRowMeta', () => {
  it('joins org and site when both are known', () => {
    expect(deviceRowMeta(dev({ organizationName: 'Acme Corp', siteName: 'HQ' }))).toBe('Acme Corp · HQ');
  });

  it('shows org alone when site is unknown', () => {
    expect(deviceRowMeta(dev({ organizationName: 'Acme Corp', siteName: undefined }))).toBe('Acme Corp');
  });

  it('shows site alone when org is unknown', () => {
    expect(deviceRowMeta(dev({ organizationName: undefined, siteName: 'HQ' }))).toBe('HQ');
  });

  it('falls back to the OS label when neither org nor site is known', () => {
    expect(
      deviceRowMeta(dev({ organizationName: undefined, siteName: undefined, os: 'windows' }))
    ).toBe('Windows');
  });

  it('falls back to an em dash when org, site AND os are all unknown', () => {
    expect(
      deviceRowMeta(dev({ organizationName: undefined, siteName: undefined, os: undefined }))
    ).toBe('—');
  });
});
