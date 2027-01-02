import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { i18n } from './i18n';
import { formatNumber as formatLocaleNumber } from './i18n/format';
import { formatDate, formatRelativeTime as formatRelative } from './dateTimeFormat';
import { DISPLAY_ACRONYMS } from './displayAcronyms';
import { HttpError } from './httpError';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** In the language of the person. Takes the number alone, so it can be handed to `map` or to an axis as it is. */
export function formatNumber(num: number): string {
  return formatLocaleNumber(num);
}

/**
 * Count + correctly pluralized noun: `plural(1, 'device')` → "1 device",
 * `plural(3, 'finding')` → "3 findings". Pass `pluralWord` for irregular
 * nouns (`plural(2, 'entry', 'entries')`).
 */
export function plural(n: number, word: string, pluralWord?: string): string {
  return `${n} ${n === 1 ? word : (pluralWord ?? `${word}s`)}`;
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/**
 * A size as people read it, in the language of the person: whole bytes, and
 * above them three digits that count ("1.96 GB", "12.3 GB", "384 MB").
 * `missing` stands for a size that is not known.
 */
export function formatBytes(bytes: number | null | undefined, missing = '0 B'): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return missing;
  let value = bytes;
  let unit = 0;
  // From 1023.5 on the number would round to "1,024": the next unit says it shorter.
  while (value >= 1023.5 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  // Decided on the rounded number: 9.999 is written "10.0", not "10.00".
  const digits = unit === 0 || value >= 99.95 ? 0 : value >= 9.995 ? 1 : 2;
  return `${formatLocaleNumber(value, { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${BYTE_UNITS[unit]}`;
}

export function formatSafeDate(value: string | null | undefined, fallback = '-'): string {
  return formatDate(value, { fallback });
}

/**
 * `503`, `503 Service Unavailable`: a status line of a server error. Not a
 * sentence that begins with a number ("500 devices could not be read").
 */
const SERVER_ERROR_LINE = /^5\d\d(?: (?:[A-Z].*|.{0,16}))?$/;

/**
 * The sentence for a failed load, in the language of this moment. A page keeps
 * the error in its state and calls this when it draws: an error can arrive
 * before the language does.
 */
export function friendlyFetchError(err: unknown): string {
  if (!(err instanceof Error)) return i18n.t('common:loadErrors.unexpected');
  const msg = err.message;
  const status = err instanceof HttpError ? err.status : null;
  const is = (code: number) => (status === null ? msg.startsWith(String(code)) : status === code);
  if (msg === 'Failed to fetch' || msg.includes('NetworkError')) return i18n.t('common:loadErrors.network');
  if (is(401)) return i18n.t('common:loadErrors.sessionExpired');
  if (is(403)) return i18n.t('common:loadErrors.forbidden');
  if (is(429)) return i18n.t('common:loadErrors.tooManyRequests');
  if (status === null ? SERVER_ERROR_LINE.test(msg) : status >= 500) return i18n.t('common:loadErrors.server');
  if (msg.includes('Unexpected token') || msg.includes('JSON')) return i18n.t('common:loadErrors.invalidResponse');
  return msg;
}

/**
 * Explicit names for tool and action keys that carry the retired "operator"
 * noun (#10131 §6): the product calls these AI tasks, so humanizing the key
 * would leak the old vocabulary (#10197). The names are in `common:aiToolNames`.
 */
const NAMED_KEYS: ReadonlySet<string> = new Set([
  'operator_plan',
  'list_operator_tasks',
  'get_operator_task',
  'create_operator_task',
  'operator_recipe',
]);

function humanizeKey(key: string): string {
  if (NAMED_KEYS.has(key)) return i18n.t(/* i18n-dynamic */ `common:aiToolNames.${key}`);
  return key
    .split('_')
    .filter((word) => word.length > 0)
    .map((word) => DISPLAY_ACRONYMS[word.toLowerCase()] ?? word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * `sync_edr_data` -> "Sync EDR Data"; `manage_dr_plan (create_plan/add_group)`
 * -> "Manage DR Plan (Create Plan/Add Group)". Each snake_case key — the tool
 * and every action in a trailing list — is humanized on its own: acronyms come
 * from DISPLAY_ACRONYMS and keys in NAMED_KEYS use their explicit name.
 */
export function formatToolName(name: string): string {
  return name.replace(/[A-Za-z0-9_]+/g, humanizeKey);
}

export function formatUptime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || seconds < 0) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/**
 * "5 minutes ago", and the date from a week on, in the language of the person.
 * For times in the past: one a little ahead of this clock reads as "now".
 */
export function formatRelativeTime(date: Date): string {
  const now = new Date();
  const ageMs = Math.max(0, now.getTime() - date.getTime());
  if (ageMs >= WEEK_MS) return formatDate(date);
  // Whole units that have passed: the shared formatter rounds, and 1 h 40 min is not yet two hours.
  const unit = [DAY_MS, HOUR_MS, MINUTE_MS].find((ms) => ageMs >= ms) ?? MINUTE_MS;
  // One full day ago is not always yesterday: on Wednesday morning it can be Monday evening.
  return formatRelative(now.getTime() - Math.floor(ageMs / unit) * unit, { now, numeric: unit === DAY_MS ? 'always' : 'auto' });
}

const HEX_COLOR_REGEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function toFiniteNumber(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

export function sanitizeHexColor(value: string, fallback: string): string {
  if (!HEX_COLOR_REGEX.test(fallback)) {
    return '#000000';
  }

  if (!HEX_COLOR_REGEX.test(value)) {
    return fallback.toLowerCase();
  }

  const normalized = value.length === 4
    ? `#${value
        .slice(1)
        .split('')
        .map((char) => char + char)
        .join('')}`
    : value;

  return normalized.toLowerCase();
}

export function widthPercentClass(percent: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(percent)), 0, 100);
  return `u-w-pct-${clamped}`;
}

export function heightPercentClass(percent: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(percent)), 0, 100);
  return `u-h-pct-${clamped}`;
}

export function paddingLeftPxClass(pixels: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(pixels)), 0, 512);
  return `u-pl-px-${clamped}`;
}

export function marginLeftPxClass(pixels: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(pixels)), 0, 512);
  return `u-ml-px-${clamped}`;
}

export function leftPxClass(pixels: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(pixels)), 0, 2048);
  return `u-left-px-${clamped}`;
}

export function topPxClass(pixels: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(pixels)), 0, 2048);
  return `u-top-px-${clamped}`;
}

export function heightPxClass(pixels: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(pixels)), 0, 1200);
  return `u-h-px-${clamped}`;
}

export function minHeightPxClass(pixels: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(pixels)), 0, 1200);
  return `u-min-h-px-${clamped}`;
}

export function gridColsClass(columns: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(columns)), 1, 24);
  return `u-grid-cols-${clamped}`;
}

export function gridAutoRowsPxClass(rowHeight: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(rowHeight)), 1, 400);
  return `u-grid-auto-rows-px-${clamped}`;
}

export function gapPxClass(gap: number): string {
  const clamped = clamp(Math.round(toFiniteNumber(gap)), 0, 64);
  return `u-gap-px-${clamped}`;
}
