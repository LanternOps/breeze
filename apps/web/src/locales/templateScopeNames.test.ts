import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The pages of templates name one scope, "every customer", with one name.
const ALL: Record<string, string> = {
  en: 'All organizations',
  'de-DE': 'Alle Organisationen',
  'es-419': 'Todas las organizaciones',
  'fr-CA': 'Toutes les organisations',
  'fr-FR': 'Toutes les organisations',
  'it-IT': 'Tutte le organizzazioni',
  'pt-BR': 'Todas as organizações',
  'tr-TR': 'Tüm kuruluşlar',
};
const KEYS = [
  ['ai', 'templatesTab.allOrgs'],
  ['ai', 'templatesTab.partnerWide'],
  ['billing', 'contracts.templatesTab.allOrgs'],
  ['billing', 'contracts.templatesTab.createDialog.allOrganizations'],
  ['checklists', 'templates.allOrganizations'],
  ['deliverables', 'form.checklistTemplateAllOrgs'],
  ['deliverables', 'templates.allOrganizations'],
  ['deliverables', 'templates.ownerScope.allOrganizations'],
] as const;

const text = (locale: string, file: string, key: string): unknown =>
  key.split('.').reduce<any>((node, part) => node?.[part], JSON.parse(readFileSync(resolve(__dirname, locale, `${file}.json`), 'utf8')));

describe('the scope "All organizations" on the pages of templates', () => {
  it.each(Object.entries(ALL))('has one name in %s', (locale, name) => {
    for (const [file, key] of KEYS) expect(text(locale, file, key), `${file}.json ${key}`).toBe(name);
  });

  it('is called the same in the sentences around it', () => {
    for (const [file, key] of [['ai', 'templatesTab.description'], ['deliverables', 'templates.pageDescription'], ['deliverables', 'templates.errors.partnerWideDenied']] as const) {
      expect(text('en', file, key), `${file}.json ${key}`).not.toMatch(/partner-wide|all orgs/i);
      expect(text('en', file, key), `${file}.json ${key}`).toMatch(/all organizations/i);
    }
  });
});
