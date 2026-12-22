/** The most the API takes for an SLA target: one year. */
const MAX_SLA_MINUTES = 525_600;

const MINUTES = /^\d+$/;
const HOURS = /^(\d+(?:[.,]\d+)?)\s*h(?:\s*(\d+)\s*(?:m|min)?)?$/i;
const ONLY_MINUTES = /^(\d+)\s*(?:m|min)$/i;

/**
 * An SLA target as typed: minutes ("90", "90m"), or hours with or without
 * minutes ("4h", "1.5h", "1h 30m"). Null for an empty field, which means no
 * target of its own, and undefined for anything else, which must not be saved.
 */
export function parseSlaMinutes(text: string): number | null | undefined {
  const value = text.trim();
  if (value === '') return null;
  const hours = HOURS.exec(value);
  let minutes = Number.NaN;
  if (hours) minutes = Number((Number(hours[1]!.replace(',', '.')) * 60).toFixed(6)) + Number(hours[2] ?? 0);
  else if (MINUTES.test(value)) minutes = Number(value);
  else minutes = Number(ONLY_MINUTES.exec(value)?.[1] ?? Number.NaN);
  return Number.isInteger(minutes) && minutes <= MAX_SLA_MINUTES ? minutes : undefined;
}
