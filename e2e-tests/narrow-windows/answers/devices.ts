import type { Answers } from './types';
import { COMPOUND, EARLIER, EMAIL, FOUR_WORDS, ID, LATER, NOW, URL_60, WORD } from '../names';

/** An id of the same pattern as `ID`, for the rows that are not the main one. */
const rowId = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** A moment some hours before the day of the answers. */
const hoursAgo = (hours: number) => new Date(Date.parse(NOW) - hours * 3_600_000).toISOString();
const dayAgo = (days: number) => hoursAgo(days * 24).slice(0, 10);
const GB = 1024 ** 3;

// --- Devices, as the lists and the record have them

const TAGS = [WORD, COMPOUND, 'server'];
const OLD_DEVICE = rowId(2);
const MAC_DEVICE = rowId(3);
const tunnel = {
  provider: 'wireguard', active: true, interfaceName: WORD, ipv4: '192.0.2.44', dnsName: `${WORD}.example.com`,
  detectionSource: 'interface', reportedAt: NOW,
};
const patchCounts = {
  pending: 1284, approved: 962, awaitingApproval: 310, failed: 12, critical: 48, important: 210, os: 900, thirdParty: 384,
  staleImages: 3, compliant: false, installable: true, lastInstalledAt: EARLIER, lastScannedAt: NOW, lastActivity: NOW,
};
const listRow = (id: string, hostname: string, over: Record<string, unknown> = {}) => ({
  rowId: `agent:${id}`, id, class: 'agent', orgId: ID.org, orgName: FOUR_WORDS, siteId: ID.site, siteName: COMPOUND, agentId: id, hostname,
  displayName: null, status: 'online', maintenanceUntil: null, os: 'windows', osVersion: 'Windows Server 2025 Datacenter', osBuild: '26100.4349',
  architecture: 'amd64', deviceRole: 'server', isHeadless: false, pendingReboot: true, cpuPercent: 97.4, ramPercent: 88.1, batteryStatus: null,
  cpuModel: FOUR_WORDS, cpuCores: 64, ramTotalMb: 524_288, diskTotalGb: 15_360, serialNumber: WORD, productSku: COMPOUND, hardwareModel: FOUR_WORDS,
  lastSeenAt: NOW, enrolledAt: EARLIER, agentVersion: '0.134.0', watchdogVersion: '0.134.0', helperVersion: '0.134.0', agentServerUrl: URL_60,
  wanIp: '192.0.2.10', lanIp: '192.0.2.20', tags: TAGS, lastUser: EMAIL, uptimeSeconds: 8_640_000, desktopAccess: null, activeVpns: [tunnel],
  reliabilityScore: 41, hardwareHealth: 'critical', linkGroupId: null, linkGroupRole: null, vmGuestTotal: null,
  disks: [{ id: rowId(1), mountPoint: 'C:', isOsVolume: true, totalGb: 512, usedGb: 490, freeGb: 22, usedPercent: 95.7 }],
  warrantyEndDate: '2026-11-14', warrantyStatus: 'expiring', customFields: {}, updateOfferWithheldReason: null, updateAttemptTargetVersion: null,
  updateAttemptStartedAt: null, updateAttemptLastAt: null, helperInstallIssue: null, controlPlaneBlockKind: null, controlPlaneBlockLastKnownAt: null,
  possibleReplacementOfDeviceId: null, mainAgentSilentSince: null, watchdogStatus: 'connected', reliabilityTrend: 'degrading',
  reliabilityProvisional: false, projections: { patch: patchCounts }, ...over,
});
const listRows = [
  listRow(ID.device, WORD, { displayName: COMPOUND }),
  listRow(OLD_DEVICE, 'harbour-02', { displayName: FOUR_WORDS, status: 'offline', lastSeenAt: EARLIER, pendingReboot: false }),
  listRow(MAC_DEVICE, 'harbour-03', { status: 'offline', lastSeenAt: EARLIER, os: 'macos', osVersion: '26.1', deviceRole: 'workstation' }),
];
const adapters = [
  { id: rowId(10), interfaceName: WORD, ipAddress: '192.0.2.20', ipType: 'ipv4', macAddress: '00:00:5e:00:53:01', isPrimary: true },
  { id: rowId(11), interfaceName: 'Ethernet 2', ipAddress: '192.0.2.21', ipType: 'ipv4', macAddress: '00:00:5e:00:53:02', isPrimary: false },
];
const hardware = {
  serialNumber: WORD, productSku: COMPOUND, manufacturer: FOUR_WORDS, model: COMPOUND, biosVersion: WORD, gpuModel: `${FOUR_WORDS};${WORD}`,
  cpuModel: `${FOUR_WORDS} 64-Core Processor`, cpuCores: 64, cpuThreads: 128, ramTotalMb: 524_288, diskTotalGb: 15_360,
  motherboardManufacturer: FOUR_WORDS, motherboardProduct: WORD, motherboardVersion: 'A01',
};

/** The record, and with other names the devices that it points to. */
const deviceRecord = {
  id: ID.device, orgId: ID.org, orgName: FOUR_WORDS, siteId: ID.site, siteName: COMPOUND, hostname: WORD, displayName: COMPOUND, osType: 'windows',
  osVersion: 'Windows Server 2025 Datacenter', osBuild: '26100.4349', architecture: 'amd64', status: 'online', lastSeenAt: NOW, enrolledAt: EARLIER,
  agentVersion: '0.134.0', watchdogVersion: '0.134.0', helperVersion: '0.134.0', helperInstallIssue: null, watchdogStatus: 'connected',
  watchdogLastSeen: NOW, tags: TAGS, lastUser: EMAIL, uptimeSeconds: 8_640_000, deviceRole: 'server', deviceRoleSource: 'manual',
  deviceFunction: null, deviceFunctionSource: null, customFields: {}, purchaseDate: '2024-10-14', purchaseDateSource: 'manual', pendingReboot: true,
  maintenanceUntil: null, maintenanceReason: null, rebootScheduledAt: null, rebootDeadline: null, rebootSource: null, rebootDeferralsUsed: 0,
  rebootMaxDeferrals: null, lastReattachedAt: null, possibleReplacementOfDeviceId: OLD_DEVICE, remoteAccessProviders: [], desktopAccess: null,
  hostsWorkloads: false, linkGroupId: null, uninstall: null, hardware, networkInterfaces: adapters, activeVpns: [tunnel], batteryStatus: null,
  tccPermissions: null, recentMetrics: [{ timestamp: NOW, cpuPercent: 97.4, ramPercent: 88.1, uptimeSeconds: 8_640_000 }],
  logShipping: { state: 'failing', failingSince: EARLIER, lastError: 'timeout' },
  watchdogInstall: { state: 'gave_up', errorClass: 'network', since: EARLIER },
  controlPlaneBlock: {
    state: 'active', kind: 'web_filter', host: `${WORD}.example.com`, firstSeenAt: EARLIER, lastSeenAt: NOW,
    locationHost: `${WORD}.example.com`, reachableViaEch: false,
  },
  plaintextServerConnection: null,
};

// --- Record: overview and details

const event = (n: number, action: string, over: Record<string, unknown> = {}) => ({
  id: rowId(20 + n), timestamp: hoursAgo(n + 1), action, message: `${COMPOUND} ${FOUR_WORDS}`, category: 'device', result: 'success',
  actor: { type: 'user', name: FOUR_WORDS, email: EMAIL }, resource: { type: 'device', id: ID.device, name: WORD }, initiatedBy: 'manual',
  details: null, errorMessage: null, ipAddress: '192.0.2.30', correction: null, corrects: null, ...over,
});
const reliabilityDriver = (factor: string, label: string, lostPoints: number) => ({
  factor, label, score: 100 - lostPoints, weight: 25, lostPoints, evidence: {}, windowStart: EARLIER, windowEnd: NOW, eventLogSources: [],
});
const offender = (key: string, label: string, count: number) => ({ key, label, count, lastOccurrence: EARLIER, detail: `${COMPOUND} ${URL_60}` });
const reliabilitySnapshot = {
  deviceId: ID.device, hostname: WORD, osType: 'windows', status: 'online', reliabilityScore: 41, trendDirection: 'degrading',
  trendConfidence: 0.92, uptime30d: 97.25, crashCount30d: 12, hangCount30d: 34, serviceFailureCount30d: 1284, hardwareErrorCount30d: 5,
  mtbfHours: 61.5, topIssues: [{ type: 'services', count: 1284, severity: 'critical', lastOccurrence: EARLIER }],
  drivers: [reliabilityDriver('serviceFailures', 'Service failures', 32), reliabilityDriver('crashes', 'Crashes', 17)],
  computedAt: NOW, enrolledAt: '2025-10-14T09:30:00.000Z', provisional: false, baseline: null,
};
const timeStatus = {
  deviceId: ID.device, state: 'reported', stale: false, receivedAt: NOW, collectedAt: NOW, health: 'warning', findings: [],
  config: {
    syncType: 'NTP', ntpServer: `${WORD}.example.com,0x9`, ntpServerHosts: [`${WORD}.example.com`], specialPollIntervalSeconds: 3600,
    policyManaged: false, policyManagedValues: [], serviceState: 'running', serviceStartType: 'auto', hostTimeProviderEnabled: false,
  },
  status: {
    method: 'provider_api', source: `${WORD}.example.com`, sourceKind: 'ntp_peer', lastSuccessfulSyncAt: EARLIER, lastSyncError: null,
    stratum: 3, pollIntervalSeconds: 1024,
  },
  domain: { joinType: 'on_prem_ad', role: 'member', domainDns: `${WORD}.example.com`, forestDns: 'example.com', pdcName: WORD },
  timezone: { windowsId: 'W. Europe Standard Time', biasMinutes: -60, autoUpdate: 'on', expected: null, expectedUnsetReason: null },
  recentEvents: [{ recordId: 1, eventId: 35, level: 'information', occurredAt: EARLIER, message: `${WORD} ${URL_60}` }], enforcement: null,
};
const deviceGroupRow = (id: string, name: string, type: string, ownerScope: string) =>
  ({ id, name, type, ownerScope, jobs: 'run', admissionState: null });
const contractLine = (n: number, contractName: string, description: string) => ({
  contractId: n === 1 ? ID.contract : rowId(30 + n), contractName, contractStatus: 'active', lineId: rowId(40 + n), lineType: 'per_device',
  description, matchedBy: 'org', siteId: null, deviceRoles: null, deviceGroup: null,
});

// --- Record: hardware and performance

const memoryModule = (slotIndex: number, manufacturer: string, partNumber: string) => ({
  id: rowId(50 + slotIndex), slotKey: `slot-${slotIndex}`, slotIndex, locator: `DIMM_${slotIndex}`, bankLabel: WORD, populated: true,
  capacityMb: 65_536, memoryType: 'DDR5', formFactor: 'RDIMM', speedMts: 5600, configuredSpeedMts: 4800, manufacturer, partNumber,
  serialNumber: partNumber,
});
const component = (n: number, componentType: string, name: string, over: Record<string, unknown>) => ({
  id: rowId(60 + n), deviceId: ID.device, orgId: ID.org, componentKey: `${componentType}-${n}`, componentType, parentKey: 'controller-1',
  source: 'storcli', name, model: FOUR_WORDS, serial: WORD, firmware: '52.26.0-5179', sizeBytes: 7_680 * GB, health: 'ok', state: 'online',
  stateDetail: null, progressPercent: null, temperatureC: 41, predictiveFailure: false, alertExempt: false, attributes: {},
  stale: false, staleSince: null, firstSeenAt: EARLIER, lastSeenAt: NOW, createdAt: EARLIER, updatedAt: NOW, fresh: true, ...over,
});
const volumeDay = (daysBack: number) => {
  const usedBytes = (490 - daysBack) * GB;
  return { day: dayAgo(daysBack), totalBytes: 512 * GB, usedBytes, freeBytes: 512 * GB - usedBytes, estimated: false };
};
const metricPoint = (hours: number) => ({
  timestamp: hoursAgo(hours), cpu: 60 + (hours % 7) * 5, ram: 70 + (hours % 5) * 3, disk: 95.7, diskActivityAvailable: true, diskReadBps: 125_000_000,
  diskWriteBps: 98_000_000, diskReadOps: 1200, diskWriteOps: 900, bandwidthInBps: 940_000_000, bandwidthOutBps: 310_000_000,
});
const anomalyEpisode = {
  id: rowId(70), orgId: ID.org, deviceId: ID.device, episodeKey: 'cpu:sustained_high', sourceTable: 'device_metrics', anomalyType: 'sustained_high',
  metricFamily: 'cpu', metricNames: ['cpu_percent'], status: 'open', closeReason: null, firstSeenAt: EARLIER, lastSeenAt: NOW, bucketCount: 288,
  peakValue: 99.7, peakMetricName: 'cpu_percent', peakBaselineValue: 12.5, peakScore: 9.4, peakAt: EARLIER, recurrenceCount: 12,
  attribution: { peak: { sampledAt: EARLIER, dimension: 'cpu', processes: [{ name: `${WORD}.exe`, pid: 4711, value: 92.1 }] } }, linkedAlertId: null,
  snoozedUntil: null, resolvedAt: null, resolvedByUserId: null, note: COMPOUND, createdAt: EARLIER, updatedAt: NOW, durationSeconds: 90_900,
  ongoing: true, promoted: false, snoozed: false, rangeMin: 71.2, rangeMax: 99.7, peakAnomalyId: null, deviceLastSeenAt: NOW,
};

// --- Record: software, patches, security, alerts and scripts

const installedTitle = (n: number, name: string, version: string, publisher: string, availableVersion: string | null = null) => ({
  id: rowId(80 + n), name, version, publisher, installDate: '2026-10-13', updateAvailable: availableVersion !== null, availableVersion,
  updatePackageId: null, updateSource: availableVersion === null ? null : 'winget',
});
const devicePatch = (n: number, title: string, over: Record<string, unknown> = {}) => ({
  id: rowId(90 + n), title, kbNumber: 'KB5099999', version: '26100.4349', externalId: WORD, packageId: null,
  description: `${COMPOUND} ${URL_60}`, severity: 'critical', category: 'security', source: 'microsoft', releaseDate: '2026-10-13',
  requiresReboot: true, approvalStatus: 'pending', effectiveApproval: { state: 'needs_approval', reason: 'manual', holdUntil: null },
  scope: 'machine', installFailure: null, awaitingRestart: null, ...over,
});
const deviceAlert = (id: string, title: string, severity: string, status: string) => ({
  id, title, message: `${COMPOUND}: ${URL_60}`, severity, status, createdAt: EARLIER, suppressedUntil: null,
});
const scriptRun = (n: number, scriptName: string, status: string, exitCode: number, errorMessage: string | null) => ({
  id: rowId(100 + n), scriptId: n === 1 ? ID.script : rowId(110 + n), scriptName, scriptIsSystem: false, scriptOrgId: ID.org, scriptPartnerId: null,
  deviceId: ID.device, deviceHostname: WORD, deviceDisplayName: COMPOUND, status, createdAt: EARLIER, startedAt: EARLIER,
  completedAt: '2026-10-13T08:16:30.000Z', exitCode, errorMessage, stdout: `${WORD}\n${URL_60}`, stderr: errorMessage, outputPurgedAt: null,
});

// --- Groups, update rings, the patch catalog and software titles

const groupCard = (id: string, name: string, type: string, over: Record<string, unknown> = {}) => ({
  id, orgId: ID.org, ownerScope: 'organization', evaluation: null, execution: null, name, description: `${COMPOUND} ${FOUR_WORDS}`, type,
  deviceCount: 2, deviceIds: [ID.device, OLD_DEVICE], rules: null, filterConditions: null, policy: null, ...over,
});
const evaluated = { state: 'current', evaluatedAt: NOW, failedOrgs: 0, failedAt: null };
const shownGroup = (id: string, name: string, type: string) => ({
  id, name, ownerScope: 'organization', orgId: ID.org, siteId: null, type, evaluation: type === 'dynamic' ? evaluated : null,
});
const ring = (id: string, name: string, ringOrder: number) => ({
  id, name, description: `${COMPOUND} ${FOUR_WORDS}`, enabled: true, ringOrder, deferralDays: 14, deadlineDays: 30, gracePeriodHours: 48,
  autoApprove: {
    enabled: true, severities: ['critical', 'important'], deferralDays: 7, thirdPartyApps: true, thirdPartyDeferralDays: 7, autoApproveUnrated: false,
  },
  categoryRules: [], appRules: [], featureUpdates: { mode: 'block' }, holdFailingVersions: true, restorePreviousOnMissing: false,
  deviceCount: 1284, usedByPolicy: true, updatedAt: EARLIER,
});
const catalogPatch = (n: number, title: string, source: string, vendor: string) => ({
  id: rowId(90 + n), title, severity: 'critical', severitySource: 'vendor', source, os: 'windows', releaseDate: '2026-10-13',
  approvalStatus: 'pending', description: `${COMPOUND} ${URL_60}`, vendor, cveIds: [], packageId: null, createdAt: EARLIER, category: 'security',
  installFailure: null, deferUntil: null, approvedByRing: null, outstandingDeviceCount: 1284, externalId: WORD, version: '26100.4349',
});
const softwareTitle = (name: string, vendor: string, policyStatus: string, version: string) => ({
  name, vendor, deviceCount: 1284, versions: [{ version, count: 1280 }, { version: '1.0.0', count: 4 }], firstSeen: EARLIER, lastSeen: NOW,
  policyStatus, allowedRequired: false,
});
/** How far the removal of one title is; `removalOf` keys it as softwareRemovalTitleKey in packages/shared does. */
const removal = (over: Record<string, unknown> = {}) => ({
  activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, refusal: null, keepRemoving: false, recentFailures: 0, ...over,
});
const removalOf = (name: string, vendor: string) => `${name.toLowerCase()}\u0001${vendor.toLowerCase()}`;
const auditEntry = (n: number, action: string, type: string, targetName: string) => ({
  id: rowId(120 + n), orgId: ID.org, user: { id: ID.user, name: FOUR_WORDS, email: EMAIL, role: 'user' }, action, resourceType: type,
  targetName, resource: { type, id: type === 'device' ? ID.device : ID.script, name: targetName }, details: {}, timestamp: hoursAgo(n),
});
const severityTotals = (total: number, patched: number) => ({ total, patched, pending: total - patched });

/** A group of counts for every key that a page can ask for, as `g0`, `g1` and on. */
const groupCounts = Object.fromEntries(Array.from({ length: 24 }, (_, n) => [`g${n}`, 1284 - n]));

export const deviceAnswers: Answers = {
  // Dashboard
  'GET /devices/stats': {
    data: {
      total: 12_840, online: 11_962, offline: 878, byStatus: { online: 11_962, offline: 878 }, migrationRequiredCount: 3, logShippingFailingCount: 12,
    },
  },
  'GET /patches/compliance': {
    data: {
      summary: { total: 98_400, pending: 12_840, installed: 85_000, failed: 512, missing: 48, skipped: 0 },
      compliancePercent: 86, totalDevices: 12_840, compliantDevices: 9_630, devicePercent: 75, notScannedDevices: 210, failedDevices: 96,
      criticalSummary: severityTotals(4_800, 4_310), importantSummary: severityTotals(9_600, 8_120), unratedSummary: severityTotals(1_200, 300),
      containerImages: { stale: 12, current: 340, unknown: 7 }, devicesNeedingPatches: [],
      deviceCounts: {
        all: 12_840, compliant: 9_630, needsPatches: 3_000, notScanned: 210, failed: 96, critical: 490, reboot: 1_284, thirdParty: 2_100,
      },
      outstandingTotals: { critical: 4_900, approved: 9_620, unapproved: 3_220, failed: 512 },
    },
  },
  'GET /users/me/preferences/dashboard-groups': { data: [shownGroup(rowId(130), COMPOUND, 'dynamic'), shownGroup(rowId(131), WORD, 'static'), shownGroup(rowId(135), 'Kiosks of the harbour', 'static')] },

  // Device lists
  'POST /devices/query': {
    data: listRows, pagination: { page: 1, pageSize: 50, total: listRows.length },
    classCounts: { agent: listRows.length, network: 0, manual: 0 }, appliedSort: null, evaluatedAt: NOW,
  },
  'GET /devices/attention-counts': {
    counts: {
      [ID.device]: { alerts: { critical: 128, high: 96, medium: 48, low: 12, info: 4 }, tickets: 962 },
      [OLD_DEVICE]: { alerts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 }, tickets: 1 },
    },
  },
  'GET /devices': {
    data: listRows.map((row) => ({
      id: row.id, hostname: row.hostname, displayName: row.displayName, osType: row.os, siteId: ID.site, siteName: COMPOUND, orgId: ID.org,
      orgName: FOUR_WORDS, tags: TAGS, status: row.status, lastSeenAt: row.lastSeenAt, agentVersion: row.agentVersion,
    })),
    pagination: { page: 1, limit: 50, total: listRows.length },
  },
  'GET /agent-versions/effective': { data: { [ID.org]: '0.135.0', [ID.otherOrg]: '0.135.0' } },

  // Device groups
  'GET /device-groups': {
    data: [
      groupCard(rowId(130), COMPOUND, 'dynamic', {
        evaluation: evaluated, policy: { id: ID.policy, name: WORD },
        filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: WORD }] },
      }),
      groupCard(rowId(131), WORD, 'static'), groupCard(rowId(132), FOUR_WORDS, 'static', { description: null, deviceCount: 0, deviceIds: [] }),
      groupCard(rowId(135), 'Kiosks of the harbour', 'static'),
    ],
  },
  'GET /device-groups/unconverted-saved-filters': {
    data: [{
      id: rowId(133), orgId: ID.org, name: WORD, description: COMPOUND, reason: 'invalid_filter', details: [`${WORD} ${URL_60}`],
      conditions: { operator: 'AND', conditions: [{ field: WORD, operator: 'equals', value: COMPOUND }] },
    }],
    truncated: false, retryStateAvailable: true, nextCursor: null,
  },

  'GET /configuration-policies/assignments/target': {
    data: [
      { assignment: { configPolicyId: ID.policy }, policyName: WORD, policyStatus: 'active' },
      { assignment: { configPolicyId: rowId(134) }, policyName: COMPOUND, policyStatus: 'active' },
    ],
  },

  // Patches and software
  'GET /update-rings': { data: [ring(rowId(140), COMPOUND, 0), ring(rowId(141), WORD, 1), ring(rowId(142), FOUR_WORDS, 2)] },
  'GET /update-rings/held-indefinitely': { data: [{ ringId: rowId(140), patchCount: 12, deviceCount: 1284 }] },
  'GET /patches': {
    data: [catalogPatch(1, `${WORD} ${COMPOUND}`, 'microsoft', FOUR_WORDS), catalogPatch(2, FOUR_WORDS, 'third_party', WORD)],
    counts: { microsoft: 1, third_party: 1 }, pagination: { page: 1, limit: 50, total: 2, catalogTotal: 2 },
  },
  'GET /software-inventory': {
    data: [
      softwareTitle(WORD, COMPOUND, 'blocked', `2026.10.14-${COMPOUND}`), softwareTitle(FOUR_WORDS, EMAIL, 'allowed', '12.4.1'),
      softwareTitle(COMPOUND, FOUR_WORDS, 'no_policy', '3.2.0'),
    ],
    pagination: { total: 3, limit: 50, offset: 0 },
  },
  'POST /software-inventory/removals/summary': {
    data: {
      [removalOf(WORD, COMPOUND)]: removal({ activeRunIds: [rowId(142)], counts: { queued: 1280, running: 4 } }),
      [removalOf(FOUR_WORDS, EMAIL)]: removal(), [removalOf(COMPOUND, FOUR_WORDS)]: removal({ recentFailures: 12 }),
    },
    keepRemovingAllowed: true,
  },

  // Record: the frame and the overview
  'GET /devices/:id': (url) => {
    const id = url.pathname.split('/').pop() ?? ID.device;
    if (id === ID.device) return deviceRecord;
    return { ...deviceRecord, id, hostname: 'harbour-02', displayName: FOUR_WORDS, status: 'offline', possibleReplacementOfDeviceId: null };
  },
  'GET /devices/:id/tab-counts': { data: { alerts: 128, anomalies: 1, tickets: 962, operatorTasks: 0, monitoring: 12, compliance: 3 } },
  'GET /devices/:id/alerts': {
    data: [
      deviceAlert(ID.alert, `${WORD} ${COMPOUND}`, 'critical', 'active'), deviceAlert(rowId(150), FOUR_WORDS, 'high', 'acknowledged'),
      deviceAlert(rowId(151), COMPOUND, 'medium', 'resolved'),
    ],
  },
  'GET /devices/:id/commands': (url) => ({
    data: url.searchParams.get('status') === 'pending'
      ? [{ id: rowId(152), type: 'reboot', createdAt: EARLIER, executedAt: null, targetRole: 'agent', deliverBy: LATER, createdBy: ID.user }]
      : [],
  }),
  'GET /devices/:id/sessions/active': {
    data: {
      activeUsers: [{
        id: rowId(153), username: `${WORD}\\${EMAIL}`, sessionType: 'console', osSessionId: '1', loginAt: EARLIER, idleMinutes: 42,
        activityState: 'idle', lastActivityAt: EARLIER, updatedAt: NOW,
      }],
    },
  },
  'GET /remote/devices/:id/active-sessions': { data: [] },
  'GET /devices/:id/network-isolation': { episodes: [], startEligibility: { allowed: true, reason: null } },
  'GET /backup/jobs': { data: [] },
  'GET /discovery/assets': { data: [] },
  'GET /devices/:id/ai-activity': { data: { dispatchedActions: 128, windowDays: 7, since: EARLIER } },
  'GET /devices/:id/events': {
    data: [
      event(1, 'device.command.reboot'),
      event(2, 'script.run', { resource: { type: 'script', id: ID.script, name: WORD }, result: 'failure', errorMessage: `${WORD} ${URL_60}` }),
      event(3, 'device.update', { initiatedBy: 'automation', resource: { type: 'script', id: ID.script, name: 'Evening restart' } }),
    ],
    pagination: { limit: 50, total: 3, totalIsLowerBound: false }, timezone: 'UTC',
  },
  'GET /reliability/:id': { snapshot: reliabilitySnapshot },
  'GET /reliability/:id/offenders': {
    offenders: { services: [offender('a', WORD, 1280), offender('b', FOUR_WORDS, 4)], hardware: [], hangs: [offender('c', `${WORD}.exe`, 34)] },
  },
  'GET /reliability/:id/baselines': { baselines: [] },

  // Record: details
  'GET /devices/:id/warranty': {
    warranty: {
      id: rowId(160), deviceId: ID.device, manufacturer: FOUR_WORDS, serialNumber: WORD, status: 'expiring', warrantyStartDate: '2023-11-14',
      warrantyEndDate: '2026-11-14', isSubscription: false, dataSource: 'provider', lastSyncAt: EARLIER, lastSyncError: null,
      entitlements: [
        { provider: FOUR_WORDS, serviceLevelDescription: `${COMPOUND} ${WORD}`, entitlementType: 'EXTENDED', startDate: '2023-11-14', endDate: '2026-11-14' },
      ],
    },
  },
  'GET /devices/:id/placement': {
    subject: { kind: 'device', id: ID.device }, authority: { kind: 'device', id: ID.device, linked: false },
    placement: { room: `Cellar ${COMPOUND}`, rack: WORD, rackUnit: 42, heightU: 2 },
  },
  'GET /devices/:id/groups': {
    data: [
      deviceGroupRow(rowId(130), COMPOUND, 'dynamic', 'organization'), deviceGroupRow(rowId(131), WORD, 'static', 'organization'),
      deviceGroupRow(rowId(134), FOUR_WORDS, 'static', 'partner'), deviceGroupRow(rowId(135), 'Kiosks of the harbour', 'static', 'organization'),
    ],
    siteLimited: false,
  },
  'GET /devices/:id/billing': {
    data: {
      deviceId: ID.device, orgId: ID.org, deviceRole: 'server', siteId: ID.site, notBillable: false, notBillableReason: null, uncovered: false,
      lines: [contractLine(1, WORD, COMPOUND), contractLine(2, FOUR_WORDS, FOUR_WORDS), contractLine(3, 'Care plan of the harbour', WORD)],
    },
  },
  'GET /devices/:id/time-status': timeStatus,

  // Record: hardware and performance
  'GET /devices/:id/hardware': {
    hardware: { ...hardware, memorySlotsTotal: 16, memoryMaxCapacityMb: 2_097_152, memorySoldered: false, memoryObservedAt: NOW },
    memoryModules: [memoryModule(1, FOUR_WORDS, WORD), memoryModule(2, 'Northwind', 'NW-64')],
    disks: [
      { id: rowId(170), name: WORD, mountPoint: 'C:', model: COMPOUND, device: WORD, totalGb: 512, usedGb: 490, usedPercent: 95.7, health: 'warning' },
      { id: rowId(171), name: 'Data', mountPoint: 'D:', model: FOUR_WORDS, device: 'D:', totalGb: 14_848, usedGb: 9_100, usedPercent: 61.3, health: 'healthy' },
    ],
    networkInterfaces: adapters,
  },
  'GET /devices/:id/hardware-health': {
    health: 'warning', collectorHealth: 'ok', lastReceivedAt: NOW, lastCollectedAt: NOW, pollIntervalMinutes: 15, diskHealthIntervalMinutes: 60,
    tiersRun: ['raid'], agentVersion: '0.134.0', sources: [{ source: 'storcli', status: 'ok', complete: true, toolVersion: '7.27' }],
    components: [
      component(1, 'controller', COMPOUND, { componentKey: 'controller-1', parentKey: null, sizeBytes: null }),
      component(2, 'virtual_disk', WORD, { health: 'warning', state: 'degraded', attributes: { raidLevel: 'RAID 10', memberKeys: ['physical_disk-3'] } }),
      component(3, 'physical_disk', WORD, {
        attributes: { slot: '252:0', mediaType: 'SSD', interface: 'NVMe', mediaErrors: 1284, otherErrors: 962 }, health: 'warning',
      }),
    ],
    events: [], policy: { enabled: true, source: 'default' },
  },
  'GET /devices/:id/disks/history': {
    startDate: dayAgo(3), endDate: dayAgo(0),
    data: [{
      volumeId: rowId(172), volumeKey: 'c', mountPoint: 'C:', fsType: 'NTFS', isSystemVolume: true,
      current: { totalBytes: 512 * GB, usedBytes: 490 * GB, freeBytes: 22 * GB }, firstRecordedOn: dayAgo(3), lastRecordedOn: dayAgo(0),
      series: [3, 2, 1, 0].map(volumeDay),
      forecast: {
        state: 'growing', paceBytesPerDay: GB, projectedFullOn: '2026-11-05', earliestFullOn: '2026-11-01', latestFullOn: '2026-11-14',
        basisDays: 30, usesEstimatedHistory: false, needBytes1y: 365 * GB, needBytes3y: 1095 * GB, daysUntilTrend: null,
      },
      sharesCapacityWith: null,
    }],
  },
  'GET /devices/:id/metrics': { data: Array.from({ length: 24 }, (_, n) => metricPoint(23 - n)) },
  'GET /devices/:id/anomaly-episodes': { data: [anomalyEpisode], focusedEpisodeId: null },

  // Record: software, patches, security and scripts
  'GET /devices/:id/software': {
    data: [
      installedTitle(1, WORD, `2026.10.14-${COMPOUND}`, COMPOUND, '2026.11.0'), installedTitle(2, FOUR_WORDS, '12.4.1', EMAIL),
      installedTitle(3, COMPOUND, '3.2.0', FOUR_WORDS),
    ],
    pagination: { total: 3 }, thirdPartyUpdatesManaged: false,
  },
  'GET /devices/:id/patches': {
    data: {
      compliancePercent: 67, lastPatchScanAt: NOW, lastPatchScanStatus: 'completed',
      approvalEvaluation: { available: true, ring: { id: rowId(140), name: COMPOUND } },
      pending: [
        devicePatch(1, `${WORD} ${COMPOUND}`, { installFailure: { deviceCount: 1, error: `${WORD} ${URL_60}`, failedAt: EARLIER } }),
        devicePatch(2, FOUR_WORDS, { source: 'third_party', severity: 'important', kbNumber: null, category: 'application' }),
      ],
      installed: [devicePatch(3, COMPOUND, { installedAt: EARLIER, approvalStatus: 'approved' })],
    },
  },
  'GET /devices/:id/patches/history': {
    history: [{
      id: rowId(94), type: 'install_patches', status: 'completed', createdAt: EARLIER, completedAt: NOW, createdBy: ID.user, createdByEmail: EMAIL,
      result: { status: 'completed', installedCount: 1, failedCount: 0, results: [{ name: `${WORD} ${COMPOUND}`, kb: 'KB5099999', status: 'installed' }] },
    }],
    total: 1,
  },
  'GET /devices/:id/broken-installs': {
    data: [{
      id: rowId(95), provider: 'winget', packageId: 'Northwind.HarbourEndpointGuard', displayName: COMPOUND, status: 'open', fromVersion: '12.4.1', failedVersion: '12.5.0',
      restoreResult: 'failed', openedAt: EARLIER, closedAt: null, lastVerifiedAt: NOW, nextVerifyAt: LATER, alertId: null,
    }],
  },
  'GET /configuration-policies/effective/:id': {
    deviceId: ID.device, policyOwners: { [ID.policy]: 'partner' }, restrictions: [],
    features: { patch: { featureType: 'patch', sourceLevel: 'organization', sourceTargetId: ID.org, sourcePolicyId: ID.policy, sourcePolicyName: WORD } },
  },
  'GET /devices/:id/oem-updates/status': { displayState: 'overdue', lane: 'dell', observe: false, status: null, gates: {}, policyName: WORD },
  'GET /devices/:id/oem-updates/history': { runs: [], total: 0 },
  'GET /security/status/:id': {
    data: {
      deviceId: ID.device, deviceName: WORD, deviceDisplayName: COMPOUND, provider: { id: 'other', name: 'Northwind Harbour Endpoint Guard', vendor: COMPOUND },
      providerVersion: WORD, definitionsVersion: '1.439.212.0', definitionsUpdatedAt: EARLIER, lastScanAt: EARLIER, lastScanType: 'full',
      realTimeProtection: false, firewallEnabled: false, encryptionStatus: 'partial', reported: true, gatekeeperEnabled: null,
      status: 'at_risk', threatsDetected: 12,
    },
  },
  'GET /security/encryption/devices/:id/recovery-keys': {
    data: {
      device: { id: ID.device, hostname: WORD, os: 'windows' },
      keys: [{
        id: rowId(180), keyType: 'bitlocker_recovery_password', volumeMount: 'C:', protectorId: `{${rowId(181)}}`, status: 'active',
        escrowedAt: EARLIER, supersededAt: null,
      }],
      accessHistory: [{ id: rowId(182), keyId: rowId(180), userEmail: EMAIL, userName: FOUR_WORDS, action: 'revealed', createdAt: EARLIER }],
    },
  },
  'GET /devices/:id/tpm-baseline': { tpmAvailable: true, attested: true, attestedAt: EARLIER, mismatch: null },
  'GET /devices/:id/scripts': {
    data: [
      scriptRun(1, WORD, 'failed', 1, `${COMPOUND} ${URL_60}`), scriptRun(2, 'Nightly cleanup of the file server', 'completed', 0, null),
      scriptRun(3, COMPOUND, 'completed', 0, null),
    ],
  },
};
