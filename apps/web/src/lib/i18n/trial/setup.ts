// A text that is in a catalogue and that no loaded file names fails the test that reads it. Without this a
// person would see the key.
import { afterEach, expect } from 'vitest';
import { i18n } from '../index';
import { catalogues } from '../namedTexts.mjs';

const all = catalogues();
const notNamed = new Set<string>();
const hasText = (ns: string, key: string): boolean =>
  ['', '_one', '_other'].some((ending) => typeof `${key}${ending}`.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], all[ns]) === 'string');

i18n.on('missingKey', (_languages: readonly string[], ns: string, key: string) => {
  for (const one of [ns].flat()) if (hasText(one, key)) notNamed.add(`${one}:${key}`);
});

afterEach(() => {
  const found = [...notNamed];
  notNamed.clear();
  expect(found, 'texts that are read and that no file names (lib/i18n/namedTexts.mjs)').toEqual([]);
});
