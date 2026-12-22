// Reads what the current Devices page keeps in localStorage and shapes it as
// ListPreferences for the shared list. Legacy keys are never modified or
// deleted (the old list keeps reading them); nothing here throws.
import {
  DEVICE_LIST_COLUMN_IDS,
  isDeviceListSortKey,
  listPreferencesSchema,
  type DeviceListClass,
  type ListPreferences,
} from '@breeze/shared';
import {
  DEVICES_PAGE_COLUMN_PRESET,
  ORG_TAB_COLUMN_PRESET,
  type ColumnPreset,
} from '../columnVisibility';
import { isOrgIdForHash } from '../orgIdShape';

export const DEVICES_LIST_ID = 'devices';
export const ORG_DEVICES_LIST_ID = 'org.devices';
export type LegacyDeviceListId = typeof DEVICES_LIST_ID | typeof ORG_DEVICES_LIST_ID;

const CUSTOM_COLUMNS_KEY = 'breeze.devices.customColumns';
const PAGE_SIZE_KEY = 'breeze.devices.pageSize';
const DEVICE_CLASS_KEY = 'breeze.devices.deviceClass';
const DEFAULT_GROUP_KEY = 'breeze.devices.defaultView';
const MAX_COLUMNS = 120;
const VALID_SIZES: readonly number[] = [10, 25, 50, 100, 200];
const CLASSES: readonly string[] = ['agent', 'network', 'manual', 'all'];
const CATALOG: readonly string[] = DEVICE_LIST_COLUMN_IDS;

type Column = ListPreferences['columns'][number];

export function legacyMigrationMarkerKey(listId: LegacyDeviceListId): string {
  return `breeze.list.legacyMigrated.${listId}`;
}

function resolveStorage(storage: Storage | null | undefined): Storage | null {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function presetColumns(preset: ColumnPreset): Column[] {
  return DEVICE_LIST_COLUMN_IDS.map((id) => ({ id, visible: (preset.defaultVisible as readonly string[]).includes(id) }));
}

// Same merge as columnVisibility.ts readColumns, plus the all-hidden fallback.
function mergeColumns(stored: unknown, preset: ColumnPreset): Column[] {
  const defaults = presetColumns(preset);
  const defaultOf = (id: string) => defaults.find((c) => c.id === id)!.visible;
  const list = isRecord(stored) && Array.isArray(stored.columns) ? stored.columns : null;
  if (!list) return defaults;
  const seen = new Set<string>();
  const result: Column[] = [];
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !CATALOG.includes(entry.id) || seen.has(entry.id)) continue;
    seen.add(entry.id);
    result.push({ id: entry.id, visible: typeof entry.visible === 'boolean' ? entry.visible : defaultOf(entry.id) });
  }
  if (result.length === 0) return defaults;
  for (const c of defaults) if (!seen.has(c.id)) result.push(c);
  if (!result.some((c) => c.visible)) return defaults;
  return result.map((c) => (c.id === 'hostname' ? { ...c, visible: true } : c));
}

function customColumns(stored: unknown): Column[] {
  if (!isRecord(stored) || !Array.isArray(stored.fieldKeys)) return [];
  const seen = new Set<string>();
  const out: Column[] = [];
  for (const k of stored.fieldKeys) {
    if (typeof k !== 'string' || seen.has(k) || !isDeviceListSortKey(`custom.${k}`)) continue;
    seen.add(k);
    out.push({ id: `custom.${k}`, visible: true });
  }
  return out;
}

function mapPageSize(raw: string | null): ListPreferences['pageSize'] {
  const n = raw === null ? NaN : Number(raw);
  if (n === 500) return 200;
  return (VALID_SIZES.includes(n) ? n : 10) as ListPreferences['pageSize'];
}

type LegacyRead = { prefs: ListPreferences | null; storageFailed: boolean };

function readLegacy(listId: LegacyDeviceListId, s: Storage): LegacyRead {
  const preset = listId === ORG_DEVICES_LIST_ID ? ORG_TAB_COLUMN_PRESET : DEVICES_PAGE_COLUMN_PRESET;
  let rawColumns: string | null;
  let rawCustom: string | null;
  let rawSize: string | null;
  try {
    rawColumns = s.getItem(preset.storageKey);
    rawCustom = s.getItem(CUSTOM_COLUMNS_KEY);
    rawSize = s.getItem(PAGE_SIZE_KEY);
  } catch {
    return { prefs: null, storageFailed: true };
  }
  if (rawColumns === null && rawCustom === null && rawSize === null) return { prefs: null, storageFailed: false };
  try {
    const columns = [...mergeColumns(parseJson(rawColumns), preset), ...customColumns(parseJson(rawCustom))].slice(0, MAX_COLUMNS);
    const checked = listPreferencesSchema.safeParse({ v: 1 as const, columns, pageSize: mapPageSize(rawSize) });
    return { prefs: checked.success ? checked.data : null, storageFailed: false };
  } catch {
    return { prefs: null, storageFailed: false };
  }
}

/** What the current page stored for this list, shaped as ListPreferences; null when it stored nothing. */
export function readLegacyDeviceListPreferences(
  listId: LegacyDeviceListId,
  storage?: Storage | null,
): ListPreferences | null {
  const s = resolveStorage(storage);
  return s ? readLegacy(listId, s).prefs : null;
}

/**
 * One-shot read: null once the marker is set; otherwise reads and sets the
 * marker. The marker is per browser, not per account, so a second account in
 * the same browser starts from defaults. A read the storage refused leaves the
 * marker unset, so a later visit tries again.
 */
export function takeLegacyDeviceListPreferences(
  listId: LegacyDeviceListId,
  storage?: Storage | null,
): ListPreferences | null {
  const s = resolveStorage(storage);
  if (!s) return null;
  const markerKey = legacyMigrationMarkerKey(listId);
  try {
    if (s.getItem(markerKey) !== null) return null;
  } catch {
    return null;
  }
  const { prefs, storageFailed } = readLegacy(listId, s);
  if (storageFailed) return null;
  try {
    s.setItem(markerKey, '1');
  } catch {
    // Marker is best effort; the read still stands.
  }
  return prefs;
}

export function readLegacyDeviceClass(storage?: Storage | null): DeviceListClass | null {
  const s = resolveStorage(storage);
  if (!s) return null;
  try {
    const v = s.getItem(DEVICE_CLASS_KEY);
    return v !== null && CLASSES.includes(v) ? (v as DeviceListClass) : null;
  } catch {
    return null;
  }
}

export function readLegacyDefaultGroupId(storage?: Storage | null): string | null {
  const s = resolveStorage(storage);
  if (!s) return null;
  try {
    const v = s.getItem(DEFAULT_GROUP_KEY);
    return v !== null && isOrgIdForHash(v) ? v : null;
  } catch {
    return null;
  }
}
