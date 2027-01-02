import { afterEach, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { attachReport } from './attachMonitors';

afterEach(() => i18n.changeLanguage('en'));

const monitor = (name: string) => ({ id: name, name, orgId: null });

// The noun agrees with the smaller number in these languages: the words have to be right for one as for many.
it.each([
  ['fr-FR', 'Moniteurs joints à « Serveurs » : 1 sur 3', 'Moniteurs traités : 1 sur 3', 'Groupes affichés : 1 sur 5'],
  ['fr-CA', 'Moniteurs joints à « Serveurs » : 1 sur 3', 'Moniteurs traités : 1 sur 3', 'Groupes affichés : 1 sur 5'],
  ['it-IT', 'Monitor collegati a “Serveurs”: 1 su 3', 'Monitor completati: 1 su 3', '1 di 5 gruppi'],
])('one of several reads right in %s', async (locale, report, progress, groups) => {
  await loadLocale(locale as never);
  await i18n.changeLanguage(locale);
  const result = { attached: [monitor('A')], unchanged: [], refused: [], notSent: [monitor('B'), monitor('C')], policyGone: false, readAgain: true };
  expect(attachReport(result, 'Serveurs').headline).toBe(report);
  expect(i18n.t('monitoring:deploy.progress', { done: 1, total: 3 })).toBe(progress);
  expect(i18n.t('alerts:correlatedAlertGroups.filters.shown', { count: 5, shown: 1, total: 5 })).toBe(groups);
});
