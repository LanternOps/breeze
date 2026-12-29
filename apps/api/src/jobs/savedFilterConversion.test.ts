import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {},
  hasDbAccessContext: () => false,
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('../services/redis', () => ({ getRedis: () => null, getBullMQConnection: () => ({}) }));

import { MAX_STORED_RULE_DEPTH } from '../services/deviceGroupFilterShape';
import {
  classifySavedFilter,
  conversionBackoffMs,
  parseSavedFilterConditions,
  pickConvertedGroupName,
  savedFilterConversionMode,
} from './savedFilterConversion';

describe('savedFilterConversionMode', () => {
  it('defaults to enforce when unset (#13194 W6a)', () => {
    expect(savedFilterConversionMode({})).toBe('enforce');
    expect(savedFilterConversionMode({ SAVED_FILTER_CONVERSION_MODE: undefined })).toBe('enforce');
  });

  it('treats an empty or blank value as unset, as the Compose files pass `${SAVED_FILTER_CONVERSION_MODE:-}`', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(savedFilterConversionMode({ SAVED_FILTER_CONVERSION_MODE: '' })).toBe('enforce');
    expect(savedFilterConversionMode({ SAVED_FILTER_CONVERSION_MODE: '   ' })).toBe('enforce');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('reads off, report and enforce, case and space insensitive', () => {
    expect(savedFilterConversionMode({ SAVED_FILTER_CONVERSION_MODE: 'off' })).toBe('off');
    expect(savedFilterConversionMode({ SAVED_FILTER_CONVERSION_MODE: ' Enforce ' })).toBe('enforce');
    expect(savedFilterConversionMode({ SAVED_FILTER_CONVERSION_MODE: 'REPORT' })).toBe('report');
  });

  it('warns and runs report for anything else, never the enforce default', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(savedFilterConversionMode({ SAVED_FILTER_CONVERSION_MODE: 'convert' })).toBe('report');
    expect(savedFilterConversionMode({ SAVED_FILTER_CONVERSION_MODE: 'enforced' })).toBe('report');
    expect(savedFilterConversionMode({ SAVED_FILTER_CONVERSION_MODE: 'true' })).toBe('report');
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0]![0]).toContain('running report');
    warn.mockRestore();
  });
});

describe('pickConvertedGroupName', () => {
  it('keeps a free name', () => {
    expect(pickConvertedGroupName('Servers', new Set(['Laptops']))).toEqual({ name: 'Servers', collided: false });
  });

  it('suffixes (2), (3) in turn when the name is taken', () => {
    expect(pickConvertedGroupName('Servers', new Set(['Servers']))).toEqual({ name: 'Servers (2)', collided: true });
    expect(pickConvertedGroupName('Servers', new Set(['Servers', 'Servers (2)']))).toEqual({ name: 'Servers (3)', collided: true });
  });

  it('truncates to 255 characters, keeping the suffix', () => {
    const long = 'x'.repeat(300);
    expect(pickConvertedGroupName(long, new Set()).name).toHaveLength(255);
    const taken = new Set(['x'.repeat(255)]);
    const picked = pickConvertedGroupName(long, taken).name;
    expect(picked).toHaveLength(255);
    expect(picked.endsWith(' (2)')).toBe(true);
  });
});

describe('conversionBackoffMs', () => {
  const HOUR = 60 * 60 * 1000;

  it('doubles from one hour and caps at 24 hours, within ±20% jitter', () => {
    expect(conversionBackoffMs(1, () => 0.5)).toBe(HOUR);
    expect(conversionBackoffMs(2, () => 0.5)).toBe(2 * HOUR);
    expect(conversionBackoffMs(3, () => 0.5)).toBe(4 * HOUR);
    expect(conversionBackoffMs(20, () => 0.5)).toBe(24 * HOUR);
    expect(conversionBackoffMs(1, () => 0)).toBe(0.8 * HOUR);
    expect(conversionBackoffMs(1, () => 1)).toBe(1.2 * HOUR);
    expect(conversionBackoffMs(20, () => 1)).toBe(24 * HOUR);
  });
});

describe('parseSavedFilterConditions', () => {
  it('passes a stored object through', () => {
    const rule = { operator: 'AND', conditions: [] };
    expect(parseSavedFilterConditions(rule)).toEqual({ ok: true, value: rule });
  });

  it('parses a stored JSON string', () => {
    expect(parseSavedFilterConditions('{"operator":"OR","conditions":[]}')).toEqual({ ok: true, value: { operator: 'OR', conditions: [] } });
  });

  it('refuses a string that is not JSON', () => {
    expect(parseSavedFilterConditions('{not json')).toMatchObject({ ok: false });
  });
});

describe('classifySavedFilter, a stored rule nested deeper than a rule may be (#13435)', () => {
  const ROW = { id: '00000000-0000-4000-8000-000000000001', orgId: '11111111-1111-4111-8111-111111111111' };
  const deepText = (levels: number) =>
    '{"operator":"AND","conditions":['.repeat(levels) + '{"field":"hostname","operator":"equals","value":"x"}' + ']}'.repeat(levels);

  it.each([
    ['a stored object', JSON.parse(deepText(20_000))],
    ['stored JSON text', deepText(20_000)],
  ])('is invalid_filter, not a thrown stack overflow: %s', async (_label, conditions) => {
    const result = await classifySavedFilter({ ...ROW, conditions }, null, { idTaken: false });
    expect(result).toEqual({
      ok: false, reason: 'invalid_filter', details: [`The rule is nested more than ${MAX_STORED_RULE_DEPTH} levels deep`],
    });
  });

  it('a rule just past the bound is invalid_filter too', async () => {
    // Each nested group adds two levels (the group and its condition list); the leaf condition adds one.
    const groups = Math.ceil(MAX_STORED_RULE_DEPTH / 2);
    const result = await classifySavedFilter({ ...ROW, conditions: deepText(groups) }, null, { idTaken: false });
    expect(result).toMatchObject({ ok: false, reason: 'invalid_filter' });
  });
});
