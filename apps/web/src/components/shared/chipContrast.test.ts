import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expectReadable, PANE_BASES, QUEUE_BASES } from '../../testUtils/themeContrast';
import { CHIP_TONE, SEVERITY_CHIP } from './chipTones';

/*
 * Every coloured text of these pages, measured against the real theme tokens in
 * light and dark mode: chips, notices and buttons on a tint of their own hue,
 * and words in a palette colour or a bare status token on a card.
 */
const COMPONENTS = join(import.meta.dirname, '..');
const FOLDERS = ['security', 'auditBaselines', 'backup', 'webhooks'];
const FILES = [
  'automations/AutomationList.tsx',
  'scripts/ScriptList.tsx',
  'configurationPolicies/featureTabs/FeatureTabShell.tsx',
  'devices/DeviceComplianceTab.tsx',
  'devices/DeviceOverviewState.tsx',
  'devices/filesystem/CleanupRunHistory.tsx',
  'billing/shared/statusPillRoles.ts',
];
/** Changed by other open pull requests. */
const ELSEWHERE = /security\/(SecurityScanManager|PasswordPolicy\w*)\.tsx$/;

const files = [
  ...FOLDERS.flatMap((folder) =>
    readdirSync(join(COMPONENTS, folder), { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('.test.'))
      .map((file) => join(folder, file))),
  ...FILES,
].filter((file) => !ELSEWHERE.test(file));

const HUE = '(?:success|warning|destructive|primary|info|[a-z]+-\\d00)';
const TINT = new RegExp(`(?:^|\\s)bg-(?:${HUE}/\\d+|[a-z]+-(?:50|100))(?:\\s|$)`);
const INK = new RegExp(`(?:^|\\s)text-${HUE}(?:-ink)?(?:\\s|$)`);
const PALETTE_TEXT = /(?:^|\s)text-(?:[a-z]+-\d00|success|warning)(?:\s|$)/;
/** An icon is measured by the 3:1 rule for graphics, not here. */
const ICON = /(?:^|\s)h-\d(?:\.5)? w-\d/;

/** Every string of a source text, and the strings inside a template's `${…}`. */
const strings = (text: string): string[] =>
  [...text.matchAll(/(["'`])((?:(?!\1)[^\n])*)\1/g)]
    .flatMap((match) => [match[2]!, ...(match[1] === '`' ? strings(match[2]!) : [])]);

const coloured = files.flatMap((file) =>
  strings(readFileSync(join(COMPONENTS, file), 'utf8'))
    .filter((classes) => INK.test(classes) && (TINT.test(classes) || (PALETTE_TEXT.test(classes) && !ICON.test(classes))))
    .map((classes): [string, string] => [file, classes]));

describe('chip tones clear 4.5:1 in both themes, also in a hovered or selected row', () => {
  it.each(Object.entries(CHIP_TONE))('%s', (name, classes) => expectReadable(name, classes, [], QUEUE_BASES));
  it.each(Object.entries(SEVERITY_CHIP))('severity %s', (name, classes) => expectReadable(name, classes, [], QUEUE_BASES));
});

describe('coloured text of the listed pages clears 4.5:1 in both themes', () => {
  it('finds the pages', () => expect(files.length).toBeGreaterThan(80));
  it.each([...new Map(coloured.map((entry) => [entry.join(), entry])).values()])('%s: %s', (file, classes) =>
    expectReadable(file, classes, [], PANE_BASES));
});
