import { COMPOUND, EARLIER, EMAIL, FOUR_WORDS, ID, LATER, NOW, URL_60, WORD } from '../names';
import type { Answers } from './types';

/** An id for a row that no other file names. */
const row = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const day = (time: string) => time.slice(0, 10);
const list = (data: readonly unknown[]) => ({ data, pagination: { page: 1, limit: 100, total: data.length } });
const LONG_TEXT = `${COMPOUND} ${WORD} ${EMAIL} ${URL_60}`;
const PHONE = '+49 30 0000000';
const LONG_AGO = '2026-08-01T08:00:00.000Z';

// ---- Organizations and sites ----

const organization = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id, partnerId: ID.partner, name, slug: 'customer', status: 'active', type: 'customer', currencyCode: 'EUR', deviceCount: 1284,
  billingAddressLine1: COMPOUND, billingAddressLine2: WORD, billingAddressCity: WORD, billingAddressRegion: FOUR_WORDS,
  billingAddressPostalCode: '00000', billingAddressCountry: 'DE', createdAt: EARLIER, updatedAt: EARLIER, ...more,
});
const organizations = [organization(ID.org, FOUR_WORDS), organization(ID.otherOrg, COMPOUND, { deviceCount: 12 })];

const readiness = (orgId: string, more: Record<string, unknown> = {}) => ({
  orgId, type: 'customer', status: 'active',
  setup: { sites: 2, devices: 1284, lastSeenAt: LONG_AGO, policyAssigned: false, backupConfigured: false, backupApplicable: true },
  account: {
    primaryContact: { name: WORD, email: null, phone: null, mobile: null },
    billingRoleContact: false, billingAddress: false, pendingInvitations: 12, overdueInvoices: 34, activeContracts: 0,
  },
  integrations: [
    { system: 'quickbooks', state: 'pending', reason: 'suggested_match' },
    { system: 'psa', state: 'error', reason: 'sync_error', provider: 'connectwise' },
    { system: 'm365', state: 'pending', reason: 'consent_pending', label: COMPOUND },
    { system: 'external', state: 'linked', label: WORD },
  ],
  tickets: { open: 962, awaitingCustomer: 128, slaBreached: 64 },
  ...more,
});

const site = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id, orgId: ID.org, orgName: FOUR_WORDS, name, timezone: 'America/Argentina/ComodRivadavia', deviceCount: 1284, removedDeviceCount: 12,
  address: { line1: COMPOUND, line2: WORD, city: WORD, state: FOUR_WORDS, postalCode: '00000', country: 'DE' },
  contact: { name: WORD, email: EMAIL, phone: PHONE }, createdAt: EARLIER, ...more,
});

// ---- Organization record ----

const contact = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id, orgId: ID.org, siteId: null, name, email: EMAIL, phone: PHONE, mobile: PHONE, title: COMPOUND,
  roles: ['billing', 'technical', 'escalation', 'admin', 'site', 'after_hours', 'portal'], isPrimary: false, notes: LONG_TEXT,
  createdAt: EARLIER, updatedAt: EARLIER, createdVia: 'manual', requesterConfirmedBy: null, requesterConfirmedAt: null, ...more,
});

const deliverable = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id, orgId: ID.org, contractId: ID.contract, name, description: LONG_TEXT, cadence: 'quarterly', anchorDueDate: day(LATER),
  effectiveFrom: day(EARLIER), effectiveUntil: null, leadDays: 14, graceDays: 7, artifactRequired: true, completionMode: 'explicit',
  autoEvidenceReportId: null, ownerUserId: ID.user, ticketCategoryId: null, instructions: LONG_TEXT, checklistTemplateId: null,
  portalVisible: true, active: true, sortOrder: 0, createdBy: ID.user, createdAt: EARLIER, updatedAt: EARLIER, contractName: COMPOUND,
  nextDue: day(LATER), lastDelivered: { at: EARLIER, late: true, note: WORD }, openCount: 3, status: 'late', ...more,
});

const document = (id: string, title: string, more: Record<string, unknown> = {}) => ({
  id, orgId: ID.org, title, description: LONG_TEXT, category: 'evidence', contentType: 'application/pdf', byteSize: 12_345_678,
  sha256: 'a'.repeat(64), originalFilename: `${WORD}.pdf`, uploadedByUserId: ID.user, portalVisible: true,
  supersedesDocumentId: null, supersededByDocumentId: null, createdAt: EARLIER, ...more,
});

const member = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id, name, email: EMAIL, roleId: ID.other, roleName: COMPOUND, status: 'active', lastLoginAt: EARLIER,
  mfaEnabled: false, mfaProtected: false, mfaStatus: 'overdue', siteIds: [ID.site], createdAt: EARLIER, ...more,
});

const trustValues = {
  introHtml: `<p>${LONG_TEXT}</p>`, searchIndexable: true, showPercentages: true, showDeviceCount: true, showManagedBy: true,
  showHistory: true, hiddenControlIds: [], frameworkView: ['cis_v8', 'nist_csf_2'],
};
const assessment = (id: string, category: string, status: string, percent: number | null, unit = 'devices') => ({
  id, category, source: 'telemetry', unit, status, reason: null, percent, assessed: 1200, eligible: 1284, evidenceAsOf: EARLIER,
  frameworkRefs: [{ framework: 'cis_v8', ref: '6.3' }, { framework: 'nist_csf_2', ref: 'PR.AA-03' }],
});
const assessments = [
  assessment('mfa_enforced_m365', 'identity_access', 'attention', 84, 'users'),
  assessment('edr_coverage', 'endpoint_protection', 'met', 99),
  assessment('disk_encryption', 'data_protection', 'not_met', 12),
  assessment('backups_verified', 'data_protection', 'not_assessed', null),
];
const declared = { id: 'incident_response_plan', category: 'governance', title: COMPOUND, description: LONG_TEXT, source: 'declared', frameworkRefs: [] };

const accessRequest = (id: string, status: string, more: Record<string, unknown> = {}) => ({
  id, status, requesterEmail: EMAIL, requesterName: WORD, requesterCompany: COMPOUND, purpose: LONG_TEXT, ndaAccepted: true,
  createdAt: EARLIER, emailVerifiedAt: EARLIER, decidedAt: null, decisionNote: null, grantExpiresAt: null, revokedAt: null,
  downloadCount: 0, lastDownloadedAt: null, grantedDocumentIds: [], expiresAt: LATER, expired: false, ...more,
});

// ---- Audit entries: the list sends `details` as text, the log as an object ----

const entry = (id: string, action: string, type: string, resourceId: string, name: string, result = 'success') => ({
  id, orgId: ID.org, timestamp: EARLIER, action, resource: { type, id: resourceId, name }, resourceType: type,
  details: { path: URL_60, note: LONG_TEXT }, ipAddress: '192.0.2.10', userAgent: `Mozilla/5.0 ${WORD}`, result, sessionId: null,
  user: { id: ID.user, name: COMPOUND, email: EMAIL, role: 'user', department: '' },
  changes: { before: {}, after: { name: WORD, website: URL_60 } }, correction: null, corrects: null,
});
const entries = [
  entry(row(1), 'device.update', 'device', ID.device, WORD),
  entry(row(2), 'organization.update', 'organization', ID.org, COMPOUND, 'failure'),
  entry(row(3), 'configuration_policy.update', 'configuration_policy', ID.policy, 'Baseline for the harbour office', 'denied'),
];

// ---- Alerts ----

const alert = (id: string, title: string, more: Record<string, unknown> = {}) => ({
  id, title, message: LONG_TEXT, severity: 'critical', status: 'active', deviceId: ID.device, deviceName: COMPOUND, deviceHostname: WORD,
  ownerKind: 'device', ownerLabel: COMPOUND, subjectName: COMPOUND, orgId: ID.org, orgName: FOUR_WORDS, ruleId: row(10), ruleName: COMPOUND,
  monitorId: row(20), triggeredAt: EARLIER, createdAt: EARLIER, acknowledgedAt: null, acknowledgedBy: null, acknowledgedByName: null,
  resolvedAt: null, suppressedUntil: null, stale: false, deviceOfflineSince: null, ...more,
});
const firstAlert = alert(ID.alert, WORD, {
  stale: true, deviceOfflineSince: EARLIER, correlationGroupId: row(30), correlationRole: 'root', correlationGroupStatus: 'open',
  correlationMemberCount: 48, correlationChildCount: 47, noiseReductionPercent: 96,
  aiVerdict: {
    id: row(31), classification: 'recurring_pattern', confidence: 0.92, rationale: LONG_TEXT, patternKind: 'weekly',
    feedback: null, feedbackBy: null, suggestedIntentId: null,
  },
});
const alerts = [
  firstAlert,
  alert(row(11), 'Disk is nearly full on the file server', {
    severity: 'high', status: 'acknowledged', acknowledgedAt: EARLIER, acknowledgedBy: ID.user, acknowledgedByName: COMPOUND,
  }),
  alert(row(12), `${COMPOUND} ${COMPOUND}`, { severity: 'low', status: 'suppressed', suppressedUntil: LATER, orgId: ID.otherOrg, orgName: COMPOUND }),
];

// ---- Monitors ----

const monitor = (id: string, name: string, kind: string, severity: string, more: Record<string, unknown> = {}) => ({
  id, name, description: LONG_TEXT, kind, severity, enabled: true, orgId: null, partnerId: ID.partner, builtinKey: null,
  attachmentCount: 12, createdAt: EARLIER, updatedAt: EARLIER, ...more,
});

const unconvertible = (sourceTable: string, sourceId: string, name: string, reason: string) => ({
  sourceTable, sourceId, name, reason, policyId: ID.policy, policyName: COMPOUND, retiredAt: EARLIER,
});

const conversion = (id: string, sourceName: string, more: Record<string, unknown> = {}) => ({
  id, sourceTable: 'config_policy_alert_rules', sourceId: row(40), sourceName, policyId: ID.policy, convertedBy: ID.user,
  convertedByName: COMPOUND, convertedAt: EARLIER, revertedAt: null, revertable: true,
  outputs: [{ monitorId: row(20), monitorName: COMPOUND, role: 'primary', reused: false }], ...more,
});

const systemRules = [
  { id: row(50), name: WORD, orgId: ID.org, severity: 'high', isActive: true, systemManaged: true, systemSource: 'policy-evaluation', systemSubject: COMPOUND },
  { id: row(51), name: COMPOUND, orgId: ID.otherOrg, severity: 'medium', isActive: false, systemManaged: true, systemSource: 'config-policy-compliance', systemSubject: FOUR_WORDS },
];
const legacyRule = (id: string, name: string, targetType: string, targetId: string) => ({
  id, name, templateId: row(55), templateName: COMPOUND, targetType, targetId, orgId: ID.org, partnerId: null, severity: 'critical',
  isActive: true, managedByMonitorId: null, convertedToMonitorId: null, systemManaged: false,
});
const legacyRules = [legacyRule(row(52), WORD, 'site', ID.site), legacyRule(row(53), COMPOUND, 'org', ID.org)];

const lifecycle = { autoResolve: true, rearmMode: 'after_delay', rearmDelayMinutes: 1440, cooldownMinutes: 120 };

// ---- Delivery ----

const MAIL = row(60);
const HOOK = row(61);
const ESCALATION = row(70);
const channel = (id: string, name: string, type: string, config: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  id, orgId: ID.org, name, type, enabled: true, config, lastTestedAt: EARLIER, lastTestStatus: 'success', lastTestError: null,
  createdAt: EARLIER, updatedAt: EARLIER, ...more,
});
const routingRule = (id: string, name: string, priority: number, more: Record<string, unknown> = {}) => ({
  id, orgId: ID.org, partnerId: null, name, priority, conditions: { severities: ['critical', 'high', 'medium', 'low', 'info'] },
  channelIds: [MAIL, HOOK], escalationPolicyId: ESCALATION, enabled: true, isDefault: false, ...more,
});
const sharedChannel = { id: row(63), name: COMPOUND, type: 'teams', enabled: true, inherited: true };

const rails: Record<string, { data: readonly unknown[]; inherited: readonly unknown[] }> = {
  channels: {
    data: [
      channel(MAIL, WORD, 'email', { recipients: [EMAIL, `second.${EMAIL}`] }),
      channel(HOOK, COMPOUND, 'webhook', { url: URL_60 }, { lastTestStatus: 'failed', lastTestError: LONG_TEXT }),
      channel(row(62), 'Night shift at the harbour', 'slack', { channel: `#${WORD}` }, { enabled: false, lastTestedAt: null, lastTestStatus: null }),
    ],
    inherited: [sharedChannel],
  },
  routing: {
    data: [
      routingRule(row(64), WORD, 10, { conditions: { severities: ['critical', 'high'], monitorKinds: ['disk', 'patch_compliance', 'service'], siteIds: [ID.site] } }),
      routingRule(row(65), COMPOUND, 20, { enabled: false }),
      routingRule(row(67), 'Rota of the harbour', 30),
      routingRule(row(66), FOUR_WORDS, 1000, { isDefault: true, conditions: {} }),
    ],
    inherited: [],
  },
  escalation: {
    data: [
      {
        id: ESCALATION, orgId: ID.org, partnerId: null, name: WORD, missingChannelSteps: [], missingChannelIds: [],
        steps: [
          { delayMinutes: 15, channelIds: [MAIL, HOOK], userIds: [ID.user], renotify: { everyMinutes: 30, maxTimes: 5 } },
          { delayMinutes: 240, channelIds: [HOOK], userIds: [] },
        ],
      },
      { id: row(71), orgId: ID.org, partnerId: null, name: 'Weekend watch of the harbour', missingChannelSteps: [], missingChannelIds: [], steps: [{ delayMinutes: 5, channelIds: [MAIL], userIds: [] }] },
    ],
    inherited: [{ id: row(72), name: COMPOUND, stepCount: 4, inherited: true }],
  },
};

/** Organizations, sites, alerts, monitors and alert delivery. */
export const organizationAnswers: Answers = {
  'GET /orgs': list(organizations),
  'GET /orgs/organizations': list(organizations),
  'GET /orgs/organizations/:id': (url) => organizations.find(({ id }) => url.pathname.endsWith(id)) ?? organizations[0],
  'GET /orgs/sites': list([
    site(ID.site, COMPOUND),
    site(ID.other, 'Harbour office', { orgId: ID.otherOrg, orgName: COMPOUND }),
  ]),
  'GET /orgs/account-readiness': {
    partnerId: ID.partner, serviceManagementMode: 'native',
    capabilities: {
      sites: true, devices: true, policies: true, contacts: true, portalUsers: true,
      invoices: true, tickets: true, integrations: true, contracts: true, backup: true,
    },
    connectors: [
      { system: 'quickbooks', state: 'reauth_required' },
      { system: 'psa', state: 'connected', provider: 'connectwise' },
      { system: 'pax8', state: 'error' },
    ],
    orgs: [
      readiness(ID.org),
      readiness(ID.otherOrg, { setup: { sites: 0, devices: 0, lastSeenAt: null, policyAssigned: false, backupConfigured: false, backupApplicable: false } }),
    ],
  },

  'GET /orgs/organizations/:id/summary': {
    orgId: ID.org,
    devices: { total: 1284, online: 1100, offline: 120, maintenance: 32, quarantined: 12, updating: 10, pending: 10 },
    alerts: { open: 1284, critical: 128, high: 256 },
    tickets: { open: 962, awaitingCustomer: 128 },
    contracts: { active: 12, nextRenewalAt: LATER },
    invoices: { outstanding: '1234567.89', currencyCode: 'EUR', nextDueAt: LATER, overdueCount: 34 },
    sites: { count: 2 },
    contacts: { count: 2, primary: { id: row(80), name: WORD, email: EMAIL, phone: PHONE }, sitePrimaries: [] },
    portalUsers: { count: 2 }, lastActivityAt: EARLIER,
  },
  'GET /orgs/:id/key-dates': {
    data: [
      { id: row(81), source: 'key_date', label: WORD, kind: 'insurance_renewal', date: day(LATER), recursAnnually: true, remindDaysBefore: 30, ownerUserId: ID.user, portalVisible: true, notes: LONG_TEXT, contractId: null },
      { id: ID.contract, source: 'contract_end', label: COMPOUND, kind: 'vendor_contract_end', date: day(LATER), recursAnnually: false, remindDaysBefore: null, ownerUserId: null, portalVisible: false, notes: null, contractId: ID.contract },
      { id: row(79), source: 'key_date', label: 'Fire drill at the harbour', kind: 'insurance_renewal', date: day(LATER), recursAnnually: false, remindDaysBefore: null, ownerUserId: null, portalVisible: false, notes: null, contractId: null },
    ],
  },
  'GET /orgs/organizations/:id/contacts': list([
    contact(row(80), WORD, { isPrimary: true }),
    contact(row(82), 'Front desk of the harbour office', { siteId: ID.site, roles: ['site'], phone: null, notes: null }),
  ]),
  'GET /orgs/organizations/:id/portal-users': {
    data: [
      { id: row(83), email: EMAIL, name: WORD, contactId: row(80), authMethod: 'password', browserAccess: 'granted', effectiveStatus: 'active' },
      { id: row(84), email: `second.${EMAIL}`, name: COMPOUND, contactId: null, authMethod: 'password', browserAccess: 'none', effectiveStatus: 'pending_setup', inviteMail: 'not_sent' },
    ],
  },
  'GET /orgs/organizations/:id/portal-access-requests': { data: [{ id: row(85), email: `third.${EMAIL}`, name: WORD, status: 'pending', createdAt: EARLIER }] },
  'GET /orgs/organizations/:id/portal-settings': { data: { enableDocuments: true } },
  'GET /orgs/:id/deliverables': {
    data: [
      deliverable(row(86), WORD),
      deliverable(row(87), 'Yearly restore rehearsal', { cadence: 'annual', status: 'due_soon', lastDelivered: null, openCount: 0 }),
      deliverable(row(88), COMPOUND, { cadence: 'one_time', status: 'inactive', active: false, nextDue: null }),
    ],
  },
  'GET /orgs/:id/users': {
    data: [
      member(row(89), WORD),
      member(row(90), 'Harbour office administrator', { status: 'invited', mfaStatus: 'pending', lastLoginAt: null, siteIds: null }),
    ],
  },
  'GET /orgs/:id/documents': {
    data: [
      document(row(91), WORD),
      document(row(92), 'Runbook for the harbour office', { category: 'runbook', portalVisible: false }),
      document(row(93), COMPOUND, { category: 'policy', description: null }),
    ],
  },

  'GET /orgs/:id/trust-page': {
    data: {
      page: {
        id: row(94), orgId: ID.org, isPartnerHome: false, publishedAt: EARLIER, publicationRevision: 12, ...trustValues,
        securityContactEmail: EMAIL, websiteUrl: URL_60, ndaText: LONG_TEXT, accessRequestCreatesTicket: true,
        embedAllowedOrigins: ['https://example.com'], publicationAuthorizedBy: ID.user, publicationAuthorizedAt: EARLIER, lastEvaluatedAt: EARLIER,
      },
      publicPath: `/trust/northwind/${WORD.toLowerCase()}`, badgePath: `/trust/northwind/${WORD.toLowerCase()}/badge.svg`,
      embedPath: `/trust/northwind/${WORD.toLowerCase()}/embed`,
      slugs: { partnerSlug: 'northwind', orgSlug: WORD.toLowerCase(), valid: true, problems: [] },
      canPublish: { allowed: true, reason: null },
      documents: [
        { documentId: row(91), visibility: 'gated', disclosureConfirmedAt: EARLIER, sortOrder: 0, title: WORD, category: 'evidence', contentType: 'application/pdf', byteSize: 12_345_678, supersededByDocumentId: null, deleted: false },
        { documentId: row(93), visibility: 'public', disclosureConfirmedAt: EARLIER, sortOrder: 1, title: COMPOUND, category: 'policy', contentType: 'application/pdf', byteSize: 1234, supersededByDocumentId: null, deleted: false },
      ],
      effective: {
        values: trustValues,
        sources: {
          introHtml: 'page', searchIndexable: 'template', showPercentages: 'default', showDeviceCount: 'page', showManagedBy: 'template',
          showHistory: 'default', hiddenControlIds: 'default', frameworkView: 'page',
        },
      },
      template: { revision: 3 },
      frameworkOptions: ['cis_v8', 'essential_eight', 'cyber_essentials', 'nist_csf_2'].map((framework) => ({ framework, available: true, suggested: framework === 'cis_v8' })),
    },
  },
  'GET /orgs/:id/trust-page/controls': {
    data: {
      assessments,
      catalog: assessments.map(({ id, category, unit, frameworkRefs }, at) => ({
        id, category, unit, frameworkRefs, title: COMPOUND, description: LONG_TEXT, source: 'telemetry', metric: 'coverage_pct', insurerRank: at + 1,
      })),
      evaluatedAt: EARLIER, deviceCount: 1284,
    },
  },
  'GET /orgs/:id/trust-page/declarations': {
    data: {
      catalog: [declared, { ...declared, id: 'vendor_risk_management' }],
      active: [{
        id: row(95), controlId: 'incident_response_plan', statement: `Rehearsed twice a year. ${LONG_TEXT}`, evidenceDocumentId: row(91), evidenceDocumentSha256: 'a'.repeat(64),
        declaredByPartnerName: COMPOUND, declaredByUserId: ID.user, declaredAt: EARLIER, expiresAt: LATER, supersededAt: null, withdrawnAt: null, reminderSentAt: null,
      }],
      history: [], publishedDeclarationIds: [row(95)], publicationRevision: 12, partnerName: COMPOUND,
    },
  },
  'GET /orgs/:id/trust-page/faq': { data: { items: [{ question: `${WORD}?`, answerHtml: `<p>${LONG_TEXT}</p>` }], publicationRevision: 12 } },
  'GET /orgs/:id/trust-page/subprocessors': {
    data: { subprocessors: [{ name: WORD, purpose: LONG_TEXT, location: COMPOUND, websiteUrl: URL_60, source: 'manual', sourceKey: null }], publicationRevision: 12 },
  },
  'GET /orgs/:id/trust-page/access-requests': {
    data: {
      requests: [
        accessRequest(row(96), 'pending_approval'),
        accessRequest(row(97), 'approved', { requesterCompany: 'Insurance office of the harbour', decidedAt: EARLIER, decisionNote: LONG_TEXT, grantExpiresAt: LATER, downloadCount: 12, lastDownloadedAt: EARLIER, grantedDocumentIds: [row(91)] }),
      ],
      total: 2,
    },
  },

  'GET /audit-logs': {
    entries: entries.map((one) => ({ ...one, details: JSON.stringify(one.details) })),
    pagination: { page: 1, limit: 50, total: entries.length },
  },
  'GET /audit-logs/logs': list(entries),

  'GET /alerts': list(alerts),
  'GET /alerts/summary': {
    bySeverity: { critical: 128, high: 256, medium: 512, low: 300, info: 88 },
    openBySeverity: { critical: 128, high: 256, medium: 512, low: 300, info: 88 },
    byStatus: { active: 1284, acknowledged: 96, resolved: 12_345, suppressed: 48, dismissed: 7 },
    stale: 64, total: 13_780,
  },
  'GET /alerts/:id': {
    ...firstAlert, siteId: ID.site, siteName: COMPOUND, device: { hostname: WORD }, rule: { id: row(10), name: COMPOUND },
    notifications: [
      { id: row(13), channelType: 'email', channelName: WORD, status: 'sent', sentAt: EARLIER, createdAt: EARLIER, errorMessage: null },
      { id: row(14), channelType: 'webhook', channelName: COMPOUND, status: 'failed', sentAt: null, createdAt: EARLIER, errorMessage: LONG_TEXT },
    ],
    resolutionNote: null, resolutionReason: null,
    contextData: {
      source: 'metric_anomaly', anomalyId: row(15), episodeId: row(16), metricName: WORD, metricType: 'cpu', anomalyType: 'spike',
      observedValue: 98.7654321, baselineValue: 12.3456789, confidence: 0.97, score: 8.7, modelVersion: 'v1', path: `C:\\${WORD}\\${WORD}`,
      lifecycle: { rearmMode: 'after_delay', rearmDelayMinutes: 1440, cooldownMinutes: 120, sources: { cooldownMinutes: 'org' } },
    },
  },
  'GET /alerts/:id/tickets': {
    data: [
      { id: ID.ticket, internalNumber: 'T-2026-001284', subject: WORD, status: 'open', priority: 'urgent', linkType: 'created', linkedAt: EARLIER },
      { id: row(17), internalNumber: 'T-2026-001285', subject: `${COMPOUND} ${FOUR_WORDS}`, status: 'new', priority: 'low', linkType: 'linked', linkedAt: EARLIER },
    ],
  },
  'GET /alerts/:id/external-tickets': {
    data: [{ source: 'psa', partnerServicePrincipalId: null, externalId: WORD, externalUrl: URL_60, externalNumber: WORD, state: 'open' }],
  },
  'GET /alerts/:id/correlations': {
    relatedAlerts: [
      { id: row(11), title: WORD, severity: 'high', status: 'acknowledged', triggeredAt: EARLIER, context: { hostname: WORD } },
      { id: row(12), title: `${COMPOUND} ${COMPOUND}`, severity: 'low', status: 'suppressed', triggeredAt: EARLIER, context: { hostname: COMPOUND } },
    ],
  },
  'GET /remediation-suggestions': {
    data: [{
      id: row(18), sourceType: 'alert', sourceId: ID.alert, deviceId: ID.device, targetType: 'manual_steps', scriptId: null, scriptTemplateId: null,
      playbookId: null, title: COMPOUND, rationale: LONG_TEXT, expectedAction: LONG_TEXT, riskTier: 'high', status: 'suggested', confidence: 0.84,
      parameters: { steps: [LONG_TEXT, WORD] }, targetDeviceIds: [], elevationRequestId: null, scriptExecutionId: null, origin: 'catalog_match', evidence: {}, outcome: null,
    }],
  },
  'GET /remediation-suggestions/memory': { data: { proven: [], similar: [] } },
  'GET /remediation-suggestions/research': { data: null },
  'GET /fix-memory/instructions': { data: [] },

  'GET /monitor-definitions': list([
    monitor(row(20), WORD, 'patch_compliance', 'critical', { orgId: ID.org, partnerId: null }),
    monitor(row(21), COMPOUND, 'event_log', 'high', { enabled: false }),
    monitor(row(22), 'Free space on the file server', 'disk', 'medium', { builtinKey: 'disk_space_low', attachmentCount: 0 }),
  ]),
  'GET /monitor-definitions/coverage': { data: [{ orgId: ID.org, watched: 'no' }, { orgId: ID.otherOrg, watched: 'no' }] },
  'GET /monitor-definitions/conversion/pending': {
    data: {
      policies: 12, rows: 128, pendingPolicies: [{ id: ID.policy, name: COMPOUND }],
      unconvertible: [
        unconvertible('config_policy_alert_rules', row(40), WORD, 'unconvertible:custom_condition'),
        unconvertible('network_monitors', row(41), COMPOUND, 'unconvertible:network_threshold_out_of_range'),
      ],
      sweep: { sweptAt: NOW, converted: 64, retired: 12 },
    },
  },
  'GET /monitor-definitions/conversion/ledger': {
    data: { items: [conversion(row(42), WORD), conversion(row(43), COMPOUND, { revertedAt: EARLIER, revertable: false }), conversion(row(45), 'Old check of the memory')], nextCursor: null },
  },
  'GET /alerts/rules': (url) => list(url.searchParams.get('systemManaged') === 'true' ? systemRules : legacyRules),
  'GET /alerts/rules/:id': { id: row(10), name: COMPOUND, managedByMonitorId: row(20), systemManaged: false },
  'GET /alerts/lifecycle-defaults': {
    data: {
      partner: lifecycle, org: null, effective: lifecycle,
      sources: { autoResolve: 'partner', rearmMode: 'partner', rearmDelayMinutes: 'partner', cooldownMinutes: 'builtin' },
      monitorOverrideCounts: { autoResolve: 128, rearmMode: 64, rearmDelayMinutes: 32, cooldownMinutes: 1284 },
    },
  },

  'GET /alerts/delivery/rails': (url) => rails[url.searchParams.get('rail') ?? 'channels'] ?? { data: [], inherited: [] },
  'GET /alerts/delivery/resolve': {
    source: 'routing_rule', channelIds: [MAIL, HOOK], skippedChannelIds: [{ id: row(62), reason: 'disabled' }],
    escalationPolicyId: ESCALATION, routingRuleName: WORD,
    description: {
      channels: [{ id: MAIL, name: WORD, enabled: true }, { id: HOOK, name: COMPOUND, enabled: true }, { id: row(62), name: 'Night shift at the harbour', enabled: false }],
      escalationPolicy: { id: ESCALATION, name: WORD }, owner: 'organization',
    },
  },
};
