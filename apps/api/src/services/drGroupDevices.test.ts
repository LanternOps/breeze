import { beforeEach, describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => ({ value: [] as Array<{ id: string; siteId: string }>, reads: 0 }));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({ from: () => ({ where: async () => { rows.reads += 1; return rows.value; } }) })),
  },
}));

import {
  drGroupDeviceIds,
  drRebuildHostId,
  proposedDrGroupDevicesDenial,
  storedDrGroupDevicesDenial,
} from './drGroupDevices';

const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DEVICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HOST = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const rebuild = (host: unknown = HOST) => ({ commandType: 'BARE_METAL_REBUILD', rebuildHostDeviceId: host });
const inSiteA = (device: { siteId: string }) => device.siteId === 'site-a';

beforeEach(() => {
  rows.value = [];
  rows.reads = 0;
});

describe('the devices a DR group names', () => {
  it('are its recovered devices and its rebuild host, once each', () => {
    expect(drGroupDeviceIds({ devices: [DEVICE, DEVICE], restoreConfig: rebuild() })).toEqual([DEVICE, HOST]);
    expect(drGroupDeviceIds({ devices: [HOST], restoreConfig: rebuild() })).toEqual([HOST]);
    expect(drGroupDeviceIds({ restoreConfig: rebuild() })).toEqual([HOST]);
    expect(drGroupDeviceIds({ devices: null, restoreConfig: null })).toEqual([]);
  });

  it('include the host of any step type', () => {
    expect(drRebuildHostId({ commandType: 'hyperv_restore', rebuildHostDeviceId: HOST })).toBe(HOST);
    for (const config of [null, [], 'x', {}, rebuild(''), rebuild(4)]) expect(drRebuildHostId(config)).toBeNull();
  });
});

describe('a device id stored in upper case', () => {
  const group = { devices: [DEVICE.toUpperCase(), DEVICE], restoreConfig: rebuild(HOST.toUpperCase()) };

  it('is the same device as in lower case', () => {
    expect(drRebuildHostId(group.restoreConfig)).toBe(HOST);
    expect(drGroupDeviceIds(group)).toEqual([DEVICE, HOST]);
  });

  it('is judged like any other', async () => {
    rows.value = [{ id: DEVICE, siteId: 'site-a' }, { id: HOST, siteId: 'site-a' }];
    expect(await proposedDrGroupDevicesDenial(group, ORG, inSiteA)).toBeNull();
    rows.value = [{ id: DEVICE, siteId: 'site-a' }, { id: HOST, siteId: 'site-b' }];
    expect(await proposedDrGroupDevicesDenial(group, ORG, inSiteA)).toBe('site_access_denied');
    expect(await storedDrGroupDevicesDenial([group], ORG, inSiteA)).toBe('site_access_denied');
  });
});

describe('proposedDrGroupDevicesDenial', () => {
  it.each([
    ['every named device is in the org and usable', [{ id: DEVICE, siteId: 'site-a' }, { id: HOST, siteId: 'site-a' }], null],
    ['the host is not a device of the org', [{ id: DEVICE, siteId: 'site-a' }], 'outside_org'],
    ['the host is at a site the caller may not use', [{ id: DEVICE, siteId: 'site-a' }, { id: HOST, siteId: 'site-b' }], 'site_access_denied'],
    ['a recovered device is at such a site', [{ id: DEVICE, siteId: 'site-b' }, { id: HOST, siteId: 'site-a' }], 'site_access_denied'],
  ] as const)('%s', async (_case, found, expected) => {
    rows.value = [...found];
    expect(await proposedDrGroupDevicesDenial({ devices: [DEVICE], restoreConfig: rebuild() }, ORG, inSiteA)).toBe(expected);
    expect(rows.reads).toBe(1);
  });

  it('refuses an id that is not a device id without a lookup', async () => {
    expect(await proposedDrGroupDevicesDenial({ restoreConfig: rebuild('host-1') }, ORG, () => true)).toBe('outside_org');
    expect(await proposedDrGroupDevicesDenial({ devices: [4] }, ORG, () => true)).toBe('outside_org');
    expect(rows.reads).toBe(0);
  });

  it('has nothing to judge when no device is named', async () => {
    expect(await proposedDrGroupDevicesDenial({ restoreConfig: { commandType: 'hyperv_restore' } }, ORG, () => false)).toBeNull();
    expect(rows.reads).toBe(0);
  });
});

describe('storedDrGroupDevicesDenial', () => {
  it('judges the hosts of all groups', async () => {
    rows.value = [{ id: DEVICE, siteId: 'site-a' }, { id: HOST, siteId: 'site-b' }];
    expect(await storedDrGroupDevicesDenial([{ devices: [DEVICE] }, { restoreConfig: rebuild() }], ORG, inSiteA)).toBe('site_access_denied');
  });

  it('does not count a device that is gone', async () => {
    rows.value = [{ id: DEVICE, siteId: 'site-a' }];
    expect(await storedDrGroupDevicesDenial([{ devices: [DEVICE], restoreConfig: rebuild() }], ORG, inSiteA)).toBeNull();
  });
});
