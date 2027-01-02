import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SUPPORTED_LOCALES } from '@breeze/shared';
import { describe, expect, it } from 'vitest';

const LOCALES_DIR = join(__dirname, '../../locales');
const catalogue = (locale: string, name: string) => {
  const root = JSON.parse(readFileSync(join(LOCALES_DIR, locale, `${name}.json`), 'utf8')) as Record<string, unknown>;
  return (key: string): string => {
    const text = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], root);
    if (typeof text !== 'string') throw new Error(`${locale}/${name}.json has no text ${key}`);
    return text;
  };
};

/** The pages and windows of scripts call one thing by one name, in every language. */
describe.each([...SUPPORTED_LOCALES])('the texts of the script pages in %s', (locale) => {
  const text = catalogue(locale, 'scripts');
  const lower = (key: string) => text(key).toLocaleLowerCase(locale);

  it('a hint names a source as the list of sources does', () => {
    expect(text('scriptForm.customFieldHelp.read')).toContain(text('scriptForm.parameterSources.deviceCustomField'));
    expect(text('scriptForm.variables.secretUnavailable')).toContain(text('scriptForm.parameterSources.tenantSecret').split(' (')[0]);
    for (const key of ['notSecret', 'notSecretRow']) {
      expect(text(`scriptForm.parameterBinding.${key}`)).toContain(text('scriptForm.parameterSources.tenantVariable'));
    }
  });

  it('a refused timeout is called what its field is called', () => {
    const field = lower('scriptForm.fields.timeoutSeconds').split(' (')[0];
    for (const key of ['timeoutRequired', 'timeoutWhole', 'timeoutMin', 'timeoutMax']) expect(lower(`scriptForm.validation.${key}`)).toContain(field);
  });

  it('the exit codes have one word for their severity and one for an alert that is held back', () => {
    const severity = lower('scriptForm.fields.severity');
    expect(lower('scriptForm.sections.exitCodeSeverity')).toContain(severity);
    const suppress = text('scriptForm.severity.__suppress__');
    expect(text('scriptForm.exitCodeSeverity.suppressAlert')).toBe(suppress);
    expect(text('scriptForm.exitCodeSeverity.suppressHint').startsWith(suppress)).toBe(true);
  });

  it('the history has one name on the button and on its page', () => {
    expect(text('scriptEditPage.actions.executionHistory')).toBe(text('scriptExecutionsPage.title'));
  });

  it('operating systems are joined with a space on both sides', () => {
    expect(text('scriptExecutionModal.orSeparator')).toMatch(/^ \S+ $/);
  });

  it('the button that unticks the targets does not say that it deletes them', () => {
    expect(text('scriptExecutionModal.actions.clear')).not.toMatch(/^(Borrar|Effacer|Cancella|Löschen|Sil) \(/);
    expect(text('scriptExecutionModal.actions.clear')).not.toBe(`${catalogue(locale, 'common')('actions.delete')} ({{count}})`);
  });

  it('the headings of the group list use one word for organizations', () => {
    const word = { en: 'organizations', 'tr-TR': 'kuruluşlar' }[locale as string];
    if (word) expect([catalogue(locale, 'common')('layout.org.allOrganizations'), text('scriptExecutionModal.groups.otherOrganizations')]).toEqual([expect.stringContaining(word), expect.stringContaining(word)]);
  });
});

describe('German labels', () => {
  const text = catalogue('de-DE', 'scripts');
  it.each([
    'scriptAiInput.actions.stopGenerating', 'scriptExecutionModal.sections.selectDevices',
    'scriptExecutionModal.actions.confirmExecute', 'scriptExecutionModal.confirm.title',
  ])('%s is a label, not an order to the reader', (key) => {
    expect(text(key)).not.toMatch(/\bSie\b/);
  });

  it('the editor is not a publisher', () => {
    expect(text('scriptAiMessages.tool.applied')).not.toMatch(/Herausgeber/);
  });
});
