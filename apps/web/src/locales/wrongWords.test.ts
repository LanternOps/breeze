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
 * the due date of a ticket the date of a birth,
 * resolving something determination or a screen resolution.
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
  'de-DE': /Berufsverlauf|Entschlossenheit|Hervorragend|Gleichgewicht|Schurke|[Ss]tiefel\b|^Umwelt$|Produktkopierstil|OID zählen|^Auf den Herausgeber|Kerndienstleistung|\(gefälscht\)|\(imitiert\)|^Passt$|\{\{status\}\} kostet|Nachbestellung|Unbekannte Standort|^Laden Sie PDF|^Bill zu$|^SLA Compliance$|^Anerkennung\.\.\.|Entdeckungs(?:profil|methode)|^Suchereignis-ID$|Ausweis prüfen|Zielfernrohr|Top-Fahrer|\}\} Schlag$|erste Spiel|[Aa]ktiven? Erhebung/,
  'es-419': /Historial de Trabajo\b|estilo de copia|\(suplantado\)|el ticket es \{\{|\b[Bb]otas\b|^Mejores conductores$|^Comprobar ID$|primer partido/,
  'fr-CA': /Historique professionnel|\}\} exceptionnel|^Voleur$|Comptage des OID|usurp|réordonnance\b|\b[Bb]ottes?\b|[Ss]cénario|devoirs|^Puissance$|de puissance|^Meilleurs pilotes$|premier match|[Aa]ltitudes? active/,
  'fr-FR': /Historique professionnel|accouchement|\}\} exceptionnel|^Voleur$|Comptage des OID|usurp|réordonnance\b|\b[Bb]ottes?\b|[Ss]cénario|devoirs|^Puissance$|de puissance|^Meilleurs pilotes$|premier match|[Aa]ltitudes? active/,
  'tr-TR': /^Olağanüstü$|\}\} olağanüstü|Çözünürlük|^haydut$|^Sahtekar$|^Çevre$|kopyalama stili|\bBotlar\b|Ödev|^En iyi sürücüler$|^Kimliği Kontrol Et$|ilk maç/,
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

  // These words are right elsewhere ("Seite" for a page, "Zu" for a recipient), so the text is named by its key.
  it.each([
    ['de-DE', 'Alle Standorte', ['discovery:networkChangesPanel.options.allSites', 'billing:contracts.contractEditor.addLine.allSites']],
    ['de-DE', 'Unbekannter Standort', ['common:longTail.logs.LogSearch.unknownSite']],
    ['de-DE', 'Standort speichern', ['settings:siteForm.actions.save']],
    ['de-DE', 'Zuweisung', ['devices:deviceIpHistoryTab.assignment']],
    ['de-DE', 'Alle Zuweisungen', ['devices:deviceIpHistoryTab.allAssignments']],
    ['de-DE', 'Dienste', ['remote:remoteToolsPage.tabs.services', 'remote:servicesManager.title']],
    ['de-DE', 'Editor', ['billing:quotes.workspace.tabs.editor', 'billing:invoiceWorkspace.tabs.editor']],
    ['de-DE', 'Bis', ['security:pamPamAuditTab.filters.to', 'billing:invoicesPage.dialog.to', 'policies:software.deploymentList.to', 'settings:billablesExport.to']],
    ['de-DE', 'Genehmigungen', ['security:aiRiskAiRiskDashboard.approvals', 'security:auditBaselinesAuditBaselinesPage.tabs.approvals']],
    ['tr-TR', 'Başlangıç', ['security:pamPamAuditTab.filters.from', 'billing:invoicesPage.dialog.from', 'policies:software.deploymentList.from', 'settings:billablesExport.from', 'ai:sessionsTab.from']],
    ['tr-TR', 'Bitiş', ['security:pamPamAuditTab.filters.to', 'billing:invoicesPage.dialog.to', 'policies:software.deploymentList.to', 'settings:billablesExport.to', 'ai:sessionsTab.to']],
    ['de-DE', 'Einpassen', ['discovery:networkTopologyMap.actions.fit']],
    ['tr-TR', 'Sığdır', ['discovery:networkTopologyMap.actions.fit']],
    ['de-DE', 'Befunde', ['common:nav.findings', 'common:longTail.fleet.FleetOrchestrationPage.title', 'pages:titles.fleet', 'common:fleetFindingFilters.object']],
    ['de-DE', 'Metrikanomalie', ['common:longTail.fleet.FindingsFeed.kinds.metricAnomalyPattern', 'common:longTail.fleet.FindingDrawer.sourceKinds.metric_anomaly_episode']],
    ['de-DE', 'Protokollkorrelation', ['common:longTail.fleet.FindingsFeed.kinds.logCorrelation', 'common:longTail.fleet.FindingDrawer.sourceKinds.log_correlation']],
    ['tr-TR', 'Metrik anomalisi', ['common:longTail.fleet.FindingsFeed.kinds.metricAnomalyPattern', 'common:longTail.fleet.FindingDrawer.sourceKinds.metric_anomaly_episode']],
    ['es-419', 'Todas las asignaciones', ['devices:deviceIpHistoryTab.allAssignments']],
    ['es-419', 'Historial de asignaciones de IP', ['devices:deviceIpHistoryTab.ipAssignmentHistory']],
    ['de-DE', 'Bestätigt', ['discovery:networkChangesPanel.status.acknowledged', 'discovery:networkChangeDetailModal.status.acknowledged']],
    ['de-DE', 'Erkennungsprofile', ['discovery:discoveryProfileList.title']],
    ['de-DE', 'Baseline erstellen', ['discovery:networkBaselinesPanel.actions.create', 'discovery:networkBaselinesPanel.form.createTitle']],
    ['en', 'Blocked', ['security:dnsSecurityDnsSecurityEventsTab.actions.blocked', 'security:dnsSecurityDnsSecurityEventsTab.filters.actions.blocked']],
    ['en', 'Last 24 hours', ['remote:eventViewer.ranges.last24Hours']],
    ['de-DE', 'Verwerfen', ['security:securityRecommendationsPage.dismiss']],
    ['de-DE', 'einem Benutzer', ['devices:queuedActions.aUser']],
    ['de-DE', 'Nachträglich', ['billing:contracts.shared.billingTiming.arrears']],
    ['es-419', 'A período vencido', ['billing:contracts.shared.billingTiming.arrears']],
    ['pt-BR', 'Postecipado', ['billing:contracts.shared.billingTiming.arrears']],
    ['tr-TR', 'Dönem sonunda', ['billing:contracts.shared.billingTiming.arrears']],
    ['de-DE', 'Werkzeuge filtern...', ['security:aiRiskTierOverviewMatrix.filterTools']],
    ['es-419', 'Filtrar herramientas...', ['security:aiRiskTierOverviewMatrix.filterTools']],
    ['fr-FR', 'Filtrer les outils...', ['security:aiRiskTierOverviewMatrix.filterTools']],
    ['fr-CA', 'Filtrer les outils...', ['security:aiRiskTierOverviewMatrix.filterTools']],
    ['tr-TR', 'Araçları filtrele...', ['security:aiRiskTierOverviewMatrix.filterTools']],
    ['fr-FR', 'Historique des analyses', ['security:securitySecurityScanManager.scanHistory']],
    ['fr-CA', 'Historique des analyses', ['security:securitySecurityScanManager.scanHistory']],
  ])('%s says "%s" where it is meant', (locale, text, keys) => {
    expect(keys.map((key) => [key, read(locale, ...(key.split(':') as [string, string]))])).toEqual(keys.map((key) => [key, text]));
  });

  it('the German hint to the tab names the tab as it is called', () => {
    const tab = read('de-DE', 'security', 'aiRiskAiRiskDashboard.approvals');
    for (const key of ['credential.reveal', 'credential.revealNeedsFeedAccess']) expect(read('de-DE', 'aiOperator', key)).toContain(`„KI-Governance, ${tab}“`);
  });
});

describe('one name for one thing', () => {
  it.each(LOCALES)('%s names the last tab of an invoice as that of a quote', (locale) => {
    expect(read(locale, 'billing', 'invoiceWorkspace.tabs.detail')).toBe(read(locale, 'billing', 'quotes.workspace.tabs.detail'));
    if (locale === 'en') expect(read(locale, 'billing', 'invoiceWorkspace.tabs.detail')).toBe('Details');
  });

  it.each(LOCALES)('%s has one name for the scope of a template', (locale) => {
    const name = read(locale, 'billing', 'contracts.templatesTab.createDialog.allOrganizations');
    for (const [ns, key] of [
      ['billing', 'contracts.templatesTab.allOrgs'], ['ai', 'templatesTab.allOrgs'], ['ai', 'templatesTab.partnerWide'],
      ['checklists', 'templates.allOrganizations'], ['deliverables', 'templates.allOrganizations'],
      ['deliverables', 'form.checklistTemplateAllOrgs'], ['deliverables', 'templates.ownerScope.allOrganizations'],
    ] as const) expect(read(locale, ns, key), `${ns}:${key}`).toBe(name);
    for (const [ns, key] of [['ai', 'templatesTab.description'], ['deliverables', 'templates.pageDescription']] as const) {
      expect(read(locale, ns, key), `${ns}:${key}`).toContain(name);
    }
  });

  it.each(LOCALES)('%s counts one device of a message as one', (locale) => {
    for (const key of ['endpointMessages.recipients', 'endpointMessages.history.messages.retractPartial']) {
      const [one, other] = ['_one', '_other'].map((form) => read(locale, 'devices', key + form));
      expect(one, key).toContain('{{count}}');
      expect(other, key).toContain('{{count}}');
      // Turkish leaves the noun as it is after a number.
      if (locale !== 'tr-TR') expect(one, key).not.toBe(other);
    }
  });
});

describe('the examples of a Windows path', () => {
  it.each(LOCALES)('%s writes one backslash between two folders', (locale) => {
    for (const [ns, key] of [
      ['security', 'securitySecurityScanManager.cData'],
      ['policies', 'software.detectionRulesEditor.cProgramFilesVendorAppAppExe'],
      ['policies', 'software.detectionRulesEditor.cProgramFilesVendorAppAppExe2'],
    ] as const) {
      expect(read(locale, ns, key)).toMatch(/^C:\\/);
      expect(read(locale, ns, key)).not.toContain('\\\\');
    }
  });
});

describe('abbreviations', () => {
  it.each(LOCALES)('%s writes them in capitals', (locale) => {
    const found = Object.entries(files)
      .filter(([path]) => path.startsWith(`./${locale}/`))
      .flatMap(([path, messages]) => texts(messages).filter(([, text]) => /(?<!\p{L})(?:Cpu|Ram|Pid|Xml|(?:Event|Process|Thread|Tunnel|Device|Session) Id)(?!\p{L})/u.test(text)).map(([key, text]) => `${path} ${key}: ${text}`));
    expect(found).toEqual([]);
  });
});

describe('the kinds of startup items that the Windows agent sends', () => {
  it.each(LOCALES)('%s has a word for each', (locale) => {
    for (const type of ['service', 'run_key', 'startup_folder']) {
      const word = read(locale, 'devices', `recordWords.startup.${type}`);
      expect(word, type).toBeTruthy();
      expect(word).not.toContain('_');
    }
  });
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
