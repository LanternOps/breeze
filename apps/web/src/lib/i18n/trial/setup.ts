// A text that is in a catalogue and that no loaded file names fails the test that reads it. Without this a
// person would see the key. (A plural that is asked for without a number is missing with all texts as well.)
import { afterEach, expect } from 'vitest';
import { i18n } from '../index';
import { englishTexts } from '../loadedTexts';
import { catalogues } from '../namedTexts.mjs';

// The tests of this folder read the catalogues themselves, not a part of the application.
if (/\/src\/lib\/i18n\//.test(expect.getState().testPath ?? '')) await import('../everyText');

const all = catalogues();
const notNamed = new Set<string>();
const hasText = (texts: Record<string, unknown>, ns: string, key: string): boolean =>
  ['', '_one', '_other'].some((ending) => typeof `${key}${ending}`.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], texts[ns]) === 'string');

i18n.on('missingKey', (_languages: readonly string[], ns: string, key: string) => {
  for (const one of [ns].flat()) if (hasText(all, one, key) && !hasText(englishTexts, one, key)) notNamed.add(`${one}:${key}`);
});

afterEach(() => {
  const found = [...notNamed];
  notNamed.clear();
  expect(found, 'texts that are read and that no file names (lib/i18n/namedTexts.mjs)').toEqual([]);
});
