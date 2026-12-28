/**
 * Shared validation + coercion for one device custom-field VALUE against its
 * definition. Extracted here (the path #3257's backfill-import plan reserved)
 * so the script write-back path, the value PATCH endpoint and a future
 * importer share one truth about what a field will accept.
 *
 * Deliberately total: it never throws. A malformed `options` jsonb means "no
 * constraint", not "explode" — options are user-authored and two different
 * `choices` shapes are already in the wild (`z.array(z.string())` in the API
 * create validator vs `Array<{label,value}>` in the shared type and the web
 * form).
 */

import { checkPattern, isPatternTooLarge, matchesPattern, MAX_PATTERN_LENGTH, MAX_PATTERN_REPEAT } from './patternEngine';

export type CustomFieldValueRejection =
  | 'invalid_type'
  | 'out_of_range'
  | 'not_a_choice'
  | 'too_long'
  | 'too_short'
  | 'pattern_mismatch'
  | 'required'
  | 'invalid_date';

export interface CustomFieldValidationTarget {
  /** The definition, named in the log when its pattern cannot be checked. */
  id?: string;
  fieldKey: string;
  type: 'text' | 'number' | 'boolean' | 'dropdown' | 'date';
  options: unknown;
  required?: boolean;
}

export type CustomFieldValueResult =
  | { ok: true; value: string | number | boolean | null }
  | { ok: false; reason: CustomFieldValueRejection };

// Matches `customFieldValueSchema` in routes/devices/customFieldValues.ts so a
// script write and a PATCH write have the same ceiling.
const MAX_TEXT_LENGTH = 10_000;

function readOptions(options: unknown): Record<string, unknown> {
  return options !== null && typeof options === 'object' && !Array.isArray(options)
    ? (options as Record<string, unknown>)
    : {};
}

/** Both shipped `choices` shapes, normalised to the stored value strings. */
function readChoices(options: unknown): string[] | null {
  const raw = readOptions(options).choices;
  if (!Array.isArray(raw)) return null;
  const values: string[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      values.push(entry);
    } else if (
      entry !== null &&
      typeof entry === 'object' &&
      typeof (entry as { value?: unknown }).value === 'string'
    ) {
      values.push((entry as { value: string }).value);
    } else {
      return null; // mixed / unrecognised — treat as no constraint
    }
  }
  return values.length > 0 ? values : null;
}

/** A pattern that no value write could check, or that is too large, is refused instead of saved. */
export const UNCHECKABLE_PATTERN_MESSAGE =
  'The pattern cannot be checked: it must be a valid RE2 regular expression, without lookaround or backreferences, '
  + `of at most ${MAX_PATTERN_LENGTH} characters and with repeat counts of at most ${MAX_PATTERN_REPEAT}`;

/** How many patterns that use up the library's memory one request may still try. */
export interface PatternBudget {
  costly: number;
}

/** The pattern a definition carries, when a new rule may not have it. */
export function uncheckablePattern(options: unknown, budget?: PatternBudget): string | null {
  const { pattern } = readOptions(options);
  if (typeof pattern !== 'string' || pattern === '') return null;
  if (isPatternTooLarge(pattern) || (budget && budget.costly <= 0)) return pattern;
  const checked = checkPattern(pattern);
  if (budget && checked === 'too_costly') budget.costly -= 1;
  return checked === 'usable' ? null : pattern;
}

/** Definitions whose pattern could not be checked, so each is logged once. */
const loggedPatterns = new Set<string>();
const MAX_LOGGED_PATTERNS = 1_000;

function logUncheckedPattern(definition: CustomFieldValidationTarget) {
  const key = definition.id ?? definition.fieldKey;
  if (loggedPatterns.has(key) || loggedPatterns.size >= MAX_LOGGED_PATTERNS) return;
  loggedPatterns.add(key);
  console.warn('[custom-fields] the pattern of a field could not be checked, so its values are stored without it', {
    definitionId: definition.id,
    fieldKey: definition.fieldKey,
  });
}

/** Limits that no value can keep are refused instead of saved. */
export const CONTRADICTORY_LIMITS_MESSAGE = 'The minimum cannot be larger than the maximum';

/** The pair of limits that contradict each other, if a definition carries one. */
export function contradictoryLimits(options: unknown): string | null {
  const { min, max, minLength, maxLength } = readOptions(options);
  if (typeof min === 'number' && typeof max === 'number' && min > max) return `value:${min}:${max}`;
  if (typeof minLength === 'number' && typeof maxLength === 'number' && minLength > maxLength) return `length:${minLength}:${maxLength}`;
  return null;
}

/**
 * Why a definition's options cannot be saved, or null. `stored` are the options
 * the definition has now: a problem saved earlier may stay, a new one may not.
 */
export function refusedOptions(options: unknown, stored?: unknown, budget?: PatternBudget): string | null {
  const pattern = uncheckablePattern(options, budget);
  if (pattern !== null && pattern !== readOptions(stored).pattern) return UNCHECKABLE_PATTERN_MESSAGE;
  const limits = contradictoryLimits(options);
  if (limits !== null && limits !== contradictoryLimits(stored)) return CONTRADICTORY_LIMITS_MESSAGE;
  return null;
}

/** No value, or a text of only spaces. */
function isBlank(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

/**
 * What the definition demands of a value that already has the right type. An
 * empty value is a clear: only `required` speaks about it.
 */
function brokenConstraint(
  definition: CustomFieldValidationTarget,
  value: string | number | boolean | null,
): CustomFieldValueRejection | null {
  if (isBlank(value)) {
    if (definition.required === true) return 'required';
    if (value === null || value === '') return null;
  }
  const options = readOptions(definition.options);
  if (definition.type === 'number' && typeof value === 'number') {
    if (typeof options.min === 'number' && value < options.min) return 'out_of_range';
    if (typeof options.max === 'number' && value > options.max) return 'out_of_range';
  }
  if (definition.type === 'dropdown' && typeof value === 'string') {
    const choices = readChoices(definition.options);
    if (choices && !choices.includes(value)) return 'not_a_choice';
  }
  if (definition.type === 'text' && typeof value === 'string') {
    if (typeof options.minLength === 'number' && value.length < options.minLength) return 'too_short';
    if (typeof options.maxLength === 'number' && value.length > options.maxLength) return 'too_long';
    if (typeof options.pattern === 'string' && options.pattern !== '') {
      const matched = matchesPattern(options.pattern, value);
      if (matched === false) return 'pattern_mismatch';
      if (matched === null) logUncheckedPattern(definition);
    }
  }
  return null;
}

/**
 * `stored` is the value the device holds now (undefined or null: none). A value
 * that was accepted before its definition became stricter stays valid until it
 * is changed, so sending it back as it is passes every constraint; a value of
 * the wrong type never does.
 */
export function validateCustomFieldValue(
  definition: CustomFieldValidationTarget,
  raw: unknown,
  stored?: unknown,
): CustomFieldValueResult {
  const coerced = coerceCustomFieldValue(definition, raw);
  if (!coerced.ok || coerced.value === stored) return coerced;
  // Nothing before and nothing now: no value is taken away.
  if ((coerced.value === null || coerced.value === '') && isBlank(stored)) return coerced;
  const reason = brokenConstraint(definition, coerced.value);
  return reason ? { ok: false, reason } : coerced;
}

function coerceCustomFieldValue(
  definition: CustomFieldValidationTarget,
  raw: unknown,
): CustomFieldValueResult {
  if (raw === null || raw === undefined) return { ok: true, value: null };

  // An empty string is the browser's native "cleared" value for a <select>
  // (the blank option) or an <input type="date">, and is how the device-edit
  // UI's dropdown/date editors report a clear (the number editor already
  // normalises its own clear gesture to `null` before it reaches here — see
  // DeviceInfoTab.tsx). Without this, clearing either field type would fail
  // dropdown's `not_a_choice` or date's `invalid_date` instead of clearing.
  if (raw === '' && (definition.type === 'dropdown' || definition.type === 'date')) {
    return { ok: true, value: null };
  }

  const isScalar = typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean';
  if (!isScalar) return { ok: false, reason: 'invalid_type' };

  switch (definition.type) {
    case 'text': {
      const value = String(raw);
      if (value.length > MAX_TEXT_LENGTH) return { ok: false, reason: 'too_long' };
      return { ok: true, value };
    }
    case 'number': {
      // Explicit, though String(true) -> 'true' -> NaN would also reject it:
      // a bare Number(raw) would coerce true to 1, and this states that is wrong.
      if (typeof raw === 'boolean') return { ok: false, reason: 'invalid_type' };
      const trimmed = typeof raw === 'number' ? raw : String(raw).trim();
      // `Number('')` is 0 — an empty string is not a number.
      if (trimmed === '') return { ok: false, reason: 'invalid_type' };
      const value = Number(trimmed);
      if (!Number.isFinite(value)) return { ok: false, reason: 'invalid_type' };
      return { ok: true, value };
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return { ok: true, value: raw };
      const normalized = String(raw).trim().toLowerCase();
      if (normalized === 'true') return { ok: true, value: true };
      if (normalized === 'false') return { ok: true, value: false };
      return { ok: false, reason: 'invalid_type' };
    }
    case 'date': {
      if (typeof raw !== 'string') return { ok: false, reason: 'invalid_date' };
      const parsed = new Date(raw.trim());
      if (Number.isNaN(parsed.getTime())) return { ok: false, reason: 'invalid_date' };
      // Stored as a plain calendar date: the field type is `date`, and keeping
      // a time component would make two writes of the same day unequal and
      // defeat the compare-before-write skip in scriptWriteBack.
      return { ok: true, value: parsed.toISOString().slice(0, 10) };
    }
    case 'dropdown': {
      const value = String(raw);
      if (value.length > MAX_TEXT_LENGTH) return { ok: false, reason: 'too_long' };
      return { ok: true, value };
    }
    default:
      return { ok: false, reason: 'invalid_type' };
  }
}
