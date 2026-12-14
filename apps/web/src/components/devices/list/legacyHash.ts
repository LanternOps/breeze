// Adopts the hash keys the current Devices page writes (`filtersV2`,
// `deviceClass`, bare `sort`) into the shared list's keys (`<prefix>.filters`,
// `<prefix>.class`, `<prefix>.sort`). Malformed input never throws; fragments
// this module does not own are kept in their original order.
import {
  filterConditionGroupSchema,
  isDeviceListSortKey,
  type DeviceListClass,
  type DeviceListSortKey,
  type FilterConditionGroup,
} from '@breeze/shared';
import { replaceUrl } from '../../../lib/replaceUrl';
import { decodeFilterFromHash } from '../filterUrl';
import { isOrgIdForHash } from '../orgIdShape';

export interface LegacyDeviceHashState {
  filter: FilterConditionGroup | null;
  sort: { key: DeviceListSortKey; dir: 'asc' | 'desc' } | null;
  cls: DeviceListClass | null;
  /** Always the unprefixed `orgId`: it belongs to the page's organization switcher, not to one list. */
  orgId: string | null;
}

interface Opts {
  prefix?: string;
}

interface Part {
  raw: string;
  key: string;
  value: string | undefined;
}

const CLASSES: readonly string[] = ['agent', 'network', 'manual', 'all'];

function parseParts(hash: string): Part[] {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  return raw
    .split('&')
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf('=');
      return i < 0 ? { raw: p, key: p, value: undefined } : { raw: p, key: p.slice(0, i), value: p.slice(i + 1) };
    });
}

function decodeFilter(value: string | undefined): FilterConditionGroup | null {
  if (!value) return null;
  try {
    const decoded = decodeFilterFromHash(`filtersV2=${value}`);
    if (!decoded) return null;
    const parsed = filterConditionGroupSchema.safeParse(decoded);
    return parsed.success ? (decoded as FilterConditionGroup) : null;
  } catch {
    return null;
  }
}

// `<key>.<dir>`; the key may itself contain dots (`custom.region.asc`).
function parseSort(value: string | undefined): LegacyDeviceHashState['sort'] {
  if (!value) return null;
  const i = value.lastIndexOf('.');
  if (i <= 0) return null;
  const key = value.slice(0, i);
  const dir = value.slice(i + 1);
  if ((dir !== 'asc' && dir !== 'desc') || !isDeviceListSortKey(key)) return null;
  return { key, dir };
}

function parseClass(value: string | undefined): DeviceListClass | null {
  return value !== undefined && CLASSES.includes(value) ? (value as DeviceListClass) : null;
}

function prefixOf(opts?: Opts): string {
  return opts?.prefix ? `${opts.prefix}.` : '';
}

/** Parts after migration, or null when the fragment needs no rewrite. */
function migrate(hash: string, p: string): Part[] | null {
  const parts = parseParts(hash);
  // A new key wins only when its value is usable; a malformed one does not hide a valid legacy value.
  const hasValid = (key: string, parse: (v: string | undefined) => unknown) =>
    parts.some((x) => x.key === key && parse(x.value) !== null);
  const c8Filters = hasValid(`${p}filters`, decodeFilter);
  const c8Class = hasValid(`${p}class`, parseClass);
  const c8Sort = hasValid(`${p}sort`, parseSort);
  let doneFilters = c8Filters;
  let doneClass = c8Class;
  let doneSort = p === '' ? false : c8Sort;
  const out: Part[] = [];
  const emit = (key: string, value: string) => out.push({ raw: `${key}=${value}`, key, value });
  for (const part of parts) {
    if (part.key === 'filtersV2') {
      if (!doneFilters && decodeFilter(part.value)) {
        doneFilters = true;
        emit(`${p}filters`, part.value!);
      }
    } else if (part.key === 'deviceClass') {
      if (!doneClass && parseClass(part.value)) {
        doneClass = true;
        emit(`${p}class`, part.value!);
      }
    } else if (part.key === 'sort') {
      // Bare `sort` is the legacy key; with no prefix it is also the new one.
      if (!doneSort && parseSort(part.value)) {
        doneSort = true;
        emit(`${p}sort`, part.value!);
      }
    } else {
      out.push(part);
    }
  }
  const same = out.length === parts.length && out.every((x, i) => x.raw === parts[i]!.raw);
  return same ? null : out;
}

function stateOf(parts: Part[], p: string): LegacyDeviceHashState {
  // The first usable value of each key.
  const firstValid = <T>(key: string, parse: (v: string | undefined) => T | null): T | null => {
    for (const x of parts) {
      if (x.key !== key) continue;
      const v = parse(x.value);
      if (v !== null) return v;
    }
    return null;
  };
  const orgId = parts.find((x) => x.key === 'orgId')?.value;
  return {
    filter: firstValid(`${p}filters`, decodeFilter),
    sort: firstValid(`${p}sort`, parseSort),
    cls: firstValid(`${p}class`, parseClass),
    orgId: orgId && isOrgIdForHash(orgId) ? orgId : null,
  };
}

/** The new hash (`#a=b&c`, or '' when nothing remains), or null when no change is needed. */
export function rewriteLegacyDeviceHash(hash: string, opts?: Opts): string | null {
  const out = migrate(hash, prefixOf(opts));
  if (!out) return null;
  return out.length > 0 ? `#${out.map((x) => x.raw).join('&')}` : '';
}

/** Effective state (new keys first, then legacy keys) without writing. */
export function readDeviceListHashState(hash: string, opts?: Opts): LegacyDeviceHashState {
  const p = prefixOf(opts);
  return stateOf(migrate(hash, p) ?? parseParts(hash), p);
}

/** Rewrites `window.location.hash` in place when needed and returns the state. */
export function adoptLegacyDeviceHash(opts?: Opts): LegacyDeviceHashState {
  if (typeof window === 'undefined') return { filter: null, sort: null, cls: null, orgId: null };
  const hash = window.location.hash;
  const next = rewriteLegacyDeviceHash(hash, opts);
  if (next !== null) replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
  return readDeviceListHashState(hash, opts);
}

/**
 * The hash with the old keys set from the new ones (C8: the new list writes
 * both), so a link copied from the new list still opens filtered in the old
 * one: `filtersV2` carries the `<prefix>.filters` value (the two encodings are
 * the same base64url JSON) and `deviceClass` the `<prefix>.class` value. An old
 * key whose new key is absent or unusable is removed. Bare `sort` is already
 * shared when there is no prefix and is left alone. Null when nothing changes.
 */
export function mirrorLegacyDeviceHash(hash: string, opts?: Opts): string | null {
  const p = prefixOf(opts);
  const parts = parseParts(hash);
  const firstValid = (key: string, parse: (v: string | undefined) => unknown): string | null => {
    const found = parts.find((x) => x.key === key && parse(x.value) !== null);
    return found?.value ?? null;
  };
  const wanted: Array<[string, string | null]> = [
    ['filtersV2', firstValid(`${p}filters`, decodeFilter)],
    ['deviceClass', firstValid(`${p}class`, parseClass)],
  ];
  let out = parts;
  for (const [key, value] of wanted) {
    const at = out.findIndex((x) => x.key === key);
    const rest = out.filter((x, i) => x.key !== key || i === at);
    if (value === null) {
      out = rest.filter((x) => x.key !== key);
    } else if (at < 0) {
      out = [...rest, { raw: `${key}=${value}`, key, value }];
    } else {
      out = rest.map((x) => (x.key === key ? { raw: `${key}=${value}`, key, value } : x));
    }
  }
  const same = out.length === parts.length && out.every((x, i) => x.raw === parts[i]!.raw);
  if (same) return null;
  return out.length > 0 ? `#${out.map((x) => x.raw).join('&')}` : '';
}
