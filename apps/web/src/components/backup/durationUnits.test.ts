import { afterEach, describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { minutesText, secondsText } from './durationUnits';

describe('a length of time', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it.each([[0, '0s'], [59, '59s'], [60, '1m 0s'], [723, '12m 3s'], [61_200, '17h 0m'], [61_260, '17h 1m']])('%i seconds reads %s', (seconds, text) => {
    expect(secondsText(seconds)).toBe(text);
  });

  it.each([[0, '0m'], [45, '45m'], [59.6, '1h'], [120, '2h'], [125, '2h 5m']])('%f minutes reads %s', (minutes, text) => {
    expect(minutesText(minutes)).toBe(text);
  });

  it('has the units of the language of the person', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    expect(secondsText(723).replace(/\s/g, ' ')).toBe('12 Min. 3 Sek.');
  });
});
