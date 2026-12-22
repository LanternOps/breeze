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
  if (!group || filterConditionGroupSchema.safeParse(group).success) return group;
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
  filterConditionGroupSchema.safeParse({ operator: 'AND', conditions: [condition] }).success;

/** Null for no value and for one that cannot be read; `parseListHash` tells the two apart. */
export function decodeListFilter(raw: string): FilterConditionGroup | null {
  if (!raw) return null;
  try {
    const parsed = filterConditionGroupSchema.safeParse(JSON.parse(fromBase64Url(raw)));
    return parsed.success ? (parsed.data as FilterConditionGroup) : null;
  } catch {
    return null;
  }
}
