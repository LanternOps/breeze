import { describe, expect, it } from 'vitest';
import { DEVICE_LIST_COLUMN_IDS, listPreferencesSchema } from '@breeze/shared';
import {
  DEVICES_LIST_ID,
  ORG_DEVICES_LIST_ID,
  legacyMigrationMarkerKey,
  readLegacyDefaultGroupId,
  readLegacyDeviceClass,
  readLegacyDeviceListPreferences,
  takeLegacyDeviceListPreferences,
} from './legacyStorage';

function fakeStorage(init: Record<string, string> = {}, opts: { throwSet?: boolean; throwGet?: boolean } = {}): Storage & { data: Map<string, string> } {
  const data = new Map(Object.entries(init));
  return {
    data,
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (k: string) => {
      if (opts.throwGet) throw new DOMException('denied', 'SecurityError');
      return data.has(k) ? data.get(k)! : null;
    },
    key: (i: number) => Array.from(data.keys())[i] ?? null,
    removeItem: (k: string) => { data.delete(k); },
    setItem: (k: string, v: string) => {
      if (opts.throwSet) throw new DOMException('quota', 'QuotaExceededError');
      data.set(k, v);
    },
  } as Storage & { data: Map<string, string> };
}

const COLS = 'breeze.devices.columns';
const ORG_COLS = 'breeze.devices.columns.orgTab';
const CUSTOM = 'breeze.devices.customColumns';
const SIZE = 'breeze.devices.pageSize';
const ORG = '0b9f1a52-3c4d-4e5f-8a6b-7c8d9e0f1a2b';

const visible = (p: ReturnType<typeof readLegacyDeviceListPreferences>) =>
  p!.columns.filter((c) => c.visible).map((c) => c.id);

describe('readLegacyDeviceListPreferences', () => {
  it('is null when none of the relevant keys exist', () => {
    expect(readLegacyDeviceListPreferences(DEVICES_LIST_ID, fakeStorage())).toBeNull();
    expect(readLegacyDeviceListPreferences(DEVICES_LIST_ID, fakeStorage({ [ORG_COLS]: '{}' }))).toBeNull();
    expect(readLegacyDeviceListPreferences(ORG_DEVICES_LIST_ID, fakeStorage({ [COLS]: '{}' }))).toBeNull();
  });

  it('is null with no storage or no window access', () => {
    expect(readLegacyDeviceListPreferences(DEVICES_LIST_ID, null)).toBeNull();
  });

  it('reads the devices columns key in stored order with stored visibility', () => {
    const s = fakeStorage({
      [COLS]: JSON.stringify({ v: 1, columns: [{ id: 'cpu', visible: true }, { id: 'hostname', visible: true }, { id: 'os', visible: false }] }),
    });
    const p = readLegacyDeviceListPreferences(DEVICES_LIST_ID, s)!;
    expect(p.columns.slice(0, 3)).toEqual([{ id: 'cpu', visible: true }, { id: 'hostname', visible: true }, { id: 'os', visible: false }]);
    // Missing catalog ids are appended at the preset default.
    expect(p.columns.find((c) => c.id === 'site')).toEqual({ id: 'site', visible: true });
    expect(p.columns.find((c) => c.id === 'osBuild')).toEqual({ id: 'osBuild', visible: false });
    expect(p.pageSize).toBe(10);
    expect(p.sort).toBeUndefined();
    expect(listPreferencesSchema.safeParse(p).success).toBe(true);
  });

  it('reads the org tab key with the org tab preset defaults', () => {
    const s = fakeStorage({
      [ORG_COLS]: JSON.stringify({ v: 1, columns: [{ id: 'cpu', visible: false }] }),
      [COLS]: JSON.stringify({ v: 1, columns: [{ id: 'cpu', visible: true }] }),
    });
    const p = readLegacyDeviceListPreferences(ORG_DEVICES_LIST_ID, s)!;
    expect(p.columns[0]).toEqual({ id: 'cpu', visible: false });
    // organization is default-off on the org tab, site default-on.
    expect(p.columns.find((c) => c.id === 'organization')!.visible).toBe(false);
    expect(p.columns.find((c) => c.id === 'site')!.visible).toBe(true);
  });

  it('drops unknown and duplicate ids and defaults a non-boolean visible', () => {
    const s = fakeStorage({
      [COLS]: JSON.stringify({ v: 1, columns: [
        { id: 'nope', visible: true }, { id: 'cpu', visible: 'yes' }, { id: 'cpu', visible: false },
        { id: 'osBuild', visible: 1 }, { id: 'ram', visible: true },
      ] }),
    });
    const p = readLegacyDeviceListPreferences(DEVICES_LIST_ID, s)!;
    const ids = p.columns.map((c) => c.id);
    expect(ids.filter((i) => i === 'cpu')).toHaveLength(1);
    expect(ids).not.toContain('nope');
    expect(p.columns[0]).toEqual({ id: 'cpu', visible: true }); // preset default for cpu
    expect(p.columns[1]).toEqual({ id: 'osBuild', visible: false });
  });

  it('falls back to preset defaults when every column is hidden or the list is empty', () => {
    const allHidden = DEVICE_LIST_COLUMN_IDS.map((id) => ({ id, visible: false }));
    for (const columns of [allHidden, []]) {
      const p = readLegacyDeviceListPreferences(DEVICES_LIST_ID, fakeStorage({ [COLS]: JSON.stringify({ v: 1, columns }) }))!;
      expect(visible(p)).toEqual(['hostname', 'class', 'organization', 'site', 'os', 'role', 'status', 'attention', 'cpu', 'ram', 'lastSeen']);
    }
  });

  it('keeps hostname visible even when stored hidden', () => {
    const p = readLegacyDeviceListPreferences(DEVICES_LIST_ID, fakeStorage({
      [COLS]: JSON.stringify({ v: 1, columns: [{ id: 'hostname', visible: false }, { id: 'cpu', visible: true }] }),
    }))!;
    expect(p.columns.find((c) => c.id === 'hostname')!.visible).toBe(true);
  });

  it('appends visible custom columns after the catalog, deduped, skipping bad keys', () => {
    const p = readLegacyDeviceListPreferences(DEVICES_LIST_ID, fakeStorage({
      [CUSTOM]: JSON.stringify({ v: 1, fieldKeys: ['region', 'region', 'Bad Key', '1x', 'cost_center', 5, null] }),
    }))!;
    const tail = p.columns.slice(-2);
    expect(tail).toEqual([{ id: 'custom.region', visible: true }, { id: 'custom.cost_center', visible: true }]);
    expect(p.columns.filter((c) => c.id.startsWith('custom.'))).toHaveLength(2);
    expect(listPreferencesSchema.safeParse(p).success).toBe(true);
  });

  it('caps the columns at 120', () => {
    const fieldKeys = Array.from({ length: 200 }, (_, i) => `f${i}`);
    const p = readLegacyDeviceListPreferences(DEVICES_LIST_ID, fakeStorage({ [CUSTOM]: JSON.stringify({ v: 1, fieldKeys }) }))!;
    expect(p.columns).toHaveLength(120);
    expect(listPreferencesSchema.safeParse(p).success).toBe(true);
  });

  it('maps page size: 500 to 200, valid sizes kept, anything else 10', () => {
    const size = (v: string) => readLegacyDeviceListPreferences(DEVICES_LIST_ID, fakeStorage({ [SIZE]: v }))!.pageSize;
    expect(size('500')).toBe(200);
    for (const n of [10, 25, 50, 100, 200]) expect(size(String(n))).toBe(n);
    for (const bad of ['abc', 'NaN', '-5', '1e3', '', '7', '0']) expect(size(bad)).toBe(10);
  });

  it('a page size alone yields preferences over default columns', () => {
    const p = readLegacyDeviceListPreferences(DEVICES_LIST_ID, fakeStorage({ [SIZE]: '50' }))!;
    expect(p.pageSize).toBe(50);
    expect(visible(p)).toContain('hostname');
  });

  it('never throws on malformed stored data', () => {
    const bads = ['not json', 'null', '5', '[]', '"str"', '{"v":1}', '{"v":1,"columns":[1,null,"x",[]]}',
      '{"v":1,"fieldKeys":"nope"}', '{"v":1,"fieldKeys":[1,{},null]}', '{', ''];
    for (const bad of bads) {
      for (const key of [COLS, ORG_COLS, CUSTOM]) {
        for (const id of [DEVICES_LIST_ID, ORG_DEVICES_LIST_ID] as const) {
          const p = readLegacyDeviceListPreferences(id, fakeStorage({ [key]: bad }));
          if (p !== null) expect(listPreferencesSchema.safeParse(p).success).toBe(true);
        }
      }
    }
  });

  it('is null when getItem throws', () => {
    expect(readLegacyDeviceListPreferences(DEVICES_LIST_ID, fakeStorage({ [COLS]: '{}' }, { throwGet: true }))).toBeNull();
  });
});

describe('takeLegacyDeviceListPreferences', () => {
  it('uses a per-list marker key', () => {
    expect(legacyMigrationMarkerKey('devices')).toBe('breeze.list.legacyMigrated.devices');
    expect(legacyMigrationMarkerKey('org.devices')).toBe('breeze.list.legacyMigrated.org.devices');
  });

  it('reads once, sets the marker, and leaves legacy keys byte-identical', () => {
    const init = {
      [COLS]: JSON.stringify({ v: 1, columns: [{ id: 'cpu', visible: true }] }),
      [CUSTOM]: JSON.stringify({ v: 1, fieldKeys: ['region'] }),
      [SIZE]: '25',
    };
    const s = fakeStorage(init);
    const first = takeLegacyDeviceListPreferences(DEVICES_LIST_ID, s);
    expect(first?.pageSize).toBe(25);
    expect(s.getItem(legacyMigrationMarkerKey('devices'))).toBe('1');
    for (const [k, v] of Object.entries(init)) expect(s.getItem(k)).toBe(v);
    expect(takeLegacyDeviceListPreferences(DEVICES_LIST_ID, s)).toBeNull();
  });

  it('markers are independent per list', () => {
    const s = fakeStorage({ [SIZE]: '50' });
    expect(takeLegacyDeviceListPreferences(DEVICES_LIST_ID, s)).not.toBeNull();
    expect(takeLegacyDeviceListPreferences(ORG_DEVICES_LIST_ID, s)).not.toBeNull();
  });

  it('sets the marker even when there was nothing to read', () => {
    const s = fakeStorage();
    expect(takeLegacyDeviceListPreferences(DEVICES_LIST_ID, s)).toBeNull();
    expect(s.getItem(legacyMigrationMarkerKey('devices'))).toBe('1');
    s.setItem(SIZE, '50'); // a later write in the same browser is not adopted
    expect(takeLegacyDeviceListPreferences(DEVICES_LIST_ID, s)).toBeNull();
  });

  it('still returns the read when setItem throws', () => {
    const s = fakeStorage({ [SIZE]: '100' }, { throwSet: true });
    expect(takeLegacyDeviceListPreferences(DEVICES_LIST_ID, s)?.pageSize).toBe(100);
  });

  it('leaves the marker unset when reading the legacy keys fails, so a later visit adopts them', () => {
    const s = fakeStorage({ [SIZE]: '100' });
    const realGet = s.getItem.bind(s);
    let refuse = true;
    s.getItem = (k: string) => {
      if (refuse && k === SIZE) throw new DOMException('denied', 'SecurityError');
      return realGet(k);
    };
    expect(takeLegacyDeviceListPreferences(DEVICES_LIST_ID, s)).toBeNull();
    expect(s.data.has('breeze.list.legacyMigrated.devices')).toBe(false);
    refuse = false;
    expect(takeLegacyDeviceListPreferences(DEVICES_LIST_ID, s)?.pageSize).toBe(100);
    expect(s.data.get('breeze.list.legacyMigrated.devices')).toBe('1');
  });

  it('returns null with no storage and when getItem throws', () => {
    expect(takeLegacyDeviceListPreferences(DEVICES_LIST_ID, null)).toBeNull();
    expect(takeLegacyDeviceListPreferences(DEVICES_LIST_ID, fakeStorage({}, { throwGet: true }))).toBeNull();
  });
});

describe('readLegacyDeviceClass', () => {
  it('returns a valid stored class', () => {
    for (const c of ['agent', 'network', 'manual', 'all']) {
      expect(readLegacyDeviceClass(fakeStorage({ 'breeze.devices.deviceClass': c }))).toBe(c);
    }
  });
  it('returns null for invalid, missing, or throwing storage', () => {
    expect(readLegacyDeviceClass(fakeStorage({ 'breeze.devices.deviceClass': 'bogus' }))).toBeNull();
    expect(readLegacyDeviceClass(fakeStorage())).toBeNull();
    expect(readLegacyDeviceClass(fakeStorage({}, { throwGet: true }))).toBeNull();
    expect(readLegacyDeviceClass(null)).toBeNull();
  });
});

describe('readLegacyDefaultGroupId', () => {
  it('returns a uuid-shaped id only', () => {
    expect(readLegacyDefaultGroupId(fakeStorage({ 'breeze.devices.defaultView': ORG }))).toBe(ORG);
    expect(readLegacyDefaultGroupId(fakeStorage({ 'breeze.devices.defaultView': 'all' }))).toBeNull();
    expect(readLegacyDefaultGroupId(fakeStorage({ 'breeze.devices.defaultView': '' }))).toBeNull();
    expect(readLegacyDefaultGroupId(fakeStorage())).toBeNull();
    expect(readLegacyDefaultGroupId(fakeStorage({}, { throwGet: true }))).toBeNull();
    expect(readLegacyDefaultGroupId(null)).toBeNull();
  });
});

describe('default storage', () => {
  it('uses window.localStorage when none is passed', () => {
    window.localStorage.setItem(SIZE, '25');
    try {
      expect(readLegacyDeviceListPreferences(DEVICES_LIST_ID)?.pageSize).toBe(25);
    } finally {
      window.localStorage.removeItem(SIZE);
    }
  });
});
