import { describe, expect, it } from 'vitest';
import { i18n, loadLocale } from './index';

// The banner above the contracts read "1 contracts bill in a currency ..." for a single one.
const LOCALES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const;
const KEY = 'contracts.contractsList.currencyBanner.count';

describe('contracts currency banner plurals', () => {
  it.each(LOCALES)('%s has a sentence for one and for several', async (locale) => {
    await loadLocale(locale);
    const bundle = i18n.getResourceBundle(locale, 'billing') as { contracts: { contractsList: { currencyBanner: Record<string, string> } } };
    const banner = bundle.contracts.contractsList.currencyBanner;
    expect(banner.count_one, `${locale} _one`).toContain('{{count}}');
    expect(banner.count_other, `${locale} _other`).toContain('{{count}}');
  });

  it.each([
    ['en', '1 contract bills in', '3 contracts bill in'],
    ['de-DE', '1 Vertrag wird in', '3 Verträge werden in'],
  ] as const)('%s reads naturally', async (locale, one, several) => {
    await loadLocale(locale);
    const t = i18n.getFixedT(locale, 'billing');
    expect(t(/* i18n-dynamic */ KEY, { count: 1 })).toContain(one);
    expect(t(/* i18n-dynamic */ KEY, { count: 3 })).toContain(several);
  });

  // The link stands beside both sentences: "1 contract ... Review them" is wrong again.
  it.each([['en', 'Review'], ['es-419', 'Revisar'], ['fr-CA', 'Examiner'], ['fr-FR', 'Examiner'], ['it-IT', 'Esamina']] as const)('the link in %s names no number', async (locale, word) => {
    await loadLocale(locale);
    expect(i18n.getFixedT(locale, 'billing')('contracts.contractsList.currencyBanner.review')).toBe(word);
  });
});
