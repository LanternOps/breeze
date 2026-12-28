import { and, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { deviceHardware, deviceNetwork, devices } from '../db/schema';
import { escapeLike } from '../utils/sql';

/**
 * Devices by serial number, IP address and MAC address for the global search
 * (`GET /search?deviceFields=identifiers`). It is a query of its own beside the
 * one that matches names, so a search for a name costs what it did before, and
 * a text that cannot be an identifier starts no second query.
 */

export type DeviceMatchField = 'serialNumber' | 'macAddress' | 'ipAddress';
export type DeviceMatch = { field: DeviceMatchField; value: string };

/** `offset` 1: the text begins with the second digit of a byte (`a:2b:3c`). */
export type MacDigits = { digits: string; offset: 0 | 1 };
export type ParsedDeviceIdentifiers = { serial?: string; ip?: string; mac?: MacDigits };

const MIN_SERIAL_LENGTH = 4;
const MIN_ADDRESS_LENGTH = 3;
const MIN_MAC_DIGITS = 4;
// Without colons `2024`, `cafe` or `dc-01` is far more often a name than a MAC.
const MIN_OTHER_MAC_DIGITS = 6;

const IPV4_PART = /^\d{0,3}(\.\d{0,3}){1,3}$/;
/** All four numbers begun: the address can only begin with it (`10.1.2.3`, `10.1.2.30`). */
const IPV4_FROM_START = /^\d{1,3}(\.\d{1,3}){3}$/;
const WHOLE_MAC_DIGITS = 12;
/** Groups of at most four digits; the last one can be an IPv4 address (`::ffff:10.1.2.3`). */
const IPV6_PART = /^([0-9a-f]{0,4}:)+([0-9a-f]{0,4}|[0-9.]*)$/;
/** Six pairs with colons: nearly always a MAC, so an IPv6 address is only looked for that begins with it. */
const MAC_PAIRS = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
const HEX = /^[0-9a-f]+$/;

/**
 * Digits in groups of two, four or six with one separator between them
 * (`00:1a:2b`, `001a.2b3c`, `001a2b-3c4d5e`), or without any. The first and the
 * last group may be cut short. Four whole numbers with dots are an IPv4 address.
 */
function parseMac(text: string): MacDigits | undefined {
  const digits = text.replace(/[:\-. ]/g, '');
  if (!HEX.test(digits)) return undefined;
  const separator = /[:\-. ]/.exec(text)?.[0];
  if (digits.length < (separator === ':' ? MIN_MAC_DIGITS : MIN_OTHER_MAC_DIGITS)) return undefined;
  if (separator === undefined) return { digits, offset: 0 };

  const groups = text.split(separator);
  const size = Math.max(...groups.map((group) => group.length));
  if (![2, 4, 6].includes(size)) return undefined;
  if (!groups.every((group) => /^[0-9a-f]*$/.test(group))) return undefined;
  if (groups.slice(1, -1).some((group) => group.length !== size)) return undefined;
  if (IPV4_FROM_START.test(text)) return undefined;
  return { digits, offset: groups[0]!.length % 2 === 1 ? 1 : 0 };
}

const isWholeMac = (mac: MacDigits) => mac.offset === 0 && mac.digits.length === WHOLE_MAC_DIGITS;

/** Which identifiers the typed text can be, or null when it can be none. Text that can be a MAC and an IP address is both. */
export function parseDeviceIdentifiers(q: string): ParsedDeviceIdentifiers | null {
  const text = q.trim().toLowerCase();
  const parsed: ParsedDeviceIdentifiers = {};
  if (text.length >= MIN_SERIAL_LENGTH) parsed.serial = q.trim();
  const mac = parseMac(text);
  if (mac) parsed.mac = mac;
  if (text.length >= MIN_ADDRESS_LENGTH && /[0-9a-f]/.test(text) && (IPV4_PART.test(text) || IPV6_PART.test(text))) {
    parsed.ip = text;
  }
  return Object.keys(parsed).length > 0 ? parsed : null;
}

/** The first `length` characters of a text, in every mix of upper and lower case. */
export function beginningsInEitherCase(text: string, length: number): string[] {
  const cases = [...text].slice(0, length).map((c) => [...new Set([c, c.toUpperCase(), c.toLowerCase()])]);
  return cases.reduce((made, next) => made.flatMap((start) => next.map((c) => start + c)), ['']);
}

/**
 * A quick first look at each row, so that the exact comparison is made only for
 * the few rows whose stored text begins with one of `beginnings`.
 */
function beginsWithOneOf(column: PgColumn, beginnings: string[]): SQL {
  return sql`${column} ^@ ANY (ARRAY[${sql.join(beginnings.map((b) => sql`${b}`), sql`, `)}]::text[])`;
}

/**
 * The devices that match, one row each with the best match: a derived table
 * `hit(device_id, field, value, whole)` to join to `devices`. A whole identifier
 * comes before a part of one, then serial number, MAC, IP.
 *
 * `orgCondition` is the caller's own organization condition, repeated on each
 * child table so that its rows are narrowed before they are compared. The join
 * to `devices` still carries every condition of the device search.
 */
export function deviceIdentifierHits(
  identifiers: ParsedDeviceIdentifiers,
  orgCondition: (column: PgColumn) => SQL | undefined,
): SQL {
  const parts: SQL[] = [];
  const { serial, mac, ip } = identifiers;
  // The address can only begin with the text: a quick look at each row, as for a whole MAC.
  const ipBeginning = (column: PgColumn, text: string): SQL | undefined => {
    if (IPV4_FROM_START.test(text)) return sql`${column} ^@ ${text}`;
    return MAC_PAIRS.test(text) ? beginsWithOneOf(column, beginningsInEitherCase(text, 3)) : undefined;
  };
  const holdsIp = (column: PgColumn, text: string): SQL =>
    sql`${column} ILIKE ${`${ipBeginning(column, text) ? '' : '%'}${escapeLike(text)}%`}`;
  if (serial) {
    const stored = sql`upper(btrim(${deviceHardware.serialNumber}))`;
    // Some firmware puts a space in front of the number.
    const beginning = beginsWithOneOf(deviceHardware.serialNumber, [' ', ...beginningsInEitherCase(serial, 3)]);
    parts.push(sql`SELECT ${deviceHardware.deviceId} AS device_id, 'serialNumber' AS field, 1 AS place,
        btrim(${deviceHardware.serialNumber}) AS value, ${stored} = upper(${serial}) AS whole
      FROM ${deviceHardware}
      WHERE ${and(orgCondition(deviceHardware.orgId), isNotNull(deviceHardware.serialNumber), beginning, sql`starts_with(${stored}, upper(${serial}))`)}`);
  }
  // One pass over the interfaces: `00:1a:2b` can be a MAC or an IPv6 address.
  if (mac || ip) {
    const storedMac = sql`translate(lower(${deviceNetwork.macAddress}), ':-. ', '')`;
    // Byte by byte: `1a2b` is not found across the bytes of `a1:a2:b3`. The
    // digits are hexadecimal only (parseMac), so nothing needs escaping.
    const macMatches = mac
      ? sql`coalesce(${storedMac} ~ ${`^${mac.offset ? '.' : ''}(..)*${mac.digits}`}, false)`
      : sql`false`;
    const ipMatches = ip ? sql`coalesce(${holdsIp(deviceNetwork.ipAddress, ip)}, false)` : sql`false`;
    const macBeginning = mac && isWholeMac(mac) ? beginsWithOneOf(deviceNetwork.macAddress, beginningsInEitherCase(mac.digits, 2)) : undefined;
    const addressBeginning = ip ? ipBeginning(deviceNetwork.ipAddress, ip) : undefined;
    // Only when it holds for everything that is searched.
    const beginning = (!mac || macBeginning) && (!ip || addressBeginning) ? or(macBeginning, addressBeginning) : undefined;
    const macWhole = mac && mac.offset === 0 ? sql`${storedMac} = ${mac.digits}` : sql`false`;
    const ipWhole = ip ? sql`lower(${deviceNetwork.ipAddress}) = ${ip}` : sql`false`;
    parts.push(sql`SELECT ${deviceNetwork.deviceId} AS device_id,
        CASE WHEN ${macMatches} THEN 'macAddress' ELSE 'ipAddress' END AS field,
        CASE WHEN ${macMatches} THEN 2 ELSE 3 END AS place,
        CASE WHEN ${macMatches} THEN ${deviceNetwork.macAddress} ELSE ${deviceNetwork.ipAddress} END AS value,
        CASE WHEN ${macMatches} THEN ${macWhole} ELSE ${ipWhole} END AS whole
      FROM ${deviceNetwork}
      WHERE ${and(orgCondition(deviceNetwork.orgId), beginning, sql`(${macMatches} OR ${ipMatches})`)}`);
  }
  if (ip) {
    // The address the agent last called from, as in the search of the Devices list.
    parts.push(sql`SELECT ${devices.id}, 'ipAddress', 4, ${devices.lastSeenIp}, lower(${devices.lastSeenIp}) = ${ip}
      FROM ${devices}
      WHERE ${and(orgCondition(devices.orgId), ipBeginning(devices.lastSeenIp, ip), holdsIp(devices.lastSeenIp, ip))}`);
  }
  return sql`(SELECT DISTINCT ON (found.device_id) found.*
    FROM (${sql.join(parts, sql` UNION ALL `)}) AS found (device_id, field, place, value, whole)
    ORDER BY found.device_id, found.whole DESC, found.place, found.value) AS hit`;
}

/** A whole identifier before a part of one. */
export const deviceIdentifierRank = sql`CASE WHEN hit.whole THEN 0 ELSE 1 END`;
