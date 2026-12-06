import { describe, expect, it } from 'vitest';
import { i18n, loadLocale } from './index';

// #13077: a single-org partner now sees the fleet row, so the subtitle renders
// with count 1. It was one string with a hard-coded plural noun ("1 organizations").
const LOCALES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const;

describe('layout.org.fleetView plurals', () => {
  it.each(LOCALES)('%s has _one and _other forms', async (locale) => {
    await loadLocale(locale);
    const org = (i18n.getResourceBundle(locale, 'common') as { layout: { org: Record<string, string> } }).layout.org;
    expect(org.fleetView_one, `${locale} _one`).toContain('{{count}}');
    expect(org.fleetView_other, `${locale} _other`).toContain('{{count}}');
  });

  it('English reads naturally for one and several', async () => {
    await loadLocale('en');
    const t = i18n.getFixedT('en');
    expect(t('layout.org.fleetView', { count: 1 })).toMatch(/ 1 organization$/);
    expect(t('layout.org.fleetView', { count: 3 })).toMatch(/ 3 organizations$/);
  });
});
