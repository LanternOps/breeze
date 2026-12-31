import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Monitor delivery, default-row routing, and independent escalation through resolveDelivery. */

const { channelEligibilityMock, selectQueue, queueAddBulkMock, queueAddMock, queueDelayedMock } = vi.hoisted(() => ({
  channelEligibilityMock: vi.fn(),
  selectQueue: [] as unknown[][],
  queueAddBulkMock: vi.fn(),
  queueDelayedMock: vi.fn(),
  queueAddMock: vi.fn()
}));

vi.mock('../db', () => {
  const makeSelect = () => {
    const chain: any = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      // notificationChannels + notificationChannelConfigs reads (#6379) chain
      // .leftJoin() right after .from().
      leftJoin: () => chain,
      then: (resolve: (value: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(selectQueue.shift() ?? []).then(resolve, reject)
    };
    return chain;
  };
  return {
    db: { insert: () => ({ values: (rows: Array<{ channelId: string }>) => ({ onConflictDoNothing: () => ({
      returning: async () => rows.map(({ channelId }) => ({ channelId })),
    }) }) }), update: () => ({ set: () => ({ where: async () => undefined }) }), execute: vi.fn(async () => selectQueue.shift() ?? []), select: vi.fn((fields?: Record<string, unknown>) => {
      if (fields && 'enabled' in fields && 'orgId' in fields && 'partnerId' in fields) {
        return { from: () => ({ where: () => channelEligibilityMock() }) };
      }
      return makeSelect();
    }) },
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn())
  };
});

const workerProcessorRef = vi.hoisted(() => ({ current: null as null | ((job: unknown) => Promise<unknown>) }));
vi.mock('bullmq', () => ({
  Queue: class {
    addBulk = queueAddBulkMock;
    add = queueAddMock;
    getDelayed = queueDelayedMock;
  },
  // Captures the processor so the worker's job-type switch can be driven.
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) { workerProcessorRef.current = processor; }
  },
  Job: class {},
  UnrecoverableError: class extends Error {}
}));

const publishEventMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => 'evt'));
vi.mock('./eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./eventBus')>()),
  publishEvent: (...args: unknown[]) => publishEventMock(...args),
}));

vi.mock('./redis', () => ({
  getBullMQConnection: vi.fn(() => ({})),
  isRedisAvailable: vi.fn(() => false),
  getRedis: vi.fn(() => ({}))
}));

vi.mock('./rate-limit', () => ({
  rateLimiter: vi.fn()
}));

vi.mock('./notificationThrottle', () => ({
  checkNotificationThrottle: vi.fn()
}));

vi.mock('./auditService', () => ({
  createAuditLogAsync: vi.fn()
}));

vi.mock('./alertConditions', () => ({
  interpolateTemplate: vi.fn((template: string) => template)
}));

vi.mock('./notificationChannelSecrets', () => ({
  decryptNotificationChannelConfig: vi.fn((_type: string, config: unknown) => config)
}));

const sendInAppNotificationMock = vi.hoisted(() => vi.fn());
const webhookTotalAttemptsMock = vi.hoisted(() => vi.fn(() => 3));

vi.mock('./notificationSenders', () => ({
  sendEmailNotification: vi.fn(),
  getEmailRecipients: vi.fn(),
  sendWebhookNotification: vi.fn(),
  webhookTotalAttempts: webhookTotalAttemptsMock,
  sendInAppNotification: sendInAppNotificationMock,
  sendPagerDutyNotification: vi.fn(),
  sendPushoverNotification: vi.fn()
}));

vi.mock('./notificationSenders/smsSender', () => ({
  sendSmsNotification: vi.fn()
}));

import { processAlertNotifications, cancelAlertEscalations, createNotificationWorker } from './notificationDispatcher';
import * as dbModule from '../db';

function makeAlert(overrides: Record<string, unknown> = {}) {
  return {
    id: 'alert-1',
    ruleId: null,
    deviceId: 'device-1',
    orgId: 'org-1',
    configPolicyId: null,
    configItemName: null,
    monitorId: null,
    status: 'active',
    severity: 'high',
    title: 'CPU High',
    message: 'CPU usage above threshold',
    context: null,
    triggeredAt: new Date('2026-09-11T00:00:00.000Z'),
    acknowledgedAt: null,
    acknowledgedBy: null,
    resolvedAt: null,
    resolvedBy: null,
    resolutionNote: null,
    suppressedUntil: null,
    dismissedAt: null,
    dismissedBy: null,
    createdAt: new Date('2026-09-10T00:00:00.000Z'),
    ...overrides
  };
}

/** queue.add calls minus the per-occurrence alert.escalated jobs (#10565). */
const deliveryAddCalls = () => queueAddMock.mock.calls.filter(([name]) => name !== 'escalation-event');
const eventAddCalls = () => queueAddMock.mock.calls.filter(([name]) => name === 'escalation-event');

function makeJobStub(id: string, state: string = 'waiting') {
  return { id, getState: vi.fn().mockResolvedValue(state), retry: vi.fn().mockResolvedValue(undefined) };
}

const NOW = new Date('2026-09-11T00:00:00.000Z');
afterEach(() => { vi.useRealTimers(); });

beforeEach(() => {
  // Escalation delays count from now; a frozen clock keeps them exact.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  selectQueue.length = 0;
  queueDelayedMock.mockReset().mockResolvedValue([]);
  channelEligibilityMock.mockReset().mockResolvedValue(
    ['aaaaaaaa-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000013', 'aaaaaaaa-0000-4000-8000-000000000014']
      .map(id => ({ id, orgId: 'org-1', partnerId: null, enabled: true })),
  );
  queueAddBulkMock.mockReset().mockImplementation(async (jobs: unknown[]) =>
    jobs.map((_, i) => makeJobStub(`bulk-job-${i}`))
  );
  queueAddMock.mockReset().mockImplementation(async () => makeJobStub('job-1'));
  sendInAppNotificationMock.mockReset().mockResolvedValue({ success: true, notificationCount: 1 });
  webhookTotalAttemptsMock.mockReset().mockReturnValue(3);
});

const ORG_LOOKUP = [{ partnerId: null }];
const DEFAULT_ROW = {
  id: 'default-row', orgId: 'org-1', partnerId: null, name: 'Everything else', priority: 1000000,
  conditions: {}, channelIds: ['aaaaaaaa-0000-4000-8000-000000000014'], enabled: true, escalationPolicyId: null, isDefault: true,
};

describe('processAlertNotifications monitor delivery (#5290, on resolveDelivery since W05b)', () => {
  it.each([true, false])('passes the subject to the in-app sender (workload=%s)', async (workload) => {
    selectQueue.push([makeAlert({ deviceId: workload ? null : 'device-1', ownerKind: workload ? 'backup_workload' : 'device', ownerRef: workload ? 'workload-1' : null, monitorId: 'monitor-1' })]);
    if (!workload) selectQueue.push([{ id: 'device-1', orgId: 'org-1', displayName: 'Server-1' }]);
    if (workload) selectQueue.push([{ id: 'workload-1', orgId: 'org-1', dataSources: ['m365_mail'], customerName: 'Example customer', provider: 'cove', portalShowProviderName: false }]);
    selectQueue.push(ORG_LOOKUP, ORG_LOOKUP, [{ kind: 'cpu', deliveryMode: 'none', deliveryChannelIds: [], escalationPolicyId: null }]);
    await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(sendInAppNotificationMock).toHaveBeenCalledWith(expect.objectContaining({ subjectName: workload ? 'Microsoft 365 mail backup · Example customer' : 'Server-1', ownerKind: workload ? 'backup_workload' : 'device', deviceName: workload ? undefined : 'Server-1' }));
  });

  it("routes a rule-less monitor alert to the monitor's own channels and schedules its escalation policy", async () => {
    selectQueue.push(
      [makeAlert({ ruleId: null, configPolicyId: null, monitorId: 'monitor-1' })], // 1 alert
      [{ id: 'device-1', displayName: 'Server-1' }], // 2 device
      ORG_LOOKUP, // 4 org (dispatcher)
      ORG_LOOKUP, // 5 org (resolver)
      [{ kind: 'cpu', deliveryMode: 'channels', deliveryChannelIds: ['aaaaaaaa-0000-4000-8000-000000000011'], escalationPolicyId: 'ep1' }], // 6 monitor
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000011' }], // 8 validChannels (baseline)
      [{ id: 'ep1', orgId: 'org-1', partnerId: null, steps: [{ delayMinutes: 5, channelIds: ['aaaaaaaa-0000-4000-8000-000000000011'] }] }], // 9 escalation policy
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000011' }] // 9 validChannels (escalation)
    );
    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(result.queued).toBe(1);
    const bulkJobs = queueAddBulkMock.mock.calls[0]![0] as Array<{ data: { channelId: string } }>;
    expect(bulkJobs.map((j) => j.data.channelId)).toEqual(['aaaaaaaa-0000-4000-8000-000000000011']);
    expect(deliveryAddCalls()).toHaveLength(1);
    expect(deliveryAddCalls()[0]![1]).toEqual({ type: 'send', alertId: 'alert-1', channelId: 'aaaaaaaa-0000-4000-8000-000000000011', escalationStep: 1, dueAt: new Date(NOW.getTime() + 300000).toISOString() });
    expect(eventAddCalls()).toHaveLength(1);
  });

  it('delivery_mode none is inbox only: no channel send, no routing lookup, no escalation', async () => {
    selectQueue.push(
      [makeAlert({ ruleId: null, configPolicyId: null, monitorId: 'monitor-1' })],
      [{ id: 'device-1', displayName: 'Server-1' }],
      ORG_LOOKUP, ORG_LOOKUP,
      [{ kind: 'cpu', deliveryMode: 'none', deliveryChannelIds: [], escalationPolicyId: 'ep1' }],
      // Poison: consumed only on a regression (routing rows, validChannels).
      [DEFAULT_ROW],
      [{ id: 'should-not-be-used' }]
    );
    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(result.queued).toBe(0);
    expect(result.inAppSent).toBe(true);
    expect(queueAddBulkMock).not.toHaveBeenCalled();
    expect(queueAddMock).not.toHaveBeenCalled(); // 'none' drops the monitor's escalation too
    expect(selectQueue).toHaveLength(2);
  });

  it('delivery_mode inherit resolves through routing rows and ends at the Everything else row', async () => {
    selectQueue.push(
      [makeAlert({ ruleId: null, configPolicyId: null, monitorId: 'monitor-1' })],
      [{ id: 'device-1', displayName: 'Server-1' }],
      ORG_LOOKUP, ORG_LOOKUP,
      [{ kind: 'cpu', deliveryMode: 'inherit', deliveryChannelIds: [], escalationPolicyId: null }],
      [DEFAULT_ROW], // 7 routing rows: only the default row
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000014' }] // 8 validChannels
    );
    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(result.queued).toBe(1);
    const bulkJobs = queueAddBulkMock.mock.calls[0]![0] as Array<{ data: { channelId: string } }>;
    expect(bulkJobs.map((j) => j.data.channelId)).toEqual(['aaaaaaaa-0000-4000-8000-000000000014']);
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it('inherit with no routing rows and no Everything else row is inbox only — the all-channels fallback is gone', async () => {
    selectQueue.push(
      [makeAlert({ ruleId: null, configPolicyId: null, monitorId: 'monitor-1' })],
      [{ id: 'device-1', displayName: 'Server-1' }],
      ORG_LOOKUP, ORG_LOOKUP,
      [{ kind: 'cpu', deliveryMode: 'inherit', deliveryChannelIds: [], escalationPolicyId: null }],
      [], // routing rows
      [{ id: 'should-not-be-used' }] // poison: the old fallback query
    );
    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(result.queued).toBe(0);
    expect(queueAddBulkMock).not.toHaveBeenCalled();
    expect(selectQueue).toHaveLength(1);
  });

  it('inherit + monitor escalation policy schedules escalation even when delivery is inbox only', async () => {
    selectQueue.push(
      [makeAlert({ ruleId: null, configPolicyId: null, monitorId: 'monitor-1' })],
      [{ id: 'device-1', displayName: 'Server-1' }],
      ORG_LOOKUP, ORG_LOOKUP,
      [{ kind: 'cpu', deliveryMode: 'inherit', deliveryChannelIds: [], escalationPolicyId: 'ep1' }],
      [], // routing rows → source 'none'
      [{ id: 'ep1', orgId: 'org-1', partnerId: null, steps: [{ delayMinutes: 5, channelIds: ['aaaaaaaa-0000-4000-8000-000000000011'] }] }], // escalation policy
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000011' }] // validChannels (escalation)
    );
    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(result.queued).toBe(0);
    expect(queueAddBulkMock).not.toHaveBeenCalled();
    expect(deliveryAddCalls()).toHaveLength(1);
    expect(eventAddCalls()).toHaveLength(1);
  });

  it('an alert with both ruleId and monitorId resolves from the MONITOR, not the compiled rule\'s overrideSettings', async () => {
    selectQueue.push(
      [makeAlert({ ruleId: 'rule-1', monitorId: 'monitor-1' })],
      [{ id: 'device-1', displayName: 'Server-1' }],
      ORG_LOOKUP, ORG_LOOKUP,
      [{ kind: 'cpu', deliveryMode: 'channels', deliveryChannelIds: ['aaaaaaaa-0000-4000-8000-000000000011'], escalationPolicyId: null }],
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000011' }]
    );
    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(result.queued).toBe(1);
    const bulkJobs = queueAddBulkMock.mock.calls[0]![0] as Array<{ data: { channelId: string } }>;
    expect(bulkJobs.map((j) => j.data.channelId)).toEqual(['aaaaaaaa-0000-4000-8000-000000000011']);
  });

  it('a rule-only alert recovers its compiled monitor identity', async () => {
    selectQueue.push(
      [makeAlert({ ruleId: 'rule-1', monitorId: null })],
      [{ id: 'device-1', displayName: 'Server-1' }],
      [{ managedByMonitorId: 'monitor-1' }],
      ORG_LOOKUP, ORG_LOOKUP,
      [{ kind: 'cpu', deliveryMode: 'channels', deliveryChannelIds: ['aaaaaaaa-0000-4000-8000-000000000011'], escalationPolicyId: null }],
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000011' }]
    );
    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(result.queued).toBe(1);
    const bulkJobs = queueAddBulkMock.mock.calls[0]![0] as Array<{ data: { channelId: string } }>;
    expect(bulkJobs.map((j) => j.data.channelId)).toEqual(['aaaaaaaa-0000-4000-8000-000000000011']);
  });

  it('an unmanaged rule uses current routing instead of its old overrides', async () => {
    selectQueue.push(
      [makeAlert({ ruleId: 'rule-1', monitorId: null })],
      [{ id: 'device-1', displayName: 'Server-1' }],
      [{ overrideSettings: { notificationChannelIds: ['aaaaaaaa-0000-4000-8000-000000000013'] }, managedByMonitorId: null }],
      ORG_LOOKUP, ORG_LOOKUP,
      [DEFAULT_ROW],
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000014' }] // Current routing channels
    );
    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(result.queued).toBe(1);
    expect(queueAddMock).not.toHaveBeenCalled();
    expect(selectQueue).toHaveLength(0);
    expect(queueAddBulkMock.mock.calls[0]![0][0].data.channelId).toBe('aaaaaaaa-0000-4000-8000-000000000014');
  });

  it('inherit escalation survives filtering all disabled baseline channels', async () => {
    channelEligibilityMock.mockResolvedValueOnce([{ id: 'aaaaaaaa-0000-4000-8000-000000000014', orgId: 'org-1', partnerId: null, enabled: false }]);
    selectQueue.push(
      [makeAlert({ ruleId: null, configPolicyId: null, monitorId: 'monitor-1' })],
      [{ id: 'device-1', displayName: 'Server-1' }], ORG_LOOKUP, ORG_LOOKUP,
      [{ kind: 'cpu', deliveryMode: 'inherit', deliveryChannelIds: [], escalationPolicyId: 'ep1' }],
      [DEFAULT_ROW],
      [{ id: 'ep1', orgId: 'org-1', partnerId: null, steps: [{ delayMinutes: 5, channelIds: ['aaaaaaaa-0000-4000-8000-000000000011'] }] }],
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000011' }],
    );
    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(result.queued).toBe(0);
    expect(queueAddBulkMock).not.toHaveBeenCalled();
    expect(deliveryAddCalls()).toHaveLength(1);
    expect(eventAddCalls()).toHaveLength(1);
  });
});

it('cancels channel and user repetitions but leaves baseline jobs alone', async () => {
  const jobs = [
    { type: 'send', alertId: 'alert-1', channelId: 'c', escalationStep: 11 },
    { type: 'escalation-user', alertId: 'alert-1', userId: 'u', escalationStep: 21 },
    { type: 'send', alertId: 'alert-1', channelId: 'c' },
    { type: 'escalation-event', alertId: 'alert-1', escalationStep: 11, escalationPolicyId: 'ep1' },
    { type: 'escalation-event', alertId: 'alert-2', escalationStep: 11, escalationPolicyId: 'ep1' },
  ].map(data => ({ data, remove: vi.fn(async () => {}) }));
  queueDelayedMock.mockResolvedValue(jobs);
  expect(await cancelAlertEscalations('alert-1')).toBe(3);
  expect(jobs[2]!.remove).not.toHaveBeenCalled();
  expect(jobs[3]!.remove).toHaveBeenCalledTimes(1);
  expect(jobs[4]!.remove).not.toHaveBeenCalled();
});

const REVIEW_CHANNEL = 'aaaaaaaa-0000-4000-8000-000000000011';
const REVIEW_STEP = { delayMinutes: 5, channelIds: [REVIEW_CHANNEL] };
function queueReviewPolicy(steps: unknown) {
  selectQueue.push(
    [makeAlert({ monitorId: 'monitor-1' })], [{ id: 'device-1' }], ORG_LOOKUP, ORG_LOOKUP,
    [{ kind: 'cpu', deliveryMode: 'channels', deliveryChannelIds: [REVIEW_CHANNEL], escalationPolicyId: 'ep1' }],
    [{ id: REVIEW_CHANNEL }], [{ id: 'ep1', steps }], [{ id: REVIEW_CHANNEL }],
  );
}
describe('legacy escalation policy recovery (F1)', () => {
  it.each([
    ['empty', []],
    ['no targets', [{ delayMinutes: 5, channelIds: [] }]],
    ['zero delay', [{ ...REVIEW_STEP, delayMinutes: 0 }]],
    ['extra key', [{ ...REVIEW_STEP, obsolete: true }]],
    ['eleven steps', Array.from({ length: 11 }, () => REVIEW_STEP)],
  ])('keeps baseline delivery for %s', async (_name, steps) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    queueReviewPolicy(steps);
    try {
      await expect(processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' })).resolves.toMatchObject({ queued: 1 });
      expect(queueAddBulkMock).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toEqual(expect.stringContaining('alert-1'));
      expect(warn.mock.calls[0]![0]).toEqual(expect.stringContaining('ep1'));
      expect(warn.mock.calls[0]![0]).toContain('first issue=');
      expect(deliveryAddCalls()).toHaveLength(_name === 'eleven steps' ? 10 : 0);
      expect(eventAddCalls()).toHaveLength(_name === 'eleven steps' ? 10 : 0);
    } finally { warn.mockRestore(); }
  });
  it('salvages mixed steps with original occurrence ids', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    queueReviewPolicy([{ delayMinutes: 0 }, { ...REVIEW_STEP, renotify: { everyMinutes: 5, maxTimes: 1 } }]);
    try {
      await expect(processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' })).resolves.toMatchObject({ queued: 1 });
      expect(deliveryAddCalls().map(call => call[1].escalationStep)).toEqual([2, 12]);
      expect(deliveryAddCalls().map(call => call[2].jobId)).toEqual([
        `escalation-alert-1-step2-${REVIEW_CHANNEL}`, `escalation-alert-1-step12-${REVIEW_CHANNEL}`,
      ]);
      expect(eventAddCalls().map(call => call[2].jobId)).toEqual(['escalation-alert-1-step2-event', 'escalation-alert-1-step12-event']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain('dropped indexes=[0]');
    } finally { warn.mockRestore(); }
  });
});

describe('dispatch destination diagnostics', () => {
  it.each([false, true])('warns once for disabled routing destinations, allSkipped=%s (F2)', async allSkipped => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const disabledId = DEFAULT_ROW.channelIds[0]!;
    channelEligibilityMock.mockResolvedValueOnce([
      { id: REVIEW_CHANNEL, orgId: 'org-1', partnerId: null, enabled: true },
      { id: disabledId, orgId: 'org-1', partnerId: null, enabled: false },
    ]);
    selectQueue.push([makeAlert()], [{ id: 'device-1' }], ORG_LOOKUP, ORG_LOOKUP,
      [{ ...DEFAULT_ROW, isDefault: false, channelIds: allSkipped ? [disabledId] : [REVIEW_CHANNEL, disabledId] }]);
    if (!allSkipped) selectQueue.push([{ id: REVIEW_CHANNEL }]);
    try {
      expect(await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' })).toMatchObject({ queued: allSkipped ? 0 : 1, inAppSent: true });
      expect(warn).toHaveBeenCalledTimes(1);
      const line = warn.mock.calls[0]![0];
      for (const value of ['alert-1', 'org-1', 'routing_rule', 'default-row', 'Everything else', disabledId, 'disabled']) expect(line).toContain(value);
      expect(queueAddBulkMock).toHaveBeenCalledTimes(allSkipped ? 0 : 1);
    } finally { warn.mockRestore(); }
  });
  it('drops a destination missing transport options and logs inbox only (F4)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    selectQueue.push([makeAlert()], [{ id: 'device-1' }], ORG_LOOKUP, ORG_LOOKUP, [DEFAULT_ROW], []);
    try {
      expect(await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' })).toMatchObject({ queued: 0, inAppSent: true });
      expect(queueAddBulkMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(DEFAULT_ROW.channelIds[0]!));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('alert-1'));
      expect(log).toHaveBeenCalledWith(expect.stringContaining('alert alert-1 resolved to inbox only'));
    } finally { warn.mockRestore(); log.mockRestore(); }
  });
});


it('enqueues channel and user occurrences as one-shot jobs without domain repeat data', async () => {
  const userId = 'aaaaaaaa-0000-4000-8000-000000000021';
  queueReviewPolicy([{ ...REVIEW_STEP, userIds: [userId], renotify: { everyMinutes: 10, maxTimes: 2 } }]);
  selectQueue.push(ORG_LOOKUP, [{ id: userId, name: 'Alex' }]);
  await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
  expect(deliveryAddCalls()).toHaveLength(6);
  expect(deliveryAddCalls().map(([name]) => name)).toEqual([
    'send', 'escalation-user', 'send', 'escalation-user', 'send', 'escalation-user',
  ]);
  expect(deliveryAddCalls().map(([, , options]) => options.delay)).toEqual([
    300000, 300000, 900000, 900000, 1500000, 1500000,
  ]);
  for (const [name, data, options] of deliveryAddCalls()) {
    expect(options).not.toHaveProperty('repeat');
    expect(data).not.toHaveProperty('repeat');
    expect(data).not.toHaveProperty('renotify');
    expect(data).toEqual({
      type: name, alertId: 'alert-1', escalationStep: expect.any(Number), dueAt: new Date(NOW.getTime() + (options.delay as number)).toISOString(),
      ...(name === 'send' ? { channelId: REVIEW_CHANNEL } : { userId }),
    });
  }
});

// #10565: one alert.escalated job per escalation OCCURRENCE, enqueued beside the
// occurrence's channel/user jobs with the same delay and a stable job id, so a
// step that pages three channels and two users still publishes ONE event.
describe('alert.escalated scheduling (#10565)', () => {
  it('enqueues one escalation-event job per occurrence, not per channel or user', async () => {
    const userId = 'aaaaaaaa-0000-4000-8000-000000000021';
    const second = 'aaaaaaaa-0000-4000-8000-000000000012';
    selectQueue.push(
      [makeAlert({ monitorId: 'monitor-1' })], [{ id: 'device-1' }], ORG_LOOKUP, ORG_LOOKUP,
      [{ kind: 'cpu', deliveryMode: 'channels', deliveryChannelIds: [REVIEW_CHANNEL], escalationPolicyId: 'ep1' }],
      [{ id: REVIEW_CHANNEL }],
      [{ id: 'ep1', steps: [{ delayMinutes: 5, channelIds: [REVIEW_CHANNEL, second], userIds: [userId], renotify: { everyMinutes: 10, maxTimes: 1 } }] }],
      [{ id: REVIEW_CHANNEL }, { id: second }],
      ORG_LOOKUP, [{ id: userId, name: 'Alex' }],
    );
    await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(deliveryAddCalls()).toHaveLength(6); // 2 occurrences x (2 channels + 1 user)
    expect(eventAddCalls()).toEqual([
      ['escalation-event', { type: 'escalation-event', alertId: 'alert-1', escalationStep: 1, escalationPolicyId: 'ep1', dueAt: new Date(NOW.getTime() + 300000).toISOString(), nextDueAt: new Date(NOW.getTime() + 900000).toISOString(),
        channelIds: [REVIEW_CHANNEL, second], userIds: [userId] },
        expect.objectContaining({ delay: 300000, jobId: 'escalation-alert-1-step1-event' })],
      ['escalation-event', { type: 'escalation-event', alertId: 'alert-1', escalationStep: 11, escalationPolicyId: 'ep1', dueAt: new Date(NOW.getTime() + 900000).toISOString(), nextDueAt: null,
        channelIds: [REVIEW_CHANNEL, second], userIds: [userId] },
        expect.objectContaining({ delay: 900000, jobId: 'escalation-alert-1-step11-event' })],
    ]);
  });

  it('enqueues no event for an occurrence none of whose targets survived validation', async () => {
    queueReviewPolicy([REVIEW_STEP]);
    selectQueue.pop(); // the escalation validChannels read: the policy's only channel is gone
    selectQueue.push([]);
    await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
    expect(deliveryAddCalls()).toHaveLength(0);
    expect(eventAddCalls()).toHaveLength(0);
  });
});

describe('alert.escalated delivery path (#10565)', () => {
  const eventJob = { type: 'escalation-event', alertId: 'alert-1', escalationStep: 1, escalationPolicyId: 'ep1' };

  it('the worker dispatches escalation-event to the publisher inside system DB access', async () => {
    createNotificationWorker();
    vi.mocked(dbModule.withSystemDbAccessContext).mockClear();
    publishEventMock.mockClear().mockResolvedValue('evt');
    selectQueue.push([{ id: 'alert-1', orgId: 'org-1', ruleId: null, deviceId: 'device-1', status: 'active' }]);
    await workerProcessorRef.current!({ name: 'escalation-event', data: eventJob });
    // The read with the publish, and then the note that the step has fired.
    expect(dbModule.withSystemDbAccessContext).toHaveBeenCalledTimes(2);
    expect(vi.mocked(dbModule.withSystemDbAccessContext).mock.invocationCallOrder[1])
      .toBeGreaterThan(publishEventMock.mock.invocationCallOrder[0]!);
    expect(publishEventMock).toHaveBeenCalledTimes(1);
    expect(publishEventMock.mock.calls[0]![0]).toBe('alert.escalated');
  });

  it('the worker propagates a publish failure so BullMQ retries the job', async () => {
    createNotificationWorker();
    publishEventMock.mockClear().mockRejectedValueOnce(new Error('redis down'));
    selectQueue.push([{ id: 'alert-1', orgId: 'org-1', ruleId: null, deviceId: 'device-1', status: 'active' }]);
    await expect(workerProcessorRef.current!({ name: 'escalation-event', data: eventJob })).rejects.toThrow('redis down');
  });

  it('a failed event enqueue does not stop later occurrences from scheduling their sends', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    queueReviewPolicy([{ ...REVIEW_STEP, renotify: { everyMinutes: 10, maxTimes: 1 } }]);
    queueAddMock.mockImplementation(async (name: string) => {
      if (name === 'escalation-event') throw new Error('redis blip');
      return makeJobStub('job-1');
    });
    try {
      await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });
      expect(deliveryAddCalls().map(([, data]) => data.escalationStep)).toEqual([1, 11]);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('alert.escalated for alert alert-1 step 1'), expect.any(Error));
    } finally { error.mockRestore(); }
  });
});
