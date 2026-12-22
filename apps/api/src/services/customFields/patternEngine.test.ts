import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkPattern, isPatternTooLarge, matchesPattern } from './patternEngine';

// Compiles only with most of the library's heap free, and leaves its part
// behind when it does not.
const HEAP_FILLER = '\\p{L}{60}\\p{L}{60}\\p{L}{60}';

describe('custom field pattern engine', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts no timer while it is imported', async () => {
    vi.resetModules();
    const interval = vi.spyOn(globalThis, 'setInterval');
    const engine = await import('./patternEngine');
    expect(interval).not.toHaveBeenCalled();
    expect(engine.matchesPattern('^a$', 'a')).toBe(true);
  });

  it('answers for a pattern, and null for one that is not valid', () => {
    expect(matchesPattern('^[A-Z]{2}-\\d+$', 'AB-12')).toBe(true);
    expect(matchesPattern('^[A-Z]{2}-\\d+$', 'ab-12')).toBe(false);
    expect(matchesPattern('^(?<year>\\d{4})$', '2026')).toBe(true);
    for (const pattern of ['(?=x)y', '(a)\\1', '(', 'a{1001}']) {
      expect(matchesPattern(pattern, 'a')).toBeNull();
      expect(checkPattern(pattern)).toBe('invalid');
    }
    expect(checkPattern('^a$')).toBe('usable');
  });

  it('still refuses a wrong value after 5,000 different patterns were checked and used', () => {
    const wrong: string[] = [];
    for (let i = 0; i < 5_000; i += 1) {
      const pattern = `^(?<tag>T${i}-[a-z]{1,20})$`;
      if (checkPattern(pattern) !== 'usable' || matchesPattern(pattern, `T${i}-ab`) !== true || matchesPattern(pattern, 'T-1') !== false) wrong.push(pattern);
      if (i % 5 === 0 && checkPattern(`(?=x)${i}`) !== 'invalid') wrong.push(`(?=x)${i}`);
    }
    expect(wrong).toEqual([]);
    expect(matchesPattern('^[A-Z]{2}-', 'abc')).toBe(false);
  }, 60_000);

  it('goes on after patterns that use up the memory of the library', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(matchesPattern('^x$', 'y')).toBe(false);
    for (let i = 0; i < 9; i += 1) expect(checkPattern(`${HEAP_FILLER}${i}`)).toBe('too_costly');
    expect(matchesPattern(HEAP_FILLER, 'a')).toBeNull();
    // Remembered: the second answer starts nothing.
    vi.mocked(console.error).mockClear();
    expect(matchesPattern(HEAP_FILLER, 'b')).toBeNull();
    expect(console.error).not.toHaveBeenCalled();
    expect(matchesPattern('^x$', 'y')).toBe(false);
    expect(matchesPattern('^x$', 'x')).toBe(true);
  }, 60_000);

  it.each([
    ['a'.repeat(500), false],
    ['a'.repeat(501), true],
    ['a{255}', false],
    ['a{256}', true],
    ['a{2,256}', true],
    ['a{300,}', true],
    ['a{0,255}', false],
    ['a\\{300}', false],
    ['[{300}]', false],
    ['[]{300}]', false],
    ['[a]{300}', true],
    ['[^\\]]{300}', true],
    ['\\x{1000}', false],
    ['\\p{L}{300}', true],
  ])('says whether %j is too large for a new rule: %s', (pattern, tooLarge) => {
    expect(isPatternTooLarge(pattern)).toBe(tooLarge);
  });
});
