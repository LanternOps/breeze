import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** "Execution" of a script, not of a person: what a word-by-word translation makes of it. */
const PUTTING_TO_DEATH: Record<string, RegExp> = {
  'de-DE': /hinricht|hingerichtet/i,
  'es-419': /ajustici|pena capital/i,
  'fr-CA': /mise à mort|peine capitale/i,
  'fr-FR': /mise à mort|peine capitale/i,
  'it-IT': /giustiziat|pena capitale/i,
  'pt-BR': /pena de morte|pena capital/i,
  'tr-TR': /infaz|İnfaz|\bidam\b/i,
};

describe('a run is not an execution of a person', () => {
  it('has a pattern for every translated language', () => {
    const translated = readdirSync(__dirname, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[a-z]{2}-/.test(entry.name)).map((entry) => entry.name);
    expect(Object.keys(PUTTING_TO_DEATH).sort()).toEqual(translated.sort());
  });

  it.each(Object.entries(PUTTING_TO_DEATH))('%s', (locale, pattern) => {
    const hits = readdirSync(join(__dirname, locale)).filter((file) => file.endsWith('.json')).flatMap((file) => (
      readFileSync(join(__dirname, locale, file), 'utf8').split('\n').filter((line) => pattern.test(line)).map((line) => `${file}: ${line.trim()}`)
    ));
    expect(hits).toEqual([]);
  });
});
