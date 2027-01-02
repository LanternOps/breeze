import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The setup and the policy of AI for Office cover Excel, Word, PowerPoint and
 * Outlook. Their words name all four or none, and carry no internal notes.
 */
const LOCALES = join(__dirname, '../../locales');
/** "Workbook" as each catalog has said it. */
const WORKBOOK = /workbook|arbeitsmappe|libro de trabajo|cahier d.exercices|classeur|cartella di lavoro|pasta de trabalho|çalışma kitabı/i;
const INTERNAL_NOTE = /plan(o|-)? ?-?4|spec §|§ ?\d/i;

const texts = (value: unknown, path: string): [string, string][] => (typeof value === 'string'
  ? [[path, value]]
  : Object.entries(value as Record<string, unknown>).flatMap(([key, one]) => texts(one, `${path}.${key}`)));

describe.each(readdirSync(LOCALES, { withFileTypes: true }).filter((one) => one.isDirectory()).map((one) => one.name))('%s', (locale) => {
  const { aiForOfficePage, orgsTab, policyEditor } = JSON.parse(readFileSync(join(LOCALES, locale, 'ai.json'), 'utf8'));
  const all = [...texts(aiForOfficePage, 'aiForOfficePage'), ...texts(orgsTab, 'orgsTab'), ...texts(policyEditor, 'policyEditor')];

  it('speaks of no workbook', () => {
    expect(all.filter(([, text]) => WORKBOOK.test(text))).toEqual([]);
  });

  it('names Excel only together with the other three', () => {
    expect(all.filter(([, text]) => /excel/i.test(text) && !(/word/i.test(text) && /powerpoint/i.test(text) && /outlook/i.test(text)))).toEqual([]);
  });

  it('carries no internal note', () => {
    expect(all.filter(([, text]) => INTERNAL_NOTE.test(text))).toEqual([]);
  });
});

// Measured: half of the page at 1024 px has room for about 40 letters, a phone for about 34; a closed list cuts off the rest.
it('the German choices of the policy fit on one line', () => {
  const { policyEditor } = JSON.parse(readFileSync(join(LOCALES, 'de-DE', 'ai.json'), 'utf8'));
  const choices = ['workbookAccessOptions', 'writeOptions', 'userAccessOptions', 'actions'].flatMap((group) => texts(policyEditor[group], group));
  expect(choices.length).toBeGreaterThan(9);
  expect(choices.filter(([, text]) => text.length > 34)).toEqual([]);
});
