import { describe, expect, it } from 'vitest';
import { i18n, loadLocale } from './index';

// "1 devices · 90% confidence", "Applied 1 item(s)." and "All 1 scan requests failed".
const KEYS = [
  'fleetDesign:items.findingCount',
  'fleetDesign:items.functionMeta',
  'fleetDesign:drawer.displacesCount',
  'fleetDesign:result.applied',
  'fleetDesign:result.skipped',
  'fleetDesign:result.rollbackDone',
  'security:securitySecurityScanManager.allScanRequestsFailed',
] as const;
const LOCALES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const;

describe('the plurals of Fleet Design and of the scan requests', () => {
  it.each(LOCALES)('%s has a form for one and a form for more, and no loose ending', async (locale) => {
    await loadLocale(locale);
    const t = i18n.getFixedT(locale);
    for (const key of KEYS) {
      expect([1, 2].map((count) => i18n.exists(key, { lng: locale, count, fallbackLng: [] })), key).toEqual([true, true]);
      const [one, more] = [1, 2].map((count) => t(key, { count, title: 'X', pct: 90 }));
      expect(more, key).toContain('2');
      expect(one! + more!, key).not.toMatch(/\{\{|\((s|e|ns)\)|\w\/[io]\b/);
      // Turkish keeps the noun after a number in the singular.
      if (locale !== 'tr-TR') expect(one, key).not.toBe(more!.replace('2', '1'));
    }
  });

  it('reads naturally', async () => {
    const say = async (locale: string, key: string, count: number) => {
      await loadLocale(locale);
      return i18n.getFixedT(locale)(key, { count, pct: 90 });
    };
    expect(await say('en', KEYS[1], 1)).toBe('1 device · 90% confidence');
    expect(await say('en', KEYS[6], 1)).toBe('The scan request failed');
    expect(await say('de-DE', KEYS[1], 1)).toBe('1 Gerät · 90% Konfidenz');
    expect(await say('de-DE', KEYS[3], 2)).toBe('2 Elemente angewendet.');
    expect(await say('de-DE', KEYS[6], 1)).toBe('Die Scan-Anfrage ist fehlgeschlagen');
    expect(await say('fr-FR', KEYS[5], 1)).toBe('1 élément annulé.');
  });
});
