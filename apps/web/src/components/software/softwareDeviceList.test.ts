import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import { summary } from '../devices/list/deviceListTestKit';
import { parseListHash } from '../shared/list/useListHashState';
import {
  closeDrawerHash,
  inventorySiteHash,
  readDrawerHash,
  readSiteHash,
  softwareInclude,
  softwareInstalledPreset,
  softwareVersionColumn,
  versionDevicesHash,
  withoutSiteHash,
  writeDrawerHash,
} from './softwareDeviceList';

describe('drawer hash', () => {
  it('opens on the inventory tab with the application and vendor', () => {
    const hash = writeDrawerHash('#inventory', { name: 'Chrome, Beta', vendor: 'Google LLC' });
    expect(hash).toBe('#inventory&app=Chrome%2C%20Beta&vendor=Google%20LLC');
    expect(readDrawerHash(hash)).toEqual({ name: 'Chrome, Beta', vendor: 'Google LLC' });
  });

  it('round-trips names with separators in them', () => {
    for (const name of ['Foo & Bar', 'C++ Redistributable', 'a=b', '100% #1']) {
      expect(readDrawerHash(writeDrawerHash('#inventory', { name, vendor: 'V&W' }))).toEqual({ name, vendor: 'V&W' });
    }
  });

  it('adds the inventory tab to a hash without one', () => {
    expect(writeDrawerHash('', { name: 'Edge', vendor: null })).toBe('#inventory&app=Edge');
  });

  it('leaves the old Devices keys alone on close: the drawer list never writes them', () => {
    expect(closeDrawerHash('#inventory&app=Edge&devices.filters=X&filtersV2=Y&deviceClass=agent')).toBe(
      '#inventory&filtersV2=Y&deviceClass=agent',
    );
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

describe('the devices with one version (F12)', () => {
  it('opens the application with its list filtered to the version, and closing takes both away', () => {
    const hash = versionDevicesHash('#inventory&sort=name.asc', { name: 'Chrome', vendor: 'Google LLC' }, '124.0.1');
    expect(readDrawerHash(hash)).toEqual({ name: 'Chrome', vendor: 'Google LLC' });
    expect(parseListHash(hash, { hashPrefix: 'devices' }).filter).toEqual({
      operator: 'AND',
      conditions: [{ field: 'software.app.version', operator: 'equals', value: '124.0.1' }],
    });
    expect(closeDrawerHash(hash)).toBe('#inventory&sort=name.asc');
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
    expect(softwareInstalledPreset('Chrome', null).openInDevicesFilter.conditions).toEqual([
      { field: 'software.installed', operator: 'equals', value: 'Chrome' },
    ]);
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

describe('site key in the inventory hash (#14521)', () => {
  const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  it('reads site beside app and vendor', () => {
    const hash = `#inventory&site=${SITE}&app=Chrome&vendor=Google%20LLC`;
    expect(readSiteHash(hash)).toBe(SITE);
    expect(readDrawerHash(hash)).toEqual({ name: 'Chrome', vendor: 'Google LLC' });
  });

  it('reads no site from a hash without one, and keeps a malformed key for the resolver', () => {
    expect(readSiteHash('#inventory&app=Chrome')).toBeNull();
    expect(readSiteHash('')).toBeNull();
    expect(readSiteHash('#inventory&site=not-a-uuid')).toBe('not-a-uuid');
  });

  it('opening and closing the drawer keeps the site key', () => {
    const opened = writeDrawerHash(`#inventory&site=${SITE}`, { name: 'Edge', vendor: null });
    expect(opened).toBe(`#inventory&site=${SITE}&app=Edge`);
    expect(readSiteHash(opened)).toBe(SITE);
    expect(closeDrawerHash(`${opened}&devices.page=2`)).toBe(`#inventory&site=${SITE}`);
  });

  it('removing the site keeps the tab and the drawer', () => {
    expect(withoutSiteHash(`#inventory&site=${SITE}&app=Edge`)).toBe('inventory&app=Edge');
    expect(withoutSiteHash(`#inventory&site=${SITE}`)).toBe('inventory');
    expect(withoutSiteHash(`#site=${SITE}`)).toBe('inventory');
  });

  it('writes the inventory on one site', () => {
    expect(inventorySiteHash(SITE)).toBe(`inventory&site=${SITE}`);
    expect(readSiteHash(inventorySiteHash(SITE))).toBe(SITE);
  });
});
