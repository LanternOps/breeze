import { describe, expect, it } from 'vitest';

/** Buttons, tabs and headings that were translated without the place where they stand. */
type Messages = { [key: string]: string | Messages };
const files = import.meta.glob<Messages>('./*/*.json', { eager: true, import: 'default' });
const LOCALES = [...new Set(Object.keys(files).map((path) => path.split('/')[1]!))];
const read = (locale: string, ns: string, key: string): string =>
  key.split('.').reduce<unknown>((node, part) => (node as Messages)?.[part], files[`./${locale}/${ns}.json`]) as string;

describe('German', () => {
  it.each([
    // As the message after it: "Vertrag gekündigt".
    ['billing', 'contracts.shared.transition.cancel', 'Kündigen'],
    ['billing', 'quotes.workspace.tabs.editor', 'Bearbeiten'],
    ['billing', 'invoiceWorkspace.tabs.editor', 'Bearbeiten'],
    ['billing', 'quotes.workspace.tabs.detail', 'Details'],
    ['billing', 'invoiceWorkspace.tabs.detail', 'Details'],
    ['billing', 'invoiceEditor.billTo.title', 'Rechnung an'],
    ['billing', 'quotes.editor.liveTotals.dueOnAcceptance', 'Fällig bei Annahme'],
    ['billing', 'quotes.detail.totals.dueOnAcceptance', 'Fällig bei Annahme'],
    ['billing', 'quotes.page.stats.outForSignature', 'Zur Unterschrift versendet'],
    ['common', 'longTail.remediation.RemediationSuggestionsPanel.preview.willRun', 'Wird ausgeführt'],
    ['common', 'longTail.remediation.RemediationSuggestionsPanel.accept', 'Akzeptieren'],
    ['settings', 'partnerSettingsPage.tabs.ticketing.label', 'Ticketing'],
    ['settings', 'orgSettingsPage.nav.ticketing', 'Ticketing'],
  ])('%s %s: %s', (ns, key, word) => expect(read('de-DE', ns, key)).toBe(word));

  it('a quote is accepted, not taken over, also for a screen reader', () => {
    for (const key of ['srUpdated', 'srUpdatedWithTax']) {
      expect(read('de-DE', 'billing', `quotes.editor.liveTotals.${key}`)).toContain('fällig bei Annahme {{due}}');
    }
  });

  it('the page of a policy has one word for a monitor', () => {
    const tab = files['./de-DE/policies.json']!.configurationPolicies as Messages;
    const texts = JSON.stringify((tab.featureTabs as Messages).monitorsTab);
    expect(texts).not.toMatch(/Überwachung/);
    expect(read('de-DE', 'policies', 'configurationPolicies.appliesToPanel.preview.differsFromReach')).toMatch(/Monitore, die nur erkennen/);
  });
});

it.each(['fr-CA', 'fr-FR'])('%s counts "1 sur 5"', (locale) => {
  expect(read(locale, 'common', 'shared.progress.count')).toBe('{{current}} sur {{total}}');
});

it.each(LOCALES)('%s names the right to approve patches in words', (locale) => {
  expect(read(locale, 'patches', 'patchesPage.approvalsPermissionRequired')).not.toMatch(/devices[:.]execute/);
});

// The field has room for about 30 letters beside the two lists, at a window of 1280 px.
it.each(LOCALES)('%s: the hint of the search of the contacts is short', (locale) => {
  expect(read(locale, 'settings', 'contactsCard.filters.search').length).toBeLessThanOrEqual(28);
});
