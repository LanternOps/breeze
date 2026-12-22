import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #13090 — a `disk_runway` monitor is evaluated only after each nightly volume
 * forecast (`services/monitors/diskRunway/orgSweep.ts`), never by the minute
 * device sweep, and the nightly pass evaluates nothing else.
 *
 * Harness copied from `alertService.networkCheck.test.ts` (chainable `db`
 * stand-in driven by a FIFO `resultsQueue`). The subject reconciliation itself
 * (`evaluateSubjectAlerts`) is stubbed: what is asserted here is which rules
 * reach it and with which subjects.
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
} = vi.hoisted(() => {
  const resultsQueue: unknown[][] = [];
  const ctx = { held: false, dayDuringEvaluation: [] as Array<string | undefined>, currentDay: undefined as string | undefined };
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
      execute: vi.fn(async () => []), // the subject branch's advisory lock
      update: vi.fn(() => ({ set: () => ({ where: () => Promise.resolve(undefined) }) })),
      delete: vi.fn(() => ({ where: () => Promise.resolve([]) })),
    },
    evaluateConditionsMock: vi.fn(),
    evaluateSubjectAlertsMock: vi.fn(),
    recordMonitorEvaluationMock: vi.fn(),
    detachMonitorFromDeviceMock: vi.fn(),
    resolveMonitorsForDeviceMock: vi.fn(),
    runWithDiskRunwayDayMock: vi.fn(),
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
// The sweep eligibility re-check has its own suite (alertService.sweepEligibility.test.ts).
vi.mock('./alertSweepEligibility', () => ({ isDeviceEligibleForAlertEvaluation: vi.fn(async () => true) }));
vi.mock('./deviceSiteResolver', () => ({ resolveDeviceSiteId: vi.fn(() => Promise.resolve('site-1')) }));
vi.mock('../jobs/alertCorrelation', () => ({ enqueueAlertCorrelation: vi.fn(() => Promise.resolve('job-1')) }));
vi.mock('./subjectAlertOutbox', () => ({ scheduleStagedAlertDispatch: vi.fn() }));

import { resolveMaintenanceConfigForDevice, isInMaintenanceWindow } from './featureConfigResolver';
import { evaluateDeviceAlerts, evaluateDiskRunwayAlertsForDevice, evaluateNetworkCheckAlertsForDevice } from './alertService';

const DEVICE_ORG = 'org-device';
const RUNWAY_MONITOR = 'monitor-runway-1';
const CPU_MONITOR = 'monitor-cpu-1';
const NET_MONITOR = 'monitor-net-1';
const TODAY = '2027-03-01';
const RUNWAY_CONDITIONS = { type: 'disk_runway', withinDays: 30 };
const CPU_CONDITIONS = { type: 'threshold', metric: 'cpuPercent', operator: 'gt', value: 90 };
const NET_CONDITIONS = { type: 'network_check', monitorId: NET_MONITOR, consecutiveFailures: 2 };

type Kind = 'disk_runway' | 'cpu' | 'network_check';
const MONITORS: Record<Kind, { id: string; conditions: unknown; condition: unknown }> = {
  disk_runway: { id: RUNWAY_MONITOR, conditions: RUNWAY_CONDITIONS, condition: { withinDays: 30 } },
  cpu: { id: CPU_MONITOR, conditions: CPU_CONDITIONS, condition: { operator: 'gt', value: 90 } },
  network_check: {
    id: NET_MONITOR,
    conditions: NET_CONDITIONS,
    condition: { checkType: 'icmp_ping', target: '10.0.0.1', pollingIntervalSeconds: 60, timeoutSeconds: 5, consecutiveFailures: 2 },
  },
};

/**
 * FIFO db results for one pass over one device that resolves the given
 * monitors: getApplicableRules → device, group memberships, owning org, rules,
 * templates, monitor definitions; then the pass's own device read; then (per-
 * device sweep only) the detach scan.
 */
function pushPassQueue(opts: { kinds: Kind[]; deviceStatus?: 'online' | 'offline'; detachScan: boolean; openStateRows?: Array<{ monitorId: string }> }) {
  resultsQueue.push([{ id: 'device-1', orgId: DEVICE_ORG, siteId: 'site-1' }]);
  resultsQueue.push([]);
  resultsQueue.push([{ partnerId: null }]);
  resultsQueue.push(opts.kinds.map((k) => ({
    id: `rule-${k}`, templateId: `template-${k}`, orgId: DEVICE_ORG, partnerId: null, targetType: 'monitor',
    targetId: MONITORS[k].id, isActive: true, managedByMonitorId: MONITORS[k].id, overrideSettings: null, name: `${k} monitor`,
  })));
  resultsQueue.push(opts.kinds.map((k) => ({
    id: `template-${k}`, conditions: MONITORS[k].conditions, severity: 'medium', cooldownMinutes: 5,
    titleTemplate: 't', messageTemplate: 'm',
  })));
  resultsQueue.push(opts.kinds.map((k) => ({
    id: MONITORS[k].id, kind: k, name: `${k} monitor`, severity: 'medium', condition: MONITORS[k].condition,
    recurrenceThreshold: null, recurrenceWindowHours: null, recurrenceActions: [], pauseResponsesOnEscalation: true,
  })));
  resultsQueue.push([{
    id: 'device-1', orgId: DEVICE_ORG, siteId: 'site-1', displayName: 'SERVER01', hostname: 'server01', status: opts.deviceStatus ?? 'online',
  }]);
  if (opts.detachScan) resultsQueue.push(opts.openStateRows ?? []);
}

const SUBJECTS = [
  { subjectKey: 'key-d', status: 'breaching', description: 'D: is projected to fill in 21 days' },
  { subjectKey: 'key-e', status: 'recovered', description: 'E: is no longer projected to fill within 30 days' },
];

beforeEach(() => {
  resultsQueue.length = 0;
  ctx.held = false;
  ctx.currentDay = undefined;
  ctx.dayDuringEvaluation.length = 0;
  vi.clearAllMocks();
  vi.mocked(resolveMaintenanceConfigForDevice).mockResolvedValue(null);
  resolveMonitorsForDeviceMock.mockResolvedValue({
    kind: 'resolved',
    monitors: [RUNWAY_MONITOR, CPU_MONITOR, NET_MONITOR].map((monitorId) => ({
      monitorId, enabled: true, overrides: null, sourcePolicyId: 'p1', sourceLevel: 'organization',
    })),
  });
  runWithDiskRunwayDayMock.mockImplementation(async (day: string, fn: () => Promise<unknown>) => {
    ctx.currentDay = day;
    try { return await fn(); } finally { ctx.currentDay = undefined; }
  });
  evaluateConditionsMock.mockImplementation(async (conditions: { type?: string }) => {
    ctx.dayDuringEvaluation.push(ctx.currentDay);
    return conditions.type === 'disk_runway'
      ? { triggered: true, conditionsMet: [], conditionsNotMet: [], dataState: 'ok', subjects: SUBJECTS, context: { evaluatedAt: 'x' } }
      : { triggered: false, conditionsMet: [], conditionsNotMet: [], dataState: 'ok', context: { evaluatedAt: 'x' } };
  });
  evaluateSubjectAlertsMock.mockResolvedValue('breach');
  recordMonitorEvaluationMock.mockResolvedValue({
    episodeId: 'episode-1', episodeOpened: true, episodeClosed: false, episodesInWindow: 1,
    latched: false, needsEscalationAlert: false, responsesPaused: false,
  });
  detachMonitorFromDeviceMock.mockResolvedValue(undefined);
});

const evaluatedConditionTypes = () => evaluateConditionsMock.mock.calls.map(([c]) => (c as { type: string }).type);

describe('#13090 — disk_runway is evaluated only by the nightly pass', () => {
  it('the per-device sweep raises no disk_runway alert and never calls its handler', async () => {
    pushPassQueue({ kinds: ['disk_runway'], detachScan: true });

    expect(await evaluateDeviceAlerts('device-1')).toEqual([]);

    expect(evaluateConditionsMock).not.toHaveBeenCalled();
    expect(evaluateSubjectAlertsMock).not.toHaveBeenCalled();
    expect(recordMonitorEvaluationMock).not.toHaveBeenCalled();
    expect(runWithDiskRunwayDayMock).not.toHaveBeenCalled();
    expect(resultsQueue).toHaveLength(0);
  });

  it('the per-device sweep counts a disk_runway monitor as evaluated, so its open episode is not detached', async () => {
    pushPassQueue({ kinds: ['disk_runway', 'cpu'], detachScan: true, openStateRows: [{ monitorId: RUNWAY_MONITOR }] });

    await evaluateDeviceAlerts('device-1');

    expect(detachMonitorFromDeviceMock).not.toHaveBeenCalled();
    // The sweep still evaluates every other kind exactly as before.
    expect(evaluatedConditionTypes()).toEqual(['threshold']);
  });

  it('the disk_runway pass evaluates only disk_runway monitors, on an offline device, and runs no detach scan', async () => {
    pushPassQueue({ kinds: ['cpu', 'disk_runway', 'network_check'], deviceStatus: 'offline', detachScan: false });

    await evaluateDiskRunwayAlertsForDevice('device-1', TODAY);

    // Once for the verdict, once again under the subject lock; never the cpu or network rule.
    expect(evaluatedConditionTypes()).toEqual(['disk_runway', 'disk_runway']);
    // Both evaluations count from the day the nightly scan ran for.
    expect(ctx.dayDuringEvaluation).toEqual([TODAY, TODAY]);
    expect(runWithDiskRunwayDayMock).toHaveBeenCalledExactlyOnceWith(TODAY, expect.any(Function));
    expect(evaluateSubjectAlertsMock).toHaveBeenCalledTimes(1);
    expect(evaluateSubjectAlertsMock.mock.calls[0]![0]).toMatchObject({
      device: { id: 'device-1', status: 'offline' },
      monitor: { id: RUNWAY_MONITOR, kind: 'disk_runway' },
      evidence: { subjects: SUBJECTS },
    });
    expect(recordMonitorEvaluationMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deviceId: 'device-1', orgId: DEVICE_ORG, observation: 'breach' }),
    );
    expect(detachMonitorFromDeviceMock).not.toHaveBeenCalled();
    expect(resultsQueue).toHaveLength(0);
  });

  it('during maintenance the disk_runway pass admits no breach but still resolves a recovered subject', async () => {
    vi.mocked(resolveMaintenanceConfigForDevice).mockResolvedValue({ suppressAlerts: true } as never);
    vi.mocked(isInMaintenanceWindow).mockReturnValue({ active: true, suppressAlerts: true } as never);
    pushPassQueue({ kinds: ['disk_runway'], detachScan: false });

    await evaluateDiskRunwayAlertsForDevice('device-1', TODAY);

    expect(evaluateSubjectAlertsMock).toHaveBeenCalledTimes(1);
    expect(evaluateSubjectAlertsMock.mock.calls[0]![0].evidence.subjects).toEqual([SUBJECTS[1]]);
    // A suppressed pass records no observation, so no episode opens.
    expect(recordMonitorEvaluationMock).not.toHaveBeenCalled();
  });

  it('the network_check pass never evaluates a disk_runway monitor', async () => {
    pushPassQueue({ kinds: ['disk_runway', 'network_check'], detachScan: false });

    await evaluateNetworkCheckAlertsForDevice('device-1', new Set([NET_MONITOR, RUNWAY_MONITOR]));

    expect(evaluatedConditionTypes()).toEqual(['network_check']);
  });

  it('a disk_runway rule that throws fails the device, so the nightly sweep counts and reports it', async () => {
    pushPassQueue({ kinds: ['disk_runway'], detachScan: false });
    evaluateConditionsMock.mockRejectedValueOnce(new RangeError('not a calendar day: "2027-02-30"'));

    await expect(evaluateDiskRunwayAlertsForDevice('device-1', TODAY)).rejects.toThrow(/disk_runway evaluation failed for device device-1/);
    pushPassQueue({ kinds: ['disk_runway'], detachScan: false });
    evaluateConditionsMock.mockRejectedValueOnce(new RangeError('bad day'));
    await expect(evaluateDiskRunwayAlertsForDevice('device-1', TODAY)).rejects.toMatchObject({ cause: expect.any(RangeError) });
    expect(evaluateSubjectAlertsMock).not.toHaveBeenCalled();
  });

  it('a failing rule in the minute sweep is still contained to that rule', async () => {
    pushPassQueue({ kinds: ['cpu'], detachScan: true });
    evaluateConditionsMock.mockRejectedValueOnce(new Error('boom'));

    await expect(evaluateDeviceAlerts('device-1')).resolves.toEqual([]);
  });

  it('refuses to run inside a held DB context', async () => {
    ctx.held = true;
    await expect(evaluateDiskRunwayAlertsForDevice('device-1', TODAY)).rejects.toThrow(/no DB context/);
    expect(dbMock.select).not.toHaveBeenCalled();
  });
});
