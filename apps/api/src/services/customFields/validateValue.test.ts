import { describe, it, expect, vi } from 'vitest';
import { refusedOptions, uncheckablePattern, validateCustomFieldValue } from './validateValue';

const text = { fieldKey: 'note', type: 'text' as const, options: null };
const num = { fieldKey: 'slots', type: 'number' as const, options: { min: 0, max: 8 } };
const bool = { fieldKey: 'ready', type: 'boolean' as const, options: null };
const date = { fieldKey: 'expiry', type: 'date' as const, options: null };

describe('validateCustomFieldValue', () => {
  it('accepts a string for text and passes it through', () => {
    expect(validateCustomFieldValue(text, 'hello')).toEqual({ ok: true, value: 'hello' });
  });

  it('coerces number and boolean to text', () => {
    expect(validateCustomFieldValue(text, 42)).toEqual({ ok: true, value: '42' });
    expect(validateCustomFieldValue(text, true)).toEqual({ ok: true, value: 'true' });
  });

  it('rejects a text value over 10000 chars', () => {
    expect(validateCustomFieldValue(text, 'x'.repeat(10001))).toEqual({ ok: false, reason: 'too_long' });
  });

  it('accepts a numeric string for number and returns a number', () => {
    expect(validateCustomFieldValue(num, '4')).toEqual({ ok: true, value: 4 });
  });

  it('rejects a non-numeric string for number', () => {
    expect(validateCustomFieldValue(num, 'four')).toEqual({ ok: false, reason: 'invalid_type' });
  });

  it('rejects a boolean for number rather than coercing true to 1', () => {
    // Number(true) === 1. Without the explicit boolean guard a script emitting
    // a flag for a numeric field silently stores 0/1 instead of being rejected.
    expect(validateCustomFieldValue(num, true)).toEqual({ ok: false, reason: 'invalid_type' });
    expect(validateCustomFieldValue(num, false)).toEqual({ ok: false, reason: 'invalid_type' });
  });

  it('rejects an empty/whitespace string for number rather than coercing to 0', () => {
    // Number('') === 0 and Number('   ') === 0.
    expect(validateCustomFieldValue(num, '')).toEqual({ ok: false, reason: 'invalid_type' });
    expect(validateCustomFieldValue(num, '   ')).toEqual({ ok: false, reason: 'invalid_type' });
  });

  it('rejects non-finite numeric input', () => {
    expect(validateCustomFieldValue(num, Number.NaN)).toEqual({ ok: false, reason: 'invalid_type' });
    expect(validateCustomFieldValue(num, Number.POSITIVE_INFINITY)).toEqual({
      ok: false,
      reason: 'invalid_type',
    });
  });

  it('enforces number min/max from options', () => {
    expect(validateCustomFieldValue(num, 9)).toEqual({ ok: false, reason: 'out_of_range' });
    expect(validateCustomFieldValue(num, -1)).toEqual({ ok: false, reason: 'out_of_range' });
  });

  it('accepts true/false strings for boolean', () => {
    expect(validateCustomFieldValue(bool, 'true')).toEqual({ ok: true, value: true });
    expect(validateCustomFieldValue(bool, 'FALSE')).toEqual({ ok: true, value: false });
  });

  it('rejects an arbitrary string for boolean', () => {
    expect(validateCustomFieldValue(bool, 'yes')).toEqual({ ok: false, reason: 'invalid_type' });
  });

  it('accepts an ISO date and normalises to YYYY-MM-DD', () => {
    expect(validateCustomFieldValue(date, '2026-12-31T00:00:00Z')).toEqual({ ok: true, value: '2026-12-31' });
  });

  it('rejects a non-date string', () => {
    expect(validateCustomFieldValue(date, 'soon')).toEqual({ ok: false, reason: 'invalid_date' });
  });

  it('accepts a dropdown choice in the string-array options shape', () => {
    const dd = { fieldKey: 'tier', type: 'dropdown' as const, options: { choices: ['gold', 'silver'] } };
    expect(validateCustomFieldValue(dd, 'gold')).toEqual({ ok: true, value: 'gold' });
    expect(validateCustomFieldValue(dd, 'bronze')).toEqual({ ok: false, reason: 'not_a_choice' });
  });

  it('accepts a dropdown choice in the {label,value} options shape', () => {
    const dd = {
      fieldKey: 'tier',
      type: 'dropdown' as const,
      options: { choices: [{ label: 'Gold', value: 'gold' }] },
    };
    expect(validateCustomFieldValue(dd, 'gold')).toEqual({ ok: true, value: 'gold' });
    expect(validateCustomFieldValue(dd, 'Gold')).toEqual({ ok: false, reason: 'not_a_choice' });
  });

  it('treats malformed options as no constraint rather than throwing', () => {
    const dd = { fieldKey: 'tier', type: 'dropdown' as const, options: { choices: 'gold' } };
    expect(validateCustomFieldValue(dd, 'anything')).toEqual({ ok: true, value: 'anything' });
  });

  it('passes null through for every type as an explicit clear', () => {
    for (const def of [text, num, bool, date]) {
      expect(validateCustomFieldValue(def, null)).toEqual({ ok: true, value: null });
    }
  });

  it('treats an empty string as a clear for dropdown and date, not a rejection', () => {
    // The device-edit UI's <select> and <input type="date"> editors report a
    // clear as '' (the blank option / an emptied date input), unlike the
    // number editor which already normalises its clear to `null` before
    // submitting. Without this, clearing either field 400s instead of clearing.
    const dd = { fieldKey: 'tier', type: 'dropdown' as const, options: { choices: ['gold', 'silver'] } };
    expect(validateCustomFieldValue(dd, '')).toEqual({ ok: true, value: null });
    expect(validateCustomFieldValue(date, '')).toEqual({ ok: true, value: null });
  });

  it('still rejects an empty string for number and boolean (no clear convention there)', () => {
    expect(validateCustomFieldValue(num, '')).toEqual({ ok: false, reason: 'invalid_type' });
    expect(validateCustomFieldValue(bool, '')).toEqual({ ok: false, reason: 'invalid_type' });
  });

  it('rejects objects and arrays outright', () => {
    expect(validateCustomFieldValue(text, { a: 1 })).toEqual({ ok: false, reason: 'invalid_type' });
    expect(validateCustomFieldValue(text, [1])).toEqual({ ok: false, reason: 'invalid_type' });
  });
});

describe('constraints of the definition', () => {
  const tag = { fieldKey: 'tag', type: 'text' as const, options: { minLength: 3, maxLength: 6, pattern: '^[A-Z]{2}-' } };

  it.each([
    ['A', 'too_short'],
    ['AB-12345', 'too_long'],
    ['abc-1', 'pattern_mismatch'],
  ])('refuses %s as %s', (value, reason) => {
    expect(validateCustomFieldValue(tag, value)).toEqual({ ok: false, reason });
  });

  it('accepts a value that keeps every rule, every time it is checked', () => {
    for (let i = 0; i < 3; i += 1) expect(validateCustomFieldValue(tag, 'AB-12')).toEqual({ ok: true, value: 'AB-12' });
  });

  it('an empty value is a clear: only "required" refuses it', () => {
    expect(validateCustomFieldValue(tag, '')).toEqual({ ok: true, value: '' });
    for (const empty of ['', '  ', null]) {
      expect(validateCustomFieldValue({ ...tag, required: true }, empty, 'AB-12')).toEqual({ ok: false, reason: 'required' });
    }
    expect(validateCustomFieldValue({ ...num, required: true }, null, 4)).toEqual({ ok: false, reason: 'required' });
    expect(validateCustomFieldValue({ ...bool, required: true }, false)).toEqual({ ok: true, value: false });
  });

  it('"required" does not refuse an empty value where there was none', () => {
    const required = { ...tag, required: true };
    for (const before of [undefined, null, '', ' ']) {
      expect(validateCustomFieldValue(required, '', before)).toEqual({ ok: true, value: '' });
      expect(validateCustomFieldValue(required, null, before)).toEqual({ ok: true, value: null });
    }
  });

  it('refuses limits that contradict each other, unless they are stored already', () => {
    const length = { minLength: 10, maxLength: 5 };
    const value = { min: 3, max: 1 };
    for (const options of [length, value]) {
      expect(refusedOptions(options)).toMatch(/minimum/);
      expect(refusedOptions(options, { pattern: 'a' })).toMatch(/minimum/);
      expect(refusedOptions(options, options)).toBeNull();
    }
    expect(refusedOptions({ min: 1, max: 1, minLength: 0 })).toBeNull();
    expect(refusedOptions(null)).toBeNull();
  });

  it('a stored value stays valid until it is changed', () => {
    expect(validateCustomFieldValue(tag, 'x', 'x')).toEqual({ ok: true, value: 'x' });
    expect(validateCustomFieldValue(tag, 'y', 'x')).toEqual({ ok: false, reason: 'too_short' });
    expect(validateCustomFieldValue(num, '99', 99)).toEqual({ ok: true, value: 99 });
    expect(validateCustomFieldValue({ ...tag, required: true }, null)).toEqual({ ok: true, value: null });
  });

  it('a stored pattern that cannot be checked is no constraint', () => {
    const options = { pattern: '(?=x)y' };
    expect(uncheckablePattern(options)).toBe('(?=x)y');
    expect(uncheckablePattern({ pattern: '^a$' })).toBeNull();
    expect(validateCustomFieldValue({ ...tag, options }, 'anything')).toEqual({ ok: true, value: 'anything' });
  });

  it('stores a value whose pattern cannot be checked, and logs that once per field without the value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const field = { ...tag, id: 'definition-1', options: { pattern: '(?=x)y' } };
    for (const value of ['private-1', 'private-2']) {
      expect(validateCustomFieldValue(field, value)).toEqual({ ok: true, value });
    }
    validateCustomFieldValue({ ...field, id: 'definition-2' }, 'private-3');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).toContain('definition-1');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    warn.mockRestore();
  });

  it('refuses a new pattern that is too long or repeats too often, and keeps a stored one', () => {
    for (const pattern of ['a'.repeat(501), '^a{256}$', '^[a-z]{2,300}$']) {
      expect(refusedOptions({ pattern })).toMatch(/500 characters.*255/);
      expect(refusedOptions({ pattern }, { pattern: 'a' })).toMatch(/pattern/);
      expect(refusedOptions({ pattern }, { pattern })).toBeNull();
    }
    expect(refusedOptions({ pattern: '^a{255}$' })).toBeNull();
    // A stored one is still checked.
    expect(validateCustomFieldValue({ ...tag, options: { pattern: '^a{256}$' } }, 'b')).toEqual({ ok: false, reason: 'pattern_mismatch' });
  });
});
