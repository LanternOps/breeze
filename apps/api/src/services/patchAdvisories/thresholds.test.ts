import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ADVISORY_THRESHOLDS,
  advisoryAggregationEnabled,
  advisoryAutoActivate,
  advisoryThresholds,
  readAdvisoryThresholds,
  __resetAdvisoryThresholdWarningsForTests,
} from './thresholds';

const ENV_KEYS = ['PATCH_ADVISORY_THRESHOLDS', 'PATCH_ADVISORY_AUTO_ACTIVATE', 'PATCH_ADVISORY_AGGREGATION_ENABLED'] as const;

describe('advisory thresholds (#14135, spec §9)', () => {
  const saved: Record<string, string | undefined> = {};
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    __resetAdvisoryThresholdWarningsForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    warn.mockRestore();
  });

  it('defaults are exactly the plan\'s', () => {
    expect(DEFAULT_ADVISORY_THRESHOLDS).toEqual({
      windowDays: 14, removesAppMinPartners: 3, failsMinPartners: 5, failsMinDevices: 50, failsMinRate: 0.3,
      failsRatePartners: 3, minPartnerAgeDays: 30, advisoryDays: 30,
    });
    expect(advisoryThresholds()).toEqual(DEFAULT_ADVISORY_THRESHOLDS);
    process.env.PATCH_ADVISORY_THRESHOLDS = '   ';
    expect(advisoryThresholds()).toEqual(DEFAULT_ADVISORY_THRESHOLDS);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a partial JSON override changes only the keys it names', () => {
    process.env.PATCH_ADVISORY_THRESHOLDS = '{"removesAppMinPartners": 4, "failsMinRate": 0.25}';
    expect(advisoryThresholds()).toEqual({ ...DEFAULT_ADVISORY_THRESHOLDS, removesAppMinPartners: 4, failsMinRate: 0.25 });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['not json', '{removesAppMinPartners: 4'],
    ['an array', '[1, 2]'],
    ['a negative count', '{"removesAppMinPartners": -1}'],
    ['a zero count', '{"failsMinDevices": 0}'],
    ['a fractional count', '{"failsMinPartners": 2.5}'],
    ['a rate above 1', '{"failsMinRate": 1.5}'],
    ['a string value', '{"windowDays": "14"}'],
    ['an unknown key', '{"removesAppMinPartnerz": 4}'],
  ])('%s falls back to all defaults with one warning', (_label, raw) => {
    process.env.PATCH_ADVISORY_THRESHOLDS = raw;
    expect(advisoryThresholds()).toEqual(DEFAULT_ADVISORY_THRESHOLDS);
    expect(advisoryThresholds()).toEqual(DEFAULT_ADVISORY_THRESHOLDS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('PATCH_ADVISORY_THRESHOLDS');
  });

  it('a single-partner floor is never accepted: an advisory needs several partners', () => {
    process.env.PATCH_ADVISORY_THRESHOLDS = '{"removesAppMinPartners": 1}';
    expect(advisoryThresholds()).toEqual(DEFAULT_ADVISORY_THRESHOLDS);
    process.env.PATCH_ADVISORY_THRESHOLDS = '{"failsRatePartners": 6}';
    // More rate partners than failing partners required cannot be met consistently.
    expect(advisoryThresholds()).toEqual(DEFAULT_ADVISORY_THRESHOLDS);
  });

  it('auto-activation is off unless set to true or 1', () => {
    expect(advisoryAutoActivate()).toBe(false);
    for (const v of ['false', '0', 'yes', '', 'on']) {
      process.env.PATCH_ADVISORY_AUTO_ACTIVATE = v;
      expect(advisoryAutoActivate()).toBe(false);
    }
    for (const v of ['true', 'TRUE', ' 1 ']) {
      process.env.PATCH_ADVISORY_AUTO_ACTIVATE = v;
      expect(advisoryAutoActivate()).toBe(true);
    }
  });

  it('aggregation is on unless switched off', () => {
    expect(advisoryAggregationEnabled()).toBe(true);
    process.env.PATCH_ADVISORY_AGGREGATION_ENABLED = '';
    expect(advisoryAggregationEnabled()).toBe(true);
    for (const v of ['false', 'FALSE', '0', 'no', 'off']) {
      process.env.PATCH_ADVISORY_AGGREGATION_ENABLED = v;
      expect(advisoryAggregationEnabled()).toBe(false);
    }
    for (const v of ['true', '1', 'YES', 'on']) {
      process.env.PATCH_ADVISORY_AGGREGATION_ENABLED = v;
      expect(advisoryAggregationEnabled()).toBe(true);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('an unrecognised kill-switch value turns the aggregator off, with one warning', () => {
    process.env.PATCH_ADVISORY_AGGREGATION_ENABLED = 'disabled';
    expect(advisoryAggregationEnabled()).toBe(false);
    expect(advisoryAggregationEnabled()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('PATCH_ADVISORY_AGGREGATION_ENABLED');
  });

  it('readAdvisoryThresholds says whether a set override was usable', () => {
    expect(readAdvisoryThresholds().overrideValid).toBe(true);
    process.env.PATCH_ADVISORY_THRESHOLDS = '{"removesAppMinPartners": 4}';
    expect(readAdvisoryThresholds()).toMatchObject({ overrideValid: true, thresholds: { removesAppMinPartners: 4 } });
    process.env.PATCH_ADVISORY_THRESHOLDS = '{"removesAppMinPartners": 1}';
    expect(readAdvisoryThresholds()).toEqual({ overrideValid: false, thresholds: DEFAULT_ADVISORY_THRESHOLDS });
  });
});
