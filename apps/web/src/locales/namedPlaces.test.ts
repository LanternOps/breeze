import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// A text that sends somebody to another page names it as that page is named in
// the same language, and a text that says what happens says what does happen.
const LANGUAGES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const;

function text(language: string, namespace: string, key: string): string {
  const file = JSON.parse(readFileSync(join(__dirname, language, `${namespace}.json`), 'utf8')) as Record<string, unknown>;
  const value = key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], file);
  if (typeof value !== 'string') throw new Error(`${language}/${namespace}.json has no text ${key}`);
  return value;
}

describe.each(LANGUAGES)('places named in a text: %s', (language) => {
  it('sends the writer of a quote to where the signature is set', () => {
    const place = `→ ${text(language, 'common', 'nav.partner')} → ${text(language, 'settings', 'partnerSettingsPage.tabs.company.label')}`;
    expect(text(language, 'billing', 'quotes.actions.sendConfirm.signaturePreviewLabel')).toContain(place);
  });

  it('sends the writer of a quote to the agreement templates', () => {
    const place = `${text(language, 'common', 'nav.agreements')} → ${text(language, 'billing', 'agreements.tabs.templates')}`;
    const hint = text(language, 'billing', 'quotes.editor.contract.noTemplates');
    expect(hint).toContain(place);
    expect(hint).toMatch(/<templatesLink>.+<\/templatesLink>/);
  });

  it('names the section of the ticket where an approval is asked for, in the text and on the button', () => {
    const section = text(language, 'tickets', 'ticketFocus.details.approvals');
    const message = text(language, 'tickets', 'ticketApproval.errors.approvalRequired');
    // Inside a sentence some languages write it small.
    expect(message.toLocaleLowerCase(language)).toContain(section.toLocaleLowerCase(language));
    expect(text(language, 'tickets', 'ticketApproval.timer.openApprovals')).toContain(section);
  });
});

describe('what a text says will happen', () => {
  it.each(['removeLineMessage', 'removeSectionMessage', 'removeSectionWithLines', 'removeSectionWithLines_one', 'removeSectionWithLines_other'])(
    'says of %s that it can be undone for a moment', (key) => {
      expect(text('en', 'billing', `quotes.editor.confirm.${key}`)).toMatch(/You can undo it for a few seconds\.$/);
      for (const language of LANGUAGES.slice(1)) {
        // The same last sentence in all five questions.
        const line = text(language, 'billing', 'quotes.editor.confirm.removeLineMessage').split(/(?<=\.) /).at(-1)!;
        expect(text(language, 'billing', `quotes.editor.confirm.${key}`), language).toContain(line);
      }
    });

  it('does not say that the organizations are sent an import summary', () => {
    expect(text('en', 'ticketImport', 'close.intro')).not.toMatch(/receive/i);
    expect(text('en', 'ticketImport', 'close.intro')).toMatch(/Nothing is sent/);
  });

  it('describes the ticketing settings of an organization by what is in them', () => {
    expect(text('en', 'settings', 'orgSettingsPage.nav.ticketingDescription')).not.toMatch(/billing/i);
  });

  it('says what cancelling an approval request does to held time', () => {
    const message = text('en', 'tickets', 'ticketApproval.panel.cancelConfirmMessage');
    expect(message).not.toMatch(/stays held until/);
    expect(message).toMatch(/released for billing/);
    expect(message).toMatch(/new request/);
  });
});
