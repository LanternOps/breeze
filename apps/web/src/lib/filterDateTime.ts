// One reading of a filter's date-time value, shared by every place that shows
// or writes one: the group editor's value input, the device list's filter bar
// and chips, and the device-group card.
//
// The server compares a date-time filter value against `timestamp` columns
// that hold UTC wall times, so a value with no zone is a UTC time. Here a
// held value is read the same way, shown in the user's own zone, and what the
// user picks is held as a UTC ISO string.

const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const pad = (n: number) => String(n).padStart(2, '0');

/** The instant a held date-time value names, or null when it names none. */
export function heldDateTimeInstant(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  let iso: string;
  if (DATE_ONLY.test(text)) {
    iso = `${text}T00:00:00Z`;
  } else {
    const m = DATE_TIME.exec(text);
    if (!m) return null;
    let zone = (m[3] ?? 'Z').toUpperCase();
    if (zone !== 'Z') {
      const digits = zone.slice(1).replace(':', '');
      zone = `${zone[0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || '00'}`;
    }
    iso = `${m[1]}T${m[2]}${zone}`;
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  // Reject a day or time that rolled over (2026-02-30 is not March 2nd).
  const [y, mo, d] = iso.slice(0, 10).split('-').map(Number);
  const probe = new Date(Date.UTC(y!, mo! - 1, d!));
  if (probe.getUTCMonth() !== mo! - 1 || probe.getUTCDate() !== d) return null;
  return date;
}

/** `YYYY-MM-DDTHH:mm` in the user's zone, for a `datetime-local` input; '' when unreadable. */
export function dateTimeInputValue(value: unknown): string {
  const date = heldDateTimeInstant(value);
  if (!date) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The UTC ISO string for what a `datetime-local` input holds; a cleared input stays ''. */
export function heldDateTimeFromInput(input: string): string {
  if (!input) return input;
  // A `datetime-local` value has no zone, so the Date constructor reads it as local time.
  const date = new Date(input);
  return Number.isNaN(date.getTime()) ? input : date.toISOString();
}

/** A date (no time) is a calendar day: its `YYYY-MM-DD`, with no zone shift; '' when unreadable. */
export function dateInputValue(value: unknown): string {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
  }
  if (typeof value !== 'string') return '';
  const day = value.slice(0, 10);
  return DATE_ONLY.test(day) && heldDateTimeInstant(day) ? day : '';
}

/** Today's date in the user's zone, as `YYYY-MM-DD`. */
export function todayLocalDate(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** How a summary (chip, group card) shows a date-time value: local `YYYY-MM-DD HH:mm`, or the raw text. */
export function formatHeldDateTime(value: unknown): string {
  const shown = dateTimeInputValue(value);
  return shown ? shown.replace('T', ' ') : String(value ?? '');
}
