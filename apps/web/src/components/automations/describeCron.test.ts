import { describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { parseFiveFieldCron } from '@breeze/shared';
import { describeCron } from './describeCron';

const t = i18n.getFixedT('en', 'scripts');

describe('describeCron', () => {
  it.each([
    ['0 * * * *', 'Every hour at minute 0'],
    ['*/5 * * * *', 'Every 5 minutes'],
    ['*/10 * * * *', 'Every 10 minutes'],
    ['* * * * *', 'Every minute'],
    ['15 * * * *', 'Every hour at minute 15'],
    ['0 0 * * *', 'Every day at midnight'],
    ['  0 9 * * 1-5 ', 'Weekdays at 9:00 AM'],
    ['0 0 1 * *', 'First day of every month at midnight'],
    ['15 6 * * *', 'daily 06:15'],
    ['0,30 * * * *', 'Every hour at minute 0,30'],
    ['10-20 * * * *', 'Every hour at minute 10-20'],
    ['0,10-20 * * * *', 'Every hour at minute 0,10-20'],
    ['*/1 * * * *', 'Every minute'],
    ['*/60 * * * *', 'Every hour at minute 0'],
    ['0 9 * * 2', 'Weekly on Tuesday at 09:00'],
    ['30 22 * * 7', 'Weekly on Sunday at 22:30'],
    ['0 2 1 * *', 'Monthly on 1 at 02:00'],
  ])('%s: %s', (cron, words) => {
    expect(describeCron(cron, t)).toBe(words);
  });

  // Words that leave a part out would be wrong, so there are none.
  it.each(['*/5 * * * 1-5', '15 * 1 * *', '* * * 6 *', '*/45 * * * *', '*/0 * * * *', '0,60 * * * *', '20-10 * * * *', '0-30/10 * * * *', '0, * * * *',
    '0,30 * * * 1', '0 9 * * 1,3', '0 9 1 * 2', '0 9 1 6 *', '0 2 31 * *', '0 9,17 * * *', '99 9 * * *', 'nonsense', ''])(
    'has no words for "%s"', (cron) => {
      expect(describeCron(cron, t)).toBeNull();
    },
  );

  // Names of days in any letter case, and `?` for any day, as the scheduler reads them.
  it.each([
    ['30 22 * * SUN', 'Weekly on Sunday at 22:30'],
    ['0 9 * * mon', 'Weekly on Monday at 09:00'],
    ['0 9 ? * Fri', 'Weekly on Friday at 09:00'],
    ['0 9 ? * *', 'daily 09:00'],
    ['0 9 * * ?', 'daily 09:00'],
    ['0 9 ? * ?', 'daily 09:00'],
    ['0 9 1 * ?', 'Monthly on 1 at 09:00'],
  ])('%s: %s', (cron, words) => {
    expect(describeCron(cron, t)).toBe(words);
    expect(parseFiveFieldCron(cron)).not.toBeNull();
  });

  it.each(['0 9 * * monday', '0 9 * * MON-FRI', '0 9 * * sat,sun', '0 9 * jan *', '0 9 * jan ?', '? 9 * * *', '0 ? * * *', '0 9 * ? *', '0 9 1,? * *'])(
    'has no words for "%s"', (cron) => {
      expect(describeCron(cron, t)).toBeNull();
    },
  );

  it.each([
    ['de-DE', 'Wöchentlich am Montag um 09:00', 'täglich 09:00', 'Monatlich auf 1 um 09:00'],
    ['es-419', 'Semanalmente en Lunes en 09:00', 'todos los días a las 09:00', 'Mensualmente en 1 en 09:00'],
    ['fr-CA', 'Hebdomadaire sur Lundi à 09:00', 'tous les jours à 09:00', 'Mensuellement sur 1 à 09:00'],
    ['fr-FR', 'Hebdomadaire sur Lundi à 09:00', 'tous les jours à 09:00', 'Mensuellement sur 1 à 09:00'],
    ['it-IT', 'Ogni settimana il giorno Lunedì alle 09:00', 'ogni giorno alle 09:00', 'Ogni mese il giorno 1 alle 09:00'],
    ['pt-BR', 'Semanalmente, Segunda-feira, às 09:00', 'diariamente às 09:00', 'Mensalmente no dia 1 às 09:00'],
    ['tr-TR', 'Haftalık olarak Pazartesi tarihinde 09:00 saatinde', 'her gün 09:00', 'Aylık olarak 1 tarihinde 09:00 saatinde'],
  ] as const)('says a day name and a `?` in %s', async (locale, weekly, daily, monthly) => {
    await loadLocale(locale);
    const words = i18n.getFixedT(locale, 'scripts');
    expect([describeCron('0 9 ? * MON', words), describeCron('0 9 ? * ?', words), describeCron('0 9 1 * ?', words)]).toEqual([weekly, daily, monthly]);
  });

  it('in Turkish, a minute of the hour is not said as every minute', async () => {
    const tr = (await import('../../locales/tr-TR/scripts.json')).default;
    expect(tr.automationForm.cron.everyHourAtMinute).toBe('Her saat, dakika {{minute}}');
  });
});
