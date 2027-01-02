import { describe, expect, it } from 'vitest';

import { copyFor } from '../windows/callerVerifyMessages';
import { CATALOG_LOCALES, catalogLocaleFor, englishCatalog, resolveLocale, translate } from './index';
import { PROMPT_LOCALES } from '@prompt-catalog/negotiate';

const localeFiles = import.meta.glob('../locales/*.json', { import: 'default', eager: true }) as Record<
  string,
  Record<string, string>
>;
const catalogFor = (locale: string): Record<string, string> => {
  const hit = Object.entries(localeFiles).find(([k]) => k.endsWith(`/${locale}.json`));
  expect(hit, `${locale}.json missing`).toBeDefined();
  return hit![1];
};

const shellSources = import.meta.glob('../components/shell/*.tsx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const params = (s: string) => [...s.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map((m) => m[1]).sort();

describe('Helper catalogs', () => {
  it('ships the canonical English catalog and at least one non-English catalog', () => {
    expect(CATALOG_LOCALES).toContain('en');
    expect(CATALOG_LOCALES.filter((l) => l !== 'en').length).toBeGreaterThanOrEqual(1);
  });

  it('CATALOGS has the eight shared locales', () => {
    expect([...CATALOG_LOCALES].sort()).toEqual([...PROMPT_LOCALES].sort());
  });

  it.each(PROMPT_LOCALES.filter((l) => l !== 'en'))(
    '%s has exactly the English keys and the same placeholders',
    (locale) => {
      const en = englishCatalog as Record<string, string>;
      const cat = catalogFor(locale);
      expect(Object.keys(cat).sort()).toEqual(Object.keys(en).sort());
      for (const key of Object.keys(en)) {
        expect(cat[key]!.trim(), `${locale} ${key}`).not.toBe('');
        expect(params(cat[key]!), `${locale} ${key}`).toEqual(params(en[key]!));
      }
    },
  );

  it('no component under src/components/shell renders a bare English literal', () => {
    // The strings the shell used to hard-code (W01 Task 1). Each pattern is
    // the rendered form, not a comparison like `status === 'online'`.
    const literals: [string, RegExp][] = [
      ['relative time', /'Just now'|m ago`|h ago`|d ago`/],
      ['Untitled', /'Untitled'/],
      ['turns', / turns`/],
      ['online/offline', /\? 'online' :|'offline'\)|`offline /],
      ['device info failure', /'Failed to load device info'/],
      ['Thinking', />Thinking</],
      ['Send', />\s*Send\s*</],
      ['tool indicator', /`Using \$\{|'Checking your system|`Used \$\{|'Checked your system|Couldn't use|Couldn't check/],
    ];
    expect(Object.keys(shellSources).length).toBeGreaterThan(0);
    for (const [file, src] of Object.entries(shellSources)) {
      if (file.endsWith('.test.tsx')) continue;
      for (const [name, re] of literals) expect(re.test(src), `${file}: ${name}`).toBe(false);
    }
  });
});

describe('locale selection and fallback', () => {
  it.each([
    ['pt-BR', 'pt-BR'],
    ['pt_BR.UTF-8', 'pt-BR'],
    ['pt', 'pt-BR'],
    ['pt-PT', 'pt-BR'],
  ])('%s uses the pt-BR catalog', (tag, expected) => {
    expect(catalogLocaleFor(tag)).toBe(expected);
    expect(translate('connection.retry', tag)).toBe('Tentar novamente');
  });

  it.each([
    ['de-DE', 'de-DE'],
    ['de_AT', 'de-DE'],
    ['es-MX', 'es-419'],
    ['fr-FR', 'fr-FR'],
    ['fr-CA', 'fr-CA'],
    ['it', 'it-IT'],
    ['tr', 'tr-TR'],
  ])('%s uses the %s catalog', (tag, expected) => {
    expect(catalogLocaleFor(tag)).toBe(expected);
    expect(translate('connection.retry', tag)).toBe(catalogFor(expected)['connection.retry']);
  });

  it.each(['xx-YY', '', 'en-US', '<script>', null, undefined])(
    '%s without a Helper catalog falls back to English deterministically',
    (tag) => {
      expect(catalogLocaleFor(tag as string)).toBe('en');
      expect(translate('connection.retry', tag as string)).toBe('Retry');
    },
  );

  it('a key missing from a locale falls back to English, then to the key', () => {
    expect(translate('nope.missing' as never, 'pt-BR')).toBe('nope.missing');
  });

  it('substitutes a placeholder once and leaves unknown placeholders literal', () => {
    expect(translate('home.providedBy', 'en', { partnerName: '{partnerName} {x}' })).toBe('Provided by {partnerName} {x}');
    expect(translate('home.providedBy', 'en')).toBe('Provided by {partnerName}');
  });

  it('negotiation is the shared one (eight locales)', () => {
    expect(resolveLocale('fr-CA')).toBe('fr-CA');
    expect(resolveLocale('de_AT')).toBe('de-DE');
  });
});

describe('Caller Verification uses the same session locale resolution', () => {
  it('maps tags through the shared negotiation; unknown is English', () => {
    expect(copyFor('pt_BR.UTF-8').title).toBe('Verificação de quem está ligando');
    expect(copyFor('fr-CA').title).toBe('Vérification de la personne qui appelle');
    expect(copyFor('xx').title).toBe('Caller verification');
  });
});

// One name for the same people when the provider's name is not known.
describe('the generic name of the provider', () => {
  const OTHER_NAMES: Record<string, RegExp> = {
    en: /IT provider|support team/i,
    'de-DE': /IT-Dienstleister|Support-Team/i,
    'es-419': /proveedor de TI|equipo de soporte/i,
    'fr-FR': /prestataire|équipe d['’]assistance/i,
    'fr-CA': /fournisseur de services|équipe de soutien|équipe informatique/i,
    'it-IT': /fornitore IT|team di (supporto|assistenza)/i,
    'pt-BR': /provedor de TI|equipe de suporte/i,
    'tr-TR': /hizmet sağlayıcı|destek ekibi/i,
  };
  it.each(PROMPT_LOCALES)('%s uses no second name for it', (locale) => {
    const second = Object.entries(catalogFor(locale)).filter(([, text]) => OTHER_NAMES[locale]!.test(text));
    expect(second).toEqual([]);
  });

  it.each(PROMPT_LOCALES)('%s says in one way that the support program does not answer', (locale) => {
    const texts = catalogFor(locale);
    expect(texts['prompt.outcome.timedOut']).toBe(texts['chat.error.agent']);
    expect(texts['prompt.error.notConnected']).toBe(texts['chat.error.agent']);
  });
});
