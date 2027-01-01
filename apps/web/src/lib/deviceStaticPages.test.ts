import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./navigation', () => ({ navigateTo: vi.fn() }));

import { recordStayDestination } from '../components/layout/orgSwitcherDestinations';
import { isRecordablePagePath } from '../stores/recentsStore';
import { DEVICE_STATIC_PAGES, isDeviceRecordPath } from './deviceStaticPages';
import { getOrgSwitchRedirect } from './orgSwitch';

/** What stands under /devices/ on disk beside the record page: files, and the folder of the network assets. */
const onDisk = readdirSync(join(__dirname, '..', 'pages', 'devices'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() || entry.name.endsWith('.astro'))
  .map((entry) => entry.name.replace(/\.astro$/, ''))
  .filter((name) => name !== 'index' && name !== '__tests__' && !name.startsWith('['));

describe('the fixed pages under /devices', () => {
  it('are the ones in pages/devices, no more and no fewer', () => {
    expect(onDisk).toContain('time');
    expect([...DEVICE_STATIC_PAGES].sort()).toEqual([...onDisk].sort());
  });

  it.each(onDisk)('/devices/%s is a page for Recent, for a switch of the organization and for a click on its name', (name) => {
    const path = `/devices/${name}`;
    expect(isDeviceRecordPath(path)).toBe(false);
    expect(isRecordablePagePath(path)).toBe(true);
    expect(getOrgSwitchRedirect(path)).toBeNull();
    expect(recordStayDestination(path)).toBeUndefined();
  });

  it('a device record is none of them, with or without a slash at the end', () => {
    for (const path of ['/devices/abc123', '/devices/abc123/']) {
      expect(isDeviceRecordPath(path)).toBe(true);
      expect(getOrgSwitchRedirect(path)).toBe('/devices');
      expect(recordStayDestination(path)).toBe(path);
    }
    expect(isRecordablePagePath('/devices/abc123')).toBe(false);
    expect(isDeviceRecordPath('/devices')).toBe(false);
    expect(isDeviceRecordPath('/devices/network/abc123')).toBe(false);
  });
});
