import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import { summary } from '../devices/list/deviceListTestKit';
import {
  closeDrawerHash,
  readDrawerHash,
  softwareInclude,
  softwareInstalledPreset,
  softwareVersionColumn,
  writeDrawerHash,
} from './softwareDeviceList';

describe('drawer hash', () => {
  it('opens on the inventory tab with the application and vendor', () => {
    const hash = writeDrawerHash('#inventory', { name: 'Chrome, Beta', vendor: 'Google LLC' });
    expect(hash).toBe('#inventory&app=Chrome%2C%20Beta&vendor=Google%20LLC');
    expect(readDrawerHash(hash)).toEqual({ name: 'Chrome, Beta', vendor: 'Google LLC' });
  });

  it('reads no drawer from a bare tab or an unrelated key', () => {
    expect(readDrawerHash('#inventory')).toBeNull();
    expect(readDrawerHash('#deploy=@abc')).toBeNull();
    expect(readDrawerHash('')).toBeNull();
  });

  it('keeps the list keys while open and removes the drawer and its list keys on close', () => {
    const open = '#inventory&app=Chrome&devices.page=2&devices.q=lab&other=1';
    expect(writeDrawerHash(open, { name: 'Edge', vendor: null })).toBe(
      '#inventory&devices.page=2&devices.q=lab&other=1&app=Edge',
    );
    expect(closeDrawerHash(open)).toBe('#inventory&other=1');
  });
});

describe('software preset and projection', () => {
  it('asks for the projection with an empty vendor for an application that reports none', () => {
    expect(softwareInclude('Tool', null)).toEqual([{ name: 'software', args: { name: 'Tool', vendor: '' } }]);
  });

  it('locks software.app.installed and carries the catalog fields to Devices', () => {
    const preset = softwareInstalledPreset('Chrome', 'Google LLC');
    expect(preset.filter.conditions).toEqual([{ field: 'software.app.installed', operator: 'equals', value: true }]);
    expect(preset.openInDevicesFilter.conditions).toHaveLength(2);
    expect(softwareInstalledPreset('Chrome', null).openInDevicesFilter.conditions).toHaveLength(1);
  });
});

describe('version column', () => {
  const column = softwareVersionColumn();
  it('sorts by the projection key and exports the versions, highest first', () => {
    expect(column.sortKey).toBe('software.app.version');
    const row = summary(1, { projections: { software: { installed: true, versions: ['2.0', '1.0'], lastSeen: null } } });
    expect(column.exportValue?.(row)).toBe('2.0, 1.0');
    expect(column.exportValue?.(summary(2))).toBeNull();
  });
});
