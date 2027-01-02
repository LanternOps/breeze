import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Wave 3.5c (#4085) notification-ordering hardening: `cancelAlertEscalations`
 * only removes jobs that are DELAYED at the moment it runs — it is an
 * optimization, not the correctness mechanism. Under queue delivery,
 * `alert.resolved` can process before a retried `alert.triggered` delivery,
 * which would otherwise re-fan-out a baseline send or re-schedule
 * escalations nobody will cancel. These tests cover the durable status
 * guards and stable jobIds in `processAlertNotifications` and
 * `scheduleEscalation`. `processSendNotification`'s own escalation-step
 * guard is covered alongside its other branches in the sibling
 * `notificationDispatcher.test.ts` (same mock harness already lives there).
 */

const { channelEligibilityMock, selectQueue, queueAddBulkMock, queueAddMock, updateSetMock } = vi.hoisted(() => ({
  updateSetMock: vi.fn(),
  channelEligibilityMock: vi.fn(),
  selectQueue: [] as unknown[][],
  queueAddBulkMock: vi.fn(),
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
    }) }) }), update: () => ({ set: (values: unknown) => { updateSetMock(values); return { where: async () => undefined }; } }), select: vi.fn((fields?: Record<string, unknown>) => {
      if (fields && 'enabled' in fields && 'orgId' in fields && 'partnerId' in fields) {
        return { from: () => ({ where: () => channelEligibilityMock() }) };
      }
      return makeSelect();
    }) },
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn())
  };
});

vi.mock('bullmq', () => ({
  Queue: class {
    addBulk = queueAddBulkMock;
    add = queueAddMock;
    getDelayed = async () => [];
  },
  Worker: class {},
  Job: class {}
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

import { processAlertNotifications } from './notificationDispatcher';

function makeAlert(overrides: Record<string, unknown> = {}) {
  return {
    id: 'alert-1',
    ruleId: null,
    deviceId: 'device-1',
    orgId: 'org-1',
    configPolicyId: null,
    configItemName: null,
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

/** A healthy (non-'failed') job stub, shaped like what `queue.add`/`addBulk` resolve to. */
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
  updateSetMock.mockClear();
  channelEligibilityMock.mockReset().mockResolvedValue(
    ['aaaaaaaa-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000013', 'aaaaaaaa-0000-4000-8000-000000000014']
      .map(id => ({ id, orgId: 'org-1', partnerId: null, enabled: true })),
  );
  // Default: healthy jobs, never 'failed' — so the failed-job-recovery
  // getState/retry loop stays a no-op for every test EXCEPT the ones below
  // that explicitly override these mocks to exercise it. Without a default
  // return value here, `queue.addBulk(...)` resolves `undefined` and the
  // retry loop's `.map` throws for every other test in this file.
  queueAddBulkMock.mockReset().mockImplementation(async (jobs: unknown[]) =>
    jobs.map((_, i) => makeJobStub(`bulk-job-${i}`))
  );
  queueAddMock.mockReset().mockImplementation(async () => makeJobStub('job-1'));
  sendInAppNotificationMock.mockReset().mockResolvedValue({ success: true, notificationCount: 1 });
  webhookTotalAttemptsMock.mockReset().mockReturnValue(3);
});

const ORG_LOOKUP = [{ partnerId: null }];
const DEFAULT_ROW_C1 = {
  id: 'default-row', orgId: 'org-1', partnerId: null, name: 'Everything else', priority: 1000000,
  conditions: {}, channelIds: ['aaaaaaaa-0000-4000-8000-000000000013'], enabled: true, escalationPolicyId: null, isDefault: true,
};

describe('processAlertNotifications missing alert row (#10926)', () => {
  it('logs a structured warning instead of returning silently when the alert row is not visible', async () => {
    // No alert row: the job ran before the inserting transaction committed,
    // or the alert was deleted. Either way nothing is sent, and it must show.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-missing' });

      expect(result).toEqual({ queued: 0, inAppSent: false, durationMs: expect.any(Number) });
      expect(sendInAppNotificationMock).not.toHaveBeenCalled();
      expect(queueAddBulkMock).not.toHaveBeenCalled();
      const line = warn.mock.calls.find(([first]) => String(first).includes('process-alert'));
      expect(line, 'a warning naming process-alert').toBeDefined();
      expect(JSON.parse(String(line![1]))).toEqual({ errorId: 'PROCESS_ALERT_ROW_NOT_FOUND', alertId: 'alert-missing' });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('processAlertNotifications status guard (a)', () => {
  it('no-ops (no addBulk, no in-app send lookups) when the loaded alert is resolved', async () => {
    selectQueue.push([makeAlert({ status: 'resolved' })]);

    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });

    expect(result).toEqual({ queued: 0, inAppSent: false, durationMs: expect.any(Number) });
    expect(queueAddBulkMock).not.toHaveBeenCalled();
    expect(queueAddMock).not.toHaveBeenCalled();
    expect(updateSetMock).toHaveBeenCalledExactlyOnceWith({ noticesDueAt: null });
    // A resolved alert must not even attempt the baseline in-app notification.
    expect(sendInAppNotificationMock).not.toHaveBeenCalled();
  });

  it('still fans out the baseline for an acknowledged alert (only escalations are cancelled on ack)', async () => {
    selectQueue.push(
      [makeAlert({ status: 'acknowledged' })], // alert
      [{ id: 'device-1', displayName: 'Server-1' }], // device
      ORG_LOOKUP, ORG_LOOKUP,
      [DEFAULT_ROW_C1],
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000013' }] // validChannels
    );

    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });

    expect(result.queued).toBe(1);
    expect(queueAddBulkMock).toHaveBeenCalledTimes(1);
  });
});

describe('processAlertNotifications status guard (#4123, table-driven)', () => {
  it.each([
    { status: 'resolved', expectSkip: true },
    { status: 'suppressed', expectSkip: true },
    { status: 'dismissed', expectSkip: true },
    { status: 'active', expectSkip: false }
  ])('status=$status → skip baseline fan-out: $expectSkip', async ({ status, expectSkip }) => {
    if (expectSkip) {
      selectQueue.push([makeAlert({ status })]);
    } else {
      selectQueue.push(
        [makeAlert({ status })], // alert
        [{ id: 'device-1', displayName: 'Server-1' }], // device
        ORG_LOOKUP, ORG_LOOKUP,
        [DEFAULT_ROW_C1],
        [{ id: 'aaaaaaaa-0000-4000-8000-000000000013' }] // validChannels
      );
    }

    const result = await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });

    if (expectSkip) {
      expect(result).toEqual({ queued: 0, inAppSent: false, durationMs: expect.any(Number) });
      expect(sendInAppNotificationMock).not.toHaveBeenCalled();
      expect(queueAddBulkMock).not.toHaveBeenCalled();
      // The pass keeps the mark of a snoozed alert.
      if (status === 'suppressed') expect(updateSetMock).not.toHaveBeenCalled();
      else expect(updateSetMock).toHaveBeenCalledExactlyOnceWith({ noticesDueAt: null });
    } else {
      expect(result.queued).toBe(1);
      expect(sendInAppNotificationMock).toHaveBeenCalledTimes(1);
      expect(queueAddBulkMock).toHaveBeenCalledTimes(1);
    }
  });
});

describe('processAlertNotifications baseline send jobId (c)', () => {
  it('enqueues baseline sends with a stable jobId so a retried process-alert cannot duplicate the fan-out', async () => {
    selectQueue.push(
      [makeAlert({ status: 'active' })], // alert
      [{ id: 'device-1', displayName: 'Server-1' }], // device
      ORG_LOOKUP, ORG_LOOKUP,
      [DEFAULT_ROW_C1],
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000013' }] // validChannels
    );

    await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });

    expect(queueAddBulkMock).toHaveBeenCalledTimes(1);
    const jobs = queueAddBulkMock.mock.calls[0]![0] as Array<{ opts?: { jobId?: string } }>;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.opts?.jobId).toBe('alert-send-alert-1-aaaaaaaa-0000-4000-8000-000000000013-0');
  });

  it('uses configured retries to set durable total attempts on the send job', async () => {
    webhookTotalAttemptsMock.mockReturnValueOnce(1);
    const config = { url: 'https://example.com/hook', retryCount: 0 };
    selectQueue.push(
      [makeAlert({ status: 'active' })],
      [{ id: 'device-1', displayName: 'Server-1' }],
      ORG_LOOKUP, ORG_LOOKUP,
      [DEFAULT_ROW_C1],
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000013', type: 'webhook', config }]
    );

    await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });

    expect(webhookTotalAttemptsMock).toHaveBeenCalledWith(config);
    const jobs = queueAddBulkMock.mock.calls[0]![0] as Array<{ opts: { attempts: number } }>;
    expect(jobs[0]!.opts.attempts).toBe(1);
  });
});

describe('scheduleEscalation job options (carried Task 8 review handoff)', () => {
  it('gives escalation send jobs attempts/backoff/removal options so a transport failure gets retried instead of permanently occupying the jobId', async () => {
    const webhookConfig = { url: 'https://example.com/hook', retryCount: 2 };
    selectQueue.push(
      [makeAlert({ status: 'active', ruleId: 'rule-1' })], // alert
      [{ id: 'device-1', displayName: 'Server-1' }], // device
      [], // No compiled monitor identity.
      ORG_LOOKUP, ORG_LOOKUP,
      [{ ...DEFAULT_ROW_C1, escalationPolicyId: 'policy-1' }],
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000013', type: 'webhook', config: webhookConfig }], // validChannels (baseline)
      [{ id: 'policy-1', orgId: 'org-1', partnerId: null, steps: [{ delayMinutes: 5, channelIds: ['aaaaaaaa-0000-4000-8000-000000000013'] }] }], // escalation policy
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000013', type: 'webhook', config: webhookConfig }] // validChannels (escalation)
    );

    await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });

    // The send, then the occurrence's alert.escalated job (#10565), which gets
    // the same retry/removal shape so a failed publish cannot pin its jobId.
    expect(queueAddMock).toHaveBeenCalledTimes(2);
    expect(queueAddMock.mock.calls[1]).toEqual([
      'escalation-event',
      { type: 'escalation-event', alertId: 'alert-1', escalationStep: 1, escalationPolicyId: 'policy-1', dueAt: expect.any(String), nextDueAt: null,
        channelIds: ['aaaaaaaa-0000-4000-8000-000000000013'], userIds: [] },
      {
        delay: 5 * 60 * 1000,
        jobId: 'escalation-alert-1-step1-event',
        attempts: 3,
        backoff: { type: 'exponential', delay: 30_000 },
        removeOnComplete: true,
        removeOnFail: { age: 3600 },
      },
    ]);
    expect(webhookTotalAttemptsMock).toHaveBeenCalledTimes(2);
    expect(webhookTotalAttemptsMock).toHaveBeenNthCalledWith(1, webhookConfig);
    expect(webhookTotalAttemptsMock).toHaveBeenNthCalledWith(2, webhookConfig);
    const [name, data, opts] = queueAddMock.mock.calls[0]!;
    expect(name).toBe('send');
    expect(data).toEqual({ type: 'send', alertId: 'alert-1', channelId: 'aaaaaaaa-0000-4000-8000-000000000013', escalationStep: 1, dueAt: expect.any(String) });
    expect(opts).toEqual({
      delay: 5 * 60 * 1000,
      jobId: 'escalation-alert-1-step1-aaaaaaaa-0000-4000-8000-000000000013',
      attempts: 3,
      backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: true,
      removeOnFail: { age: 3600 }
    });
  });
});

/**
 * A failed baseline send's job hash occupies `alert-send-<alertId>-<channelId>-0`
 * for its whole `removeOnFail` window (count-bounded here — effectively
 * forever on a quiet fleet). `addBulk` returns the EXISTING (failed) job for
 * that duplicate id WITHOUT enqueuing a fresh one, so a later process-alert
 * retry or a redelivered alert.triggered would otherwise silently return the
 * dead job while `queued: jobs.length` keeps reporting success. Mirrors
 * scenario (d)'s recovery, one level down.
 */
describe('processAlertNotifications baseline send failed-job recovery', () => {
  function queueBaselineFlow() {
    selectQueue.push(
      [makeAlert({ status: 'active' })], // alert
      [{ id: 'device-1', displayName: 'Server-1' }], // device
      ORG_LOOKUP, ORG_LOOKUP,
      [DEFAULT_ROW_C1],
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000013' }] // validChannels
    );
  }

  it('(i) retries a baseline send job that addBulk returned already failed', async () => {
    queueBaselineFlow();
    const job = makeJobStub('bulk-job-1', 'failed');
    queueAddBulkMock.mockResolvedValueOnce([job]);

    await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });

    expect(job.getState).toHaveBeenCalledTimes(1);
    expect(job.retry).toHaveBeenCalledTimes(1);
  });

  it('(ii) does not retry a baseline send job that is not failed', async () => {
    queueBaselineFlow();
    const job = makeJobStub('bulk-job-1', 'waiting');
    queueAddBulkMock.mockResolvedValueOnce([job]);

    await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });

    expect(job.retry).not.toHaveBeenCalled();
  });

  it('(iii) a retry() rejection does not fail the dispatch', async () => {
    queueBaselineFlow();
    const job = {
      id: 'bulk-job-1',
      getState: vi.fn().mockResolvedValue('failed'),
      retry: vi.fn().mockRejectedValue(new Error('job not found'))
    };
    queueAddBulkMock.mockResolvedValueOnce([job]);

    await expect(
      processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' })
    ).resolves.toEqual(expect.objectContaining({ queued: 1 }));
    expect(job.retry).toHaveBeenCalledTimes(1);
  });
});

describe('scheduleEscalation failed-job recovery (same exposure as the baseline sends)', () => {
  function queueEscalationFlow() {
    selectQueue.push(
      [makeAlert({ status: 'active', ruleId: 'rule-1' })], // alert
      [{ id: 'device-1', displayName: 'Server-1' }], // device
      [], // No compiled monitor identity.
      ORG_LOOKUP, ORG_LOOKUP,
      [{ ...DEFAULT_ROW_C1, escalationPolicyId: 'policy-1' }],
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000013' }], // validChannels (baseline)
      [{ id: 'policy-1', orgId: 'org-1', partnerId: null, steps: [{ delayMinutes: 5, channelIds: ['aaaaaaaa-0000-4000-8000-000000000013'] }] }], // escalation policy
      [{ id: 'aaaaaaaa-0000-4000-8000-000000000013' }] // validChannels (escalation)
    );
  }

  it('retries an escalation send job that queue.add returned already failed', async () => {
    queueEscalationFlow();
    const escalationJob = makeJobStub('esc-job-1', 'failed');
    // Baseline sends go through addBulk, not add() — this queue.add() call is
    // solely the one escalation step/channel this flow schedules.
    queueAddMock.mockImplementationOnce(async () => escalationJob);

    await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });

    expect(escalationJob.getState).toHaveBeenCalledTimes(1);
    expect(escalationJob.retry).toHaveBeenCalledTimes(1);
  });

  it('does not retry an escalation send job that is not failed', async () => {
    queueEscalationFlow();
    const escalationJob = makeJobStub('esc-job-1', 'waiting');
    queueAddMock.mockImplementationOnce(async () => escalationJob);

    await processAlertNotifications({ type: 'process-alert', alertId: 'alert-1' });

    expect(escalationJob.retry).not.toHaveBeenCalled();
  });
});
