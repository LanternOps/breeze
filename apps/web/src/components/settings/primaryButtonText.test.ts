import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expectReadable, PANE_BASES } from '../../testUtils/themeContrast';

/*
 * The main colour is light in the dark theme, and white letters on it are 3.9:1.
 * Every filled main button of these files, measured against the real tokens.
 */
const COMPONENTS = join(import.meta.dirname, '..');
const files = [
  ...['CannedResponsesCard', 'TicketPrioritiesTab', 'TicketStatusesTab', 'TicketCategoriesPage', 'TicketFormsCard',
    'TdSynnexSftpPanel', 'TdSynnexCatalogPanel', 'sendingDomains/AddDomainForm'].map((name) => `settings/${name}.tsx`),
  ...readdirSync(join(COMPONENTS, 'tickets')).filter((file) => file.endsWith('.tsx') && !file.includes('.test.')).map((file) => `tickets/${file}`),
];

const has = (name: string) => new RegExp(`(?:^|\\s)${name}(?:\\s|$)`);
const strings = files.flatMap((file) =>
  [...readFileSync(join(COMPONENTS, file), 'utf8').matchAll(/(["'`])((?:(?!\1)[^\n])*)\1/g)]
    .map((match): [string, string] => [file, match[2]!]));
const buttons = strings.filter(([, classes]) => has('bg-primary').test(classes) && has('text-primary-foreground').test(classes));

describe('letters on a main button', () => {
  // Also where the fill is in a string of its own. The green button is another colour.
  it('are never white', () => {
    expect(strings.filter(([, classes]) => has('text-white').test(classes) && !has('bg-success').test(classes))).toEqual([]);
  });

  it('take the colour for letters on the main colour, in every settings file', () => {
    const found = new Set(buttons.map(([file]) => file));
    expect(files.filter((file) => file.startsWith('settings/') && !found.has(file))).toEqual([]);
  });

  it.each([...new Map(buttons.map((entry) => [entry.join(), entry])).values()])('clear 4.5:1 in both themes: %s %s', (file, classes) =>
    expectReadable(file, classes, [], PANE_BASES));
});
