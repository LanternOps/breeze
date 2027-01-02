// The `filters` value of a list link: a filter group as base64url JSON.
import { filterConditionGroupSchema, type FilterCondition, type FilterConditionGroup } from '@breeze/shared';

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// Pure, isomorphic base64url (unpadded).
function toBase64Url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!, b = bytes[i + 1], c = bytes[i + 2];
    out += B64URL_ALPHABET[a >> 2]! + B64URL_ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    if (b !== undefined) out += B64URL_ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    if (c !== undefined) out += B64URL_ALPHABET[c & 63]!;
  }
  return out;
}

function fromBase64Url(s: string): string {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

const DEVICE_CUSTOM = 'device.custom.';

/** `entry` with each field mapped, in step with `like`, a tree of the same shape. */
function mapFields(entry: unknown, like: unknown, field: (own: string, other: string) => string): unknown {
  if (typeof entry !== 'object' || entry === null) return entry;
  const [e, l] = [entry, (like ?? {})] as Array<Record<string, unknown>>;
  if (Array.isArray(e!.conditions)) {
    const others = Array.isArray(l!.conditions) ? l!.conditions : [];
    return { ...e, conditions: e!.conditions.map((c, i) => mapFields(c, others[i], field)) };
  }
  return typeof e!.field === 'string' ? { ...e, field: field(e!.field, String(l!.field ?? '')) } : entry;
}

/**
 * A filter group as the shared schema reads it, or null. A list of other
 * objects holds its device conditions under `device.`, and the schema knows a
 * custom field only without that prefix (`custom.rack_no`): such a field is
 * validated as the device field it names and kept as it was written.
 */
function readGroup(value: unknown): FilterConditionGroup | null {
  const bare = mapFields(value, value, (own) => (own.startsWith(DEVICE_CUSTOM) ? own.slice('device.'.length) : own));
  const parsed = filterConditionGroupSchema.safeParse(bare);
  return parsed.success ? (mapFields(parsed.data, value, (_own, written) => written) as FilterConditionGroup) : null;
}

export function encodeListFilter(group: FilterConditionGroup | null): string {
  if (!group || !Array.isArray(group.conditions) || group.conditions.length === 0) return '';
  return toBase64Url(JSON.stringify(group));
}

/**
 * What of the user's own edit a link can hold: a row still being built, whose
 * value the schema refuses, stays out. Written as it is, the whole filter would
 * read back as one that cannot be read, and the list would stop on that edit.
 *
 * Only for a filter the user is editing (`useListHashState`'s `update`,
 * `useListFilterHash`). A stored filter (`setFilter` with `stored`), or one from a link, is written whole:
 * without a part of it the list would be wider than what it says. For the same
 * reason an entry no editor makes (no known operator, no field, not a condition
 * at all) stays in here too, so the filter reads back as unreadable.
 */
export function linkableFilter(group: FilterConditionGroup | null): FilterConditionGroup | null {
  if (!group || readGroup(group) !== null) return group;
  const conditions = group.conditions.flatMap((entry): FilterConditionGroup['conditions'] => {
    if (Array.isArray((entry as Partial<FilterConditionGroup> | null)?.conditions)) {
      const kept = linkableFilter(entry as FilterConditionGroup);
      return kept ? [kept] : [];
    }
    return isHalfBuilt(entry as FilterCondition | null) ? [] : [entry];
  });
  return conditions.length > 0 ? { ...group, conditions } : null;
}

/** A condition whose value alone keeps it out of a link: with another value it would go. */
function isHalfBuilt(entry: FilterCondition | null): boolean {
  if (typeof entry !== 'object' || entry === null || entry.value === null) return false;
  return !isLinkable(entry) && isLinkable({ ...entry, value: 'x' });
}

/** The link value of a filter that would not read back, such as a stored rule with a malformed part; null for any other. */
export function unreadableValue(group: FilterConditionGroup | null): string | null {
  const raw = encodeListFilter(group);
  return raw && decodeListFilter(raw) === null ? raw : null;
}

/** Whether a link can hold the condition. */
export const isLinkable = (condition: FilterCondition): boolean =>
  readGroup({ operator: 'AND', conditions: [condition] }) !== null;

/** Null for no value and for one that cannot be read; `parseListHash` tells the two apart. */
export function decodeListFilter(raw: string): FilterConditionGroup | null {
  if (!raw) return null;
  try {
    return readGroup(JSON.parse(fromBase64Url(raw)));
  } catch {
    return null;
  }
}

/** What a filter that cannot be read holds, for an editor that says so. */
export interface DamagedFilter {
  /** The filter without the parts below; null when nothing of it can be read. */
  rest: FilterConditionGroup | null;
  /** What could not be read. A condition's field and operator are there when it names them. */
  parts: DamagedPart[];
}

export type DamagedPart = { kind: 'condition'; field?: string; operator?: string } | { kind: 'group' };

/**
 * Splits the link value of a filter that cannot be read into what can and what
 * cannot. Only to show: `rest` is not what the filter says, so nothing is
 * loaded with it until the person takes it over by editing it. A value that is
 * no filter at all (a cut-off link) has no parts to name.
 */
export function readDamagedFilter(raw: string): DamagedFilter {
  let value: unknown;
  try {
    value = JSON.parse(fromBase64Url(raw));
  } catch {
    return { rest: null, parts: [] };
  }
  const parts: DamagedPart[] = [];
  const read = (entry: unknown): FilterCondition | FilterConditionGroup | null => {
    const e = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    if (!Array.isArray(e.conditions)) {
      // Half a condition and half a group (`conditions: null`) is neither.
      if (!('conditions' in e) && isLinkable(entry as FilterCondition)) return entry as FilterCondition;
      parts.push({
        kind: 'condition',
        ...(typeof e.field === 'string' && e.field !== '' ? { field: e.field } : {}),
        ...(typeof e.operator === 'string' ? { operator: e.operator } : {}),
      });
      return null;
    }
    if (e.conditions.length === 0 || (e.operator !== 'AND' && e.operator !== 'OR')) {
      parts.push({ kind: 'group' });
      return null;
    }
    const conditions = e.conditions.flatMap((c) => read(c) ?? []);
    return conditions.length > 0 ? { operator: e.operator, conditions } : null;
  };
  if (!Array.isArray((value as Partial<FilterConditionGroup> | null)?.conditions)) return { rest: null, parts };
  const rest = read(value) as FilterConditionGroup | null;
  return { rest: rest && readGroup(rest) !== null ? rest : null, parts };
}
