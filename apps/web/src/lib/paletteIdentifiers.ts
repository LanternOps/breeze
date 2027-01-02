/**
 * Whether the palette asks `GET /search` for devices by serial number and
 * address (`deviceFields=identifiers`), and when. The API decides what matches
 * (`apps/api/src/routes/searchDeviceIdentifiers.ts`); this only keeps a request
 * from being sent for nothing, and a slow one from holding up the names.
 *
 * - `none`: the text is too short to be one.
 * - `at-once`: a serial number or a whole address, quick to find; it goes with
 *   the search by name.
 * - `after-names`: it can be a part of an address, which every network interface
 *   is compared with; the names are shown first.
 */
export type IdentifierLookup = 'none' | 'at-once' | 'after-names';

const MIN_SERIAL_LENGTH = 4;
const IPV4_PART = /^\d{0,3}(\.\d{0,3}){1,3}$/;
const IPV4_WHOLE = /^\d{1,3}(\.\d{1,3}){3}$/;
const ADDRESS_CHARACTERS = /^[0-9a-f:\-. ]+$/;
/** Not `001a:2b3c:4d5e`: groups of four with colons are also a part of an IPv6 address. */
const MAC_WHOLE = /^([0-9a-f]{2}([:\-. ][0-9a-f]{2}){5}|[0-9a-f]{4}([\-. ][0-9a-f]{4}){2}|[0-9a-f]{6}[:\-. ]?[0-9a-f]{6})$/;

export function identifierLookup(query: string): IdentifierLookup {
  const text = query.trim().toLowerCase();
  const digits = text.replace(/[:\-. ]/g, '').length;
  if (digits === 0) return 'none';
  if (IPV4_PART.test(text)) {
    if (IPV4_WHOLE.test(text)) return 'at-once';
    // `10.1` is still too common to look through every interface for.
    return text.split('.').length > 2 ? 'after-names' : 'none';
  }
  if (ADDRESS_CHARACTERS.test(text)) {
    if (MAC_WHOLE.test(text)) return 'at-once';
    if (text.includes(':')) return digits >= 4 || text.includes('::') ? 'after-names' : 'none';
    if (digits >= 6) return 'after-names';
  }
  return text.length >= MIN_SERIAL_LENGTH ? 'at-once' : 'none';
}
