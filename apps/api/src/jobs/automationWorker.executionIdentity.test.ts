import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
// Whether the policy still applies is checked against Postgres (policyRemediationRunSweep.integration.test.ts).
vi.mock('./policyRemediationRunSweep', () => ({ closeRemediationOutOfReach: vi.fn(async () => false) }));
// #5221 B2 — no automation here has a conversion: today's admission path.
vi.mock('../services/flows/conversion/claims', async () =>
  (await import('../__tests__/helpers/noConversionClaims')).noConversionClaims());

// Execution identity for config-policy automations (#5080 W02).
//
// Through `config_policy_effective_feature_links` ONE feature-link id belongs
// to the authoring parent AND every child that inherits it. So a link id no
// longer names a policy, and anything that used to reverse-map link → policy
// now picks an arbitrary owner — which would clamp a child's run to the
// parent's org. The rule: the ASSIGNED policy id travels with the link id,
// through the dispatch grouping, both BullMQ job ids, the job payload, and the
// run-time ownership clamp.

const queueAdd = vi.fn(async (_name: string, _data: unknown, opts?: { jobId?: string }) => ({
  id: opts?.jobId ?? 'job-1',
}));
const queueGetJob = vi.fn(async () => null);

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  withSystemDbAccessContext: <T>(fn: () => Promise<T>) => fn(),
  withDbTransaction: <T>(fn: () => Promise<T>) => fn(),
}));

vi.mock('../db/schema', () => ({
  configPolicyAssignments: { configPolicyId: 'cpas.configPolicyId', level: 'cpas.level', targetId: 'cpas.targetId' },
  automations: {},
  configPolicyAutomations: { id: 'cpa.id', enabled: 'cpa.enabled' },
  configPolicyEffectiveFeatureLinks: {
    id: 'cpefl.id',
    configPolicyId: 'cpefl.configPolicyId',
    sourcePolicyId: 'cpefl.sourcePolicyId',
    inherited: 'cpefl.inherited',
    featureType: 'cpefl.featureType',
  },
  configurationPolicies: {
    id: 'cp.id',
    orgId: 'cp.orgId',
    partnerId: 'cp.partnerId',
    status: 'cp.status',
  },
  devices: { id: 'devices.id', orgId: 'devices.orgId', siteId: 'devices.siteId' },
  deviceGroupMemberships: {
    deviceId: 'deviceGroupMemberships.deviceId',
    groupId: 'deviceGroupMemberships.groupId',
    orgId: 'deviceGroupMemberships.orgId',
  },
  deviceGroups: { id: 'deviceGroups.id', orgId: 'deviceGroups.orgId' },
  organizations: { id: 'organizations.id', partnerId: 'organizations.partnerId' },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = queueAdd;
    getJob = queueGetJob;
  },
  Worker: class {},
  Job: class {},
}));
vi.mock('../services/eventBus', () => ({ getEventBus: vi.fn() }));
vi.mock('../services/automationRuntime', () => ({
  createAutomationRunRecord: vi.fn(),
  executeAutomationRun: vi.fn(),
  executeConfigPolicyAutomationRun: vi.fn(),
  recordConfigPolicyAutomationRun: vi.fn(async () => ({ runId: '99999999-9999-4999-8999-999999999999', reused: false })),
  recordConfigPolicyAutomationRunNotStarted: vi.fn(async () => null),
  formatScheduleTriggerKey: vi.fn(),
  isCronDue: vi.fn(() => true),
  normalizeAutomationTrigger: vi.fn(),
}));
vi.mock('../services/featureConfigResolver', () => ({
  scanScheduledAutomations: vi.fn(),
  resolveAutomationsForDevice: vi.fn(),
  resolveAutomationsForDeviceWithPolicy: vi.fn(),
  resolveAutomationsForDevicesWithPolicy: async (ids: string[]) =>
    (await import('../__tests__/helpers/automationWinnersMock')).resolveAutomationsForDevicesWithPolicy(ids),
  resolveMaintenanceConfigForDevice: vi.fn(async () => null),
  isInMaintenanceWindow: vi.fn(() => ({ active: false, suppressAutomations: false })),
}));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/maintenanceWindowBatch', () => ({
  checkDeviceMaintenanceWindows: vi.fn(),
  resolveMaintenanceSettingsForDevices: vi.fn(async () => new Map()),
}));
vi.mock('../services/configPolicyAutomationTriggerReads', async () =>
  (await import('../services/__testutils__/automationWorkerModules')).legacyTriggerReadsModule());
vi.mock('../services/automationQuietPeriod', async () =>
  (await import('../services/__testutils__/automationWorkerModules')).quietPeriodOffModule());
vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({})),
  isRedisAvailable: vi.fn(() => true),
}));
vi.mock('../services/bullmqUtils', () => ({ isReusableState: vi.fn(() => false) }));
vi.mock('../services/bullmqValidation', () => ({
  assertQueueJobName: vi.fn(),
  parseQueueJobData: vi.fn(),
}));
vi.mock('./queueSchemas', () => ({ automationQueueJobDataSchema: {} }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { __testOnly, collectDueConfigPolicyScheduleDispatches } from './automationWorker';
import { db } from '../db';
import { configPolicyEffectiveFeatureLinks, configurationPolicies } from '../db/schema';
import { recordConfigPolicyAutomationRun, recordConfigPolicyAutomationRunNotStarted } from '../services/automationRuntime';
import {
  isInMaintenanceWindow,
  resolveAutomationsForDeviceWithPolicy,
  resolveMaintenanceConfigForDevice,
  scanScheduledAutomations,
} from '../services/featureConfigResolver';
import { resolveMaintenanceSettingsForDevices } from '../services/maintenanceWindowBatch';
import { captureException } from '../services/sentry';

// Schedule triggers accept a scan time only near the current time; pin the
// clock to this file's fixture slot.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T10:00:20.000Z') });
});
afterEach(() => {
  vi.useRealTimers();
});


const { processTriggerConfigPolicySchedule, processScanSchedules } = __testOnly;

const AUTOMATION = {
  id: 'cp-auto-1',
  name: 'Nightly reboot',
  cronExpression: '0 * * * *',
  timezone: 'UTC',
};

const TRIGGER_KEY = '11111111-1111-4111-8111-111111111111';

function candidate(policyId: string, targetId: string) {
  return {
    automation: AUTOMATION as any,
    trigger: { key: TRIGGER_KEY, cron: AUTOMATION.cronExpression, timezone: AUTOMATION.timezone },
    assignmentLevel: 'organization',
    assignmentTargetId: targetId,
    policyId,
    policyName: policyId,
  } as any;
}

describe('collectDueConfigPolicyScheduleDispatches — grouping key', () => {
  const scanDate = new Date('2026-01-01T10:00:00Z');

  it('splits one inherited automation into one dispatch per ASSIGNED policy', () => {
    // A partner-wide baseline's automation, inherited by two children in two
    // orgs. Grouping on the automation id alone would collapse both orgs into a
    // single dispatch carrying one arbitrary policy.
    const dispatches = collectDueConfigPolicyScheduleDispatches(
      [candidate('child-a', 'org-a'), candidate('child-b', 'org-b')],
      scanDate,
    );

    expect(dispatches).toHaveLength(2);
    expect(dispatches.map((d) => d.policyId).sort()).toEqual(['child-a', 'child-b']);
    expect(dispatches.every((d) => d.configPolicyAutomationId === 'cp-auto-1')).toBe(true);
    // Each dispatch carries only its own policy's assignment targets.
    expect(dispatches.find((d) => d.policyId === 'child-a')!.assignmentTargets).toEqual([
      { level: 'organization', targetId: 'org-a' },
    ]);
    expect(dispatches.find((d) => d.policyId === 'child-b')!.assignmentTargets).toEqual([
      { level: 'organization', targetId: 'org-b' },
    ]);
  });

  it('still merges multiple assignment targets of the SAME policy into one dispatch', () => {
    const dispatches = collectDueConfigPolicyScheduleDispatches(
      [
        candidate('policy-1', 'org-1'),
        { ...candidate('policy-1', 'site-1'), assignmentLevel: 'site' } as any,
      ],
      scanDate,
    );

    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]!.assignmentTargets).toHaveLength(2);
  });
});

// --- processTriggerConfigPolicySchedule ---

function chain(result: unknown[], extra: Record<string, unknown> = {}) {
  // Thenable so a query that ends at `.where(...)` resolves too, not just the
  // `.limit(1)` shapes.
  const c: any = { ...extra, then: (resolve: (v: unknown) => void) => resolve(result) };
  for (const m of ['from', 'innerJoin', 'where']) c[m] = vi.fn(() => c);
  c.limit = vi.fn(() => Promise.resolve(result));
  return c;
}

// Drizzle's `eq`/`and` build a real SQL AST even against string-stub columns:
// neither operand satisfies isDriverValueEncoder, so both land in `queryChunks`
// verbatim and are recoverable. That lets a test assert the VALUE a `.where()`
// was built with, rather than only which table was selected from — asserting
// the table alone leaves the clamp free to key on the wrong id and stay green,
// which is precisely the cross-tenant misattribution this wave closes.
function collectSqlLeafStrings(node: unknown, seen = new Set<unknown>(), acc: string[] = []): string[] {
  if (typeof node === 'string') {
    acc.push(node);
    return acc;
  }
  if (node === null || typeof node !== 'object' || seen.has(node)) return acc;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectSqlLeafStrings(item, seen, acc);
    return acc;
  }
  const queryChunks = (node as { queryChunks?: unknown[] }).queryChunks;
  if (Array.isArray(queryChunks)) {
    for (const item of queryChunks) collectSqlLeafStrings(item, seen, acc);
  }
  return acc;
}

function whereLeaves(mockChain: { where: { mock: { calls: unknown[][] } } }): string[] {
  return collectSqlLeafStrings(mockChain.where.mock.calls[0]?.[0]);
}

const jobData = {
  type: 'trigger-config-policy-schedule',
  configPolicyAutomationId: 'cp-auto-1',
  configPolicyAutomationName: 'Nightly reboot',
  slotKey: '202601011000',
  policyId: 'child-a',
  policyName: 'Child A',
  configPolicyId: 'child-a',
  assignmentTargets: [{ level: 'organization', targetId: 'org-a' }],
  scanAt: '2026-01-01T10:00:00.000Z',
} as any;

function automationChain() {
  return chain([{ id: 'cp-auto-1', featureLinkId: 'fl-parent', triggerType: 'schedule', cronExpression: '0 10 * * *', timezone: 'UTC' }]);
}

describe('processTriggerConfigPolicySchedule — ownership clamp keys on the ASSIGNED policy', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
    queueAdd.mockClear();
    queueGetJob.mockClear();
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockReset();
    vi.mocked(recordConfigPolicyAutomationRunNotStarted).mockClear();
  });

  it('does not schedule the shadowed parent when the converted child has no legacy executables', async () => {
    const deviceChain: any = {
      from: () => deviceChain, innerJoin: () => deviceChain,
      where: async () => [{ id: 'dev-1' }],
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([{ orgId: 'org-a', partnerId: null, status: 'active' }]))
      .mockReturnValueOnce(chain([{ id: 'fl-parent' }]))
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: 'org-a' }])) // policy assignments
      .mockReturnValueOnce(deviceChain);
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue({ configPolicyId: 'converted-child', deviceOrgId: 'org-1', automations: [] });
    expect(await processTriggerConfigPolicySchedule({ ...jobData, configPolicyId: 'parent', policyId: 'parent' }))
      .toEqual({ skipped: 'no_winning_devices' });
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('reads ownership from configuration_policies by the assigned id, never via the link', async () => {
    const ownerChain = chain([{ orgId: 'org-a', partnerId: null, status: 'active' }]);
    const effectiveChain = chain([{ id: 'fl-parent' }]);
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(ownerChain)
      .mockReturnValueOnce(effectiveChain)
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: 'org-a' }])) // policy assignments
      .mockReturnValueOnce(chain([]) as any); // device resolution → none

    await processTriggerConfigPolicySchedule(jobData);

    // The ownership read starts at the policies table, with no join through a
    // feature-link table: a link id maps to many policies now.
    expect(ownerChain.from).toHaveBeenCalledWith(configurationPolicies);
    expect(ownerChain.innerJoin).not.toHaveBeenCalled();
    // …and it clamps on the ASSIGNED POLICY id, not the feature-link id. This is
    // the assertion that matters: table identity alone would still pass if the
    // clamp keyed on `cpAutomation.featureLinkId`.
    const ownerWhere = whereLeaves(ownerChain);
    expect(ownerWhere).toContain('child-a');
    expect(ownerWhere).not.toContain('fl-parent');

    // Effectiveness is verified through the view, for THIS policy AND this link.
    expect(effectiveChain.from).toHaveBeenCalledWith(configPolicyEffectiveFeatureLinks);
    const effectiveWhere = whereLeaves(effectiveChain);
    expect(effectiveWhere).toContain('fl-parent');
    expect(effectiveWhere).toContain('child-a');
  });

  it("skips when the assigned policy is gone (deny, not 'no constraint applies')", async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([]));

    expect(await processTriggerConfigPolicySchedule(jobData)).toEqual({
      skipped: 'config_policy_not_found',
    });
  });

  it('reports an ARCHIVED policy distinctly from a missing one', async () => {
    // The skip reason is the only diagnostic this path emits, so conflating the
    // two sends an operator hunting for a deleted row that is merely archived.
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([{ orgId: 'org-a', partnerId: null, status: 'archived' }]))
      .mockReturnValueOnce(chain([{ id: 'fl-parent' }]));

    expect(await processTriggerConfigPolicySchedule(jobData)).toEqual({
      skipped: 'config_policy_inactive',
    });
    // #13622 — and the slot leaves a visible run row saying why.
    expect(recordConfigPolicyAutomationRunNotStarted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'skipped',
      skipReason: 'policy_inactive',
      reason: expect.stringContaining('archived'),
      occurrenceKey: expect.stringContaining(':schedule:'),
    }));
  });

  it('skips when the automation is no longer effective for the assigned policy', async () => {
    // The child authored its own automation link, so the parent's is no longer
    // inherited by it. The queued dispatch must not run against this policy.
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([{ orgId: 'org-a', partnerId: null, status: 'active' }]))
      .mockReturnValueOnce(chain([]));

    expect(await processTriggerConfigPolicySchedule(jobData)).toEqual({
      skipped: 'automation_not_effective_for_policy',
    });
    // Not this policy's automation any more: no run row is recorded against it.
    expect(recordConfigPolicyAutomationRunNotStarted).not.toHaveBeenCalled();
  });

  it('keeps only devices whose WINNING automation assignment is this dispatch policy', async () => {
    const deviceChain: any = {
      from: vi.fn(() => deviceChain),
      innerJoin: vi.fn(() => deviceChain),
      where: vi.fn(() => Promise.resolve([{ id: 'dev-1' }, { id: 'dev-2' }])),
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([{ orgId: 'org-a', partnerId: null, status: 'active' }]))
      .mockReturnValueOnce(chain([{ id: 'fl-parent' }]))
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: 'org-a' }])) // policy assignments
      .mockReturnValueOnce(deviceChain);

    // dev-1 is governed by this policy; dev-2 is also covered by a closer
    // assignment of a different policy carrying the same inherited automation.
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockImplementation(async (deviceId: string) =>
      deviceId === 'dev-1'
        ? { configPolicyId: 'child-a', deviceOrgId: 'org-1', automations: [{ id: 'cp-auto-1' } as any] }
        : { configPolicyId: 'other-policy', deviceOrgId: 'org-1', automations: [{ id: 'cp-auto-1' } as any] },
    );

    const result = await processTriggerConfigPolicySchedule(jobData);

    expect(result).toEqual({ devicesQueued: 1 });
    const [, payload, opts] = queueAdd.mock.calls[0]!;
    // The devices are recorded on the run row; the job names only the row.
    expect(vi.mocked(recordConfigPolicyAutomationRun)).toHaveBeenCalledWith(expect.objectContaining({
      configPolicyId: 'child-a',
      targetDeviceIds: ['dev-1'],
    }));
    expect((payload as any).targetDeviceIds).toBeUndefined();
    expect((payload as any).runId).toBe('99999999-9999-4999-8999-999999999999');
    expect((payload as any).configPolicyId).toBe('child-a');
    expect(opts!.jobId).toBe('cp-automation-run-cp-auto-1-child-a-202601011000');
    expect(opts!.jobId).not.toContain(':');
  });

  it('skips a device whose automation resolution comes back empty rather than assuming it wins', async () => {
    const deviceChain: any = {
      from: vi.fn(() => deviceChain),
      innerJoin: vi.fn(() => deviceChain),
      where: vi.fn(() => Promise.resolve([{ id: 'dev-1' }])),
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([{ orgId: 'org-a', partnerId: null, status: 'active' }]))
      .mockReturnValueOnce(chain([{ id: 'fl-parent' }]))
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: 'org-a' }])) // policy assignments
      .mockReturnValueOnce(deviceChain);
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue(null);

    expect(await processTriggerConfigPolicySchedule(jobData)).toEqual({
      skipped: 'no_winning_devices',
    });
    expect(queueAdd).not.toHaveBeenCalled();
    // #13622 — no device resolved at all, so no sibling dispatch runs them
    // either: the slot is recorded as failed.
    expect(recordConfigPolicyAutomationRunNotStarted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      reason: expect.stringContaining('could not be resolved'),
      configPolicyId: 'child-a',
      occurrenceKey: 'cp-auto-1:schedule:202601011000',
    }));
    // A failure is not a skip: it carries no skip reason.
    expect(vi.mocked(recordConfigPolicyAutomationRunNotStarted).mock.calls[0]![0].skipReason).toBeUndefined();
  });

  it('records nothing when every device resolves to a DIFFERENT policy (the sibling dispatch runs them)', async () => {
    const deviceChain: any = {
      from: vi.fn(() => deviceChain),
      innerJoin: vi.fn(() => deviceChain),
      where: vi.fn(() => Promise.resolve([{ id: 'dev-1' }])),
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([{ orgId: 'org-a', partnerId: null, status: 'active' }]))
      .mockReturnValueOnce(chain([{ id: 'fl-parent' }]))
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: 'org-a' }])) // policy assignments
      .mockReturnValueOnce(deviceChain);
    vi.mocked(resolveAutomationsForDeviceWithPolicy).mockResolvedValue(
      { configPolicyId: 'other-policy', automations: [{ id: 'cp-auto-1' } as any] } as any,
    );

    expect(await processTriggerConfigPolicySchedule(jobData)).toEqual({ skipped: 'no_winning_devices' });
    expect(recordConfigPolicyAutomationRunNotStarted).not.toHaveBeenCalled();
  });

  it('records a failed slot when the maintenance status of every device could not be checked (#13622)', async () => {
    const deviceChain: any = {
      from: vi.fn(() => deviceChain),
      innerJoin: vi.fn(() => deviceChain),
      where: vi.fn(() => Promise.resolve([{ id: 'dev-1' }, { id: 'dev-2' }])),
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([{ orgId: 'org-a', partnerId: null, status: 'active' }]))
      .mockReturnValueOnce(chain([{ id: 'fl-parent' }]))
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: 'org-a' }])) // policy assignments
      .mockReturnValueOnce(deviceChain);
    const bulkError = new Error('bulk lookup down');
    vi.mocked(resolveMaintenanceSettingsForDevices).mockRejectedValueOnce(bulkError);
    vi.mocked(resolveMaintenanceConfigForDevice).mockRejectedValueOnce(new Error('lookup down'))
      .mockRejectedValueOnce(new Error('lookup down'));

    expect(await processTriggerConfigPolicySchedule(jobData)).toEqual({ skipped: 'all_devices_in_maintenance' });
    expect(captureException).toHaveBeenCalledWith(bulkError);
    expect(queueAdd).not.toHaveBeenCalled();
    expect(recordConfigPolicyAutomationRunNotStarted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      reason: expect.stringContaining('could not be checked'),
      details: expect.objectContaining({ devicesConsidered: 2, maintenanceCheckErrors: 2 }),
    }));
    expect(vi.mocked(recordConfigPolicyAutomationRunNotStarted).mock.calls[0]![0].skipReason).toBeUndefined();
  });

  it('records a skipped slot when every device is in a suppressing maintenance window (#13622, #9900)', async () => {
    const deviceChain: any = {
      from: vi.fn(() => deviceChain),
      innerJoin: vi.fn(() => deviceChain),
      where: vi.fn(() => Promise.resolve([{ id: 'dev-1' }])),
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([{ orgId: 'org-a', partnerId: null, status: 'active' }]))
      .mockReturnValueOnce(chain([{ id: 'fl-parent' }]))
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: 'org-a' }])) // policy assignments
      .mockReturnValueOnce(deviceChain);
    vi.mocked(resolveMaintenanceSettingsForDevices).mockResolvedValueOnce(new Map([['dev-1', {} as any]]));
    vi.mocked(isInMaintenanceWindow).mockReturnValueOnce({ active: true, suppressAutomations: true } as any);

    expect(await processTriggerConfigPolicySchedule(jobData)).toEqual({ skipped: 'all_devices_in_maintenance' });
    expect(recordConfigPolicyAutomationRunNotStarted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'skipped',
      skipReason: 'all_devices_in_maintenance',
      reason: expect.stringContaining('maintenance window'),
      details: expect.objectContaining({ devicesConsidered: 1, maintenanceCheckErrors: 0 }),
    }));
  });

  it('records a skipped slot with no_target_devices when the assignments resolve to no devices (#9900)', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([{ orgId: 'org-a', partnerId: null, status: 'active' }]))
      .mockReturnValueOnce(chain([{ id: 'fl-parent' }]))
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: 'org-a' }])) // policy assignments
      .mockReturnValueOnce(chain([]) as any); // device resolution → none

    expect(await processTriggerConfigPolicySchedule(jobData)).toEqual({ skipped: 'no_target_devices' });
    expect(queueAdd).not.toHaveBeenCalled();
    expect(recordConfigPolicyAutomationRunNotStarted).toHaveBeenCalledWith(expect.objectContaining({
      status: 'skipped',
      skipReason: 'no_target_devices',
      reason: expect.stringContaining('resolve to no devices'),
      configPolicyId: 'child-a',
      occurrenceKey: 'cp-auto-1:schedule:202601011000',
    }));
  });

  it('a failure to record the skipped slot does not fail the job', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(chain([{ orgId: 'org-a', partnerId: null, status: 'archived' }]))
      .mockReturnValueOnce(chain([{ id: 'fl-parent' }]));
    vi.mocked(recordConfigPolicyAutomationRunNotStarted).mockRejectedValueOnce(new Error('insert failed'));

    expect(await processTriggerConfigPolicySchedule(jobData)).toEqual({ skipped: 'config_policy_inactive' });
  });

  it('falls back to the legacy policyId for a job enqueued before this deploy', async () => {
    const { configPolicyId: _dropped, ...legacyJob } = jobData;
    const ownerChain = chain([{ orgId: 'org-a', partnerId: null, status: 'active' }]);
    vi.mocked(db.select)
      .mockReturnValueOnce(automationChain())
      .mockReturnValueOnce(ownerChain)
      .mockReturnValueOnce(chain([{ id: 'fl-parent' }]))
      .mockReturnValueOnce(chain([{ level: 'organization', targetId: 'org-a' }])) // policy assignments
      .mockReturnValueOnce(chain([]) as any);

    await processTriggerConfigPolicySchedule(legacyJob as any);
    expect(ownerChain.from).toHaveBeenCalledWith(configurationPolicies);
    // The fallback must reach the same id `configPolicyId` would have carried —
    // asserting only the table would let the fallback resolve to anything.
    expect(whereLeaves(ownerChain)).toContain('child-a');
  });
});

// The SCHEDULE-stage job id. The run-stage id is covered above and in the
// integration suite, but this one had no coverage at all — and it is half of
// the "both BullMQ job ids carry the assigned policy id" requirement. Without
// the policy in the key, the two children of one inherited automation share a
// schedule job id and BullMQ drops the second dispatch on every tick.
describe('processScanSchedules — schedule-stage job identity', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
    queueAdd.mockClear();
    vi.mocked(scanScheduledAutomations).mockReset();
    // The standalone-automation scan runs first and must find nothing.
    vi.mocked(db.select).mockReturnValueOnce(chain([]) as any);
  });

  it('keys the schedule job on (automation, trigger, assigned policy, slot)', async () => {
    vi.mocked(scanScheduledAutomations).mockResolvedValue([
      candidate('child-a', 'org-a'),
      candidate('child-b', 'org-b'),
    ]);

    await processScanSchedules('2026-01-01T10:00:00.000Z');

    const scheduleJobs = queueAdd.mock.calls.filter(
      ([name]) => name === 'trigger-config-policy-schedule',
    );
    expect(scheduleJobs).toHaveLength(2);

    const jobIds = scheduleJobs.map(([, , opts]) => opts!.jobId);
    expect(new Set(jobIds).size).toBe(2);
    for (const [, payload, opts] of scheduleJobs) {
      const policyId = (payload as any).configPolicyId as string;
      expect(['child-a', 'child-b']).toContain(policyId);
      expect((payload as any).triggerKey).toBe(TRIGGER_KEY);
      expect(opts!.jobId).toBe(`cp-automation-schedule-cp-auto-1-${TRIGGER_KEY}-${policyId}-${(payload as any).slotKey}`);
    }
  });
});
