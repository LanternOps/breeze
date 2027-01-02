import { describe, expect, it, vi } from 'vitest';
import {
  canonicalizeTimezone,
  CURRENT_ZONE_NAMES,
  isValidIanaTimezone,
  listIanaTimezones,
  normalizeTimezone,
  resolveEffectiveTimezone,
  UTC_TIMEZONE,
} from './timezone';

describe('isValidIanaTimezone', () => {
  it('accepts UTC, GMT, and Etc/* zones that Intl.supportedValuesOf omits', () => {
    expect(isValidIanaTimezone('UTC')).toBe(true);
    expect(isValidIanaTimezone('GMT')).toBe(true);
    expect(isValidIanaTimezone('Etc/UTC')).toBe(true);
    expect(isValidIanaTimezone('Etc/GMT+5')).toBe(true);
  });

  it('accepts canonical region zones', () => {
    expect(isValidIanaTimezone('America/New_York')).toBe(true);
    expect(isValidIanaTimezone('Europe/London')).toBe(true);
    expect(isValidIanaTimezone('Australia/Sydney')).toBe(true);
  });

  it('rejects unknown, empty, and non-string values', () => {
    expect(isValidIanaTimezone('Not/AZone')).toBe(false);
    expect(isValidIanaTimezone('')).toBe(false);
    expect(isValidIanaTimezone(undefined)).toBe(false);
    expect(isValidIanaTimezone(null)).toBe(false);
    expect(isValidIanaTimezone(42)).toBe(false);
  });
});

describe('normalizeTimezone', () => {
  it('returns the value when valid', () => {
    expect(normalizeTimezone('America/Chicago')).toBe('America/Chicago');
  });

  it('falls back to UTC for invalid values', () => {
    expect(normalizeTimezone('garbage')).toBe('UTC');
    expect(normalizeTimezone('')).toBe('UTC');
    expect(normalizeTimezone(null)).toBe('UTC');
    expect(normalizeTimezone(undefined)).toBe('UTC');
  });

  it('honors a custom fallback when the primary is invalid', () => {
    expect(normalizeTimezone(null, 'Europe/Berlin')).toBe('Europe/Berlin');
  });

  it('ignores an invalid custom fallback and uses UTC', () => {
    expect(normalizeTimezone(null, 'not-a-zone')).toBe('UTC');
  });
});

describe('canonicalizeTimezone', () => {
  it('folds every casing of the UTC sentinel to the canonical "UTC"', () => {
    expect(canonicalizeTimezone('utc')).toBe('UTC');
    expect(canonicalizeTimezone('Utc')).toBe('UTC');
    expect(canonicalizeTimezone('UTC')).toBe('UTC');
  });

  it('preserves canonical casing for region zones', () => {
    expect(canonicalizeTimezone('America/New_York')).toBe('America/New_York');
    expect(canonicalizeTimezone('Europe/London')).toBe('Europe/London');
  });

  it('returns null for invalid or non-string values', () => {
    expect(canonicalizeTimezone('garbage')).toBeNull();
    expect(canonicalizeTimezone('')).toBeNull();
    expect(canonicalizeTimezone(null)).toBeNull();
    expect(canonicalizeTimezone(undefined)).toBeNull();
    expect(canonicalizeTimezone(42)).toBeNull();
  });
});

// PostgreSQL does not know the former names, and a browser reports them.
describe('a name that a zone had before', () => {
  it.each(Object.entries(CURRENT_ZONE_NAMES))('%s is read as %s', (former, current) => {
    expect(canonicalizeTimezone(former)).toBe(current);
    expect(canonicalizeTimezone(former.toLowerCase())).toBe(current);
    expect(canonicalizeTimezone(former.toUpperCase())).toBe(current);
    expect(canonicalizeTimezone(current)).toBe(current);
    expect(normalizeTimezone(former)).toBe(current);
    expect(normalizeTimezone(null, former)).toBe(current);
    expect(resolveEffectiveTimezone({ orgTz: former })).toBe(current);
  });

  it.each([
    ['US/Mountain', 'America/Denver'],
    ['us/east-indiana', 'America/Indiana/Indianapolis'],
    ['CANADA/ATLANTIC', 'America/Halifax'],
    ['Australia/act', 'Australia/Sydney'],
    ['america/montreal', 'America/Toronto'],
    ['Asia/Dacca', 'Asia/Dhaka'],
    ['GB', 'Europe/London'],
    // Its link leads to Africa/Abidjan, which has the same clock today and another history.
    ['Iceland', 'Atlantic/Reykjavik'],
  ])('%s, which JavaScript takes and does not list, is %s', (former, current) => {
    expect(Intl.supportedValuesOf('timeZone')).not.toContain(former);
    expect(canonicalizeTimezone(former)).toBe(current);
  });

  it('leads to a name that Intl takes here and that has no newer one', () => {
    for (const current of Object.values(CURRENT_ZONE_NAMES)) {
      expect(isValidIanaTimezone(current), current).toBe(true);
      expect(CURRENT_ZONE_NAMES[current], current).toBeUndefined();
    }
  });

  it('is the same zone as its name of today', () => {
    const resolved = (timeZone: string) => new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
    for (const [former, current] of Object.entries(CURRENT_ZONE_NAMES)) expect(resolved(former)).toBe(resolved(current));
  });

  it('stays as it is where the runtime does not know the name of today yet', () => {
    const Original = Intl.DateTimeFormat;
    const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locale, options) {
      if (options?.timeZone === 'Europe/Kyiv') throw new RangeError('Invalid time zone specified: Europe/Kyiv');
      return new Original(locale, options);
    } as typeof Intl.DateTimeFormat);
    try {
      expect(canonicalizeTimezone('Europe/Kiev')).toBe('Europe/Kiev');
      expect(canonicalizeTimezone('Asia/Calcutta')).toBe('Asia/Kolkata');
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps every other name as it is', () => {
    // Europe/Oslo and America/Aruba are links in the IANA data too, and still the names of their places.
    for (const zone of ['GMT', 'Etc/GMT+5', 'EST', 'America/Argentina/Ushuaia', 'Europe/Oslo', 'America/Aruba']) {
      expect(canonicalizeTimezone(zone)).toBe(zone);
    }
  });
});

describe('resolveEffectiveTimezone', () => {
  it('prefers an explicit value over every scope', () => {
    expect(
      resolveEffectiveTimezone({
        explicit: 'America/New_York',
        siteTz: 'America/Chicago',
        orgTz: 'America/Denver',
        partnerTz: 'America/Los_Angeles',
      }),
    ).toBe('America/New_York');
  });

  it('falls through explicit -> site -> org -> partner in order', () => {
    expect(
      resolveEffectiveTimezone({
        siteTz: 'America/Chicago',
        orgTz: 'America/Denver',
        partnerTz: 'America/Los_Angeles',
      }),
    ).toBe('America/Chicago');

    expect(
      resolveEffectiveTimezone({
        orgTz: 'America/Denver',
        partnerTz: 'America/Los_Angeles',
      }),
    ).toBe('America/Denver');

    expect(
      resolveEffectiveTimezone({
        partnerTz: 'America/Los_Angeles',
      }),
    ).toBe('America/Los_Angeles');
  });

  it('falls back to the partner tz when site and org are unset (issue #1318 core)', () => {
    expect(
      resolveEffectiveTimezone({
        explicit: null,
        siteTz: null,
        orgTz: null,
        partnerTz: 'Europe/London',
      }),
    ).toBe('Europe/London');
  });

  it('skips invalid candidates rather than short-circuiting to UTC', () => {
    expect(
      resolveEffectiveTimezone({
        explicit: 'garbage',
        siteTz: '',
        orgTz: 'also-bad',
        partnerTz: 'Asia/Tokyo',
      }),
    ).toBe('Asia/Tokyo');
  });

  it('returns UTC as the last resort when nothing resolves', () => {
    expect(resolveEffectiveTimezone({})).toBe(UTC_TIMEZONE);
    expect(
      resolveEffectiveTimezone({
        explicit: null,
        siteTz: undefined,
        orgTz: '',
        partnerTz: 'nope',
      }),
    ).toBe('UTC');
  });
});

describe('listIanaTimezones', () => {
  it('includes the zones the old hardcoded UI lists were missing (issue #2856)', () => {
    const zones = listIanaTimezones();
    expect(zones).toContain('Europe/Paris');
    expect(zones).toContain('Europe/Madrid');
    expect(zones).toContain('America/Sao_Paulo');
    expect(zones).toContain('Africa/Nairobi');
  });

  it('prepends UTC, which Intl.supportedValuesOf omits', () => {
    expect(listIanaTimezones()[0]).toBe(UTC_TIMEZONE);
  });

  it('is sorted after UTC, deduplicated, and every entry is a valid IANA zone', () => {
    const [first, ...rest] = listIanaTimezones();
    expect(first).toBe(UTC_TIMEZONE);
    expect(new Set(rest).size).toBe(rest.length);
    expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b)));
    expect(rest.every((zone) => isValidIanaTimezone(zone))).toBe(true);
  });

  it('has each renamed zone once, under its name of today and in its place', () => {
    const zones = listIanaTimezones();
    for (const [former, current] of Object.entries(CURRENT_ZONE_NAMES)) {
      expect(zones).not.toContain(former);
      expect(zones.filter((zone) => zone === current)).toEqual([current]);
    }
    expect(zones[zones.indexOf('Asia/Kolkata') - 1]).toBe('Asia/Khandyga');
  });

  it('has a zone once when the runtime lists both of its names', async () => {
    vi.resetModules();
    const spy = vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['Asia/Calcutta', 'Asia/Dubai', 'Asia/Kolkata']);
    try {
      const fresh = await import('./timezone');
      expect(fresh.listIanaTimezones()).toEqual(['UTC', 'Asia/Dubai', 'Asia/Kolkata']);
    } finally {
      spy.mockRestore();
      vi.resetModules();
    }
  });

  it('returns a defensive copy so a caller mutating the result cannot poison the cache', () => {
    const original = listIanaTimezones().length;
    const first = listIanaTimezones();
    first.length = 0;
    expect(listIanaTimezones()).toHaveLength(original);
  });

  it('covers every zone the two legacy hardcoded UI lists offered, even on the fallback path', async () => {
    // The fallback's doc comment promises this; without an assertion the
    // promise silently rots on exactly the runtimes that depend on it.
    const legacy = [
      'UTC', 'America/Los_Angeles', 'America/Denver', 'America/Chicago',
      'America/New_York', 'America/Phoenix', 'America/Anchorage',
      'Pacific/Honolulu', 'Europe/London', 'Europe/Paris', 'Europe/Berlin',
      'Asia/Tokyo', 'Asia/Shanghai', 'Asia/Singapore', 'Australia/Sydney',
    ];
    expect(listIanaTimezones()).toEqual(expect.arrayContaining(legacy));

    vi.resetModules();
    const supported = Intl.supportedValuesOf;
    // @ts-expect-error — simulating an older runtime that lacks the ES2022 API.
    delete Intl.supportedValuesOf;
    try {
      const fresh = await import('./timezone');
      expect(fresh.listIanaTimezones()).toEqual(expect.arrayContaining(legacy));
    } finally {
      Intl.supportedValuesOf = supported;
      vi.resetModules();
    }
  });

  it('does not latch the degraded fallback list into the cache', async () => {
    vi.resetModules();
    const supported = Intl.supportedValuesOf;
    // @ts-expect-error — simulating an older runtime that lacks the ES2022 API.
    delete Intl.supportedValuesOf;
    let fresh: typeof import('./timezone');
    try {
      fresh = await import('./timezone');
      expect(fresh.listIanaTimezones().length).toBeLessThan(100);
    } finally {
      Intl.supportedValuesOf = supported;
    }
    // Caching a failure would pin the short list for the whole process.
    expect(fresh!.listIanaTimezones().length).toBeGreaterThan(100);
    vi.resetModules();
  });

  it('falls back to a broad curated list when Intl.supportedValuesOf is unavailable', async () => {
    // A fresh module instance so the cache built by the tests above does not
    // mask the fallback branch.
    vi.resetModules();
    const supported = Intl.supportedValuesOf;
    // @ts-expect-error — simulating an older runtime that lacks the ES2022 API.
    delete Intl.supportedValuesOf;
    try {
      const fresh = await import('./timezone');
      const zones = fresh.listIanaTimezones();
      expect(zones[0]).toBe(UTC_TIMEZONE);
      // The fallback must not regress to the 10-entry US-centric list that
      // caused the bug — Europe/Paris is the canonical reporter case.
      expect(zones).toContain('Europe/Paris');
      expect(zones.length).toBeGreaterThan(40);
    } finally {
      Intl.supportedValuesOf = supported;
      vi.resetModules();
    }
  });
});
