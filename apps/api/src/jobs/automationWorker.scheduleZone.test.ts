import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// No automation here has a conversion: today's admission path.
vi.mock('../services/flows/conversion/claims', async () =>
  (await import('../__tests__/helpers/noConversionClaims')).noConversionClaims());

/**
 * The schedule scan with stored schedules that cannot be evaluated: a time
 * zone `Intl` does not know, or a trigger with no usable cron expression. Such
 * a schedule is skipped and named once a day. Cron evaluation is the real one.
 */
const { queueAdd } = vi.hoisted(() => ({
  queueAdd: vi.fn(async (_name: string, _data: unknown, opts?: { jobId?: string }) => ({ id: opts?.jobId ?? 'job-1' })),
}));

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  withSystemDbAccessContext: <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock('bullmq', () => ({
  Queue: class {
    add = queueAdd;
    getJob = vi.fn(async () => null);
  },
  Worker: class {},
  Job: class {},
}));
vi.mock('../services/eventBus', () => ({ getEventBus: vi.fn() }));
vi.mock('../services/automationRuntime', async () => ({
  createAutomationRunRecord: vi.fn(),
  executeAutomationRun: vi.fn(),
  executeConfigPolicyAutomationRun: vi.fn(),
  recordConfigPolicyAutomationRun: vi.fn(),
  recordConfigPolicyAutomationRunNotStarted: vi.fn(),
  formatScheduleTriggerKey: vi.fn(() => '2027-03-01T10:00'),
  isCronDue: (await import('../services/cronDue')).isCronDue,
  normalizeAutomationTrigger: vi.fn((trigger: { type: string; cronExpression?: string }) => {
    if (trigger.type === 'schedule' && !trigger.cronExpression) throw new Error('schedule trigger requires cronExpression');
    return trigger;
  }),
}));
vi.mock('../services/featureConfigResolver', () => ({
  scanScheduledAutomations: vi.fn(async () => []),
  resolveAutomationsForDevice: vi.fn(),
  resolveAutomationsForDeviceWithPolicy: vi.fn(),
  resolveAutomationsForDevicesWithPolicy: async (ids: string[]) =>
    (await import('../__tests__/helpers/automationWinnersMock')).resolveAutomationsForDevicesWithPolicy(ids),
  resolveMaintenanceConfigForDevice: vi.fn(),
  isInMaintenanceWindow: vi.fn(),
}));
vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({})),
  isRedisAvailable: vi.fn(() => true),
}));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { db } from '../db';
import { scanScheduledAutomations } from '../services/featureConfigResolver';
import { __testOnly } from './automationWorker';

const { processScanSchedules } = __testOnly;

const HOURLY = '0 * * * *';
const UNKNOWN_ZONE = 'Not/A_Zone';

const automation = (id: string, trigger: Record<string, unknown>) => ({ id, enabled: true, trigger });
const scheduled = (id: string, timezone = 'UTC', cronExpression = HOURLY) =>
  automation(id, { type: 'schedule', cronExpression, timezone });

const policyCandidate = (id: string, timezone = 'UTC') => ({
  automation: { id, name: id, triggerType: 'schedule', cronExpression: HOURLY, timezone },
  trigger: { key: `trigger-${id}`, cron: HOURLY, timezone },
  assignmentLevel: 'organization',
  assignmentTargetId: 'org-1',
  policyId: `policy-of-${id}`,
  policyName: id,
});

function rows(list: unknown[]) {
  const result = Object.assign(Promise.resolve(list), { from: () => result, where: () => result });
  return result;
}

const queued = (name: string, field: string) => queueAdd.mock.calls
  .filter(([jobName]) => jobName === name)
  .map(([, data]) => (data as Record<string, unknown>)[field]);

let day = 1;

describe('the schedule scan and schedules that cannot be evaluated', () => {
  let error: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;
  const logged = () => [...error.mock.calls, ...warn.mock.calls].map((call) => JSON.stringify(call));

  beforeEach(() => {
    // Each test has a day of its own: a schedule is named once a day.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(Date.UTC(2027, 2, day++, 10, 0, 20)) });
    queueAdd.mockClear();
    vi.mocked(db.select).mockReset();
    vi.mocked(scanScheduledAutomations).mockReset().mockResolvedValue([]);
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    error.mockRestore();
    warn.mockRestore();
  });

  const scan = async (automations: unknown[]) => {
    vi.mocked(db.select).mockReturnValueOnce(rows(automations) as never);
    return processScanSchedules(new Date().toISOString());
  };

  it('an automation with an unknown time zone is skipped; the due ones are queued', async () => {
    const result = await scan([scheduled('auto-a'), scheduled('auto-b', UNKNOWN_ZONE), scheduled('auto-c')]);

    expect(queued('trigger-schedule', 'automationId')).toEqual(['auto-a', 'auto-c']);
    expect(result).toEqual({ due: 2 });
  });

  it('a policy automation with an unknown time zone is skipped; the due ones are queued', async () => {
    vi.mocked(scanScheduledAutomations).mockResolvedValue(
      [policyCandidate('cp-a'), policyCandidate('cp-b', UNKNOWN_ZONE), policyCandidate('cp-c')] as never,
    );

    const result = await scan([]);

    expect(queued('trigger-config-policy-schedule', 'configPolicyAutomationId')).toEqual(['cp-a', 'cp-c']);
    expect(result).toEqual({ due: 2 });
  });

  it('due policy automations are queued in the same scan as standalone ones', async () => {
    vi.mocked(scanScheduledAutomations).mockResolvedValue([policyCandidate('cp-a')] as never);

    await scan([scheduled('auto-b', UNKNOWN_ZONE)]);

    expect(queued('trigger-config-policy-schedule', 'configPolicyAutomationId')).toEqual(['cp-a']);
  });

  it('names each skipped schedule once a day by kind and id, without the stored text', async () => {
    const list = [
      scheduled('auto-zone', UNKNOWN_ZONE),
      automation('auto-no-cron', { type: 'schedule', timezone: 'UTC', cron: 'stored-cron-text' }),
      scheduled('auto-never', 'UTC', '99 99 * * *'),
      scheduled('auto-not-due', 'UTC', '30 4 * * *'),
    ];
    vi.mocked(scanScheduledAutomations).mockResolvedValue([policyCandidate('cp-zone', UNKNOWN_ZONE)] as never);

    await scan(list);
    await scan(list);

    const lines = logged();
    expect(lines).toHaveLength(4);
    expect(lines.filter((line) => line.includes('auto-zone') && line.includes('automation'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('auto-no-cron'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('auto-never') && line.includes('invalid_cron'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('cp-zone') && line.includes('config_policy_automation'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain(UNKNOWN_ZONE);
    expect(lines.join('\n')).not.toContain('stored-cron-text');

    vi.setSystemTime(new Date(Date.now() + 24 * 60 * 60 * 1000));
    await scan(list);
    expect(logged()).toHaveLength(8);
    day++;
  });

  it('a trigger of another type is not reported as a schedule', async () => {
    await scan([automation('auto-event', { type: 'event', eventType: 'device.offline' })]);
    expect(logged()).toEqual([]);
  });
});
