import { describe, expect, it, vi, afterEach } from 'vitest';
import { SUPPORTED_LOCALES } from '@breeze/shared';
import { copyParityProblems } from '../trustCopy';
import { accessCopy, detectAccessLocale } from './accessCopy';

describe('accessCopy', () => {
  it('has full parity across all locales', () => {
    expect(copyParityProblems(accessCopy)).toEqual([]);
  });
  it('translates every non-English locale (no all-English locale)', () => {
    for (const l of SUPPORTED_LOCALES) {
      if (l === 'en') continue;
      expect(accessCopy[l].submit, l).not.toBe(accessCopy.en.submit);
      expect(accessCopy[l].invalid, l).not.toBe(accessCopy.en.invalid);
    }
    expect(accessCopy['fr-CA']).not.toEqual(accessCopy['fr-FR']);
  });
  it('no two languages share a sentence by accident', () => {
    // Words that really are spelled the same in the two languages named. A sentence never belongs here.
    const MAY_BE_EQUAL = new Set([
      'pt|es: Documentos', 'pt|es: Cancelar', 'pt|es: Empresa', 'pt|es: Confirmando…', // Portuguese and Spanish
      'en|fr: Documents', // English and French
    ]);
    const language = (l: string) => l.split('-')[0];
    const textOf = (value: unknown) => (typeof value === 'function' ? (value as (x: string) => string)('X') : String(value));
    const shared: string[] = [];
    const used = new Set<string>();
    SUPPORTED_LOCALES.forEach((a, i) => {
      for (const b of SUPPORTED_LOCALES.slice(i + 1)) {
        if (language(a) === language(b)) continue; // fr-FR and fr-CA are one language
        const textsOfB = new Set(Object.values(accessCopy[b]).map(textOf));
        for (const [key, value] of Object.entries(accessCopy[a])) {
          const text = textOf(value);
          if (!textsOfB.has(text)) continue;
          const entry = `${language(a)}|${language(b)}: ${text}`;
          if (MAY_BE_EQUAL.has(entry)) used.add(entry);
          else shared.push(`${key} (${a} = ${b}): ${text}`);
        }
      }
    });
    expect(shared).toEqual([]);
    expect([...MAY_BE_EQUAL].filter((entry) => !used.has(entry)), 'remove these from MAY_BE_EQUAL').toEqual([]);
  });
  it('interpolates functions', () => {
    expect(accessCopy.en.verified('Acme')).toBe('Request confirmed. Acme will review it.');
    expect(accessCopy.en.expires('Oct 1')).toBe('This link works until Oct 1.');
  });
});

describe('detectAccessLocale', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('picks the first exact supported match', () => {
    vi.stubGlobal('navigator', { languages: ['ja', 'de-DE', 'fr-FR'] });
    expect(detectAccessLocale()).toBe('de-DE');
  });
  it('reads a regional or bare tag as the language we do have', () => {
    vi.stubGlobal('navigator', { languages: ['ja', 'es-MX', 'de-DE'] });
    expect(detectAccessLocale()).toBe('es-419');
  });
  it('falls back to en', () => {
    vi.stubGlobal('navigator', { languages: ['ja', 'nl'] });
    expect(detectAccessLocale()).toBe('en');
  });
});
