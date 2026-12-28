import { and, isNotNull, sql, type SQL } from 'drizzle-orm';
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
const IPV6_PART = /^[0-9a-f:]*:[0-9a-f:.]*$/;
const HEX = /^[0-9a-f]+$/;

/**
 * Digits in groups of two, four or six with one separator between them
 * (`00:1a:2b`, `001a.2b3c`, `001a2b-3c4d5e`), or without any. The first and the
 * last group may be cut short. Pairs with dots are an IPv4 address unless they
 * make a whole MAC.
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
  if (separator === '.' && size === 2 && digits.length !== WHOLE_MAC_DIGITS) return undefined;
  return { digits, offset: groups[0]!.length % 2 === 1 ? 1 : 0 };
}

const isWholeMac = (mac: MacDigits) => mac.offset === 0 && mac.digits.length === WHOLE_MAC_DIGITS;

/** Which identifiers the typed text can be, or null when it can be none. */
export function parseDeviceIdentifiers(q: string): ParsedDeviceIdentifiers | null {
  const text = q.trim().toLowerCase();
  const parsed: ParsedDeviceIdentifiers = {};
  if (text.length >= MIN_SERIAL_LENGTH) parsed.serial = q.trim();
  const mac = parseMac(text);
  if (mac) parsed.mac = mac;
  // A whole MAC is not also a piece of an IPv6 address; a part of one can be.
  const wholeMac = mac !== undefined && isWholeMac(mac);
  if (!wholeMac && text.length >= MIN_ADDRESS_LENGTH && /[0-9a-f]/.test(text) && (IPV4_PART.test(text) || IPV6_PART.test(text))) {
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
  const holdsIp = (column: PgColumn, text: string) =>
    IPV4_FROM_START.test(text) ? sql`${column} ^@ ${text}` : sql`${column} ILIKE ${`%${escapeLike(text)}%`}`;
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
    let beginning: SQL | undefined;
    if (mac && isWholeMac(mac)) beginning = beginsWithOneOf(deviceNetwork.macAddress, beginningsInEitherCase(mac.digits, 2));
    else if (ip && IPV4_FROM_START.test(ip)) beginning = holdsIp(deviceNetwork.ipAddress, ip);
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
      WHERE ${and(orgCondition(devices.orgId), holdsIp(devices.lastSeenIp, ip))}`);
  }
  return sql`(SELECT DISTINCT ON (found.device_id) found.*
    FROM (${sql.join(parts, sql` UNION ALL `)}) AS found (device_id, field, place, value, whole)
    ORDER BY found.device_id, found.whole DESC, found.place, found.value) AS hit`;
}

/** Rank of an identifier match on the scale of the names (0 exact, 1 beginning, 2 part): whole, or after every name. */
export const deviceIdentifierRank = sql<number>`CASE WHEN hit.whole THEN 0 ELSE 3 END`;

type Ranked = { id: string; preferred: number; rank: number; match?: DeviceMatch };

/**
 * One list from the devices found by name and those found by an identifier,
 * each already in its own order and cut at `limit`. A device found both ways
 * keeps its better place; equal places put the name first. `beside` holds the
 * devices found by an identifier that did not fit: many similar names must not
 * hide the device whose address was typed.
 */
export function mergeDeviceMatches<T extends Ranked>(byName: T[], byIdentifier: T[], limit: number): { rows: T[]; beside: T[] } {
  const ordered = [...byName, ...byIdentifier].sort((a, b) => a.preferred - b.preferred || a.rank - b.rank);
  const seen = new Set<string>();
  const merged = ordered.filter((row) => !seen.has(row.id) && seen.add(row.id));
  return { rows: merged.slice(0, limit), beside: merged.slice(limit).filter((row) => row.match) };
}
