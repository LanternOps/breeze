import { COMPOUND, EARLIER, EMAIL, FOUR_WORDS, ID, LATER, NOW, URL_60, WORD } from '../names';
import type { Answers } from './types';

/** Scripts, flows, policies, backup, security, approvals, integrations and the settings pages. */

const LONG_TEXT = `${WORD} ${COMPOUND} ${URL_60}`;
/** An id of its own for every row: `uid(1)`. */
const uid = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const stamps = { createdAt: EARLIER, updatedAt: EARLIER };
const org = { orgId: ID.org, orgName: FOUR_WORDS };
const otherOrg = { orgId: ID.otherOrg, orgName: COMPOUND };
const number = (url: URL, name: string, fallback: number) => Number(url.searchParams.get(name)) || fallback;
/** A paged list that echoes the page that was asked for. */
const paged = (rows: readonly unknown[], more: Record<string, unknown> = {}) => (url: URL) => {
  const page = number(url, 'page', 1);
  const limit = number(url, 'limit', 50);
  return { data: rows.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: rows.length }, ...more };
};
// ---- Scripts ----
const script = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id, name, description: LONG_TEXT, language: 'powershell', category: COMPOUND, osTypes: ['windows', 'macos', 'linux'], runAs: 'elevated',
  lastRunAt: EARLIER, status: 'active', orgId: ID.org, partnerId: null, isSystem: false, origin: 'human', reviewedAtHead: false,
  originProposalId: null, parameters: [], ...stamps, ...more,
});
const openedScript = {
  ...script(ID.script, WORD),
  content: `# ${COMPOUND}\nWrite-Output "${URL_60}/${WORD}"\n`,
  parameters: [
    { name: WORD, type: 'string', source: 'runtime', required: true, defaultValue: URL_60 },
    { name: 'mode', type: 'select', source: 'runtime', required: false, options: `${WORD},${COMPOUND}`, defaultValue: WORD },
  ],
  timeoutSeconds: 300, exitCodeSeverityMapping: { 1: 'high', 2: 'low' }, acknowledgedSecurityPatterns: [],
};
const scriptVersion = (n: number) => ({
  id: uid(10 + n), version: n, contentDigest: 'made-up', changelog: LONG_TEXT, createdAt: EARLIER, origin: 'human', proposalId: null,
  reviewId: null, reviewedAt: null, approvedBy: ID.user, approverName: FOUR_WORDS, approvedAt: EARLIER, approvalMethod: null,
  reviewSummary: null, reviewRiskTier: null, reviewModel: null, reviewEvidenceErased: false,
});
// ---- Flows and jobs ----
const flow = (n: number, name: string, more: Record<string, unknown>) => ({
  id: uid(20 + n), slug: `flow-${n}`, name, ownerScope: 'organization', orgId: ID.org, partnerId: null, status: 'enabled', effectiveTier: 3,
  triggerType: 'schedule', triggerTypes: ['schedule', 'event', 'webhook', 'manual'], definitionVersion: 12, updatedAt: EARLIER,
  lastAdmissionRefusal: null, ...more,
});
const job = (n: number, name: string, more: Record<string, unknown>) => ({
  id: uid(30 + n), name, description: LONG_TEXT, orgId: ID.org, trigger: { type: 'schedule', cronExpression: '15 8 * * 1-5' },
  triggerType: 'schedule', actions: [{ type: 'run_script', runAs: 'elevated' }], conditions: null, enabled: true, lastRunAt: EARLIER,
  managedByAgentId: null, managedByMonitorId: null, conversion: null, ...stamps, ...more,
});
const jobs = [
  job(1, WORD, { conversion: { id: uid(41), state: 'shadow', flowId: uid(21) } }),
  job(2, FOUR_WORDS, { orgId: null, trigger: { type: 'event', eventType: 'device.offline' }, triggerType: 'event' }),
  job(3, COMPOUND, { orgId: ID.otherOrg, enabled: false, trigger: { type: 'manual' }, triggerType: 'manual', lastRunAt: null }),
];
const conversions = [{
  id: uid(41), automationId: uid(31), flowId: uid(21), state: 'shadow', fidelity: 'needs_review', findings: [], createdAt: EARLIER,
  switchAt: null, revertAt: null, switchBlockedBy: null,
  shadow: { runs: 1284, divergences: 12, startedAt: EARLIER, lastAt: NOW, lastDivergence: null },
}];
// ---- Configuration policies ----
const policyLinks = [
  {
    id: uid(51), featureType: 'patch', featurePolicyId: uid(140), ...stamps,
    inlineSettings: {
      sources: ['os', 'third_party'], scheduleFrequency: 'weekly', scheduleTime: '02:00', scheduleDayOfWeek: 'sun', scheduleDayOfMonth: 1,
      offlineBehavior: 'queue', rebootPolicy: 'if_required', rebootDelayMinutes: 60, rebootAllowDeferral: true, rebootMaxDeferrals: 3,
      rebootDeferralMinutes: 60, rebootPromptTitle: WORD, rebootPromptBody: COMPOUND, rebootPromptButton: 'Restart the computer tonight',
      exclusiveWindowsUpdate: false, rebootSuspendBitLocker: false,
    },
  },
  ...['alert_rule', 'backup', 'security', 'monitoring', 'maintenance'].map((featureType, n) => ({
    id: uid(52 + n + 10), featureType, featurePolicyId: null, inlineSettings: {}, ...stamps,
  })),
];
const target = (n: number, level: string, name: string) => ({
  assignmentId: uid(70 + n), level, targetId: uid(80 + n), name, roleFilter: ['server', 'workstation'], osFilter: ['windows', 'macos'],
});
const policy = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id, name, description: LONG_TEXT, status: 'active', ...org, partnerId: null, parentPolicyId: null,
  appliesTo: {
    assignmentCount: 12, allOrganizations: false, childPolicyCount: 2,
    targets: [target(1, 'organization', FOUR_WORDS), target(2, 'site', WORD), target(3, 'device_group', COMPOUND)],
  },
  access: { canEdit: true, reason: null }, featureLinks: policyLinks.map(({ id: linkId, featureType }) => ({ id: linkId, featureType })),
  ...stamps, ...more,
});
const reach = { direct: 1284, throughChildren: 962, organizations: 48 };
const ring = (id: string, name: string, ringOrder: number) => ({
  id, name, description: LONG_TEXT, enabled: true, ringOrder, deferralDays: 7, deadlineDays: 14, gracePeriodHours: 24,
  autoApprove: { enabled: true, severities: ['critical', 'important'], deferralDays: 7 }, categoryRules: [], ...stamps,
});
// ---- Backup ----
const TERABYTE = 1024 ** 4;
const DAY = 24 * 60 * 60 * 1000;
const dayBefore = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();
const backupError = `${WORD}: upload to ${URL_60} was refused (${COMPOUND})`;
const backupJob = (n: number, deviceName: string, configName: string, more: Record<string, unknown> = {}) => ({
  id: uid(100 + n), type: 'scheduled', deviceId: uid(110 + n), deviceName, configId: uid(120), configName, status: 'completed',
  startedAt: EARLIER, completedAt: EARLIER, createdAt: EARLIER, totalSize: TERABYTE, errorCount: 0, errorLog: null, errorDetail: null,
  failureCategory: null, failureCause: null, ...more,
});
const healthRow = (n: number, name: string, more: Record<string, unknown> = {}) => ({
  key: `breeze:${uid(110 + n)}`, source: 'breeze', providerKey: null, providerLabel: null, ...org, siteId: ID.site, deviceId: uid(110 + n),
  name, computerName: name, osType: 'server', accountType: 'endpoint', status: 'completed', health: 'healthy', recency: 'under_24h',
  covered: true, stale: false, lastSuccessAt: EARLIER, lastSessionAt: NOW, selectedBytes: 3 * TERABYTE, usedBytes: 2 * TERABYTE,
  errorsCount: 0, dataSources: ['files', 'system_state', 'mssql', 'hyperv'],
  history28d: Array.from({ length: 28 }, (_, i) => ({ day: dayBefore(27 - i).slice(0, 10), status: i % 9 === 0 ? 'failed' : 'completed' })),
  agentOnline: true, verifiedBootableAt: EARLIER, verifiedBootable: true, verifiedBootableFailedChecks: [],
  lastTestRestoreAt: EARLIER, lastTestRestoreStatus: 'completed', seed: null, ...more,
});
const healthRows = [
  healthRow(1, WORD, { status: 'failed', health: 'critical', recency: 'over_48h', stale: true, errorsCount: 1284 }),
  healthRow(2, COMPOUND, { ...otherOrg, status: 'completed_with_errors', health: 'warning', recency: 'under_48h', errorsCount: 12, osType: 'workstation' }),
  healthRow(3, EMAIL, {
    key: `provider:${uid(113)}`, source: 'provider', providerKey: 'cove', providerLabel: 'Cove', deviceId: null, siteId: null,
    accountType: 'm365', osType: 'unknown', agentOnline: null, dataSources: ['exchange', 'onedrive', 'sharepoint'],
    verifiedBootableAt: null, verifiedBootable: null, lastTestRestoreAt: null, lastTestRestoreStatus: null,
  }),
];
const healthSummary = {
  endpoints: { total: 1284, covered: 962, uncovered: 322 }, providerOnly: 48, m365Accounts: 120,
  byStatus: {
    completed: 900, completed_with_errors: 120, failed: 60, in_progress: 40, interrupted: 12, over_quota: 8, no_selection: 4,
    not_started: 6, no_backups: 120, unknown: 10, paused: 4,
  },
  byStatusBucket: { no_backups: 120, completed: 860, overdue: 40, completed_with_errors: 120, in_progress: 40, unsuccessful: 84, other: 20 },
  byHealth: { healthy: 860, warning: 160, critical: 204, unknown: 60 },
  byRecency: { under_24h: 900, under_48h: 120, over_48h: 144, never: 120 },
};
// ---- Security ----
const scan = (n: number, deviceName: string, status: string, more: Record<string, unknown> = {}) => ({
  id: uid(200 + n), deviceId: uid(110 + n), deviceName, deviceDisplayName: null, ...org, scanType: 'full', status, waitingForDevice: false,
  startedAt: EARLIER, finishedAt: null, threatsFound: 0, durationSeconds: null, failureReason: null, ruleSetErrors: null, sweepId: null, ...more,
});
const activeScans = [scan(1, WORD, 'running', { waitingForDevice: true }), scan(2, COMPOUND, 'queued', { ...otherOrg, startedAt: null }), scan(6, 'harbour-05', 'queued', { startedAt: null })];
const endedScans = [
  scan(3, WORD, 'failed', { finishedAt: NOW, durationSeconds: 90900, failureReason: LONG_TEXT }),
  scan(4, COMPOUND, 'completed', { ...otherOrg, finishedAt: NOW, durationSeconds: 5400, threatsFound: 1284 }),
  scan(5, FOUR_WORDS, 'timed_out', { finishedAt: NOW, scanType: 'custom' }),
  scan(7, 'harbour-06', 'completed', { finishedAt: NOW, durationSeconds: 60 }),
];
// ---- Approvals ----
const targetDevice = { id: ID.device, hostname: WORD };
const approval = (n: number, actionLabel: string, more: Record<string, unknown> = {}) => ({
  id: uid(300 + n), requestingClientLabel: FOUR_WORDS, requestingMachineLabel: WORD, actionLabel, actionToolName: 'manage_services',
  actionArguments: { deviceId: ID.device, serviceName: WORD, action: 'restart', note: LONG_TEXT, link: URL_60 }, riskTier: 'high',
  riskSummary: LONG_TEXT, customerTenant: FOUR_WORDS, status: 'pending', expiresAt: LATER, decidedAt: null, decisionReason: null,
  executionId: null, intentId: null, approvalScope: 'supervised', isRecursive: false, createdAt: EARLIER, origin: 'human', agentName: null,
  ...org, action: 'restart', targetDevice, ticket: { id: ID.ticket, number: 'T-2026-001284' }, ...more,
});
const approvals = [
  approval(1, `Restart ${WORD} on ${COMPOUND}`),
  approval(2, `Delete ${COMPOUND}`, {
    ...otherOrg, actionToolName: 'file_operations', action: 'delete', riskTier: 'critical', origin: 'ai_agent', agentName: WORD,
    actionArguments: { deviceId: ID.device, path: `C:\\${WORD}\\${COMPOUND}\\${WORD}.log` },
  }),
];
const decided = {
  id: uid(311), actionLabel: `Restart ${WORD} on ${COMPOUND}`, actionToolName: 'manage_services', ...org, targetDevice,
  ticket: { id: ID.ticket, number: 'T-2026-001284' }, decidedAt: EARLIER, createdAt: EARLIER, refusalReason: null, decisionReason: LONG_TEXT,
  intentOutcome: { status: 'failed', errorCode: null, reason: LONG_TEXT, executedAt: EARLIER },
};
// ---- Integrations ----
const incident = (n: number, sourceKind: string, displayName: string, more: Record<string, unknown> = {}) => ({
  id: uid(400 + n), sourceKind, orgId: ID.org, condition: 'reauth_required', severity: 'permanent', detail: LONG_TEXT, displayName,
  fixHref: '/integrations#psa', remedy: null, firstFailedAt: EARLIER, openedAt: EARLIER, lastObservedAt: NOW, resolvedAt: null,
  resolution: null, ...more,
});
const openIncidents = [
  incident(1, 'psa', WORD),
  incident(2, 'huntress', COMPOUND, { orgId: null, condition: 'sync_failed', severity: 'transient', fixHref: '/integrations#huntress' }),
];
const recentIncidents = [incident(3, 'pax8', COMPOUND, { orgId: null, fixHref: '/integrations#pax8', resolvedAt: NOW, resolution: 'recovered' })];
const webhook = (n: number, name: string, more: Record<string, unknown> = {}) => ({
  id: uid(410 + n), orgId: ID.org, partnerId: null, ownerScope: 'organization', name, url: URL_60, events: ['alert.triggered', 'device.offline', 'ticket.created'],
  status: 'active', payloadVersion: 2, hasSecret: true, authType: 'hmac', headers: [], lastDeliveryAt: EARLIER, successCount: 1284, failureCount: 962,
  ...stamps, ...more,
});
const webhooks = [
  webhook(1, `${WORD} ${COMPOUND}`),
  webhook(2, WORD, { orgId: null, partnerId: ID.partner, ownerScope: 'partner', status: 'paused' }),
  webhook(3, 'Relay of the harbour office', { lastDeliveryAt: null, successCount: 0, failureCount: 0, events: [] }),
];
const delivery = (n: number, more: Record<string, unknown> = {}) => ({
  id: uid(420 + n), webhookId: uid(411), orgId: ID.org, event: 'alert.triggered', status: 'delivered', responseStatus: 200, attempt: 1,
  eventId: uid(430 + n), errorMessage: null, nextAttemptAt: null, createdAt: EARLIER, deliveredAt: EARLIER, ...more,
});
// ---- Settings ----
const person = (n: number, name: string, email: string, more: Record<string, unknown> = {}) => ({
  id: n === 0 ? ID.user : uid(500 + n), name, email, roleName: FOUR_WORDS, status: 'active', lastLoginAt: EARLIER, mfaEnabled: true,
  mfaProtected: true, mfaStatus: 'enrolled', mfaEnrollmentDeadline: null, orgAccess: 'all', orgIds: [], inviteMail: null, ...more,
});
const role = (n: number, name: string, scope: string, more: Record<string, unknown> = {}) => ({
  id: uid(510 + n), name, description: LONG_TEXT, scope, isSystem: false, forceMfa: true, parentRoleId: null, parentRoleName: null,
  userCount: 1284, ...stamps, ...more,
});
const apiKey = (n: number, name: string, more: Record<string, unknown> = {}) => ({
  id: uid(520 + n), name, ...org, keyPrefix: 'example', scopes: ['devices:read', 'devices:write', 'scripts:read', 'alerts:write'],
  createdAt: EARLIER, createdBy: ID.user, lastUsedAt: NOW, status: 'active', expiresAt: LATER, rateLimit: 1000, source: 'manual',
  mcpDomains: null, mcpToolListMode: null, ...more,
});
const enrollmentKey = (n: number, name: string, more: Record<string, unknown> = {}) => ({
  id: uid(530 + n), orgId: ID.org, siteId: ID.site, siteName: COMPOUND, name, key: null, shortCode: null, hasShortLink: true, usageCount: 962,
  maxUsage: 1284, expiresAt: LATER, createdBy: ID.user, createdAt: EARLIER,
  installerTokens: { consumed: 962, max: 1284, liveConsumed: 12, liveMax: 48 }, ...more,
});
const customField = (n: number, name: string, fieldKey: string, type: string, options: Record<string, unknown> | null = null) => ({
  id: uid(540 + n), orgId: null, partnerId: ID.partner, name, fieldKey, type, options, required: true, defaultValue: null,
  deviceTypes: ['windows', 'macos', 'linux'], scriptWrite: true, ...stamps,
});
const variable = (n: number, key: string, value: string, more: Record<string, unknown> = {}) => ({
  id: uid(550 + n), key, value, isSecret: false, description: LONG_TEXT, ownerScope: 'partner', orgId: null, orgName: null,
  partnerId: ID.partner, version: 12, ...stamps, ...more,
});
const variables = [
  variable(1, WORD.toLowerCase(), URL_60),
  variable(2, 'support_address', EMAIL),
  variable(3, 'customer_name', COMPOUND, { ownerScope: 'organization', ...org, partnerId: null }),
];
const pinnable = { versions: ['0.135.0', '0.134.2', '0.134.1'], promoted: ['0.135.0'] };
const named = (more: Record<string, unknown>) => [{ id: uid(601), name: WORD, ...more }, { id: uid(602), name: COMPOUND, ...more }];
const enforcement = { enforceFrom: LATER, enforcedTiers: ['high', 'critical'] };

// ---- Privileged access ----
const elevation = (n: number, more: Record<string, unknown> = {}) => ({
  id: uid(700 + n), orgId: ID.org, siteId: ID.site, deviceId: ID.device, deviceHostname: 'harbour-03', deviceDisplayName: null,
  siteName: FOUR_WORDS, flowType: 'uac_intercept', subjectUsername: 'NORTHWIND\\frontdesk', reason: LONG_TEXT,
  targetExecutablePath: `C:\\Program Files\\${FOUR_WORDS}\\${WORD}\\harbour-setup.exe`, targetExecutableSigner: COMPOUND,
  status: 'pending', requestedAt: EARLIER, updatedAt: EARLIER, ...more,
});
const elevations = [
  elevation(1),
  elevation(2, { flowType: 'ai_tool_action', toolName: 'manage_services', riskTier: 3, targetExecutablePath: null, targetExecutableSigner: null, deviceHostname: COMPOUND }),
  elevation(3, { status: 'approved', approvedAt: EARLIER, expiresAt: LATER, approvedByName: FOUR_WORDS, decisionSource: 'human' }),
  elevation(4, { status: 'denied', flowType: 'tech_jit_admin', targetExecutablePath: null, deniedByName: FOUR_WORDS, denialReason: LONG_TEXT, decisionSource: 'human' }),
];

export const operationAnswers: Answers = {
  // ---- Scripts ----
  'GET /scripts': paged([
    script(ID.script, WORD),
    script(uid(1), FOUR_WORDS, { orgId: null, partnerId: ID.partner, language: 'bash', status: 'draft', origin: 'ai_proposal' }),
    script(uid(2), COMPOUND, { orgId: null, isSystem: true, origin: 'system', language: 'python', lastRunAt: null, status: 'archived' }),
  ]),
  'GET /scripts/:id': openedScript,
  'GET /scripts/:id/versions': { versions: [scriptVersion(2), scriptVersion(1)] },

  // ---- Flows and jobs ----
  'GET /flows': {
    flows: [
      flow(1, WORD, { lastAdmissionRefusal: { at: EARLIER, code: 'flow_monthly_cap_reached' } }),
      flow(2, FOUR_WORDS, { ownerScope: 'partner', orgId: null, partnerId: ID.partner, status: 'draft', effectiveTier: 1 }),
      flow(3, COMPOUND, { orgId: ID.otherOrg, status: 'paused', effectiveTier: 2, triggerType: 'event', triggerTypes: ['event'] }),
    ],
    total: 3,
  },
  'GET /flows/conversions': (url) => {
    const rows = conversions.filter(({ state }) => state === (url.searchParams.get('state') ?? state));
    return { conversions: number(url, 'offset', 0) > 0 ? [] : rows, total: rows.length };
  },
  'GET /automations': paged(jobs, { jobCounts: { notMoved: 2 } }),

  // ---- Configuration policies ----
  'GET /configuration-policies': paged([
    policy(ID.policy, WORD),
    policy(uid(61), FOUR_WORDS, {
      orgId: null, orgName: null, partnerId: ID.partner,
      appliesTo: { assignmentCount: 1, allOrganizations: true, childPolicyCount: 0, targets: [] },
    }),
    policy(uid(62), COMPOUND, { ...otherOrg, status: 'inactive', parentPolicyId: ID.policy }),
  ]),
  'GET /configuration-policies/reach': (url) => ({
    data: Object.fromEntries((url.searchParams.get('ids') ?? '').split(',').filter(Boolean).map((id) => [id, reach])),
  }),
  'GET /configuration-policies/:id': {
    ...policy(ID.policy, WORD), featureLinks: policyLinks, parentPolicy: null,
    childPolicies: [{ id: uid(62), name: COMPOUND }, { id: uid(63), name: WORD }],
  },
  'GET /configuration-policies/:id/precedence': {
    capped: false,
    features: {
      patch: {
        reached: 1284, outranked: 962, restricting: 48, awaitingAdmission: 0,
        restrictingGroups: [{ id: uid(83), name: WORD }, { id: uid(84), name: COMPOUND }, { id: uid(85), name: 'Computers of the night shift' }],
      },
    },
  },
  'GET /configuration-policies/:id/reach': reach,
  'GET /configuration-policies/:id/features': { data: policyLinks },

  // ---- Backup ----
  'GET /backup/dashboard': {
    data: {
      totals: { configs: 2, policies: 1284, jobs: 12840, snapshots: 9620 },
      jobsLast24h: { completed: 900, completedWithErrors: 120, failed: 60, partial: 12, running: 40, queued: 8 },
      storage: { totalBytes: 48 * TERABYTE, snapshots: 9620 },
      coverage: { protectedDevices: 962, nothingBackedUp: false },
      latestJobs: [
        backupJob(1, WORD, COMPOUND, {
          status: 'failed', errorCount: 1284, errorLog: backupError, errorDetail: backupError, failureCategory: 'storage',
          failureCause: 'storage_access_denied',
        }),
        backupJob(2, COMPOUND, WORD, { status: 'completed_with_errors', errorCount: 12, errorLog: backupError }),
        backupJob(3, FOUR_WORDS, FOUR_WORDS),
      ],
      storageProviders: [
        { id: uid(120), name: WORD, usedBytes: 32 * TERABYTE, snapshots: 6400, configs: 1 },
        { id: uid(121), name: COMPOUND, usedBytes: 16 * TERABYTE, snapshots: 3220, configs: 1 },
      ],
      overdueDevices: [
        { id: uid(111), name: WORD, lastBackup: EARLIER, siteName: COMPOUND, online: true, running: false, canStart: true },
        { id: uid(112), name: COMPOUND, lastBackup: null, siteName: FOUR_WORDS, online: false, running: false, canStart: false },
      ],
      overdueTotal: 1284, overdueError: false,
      attentionItems: [
        {
          id: uid(131), title: WORD, description: backupError, severity: 'critical', kind: 'destination_failing', problem: 'failed',
          failures: 1284, reason: backupError, at: EARLIER, configId: uid(120), destinationName: COMPOUND, failingDevices: 48, totalDevices: 962,
        },
        {
          id: uid(132), title: COMPOUND, description: backupError, severity: 'warning', kind: 'backup_failing', problem: 'failed',
          failures: 12, reason: backupError, at: EARLIER, deviceId: uid(111), deviceName: WORD,
        },
      ],
      attentionTotal: 48, attentionTotalIsMinimum: true, attentionError: false,
    },
  },
  'GET /backup/usage-history': {
    data: {
      points: Array.from({ length: 14 }, (_, i) => {
        const s3 = (30 + i / 4) * TERABYTE;
        const local = (12 + i / 4) * TERABYTE;
        return { timestamp: dayBefore(13 - i), totalBytes: s3 + local, providers: [{ provider: 's3', bytes: s3 }, { provider: 'local', bytes: local }] };
      }),
    },
  },
  'GET /backup/health/devices': (url) => ({
    data: {
      rows: healthRows, summary: healthSummary, nextCursor: null, stale: false, unmappedDevices: 0, barFilters: true,
      orderedBy: { sort: url.searchParams.get('sort') ?? 'health', order: url.searchParams.get('order') ?? 'asc' },
    },
  }),

  // ---- Security ----
  'GET /security/dashboard': {
    data: {
      totalDevices: 1284, protectedDevices: 962, atRiskDevices: 202, unprotectedDevices: 120, offlineDevices: 48, totalThreatsDetected: 1284,
      activeThreats: 48, quarantinedThreats: 1200, removedThreats: 30, restoredThreats: 6, lastScanAt: EARLIER,
      providers: [
        { providerId: 'windows_defender', providerName: COMPOUND, deviceCount: 900, coverage: 70 },
        { providerId: 'other', providerName: WORD, deviceCount: 62, coverage: 5 },
      ],
      securityScore: 74, overallScore: 74, antivirus: { protected: 962, unprotected: 120, unknown: 202 },
      firewall: { enabled: 1000, disabled: 84, unknown: 200 }, firewallEnabled: 1000, firewallDisabled: 84,
      encryption: { bitlockerEnabled: 800, bitlockerPartial: 12, filevaultEnabled: 120, filevaultPartial: 4, total: 1284 },
      passwordPolicyCompliance: 81, passwordPolicy: { compliant: 900, nonCompliant: 210, unknown: 54, notReported: 120, compliancePercent: 81 },
      adminAudit: {
        defaultAccounts: 48, weakAccounts: 12, deviceCount: 60,
        devices: [
          { id: uid(111), name: WORD, displayName: null, issue: 'default_account' },
          { id: uid(112), name: COMPOUND, displayName: null, issue: 'stale_account' },
        ],
      },
      recommendations: [
        { id: uid(211), title: WORD, description: LONG_TEXT, priority: 'critical', category: 'antivirus' },
        { id: uid(212), title: COMPOUND, description: LONG_TEXT, priority: 'medium', category: 'encryption' },
      ],
      trend: Array.from({ length: 14 }, (_, i) => ({ timestamp: dayBefore(13 - i), score: 60 + i })),
    },
  },
  'GET /security/admin-audit': {
    data: [], summary: { totalDevices: 1284, devicesWithIssues: 60, notReported: 120 }, pagination: { page: 1, limit: 1, total: 0, totalPages: 1 },
  },
  'GET /vulnerabilities/stats': {
    criticalOpen: 1284, openFindings: 12840, openBySeverity: { critical: 1284, high: 4200, medium: 5356, low: 2000 }, kevCveCount: 48,
    kevDeviceCount: 962, patchReadyFindingCount: 9620, acceptedExpiringSoon: 12, totalFindings: 14000, lastDetectedAt: EARLIER,
  },
  // The answer cannot see which counts were asked for, so it has every key the pages use.
  // `g0` and on are the device groups of the dashboard.
  'POST /devices/query/counts': {
    counts: {
      total: 1284, protected: 962, unprotected: 120, unknown: 82, notReported: 120, enabled: 1000, disabled: 84, compliant: 900,
      nonCompliant: 210, encrypted: 920, partial: 16, unencrypted: 146,
      ...Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`g${i}`, 1284 - i])),
    },
  },
  'GET /security/scans': (url) => {
    const rows = url.searchParams.get('state') === 'active' ? activeScans : endedScans;
    return { data: rows, pagination: { page: 1, limit: number(url, 'limit', 25), total: rows.length, totalPages: 1 }, asOf: NOW };
  },

  // ---- Approvals ----
  'GET /approvals/pending': (url) => ({ approvals: url.searchParams.get('view') === 'recent' ? [decided] : approvals, nextCursor: null }),
  'GET /approvals/pending/count': { count: approvals.length },
  'GET /authenticator/policy': {
    policy: { floorOverrides: {}, requireEnrollment: null, enforceFrom: null },
    effective: { source: 'platform_default', mode: 'grace', requireEnrollment: true, ...enforcement, defaultNotice: 'upcoming' },
    platformDefault: enforcement,
  },
  'GET /me/approver-devices': {
    devices: [
      { id: uid(321), label: WORD, kind: 'webauthn', isPlatformBound: false, platformBoundBasis: 'unattested', createdAt: EARLIER, lastUsedAt: null },
      { id: uid(322), label: COMPOUND, kind: 'webauthn', isPlatformBound: false, platformBoundBasis: 'unattested', createdAt: EARLIER, lastUsedAt: NOW },
    ],
  },

  // ---- Integrations ----
  'GET /connection-health/settings': {
    partner: { customerAdminsNotified: true, enabled: true }, org: null, canManagePartner: true, canManageOrg: true,
  },
  'GET /connection-health/incidents': (url) => ({
    data: url.searchParams.get('status') === 'recent' ? recentIncidents : openIncidents, truncated: false,
  }),
  // The list of the webhooks tab, and the history of the one that is open.
  'GET /webhooks': paged(webhooks),
  'GET /webhooks/:id/deliveries': paged([
    delivery(1), delivery(2, { status: 'failed', responseStatus: 500, attempt: 5, errorMessage: LONG_TEXT }),
  ]),

  // ---- Settings ----
  'GET /users': {
    data: [
      person(0, FOUR_WORDS, EMAIL),
      person(1, WORD, EMAIL, {
        status: 'invited', lastLoginAt: null, mfaEnabled: false, mfaProtected: false, mfaStatus: 'overdue', mfaEnrollmentDeadline: EARLIER,
        roleName: COMPOUND, orgAccess: 'selected', orgIds: [ID.org, ID.otherOrg], inviteMail: 'not_sent',
      }),
      person(2, COMPOUND, 'help@example.com', { status: 'disabled', mfaStatus: 'pending', mfaEnrollmentDeadline: LATER, orgAccess: 'none' }),
    ],
  },
  'GET /users/roles': {
    data: [FOUR_WORDS, COMPOUND].map((name, n) => ({ id: uid(513 - n), name, scope: 'partner', description: LONG_TEXT })),
  },
  // The overview asks for it before the address leads to the requests.
  'GET /pam/active': { active: [] },
  'GET /pam/elevation-requests': (url) => ({
    requests: elevations, pagination: { page: number(url, 'page', 1), limit: number(url, 'limit', 50), total: elevations.length },
  }),
  'GET /roles': {
    data: [
      role(1, WORD, 'partner', { parentRoleId: uid(512), parentRoleName: COMPOUND }),
      role(2, COMPOUND, 'organization'),
      role(3, FOUR_WORDS, 'system', { isSystem: true, forceMfa: false }),
    ],
  },
  'GET /api-keys': paged(
    [
      apiKey(1, WORD), apiKey(2, COMPOUND, { ...otherOrg, status: 'expired', expiresAt: EARLIER }),
      apiKey(3, FOUR_WORDS, { status: 'revoked', lastUsedAt: null, expiresAt: null }),
    ],
    { mcpToolListDefault: 'full', isAdmin: true },
  ),
  'GET /enrollment-keys': paged([
    enrollmentKey(1, WORD), enrollmentKey(2, COMPOUND, { siteName: WORD, expiresAt: EARLIER, installerTokens: null }),
    enrollmentKey(3, FOUR_WORDS, { usageCount: 48, maxUsage: 48, hasShortLink: false }),
  ]),
  'GET /custom-fields': {
    data: [
      customField(1, WORD, 'asset_owner', 'text'),
      customField(2, COMPOUND, WORD.toLowerCase(), 'dropdown', { choices: [{ label: COMPOUND, value: 'a' }, { label: WORD, value: 'b' }] }),
      customField(3, FOUR_WORDS, 'warranty_end', 'date'),
    ],
  },
  'GET /tenant-variables': (url) => ({
    data: url.searchParams.get('scope') === 'partner' ? variables.filter(({ ownerScope }) => ownerScope === 'partner') : variables,
  }),
  'GET /orgs/partners/me/ip-allowlist/status': { currentIp: '192.0.2.10', proxyTrustOk: true, enforced: true, active: true },
  'GET /agent-versions/pinnable': { components: { agent: pinnable, watchdog: pinnable } },
  'GET /orgs/partners/me/settings-inheritance': (url) => ({
    data: { tab: url.searchParams.get('tab') ?? 'company', orgCount: 48, fields: [] },
  }),
  'GET /auth/passkeys': { passkeys: [...named({ createdAt: EARLIER, lastUsedAt: NOW }), { id: uid(603), name: 'Key of the harbour office', createdAt: EARLIER, lastUsedAt: NOW }] },
  'GET /sso/link/options': { data: [...named({ type: 'oidc', linked: false }), { id: uid(604), name: 'Sign-in of the harbour office', type: 'oidc', linked: false }] },
  'GET /remote/providers': { providers: named({ enabled: true }), defaultProviderId: uid(601) },
  'GET /users/me/ticket-pushover': { userKeySet: true },
  'GET /users/me/email-preferences': { connectionHealthDigest: true },
  'GET /auth/login-context': {
    branding: { logoUrl: null, accentColor: null, headline: `${COMPOUND} ${WORD}` },
    partnerSso: { providerName: COMPOUND, loginUrl: '/api/v1/sso/login/made-up', enforceSSO: false },
  },
};
