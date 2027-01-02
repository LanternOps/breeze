import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A queued `evaluate-device` job evaluates nothing unless the device still
 * passes the minute sweep's eligibility filter (live org, not Quick Support,
 * not the holding org, device not ephemeral). The check sits in the evaluator,
 * ahead of the maintenance lookup and rule resolution, so every pass that goes
 * through it (per-device sweep, network_check, disk_runway) is covered.
 *
 * Harness copied from `alertService.diskRunway.test.ts`.
 */
const {
  dbMock,
  resultsQueue,
  ctx,
  evaluateConditionsMock,
  evaluateSubjectAlertsMock,
  recordMonitorEvaluationMock,
  detachMonitorFromDeviceMock,
  resolveMonitorsForDeviceMock,
  runWithDiskRunwayDayMock,
  eligibilityMock,
} = vi.hoisted(() => {
  const resultsQueue: unknown[][] = [];
  const ctx = { held: false };
  const nextResult = () => resultsQueue.shift() ?? [];
  const chain = () => {
    let resolved: unknown[] | undefined;
    const resolveOnce = () => {
      if (resolved === undefined) resolved = nextResult();
      return resolved;
    };
    return {
      limit: () => Promise.resolve(resolveOnce()),
      then: (onFulfilled: (v: unknown[]) => unknown, onRejected?: (e: unknown) => unknown) =>
        Promise.resolve(resolveOnce()).then(onFulfilled, onRejected),
    };
  };
  return {
    resultsQueue,
    ctx,
    dbMock: {
      select: vi.fn(() => ({ from: () => ({ where: () => chain() }) })),
      insert: vi.fn(() => { throw new Error('unexpected insert'); }),
      execute: vi.fn(async () => []),
      update: vi.fn(() => ({ set: () => ({ where: () => Promise.resolve(undefined) }) })),
      delete: vi.fn(() => ({ where: () => Promise.resolve([]) })),
    },
    evaluateConditionsMock: vi.fn(),
    evaluateSubjectAlertsMock: vi.fn(),
    recordMonitorEvaluationMock: vi.fn(),
    detachMonitorFromDeviceMock: vi.fn(),
    resolveMonitorsForDeviceMock: vi.fn(),
    runWithDiskRunwayDayMock: vi.fn(),
    eligibilityMock: vi.fn(),
  };
});

vi.mock('./alertLifecycle/resolve', async (importOriginal) =>
  (await import('../testUtils/alertLifecycleMock')).legacyLifecycleModule(await importOriginal()));
vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ op: 'eq', col, val }),
  and: (...args: unknown[]) => ({ op: 'and', args }),
  inArray: (col: unknown, vals: unknown[]) => ({ op: 'inArray', col, vals }),
  isNull: (col: unknown) => ({ op: 'isNull', col }),
  isNotNull: (col: unknown) => ({ op: 'isNotNull', col }),
  or: (...args: unknown[]) => ({ op: 'or', args }),
  sql: Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => ({ op: 'sql', strings, values }),
    { join: (...args: unknown[]) => ({ op: 'sqlJoin', args }), raw: (s: string) => ({ op: 'raw', s }) },
  ),
  asc: (col: unknown) => ({ op: 'asc', col }),
  desc: (col: unknown) => ({ op: 'desc', col }),
}));

vi.mock('../db', () => ({
  db: dbMock,
  hasDbAccessContext: () => ctx.held,
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => fn(),
  withDbTransaction: async (fn: () => Promise<unknown>) => fn(),
}));

vi.mock('../db/schema', () => ({
  alerts: { id: 'alerts.id', ruleId: 'alerts.ruleId', deviceId: 'alerts.deviceId', status: 'alerts.status' },
  alertRules: {
    id: 'alert_rules.id',
    templateId: 'alert_rules.templateId',
    orgId: 'alert_rules.orgId',
    partnerId: 'alert_rules.partnerId',
    targetType: 'alert_rules.targetType',
    targetId: 'alert_rules.targetId',
    isActive: 'alert_rules.isActive',
    managedByMonitorId: 'alert_rules.managedByMonitorId',
  },
  alertTemplates: { id: 'alert_templates.id' },
  devices: { id: 'devices.id', orgId: 'devices.orgId', siteId: 'devices.siteId' },
  deviceGroups: {},
  deviceGroupMemberships: {
    deviceId: 'device_group_memberships.deviceId',
    groupId: 'device_group_memberships.groupId',
  },
  organizations: { id: 'organizations.id', partnerId: 'organizations.partnerId' },
  sites: {},
  configPolicyAlertRules: {},
  monitorDefinitions: { id: 'monitor_definitions.id' },
  monitorDeviceState: {
    monitorId: 'monitor_device_state.monitorId',
    deviceId: 'monitor_device_state.deviceId',
    currentEpisodeId: 'monitor_device_state.currentEpisodeId',
  },
}));

vi.mock('./monitors/monitorResolver', () => ({ resolveMonitorsForDevice: resolveMonitorsForDeviceMock }));
vi.mock('./monitors/episodeService', () => ({
  recordMonitorEvaluation: recordMonitorEvaluationMock,
  detachMonitorFromDevice: detachMonitorFromDeviceMock,
  linkEpisodeAlert: vi.fn(),
}));
vi.mock('./monitors/escalationLatch', () => ({ fireEscalationLatch: vi.fn() }));
vi.mock('./alertConditions', () => ({
  evidenceLeafPaths: vi.fn(() => []),
  evaluateConditions: evaluateConditionsMock,
  evaluateAutoResolveConditions: vi.fn(),
  interpolateTemplate: vi.fn((template: string) => template),
  withMetConditionDescriptions: vi.fn((context: Record<string, unknown>) => context),
}));
vi.mock('./alertConditions/handlers/diskRunway', () => ({ runWithDiskRunwayDay: runWithDiskRunwayDayMock }));
vi.mock('./alertSubjects', () => ({ evaluateSubjectAlerts: evaluateSubjectAlertsMock }));
vi.mock('./alertCooldown', () => ({
  isCooldownActive: vi.fn(async () => false),
  setCooldown: vi.fn(() => Promise.resolve()),
  recordStateTransition: vi.fn(() => Promise.resolve()),
  isFlapping: vi.fn(async () => false),
}));
// Nothing preloaded: the rule lookup reads through this file's db mock (#14571).
vi.mock('./alertEvaluationPolicySet', () => ({ loadAlertEvaluationPolicies: vi.fn(async () => undefined) }));
vi.mock('./featureConfigResolver', () => ({
  resolveMaintenanceConfigForDevice: vi.fn(),
  isInMaintenanceWindow: vi.fn(),
}));
vi.mock('./eventBus', () => ({ publishEvent: vi.fn(() => Promise.resolve()) }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('./deviceSiteResolver', () => ({ resolveDeviceSiteId: vi.fn(() => Promise.resolve('site-1')) }));
vi.mock('../jobs/alertCorrelation', () => ({ enqueueAlertCorrelation: vi.fn(() => Promise.resolve('job-1')) }));
vi.mock('./subjectAlertOutbox', () => ({ scheduleStagedAlertDispatch: vi.fn() }));
vi.mock('./alertSweepEligibility', () => ({ isDeviceEligibleForAlertEvaluation: eligibilityMock }));

import { resolveMaintenanceConfigForDevice } from './featureConfigResolver';
import { evaluateDeviceAlerts, evaluateDiskRunwayAlertsForDevice, evaluateNetworkCheckAlertsForDevice } from './alertService';

const DEVICE_ORG = 'org-device';
const CPU_MONITOR = 'monitor-cpu-1';

/** FIFO rows for one per-device sweep pass over a device with one CPU monitor. */
function pushCpuPass() {
  resultsQueue.push([{ id: 'device-1', orgId: DEVICE_ORG, siteId: 'site-1' }]);
  resultsQueue.push([]);
  resultsQueue.push([{ partnerId: null }]);
  resultsQueue.push([{
    id: 'rule-cpu', templateId: 'template-cpu', orgId: DEVICE_ORG, partnerId: null, targetType: 'monitor',
    targetId: CPU_MONITOR, isActive: true, managedByMonitorId: CPU_MONITOR, overrideSettings: null, name: 'cpu monitor',
  }]);
  resultsQueue.push([{
    id: 'template-cpu', conditions: { type: 'threshold', metric: 'cpuPercent', operator: 'gt', value: 90 },
    severity: 'medium', cooldownMinutes: 5, titleTemplate: 't', messageTemplate: 'm',
  }]);
  resultsQueue.push([{
    id: CPU_MONITOR, kind: 'cpu', name: 'cpu monitor', severity: 'medium', condition: { operator: 'gt', value: 90 },
    recurrenceThreshold: null, recurrenceWindowHours: null, recurrenceActions: [], pauseResponsesOnEscalation: true,
  }]);
  resultsQueue.push([]); // open monitor episodes, read in the prelude (none open: no detach scan)
  resultsQueue.push([{ id: 'device-1', orgId: DEVICE_ORG, siteId: 'site-1', displayName: 'SERVER01', hostname: 'server01', status: 'online' }]);
}

beforeEach(() => {
  resultsQueue.length = 0;
  ctx.held = false;
  vi.clearAllMocks();
  vi.mocked(resolveMaintenanceConfigForDevice).mockResolvedValue(null);
  resolveMonitorsForDeviceMock.mockResolvedValue({
    kind: 'resolved',
    monitors: [{ monitorId: CPU_MONITOR, enabled: true, overrides: null, sourcePolicyId: 'p1', sourceLevel: 'organization' }],
  });
  runWithDiskRunwayDayMock.mockImplementation(async (_day: string, fn: () => Promise<unknown>) => fn());
  evaluateConditionsMock.mockResolvedValue({
    triggered: false, conditionsMet: [], conditionsNotMet: [], dataState: 'ok', context: { evaluatedAt: 'x' },
  });
  recordMonitorEvaluationMock.mockResolvedValue({
    episodeId: 'episode-1', episodeOpened: false, episodeClosed: false, episodesInWindow: 0,
    latched: false, needsEscalationAlert: false, responsesPaused: false,
  });
  detachMonitorFromDeviceMock.mockResolvedValue(undefined);
});

describe('alert evaluation re-checks sweep eligibility', () => {
  it('a queued device in a suspended org is not evaluated', async () => {
    eligibilityMock.mockResolvedValue(false);
    pushCpuPass();

    await expect(evaluateDeviceAlerts('device-1')).resolves.toEqual([]);

    expect(eligibilityMock).toHaveBeenCalledWith('device-1');
    expect(resolveMaintenanceConfigForDevice).not.toHaveBeenCalled();
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(evaluateConditionsMock).not.toHaveBeenCalled();
    expect(recordMonitorEvaluationMock).not.toHaveBeenCalled();
    expect(detachMonitorFromDeviceMock).not.toHaveBeenCalled();
  });

  it('a device that still qualifies is evaluated as before', async () => {
    eligibilityMock.mockResolvedValue(true);
    pushCpuPass();

    await evaluateDeviceAlerts('device-1');

    expect(eligibilityMock).toHaveBeenCalledWith('device-1');
    expect(resolveMaintenanceConfigForDevice).toHaveBeenCalledWith('device-1', undefined);
    expect(evaluateConditionsMock).toHaveBeenCalledTimes(1);
    expect(resultsQueue).toHaveLength(0);
  });

  it('the network_check and disk_runway passes go through the same check', async () => {
    eligibilityMock.mockResolvedValue(false);

    await expect(evaluateNetworkCheckAlertsForDevice('device-1', new Set(['monitor-net-1']))).resolves.toEqual({ alertIds: [], failedMonitorIds: new Set() });
    await expect(evaluateDiskRunwayAlertsForDevice('device-1', '2027-03-01')).resolves.toEqual([]);

    expect(eligibilityMock).toHaveBeenCalledTimes(2);
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(evaluateConditionsMock).not.toHaveBeenCalled();
  });
});
