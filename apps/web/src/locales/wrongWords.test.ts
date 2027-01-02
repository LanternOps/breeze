import { describe, expect, it } from 'vitest';
import {
  TIME_SYNC_AUTO_UPDATE,
  TIME_SYNC_DOMAIN_ROLES,
  TIME_SYNC_JOIN_TYPES,
  TIME_SYNC_SERVICE_STATES,
  TIME_SYNC_SERVICE_START_TYPES,
  TIME_SYNC_SOURCE_KINDS,
  TIME_SYNC_STATUS_METHODS,
  TIME_SYNC_TYPES,
} from '@breeze/shared';

/**
 * Words that a translation took in the wrong sense: the job history became a
 * career, an outstanding amount an excellent one, a balance an equilibrium,
 * the due date of a ticket the date of a birth, all caught up all trapped,
 * resolving something determination or a screen resolution, what a rule or a
 * search finds a game of sport or a match to light a fire, a ticket a fine for parking.
 */
type Messages = { [key: string]: string | Messages };
const files = import.meta.glob<Messages>('./*/*.json', { eager: true, import: 'default' });
const LOCALES = [...new Set(Object.keys(files).map((path) => path.split('/')[1]!))];

const read = (locale: string, ns: string, key: string): string =>
  key.split('.').reduce<unknown>((node, part) => (node as Messages)?.[part], files[`./${locale}/${ns}.json`]) as string;

function texts(node: Messages, prefix = ''): Array<[string, string]> {
  return Object.entries(node).flatMap(([key, value]) =>
    typeof value === 'string' ? [[prefix + key, value] as [string, string]] : texts(value, `${prefix}${key}.`));
}

const WRONG: Record<string, RegExp> = {
  'de-DE': /Schauspieler|Berufsverlauf|Entschlossenheit|Hervorragend|Gleichgewicht|erste Spiel|der Spiele\b/,
  'es-419': /Historial de Trabajo\b|todos atrapados|\b[Pp]artidos?\b/,
  'fr-CA': /Historique professionnel|\}\} exceptionnel|(?<!\{)\b[Mm]atchs?\b|allumette|contravention/i,
  'fr-FR': /Historique professionnel|accouchement|\}\} exceptionnel|(?<!\{)\b[Mm]atchs?\b|allumette|contravention/i,
  'tr-TR': /^Olağanüstü$|\}\} olağanüstü|Çözünürlük|\b[Mm]aç(lar|(?!\p{L}))/u,
};

describe('words taken in the wrong sense', () => {
  it.each(Object.entries(WRONG))('%s has none of them', (locale, wrong) => {
    const found = Object.entries(files)
      .filter(([path]) => path.startsWith(`./${locale}/`))
      .flatMap(([path, messages]) => texts(messages).filter(([, text]) => wrong.test(text)).map(([key, text]) => `${path} ${key}: ${text}`));
    expect(found).toEqual([]);
  });

  it('the amounts of the invoice list and the title of the resolve window', () => {
    expect(read('de-DE', 'billing', 'invoicesPage.stats.outstanding')).toBe('Offen');
    expect(read('de-DE', 'billing', 'invoicesPage.table.balance')).toBe('Restbetrag');
    expect(read('de-DE', 'alerts', 'alertList.resolveAlert')).toBe('Lösen: {{title}}');
    expect(read('de-DE', 'backup', 'deviceBackupTab.jobHistory')).toBe('Auftragsverlauf');
  });
});

describe('German words that are right elsewhere', () => {
  it.each([
    // The end of a period, beside "Von"; not the addressee.
    ['billing', 'invoicesPage.dialog.to', 'Bis'],
    ['policies', 'software.deploymentList.to', 'Bis'],
    ['security', 'pamPamAuditTab.filters.to', 'Bis'],
    ['settings', 'billablesExport.to', 'Bis'],
    // Who did it in a log.
    ['devices', 'deviceEventLogViewer.actor', 'Akteur'],
    // How an address came to an interface: static, DHCP. Not a task.
    ['devices', 'deviceIpHistoryTab.allAssignments', 'Alle Zuweisungen'],
    ['devices', 'deviceIpHistoryTab.assignment', 'Zuweisung'],
  ])('%s %s: %s', (ns, key, word) => expect(read('de-DE', ns, key)).toBe(word));
});

describe('words of the device pages and of their neighbours (#14905)', () => {
  const column = 'devicePatchStatusTab.copy';
  it.each([
    // Boots of a computer, not of a foot.
    ['devices', 'deviceBootPerformanceTab.bootsTracked', { 'de-DE': 'Systemstarts erfasst', 'es-419': 'Arranques registrados', 'fr-CA': 'Démarrages enregistrés', 'fr-FR': 'Démarrages enregistrés', 'tr-TR': 'Kaydedilen önyüklemeler' }],
    // A thing in a column and in a field, not what a button does.
    ...['macos.installed', 'macos.pending', 'windows.installed', 'windows.pending'].map((list) =>
      ['devices', `${column}.${list}NativePrimaryColumn`, { 'de-DE': 'Update', 'es-419': 'Actualización', 'tr-TR': 'Güncelleme' }] as const),
    ...['addPackageModal', 'softwareVersionManager'].map((form) =>
      ['policies', `software.${form}.downloadURL`, { 'de-DE': 'Download-URL', 'es-419': 'URL de descarga', 'fr-CA': 'URL de téléchargement', 'fr-FR': 'URL de téléchargement' }] as const),
    ['devices', 'deviceInfoTab.noTags', { 'de-DE': 'Keine Schlagworte' }],
    ['devices', 'deviceInfoTab.editTags', { 'de-DE': 'Schlagworte bearbeiten' }],
  ] as const)('%s %s', (ns, key, words) => {
    for (const [locale, word] of Object.entries(words)) expect(read(locale, ns, key), locale).toBe(word);
  });

  it.each(LOCALES)('%s keeps the number of further recipients off the name before it', (locale) =>
    expect(read(locale, 'alerts', 'notificationChannelList.moreCount')).toMatch(/^ \+/));
});

describe('the reported values of the time section', () => {
  const values = [
    ...TIME_SYNC_AUTO_UPDATE, ...TIME_SYNC_DOMAIN_ROLES, ...TIME_SYNC_JOIN_TYPES,
    ...TIME_SYNC_SERVICE_STATES, ...TIME_SYNC_SERVICE_START_TYPES,
    ...TIME_SYNC_SOURCE_KINDS, ...TIME_SYNC_STATUS_METHODS, ...TIME_SYNC_TYPES,
  ];
  it.each(LOCALES)('%s has a word for each', (locale) => {
    expect(values.filter((value) => !read(locale, 'devices', `timeSync.values.${value}`))).toEqual([]);
  });
});
