import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Every plural category a language requires (CLDR, via Intl.PluralRules) needs
// its own key for each pluralised `printers.*` string, in every locale.
const LOCALES_DIR = __dirname;
const locales = readdirSync(LOCALES_DIR).filter((d) => statSync(join(LOCALES_DIR, d)).isDirectory());
const SUFFIX = /_(zero|one|two|few|many|other)$/;

function printers(locale: string): Record<string, unknown> {
  const json = JSON.parse(readFileSync(join(LOCALES_DIR, locale, 'monitoring.json'), 'utf8')) as { printers: Record<string, unknown> };
  return json.printers;
}

function flatten(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') Object.assign(out, flatten(v as Record<string, unknown>, `${prefix}${k}.`));
    else out[`${prefix}${k}`] = String(v);
  }
  return out;
}

describe('printers plural coverage', () => {
  const baseKeys = (() => {
    const bases = new Set<string>();
    for (const key of Object.keys(flatten(printers('en')))) if (SUFFIX.test(key)) bases.add(key.replace(SUFFIX, ''));
    return [...bases];
  })();

  it('finds the pluralised printers strings', () => {
    expect(baseKeys.length).toBeGreaterThan(0);
  });

  it('covers the eight shipped locales', () => {
    expect([...locales].sort()).toEqual(['de-DE', 'en', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR']);
  });

  it.each(locales)('%s has every required plural form', (locale) => {
    const flat = flatten(printers(locale));
    const categories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
    const missing: string[] = [];
    for (const base of baseKeys) {
      for (const category of categories) if (!(`${base}_${category}` in flat)) missing.push(`${base}_${category}`);
    }
    expect(missing).toEqual([]);
  });
});
