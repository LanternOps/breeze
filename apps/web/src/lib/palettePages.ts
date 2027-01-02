import { CONFIG_FEATURE_TYPES, patchOutcomesReleased, type ConfigFeatureType } from '@breeze/shared';
import { configFeatureLabelKey } from '../components/configurationPolicies/configPolicyLabels';
import type { NavGate } from './navGates';

/**
 * What Cmd+K offers beyond the menu and the settings catalogue: pages in no
 * menu, tabs with an address of their own, tabs of a record, and the words
 * people use. Data only, no page component is imported (the palette is on every
 * page). `paletteEntries.test.ts` holds each entry against the page it opens.
 *
 * `name` is the English text of `labelKey`, which is the page's own title or
 * tab label. `keywords` are English, as NAV_KEYWORDS are.
 */
export interface PaletteView extends NavGate {
  /**
   * The menu or catalogue entry the page belongs to. Who does not see that one
   * does not see this one, and its name is the second line of the result.
   * Absent: the page belongs to none (the signed-in person's own account).
   */
  parent?: string;
  /** Second line of the result where there is no parent entry to name. */
  groupKey?: string;
  href: string;
  name: string;
  labelKey: string;
  /** Another name of the same page, such as its tab label beside its title. */
  aliasKeys?: readonly string[];
  keywords?: readonly string[];
  /** A tab name that many pages have: another page's usual word goes first. */
  generic?: true;
}

const ticketsWrite = { resource: 'tickets', action: 'write' } as const;
const devicesRead = { resource: 'devices', action: 'read' } as const;
const reportsWrite = { resource: 'reports', action: 'write' } as const;
const orgsRead = { resource: 'organizations', action: 'read' } as const;
const billingManage = { resource: 'billing', action: 'manage' } as const;
const aiAudit = { resource: 'ai_sessions', action: 'read_all' } as const;
const ticketsRead = { resource: 'tickets', action: 'read' } as const;
const topologyRead = { resource: 'topology', action: 'read' } as const;
const auditRead = { resource: 'audit', action: 'read' } as const;
const catalogRead = { resource: 'catalog', action: 'read' } as const;

/**
 * Who can open each entry of /integrations, by its hash: what the routes behind
 * its panel ask for. The page reads it for its own list and panels.
 */
export const INTEGRATION_GATES = {
  overview: { partnerScopeOnly: true, requiredPermission: orgsRead },
  psa: { requiredPermission: orgsRead },
  sentinelone: { requiredPermission: devicesRead, refusesLimitedPartnerUser: true },
  huntress: { refusesLimitedPartnerUser: true },
  edr: { feature: 'edr_framework', requiredPermission: orgsRead, partnerScopeOnly: true },
  google: { feature: 'google_workspace', requiredPermission: orgsRead },
  m365: { feature: 'm365', requiredPermission: orgsRead },
  backup: { partnerScopeOnly: true, requiredPermission: { resource: 'backup', action: 'read' } },
  unifi: { partnerScopeOnly: true, requiredPermission: billingManage, refusesLimitedPartnerUser: true },
  pax8: { partnerScopeOnly: true, requiredPermission: billingManage, refusesLimitedPartnerUser: true },
  'tdsynnex-ec': { partnerScopeOnly: true, requiredPermission: catalogRead },
  'tdsynnex-sftp': { partnerScopeOnly: true, requiredPermission: catalogRead },
  accounting: { partnerScopeOnly: true, requiredPermission: { resource: 'accounting', action: 'read' }, refusesLimitedPartnerUser: true },
  stripe: { partnerScopeOnly: true, requiredPermission: billingManage, refusesLimitedPartnerUser: true },
  webhooks: { requiredPermission: { resource: 'webhooks', action: 'read' } },
} as const satisfies Readonly<Record<string, NavGate>>;

/** Pages that no menu links. */
const UNLISTED_PAGES: readonly PaletteView[] = [
  // Fleet
  { parent: '/devices', href: '/devices/compare', feature: 'device_compare', name: 'Device Comparison', labelKey: 'pages:titles.devicesCompare', keywords: ['compare', 'compare devices', 'side by side'] },
  { parent: '/configuration-policies', href: '/configuration-policies/defaults', name: 'Breeze Defaults', labelKey: 'pages:titles.configurationPoliciesDefaults', keywords: ['defaults', 'policy defaults', 'default policy', 'default policies', 'default settings', 'out of the box'] },
  { parent: '/configuration-policies', href: '/configuration-policies/new', name: 'New Configuration Policy', labelKey: 'pages:titles.configurationPoliciesNew', keywords: ['new policy', 'create policy', 'add policy'], requiredPermission: { resource: 'devices', action: 'write' } },
  { parent: '/scripts', href: '/scripts/new', name: 'New Script', labelKey: 'pages:titles.scriptsNew', keywords: ['create script', 'add script', 'write script'], requiredPermission: { resource: 'scripts', action: 'write' } },
  { parent: '/jobs', href: '/jobs/new', name: 'New Job', labelKey: 'pages:titles.jobsNew', keywords: ['create job', 'add job', 'schedule script'], requiredPermission: { resource: 'automations', action: 'write' } },
  { parent: '/jobs', href: '/flows/new', name: 'New flow', labelKey: 'flows:flowEditor.titleNew', keywords: ['new automation', 'create flow', 'create automation', 'add automation'], requiresFlows: true, requiredPermission: { resource: 'automations', action: 'write' } },
  { parent: '/remote', href: '/remote/sessions', name: 'Session History', labelKey: 'pages:titles.remoteSessions', keywords: ['remote sessions', 'sessions', 'connection history'], requiredPermission: devicesRead },
  { parent: '/remote', href: '/remote/quick-support', name: 'Quick Support', labelKey: 'pages:titles.remoteQuickSupport', keywords: ['support session', 'support code', 'ad-hoc support', 'one-time support'], partnerScopeOnly: true, requiredPermission: { resource: 'remote', action: 'access' } },
  { parent: '/remote', href: '/remote/terminal', name: 'Start Terminal Session', labelKey: 'pages:titles.remoteTerminal', keywords: ['terminal', 'remote terminal', 'command prompt', 'command line', 'shell', 'console'], requiredPermission: devicesRead },
  { parent: '/remote', href: '/remote/files', name: 'Start File Transfer', labelKey: 'pages:titles.remoteFiles', keywords: ['file transfer', 'file manager', 'remote files', 'file browser', 'upload files'], requiredPermission: devicesRead },
  // Alerts: the tabs of the area are pages.
  { parent: '/alerts', href: '/alerts/correlations', name: 'Alert Correlations', labelKey: 'pages:titles.alertsCorrelations', aliasKeys: ['alerts:alertsTabStrip.tabs.correlations'], keywords: ['correlated alerts', 'alert groups', 'grouped alerts', 'deduplication', 'noise'], requiresAlertCorrelation: true },
  { parent: '/alerts', href: '/alerts/monitors', name: 'Monitors', labelKey: 'alerts:alertsTabStrip.tabs.monitors', aliasKeys: ['pages:titles.alertsMonitors'], keywords: ['alert rules', 'alert templates', 'thresholds', 'checks', 'service monitor', 'cpu alert', 'disk alert'] },
  { parent: '/alerts', href: '/alerts/monitors/new', name: 'New monitor', labelKey: 'monitoring:list.new', keywords: ['create monitor', 'add monitor', 'new alert rule', 'create alert'], requiredPermission: { resource: 'alerts', action: 'write' } },
  { parent: '/alerts', href: '/alerts/delivery', name: 'Delivery', labelKey: 'alerts:alertsTabStrip.tabs.delivery', aliasKeys: ['pages:titles.alertsDelivery'], keywords: ['channels', 'alert channels', 'notification channels', 'routing rules', 'alert routing', 'escalation', 'on-call', 'on call', 'pagerduty', 'slack'] },
  // Tickets
  { parent: '/tickets', href: '/tickets/new', name: 'Create Ticket', labelKey: 'pages:titles.ticketsNew', keywords: ['new ticket', 'add ticket', 'open a ticket', 'log a ticket'], requiredPermission: ticketsWrite },
  { parent: '/tickets', href: '/tickets/import', name: 'Import Tickets', labelKey: 'pages:titles.ticketsImport', keywords: ['ticket import', 'migrate tickets', 'ticket migration'], partnerScopeOnly: true, requiresPartnerWideAdmin: true, requiredPermission: orgsRead, alsoRequiredPermissions: [{ resource: 'organizations', action: 'write' }] },
  // Security
  { parent: '/security', href: '/security/score', name: 'Security Score', labelKey: 'pages:titles.securityScore', keywords: ['score', 'secure score', 'rating'] },
  { parent: '/security', href: '/security/trends', name: 'Security Trends', labelKey: 'pages:titles.securityTrends', keywords: ['trends', 'score history'] },
  { parent: '/security', href: '/security/recommendations', name: 'Security Recommendations', labelKey: 'pages:titles.securityRecommendations', keywords: ['recommendations', 'advice', 'improvements'] },
  { parent: '/security', href: '/security/antivirus', name: 'Antivirus Coverage', labelKey: 'pages:titles.securityAntivirus', keywords: ['antivirus', 'anti-virus', 'av', 'defender', 'malware protection'] },
  { parent: '/security', href: '/security/firewall', name: 'Firewall Status', labelKey: 'pages:titles.securityFirewall', keywords: ['firewall', 'windows firewall'] },
  { parent: '/security', href: '/security/encryption', name: 'Encryption Status', labelKey: 'pages:titles.securityEncryption', keywords: ['encryption', 'disk encryption', 'bitlocker', 'filevault', 'recovery key', 'recovery keys'] },
  { parent: '/security', href: '/security/password-policy', name: 'Password Policy', labelKey: 'pages:titles.securityPasswordPolicy', keywords: ['password length', 'password complexity', 'lockout'] },
  { parent: '/security', href: '/security/admin-audit', name: 'Admin Account Audit', labelKey: 'pages:titles.securityAdminAudit', keywords: ['admin audit', 'admin accounts', 'local admins', 'administrators', 'privileged accounts'] },
  { parent: '/security', href: '/security/vulnerabilities', name: 'Threats', labelKey: 'pages:titles.securityVulnerabilities', keywords: ['detected threats', 'virus', 'viruses', 'infections'] },
  // Reports
  { parent: '/organizations', href: '/partner', name: 'Partner overview', labelKey: 'pages:titles.partner', keywords: ['partner dashboard', 'portfolio', 'all customers', 'customer overview', 'monthly recurring revenue'], requiredPermission: devicesRead },
  { parent: '/reports', href: '/reports/templates', name: 'Report Templates', labelKey: 'pages:titles.reportsTemplates', keywords: ['report library', 'ready-made reports'] },
  { parent: '/reports', href: '/reports/adhoc', name: 'Ad-hoc Report', labelKey: 'pages:titles.reportsAdhoc', keywords: ['ad hoc report', 'adhoc report', 'adhoc', 'ad hoc', 'one-off report', 'run a report'], requiredPermission: { resource: 'reports', action: 'export' } },
  { parent: '/reports', href: '/reports/new', name: 'Create Report', labelKey: 'pages:titles.reportsNew', keywords: ['new report', 'add report', 'schedule report', 'report builder', 'build a report', 'custom report', 'design report'], requiredPermission: reportsWrite },
  // AI
  { parent: '/settings/ai-agents', href: '/ai-agents/fix-memory', name: 'Fix memory', labelKey: 'pages:titles.aiAgentsFixMemory', keywords: ['known fixes', 'remembered fixes', 'reviewed steps'] },
  { parent: '/settings/ai-agents', href: '/ai-agents/fleet-design', name: 'Fleet Design', labelKey: 'pages:titles.aiAgentsFleetDesign', keywords: ['designer', 'fleet designer', 'monitoring design'] },
  // Administration
  { groupKey: 'nav.sectionAdministration', href: '/admin/trust-queue', name: 'Partner Trust Queue', labelKey: 'pages:titles.adminTrustQueue', keywords: ['trust review', 'new partners'], platformAdminOnly: true },
  { groupKey: 'nav.sectionAdministration', href: '/admin/sending-domains', name: 'Partner Sending Domains', labelKey: 'pages:titles.adminSendingDomains', keywords: ['email domains', 'dkim', 'spf'], platformAdminOnly: true },
  // The signed-in person's own account
  { groupKey: 'layout.header.accountMenu', href: '/account/devices', name: 'Trusted devices', labelKey: 'pages:titles.accountDevices', aliasKeys: ['common:account.nav.devices'], keywords: ['my phone', 'mobile devices', 'mobile app', 'approver device'] },
  { groupKey: 'layout.header.accountMenu', href: '/account/connected-apps', name: 'Connected apps', labelKey: 'pages:titles.accountConnectedApps', aliasKeys: ['common:account.nav.connectedApps'], keywords: ['my connected apps', 'my apps'] },
  { groupKey: 'layout.header.accountMenu', href: '/account/test-approval', name: 'Test approval', labelKey: 'pages:titles.accountTestApproval', keywords: ['test push', 'push test'] },
  { groupKey: 'layout.header.accountMenu', href: '/account/delete', name: 'Delete account', labelKey: 'pages:titles.accountDelete', keywords: ['close account', 'delete my account', 'remove my account'] },
];

/** Tabs and views with an address of their own inside a page. A page's first tab is the page itself. */
const PAGE_TABS: readonly PaletteView[] = [
  { parent: '/devices/unassigned', href: '/devices/unassigned#deploy-keys', name: 'Deploy keys', labelKey: 'devices:unassignedDevices.tabs.deployKeys', keywords: ['deploy key', 'image key', 'image-key settings', 'golden image'], requiresPartnerWideAdmin: true },
  { parent: '/agreements/templates', href: '/agreements/signed', name: 'Signed agreements', labelKey: 'billing:agreements.tabs.signed', keywords: ['signature'] },
  { parent: '/agreements/templates', href: '/agreements/signed#status=pending', name: 'Awaiting signature', labelKey: 'billing:agreements.signedPage.filter.pending', keywords: ['pending agreements', 'unsigned agreements'] },
  { parent: '/contracts', href: '/contracts#tab=currency-mismatches', name: 'Currency mismatches', labelKey: 'billing:contracts.currencyMismatches.title', keywords: ['currency report'] },
  // Patches
  { parent: '/patches', href: '/patches#patches', name: 'Patches', labelKey: 'patches:patchesPage.tabs.patches', keywords: ['patch list', 'approve patches', 'patch approval'], generic: true },
  { parent: '/patches', href: '/patches#held-versions', name: 'Held versions', labelKey: 'patches:patchesPage.tabs.heldVersions', keywords: ['held patches', 'pinned versions', 'version hold'] },
  { parent: '/patches', href: '/patches#vendor-updates', name: 'Vendor updates', labelKey: 'patches:patchesPage.tabs.vendorUpdates', keywords: ['oem updates', 'driver updates', 'drivers', 'firmware', 'bios', 'dell', 'lenovo'], requiresVendorUpdates: true },
  { parent: '/patches', href: '/patches#jobs', name: 'Jobs', labelKey: 'patches:patchesPage.tabs.jobs', keywords: ['patch jobs', 'patch history', 'patch run'], generic: true },
  // The page lists the tab only once agents report into it.
  ...(patchOutcomesReleased()
    ? [{ parent: '/patches', href: '/patches#missing-apps', name: 'Missing apps', labelKey: 'patches:patchesPage.tabs.missingApps', keywords: ['apps not found'] } satisfies PaletteView]
    : []),
  { parent: '/patches', href: '/patches#rings', name: 'Update Rings', labelKey: 'patches:patchesPage.tabs.updateRings', keywords: ['rings', 'patch rings', 'deployment rings', 'pilot group'], partnerScopeOnly: true },
  { parent: '/software', href: '/software#deployments', name: 'Deployments', labelKey: 'policies:software.deploymentList.deployments', keywords: ['software deployments', 'install status', 'rollout'] },
  // Network
  { parent: '/monitoring', href: '/monitoring#templates', name: 'SNMP Templates', labelKey: 'common:longTail.monitoring.MonitoringPage.tabs.templates', keywords: ['oid', 'oids', 'mib'] },
  { parent: '/monitoring', href: '/monitoring#results', name: 'Results', labelKey: 'common:longTail.monitoring.MonitoringPage.tabs.results', keywords: ['check results', 'network checks'], generic: true },
  { parent: '/discovery', href: '/discovery#profiles', name: 'Profiles', labelKey: 'discovery:discoveryPage.tabs.profiles', keywords: ['discovery profiles', 'scan profiles', 'subnets'], generic: true },
  { parent: '/discovery', href: '/discovery#jobs', name: 'Jobs', labelKey: 'discovery:discoveryPage.tabs.jobs', keywords: ['discovery jobs', 'scan jobs'], generic: true },
  { parent: '/discovery', href: '/discovery#topology', name: 'Topology', labelKey: 'discovery:discoveryPage.tabs.topology', keywords: ['network map', 'network diagram', 'network topology'], requiredPermission: topologyRead },
  { parent: '/discovery', href: '/discovery#changes', name: 'Network changes', labelKey: 'discovery:discoveryPage.tabs.changes', keywords: ['new devices on network', 'rogue devices'] },
  { parent: '/discovery', href: '/discovery#baselines', name: 'Baselines', labelKey: 'discovery:discoveryPage.tabs.baselines', keywords: ['network baselines'], generic: true },
  // Security
  { parent: '/dns-security', href: '/dns-security#integrations', name: 'Integrations', labelKey: 'security:dnsSecurityDnsSecurityPage.tabs.integrations', keywords: ['dns integrations', 'cisco umbrella', 'dnsfilter'], generic: true },
  { parent: '/dns-security', href: '/dns-security#policies', name: 'Policies', labelKey: 'security:dnsSecurityDnsSecurityPage.tabs.policies', keywords: ['dns policies'], generic: true },
  { parent: '/dns-security', href: '/dns-security#events', name: 'Events', labelKey: 'security:dnsSecurityDnsSecurityPage.tabs.events', keywords: ['dns events', 'blocked domains'], generic: true },
  { parent: '/pam', href: '/pam#requests', name: 'Requests', labelKey: 'security:pamPamPage.tabs.requests', keywords: ['elevation requests'] },
  { parent: '/pam', href: '/pam#rules', name: 'Rules', labelKey: 'security:pamPamPage.tabs.rules', keywords: ['elevation rules', 'pam rules'], generic: true },
  { parent: '/pam', href: '/pam#signer-groups', name: 'Signer Groups', labelKey: 'security:pamPamPage.tabs.signerGroups', keywords: ['trusted publishers', 'code signing'] },
  { parent: '/pam', href: '/pam#audit', name: 'Audit', labelKey: 'security:pamPamPage.tabs.audit', keywords: ['pam audit', 'elevation history'], generic: true },
  { parent: '/sensitive-data', href: '/sensitive-data#findings', name: 'Findings', labelKey: 'security:sensitiveDataSensitiveDataPage.tabs.findings', keywords: ['sensitive data findings'], generic: true },
  { parent: '/sensitive-data', href: '/sensitive-data#scans', name: 'Scans', labelKey: 'security:sensitiveDataSensitiveDataPage.tabs.scans', keywords: ['data scans'], generic: true },
  { parent: '/sensitive-data', href: '/sensitive-data#policies', name: 'Policies', labelKey: 'security:sensitiveDataSensitiveDataPage.tabs.policies', keywords: ['data discovery policies'], generic: true },
  { parent: '/cis-hardening', href: '/cis-hardening#baselines', name: 'Baselines', labelKey: 'security:cisHardeningCisHardeningPage.tabs.baselines', keywords: ['cis baselines'], generic: true },
  { parent: '/cis-hardening', href: '/cis-hardening#remediations', name: 'Remediations', labelKey: 'security:cisHardeningCisHardeningPage.tabs.remediations', keywords: ['remediation', 'cis remediation'] },
  { parent: '/audit-baselines', href: '/audit-baselines#baselines', name: 'Baselines', labelKey: 'security:auditBaselinesAuditBaselinesPage.tabs.baselines', keywords: ['baseline list'], generic: true, requiredPermission: auditRead },
  { parent: '/audit-baselines', href: '/audit-baselines#approvals', name: 'Approvals', labelKey: 'security:auditBaselinesAuditBaselinesPage.tabs.approvals', keywords: ['baseline approvals', 'approve baseline'], requiredPermission: auditRead },
  // Backup
  { parent: '/backup', href: '/backup#verification', name: 'Verification', labelKey: 'backup:backupTabs.verification', keywords: ['backup verification', 'test restore', 'restore test', 'integrity check'] },
  { parent: '/backup', href: '/backup#profiles', name: 'Profiles', labelKey: 'backup:backupTabs.profiles', keywords: ['backup profiles'], generic: true },
  { parent: '/backup', href: '/backup#snapshots', name: 'Snapshots', labelKey: 'backup:snapshotBrowser.snapshots', keywords: ['snapshot', 'restore points', 'recovery points'] },
  { parent: '/backup', href: '/backup#restore', name: 'Restore', labelKey: 'backup:backupTabs.restore', keywords: ['restore files', 'recover files', 'file recovery'] },
  { parent: '/backup', href: '/backup#mssql', name: 'SQL Server', labelKey: 'backup:backupJobList.kind.mssql', keywords: ['mssql', 'sql', 'sql backup', 'database backup'], feature: 'backup_mssql', requiredPermission: orgsRead },
  { parent: '/backup', href: '/backup#hyperv', name: 'Hyper-V', labelKey: 'backup:backupJobList.kind.hyperv', keywords: ['hyperv', 'hyper v', 'virtual machines', 'vm backup'], feature: 'backup_hyperv' },
  { parent: '/backup', href: '/backup#vault', name: 'Vault', labelKey: 'backup:backupTabs.vault', keywords: ['local vault', 'local backup', 'nas'], feature: 'backup_local_vault' },
  { parent: '/backup', href: '/backup#sla', name: 'SLA', labelKey: 'backup:backupTabs.sla', keywords: ['backup sla', 'rpo', 'rto'], feature: 'backup_sla', generic: true },
  { parent: '/backup', href: '/backup#encryption', name: 'Encryption', labelKey: 'backup:backupTabs.encryption', keywords: ['backup encryption', 'backup keys'], generic: true, feature: 'backup_client_encryption', requiredPermission: orgsRead },
  { parent: '/backup', href: '/backup#recovery-bootstrap', name: 'Recovery Bootstrap', labelKey: 'backup:recoveryBootstrapTab.recoveryBootstrap', keywords: ['bare metal', 'bare-metal', 'bare metal recovery', 'bmr', 'recovery media', 'recovery usb', 'boot media'], feature: 'backup_bare_metal' },
  // AI
  // Permissions are those each tab's own read asks for.
  { parent: '/ai-risk', href: '/ai-risk#analytics', name: 'Analytics', labelKey: 'security:aiRiskAiRiskDashboard.analytics', keywords: ['tool usage', 'ai tool analytics'], generic: true, requiredPermission: aiAudit },
  { parent: '/ai-risk', href: '/ai-risk#rate-limits', name: 'Rate Limits', labelKey: 'security:aiRiskAiRiskDashboard.rateLimits', keywords: ['tool limits'], requiredPermission: { resource: 'ai_sessions', action: 'use' } },
  { parent: '/ai-risk', href: '/ai-risk#approvals', name: 'Approvals', labelKey: 'security:aiRiskAiRiskDashboard.approvals', keywords: ['ai approval history'], generic: true, requiredPermission: aiAudit },
  { parent: '/ai-risk', href: '/ai-risk#denials', name: 'Denials', labelKey: 'security:aiRiskAiRiskDashboard.denials', keywords: ['blocked actions', 'denied tools'], requiredPermission: aiAudit },
  { parent: '/ai-risk', href: '/ai-risk#proposals', name: 'Script Proposals', labelKey: 'security:aiRiskAiRiskDashboard.proposals', keywords: ['ai scripts', 'proposed scripts'], requiredPermission: orgsRead },
  { parent: '/ai-risk', href: '/ai-risk#discovery', name: 'Tool discovery', labelKey: 'security:aiRiskAiRiskDashboard.discovery', requiredPermission: aiAudit },
  { parent: '/operator', href: '/operator#tab=library', name: 'Library', labelKey: 'aiOperator:workspace.tabs.library', keywords: ['recipes', 'recipe library'], generic: true },
  // Administration
  { parent: '/admin/system', href: '/admin/system?tab=deprecations', name: 'Deprecations', labelKey: 'admin:admin.systemPage.tabs.deprecations', keywords: ['deprecated'] },
  { parent: '/admin/system', href: '/admin/system?tab=health', name: 'Health', labelKey: 'admin:admin.systemPage.tabs.health', keywords: ['system health', 'server status'], generic: true },
  // Integrations. Permissions are those the tab's own reads ask for.
  { parent: '/integrations', href: '/integrations#overview', name: 'Connection health', labelKey: 'integrations:connectionHealthPanel.title', keywords: ['integration status', 'integration health'], ...INTEGRATION_GATES.overview },
  { parent: '/integrations', href: '/integrations#psa', name: 'PSA', labelKey: 'integrations:integrationsPage.psa', keywords: ['connectwise', 'autotask', 'ticket sync', 'professional services automation'], ...INTEGRATION_GATES.psa },
  { parent: '/integrations', href: '/integrations#sentinelone', name: 'SentinelOne', labelKey: 'integrations:integrationsPage.sentinelone', keywords: ['sentinel one', 's1'], ...INTEGRATION_GATES.sentinelone },
  { parent: '/integrations', href: '/integrations#huntress', name: 'Huntress', labelKey: 'integrations:integrationsPage.huntress', keywords: ['mdr'], ...INTEGRATION_GATES.huntress },
  { parent: '/integrations', href: '/integrations#edr', name: 'EDR providers', labelKey: 'integrations:integrationsPage.edrProviders', keywords: ['edr integration'], ...INTEGRATION_GATES.edr },
  { parent: '/integrations', href: '/integrations#google', name: 'Google Workspace', labelKey: 'integrations:integrationsPage.googleWorkspace', keywords: ['g suite', 'gsuite', 'google'], ...INTEGRATION_GATES.google },
  { parent: '/integrations', href: '/integrations#m365', name: 'Microsoft 365', labelKey: 'integrations:integrationsPage.microsoft365', keywords: ['m365', 'office 365', 'o365', 'entra', 'azure ad', 'cloud tenants'], ...INTEGRATION_GATES.m365 },
  { parent: '/integrations', href: '/integrations#backup', name: 'Backup', labelKey: 'integrations:integrationsPage.backup', keywords: ['backup integrations', 'backup providers'], generic: true, ...INTEGRATION_GATES.backup },
  { parent: '/integrations', href: '/integrations#unifi', name: 'UniFi', labelKey: 'integrations:integrationsPage.unifi', keywords: ['ubiquiti'], ...INTEGRATION_GATES.unifi },
  { parent: '/integrations', href: '/integrations#pax8', name: 'Pax8', labelKey: 'integrations:integrationsPage.pax8', keywords: ['distributor', 'distributors', 'license ordering'], ...INTEGRATION_GATES.pax8 },
  { parent: '/integrations', href: '/integrations#tdsynnex-ec', name: 'TD SYNNEX EC Express', labelKey: 'integrations:integrationsPage.tdSYNNEXPricing', keywords: ['tdsynnex', 'synnex'], ...INTEGRATION_GATES['tdsynnex-ec'] },
  { parent: '/integrations', href: '/integrations#tdsynnex-sftp', name: 'TD SYNNEX SFTP', labelKey: 'integrations:integrationsPage.tdSYNNEXPriceFile', keywords: ['price file'], ...INTEGRATION_GATES['tdsynnex-sftp'] },
  { parent: '/integrations', href: '/integrations#accounting', name: 'Accounting', labelKey: 'integrations:integrationsPage.accounting', keywords: ['quickbooks', 'xero', 'bookkeeping'], ...INTEGRATION_GATES.accounting },
  { parent: '/integrations', href: '/integrations#stripe', name: 'Payments', labelKey: 'integrations:integrationsPage.payments', keywords: ['stripe', 'online payments', 'card payments'], generic: true, ...INTEGRATION_GATES.stripe },
  { parent: '/integrations', href: '/integrations#webhooks', name: 'Webhooks', labelKey: 'integrations:integrationsPage.webhooks', keywords: ['webhook', 'outgoing webhook', 'http callback'], ...INTEGRATION_GATES.webhooks },
  // Settings → Partner. Its tabs come from the tab registry; this is a card of the Security tab.
  { parent: '/settings/partner', href: '/settings/partner#approval-security', name: 'Approval Security', labelKey: 'settings:orgApprovalSecurityTab.title', keywords: ['step-up', 'approval mfa', 'approver device', 'assurance level'], requiredPermission: { resource: 'users', action: 'read' } },
  // Settings → Ticketing. The Templates tab is the catalogue's own entry.
  { parent: '/settings/ticketing', href: '/settings/ticketing#statuses', name: 'Statuses', labelKey: 'settings:ticketingSettingsTabs.statuses', keywords: ['ticket statuses', 'ticket status'], refusesLimitedPartnerUser: true, requiredPermission: ticketsRead },
  { parent: '/settings/ticketing', href: '/settings/ticketing#priorities', name: 'Priorities & SLAs', labelKey: 'settings:ticketingSettingsTabs.prioritiesSLAs', keywords: ['sla', 'ticket sla', 'priorities', 'response time', 'business hours'], refusesLimitedPartnerUser: true, requiredPermission: ticketsRead },
  { parent: '/settings/ticketing', href: '/settings/ticketing#categories', name: 'Categories', labelKey: 'settings:ticketingSettingsTabs.categories', keywords: ['ticket categories', 'ticket types'], refusesLimitedPartnerUser: true, requiredPermission: ticketsRead },
  { parent: '/settings/ticketing', href: '/settings/ticketing#routing', name: 'Routing', labelKey: 'settings:ticketingSettingsTabs.routing', keywords: ['ticket routing', 'auto assign', 'assignment rules'], requiredPermission: ticketsRead },
  { parent: '/settings/ticketing', href: '/settings/ticketing#forms', name: 'Intake Forms', labelKey: 'settings:ticketingSettingsTabs.intakeForms', keywords: ['ticket forms', 'forms', 'request form'], requiredPermission: ticketsRead },
  { parent: '/settings/ticketing', href: '/settings/ticketing#email', name: 'Email', labelKey: 'settings:ticketingSettingsTabs.email', keywords: ['inbound email', 'email to ticket', 'support mailbox', 'mailbox'], generic: true, requiredPermission: orgsRead },
  { parent: '/settings/ticketing', href: '/settings/ticketing#timeTracking', name: 'Time capture', labelKey: 'settings:ticketingSettingsTabs.timeCapture', keywords: ['time tracking settings', 'timer settings'], requiredPermission: orgsRead },
  // Settings → Billing. Payments is the catalogue's own entry; Defaults is the page itself.
  { parent: '/settings/billing', href: '/settings/billing#documents', name: 'Documents', labelKey: 'billing:partnerBillingSettingsTabs.documents', keywords: ['invoice template', 'invoice layout', 'letterhead', 'invoice footer'], generic: true },
  { parent: '/settings/billing', href: '/settings/billing#agreements', name: 'Agreements', labelKey: 'billing:partnerBillingSettingsTabs.agreements', keywords: ['agreement reminders', 'agreement expiry'], generic: true },
  { parent: '/settings/billing', href: '/settings/billing#rates', name: 'Rates', labelKey: 'billing:partnerBillingSettingsTabs.rates', keywords: ['hourly rate', 'labor rate', 'labour rate', 'billing rates'] },
  { parent: '/settings/billing', href: '/settings/billing#connections', name: 'Connections', labelKey: 'billing:partnerBillingSettingsTabs.connections', keywords: ['billing connections'], generic: true },
];

export const PALETTE_VIEWS: readonly PaletteView[] = [...UNLISTED_PAGES, ...PAGE_TABS];

/**
 * A page's own title where the menu names it otherwise: both find it. Keyed by
 * the href of the menu or catalogue entry.
 */
export const PAGE_NAME_KEYS: Readonly<Record<string, readonly string[]>> = {
  '/security': ['pages:titles.security'],
  '/configuration-policies': ['pages:titles.configurationPolicies'],
  '/software': ['pages:titles.software'],
  '/jobs': ['nav.jobs'],
  '/flows': ['nav.flows'],
  '/endpoint-messages': ['pages:titles.endpointMessages'],
  '/pam': ['pages:titles.pam'],
  '/peripherals': ['pages:titles.peripherals'],
  '/devices/time': ['pages:titles.devicesTime'],
  '/ai-agents/runs': ['pages:titles.aiAgentsRuns'],
  '/ai-agents/impact': ['pages:titles.aiAgentsImpact'],
  '/agreements/templates': ['pages:titles.agreementTemplates'],
  '/billing/autopay': ['pages:titles.billingAutopay'],
  '/logs': ['pages:titles.logs'],
  '/timesheet': ['pages:titles.timesheet'],
  '/admin/account-deletion-requests': ['pages:titles.adminAccountDeletionRequests'],
  '/admin/connected-apps': ['pages:titles.adminConnectedApps'],
  '/admin/monitor-conversion': ['pages:titles.adminMonitorConversion'],
  '/settings/partner': ['pages:titles.settingsPartner'],
  '/settings/billing': ['pages:titles.settingsBilling'],
  '/settings/ticketing': ['pages:titles.settingsTicketing'],
  '/settings/profile': ['pages:titles.settingsProfile'],
  '/settings/sso': ['pages:titles.settingsSso'],
};

/** English terms for the settings catalogue, keyed by its entry id. */
export const SETTINGS_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  partner: ['msp settings', 'company settings', 'my company'],
  users: ['technicians', 'staff', 'team', 'team members', 'invite', 'invite user', 'logins'],
  roles: ['permissions', 'rbac', 'access control', 'user roles'],
  sso: ['saml', 'oidc', 'okta', 'identity provider', 'idp'],
  'access-reviews': ['access review', 'recertification', 'user audit'],
  profile: ['my account', 'change password', 'passkey', 'passkeys', 'authenticator', 'preferences', 'dark mode'],
  'api-keys': ['api key', 'api token', 'tokens', 'rest api'],
  'partner-service-principals': ['service account', 'service accounts', 'machine account'],
  'billing-payments': ['payment settings'],
  billing: ['tax', 'tax rate', 'invoice settings', 'invoice numbers', 'payment terms'],
  plan: ['subscription', 'upgrade', 'license', 'pricing plan'],
  ticketing: ['ticket settings', 'helpdesk settings', 'service desk settings'],
  'ticket-checklist-templates': ['checklists', 'checklist', 'canned responses', 'canned replies', 'ticket templates'],
  catalog: ['products', 'services', 'pricing', 'skus', 'price list'],
  'deliverable-templates': ['deliverables', 'service templates'],
  'enrollment-keys': ['install agent', 'agent installer', 'installer', 'download agent', 'add device', 'enroll device', 'enrolment'],
  'custom-fields': ['udf', 'user defined fields', 'attributes'],
  variables: ['tenant variables', 'script variables', 'secrets'],
  'flow-limits': ['automation limits', 'flow caps'],
  'ai-agents': ['workers', 'ai workers'],
  'ai-usage': ['ai cost', 'ai spend', 'ai credits', 'token usage'],
  'ai-models': ['openai', 'anthropic', 'bring your own key'],
  'ai-script-authoring': ['ai scripts', 'script ai'],
  'wisp-memory': ['remembered facts', 'ai memory'],
  'tool-sources': ['mcp', 'mcp server', 'mcp servers', 'custom tools'],
  'knowledge-sources': ['knowledge base', 'documents for ai'],
  integrations: ['connectors', 'integration', 'third party'],
  'connected-apps': ['oauth', 'oauth apps', 'mcp clients', 'claude'],
  'office-addin-bindings': ['outlook', 'outlook plugin', 'office add-in'],
};

export interface PaletteRecordTab extends NavGate {
  /** What stands behind the `#`. */
  hash: string;
  name: string;
  labelKey: string;
  keywords?: readonly string[];
  /** Says nothing without its record (Overview): offered on the open record only. */
  onRecordOnly?: true;
  /** As on the menu's AI Tasks entry. */
  requiresAiOperatorTasks?: boolean;
}

/** A kind of record whose page has tabs. */
export interface PaletteRecord {
  /** The list a person chooses the record from; its entry decides who may see a tab. */
  list: string;
  /** Address of one record; group 1 is its id. */
  address: RegExp;
  /** The page of record `id`. */
  href: (id: string) => string;
  /** Name of the record's page, the second line of a result on the open record. */
  labelKey: string;
  name: string;
  /** Second line of a result that opens the list, with the tab's name as `tab`. */
  openThenKey: string;
  openThen: string;
  tabs: readonly PaletteRecordTab[];
}

const ID = '([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})';
const device = (hash: string, key: string, name: string, keywords?: readonly string[], more?: Partial<PaletteRecordTab>): PaletteRecordTab =>
  ({ hash, name, labelKey: `devices:deviceDetails.${key}`, keywords, ...more });

/** Linked Profiles is left out: the page has it only on a device that is linked. */
const DEVICE_TABS: readonly PaletteRecordTab[] = [
  device('overview', 'overview', 'Overview', undefined, { onRecordOnly: true }),
  device('details', 'details', 'Details', undefined, { onRecordOnly: true }),
  device('performance', 'performance', 'Performance', ['cpu', 'memory', 'ram', 'cpu usage', 'disk usage']),
  device('alerts', 'alerts', 'Alerts'),
  device('anomalies', 'anomalies', 'Anomalies', ['unusual behavior']),
  device('tickets', 'tickets', 'Tickets', undefined, { requiresModule: 'service_management' }),
  device('operator-tasks', 'operatorTasks', 'AI Tasks', undefined, { requiresAiOperatorTasks: true, requiredPermission: { resource: 'ai_agents', action: 'read' } }),
  device('eventlog', 'eventLog', 'Event Log', ['device event log']),
  { hash: 'topology', name: 'Topology', labelKey: 'topology:title', requiredPermission: topologyRead },
  device('monitoring', 'monitoring', 'Monitoring', ['services', 'processes', 'service watch']),
  device('compliance', 'compliance', 'Compliance'),
  device('hardware', 'hardware', 'Hardware', ['serial number', 'motherboard', 'disks']),
  device('software', 'software', 'Software'),
  device('patches', 'patches', 'Patches'),
  device('vulnerabilities', 'vulnerabilities', 'Vulnerabilities'),
  device('peripherals', 'peripherals', 'Peripherals', ['usb devices', 'bluetooth']),
  device('workloads', 'workloads', 'Workloads', ['containers', 'docker', 'vms']),
  device('system-restore', 'systemRestore', 'System Restore'),
  device('scripts', 'scripts', 'Scripts', undefined, { requiredPermission: { resource: 'scripts', action: 'read' } }),
  device('management', 'management', 'Management', ['agent settings', 'agent version']),
  device('effective-config', 'config', 'Applied policies', ['configuration', 'effective configuration', 'effective policy', 'resultant policy', 'rsop']),
  { hash: 'onedrive', name: 'OneDrive', labelKey: 'nav.oneDrive' },
  device('security', 'security', 'Security'),
  device('playbooks', 'playbooks', 'Playbooks', ['remediation playbooks'], { feature: 'playbooks' }),
  device('activities', 'activities', 'Activities', ['device audit log']),
  device('connections', 'connections', 'Connections', ['open ports', 'netstat', 'network connections']),
  device('ip-history', 'ipHistory', 'IP History', ['ip address', 'public ip']),
  device('change-history', 'changeHistory', 'Change History', ['what changed']),
  device('filesystem', 'diskCleanup', 'Disk Cleanup', ['disk space', 'large files', 'free space']),
  device('boot-performance', 'bootPerf', 'Boot performance', ['boot time', 'startup time', 'startup programs', 'slow boot']),
  device('backup', 'backup', 'Backup'),
];

/** The English name of each policy feature. A new feature type does not compile without one. */
const POLICY_FEATURES: Record<ConfigFeatureType, readonly [name: string, ...keywords: string[]]> = {
  patch: ['Patches'],
  monitors: ['Monitors'],
  backup: ['Backup'],
  security: ['Security'],
  maintenance: ['Maintenance', 'maintenance window', 'maintenance windows', 'maintenance mode'],
  compliance: ['Compliance'],
  automation: ['Automations'],
  event_log: ['Event Logs', 'event log collection'],
  software_policy: ['Software Policy'],
  sensitive_data: ['Data Discovery'],
  peripheral_control: ['Peripheral Control', 'usb blocking'],
  warranty: ['Warranty', 'warranty expiry'],
  helper: ['Breeze Assist', 'tray icon', 'tray app', 'helper'],
  remote_access: ['Remote Access'],
  pam: ['Privileged Access'],
  vulnerability: ['Vulnerability Scanning'],
  onedrive_helper: ['OneDrive Helper', 'known folder move', 'folder backup'],
  device_lifecycle: ['Device Lifecycle', 'stale devices', 'auto decommission'],
  hardware_monitoring: ['Hardware Monitoring', 'smart', 'temperature', 'raid'],
  time_sync: ['Time sync', 'ntp server'],
  workload_inventory: ['Workload inventory'],
  security_agents: ['Security Agents', 'deploy edr'],
  system_protection: ['System Protection', 'restore points policy'],
  containment: ['Containment', 'network isolation', 'isolate device'],
  oem_updates: ['Vendor updates'],
  wake_on_lan: ['Wake on LAN', 'wol', 'wake-on-lan', 'wake up'],
};

const orgSetting = (hash: string, key: string, name: string, keywords?: readonly string[], more?: Partial<PaletteRecordTab>): PaletteRecordTab =>
  ({ hash, name, labelKey: `settings:orgSettingsPage.nav.${key}`, keywords, ...more });

/**
 * The tabs of an organization's settings. Contacts and Cloud tenants leave that page, and whether Domains opens depends
 * on a role that only the server knows, so they are not among them.
 */
const ORG_SETTINGS_TABS: readonly PaletteRecordTab[] = [
  orgSetting('general', 'general', 'General', undefined, { onRecordOnly: true }),
  orgSetting('billing', 'billing', 'Billing', ['tax exempt', 'billing address'], { onRecordOnly: true }),
  orgSetting('pax8', 'pax8', 'Pax8', undefined, { onRecordOnly: true }),
  orgSetting('extensions', 'extensions', 'Extensions'),
  orgSetting('branding', 'branding', 'Branding', undefined, { onRecordOnly: true }),
  orgSetting('portal', 'portal', 'Customer Portal', ['portal settings'], { onRecordOnly: true }),
  orgSetting('security', 'security', 'Security', undefined, { onRecordOnly: true }),
  orgSetting('approval-security', 'approvalSecurity', 'Approval Security', ['step-up', 'approval mfa']),
  orgSetting('ai', 'ai', 'AI', ['ai budget'], { onRecordOnly: true }),
  orgSetting('remote-access', 'remoteAccess', 'Remote Access', undefined, { onRecordOnly: true }),
  orgSetting('event-logs', 'eventLogs', 'Event Logs', undefined, { onRecordOnly: true }),
  orgSetting('audit-retention', 'auditRetention', 'Audit Retention', ['retention', 'log retention']),
  orgSetting('notifications', 'notifications', 'Notifications', undefined, { onRecordOnly: true }),
  orgSetting('ticketing', 'ticketing', 'Ticketing', undefined, { onRecordOnly: true }),
];

export const ORG_SETTINGS_RECORD: PaletteRecord = {
  list: '/organizations',
  address: new RegExp(`^/(?:settings/)?organizations/${ID}/?$`),
  href: (id) => `/settings/organizations/${id}`,
  labelKey: 'pages:titles.settingsOrganizationsDetail',
  name: 'Organization Settings',
  openThenKey: 'layout.search.openThen.organization',
  openThen: 'Open the settings of an organization, then {{tab}}',
  tabs: ORG_SETTINGS_TABS,
};

export const PALETTE_RECORDS: readonly PaletteRecord[] = [
  {
    list: '/devices',
    address: new RegExp(`^/devices/${ID}/?$`),
    href: (id) => `/devices/${id}`,
    labelKey: 'pages:titles.devicesDetail',
    name: 'Device Details',
    openThenKey: 'layout.search.openThen.device',
    openThen: 'Open a device, then {{tab}}',
    tabs: DEVICE_TABS,
  },
  {
    list: '/configuration-policies',
    address: new RegExp(`^/configuration-policies/${ID}/?$`),
    href: (id) => `/configuration-policies/${id}`,
    labelKey: 'pages:titles.configurationPoliciesDetail',
    name: 'Configuration Policy',
    openThenKey: 'layout.search.openThen.policy',
    openThen: 'Open a policy, then {{tab}}',
    tabs: CONFIG_FEATURE_TYPES.map((type) => {
      const [name, ...keywords] = POLICY_FEATURES[type];
      return {
        hash: type,
        name,
        labelKey: configFeatureLabelKey(type),
        keywords,
      };
    }),
  },
  {
    list: '/audit-baselines',
    address: new RegExp(`^/audit-baselines/${ID}/?$`),
    href: (id) => `/audit-baselines/${id}`,
    labelKey: 'pages:titles.auditBaselinesDetail',
    name: 'Compliance Baseline',
    openThenKey: 'layout.search.openThen.baseline',
    openThen: 'Open a baseline, then {{tab}}',
    tabs: [
      { hash: 'overview', name: 'Overview', labelKey: 'security:auditBaselinesBaselineDetailPage.tabs.overview', onRecordOnly: true, requiredPermission: auditRead },
      { hash: 'compliance', name: 'Compliance', labelKey: 'security:auditBaselinesBaselineDetailPage.tabs.compliance', onRecordOnly: true, requiredPermission: auditRead },
      { hash: 'apply', name: 'Apply', labelKey: 'security:auditBaselinesBaselineDetailPage.tabs.apply', keywords: ['apply baseline'], requiredPermission: auditRead },
    ],
  },
  ORG_SETTINGS_RECORD,
];
