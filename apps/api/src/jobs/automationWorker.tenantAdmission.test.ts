import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// No automation here has a conversion: today's admission path.
vi.mock('../services/flows/conversion/claims', async () =>
  (await import('../__tests__/helpers/noConversionClaims')).noConversionClaims());

/**
 * Scheduled and event-triggered automations of an organization or partner
 * that is not active are skipped: no run record, no action, no event, no
 * enqueue, and the occurrence is never run later. Driven through the real
 * run-creation function; only the queue and the database are replaced. Tenant
 * statuses come from the unit-test fixture, decided by the real rule.
 */

const { CP_RUN_ID } = vi.hoisted(() => ({ CP_RUN_ID: '33333333-3333-4333-8333-333333333333' }));

const { addMock, getJobMock, selectMock, transactionMock, publishEventMock, rows, systemTx } = vi.hoisted(() => ({
  addMock: vi.fn(),
  getJobMock: vi.fn(),
  selectMock: vi.fn(),
  transactionMock: vi.fn(),
  publishEventMock: vi.fn(),
  /** Rows for the successive `db.select()` reads, in order. */
  rows: [] as unknown[][],
  /** Each system transaction the worker opened, and whether its body threw (so it rolled back). */
  systemTx: [] as Array<{ threw: boolean }>,
}));

vi.mock('bullmq', () => ({
  Queue: class {
    getJob = getJobMock;
    add = addMock;
    close = vi.fn();
    getRepeatableJobs = vi.fn(async () => []);
    removeRepeatableByKey = vi.fn(async () => undefined);
  },
  Worker: class {
    close = vi.fn();
    on = vi.fn();
  },
  Job: class {},
}));

function chain(): Record<string, unknown> {
  const result = () => Promise.resolve(rows.shift() ?? []);
  const c: Record<string, unknown> = {};
  for (const step of ['from', 'where', 'innerJoin', 'leftJoin', 'orderBy']) c[step] = () => c;
  c.limit = result;
  c.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => result().then(resolve, reject);
  return c;
}

vi.mock('../db', () => ({
  db: {
    select: selectMock,
    selectDistinct: selectMock,
    transaction: transactionMock,
    update: vi.fn(() => ({ set: () => ({ where: () => ({ returning: async () => [{ id: 'episode-1' }] }) }) })),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  runOutsideDbAccess: vi.fn((fn: () => unknown) => fn()),
  withDbTransaction: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn()),
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system' })),
  hasDbAccessContext: vi.fn(() => false),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    const record = { threw: false };
    systemTx.push(record);
    try {
      return await fn();
    } catch (err) {
      record.threw = true;
      throw err;
    }
  }),
}));

vi.mock('../services/eventBus', () => ({
  publishEvent: publishEventMock,
  getEventBus: vi.fn(() => ({ subscribe: vi.fn() })),
}));

vi.mock('../services/automationRuntime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/automationRuntime')>()),
  checkAutomationTargetsWithinSiteScope: vi.fn(),
  executeAutomationRun: vi.fn(),
  executeConfigPolicyAutomationRun: vi.fn(),
  recordConfigPolicyAutomationRun: vi.fn(async () => ({ runId: CP_RUN_ID, reused: false })),
  isCronDue: vi.fn(() => true),
}));

// The execute stage claims the recorded run before it runs it.
vi.mock('../services/configPolicyAutomationTriggerReads', async () =>
  (await import('../services/__testutils__/automationWorkerModules')).legacyTriggerReadsModule());
vi.mock('../services/automationQuietPeriod', async () =>
  (await import('../services/__testutils__/automationWorkerModules')).quietPeriodOffModule());
vi.mock('../services/automationRunExecutionClaim', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/automationRunExecutionClaim')>()),
  claimConfigPolicyRunExecution: vi.fn(async () => true),
  closeUnexecutedConfigPolicyRun: vi.fn(async () => true),
  leaveOutRunDevicesInMaintenance: vi.fn(async () => new Set()),
}));
vi.mock('../services/maintenanceWindowBatch', () => ({ checkDeviceMaintenanceWindows: vi.fn(async () => new Map()) }));

vi.mock('../services/featureConfigResolver', () => ({
  scanScheduledAutomations: vi.fn(async () => []),
  resolveAutomationsForDevice: vi.fn(async () => []),
  resolveAutomationsForDeviceWithPolicy: vi.fn(async () => null),
  resolveAutomationsForDevicesWithPolicy: async (ids: string[]) =>
    (await import('../__tests__/helpers/automationWinnersMock')).resolveAutomationsForDevicesWithPolicy(ids),
  resolveMaintenanceConfigForDevice: vi.fn(async () => null),
  isInMaintenanceWindow: vi.fn(() => ({ active: false, suppressAutomations: false })),
}));

vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => null),
  getRedisConnection: vi.fn(() => ({})),
  isRedisAvailable: vi.fn(() => true),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

vi.mock('../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/permissions')>()),
  getUserPermissions: vi.fn(async () => null),
}));

vi.mock('../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/auditEvents')>()),
  writeAuditEvent: vi.fn(),
}));

vi.mock('../services/monitors/episodeService', () => ({ recordEpisodeResponse: vi.fn() }));

import {
  automationTenantReadError,
  tenantOrgByDevice,
  tenantStatusByOrg,
  tenantStatusByPartner,
} from '../__tests__/tenantWorkFixture';
import {
  checkAutomationTargetsWithinSiteScope,
  executeConfigPolicyAutomationRun,
  recordConfigPolicyAutomationRun,
} from '../services/automationRuntime';
import { writeAuditEvent } from '../services/auditEvents';
import { getUserPermissions } from '../services/permissions';
import {
  resolveAutomationsForDeviceWithPolicy,
  resolveMaintenanceConfigForDevice,
} from '../services/featureConfigResolver';
import { AutomationTenantInactiveError } from '../services/tenantWorkEligibility';
import { claimAutomationDevices } from '../services/automationQuietPeriod';
import { __testOnly, queueEventTriggers, shutdownAutomationWorker } from './automationWorker';
import { automationQueueJobDataSchema } from './queueSchemas';

const ORG_SCHEDULE = {
  id: 'auto-sched',
  orgId: 'org-1',
  partnerId: null,
  name: 'Nightly',
  enabled: true,
  managedByAgentId: null,
  managedByMonitorId: null,
  createdBy: null,
  trigger: { type: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC' },
  conditions: null,
  actions: [{ type: 'execute_command', command: 'echo hi' }],
  onFailure: 'stop',
  notificationTargets: null,
};

const PARTNER_EVENT = {
  ...ORG_SCHEDULE,
  id: 'auto-event',
  orgId: null,
  partnerId: 'partner-1',
  trigger: { type: 'event', eventType: 'device.offline' },
};

function scheduleJob(slotKey: string) {
  return { type: 'trigger-schedule' as const, automationId: ORG_SCHEDULE.id, slotKey, scanAt: '2026-12-08T02:00:00.000Z' };
}

/** Reads of an active organization-owned run: target devices, then the two reference reads. */
function queueActiveRunReads() {
  rows.push([{ id: 'dev-1' }], [], [{ partnerId: 'partner-1' }]);
}

function executeRunJobs() {
  return addMock.mock.calls.filter((call) => call[0] === 'execute-run');
}

const NOT_ACTIVE = [
  { label: 'organization suspended', row: { orgStatus: 'suspended' } },
  { label: 'organization churned', row: { orgStatus: 'churned' } },
  { label: 'organization offboarding', row: { orgStatus: 'offboarding' } },
  { label: 'partner pending', row: { partnerStatus: 'pending' } },
  { label: 'partner suspended', row: { partnerStatus: 'suspended' } },
  { label: 'partner churned', row: { partnerStatus: 'churned' } },
  { label: 'organization soft-deleted', row: { orgDeleted: true } },
];

beforeEach(async () => {
  // The schedule jobs below are for the 02:00 slot; a scheduled trigger is
  // admitted only within its slot's window, so the clock sits in it.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-08T02:00:30.000Z'));
  vi.clearAllMocks();
  rows.length = 0;
  systemTx.length = 0;
  selectMock.mockImplementation(chain);
  transactionMock.mockImplementation(async () => ({ run: { id: 'run-new', status: 'running' }, reused: false }));
  getJobMock.mockResolvedValue(null);
  addMock.mockResolvedValue({ id: 'job-1' });
  publishEventMock.mockResolvedValue(undefined);
  await shutdownAutomationWorker();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a scheduled automation of a tenant that is not active', () => {
  it.each(NOT_ACTIVE)('is skipped when $label: no run record, no action, no event, no enqueue', async ({ row }) => {
    tenantStatusByOrg.set('org-1', row);
    rows.push([ORG_SCHEDULE], [] /* no earlier run for this occurrence */);

    const result = await __testOnly.processTriggerSchedule(scheduleJob('202612080200'));

    expect(result).toEqual({ skipped: 'tenant_inactive' });
    expect(transactionMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'active', row: { orgStatus: 'active' } },
    { label: 'on trial', row: { orgStatus: 'trial' } },
  ])('runs as before when the organization is $label', async ({ row }) => {
    tenantStatusByOrg.set('org-1', row);
    rows.push([ORG_SCHEDULE]);
    queueActiveRunReads();

    const result = await __testOnly.processTriggerSchedule(scheduleJob('202612080200'));

    expect(result).toEqual({ runId: 'run-new' });
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(publishEventMock).toHaveBeenCalledWith('automation.started', 'org-1', expect.anything(), 'automation-runtime');
    expect(executeRunJobs()).toHaveLength(1);
  });

  it('after the tenant is active again, the next occurrence runs once and the skipped one is not caught up', async () => {
    // An hourly schedule, the real due rule and a controlled clock: 02:00 is
    // skipped while suspended, 03:00 runs after reactivation.
    const { isCronDue } = await import('../services/automationRuntime');
    const realCron = await vi.importActual<typeof import('../services/cronDue')>('../services/cronDue');
    vi.mocked(isCronDue).mockImplementation(realCron.isCronDue);
    const HOURLY = { ...ORG_SCHEDULE, trigger: { type: 'schedule', cronExpression: '0 * * * *', timezone: 'UTC' } };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
      vi.setSystemTime(new Date('2026-12-08T02:00:05.000Z'));
      rows.push([HOURLY], []);
      await __testOnly.processScanSchedules(new Date().toISOString());
      const skippedSlot = addMock.mock.calls.filter((call) => call[0] === 'trigger-schedule');
      expect(skippedSlot.map((call) => call[1].slotKey)).toEqual(['202612080200']);
      rows.length = 0;
      rows.push([HOURLY], [] /* no earlier run for this occurrence */);
      expect(await __testOnly.processTriggerSchedule(skippedSlot[0]![1])).toEqual({ skipped: 'tenant_inactive' });

      tenantStatusByOrg.delete('org-1');
      const runJobs: unknown[] = [];
      for (const scanAt of ['2026-12-08T02:30:05.000Z', '2026-12-08T03:00:05.000Z', '2026-12-08T03:01:05.000Z']) {
        addMock.mockClear();
        rows.length = 0;
        rows.push([HOURLY], []);
        vi.setSystemTime(new Date(scanAt));
        await __testOnly.processScanSchedules(scanAt);
        const enqueued = addMock.mock.calls.filter((call) => call[0] === 'trigger-schedule');
        // Only the occurrence due at that minute, never the skipped one.
        expect(enqueued.map((call) => call[1].slotKey)).toEqual(scanAt.startsWith('2026-12-08T03:00') ? ['202612080300'] : []);
        for (const call of enqueued) {
          expect(call[2]).toMatchObject({ jobId: `automation-schedule-${HOURLY.id}-202612080300` });
          // Each occurrence job is tried once: no retry option.
          expect(call[2]).not.toHaveProperty('attempts');
          rows.length = 0;
          rows.push([HOURLY]);
          queueActiveRunReads();
          expect(await __testOnly.processTriggerSchedule(call[1])).toEqual({ runId: 'run-new' });
        }
        runJobs.push(...executeRunJobs());
      }

      // One run, for the 03:00 occurrence only.
      expect(transactionMock).toHaveBeenCalledTimes(1);
      expect(runJobs).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.mocked(isCronDue).mockImplementation(() => true);
    }
  });

  it('a replayed occurrence that already has a run is queued again with that run\'s own devices only', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    // The automation, the occurrence's earlier run, then the devices that run recorded.
    rows.push([ORG_SCHEDULE], [{ id: 'run-first', status: 'running' }], [{ deviceId: 'dev-recorded' }]);

    const result = await __testOnly.processTriggerSchedule(scheduleJob('202612080200'));

    expect(result).toEqual({ runId: 'run-first' });
    expect(transactionMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
    // The job data has exactly the base's fields: no field beyond them.
    expect(executeRunJobs()).toEqual([[
      'execute-run',
      { type: 'execute-run', runId: 'run-first', targetDeviceIds: ['dev-recorded'] },
      expect.anything(),
    ]]);
  });

  it('a replayed occurrence whose run recorded no device closes it failed; its job is a no-op', async () => {
    const { db } = await import('../db');
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    // The run, then its action rows and its device rows: none.
    rows.push([ORG_SCHEDULE], [{ id: 'run-first', status: 'running', logs: [] }], [], []);

    const result = await __testOnly.processTriggerSchedule(scheduleJob('202612080200'));

    expect(result).toEqual({ runId: 'run-first' });
    // The run and its unfinished device rows, closed together.
    expect(db.update).toHaveBeenCalledTimes(2);
    expect(transactionMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(executeRunJobs()).toEqual([[
      'execute-run',
      { type: 'execute-run', runId: 'run-first', targetDeviceIds: [] },
      expect.anything(),
    ]]);
  });

  it('the execute-run job data takes no field beyond the base\'s', () => {
    const base = { type: 'execute-run', runId: 'run-first', targetDeviceIds: ['dev-recorded'] };
    expect(automationQueueJobDataSchema.safeParse(base).success).toBe(true);
    expect(automationQueueJobDataSchema.safeParse({ ...base, targetsFrozen: true }).success).toBe(false);
  });

  it('a failed tenant read: no run, no enqueue; the job rejects once rather than retrying', async () => {
    automationTenantReadError.current = new Error('tenant read failed');
    rows.push([ORG_SCHEDULE]);

    await expect(__testOnly.processTriggerSchedule(scheduleJob('202612080200'))).rejects.toThrow('tenant read failed');

    expect(transactionMock).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
    // The admission transaction rolled back.
    expect(systemTx).toEqual([{ threw: true }]);
  });
});

describe('the owner check comes first in the scheduled and event admissions', () => {
  // Created by a user restricted to some sites, so an admission of an active
  // tenant loads the creator's permissions, works out the targets against the
  // site ceiling and writes an audit entry for the devices it drops.
  const SITE_BOUND_SCHEDULE = { ...ORG_SCHEDULE, createdBy: 'user-1' };
  const SITE_BOUND_EVENT = {
    ...ORG_SCHEDULE,
    id: 'auto-event-org',
    createdBy: 'user-1',
    trigger: { type: 'event', eventType: 'device.offline' },
  };

  /** The admission's steps, in the order they happened. */
  function recordSteps(): string[] {
    const steps: string[] = [];
    vi.mocked(getUserPermissions).mockImplementation(async () => {
      steps.push('permissions');
      return { allowedSiteIds: ['site-1'] } as never;
    });
    vi.mocked(checkAutomationTargetsWithinSiteScope).mockImplementation(async () => {
      steps.push('targets');
      return {
        ok: false,
        unbounded: false,
        targetDeviceIds: ['dev-1', 'dev-2'],
        outOfScopeDeviceIds: ['dev-2'],
        targetDiagnostics: { warnings: [], problems: [] },
      } as never;
    });
    vi.mocked(writeAuditEvent).mockImplementation(() => {
      steps.push('audit');
    });
    transactionMock.mockImplementation(async () => {
      steps.push('run');
      return { run: { id: 'run-new', status: 'running' }, reused: false };
    });
    return steps;
  }

  it.each(NOT_ACTIVE)('a schedule of a tenant that is $label loads no permissions, works out no target and writes no audit entry', async ({ row }) => {
    tenantStatusByOrg.set('org-1', row);
    const steps = recordSteps();
    rows.push([SITE_BOUND_SCHEDULE], [] /* no earlier run for this occurrence */);

    const result = await __testOnly.processTriggerSchedule(scheduleJob('202612080200'));

    expect(result).toEqual({ skipped: 'tenant_inactive' });
    expect(steps).toEqual([]);
    expect(getUserPermissions).not.toHaveBeenCalled();
    expect(checkAutomationTargetsWithinSiteScope).not.toHaveBeenCalled();
    expect(writeAuditEvent).not.toHaveBeenCalled();
    // The automation, then the occurrence's earlier run: no other read.
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it('a schedule of an active tenant keeps its order and its audit entry', async () => {
    const steps = recordSteps();
    rows.push([SITE_BOUND_SCHEDULE], [], [{ partnerId: 'partner-1' }]);

    const result = await __testOnly.processTriggerSchedule(scheduleJob('202612080200'));

    expect(result).toEqual({ runId: 'run-new' });
    expect(steps).toEqual(['permissions', 'targets', 'audit', 'run']);
    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(writeAuditEvent).toHaveBeenCalledWith(expect.anything(), {
      orgId: 'org-1',
      action: 'automation.schedule_run_targets_dropped_outside_site_ceiling',
      resourceType: 'automation',
      resourceId: SITE_BOUND_SCHEDULE.id,
      result: 'success',
      actorType: 'system',
      details: { droppedDeviceIds: ['dev-2'], slotKey: '202612080200' },
    });
  });

  it('an event of a tenant that is not active reads neither the device nor the permissions', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    const steps = recordSteps();
    rows.push([SITE_BOUND_EVENT], [] /* no earlier run for this occurrence */);

    const result = await __testOnly.processTriggerEvent({
      type: 'trigger-event',
      automationId: SITE_BOUND_EVENT.id,
      eventType: 'device.offline',
      eventId: '11111111-1111-4111-8111-111111111111',
      eventOrgId: 'org-1',
      eventPayload: { deviceId: 'dev-1' },
      eventTimestamp: '2026-12-08T02:00:00.000Z',
    });

    expect(result).toEqual({ skipped: 'tenant_inactive' });
    expect(steps).toEqual([]);
    expect(getUserPermissions).not.toHaveBeenCalled();
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it('a replayed event occurrence of a tenant that is not active still gets its run back', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    recordSteps();
    rows.push([SITE_BOUND_EVENT], [{ id: 'run-first', status: 'running' }], [{ deviceId: 'dev-1' }]);

    const result = await __testOnly.processTriggerEvent({
      type: 'trigger-event',
      automationId: SITE_BOUND_EVENT.id,
      eventType: 'device.offline',
      eventId: '11111111-1111-4111-8111-111111111111',
      eventOrgId: 'org-1',
      eventPayload: { deviceId: 'dev-1' },
      eventTimestamp: '2026-12-08T02:00:00.000Z',
    });

    expect(result).toEqual({ runId: 'run-first' });
    expect(getUserPermissions).not.toHaveBeenCalled();
    expect(executeRunJobs()).toEqual([[
      'execute-run',
      { type: 'execute-run', runId: 'run-first', targetDeviceIds: ['dev-1'] },
      expect.anything(),
    ]]);
  });
});

describe('a replayed event occurrence keeps its trigger context', () => {
  it('a managed automation\'s replayed alert occurrence of a tenant that is not active is queued with its trigger context', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    const MANAGED_EVENT = {
      ...ORG_SCHEDULE,
      id: 'auto-managed',
      managedByAgentId: 'agent-1',
      trigger: { type: 'event', eventType: 'alert.triggered' },
    };
    // The occurrence's run, with the trigger context its first admission
    // recorded from the alert row. The replay payload names a different
    // severity and rule: the job carries the row's, never the payload's.
    const recordedContext = {
      alertId: 'alert-1',
      eventId: '22222222-2222-4222-8222-222222222222',
      severity: 'high',
      ruleId: 'rule-1',
    };
    rows.push(
      [MANAGED_EVENT],
      [{ id: 'run-first', status: 'running', triggerContext: recordedContext }],
      [{ deviceId: 'dev-1' }],
      [{ deviceId: 'dev-1' }],
    );

    const result = await __testOnly.processTriggerEvent({
      type: 'trigger-event',
      automationId: MANAGED_EVENT.id,
      eventType: 'alert.triggered',
      eventId: '22222222-2222-4222-8222-222222222222',
      eventOrgId: 'org-1',
      eventPayload: { deviceId: 'dev-1', alertId: 'alert-1', severity: 'critical', ruleId: 'rule-forged' },
      eventTimestamp: '2026-12-08T02:00:00.000Z',
    });

    expect(result).toEqual({ runId: 'run-first' });
    expect(executeRunJobs()).toEqual([[
      'execute-run',
      {
        type: 'execute-run',
        runId: 'run-first',
        targetDeviceIds: ['dev-1'],
        triggerContext: {
          alertId: 'alert-1',
          eventId: '22222222-2222-4222-8222-222222222222',
          severity: 'high',
          ruleId: 'rule-1',
        },
      },
      expect.anything(),
    ]]);
  });
});

describe('an event-triggered automation of a tenant that is not active', () => {
  function offlineEvent(orgId: string, payload: Record<string, unknown> = {}) {
    return {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'device.offline',
      orgId,
      source: 'test',
      priority: 'normal',
      payload,
      metadata: { timestamp: '2026-12-08T02:00:00.000Z' },
    } as never;
  }

  it.each(NOT_ACTIVE)('is not fanned out when the event\'s organization is $label', async ({ row }) => {
    tenantStatusByOrg.set('org-1', row);
    rows.push([{ partnerId: 'partner-1', type: 'customer' }], [PARTNER_EVENT], []);
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue({
      configPolicyId: 'cp-1',
      automations: [{ id: 'cpa-1', enabled: true, retiredAt: null, triggerType: 'event', eventType: 'device.offline' }],
    } as never);

    await queueEventTriggers(offlineEvent('org-1', { deviceId: 'dev-1' }));

    expect(addMock).not.toHaveBeenCalled();
  });

  it('is fanned out as before for an organization on trial', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'trial' });
    rows.push([{ partnerId: 'partner-1', type: 'customer' }], [PARTNER_EVENT], []);

    await queueEventTriggers(offlineEvent('org-1'));

    expect(addMock.mock.calls.filter((call) => call[0] === 'trigger-event')).toHaveLength(1);
  });

  it('is fanned out as before for an active organization', async () => {
    rows.push([{ partnerId: 'partner-1', type: 'customer' }], [PARTNER_EVENT], []);

    await queueEventTriggers(offlineEvent('org-1'));

    expect(addMock.mock.calls.filter((call) => call[0] === 'trigger-event')).toHaveLength(1);
  });

  it('a queued event job admitted after the owner stopped being active creates no run', async () => {
    tenantStatusByPartner.set('partner-1', { partnerStatus: 'suspended' });
    rows.push([PARTNER_EVENT], [] /* no earlier run */);

    const result = await __testOnly.processTriggerEvent({
      type: 'trigger-event',
      automationId: PARTNER_EVENT.id,
      eventType: 'device.offline',
      eventId: '11111111-1111-4111-8111-111111111111',
      eventOrgId: 'org-1',
      eventPayload: {},
      eventTimestamp: '2026-12-08T02:00:00.000Z',
    });

    expect(result).toEqual({ skipped: 'tenant_inactive' });
    expect(transactionMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('a partner-wide automation bound to a device of an organization that is not active creates no run', async () => {
    tenantOrgByDevice.set('dev-1', 'org-1');
    tenantStatusByOrg.set('org-1', { orgStatus: 'churned' });
    rows.push(
      [PARTNER_EVENT],
      [{ id: 'dev-1', orgId: 'org-1', partnerId: 'partner-1', siteId: 'site-1' }],  // the event device
      [{ id: 'org-1' }],                                                             // target: owner orgs
      [{ id: 'dev-1' }],                                                             // target: devices
      [],                                                                            // no earlier run
    );

    const result = await __testOnly.processTriggerEvent({
      type: 'trigger-event',
      automationId: PARTNER_EVENT.id,
      eventType: 'device.offline',
      eventId: '11111111-1111-4111-8111-111111111111',
      eventOrgId: 'org-1',
      eventPayload: { deviceId: 'dev-1' },
      eventTimestamp: '2026-12-08T02:00:00.000Z',
    });

    expect(result).toEqual({ skipped: 'tenant_inactive' });
    expect(transactionMock).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('a monitor response for a tenant that is not active is skipped and its episode admission rolls back', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    const monitorAutomation = {
      ...ORG_SCHEDULE,
      id: 'auto-mon',
      managedByMonitorId: 'mon-1',
      trigger: { type: 'event', eventType: 'alert.triggered' },
    };
    rows.push([monitorAutomation], [] /* no earlier run for this occurrence */);

    const result = await __testOnly.processTriggerEvent({
      type: 'trigger-event',
      automationId: monitorAutomation.id,
      eventType: 'alert.triggered',
      eventId: '11111111-1111-4111-8111-111111111111',
      eventOrgId: 'org-1',
      eventPayload: {
        deviceId: 'dev-1', alertId: 'alert-1', episodeId: 'ep-1', subjectKey: 'disk:C', responsesOwner: true,
      },
      eventTimestamp: '2026-12-08T02:00:00.000Z',
    });

    expect(result).toEqual({ skipped: 'tenant_inactive' });
    expect(transactionMock).not.toHaveBeenCalled();
    // Refused right after the automation was loaded, before the monitor state
    // read or the episode's admission; thrown, so the transaction rolled back.
    expect(selectMock).toHaveBeenCalledTimes(2);
    expect(systemTx[0]).toEqual({ threw: true });
  });
});

describe('a configuration-policy automation of a tenant that is not active', () => {
  const SCHEDULE_JOB = {
    type: 'trigger-config-policy-schedule' as const,
    configPolicyAutomationId: 'cpa-1',
    configPolicyAutomationName: 'Policy automation',
    assignmentTargets: [{ level: 'organization' as const, targetId: 'org-1' }],
    policyId: 'cp-1',
    policyName: 'Policy',
    configPolicyId: 'cp-1',
    slotKey: '202612080200',
    scanAt: '2026-12-08T02:00:00.000Z',
  };
  // Enabled, not retired, and its own schedule due at the slot.
  const CP_ROW = {
    id: 'cpa-1', featureLinkId: 'fl-1', enabled: true, retiredAt: null,
    triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC',
  };
  /** The policy's assignment rows: each target the job names is one. */
  const PARTNER_ASSIGNMENT = [{ level: 'partner', targetId: 'partner-1' }];
  /** The run row the trigger stage recorded, as the execute stage reads it. */
  const RECORDED_RUN = {
    id: CP_RUN_ID, automationId: null, configPolicyId: 'cp-1',
    occurrenceKey: 'cpa-1:schedule:202612080200', triggeredBy: 'schedule:202612080200', targetDeviceIds: ['dev-1'], itemRowId: 'cpa-1',
  };

  it.each(NOT_ACTIVE)('its scheduled occurrence is skipped before any device is read when $label', async ({ row }) => {
    tenantStatusByOrg.set('org-1', row);
    rows.push(
      [CP_ROW],
      [{ orgId: 'org-1', partnerId: null, status: 'active' }],
      [{ id: 'fl-1' }],
    );

    const result = await __testOnly.processTriggerConfigPolicySchedule(SCHEDULE_JOB);

    expect(result).toEqual({ skipped: 'tenant_inactive' });
    expect(resolveMaintenanceConfigForDevice).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('a partner-owned policy dispatches only the devices of active organizations', async () => {
    tenantOrgByDevice.set('dev-a', 'org-a');
    tenantOrgByDevice.set('dev-b', 'org-b');
    tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue({
      configPolicyId: 'cp-1', automations: [{ id: 'cpa-1' }],
    } as never);
    rows.push(
      [CP_ROW],
      [{ orgId: null, partnerId: 'partner-1', status: 'active' }],
      [{ id: 'fl-1' }],
      PARTNER_ASSIGNMENT,
      [{ id: 'dev-a' }, { id: 'dev-b' }],
    );

    const result = await __testOnly.processTriggerConfigPolicySchedule({
      ...SCHEDULE_JOB,
      assignmentTargets: [{ level: 'partner' as const, targetId: 'partner-1' }],
    });

    expect(result).toEqual({ devicesQueued: 1 });
    expect(resolveMaintenanceConfigForDevice).toHaveBeenCalledTimes(1);
    // The run row records only the active organization's device; the job
    // names that row.
    expect(recordConfigPolicyAutomationRun).toHaveBeenCalledWith(expect.objectContaining({ targetDeviceIds: ['dev-a'] }));
    const run = addMock.mock.calls.find((call) => call[0] === 'execute-config-policy-run');
    expect(run?.[1]).toMatchObject({ runId: CP_RUN_ID });
  });

  it('a partner-owned policy dispatches the devices of an organization on trial', async () => {
    tenantOrgByDevice.set('dev-a', 'org-a');
    tenantStatusByOrg.set('org-a', { orgStatus: 'trial' });
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue({
      configPolicyId: 'cp-1', automations: [{ id: 'cpa-1' }],
    } as never);
    rows.push(
      [CP_ROW],
      [{ orgId: null, partnerId: 'partner-1', status: 'active' }],
      [{ id: 'fl-1' }],
      PARTNER_ASSIGNMENT,
      [{ id: 'dev-a' }],
    );

    const result = await __testOnly.processTriggerConfigPolicySchedule({
      ...SCHEDULE_JOB,
      assignmentTargets: [{ level: 'partner' as const, targetId: 'partner-1' }],
    });

    expect(result).toEqual({ devicesQueued: 1 });
    // The run row records only the active organization's device; the job
    // names that row.
    expect(recordConfigPolicyAutomationRun).toHaveBeenCalledWith(expect.objectContaining({ targetDeviceIds: ['dev-a'] }));
    const run = addMock.mock.calls.find((call) => call[0] === 'execute-config-policy-run');
    expect(run?.[1]).toMatchObject({ runId: CP_RUN_ID });
  });

  it('a partner-owned policy whose organizations are all not active dispatches nothing', async () => {
    tenantOrgByDevice.set('dev-b', 'org-b');
    tenantStatusByOrg.set('org-b', { orgStatus: 'churned' });
    rows.push(
      [CP_ROW],
      [{ orgId: null, partnerId: 'partner-1', status: 'active' }],
      [{ id: 'fl-1' }],
      PARTNER_ASSIGNMENT,
      [{ id: 'dev-b' }],
    );

    const result = await __testOnly.processTriggerConfigPolicySchedule({
      ...SCHEDULE_JOB,
      assignmentTargets: [{ level: 'partner' as const, targetId: 'partner-1' }],
    });

    expect(result).toEqual({ skipped: 'tenant_inactive' });
    expect(recordConfigPolicyAutomationRun).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('a policy owner that stops being active while the run is being recorded: the occurrence is skipped, not failed', async () => {
    tenantOrgByDevice.set('dev-a', 'org-a');
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue({
      configPolicyId: 'cp-1', automations: [{ id: 'cpa-1' }],
    } as never);
    vi.mocked(recordConfigPolicyAutomationRun).mockRejectedValueOnce(new AutomationTenantInactiveError('owner_inactive'));
    rows.push(
      [CP_ROW],
      [{ orgId: null, partnerId: 'partner-1', status: 'active' }],
      [{ id: 'fl-1' }],
      PARTNER_ASSIGNMENT,
      [{ id: 'dev-a' }],
    );

    const result = await __testOnly.processTriggerConfigPolicySchedule({
      ...SCHEDULE_JOB,
      assignmentTargets: [{ level: 'partner' as const, targetId: 'partner-1' }],
    });

    expect(recordConfigPolicyAutomationRun).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ skipped: 'tenant_inactive' });
    expect(addMock).not.toHaveBeenCalled();
    // #13838: no run was recorded, so the quiet-period claim is given back.
    const [claim] = await Promise.all(vi.mocked(claimAutomationDevices).mock.results.map((r) => r.value));
    expect(claim.release).toHaveBeenCalledTimes(1);
  });

  it('an event fan-out whose policy owner stops being active while the run is being recorded skips that automation only', async () => {
    rows.push([{ partnerId: 'partner-1', type: 'customer' }], [], []);
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue({
      configPolicyId: 'cp-1',
      automations: [
        { id: 'cpa-1', enabled: true, retiredAt: null, triggerType: 'event', eventType: 'device.offline' },
        { id: 'cpa-2', enabled: true, retiredAt: null, triggerType: 'event', eventType: 'device.offline' },
      ],
    } as never);
    vi.mocked(recordConfigPolicyAutomationRun).mockRejectedValueOnce(new AutomationTenantInactiveError('owner_inactive'));

    await queueEventTriggers({
      id: '11111111-1111-4111-8111-111111111111',
      type: 'device.offline',
      orgId: 'org-1',
      source: 'test',
      priority: 'normal',
      payload: { deviceId: 'dev-1' },
      metadata: { timestamp: '2026-12-08T02:00:00.000Z' },
    } as never);

    expect(recordConfigPolicyAutomationRun).toHaveBeenCalledTimes(2);
    const runs = addMock.mock.calls.filter((call) => call[0] === 'execute-config-policy-run');
    expect(runs.map((call) => call[1].configPolicyAutomationId)).toEqual(['cpa-2']);
    // #13838: the refused automation's quiet-period claim is given back; the other keeps its own.
    const claims = await Promise.all(vi.mocked(claimAutomationDevices).mock.results.map((r) => r.value));
    expect(claims.map((claim) => vi.mocked(claim.release).mock.calls.length)).toEqual([1, 0]);
  });

  const EXECUTE_JOB = {
    type: 'execute-config-policy-run' as const,
    configPolicyAutomationId: 'cpa-1',
    configPolicyId: 'cp-1',
    runId: CP_RUN_ID,
  };

  it('the executor job is skipped, not failed, when the run is refused', async () => {
    rows.push([CP_ROW], [RECORDED_RUN]);
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue({
      configPolicyId: 'cp-1', automations: [{ id: 'cpa-1' }],
    } as never);
    vi.mocked(executeConfigPolicyAutomationRun).mockRejectedValueOnce(new AutomationTenantInactiveError('owner_inactive'));

    const result = await __testOnly.processExecuteConfigPolicyRun(EXECUTE_JOB, 'job-1');

    expect(executeConfigPolicyAutomationRun).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ skipped: 'tenant_inactive' });
  });

  it('the executor job still fails on a failed tenant read', async () => {
    rows.push([CP_ROW], [RECORDED_RUN]);
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue({
      configPolicyId: 'cp-1', automations: [{ id: 'cpa-1' }],
    } as never);
    vi.mocked(executeConfigPolicyAutomationRun).mockRejectedValueOnce(new Error('tenant read failed'));

    await expect(__testOnly.processExecuteConfigPolicyRun(EXECUTE_JOB, 'job-1')).rejects.toThrow('tenant read failed');
  });
});
