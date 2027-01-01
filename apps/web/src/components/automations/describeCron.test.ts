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
    '0,30 * * * 1', '0 9 1 * 2', '0 9 1 6 *', '99 9 * * *', 'nonsense', '', '0 9 1-31 * 2', '0 0-6 * * *', '0 9 1-8 * *', '0 9,24 * * *', '0 9 32 * *'])(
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

  it.each(['0 9 * * monday', '0 9 * jan *', '0 9 * jan ?', '? 9 * * *', '0 ? * * *', '0 9 * ? *', '0 9 1,? * *'])(
    'has no words for "%s"', (cron) => {
      expect(describeCron(cron, t)).toBeNull();
    },
  );

  it.each([
    ['0 9,17 * * *', 'Every day at 09:00 and 17:00'],
    ['0 */4 * * *', 'Every day at 00:00, 04:00, 08:00, 12:00, 16:00, and 20:00'],
    ['0,30 9 * * *', 'Every day at 09:00 and 09:30'],
    ['30 8,18 * * 1', 'Every Monday at 08:30 and 18:30'],
    ['0 9 * * 3,1', 'Every Monday and Wednesday at 09:00'],
    ['0 9 * * sat,sun', 'Every Saturday and Sunday at 09:00'],
    ['0 9 * * 7,1', 'Every Monday and Sunday at 09:00'],
    ['0 9 * * MON-FRI', 'Every Monday, Tuesday, Wednesday, Thursday, and Friday at 09:00'],
    ['0 9 * * 0-6', 'Every day at 09:00'],
    ['0 9,17 1 * *', 'On day 1 of every month at 09:00 and 17:00'],
    ['0 2 1,15 * *', 'On days 1 and 15 of every month at 02:00'],
    ['0 2 31 * *', 'On day 31 of every month at 02:00, except in months without that day'],
    ['0 2 29 * ?', 'On day 29 of every month at 02:00, except in months without that day'],
    ['0 2 1,30 * *', 'On days 1 and 30 of every month at 02:00, skipping days that a month does not have'],
  ])('%s: %s', (cron, words) => {
    expect(describeCron(cron, t)).toBe(words);
    expect(parseFiveFieldCron(cron)).not.toBeNull();
  });

  it.each([
    ['de-DE', 'Jeden Montag und Mittwoch um 09:00 und 17:00', 'Jeden Tag um 09:00 und 17:00', 'Am 31. jedes Monats um 02:00, außer in Monaten ohne diesen Tag', 'An den Tagen 1 und 15 jedes Monats um 02:00'],
    ['es-419', 'Cada lunes y miércoles a las 09:00 y 17:00', 'Todos los días a las 09:00 y 17:00', 'El día 31 de cada mes a las 02:00, salvo en los meses que no tienen ese día', 'Los días 1 y 15 de cada mes a las 02:00'],
    ['fr-CA', 'Chaque lundi et mercredi à 09:00 et 17:00', 'Tous les jours à 09:00 et 17:00', 'Le jour 31 de chaque mois à 02:00, sauf les mois qui n’ont pas ce jour', 'Les jours 1 et 15 de chaque mois à 02:00'],
    ['fr-FR', 'Chaque lundi et mercredi à 09:00 et 17:00', 'Tous les jours à 09:00 et 17:00', 'Le jour 31 de chaque mois à 02:00, sauf les mois qui n’ont pas ce jour', 'Les jours 1 et 15 de chaque mois à 02:00'],
    ['it-IT', 'Ogni lunedì e mercoledì alle 09:00 e 17:00', 'Ogni giorno alle 09:00 e 17:00', 'Il giorno 31 di ogni mese alle 02:00, tranne nei mesi senza quel giorno', 'Nei giorni 1 e 15 di ogni mese alle 02:00'],
    ['pt-BR', 'Semanalmente: segunda-feira e quarta-feira, às 09:00 e 17:00', 'Todos os dias às 09:00 e 17:00', 'No dia 31 de cada mês às 02:00, exceto nos meses sem esse dia', 'Nos dias 1 e 15 de cada mês às 02:00'],
    ['tr-TR', 'Her Pazartesi ve Çarşamba, saat 09:00 ve 17:00', 'Her gün, saat 09:00 ve 17:00', 'Her ayın 31. günü, saat 02:00 (o günün olmadığı aylar hariç)', 'Her ayın şu günleri: 1 ve 15, saat 02:00'],
  ] as const)('says several times and days in %s', async (locale, week, day, last, days) => {
    await loadLocale(locale);
    await i18n.changeLanguage(locale);
    try {
      const words = i18n.getFixedT(locale, 'scripts');
      expect(['0 9,17 * * 1,3', '0 9,17 * * *', '0 2 31 * *', '0 2 1,15 * *'].map((cron) => describeCron(cron, words))).toEqual([week, day, last, days]);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it.each([
    ['de-DE', 'Wöchentlich am Montag um 09:00', 'täglich 09:00', 'Monatlich auf 1 um 09:00'],
    ['es-419', 'Semanalmente el Lunes a las 09:00', 'todos los días a las 09:00', 'Mensualmente el día 1 a las 09:00'],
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
