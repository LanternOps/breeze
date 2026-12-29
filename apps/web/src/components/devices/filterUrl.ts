// Reads and encodes the old `#filtersV2=<base64url(JSON.stringify(FilterConditionGroup))>`
// hash key. The key is read for old links (list/legacyHash.ts adopts it into
// `filters`); no page writes it any more (#13863).
import type { FilterConditionGroup } from '@breeze/shared';

const HASH_KEY = 'filtersV2';

// Pure, isomorphic base64url. The old body returned '' when `window` was
// undefined, so any link built from encodeFilterToHash during SSR was silently
// `/devices#` (#3205 W06). Byte-identical to the old btoa path for every
// well-formed input: unescape(encodeURIComponent(s)) IS the UTF-8 byte sequence
// TextEncoder emits.
const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function toBase64Url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!, b = bytes[i + 1], c = bytes[i + 2];
    out += B64URL_ALPHABET[a >> 2]! + B64URL_ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    if (b !== undefined) out += B64URL_ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    if (c !== undefined) out += B64URL_ALPHABET[c & 63]!;
  }
  return out;   // base64url, unpadded — as before
}

function fromBase64Url(s: string): string {
  if (typeof window === 'undefined') return '';
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  return decodeURIComponent(escape(bin));
}

export function encodeFilterToHash(group: FilterConditionGroup | null): string {
  if (!group || group.conditions.length === 0) return '';
  return `${HASH_KEY}=${toBase64Url(JSON.stringify(group))}`;
}

export function decodeFilterFromHash(hash: string): FilterConditionGroup | null {
  if (!hash) return null;
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  for (const part of raw.split('&')) {
    const [k, v] = part.split('=');
    if (k === HASH_KEY && v) {
      try {
        return JSON.parse(fromBase64Url(v)) as FilterConditionGroup;
      } catch {
        return null;
      }
    }
  }
  return null;
}
