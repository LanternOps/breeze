// The `filters` value of a list link: a filter group as base64url JSON.
import { filterConditionGroupSchema, type FilterConditionGroup } from '@breeze/shared';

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
