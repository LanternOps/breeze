import { asRecord, asString } from './helpers';
import type { RegistryValue } from './types';

/**
 * Registry data between the agent, the API and the console.
 *
 * The agent sends every value as text and takes text back. A number it cannot
 * parse is stored as 0, and a long value arrives cut, so two rules hold here: a
 * value that was not read exactly says so (`exact: false`), and data that is not
 * exactly what the caller meant never becomes a write command.
 */

/** The agent cuts a value's text at 4,096 bytes and ends it with "..." (`result_limits.go`). */
const AGENT_VALUE_TEXT_BYTES = 4096;
const CUT_MARK = '...';
/** At most this much shorter: the cut never splits a UTF-8 character. */
const UTF8_SLACK_BYTES = 3;

const INTEGER_MAX = { REG_DWORD: 0xffff_ffffn, REG_QWORD: 0xffff_ffff_ffff_ffffn } as const;

/** The decimal digits of a DWORD or QWORD, or null when `value` is not exactly one. */
function exactInteger(type: 'REG_DWORD' | 'REG_QWORD', value: unknown): string | null {
  let parsed: bigint;
  if (typeof value === 'number') {
    // Above 2^53 the digits were already lost when the number was made.
    if (!Number.isSafeInteger(value) || value < 0) return null;
    parsed = BigInt(value);
  } else if (typeof value === 'string' && /^\s*(0x[0-9a-f]+|[0-9]+)\s*$/i.test(value)) {
    parsed = BigInt(value.trim());
  } else {
    return null;
  }
  return parsed <= INTEGER_MAX[type] ? parsed.toString() : null;
}

function presentRegistryValueName(name: string): string {
  return name === '' ? '(Default)' : name;
}

/** Whole bytes in hexadecimal, with or without white space between them. */
function exactHexBytes(value: string): number[] | null {
  const compact = value.replace(/\s+/g, '');
  if (!/^([0-9a-f]{2})*$/i.test(compact)) return null;
  return (compact.match(/../g) ?? []).map((byte) => Number.parseInt(byte, 16));
}

const isByte = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;

const formatBytes = (bytes: number[]): string =>
  bytes.map((byte) => byte.toString(16).padStart(2, '0')).join(' ').toUpperCase();

/** The whole bytes a hexadecimal text starts with: a cut text ends in half a byte, a value left out has none. */
function parseBinaryString(value: string): number[] {
  return exactHexBytes(/^\s*(?:[0-9a-f]{2}\s*)*/i.exec(value)?.[0] ?? '') ?? [];
}

function parseBinaryObject(value: Record<string, unknown>): number[] {
  const sorted = Object.entries(value)
    .filter(([key, val]) => /^\d+$/.test(key) && typeof val === 'number')
    .sort((a, b) => Number.parseInt(a[0], 10) - Number.parseInt(b[0], 10))
    .map(([, val]) => Number(val))
    .filter((num) => Number.isFinite(num) && num >= 0 && num <= 255);
  return sorted;
}

function normalizeRegistryValueData(type: string, data: unknown): string | number | string[] | number[] {
  switch (type) {
    case 'REG_DWORD':
    case 'REG_QWORD': {
      const digits = exactInteger(type, data);
      // Never a rounded number: text that is no number is shown as it came, a
      // number that lost digits is not shown at all.
      if (digits === null) return typeof data === 'string' ? data : '';
      const number = Number(digits);
      return Number.isSafeInteger(number) ? number : digits;
    }
    case 'REG_MULTI_SZ': {
      if (Array.isArray(data)) {
        return data.map((entry) => String(entry));
      }
      if (typeof data === 'string') {
        return data
          .split(/\r?\n|\u0000/g)
          .map((entry) => entry.trim())
          .filter(Boolean);
      }
      return [];
    }
    case 'REG_BINARY': {
      if (Array.isArray(data)) {
        return data
          .map((entry) => (typeof entry === 'number' ? entry : Number(entry)))
          .filter((num) => Number.isFinite(num) && num >= 0 && num <= 255);
      }
      if (typeof data === 'string') {
        return parseBinaryString(data);
      }
      const record = asRecord(data);
      if (record) return parseBinaryObject(record);
      return [];
    }
    default:
      if (typeof data === 'string') return data;
      if (typeof data === 'number') return String(data);
      return String(data ?? '');
  }
}

/** Whether the data the agent sent is the whole value, in a type that can be written back. */
function wasReadExactly(type: string, data: unknown): boolean {
  switch (type) {
    case 'REG_DWORD':
    case 'REG_QWORD':
      return exactInteger(type, data) !== null;
    case 'REG_BINARY':
      if (typeof data === 'string') return exactHexBytes(data) !== null;
      return Array.isArray(data) && data.every(isByte);
    case 'REG_SZ':
    case 'REG_EXPAND_SZ':
    case 'REG_MULTI_SZ': {
      if (type === 'REG_MULTI_SZ' && Array.isArray(data)) return data.every((entry) => typeof entry === 'string');
      if (typeof data !== 'string') return false;
      if (/^<omitted: registry value is \d+ bytes/.test(data)) return false;
      // Characters the agent could not decode would be written back as this one.
      if (data.includes('\uFFFD')) return false;
      // White space around a line is lost on the way to the console, and in the agent's write.
      if (type === 'REG_MULTI_SZ' && data.split('\n').some((line) => line !== line.trim())) return false;
      const cut = data.endsWith(CUT_MARK)
        && Buffer.byteLength(data, 'utf8') >= AGENT_VALUE_TEXT_BYTES - UTF8_SLACK_BYTES;
      return !cut;
    }
    default:
      return false;
  }
}

export function mapRegistryValueFromAgent(value: unknown): RegistryValue | null {
  const record = asRecord(value);
  if (!record) return null;

  const name = asString(record.name);
  const type = asString(record.type);
  if (name === undefined || !type) return null;

  return {
    name: presentRegistryValueName(name),
    type: type as RegistryValue['type'],
    data: normalizeRegistryValueData(type, record.data),
    exact: wasReadExactly(type, record.data),
    ...(type === 'REG_QWORD' ? { dataText: exactInteger(type, record.data) } : {})
  };
}

/** The text the agent stores for `data`, or null when it would not store exactly that. */
export function registryDataForDevice(type: RegistryValue['type'], data: unknown): string | null {
  switch (type) {
    case 'REG_DWORD':
    case 'REG_QWORD':
      return exactInteger(type, data);
    case 'REG_BINARY': {
      if (typeof data === 'string') {
        const bytes = exactHexBytes(data);
        return bytes && formatBytes(bytes);
      }
      // A typed array arrives as an object of its indexes.
      const record = asRecord(data);
      const bytes = Array.isArray(data)
        ? data
        : record && Object.keys(record).map((_, index) => record[String(index)]);
      return bytes && bytes.every(isByte) ? formatBytes(bytes) : null;
    }
    case 'REG_MULTI_SZ':
      return Array.isArray(data) ? data.map((entry) => String(entry)).join('\n') : textOf(data);
    default:
      return textOf(data);
  }
}

const textOf = (data: unknown): string | null =>
  typeof data === 'string' || typeof data === 'number' ? String(data) : null;

/** Whether the agent's answer to a read of the value is, exactly, what the edit started from. */
export function registryValueUnchanged(
  stdout: string | undefined,
  expected: { type: RegistryValue['type']; data: unknown },
): boolean {
  let record: Record<string, unknown> | null | undefined;
  try {
    record = asRecord(JSON.parse(stdout || '{}'));
  } catch (error) {
    console.error('Failed to parse agent response for registry value before a write:', error);
    return false;
  }
  if (!record || record.type !== expected.type || !wasReadExactly(expected.type, record.data)) return false;
  // Both in the form the console is given and sends back.
  const inOneForm = (data: unknown) =>
    registryDataForDevice(expected.type, normalizeRegistryValueData(expected.type, data));
  const then = inOneForm(expected.data);
  return then !== null && inOneForm(record.data) === then;
}
