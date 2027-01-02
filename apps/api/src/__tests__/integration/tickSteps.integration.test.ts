/**
 * Several regular passes share one tick. What fails in one of them must not keep
 * the ones behind it from running, and the tick still fails or reports it.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

const broken = vi.hoisted(() => ({ at: null as null | 'automations' | 'patching' | 'policies' }));
vi.mock('../../jobs/configPolicyAutomationJobShapes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../jobs/configPolicyAutomationJobShapes')>();
  return {
    ...actual,
    collectDueConfigPolicyScheduleDispatches: (...args: Parameters<typeof actual.collectDueConfigPolicyScheduleDispatches>) => {
      if (broken.at === 'automations') throw new Error('the scan failed');
      return actual.collectDueConfigPolicyScheduleDispatches(...args);
    },
  };
});
vi.mock('../../services/scheduleLookback', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/scheduleLookback')>();
  return {
    ...actual,
    openScheduleScan: async (...args: Parameters<typeof actual.openScheduleScan>) => {
      if (broken.at === 'patching') throw new Error('the scan failed');
      return actual.openScheduleScan(...args);
    },
  };
});
vi.mock('../../services/redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/redis')>();
  return {
    ...actual,
    getBullMQConnection: () => {
      if (broken.at !== 'policies') return actual.getBullMQConnection();
      // Once: the queue of the due policies is the first one the scan opens.
      broken.at = null;
      throw new Error('the scan failed');
    },
  };
});

import { automationRuns, automations, backupConfigs, backupJobs, cisBaselines, cisRemediationActions, patchJobs } from '../../db/schema';
import { __testOnly as automationWorker, shutdownAutomationWorker } from '../../jobs/automationWorker';
import { __testOnly as backupWorker, getBackupQueue } from '../../jobs/backupWorker';
import { __testOnly as cis, shutdownCisJobs } from '../../jobs/cisJobs';
import { __testOnly as patchScheduler } from '../../jobs/patchSchedulerWorker';
import { __processScanDuePolicies, shutdownPolicyEvaluationWorker } from '../../jobs/policyEvaluationWorker';
import { closeRedis } from '../../services/redis';
import { clearStatementFaults, failStatementsOn } from './caughtQueryFaults';
import { createDevice, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { jobState } from './helpers/failedJob';
import { makeCriticalPatch } from './helpers/patchPolicy';
import { getTestDb } from './setup';

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
let env: TestEnvironment;
let deviceId: string;

beforeEach(async () => {
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  env = await setupTestEnvironment({ scope: 'organization' });
  deviceId = (await createDevice({ orgId: env.organization.id, siteId: env.site.id })).id;
});
afterEach(async () => {
  broken.at = null;
  await clearStatementFaults();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await shutdownCisJobs();
  await shutdownPolicyEvaluationWorker();
  await getBackupQueue().close();
  await shutdownAutomationWorker();
  await closeRedis();
});

  async function unfinishedRun(triggeredBy = 'test', minutes = 45): Promise<() => Promise<string>> {
    const [automation] = await getTestDb().insert(automations).values({
      orgId: env.organization.id, name: `tick ${randomUUID()}`, trigger: { type: 'manual' }, actions: [{ type: 'execute_command', command: 'synthetic' }],
    }).returning({ id: automations.id });
    const [run] = await getTestDb().insert(automationRuns).values({
      automationId: automation!.id, triggeredBy, status: 'running', devicesTargeted: 1, targetDeviceIds: [deviceId],
      startedAt: minutesAgo(minutes), createdAt: minutesAgo(minutes),
    }).returning({ id: automationRuns.id });
    return async () => (await getTestDb().select().from(automationRuns).where(eq(automationRuns.id, run!.id)))[0]!.status;
  }

describe('the minute tick of the automations', () => {
  const tick = () => automationWorker.processScheduleTick(new Date().toISOString());

  it('closes unfinished runs although the scan of the schedules failed, and fails', async () => {
    const status = await unfinishedRun();
    broken.at = 'automations';
    await expect(tick()).rejects.toThrow('the scan failed');
    expect(await status()).toBe('failed');
  });

  it('closes them although the responses of the monitors could not be read', async () => {
    const status = await unfinishedRun();
    await failStatementsOn('monitor_episodes');
    await expect(tick()).resolves.toEqual({ due: 0 });
    expect(await status()).toBe('failed');
    expect(console.error).toHaveBeenCalledWith('[AutomationWorker] Dispatch of monitor responses failed:', expect.anything());
  });
});

it('the policy scan closes runs that sent nothing although the due policies could not be read, and fails', async () => {
  const status = await unfinishedRun(`policy:${randomUUID()}`, 61);
  broken.at = 'policies';
  await expect(__processScanDuePolicies()).rejects.toThrow('the scan failed');
  expect(await status()).toBe('failed');
});

it('the patch scheduler closes runs nobody finishes although its scan failed, and fails', async () => {
  const [run] = await getTestDb().insert(patchJobs).values({
    orgId: env.organization.id, name: 'never started', patches: { patchIds: [(await makeCriticalPatch()).id] }, targets: { deviceIds: [deviceId] },
    status: 'scheduled', scheduledAt: minutesAgo(60), createdAt: minutesAgo(60), devicesTotal: 1, devicesPending: 1,
  }).returning({ id: patchJobs.id });
  broken.at = 'patching';
  await expect(patchScheduler.runSchedulerTick()).rejects.toThrow('the scan failed');
  expect((await getTestDb().select().from(patchJobs).where(eq(patchJobs.id, run!.id)))[0]!.status).toBe('failed');
});

it('the backup tick offers a lost dispatch again although the schedules could not be read, and fails', async () => {
  const [config] = await getTestDb().insert(backupConfigs).values({
    orgId: env.organization.id, name: 'Destination', type: 'file', provider: 'local', providerConfig: { path: '/tick' }, updatedAt: minutesAgo(10),
  }).returning({ id: backupConfigs.id });
  const [job] = await getTestDb().insert(backupJobs).values({
    orgId: env.organization.id, configId: config!.id, deviceId, status: 'pending', type: 'manual', backupMode: 'file',
    modeTargets: { paths: ['C:\\Data'] }, createdAt: minutesAgo(3),
  }).returning({ id: backupJobs.id });
  await failStatementsOn('configuration_policies');
  await expect(backupWorker.processCheckSchedules()).rejects.toThrow();
  expect(await jobState('backup', `backup-dispatch-${job!.id}`)).toBe('waiting');
});

it('the hourly CIS tick queues an approved change again although the scans could not be read, and fails', async () => {
  const [baseline] = await getTestDb().insert(cisBaselines).values({
    orgId: env.organization.id, name: 'baseline', osType: 'windows', benchmarkVersion: '1', level: 'l1',
  }).returning({ id: cisBaselines.id });
  const [action] = await getTestDb().insert(cisRemediationActions).values({
    orgId: env.organization.id, deviceId, baselineId: baseline!.id, checkId: '1.1.1', action: 'apply', status: 'queued', approvalStatus: 'approved',
    approvedBy: env.user.id, approvedAt: minutesAgo(30), requestedBy: env.user.id,
  }).returning({ id: cisRemediationActions.id });
  await failStatementsOn('cis_baselines');
  await expect(cis.processCisJob({ data: { type: 'schedule-scans' } } as never)).rejects.toThrow();
  expect(await jobState('cis-hardening', `cis-remediation-${action!.id}`)).toBe('waiting');
});
