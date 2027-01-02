/**
 * Automation queue jobs are bounded by the database, not by their payload.
 *
 * - execute-config-policy-run re-reads the configuration-policy automation's
 *   enabled / retired state and refuses a disabled or retired one. It acts
 *   only on a run row the trigger stage wrote (named by `runId`): the devices,
 *   the trigger label and the occurrence come from that row, never from the
 *   payload, and only devices that still resolve to this policy's automation
 *   are dispatched. A job with no run row, or a row for another automation or
 *   policy, is refused; for one release a job queued by the previous version
 *   (devices, trigger and occurrence on the payload) is recorded as a run row
 *   first. A recorded run the stage does not execute is closed, not left
 *   `running`.
 * - trigger-config-policy-schedule runs only when the automation's own
 *   schedule is due at the slot, and writes the run row (with its devices and
 *   occurrence) before it enqueues the execute job.
 * - trigger-schedule / trigger-config-policy-schedule accept a scan time and
 *   slot only when the slot is the UTC minute of the scan time and the scan
 *   time is recent (not in the future, not hours old).
 * - trigger-config-policy-schedule resolves only assignment targets that are
 *   assigned to the policy in the database.
 */
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';

// Whether the policy still applies is checked against Postgres (policyRemediationRunSweep.integration.test.ts).
vi.mock('./policyRemediationRunSweep', () => ({ closeRemediationOutOfReach: vi.fn(async () => false) }));
vi.mock('../services/flows/conversion/claims', async () =>
  (await import('../__tests__/helpers/noConversionClaims')).noConversionClaims());

const {
  selectMock,
  updateMock,
  updateSetMock,
  capturedProcessor,
  executeConfigPolicyAutomationRunMock,
  resolveWithPolicyMock,
  recordRunMock,
  queueAddMock,
  isCronDueMock,
} = vi.hoisted(() => ({
  recordRunMock: vi.fn(),
  queueAddMock: vi.fn(),
  isCronDueMock: vi.fn(),
  selectMock: vi.fn(),
  updateMock: vi.fn(),
  updateSetMock: vi.fn(),
  capturedProcessor: { current: null as null | ((job: unknown) => Promise<unknown>) },
  executeConfigPolicyAutomationRunMock: vi.fn(),
  resolveWithPolicyMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = vi.fn(async (...a: unknown[]) => { queueAddMock(...a); return { id: 'q' }; });
    getJob = vi.fn(async () => null);
    close = vi.fn();
    getRepeatableJobs = vi.fn(async () => []);
    removeRepeatableByKey = vi.fn();
  },
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) {
      capturedProcessor.current = processor;
    }
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));

// The age of a run is checked against Postgres (automationRunRecovery.integration.test.ts).
vi.mock('./automationRunSweep', () => ({
  RUN_ITEM_REPLACED_REASON: 'replaced',
  closeAutomationRunComingTooLate: vi.fn(async () => false),
  sweepUnfinishedAutomationRuns: vi.fn(async () => ({ requeued: 0, closed: 0 })),
}));

vi.mock('../db', () => ({
  db: { select: selectMock, update: updateMock },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  automationRuns: {
    id: 'runs.id', automationId: 'runs.automationId', configPolicyId: 'runs.configPolicyId',
    occurrenceKey: 'runs.occurrenceKey', targetDeviceIds: 'runs.targetDeviceIds', status: 'runs.status',
  },
  automations: { id: 'automations.id', enabled: 'automations.enabled' },
  configPolicyAutomations: { id: 'cpa.id', enabled: 'cpa.enabled', retiredAt: 'cpa.retiredAt' },
  configPolicyAssignments: { configPolicyId: 'cpas.configPolicyId', level: 'cpas.level', targetId: 'cpas.targetId' },
  configPolicyEffectiveFeatureLinks: { id: 'efl.id', configPolicyId: 'efl.configPolicyId' },
  configurationPolicies: { id: 'cp.id', orgId: 'cp.orgId', partnerId: 'cp.partnerId', status: 'cp.status' },
  devices: { id: 'devices.id', orgId: 'devices.orgId', isEphemeral: 'devices.isEphemeral' },
  deviceGroupMemberships: {},
  deviceGroups: {},
  monitorDeviceState: {},
  organizations: { id: 'organizations.id', partnerId: 'organizations.partnerId' },
}));

vi.mock('../services/eventBus', () => ({ getEventBus: vi.fn(() => ({ subscribe: vi.fn() })) }));
vi.mock('../services/automationRuntime', () => ({
  createAutomationRunRecord: vi.fn(),
  executeAutomationRun: vi.fn(),
  executeConfigPolicyAutomationRun: (...a: unknown[]) => executeConfigPolicyAutomationRunMock(...(a as [])),
  recordConfigPolicyAutomationRun: (...a: unknown[]) => recordRunMock(...(a as [])),
  formatScheduleTriggerKey: vi.fn(),
  isCronDue: (...a: unknown[]) => isCronDueMock(...(a as [])),
  normalizeAutomationTrigger: vi.fn((t: unknown) => t),
  checkAutomationTargetsWithinSiteScope: vi.fn(),
  resolveAutomationTargetDeviceIds: vi.fn(),
}));
vi.mock('../services/featureConfigResolver', () => ({
  scanScheduledAutomations: vi.fn(),
  resolveAutomationsForDevice: vi.fn(),
  resolveAutomationsForDeviceWithPolicy: (...a: unknown[]) => resolveWithPolicyMock(...(a as [])),
  resolveAutomationsForDevicesWithPolicy: async (ids: string[]) =>
    (await import('../__tests__/helpers/automationWinnersMock')).resolveAutomationsForDevicesWithPolicy(ids),
  resolveMaintenanceConfigForDevice: vi.fn(),
  isInMaintenanceWindow: vi.fn(() => ({ active: false, suppressAutomations: false })),
}));
vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  isRedisAvailable: vi.fn(() => true),
  getBullMQConnection: vi.fn(() => ({})),
  isBullMQAvailable: vi.fn(() => true),
}));
vi.mock('../services/bullmqValidation', () => ({
  assertQueueJobName: vi.fn(),
  parseQueueJobData: vi.fn((_q: unknown, job: { data: unknown }) => job.data),
}));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('../services/permissions', () => ({ getUserPermissions: vi.fn(), canAccessSite: vi.fn() }));
vi.mock('../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
  requestLikeFromSnapshot: vi.fn(() => ({})),
}));
vi.mock('../services/executionTargetGating', () => ({
  createExecutionTargetScan: () => ({ rows: new Map(), notFound: new Set(), pending: new Map() }),
  resolveExecutionSafeGroupIds: vi.fn(async (ids: string[]) => ({ allowedGroupIds: ids, refusedGroups: [] })),
  auditRefusedExecutionGroups: vi.fn(),
}));

const { claimRunExecutionMock, closeUnexecutedRunMock } = vi.hoisted(() => ({
  claimRunExecutionMock: vi.fn(),
  closeUnexecutedRunMock: vi.fn(),
}));
vi.mock('../services/configPolicyAutomationTriggerReads', async () =>
  (await import('../services/__testutils__/automationWorkerModules')).legacyTriggerReadsModule());
vi.mock('../services/automationQuietPeriod', async () =>
  (await import('../services/__testutils__/automationWorkerModules')).quietPeriodOffModule());
vi.mock('../services/maintenanceWindowBatch', () => ({
  checkDeviceMaintenanceWindows: vi.fn(async () => new Map()),
  resolveMaintenanceSettingsForDevices: vi.fn(async () => new Map()),
}));
vi.mock('../services/automationRunExecutionClaim', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/automationRunExecutionClaim')>()),
  claimConfigPolicyRunExecution: (...a: unknown[]) => claimRunExecutionMock(...(a as [])),
  closeUnexecutedConfigPolicyRun: (...a: unknown[]) => closeUnexecutedRunMock(...(a as [])),
  leaveOutRunDevicesInMaintenance: vi.fn(async () => new Set()),
}));

import { __testOnly, createAutomationWorker } from './automationWorker';
import { AutomationTenantInactiveError } from '../services/tenantWorkEligibility';

const CPA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const POLICY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WIN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const LOSE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const NOW = new Date('2026-12-05T10:00:30.000Z');

function chain(rows: unknown[]) {
  const c: Record<string, unknown> = {};
  c.from = vi.fn(() => c);
  c.innerJoin = vi.fn(() => c);
  c.where = vi.fn(() => Object.assign(Promise.resolve(rows), c));
  c.limit = vi.fn(() => Promise.resolve(rows));
  return c;
}

async function runExecuteConfigPolicyRun(data: Record<string, unknown>) {
  createAutomationWorker();
  return capturedProcessor.current!({ name: 'execute-config-policy-run', id: 'j', data: { type: 'execute-config-policy-run', ...data } });
}

const RUN = '99999999-9999-4999-8999-999999999999';

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN,
    automationId: null,
    configPolicyId: POLICY,
    occurrenceKey: `${CPA}:schedule:202612051000`,
    triggeredBy: 'schedule:202612051000',
    targetDeviceIds: [WIN, LOSE],
    itemRowId: CPA,
    ...overrides,
  };
}

describe('execute-config-policy-run admits on database state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    isCronDueMock.mockReturnValue(true);
    executeConfigPolicyAutomationRunMock.mockResolvedValue({ runId: 'run-1' });
    claimRunExecutionMock.mockResolvedValue(true);
  });

  it.each([
    ['disabled', { enabled: false, retiredAt: null }],
    ['retired', { enabled: true, retiredAt: new Date('2026-12-01T00:00:00Z') }],
  ])('refuses a %s configuration-policy automation', async (_label, state) => {
    selectMock.mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', ...state }]));

    const result = await runExecuteConfigPolicyRun({
      configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN,
    });

    expect(result).toMatchObject({ skipped: 'config_policy_automation_not_found_or_disabled' });
    expect(executeConfigPolicyAutomationRunMock).not.toHaveBeenCalled();
  });

  it('refuses a job that names no run row, whatever devices its payload lists', async () => {
    selectMock.mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: POLICY, automations: [{ id: CPA }] });

    const result = await runExecuteConfigPolicyRun({
      configPolicyAutomationId: CPA, configPolicyId: POLICY, targetDeviceIds: [WIN], triggeredBy: 'schedule:x',
    });

    expect(result).toMatchObject({ skipped: 'run_record_missing' });
    expect(executeConfigPolicyAutomationRunMock).not.toHaveBeenCalled();
  });

  it.each([
    ['does not exist', []],
    ['belongs to another configuration-policy automation', [runRow({ occurrenceKey: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee:schedule:202612051000' })]],
    ['belongs to another policy', [runRow({ configPolicyId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' })]],
    ['is a standalone automation run', [runRow({ automationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' })]],
    ['records no devices', [runRow({ targetDeviceIds: null })]],
  ])('refuses a job whose run row %s', async (_label, rows) => {
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain(rows));

    const result = await runExecuteConfigPolicyRun({ configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN });

    expect(result).toMatchObject({ skipped: 'run_record_mismatch' });
    expect(executeConfigPolicyAutomationRunMock).not.toHaveBeenCalled();
  });

  it('claims the run for this job before it runs anything, and refuses a run another job holds', async () => {
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow()]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: POLICY, automations: [{ id: CPA }] });
    claimRunExecutionMock.mockResolvedValue(false);

    const result = await runExecuteConfigPolicyRun({ configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN });

    expect(claimRunExecutionMock).toHaveBeenCalledWith(RUN, 'j');
    expect(result).toMatchObject({ skipped: 'run_execution_claimed' });
    expect(executeConfigPolicyAutomationRunMock).not.toHaveBeenCalled();
  });

  it('does not claim a run row that is not this policy\'s recorded run', async () => {
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow({ configPolicyId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' })]));

    await runExecuteConfigPolicyRun({ configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN });

    expect(claimRunExecutionMock).not.toHaveBeenCalled();
  });

  it('runs the recorded devices that still resolve to this policy, with the recorded trigger and occurrence', async () => {
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow()]));
    resolveWithPolicyMock.mockImplementation(async (deviceId: string) => (deviceId === WIN
      ? { configPolicyId: POLICY, automations: [{ id: CPA }] }
      : { configPolicyId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', automations: [{ id: CPA }] }));

    await runExecuteConfigPolicyRun({
      configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN,
      // Payload values a writer could choose; none of them is used.
      targetDeviceIds: ['ffffffff-ffff-4fff-8fff-ffffffffffff'], triggeredBy: 'manual', occurrenceKey: `${CPA}:schedule:209901010000`,
    });

    expect(executeConfigPolicyAutomationRunMock).toHaveBeenCalledTimes(1);
    const call = executeConfigPolicyAutomationRunMock.mock.calls[0]!;
    expect(call[1]).toBe(POLICY);
    expect(call[2]).toEqual([WIN]);
    expect(call[3]).toBe('schedule:202612051000');
    expect(call[4]).toEqual({ occurrenceKey: `${CPA}:schedule:202612051000`, trigger: null });
  });
});

describe('execute-config-policy-run: a job queued by the previous version', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    executeConfigPolicyAutomationRunMock.mockResolvedValue({ runId: RUN });
    claimRunExecutionMock.mockResolvedValue(true);
    closeUnexecutedRunMock.mockResolvedValue(true);
    recordRunMock.mockReset();
    recordRunMock.mockResolvedValue({ runId: RUN, reused: false });
  });

  // The previous version's execute job carried the devices, trigger label and
  // occurrence itself and named no run row.
  const legacyJob = {
    configPolicyAutomationId: CPA,
    configPolicyId: POLICY,
    targetDeviceIds: [LOSE, WIN, WIN],
    triggeredBy: 'schedule:202612051000',
    occurrenceKey: `${CPA}:schedule:202612051000`,
  };

  it('records the run for its occurrence with only the devices that still resolve to this policy, then runs it as a recorded run', async () => {
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow({ targetDeviceIds: [WIN] })]));
    resolveWithPolicyMock.mockImplementation(async (deviceId: string) => (deviceId === WIN
      ? { configPolicyId: POLICY, automations: [{ id: CPA }] }
      : { configPolicyId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', automations: [{ id: CPA }] }));

    const result = await runExecuteConfigPolicyRun(legacyJob);

    expect(recordRunMock).toHaveBeenCalledTimes(1);
    expect(recordRunMock).toHaveBeenCalledWith(expect.objectContaining({
      automation: expect.objectContaining({ id: CPA }),
      configPolicyId: POLICY,
      targetDeviceIds: [WIN],
      triggeredBy: 'schedule:202612051000',
      occurrenceKey: `${CPA}:schedule:202612051000`,
    }));
    expect(claimRunExecutionMock).toHaveBeenCalledWith(RUN, 'j');
    // The recorded run is narrowed again before it runs.
    expect(executeConfigPolicyAutomationRunMock).toHaveBeenCalledTimes(1);
    expect(executeConfigPolicyAutomationRunMock.mock.calls[0]![2]).toEqual([WIN]);
    expect(result).toEqual({ runId: RUN });
  });

  // A run the previous version admitted for this occurrence and left running
  // (its job stalled across the upgrade) has no recorded devices. The retried
  // job records the narrowed devices on that row, so it resumes as a recorded
  // run instead of being refused and left running.
  it('records the narrowed devices on a running row the previous version admitted, then resumes it', async () => {
    recordRunMock.mockResolvedValue({ runId: RUN, reused: true });
    updateSetMock.mockReturnValue({ where: vi.fn(async () => []) });
    updateMock.mockReturnValue({ set: updateSetMock });
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow({ targetDeviceIds: [WIN] })]));
    resolveWithPolicyMock.mockImplementation(async (deviceId: string) => (deviceId === WIN
      ? { configPolicyId: POLICY, automations: [{ id: CPA }] }
      : { configPolicyId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', automations: [{ id: CPA }] }));

    const result = await runExecuteConfigPolicyRun(legacyJob);

    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateSetMock).toHaveBeenCalledWith({ targetDeviceIds: [WIN] });
    expect(executeConfigPolicyAutomationRunMock).toHaveBeenCalledTimes(1);
    expect(executeConfigPolicyAutomationRunMock.mock.calls[0]![2]).toEqual([WIN]);
    expect(result).toEqual({ runId: RUN });
  });

  it('writes nothing to a run row it created itself', async () => {
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow({ targetDeviceIds: [WIN] })]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: POLICY, automations: [{ id: CPA }] });

    await runExecuteConfigPolicyRun(legacyJob);

    expect(updateMock).not.toHaveBeenCalled();
  });

  it('records an event-triggered job the same way', async () => {
    const eventOccurrence = `${CPA}:event:${WIN}:evt-1`;
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow({ occurrenceKey: eventOccurrence, triggeredBy: 'config-policy-event:device.offline', targetDeviceIds: [WIN] })]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: POLICY, automations: [{ id: CPA }] });

    await runExecuteConfigPolicyRun({
      ...legacyJob, targetDeviceIds: [WIN], triggeredBy: 'config-policy-event:device.offline', occurrenceKey: eventOccurrence,
    });

    expect(recordRunMock).toHaveBeenCalledWith(expect.objectContaining({
      targetDeviceIds: [WIN], triggeredBy: 'config-policy-event:device.offline', occurrenceKey: eventOccurrence,
    }));
    expect(executeConfigPolicyAutomationRunMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an occurrence of another automation', { occurrenceKey: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee:schedule:202612051000' }],
    ['no occurrence', { occurrenceKey: undefined }],
    ['no devices', { targetDeviceIds: [] }],
    ['a trigger label that is not a schedule or event trigger', { triggeredBy: 'manual' }],
    ['an event trigger label on a schedule occurrence', { triggeredBy: 'config-policy-event:device.offline' }],
    ['a schedule trigger label on an event occurrence', { occurrenceKey: `${CPA}:event:${WIN}:evt-1` }],
  ])('refuses a job with %s and records nothing', async (_label, overrides) => {
    selectMock.mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: POLICY, automations: [{ id: CPA }] });

    const result = await runExecuteConfigPolicyRun({ ...legacyJob, ...overrides });

    expect(result).toMatchObject({ skipped: 'run_record_missing' });
    expect(recordRunMock).not.toHaveBeenCalled();
    expect(executeConfigPolicyAutomationRunMock).not.toHaveBeenCalled();
  });

  it('records nothing when none of its devices still resolves to this policy', async () => {
    selectMock.mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', automations: [{ id: CPA }] });

    const result = await runExecuteConfigPolicyRun(legacyJob);

    expect(result).toMatchObject({ skipped: 'no_winning_devices' });
    expect(recordRunMock).not.toHaveBeenCalled();
    expect(executeConfigPolicyAutomationRunMock).not.toHaveBeenCalled();
  });

  it('skips a job whose policy owner is not active, recording nothing', async () => {
    selectMock.mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: POLICY, automations: [{ id: CPA }] });
    recordRunMock.mockRejectedValue(new AutomationTenantInactiveError('owner_inactive'));

    const result = await runExecuteConfigPolicyRun(legacyJob);

    expect(result).toMatchObject({ skipped: 'tenant_inactive' });
    expect(executeConfigPolicyAutomationRunMock).not.toHaveBeenCalled();
  });
});

describe('execute-config-policy-run closes the recorded run it does not execute', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    executeConfigPolicyAutomationRunMock.mockReset();
    executeConfigPolicyAutomationRunMock.mockResolvedValue({ runId: RUN });
    claimRunExecutionMock.mockResolvedValue(true);
    closeUnexecutedRunMock.mockResolvedValue(true);
  });

  it.each([
    ['disabled', [{ id: CPA, featureLinkId: 'fl', enabled: false, retiredAt: null }]],
    ['retired', [{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: new Date('2026-12-01T00:00:00Z') }]],
    ['deleted', []],
  ])('closes it cancelled when the automation was %s after the run was recorded', async (_label, rows) => {
    selectMock.mockReturnValueOnce(chain(rows));

    await runExecuteConfigPolicyRun({ configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN });

    expect(closeUnexecutedRunMock).toHaveBeenCalledTimes(1);
    expect(closeUnexecutedRunMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: RUN, jobId: 'j', configPolicyAutomationId: CPA, configPolicyId: POLICY, status: 'cancelled',
      reason: expect.any(String),
    }));
    expect(executeConfigPolicyAutomationRunMock).not.toHaveBeenCalled();
  });

  it('closes it completed when no recorded device still resolves to this policy', async () => {
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow()]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', automations: [{ id: CPA }] });

    const result = await runExecuteConfigPolicyRun({ configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN });

    expect(result).toMatchObject({ skipped: 'no_winning_devices' });
    expect(closeUnexecutedRunMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: RUN, jobId: 'j', configPolicyAutomationId: CPA, configPolicyId: POLICY, status: 'completed',
    }));
  });

  it('closes it failed when the tenant is refused during execution', async () => {
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow()]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: POLICY, automations: [{ id: CPA }] });
    executeConfigPolicyAutomationRunMock.mockRejectedValue(new AutomationTenantInactiveError('owner_inactive'));

    const result = await runExecuteConfigPolicyRun({ configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN });

    expect(result).toMatchObject({ skipped: 'tenant_inactive' });
    expect(closeUnexecutedRunMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: RUN, jobId: 'j', configPolicyAutomationId: CPA, configPolicyId: POLICY, status: 'failed',
    }));
  });

  it('leaves a run that is not this policy\'s recorded run, or that another job holds, alone', async () => {
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow({ configPolicyId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' })]))
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', enabled: true, retiredAt: null }]))
      .mockReturnValueOnce(chain([runRow()]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: POLICY, automations: [{ id: CPA }] });

    await runExecuteConfigPolicyRun({ configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN });
    claimRunExecutionMock.mockResolvedValue(false);
    await runExecuteConfigPolicyRun({ configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN });

    expect(closeUnexecutedRunMock).not.toHaveBeenCalled();
    expect(executeConfigPolicyAutomationRunMock).not.toHaveBeenCalled();
  });
});

describe('schedule triggers bound the payload slot and scan time', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    selectMock.mockImplementation(() => chain([]));
    isCronDueMock.mockReturnValue(true);
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['a slot that is not the minute of the scan time', { slotKey: '202612050900', scanAt: '2026-12-05T10:00:00.000Z' }, 'schedule_slot_mismatch'],
    ['a scan time hours in the past', { slotKey: '202612020300', scanAt: '2026-12-02T03:00:00.000Z' }, 'schedule_slot_out_of_window'],
    ['a scan time more than an hour in the past', { slotKey: '202612050859', scanAt: '2026-12-05T08:59:00.000Z' }, 'schedule_slot_out_of_window'],
    ['a scan time in the future', { slotKey: '202612061000', scanAt: '2026-12-06T10:00:00.000Z' }, 'schedule_slot_out_of_window'],
  ])('trigger-schedule refuses %s before reading anything', async (_label, slot, reason) => {
    const result = await __testOnly.processTriggerSchedule({ type: 'trigger-schedule', automationId: CPA, ...slot } as never);
    expect(result).toEqual({ skipped: reason });
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('trigger-config-policy-schedule refuses an out-of-window scan time', async () => {
    const result = await __testOnly.processTriggerConfigPolicySchedule({
      type: 'trigger-config-policy-schedule',
      configPolicyAutomationId: CPA,
      configPolicyId: POLICY,
      policyId: POLICY,
      slotKey: '202612020300',
      scanAt: '2026-12-02T03:00:00.000Z',
      assignmentTargets: [{ level: 'organization', targetId: WIN }],
    } as never);
    expect(result).toEqual({ skipped: 'schedule_slot_out_of_window' });
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('trigger-config-policy-schedule resolves only assignment targets assigned to the policy in the database', async () => {
    const assigned = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    selectMock
      .mockReturnValueOnce(chain([{ id: CPA, featureLinkId: 'fl', triggerType: 'schedule', cronExpression: '0 10 * * *', timezone: 'UTC' }])) // automation
      .mockReturnValueOnce(chain([{ orgId: assigned, partnerId: null, status: 'active' }])) // policy owner
      .mockReturnValueOnce(chain([{ id: 'fl' }]))                                         // effective link
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: assigned }]))         // assignments
      .mockReturnValue(chain([]));                                                        // device resolution

    const result = await __testOnly.processTriggerConfigPolicySchedule({
      type: 'trigger-config-policy-schedule',
      configPolicyAutomationId: CPA,
      configPolicyId: POLICY,
      policyId: POLICY,
      slotKey: '202612051000',
      scanAt: '2026-12-05T10:00:00.000Z',
      assignmentTargets: [
        { level: 'organization', targetId: assigned },
        { level: 'organization', targetId: WIN },
      ],
    } as never);

    expect(result).toEqual({ skipped: 'no_target_devices' });
    // One device-resolution query: only the assigned target was resolved.
    const resolveCalls = selectMock.mock.calls.length - 4;
    expect(resolveCalls).toBe(1);
  });

  const dueAutomation = { id: CPA, featureLinkId: 'fl', triggerType: 'schedule', cronExpression: '0 10 * * *', timezone: 'UTC' };
  const slot = {
    type: 'trigger-config-policy-schedule',
    configPolicyAutomationId: CPA,
    configPolicyAutomationName: 'n',
    configPolicyId: POLICY,
    policyId: POLICY,
    policyName: 'p',
    slotKey: '202612051000',
    scanAt: '2026-12-05T10:00:00.000Z',
    assignmentTargets: [{ level: 'organization', targetId: WIN }],
  };

  it('trigger-config-policy-schedule refuses a slot at which the automation schedule is not due', async () => {
    isCronDueMock.mockReturnValue(false);
    selectMock.mockReturnValueOnce(chain([dueAutomation]));

    const result = await __testOnly.processTriggerConfigPolicySchedule(slot as never);

    expect(result).toEqual({ skipped: 'not_due' });
    expect(isCronDueMock).toHaveBeenCalledWith('0 10 * * *', 'UTC', new Date('2026-12-05T10:00:00.000Z'));
    expect(recordRunMock).not.toHaveBeenCalled();
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it('trigger-config-policy-schedule refuses an automation that is not schedule-triggered', async () => {
    selectMock.mockReturnValueOnce(chain([{ ...dueAutomation, triggerType: 'event', cronExpression: null }]));

    const result = await __testOnly.processTriggerConfigPolicySchedule(slot as never);

    expect(result).toEqual({ skipped: 'not_due' });
    expect(queueAddMock).not.toHaveBeenCalled();
  });

  it('trigger-config-policy-schedule writes the run row with its devices before enqueueing a job that names only the row', async () => {
    selectMock
      .mockReturnValueOnce(chain([dueAutomation]))
      .mockReturnValueOnce(chain([{ orgId: WIN, partnerId: null, status: 'active' }]))
      .mockReturnValueOnce(chain([{ id: 'fl' }]))
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: WIN }]))
      .mockReturnValue(chain([{ id: WIN }]));
    resolveWithPolicyMock.mockResolvedValue({ configPolicyId: POLICY, automations: [{ id: CPA }] });
    recordRunMock.mockResolvedValue({ runId: RUN, reused: false });

    const result = await __testOnly.processTriggerConfigPolicySchedule(slot as never);

    expect(result).toMatchObject({ devicesQueued: 1 });
    expect(recordRunMock).toHaveBeenCalledWith(expect.objectContaining({
      configPolicyId: POLICY,
      targetDeviceIds: [WIN],
      triggeredBy: 'schedule:202612051000',
      occurrenceKey: `${CPA}:schedule:202612051000`,
    }));
    expect(queueAddMock).toHaveBeenCalledTimes(1);
    const [name, data] = queueAddMock.mock.calls[0]!;
    expect(name).toBe('execute-config-policy-run');
    expect(data).toEqual({ type: 'execute-config-policy-run', configPolicyAutomationId: CPA, configPolicyId: POLICY, runId: RUN });
    expect(recordRunMock.mock.invocationCallOrder[0]!).toBeLessThan(queueAddMock.mock.invocationCallOrder[0]!);
  });
});
