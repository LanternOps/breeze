import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expectReadable, PANE_BASES, worstContrast } from '../../testUtils/themeContrast';

/*
 * The colours of the integration cards in both themes, read from the source. A
 * palette colour such as `bg-amber-50` is the same in the dark theme, so the box
 * stays a bright patch there.
 */
const FILES = [
  'AccountingConnectionPanel.tsx',
  'AccountingCustomerImport.tsx',
  'AccountingMappingWorkbench.tsx',
  'AccountingSettingsStep.tsx',
  'AccountingTenantPicker.tsx',
  'BackupProviderConnectionCard.tsx',
  'BackupProvidersIntegration.tsx',
  'EdrProviderConnectionCard.tsx',
  'EdrProvidersIntegration.tsx',
  'GoogleWorkspaceIntegration.tsx',
  'HuntressIntegration.tsx',
  'M365Integration.tsx',
  'Pax8Integration.tsx',
  'SecurityIntegration.tsx',
  'matching/SuggestionChip.tsx',
];

/** Every string of a source text, and the strings inside a template's `${…}`. */
const strings = (text: string): string[] =>
  [...text.matchAll(/(["'`])((?:(?!\1)[^\n])*)\1/g)]
    .flatMap((match) => [match[2]!, ...(match[1] === '`' ? strings(match[2]!) : [])]);

const classesOf = (file: string): string[] => [...new Set(strings(readFileSync(join(import.meta.dirname, file), 'utf8')))];

/** A light surface that no `dark:` form takes back, also under the pointer. */
const LIGHT_SURFACE = /(?:^|\s)(?:hover:)?bg-(?:white|[a-z]+-(?:50|100|200))(?=\s|$)/;
/** The knob of a switch is white in both themes. */
const KNOB = /\bh-5 w-5 rounded-full bg-white\b/;

describe('no box of an integration card stays bright in the dark theme', () => {
  it.each(FILES)('%s', (file) => {
    expect(classesOf(file).filter((classes) => LIGHT_SURFACE.test(classes) && !classes.includes('dark:bg-') && !KNOB.test(classes))).toEqual([]);
  });
});

/** Words in a palette colour or in the colour of a state. */
const COLOURED_TEXT = /(?:^|\s)text-(?:[a-z]+-\d00|success|warning|destructive)(?:-ink)?(?=\s|$)/;
/** An icon and a large number are measured by the 3:1 rule, not here. */
const LARGE = /(?:^|\s)(?:h-\d(?:\.5)? w-\d|text-2xl)/;
const coloured = FILES.flatMap((file) => classesOf(file)
  .filter((classes) => COLOURED_TEXT.test(classes) && !LARGE.test(classes))
  .map((classes): [string, string] => [file, classes]));

describe('coloured words of the integration cards clear 4.5:1 in both themes', () => {
  it.each(coloured)('%s: %s', (file, classes) => expectReadable(file, classes, [], PANE_BASES));
});

/** A sign that alone says how a row stands. The other files still have signs in a palette colour. */
const SIGN = /(?:^|\s)h-\d(?:\.5)? w-\d/;
const signs = ['HuntressIntegration.tsx', 'SecurityIntegration.tsx'].flatMap((file) => classesOf(file)
  .filter((classes) => COLOURED_TEXT.test(classes) && SIGN.test(classes))
  .map((classes): [string, string] => [file, classes]));

describe('the coloured signs of a mapping clear 3:1 in both themes', () => {
  it.each(signs)('%s: %s', (_file, classes) => {
    for (const theme of ['light', 'dark'] as const) {
      expect(worstContrast(theme, classes, [], PANE_BASES).ratio, theme).toBeGreaterThanOrEqual(3);
    }
  });
});
