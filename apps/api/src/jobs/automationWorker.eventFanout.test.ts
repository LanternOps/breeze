/**
 * queueEventTriggers — dual-ownership event fan-out wiring (#2133).
 *
 * A partner-wide automation (org_id NULL, partner_id set) must be matched
 * when a device event fires in ANY member org of the owning partner. The
 * real SQL shape is proven against Postgres in
 * automationsPartnerRls.integration.test.ts; these mocked tests pin the
 * wiring — the event-org partner lookup and the trigger-event enqueue.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
// Whether the policy still applies is checked against Postgres (policyRemediationRunSweep.integration.test.ts).
vi.mock('./policyRemediationRunSweep', () => ({ closeRemediationOutOfReach: vi.fn(async () => false) }));
// #5221 B2 — no automation here has a conversion: today's admission path.
vi.mock('../services/flows/conversion/claims', async () =>
  (await import('../__tests__/helpers/noConversionClaims')).noConversionClaims());

const { queueAddMock, workerCapture } = vi.hoisted(() => ({
  queueAddMock: vi.fn(),
  workerCapture: { processor: null as null | ((job: unknown) => Promise<unknown>) },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = queueAddMock;
    getJob = async () => null;
    getRepeatableJobs = async () => [];
    removeRepeatableByKey = async () => undefined;
    close = async () => undefined;
  },
  Worker: class {
    constructor(_queue: string, processor: (job: unknown) => Promise<unknown>) {
      workerCapture.processor = processor;
    }
    on() { /* noop */ }
    close = async () => undefined;
  },
}));

vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({})),
  isRedisAvailable: vi.fn(() => true),
  getRedis: vi.fn(() => null),
}));

// The age of a run is checked against Postgres (automationRunRecovery.integration.test.ts).
vi.mock('./automationRunSweep', () => ({
  closeAutomationRunComingTooLate: vi.fn(async () => false),
  sweepUnfinishedAutomationRuns: vi.fn(async () => ({ requeued: 0, closed: 0 })),
}));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
  },
}));

vi.mock('../db/schema', () => ({
  automations: { id: 'id', orgId: 'orgId', partnerId: 'partnerId', enabled: 'enabled' },
  configPolicyAutomations: { id: 'id', enabled: 'enabled' },
  automationRuns: { id: 'runs.id', automationId: 'runs.automationId', configPolicyId: 'runs.configPolicyId', occurrenceKey: 'runs.occurrenceKey', triggeredBy: 'runs.triggeredBy', targetDeviceIds: 'runs.targetDeviceIds' },
  devices: { id: 'id', orgId: 'orgId', siteId: 'siteId' },
  deviceGroupMemberships: { deviceId: 'deviceId', groupId: 'groupId' },
  organizations: { id: 'id', partnerId: 'partnerId' },
}));

vi.mock('../services/automationRuntime', () => ({
  createAutomationRunRecord: vi.fn(),
  executeAutomationRun: vi.fn(),
  executeConfigPolicyAutomationRun: vi.fn(),
  recordConfigPolicyAutomationRun: vi.fn(async () => ({ runId: '55555555-5555-4555-8555-555555555555', reused: false })),
  formatScheduleTriggerKey: vi.fn(() => '202601011000'),
  isCronDue: vi.fn(() => false),
  // Pass-through: queueEventTriggers only reads trigger.type / eventType / filter.
  normalizeAutomationTrigger: vi.fn((trigger) => trigger),
}));

vi.mock('../services/featureConfigResolver', () => ({
  scanScheduledAutomations: vi.fn(async () => []),
  resolveAutomationsForDevice: vi.fn(async () => []),
  // The config-policy run re-checks each device still resolves to the policy.
  resolveAutomationsForDevicesWithPolicy: async (ids: string[]) =>
    (await import('../__tests__/helpers/automationWinnersMock')).resolveAutomationsForDevicesWithPolicy(ids),
  resolveAutomationsForDeviceWithPolicy: vi.fn(async () => ({
    configPolicyId: '44444444-4444-4444-8444-444444444444',
    automations: [{ id: '33333333-3333-4333-8333-333333333333' }],
  })),
  resolveMaintenanceConfigForDevice: vi.fn(async () => null),
  isInMaintenanceWindow: vi.fn(() => ({ active: false, suppressAutomations: false })),
}));

// The execute stage's run claim is proven against Postgres
// (configPolicyInheritanceAutomation.integration.test.ts); here it succeeds.
vi.mock('../services/configPolicyAutomationTriggerReads', async () =>
  (await import('../services/__testutils__/automationWorkerModules')).legacyTriggerReadsModule());
vi.mock('../services/automationQuietPeriod', async () =>
  (await import('../services/__testutils__/automationWorkerModules')).quietPeriodOffModule());
vi.mock('../services/maintenanceWindowBatch', () => ({ checkDeviceMaintenanceWindows: vi.fn(async () => new Map()) }));
vi.mock('../services/automationRunExecutionClaim', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/automationRunExecutionClaim')>()),
  claimConfigPolicyRunExecution: vi.fn(async () => true),
  closeUnexecutedConfigPolicyRun: vi.fn(async () => true),
  leaveOutRunDevicesInMaintenance: vi.fn(async () => new Set()),
}));

vi.mock('./workerObservability', () => ({
  attachWorkerObservability: vi.fn(),
}));

import * as dbModule from '../db';
import { db } from '../db';
import { executeAutomationRun, executeConfigPolicyAutomationRun } from '../services/automationRuntime';
import { createAutomationWorker, queueEventTriggers } from './automationWorker';
import { claimAutomationDevices, countTriggerOutcome, takeAutomationEventRunSlot } from '../services/automationQuietPeriod';
import { recordConfigPolicyAutomationRun } from '../services/automationRuntime';
import { resolveAutomationsForDeviceWithPolicy } from '../services/featureConfigResolver';
import type { BreezeEvent } from '../services/eventBus';

const PARTNER_WIDE_AUTOMATION = {
  id: 'auto-pw',
  orgId: null,
  partnerId: 'partner-1',
  enabled: true,
  trigger: { type: 'event', eventType: 'device.offline' },
};

function offlineEvent(orgId: string): BreezeEvent<Record<string, unknown>> {
  return {
    id: 'evt-1',
    type: 'device.offline',
    orgId,
    source: 'test',
    priority: 'normal',
    payload: {},
    metadata: { timestamp: '2026-07-02T00:00:00.000Z' },
  } as BreezeEvent<Record<string, unknown>>;
}

// #3828 wave-6-3 task 3 — the dossier correction: the ticket-outbox
// publisher (Task 2) is the first thing that ever calls publishEvent for a
// ticket lifecycle event, so this is the FIRST time automation-worker's
// wildcard '*' subscription can see one at all. There is no special-case
// exclusion for ticket.* anywhere in queueEventTriggers — an automation
// reaches it exactly like any other event type, by explicitly configuring
// trigger.eventType to match. These two tests pin that: silent by default,
// reachable only by opt-in.
function ticketCreatedEvent(orgId: string): BreezeEvent<Record<string, unknown>> {
  return {
    id: 'evt-ticket-1',
    type: 'ticket.created',
    orgId,
    source: 'ticket-outbox-publisher',
    priority: 'normal',
    payload: { ticketId: 'ticket-1' },
    metadata: { timestamp: '2026-08-28T00:00:00.000Z' },
  } as BreezeEvent<Record<string, unknown>>;
}

/** db.select().from().where().limit() → rows (the event-org partner lookup). */
function mockOrgLookupOnce(rows: unknown[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows),
      }),
    }),
  } as never);
}

/** db.select().from().where() → rows (the automation candidates query). */
function mockCandidatesOnce(rows: unknown[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(rows),
    }),
  } as never);
}

beforeEach(() => {
  vi.mocked(db.select).mockReset();
  queueAddMock.mockReset().mockResolvedValue({ id: 'job-1' });
});

describe('queueEventTriggers — partner-wide fan-out wiring (#2133)', () => {
  it('resolves the event org partner and enqueues a trigger-event job for a matching partner-wide automation', async () => {
    mockOrgLookupOnce([{ partnerId: 'partner-1' }]);
    mockCandidatesOnce([PARTNER_WIDE_AUTOMATION]);

    await queueEventTriggers(offlineEvent('org-member-1'));

    expect(queueAddMock).toHaveBeenCalledWith(
      'trigger-event',
      expect.objectContaining({
        type: 'trigger-event',
        automationId: 'auto-pw',
        eventType: 'device.offline',
        eventOrgId: 'org-member-1',
      }),
      expect.objectContaining({ jobId: 'automation-event-auto-pw-evt-1' }),
    );
  });

  it('does not enqueue when the candidate trigger does not match the event type', async () => {
    mockOrgLookupOnce([{ partnerId: 'partner-1' }]);
    mockCandidatesOnce([
      { ...PARTNER_WIDE_AUTOMATION, trigger: { type: 'event', eventType: 'device.online' } },
    ]);

    await queueEventTriggers(offlineEvent('org-member-1'));

    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it('still works for an event org without a partner (org-owned candidates only)', async () => {
    mockOrgLookupOnce([]);
    mockCandidatesOnce([
      { id: 'auto-org', orgId: 'org-1', partnerId: null, enabled: true, trigger: { type: 'event', eventType: 'device.offline' } },
    ]);

    await queueEventTriggers(offlineEvent('org-1'));

    expect(queueAddMock).toHaveBeenCalledWith(
      'trigger-event',
      expect.objectContaining({ automationId: 'auto-org' }),
      expect.anything(),
    );
  });
});

describe('queueEventTriggers — ticket events reach automations ONLY when explicitly subscribed (#3828 wave-6-3 task 3)', () => {
  it('does not enqueue an automation configured for a different event type', async () => {
    mockOrgLookupOnce([{ partnerId: 'partner-1' }]);
    // Configured for device.offline, same fixture the rest of this file uses.
    mockCandidatesOnce([PARTNER_WIDE_AUTOMATION]);

    await queueEventTriggers(ticketCreatedEvent('org-member-1'));

    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it('enqueues an automation that explicitly configured trigger.eventType = ticket.created', async () => {
    mockOrgLookupOnce([{ partnerId: 'partner-1' }]);
    mockCandidatesOnce([
      { ...PARTNER_WIDE_AUTOMATION, id: 'auto-ticket', trigger: { type: 'event', eventType: 'ticket.created' } },
    ]);

    await queueEventTriggers(ticketCreatedEvent('org-member-1'));

    expect(queueAddMock).toHaveBeenCalledWith(
      'trigger-event',
      expect.objectContaining({
        type: 'trigger-event',
        automationId: 'auto-ticket',
        eventType: 'ticket.created',
      }),
      expect.anything(),
    );
  });
});

describe('queueEventTriggers — the event run limit of a policy automation counts per organization (#14905)', () => {
  const release = vi.fn(async () => {});

  beforeEach(() => {
    release.mockClear();
    vi.mocked(takeAutomationEventRunSlot).mockReset().mockResolvedValue(true);
    vi.mocked(countTriggerOutcome).mockClear();
    vi.mocked(recordConfigPolicyAutomationRun).mockClear();
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValueOnce({
      configPolicyId: 'policy-pw',
      deviceOrgId: 'org-of-the-device',
      automations: [{
        id: 'cpa-1', itemKey: 'item-1', enabled: true, retiredAt: null, quietPeriodMinutes: 60,
        triggerType: 'event', eventType: 'device.offline', cronExpression: null, timezone: null,
      }],
    } as never);
    mockOrgLookupOnce([{ partnerId: 'partner-1' }]);
    mockCandidatesOnce([]);
  });

  /** The device is newly claimed, or this delivery already held it. */
  function claimOnce(held: string[]) {
    vi.mocked(claimAutomationDevices).mockResolvedValueOnce({ allowed: ['dev-1'], held, covered: [], release });
  }
  // The event names the organization the device was in when it was published.
  const event = () => ({ ...offlineEvent('org-of-the-event'), payload: { deviceId: 'dev-1' } });

  it('takes the slot of the organization the device is in now, not of the one the event names', async () => {
    claimOnce([]);
    await queueEventTriggers(event());

    expect(vi.mocked(takeAutomationEventRunSlot).mock.calls).toEqual([['policy-pw', 'item-1', 'org-of-the-device']]);
    expect(recordConfigPolicyAutomationRun).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('a refused slot gives the claim back, counts the event as dropped and records no run', async () => {
    claimOnce([]);
    vi.mocked(takeAutomationEventRunSlot).mockResolvedValueOnce(false);
    await queueEventTriggers(event());

    expect(release).toHaveBeenCalledTimes(1);
    expect(vi.mocked(countTriggerOutcome).mock.calls).toEqual([[expect.any(String), 'dropped']]);
    expect(recordConfigPolicyAutomationRun).not.toHaveBeenCalled();
  });

  it('an event covered by the quiet period takes no slot', async () => {
    vi.mocked(claimAutomationDevices).mockResolvedValueOnce({
      allowed: [], held: [], covered: [{ deviceId: 'dev-1', runId: 'run-0' }], release,
    });
    await queueEventTriggers(event());

    expect(takeAutomationEventRunSlot).not.toHaveBeenCalled();
    expect(vi.mocked(countTriggerOutcome).mock.calls).toEqual([[expect.any(String), 'covered']]);
  });

  it('a delivery that already holds the device takes no second slot', async () => {
    claimOnce(['dev-1']);
    await queueEventTriggers(event());

    expect(takeAutomationEventRunSlot).not.toHaveBeenCalled();
    expect(recordConfigPolicyAutomationRun).toHaveBeenCalledTimes(1);
  });
});

describe('automation execution DB context ownership', () => {
  beforeEach(() => {
    workerCapture.processor = null;
    vi.mocked(dbModule.runOutsideDbContext).mockClear();
    vi.mocked(dbModule.withSystemDbAccessContext).mockClear();
    vi.mocked(executeAutomationRun).mockReset().mockResolvedValue({
      status: 'running', devicesSucceeded: 0, devicesFailed: 0,
    });
    vi.mocked(executeConfigPolicyAutomationRun).mockReset().mockResolvedValue({
      runId: 'run-2', status: 'running', devicesSucceeded: 0, devicesFailed: 0,
    });
  });

  it.each([
    [{
      name: 'execute-run',
      data: {
        type: 'execute-run',
        runId: '11111111-1111-4111-8111-111111111111',
        targetDeviceIds: ['22222222-2222-4222-8222-222222222222'],
      },
    }, 0],
    [{
      name: 'execute-config-policy-run',
      data: {
        type: 'execute-config-policy-run',
        configPolicyAutomationId: '33333333-3333-4333-8333-333333333333',
        // Required since #5080: without it the handler short-circuits on the
        // missing-policy guard BEFORE reaching executeConfigPolicyAutomationRun,
        // and this test would stay green while testing nothing about its subject.
        configPolicyId: '44444444-4444-4444-8444-444444444444',
        runId: '55555555-5555-4555-8555-555555555555',
      },
      // The automation, the run row, the devices that still resolve to it, their maintenance windows.
    }, 4],
  ])('runs %s outside the worker-wide system transaction', async (job, expectedShortSystemContexts) => {
    if ('configPolicyAutomationId' in job.data) {
      const limited = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }) }),
      }) as never;
      vi.mocked(db.select)
        .mockReturnValueOnce(limited([{ id: job.data.configPolicyAutomationId, enabled: true, retiredAt: null }]))
        .mockReturnValueOnce(limited([{
          id: job.data.runId,
          automationId: null,
          configPolicyId: job.data.configPolicyId,
          occurrenceKey: `${job.data.configPolicyAutomationId}:schedule:202609260200`,
          triggeredBy: 'schedule:202609260200',
          targetDeviceIds: ['22222222-2222-4222-8222-222222222222'],
          itemRowId: job.data.configPolicyAutomationId,
        }]));
    }
    createAutomationWorker();
    expect(workerCapture.processor).not.toBeNull();
    await workerCapture.processor!(job);

    expect(dbModule.runOutsideDbContext).toHaveBeenCalledTimes(1);
    expect(dbModule.withSystemDbAccessContext).toHaveBeenCalledTimes(expectedShortSystemContexts);
  });

  it('executes the recorded run: devices, trigger label and occurrence come from the run row, not the job (#3189)', async () => {
    const data = {
      type: 'execute-config-policy-run',
      configPolicyAutomationId: '33333333-3333-4333-8333-333333333333',
      configPolicyId: '44444444-4444-4444-8444-444444444444',
      runId: '55555555-5555-4555-8555-555555555555',
      targetDeviceIds: ['66666666-6666-4666-8666-666666666666'],
      triggeredBy: 'manual',
    };
    const row = {
      id: data.runId,
      automationId: null,
      configPolicyId: data.configPolicyId,
      occurrenceKey: '33333333-3333-4333-8333-333333333333:schedule:202609260200',
      triggeredBy: 'schedule:202609260200',
      targetDeviceIds: ['22222222-2222-4222-8222-222222222222'],
      itemRowId: data.configPolicyAutomationId,
      triggerKind: 'schedule',
      triggerKey: '77777777-7777-4777-8777-777777777777',
    };
    const limited = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }) }),
    }) as never;
    vi.mocked(db.select)
      .mockReturnValueOnce(limited([{ id: data.configPolicyAutomationId, enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(limited([row]));
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue({
      configPolicyId: data.configPolicyId,
      automations: [{ id: data.configPolicyAutomationId } as never],
    } as never);
    createAutomationWorker();
    await workerCapture.processor!({ name: 'execute-config-policy-run', data });

    expect(executeConfigPolicyAutomationRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: data.configPolicyAutomationId }),
      data.configPolicyId,
      row.targetDeviceIds,
      row.triggeredBy,
      { occurrenceKey: row.occurrenceKey, trigger: { kind: 'schedule', key: row.triggerKey } },
    );
  });
});
