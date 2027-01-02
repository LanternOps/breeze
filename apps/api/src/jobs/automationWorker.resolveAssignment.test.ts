import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';

// Whether the policy still applies is checked against Postgres (policyRemediationRunSweep.integration.test.ts).
vi.mock('./policyRemediationRunSweep', () => ({ closeRemediationOutOfReach: vi.fn(async () => false) }));
// Unit coverage for automationWorker's config-policy assignment device
// resolution (#2286) — the automation-run sibling of the patch-scheduler
// TOCTOU clamp added in PR #2285 (#2280 review). These tests prove the query
// SHAPE: that a partner-owned library policy's SUBSET assignment resolution
// joins organizations and carries BOTH the target filter and the policy's
// partner clamp in its WHERE predicate, and that an org-owned policy keeps its
// org clamp without the join. The real-Postgres enforcement proof lives in
// __tests__/integration/automationWorkerPartnerResolution.integration.test.ts.

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  withSystemDbAccessContext: <T>(fn: () => Promise<T>) => fn(),
}));

// Thin schema stub — the worker imports many tables but the unit under test
// only references them as opaque column handles passed to the mocked db chain.
vi.mock('../db/schema', () => ({
  configPolicyAssignments: { configPolicyId: 'cpas.configPolicyId', level: 'cpas.level', targetId: 'cpas.targetId' },
  automations: {},
  configPolicyAutomations: {},
  configPolicyEffectiveFeatureLinks: {},
  configurationPolicies: {},
  devices: { id: 'devices.id', orgId: 'devices.orgId', siteId: 'devices.siteId', isEphemeral: 'devices.isEphemeral' },
  deviceGroupMemberships: {
    deviceId: 'deviceGroupMemberships.deviceId',
    groupId: 'deviceGroupMemberships.groupId',
    orgId: 'deviceGroupMemberships.orgId',
  },
  deviceGroups: {
    id: 'deviceGroups.id',
    orgId: 'deviceGroups.orgId',
    partnerId: 'deviceGroups.partnerId',
  },
  organizations: { id: 'organizations.id', partnerId: 'organizations.partnerId' },
}));

// Side-effect-heavy imports the module pulls in at load time — stub so importing
// the worker doesn't spin up Redis/BullMQ or the full resolver graph.
vi.mock('bullmq', () => ({ Queue: class {}, Worker: class {}, Job: class {} }));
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
  resolveMaintenanceConfigForDevice: vi.fn(),
  isInMaintenanceWindow: vi.fn(),
}));
vi.mock('../services/configPolicyAutomationTriggerReads', async () =>
  (await import('../services/__testutils__/automationWorkerModules')).legacyTriggerReadsModule());
vi.mock('../services/automationQuietPeriod', async () =>
  (await import('../services/__testutils__/automationWorkerModules')).quietPeriodOffModule());
vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({})),
  isRedisAvailable: vi.fn(),
}));
vi.mock('../services/bullmqUtils', () => ({ isReusableState: vi.fn() }));
vi.mock('../services/bullmqValidation', () => ({
  assertQueueJobName: vi.fn(),
  parseQueueJobData: vi.fn(),
}));
vi.mock('./queueSchemas', () => ({ automationQueueJobDataSchema: {} }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

// Execution-target field-provenance tiering: `resolveDeviceIdsForAssignment`'s
// `device_group` branch — the resolver that feeds `processTriggerConfigPolicySchedule`
// — reads the group through the shared execution member reader (#13824), which
// judges the group and returns the devices it runs on. Mocked to run every
// requested group on `dev-a` by default; the reader's own semantics are covered
// in services/executionGroupMembers.test.ts.
const mockReadExecutionGroupMembers = vi.fn(async (groupIds: string[], _options?: unknown) => ({
  groups: groupIds.map((groupId) => ({ groupId, source: 'members' as 'members' | 'admissions', deviceIds: ['dev-a'], notAdmitted: 0 })),
  refusedGroups: [] as Array<{ id: string; refusedFields: string[] }>,
}));
vi.mock('../services/executionGroupMembers', () => ({
  readExecutionGroupMembers: (...args: [string[], unknown?]) => mockReadExecutionGroupMembers(...args),
}));
const mockAuditRefusedExecutionGroups = vi.fn();
vi.mock('../services/executionTargetGating', () => ({
  createExecutionTargetScan: () => ({ rows: new Map(), notFound: new Set(), pending: new Map() }),
  auditRefusedExecutionGroups: (...args: unknown[]) => mockAuditRefusedExecutionGroups(...args),
}));

import { __testOnly } from './automationWorker';
import { db } from '../db';
import { organizations, devices, deviceGroups } from '../db/schema';

// Schedule triggers accept a scan time only near the current time; pin the
// clock to this file's fixture slot.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T10:00:20.000Z') });
});
afterEach(() => {
  vi.useRealTimers();
});


const { resolveDeviceIdsForAssignment, processTriggerConfigPolicySchedule } = __testOnly;

// Drizzle's `eq`/`and` build a real SQL AST (queryChunks tree), even though our
// mocked schema columns are plain strings rather than real Column objects —
// `sql\`${left} = ${right}\`` inserts both raw operands directly into
// queryChunks (they don't satisfy isDriverValueEncoder, so neither side gets
// wrapped in a Param). That means the exact identifiers passed to eq()/and()
// are recoverable by walking the tree, which lets a test assert on the ACTUAL
// filter values a `.where(...)` call was built with, instead of trusting a
// mock that returns a fixed row regardless of what was asked for.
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

describe('automationWorker resolveDeviceIdsForAssignment — partner re-clamp (#2286)', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
  });

  it('does NOT partner-clamp an org-owned policy (policyOrgId set) — org clamp only, no join', async () => {
    // The mock chain below has no `.innerJoin`, so attempting the organizations
    // join would throw — proving the org-owned path stays join-free.
    const chain: any = {
      from: vi.fn(() => chain),
      where: vi.fn(() => Promise.resolve([{ id: 'dev-a' }])),
    };
    vi.mocked(db.select).mockReturnValueOnce(chain);

    const ids = await resolveDeviceIdsForAssignment('organization', 'org-x', 'org-x', null);

    expect(ids).toEqual(['dev-a']);
    const whereArgs = collectSqlLeafStrings(chain.where.mock.calls[0][0]);
    expect(whereArgs).toContain('org-x');
  });

  it('re-clamps an ORGANIZATION-level SUBSET assignment on a partner-owned library policy to the policy partner', async () => {
    // Partner-owned policies can carry org/site/group/device SUBSET assignments
    // (#2280 library model); a null policyOrgId is the NORMAL case for those.
    // The target org was partner-scoped at ASSIGN time only — if it's later
    // reparented to a different partner, a stale assignment row must not keep
    // resolving those devices.
    const chain: any = {
      from: vi.fn(() => chain),
      innerJoin: vi.fn(() => chain),
      where: vi.fn(() => Promise.resolve([{ id: 'dev-a' }])),
    };
    vi.mocked(db.select).mockReturnValueOnce(chain);

    const ids = await resolveDeviceIdsForAssignment('organization', 'org-x', null, 'partner-123');

    expect(ids).toEqual(['dev-a']);
    expect(chain.innerJoin).toHaveBeenCalledTimes(1);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    // The where() predicate carries BOTH the target-org filter and the partner
    // clamp — not just one or the other, and not a fixed mock return.
    const whereArgs = collectSqlLeafStrings(chain.where.mock.calls[0][0]);
    expect(whereArgs).toContain('org-x');
    expect(whereArgs).toContain('partner-123');
  });

  it('re-clamps a SITE-level SUBSET assignment on a partner-owned library policy to the policy partner', async () => {
    const chain: any = {
      from: vi.fn(() => chain),
      innerJoin: vi.fn(() => chain),
      where: vi.fn(() => Promise.resolve([{ id: 'dev-a' }])),
    };
    vi.mocked(db.select).mockReturnValueOnce(chain);

    const ids = await resolveDeviceIdsForAssignment('site', 'site-x', null, 'partner-123');

    expect(ids).toEqual(['dev-a']);
    expect(chain.innerJoin).toHaveBeenCalledTimes(1);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    const whereArgs = collectSqlLeafStrings(chain.where.mock.calls[0][0]);
    expect(whereArgs).toContain('site-x');
    expect(whereArgs).toContain('partner-123');
  });

  it('re-clamps a DEVICE_GROUP-level SUBSET assignment on a partner-owned library policy to the policy partner', async () => {
    const chain: any = {
      from: vi.fn(() => chain),
      innerJoin: vi.fn(() => chain),
      where: vi.fn(() => Promise.resolve([{ id: 'dev-a' }])),
    };
    vi.mocked(db.select).mockReturnValueOnce(chain);

    const ids = await resolveDeviceIdsForAssignment('device_group', 'group-x', null, 'partner-123');

    expect(ids).toEqual(['dev-a']);
    // The reader's devices, selected from devices: organizations for the
    // partner re-clamp, then the group with its owner checked against the
    // device's org (#3182).
    expect(chain.from).toHaveBeenCalledWith(devices);
    expect(chain.innerJoin).toHaveBeenCalledTimes(2);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    expect(chain.innerJoin.mock.calls[1][0]).toBe(deviceGroups);
    const owner = collectSqlLeafStrings(chain.innerJoin.mock.calls[1][1]);
    expect(owner).toContain('group-x');
    expect(owner).toContain(deviceGroups.partnerId);
    const ownerSql = new PgDialect().sqlToQuery(chain.innerJoin.mock.calls[1][1]).sql;
    expect(ownerSql).toContain('IS NULL AND');
    expect(ownerSql).toContain('(SELECT');
    expect(owner).toContain(organizations.partnerId);
    expect(owner).toContain(devices.orgId);
    const whereArgs = collectSqlLeafStrings(chain.where.mock.calls[0][0]);
    expect(whereArgs).toContain('partner-123');
    expect(whereArgs).toContain(devices.isEphemeral);
    expect(new PgDialect().sqlToQuery(chain.where.mock.calls[0][0]).params).toEqual(expect.arrayContaining([['dev-a'], false]));
  });

  it('#3182 — device_group owner check ties the group to the org the device sits in (org-owned branch)', async () => {
    // Structurally parallel to the partner-clamp test above, but exercises the
    // OTHER device_group branch (policyOrgId set, no partner re-clamp) so there
    // is exactly one join to inspect. An org group must share the device's
    // org; a partner group must belong to that org's partner.
    const chain: any = {
      from: vi.fn(() => chain),
      innerJoin: vi.fn(() => chain),
      // Empty result simulates what a real DB would return once the owner
      // check filters out a device whose org does not own the group.
      where: vi.fn(() => Promise.resolve([])),
    };
    vi.mocked(db.select).mockReturnValueOnce(chain);

    const ids = await resolveDeviceIdsForAssignment('device_group', 'group-x', 'org-y', null);

    expect(ids).toEqual([]);
    expect(chain.innerJoin).toHaveBeenCalledTimes(1);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(deviceGroups);

    const groupJoinArgs = collectSqlLeafStrings(chain.innerJoin.mock.calls[0][1]);
    expect(groupJoinArgs).toContain(deviceGroups.id);
    expect(groupJoinArgs).toContain('group-x');
    expect(groupJoinArgs).toContain(deviceGroups.orgId);
    expect(groupJoinArgs).toContain(devices.orgId);

    const whereArgs = collectSqlLeafStrings(chain.where.mock.calls[0][0]);
    expect(whereArgs).toContain(devices.orgId);
    expect(whereArgs).toContain('org-y');
    expect(whereArgs).toContain(devices.isEphemeral);
  });

  it('re-clamps a DEVICE-level SUBSET assignment on a partner-owned library policy to the policy partner', async () => {
    // The device branch additionally chains .limit(1) after .where(), unlike
    // the site/device_group/organization branches above.
    const chain: any = {
      from: vi.fn(() => chain),
      innerJoin: vi.fn(() => chain),
      where: vi.fn(() => chain),
      limit: vi.fn(() => Promise.resolve([{ id: 'dev-a' }])),
    };
    vi.mocked(db.select).mockReturnValueOnce(chain);

    const ids = await resolveDeviceIdsForAssignment('device', 'dev-x', null, 'partner-123');

    expect(ids).toEqual(['dev-a']);
    expect(chain.innerJoin).toHaveBeenCalledTimes(1);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    const whereArgs = collectSqlLeafStrings(chain.where.mock.calls[0][0]);
    expect(whereArgs).toContain('dev-x');
    expect(whereArgs).toContain('partner-123');
  });

  it('resolves a partner-level assignment via a single organizations join on the target partner', async () => {
    const chain: any = {
      from: vi.fn(() => chain),
      innerJoin: vi.fn(() => chain),
      where: vi.fn(() => Promise.resolve([{ id: 'dev-a' }, { id: 'dev-b' }])),
    };
    vi.mocked(db.select).mockReturnValueOnce(chain);

    const ids = await resolveDeviceIdsForAssignment('partner', 'partner-123', null, 'partner-123');

    expect(ids).toEqual(['dev-a', 'dev-b']);
    expect(chain.innerJoin).toHaveBeenCalledTimes(1);
    expect(chain.innerJoin.mock.calls[0][0]).toBe(organizations);
    const whereArgs = collectSqlLeafStrings(chain.where.mock.calls[0][0]);
    expect(whereArgs).toContain('partner-123');
  });

  it('clamps an org-owned policy subset resolution to the POLICY org even when the target differs (cross-org forge)', async () => {
    // Target id and policyOrgId are deliberately DIFFERENT strings so this
    // test fails if the `if (policyOrgId) conditions.push(...)` clamp is
    // dropped — the org-owned tests above use the same id for both and
    // cannot distinguish the target filter from the org clamp.
    const chain: any = {
      from: vi.fn(() => chain),
      where: vi.fn(() => Promise.resolve([])),
    };
    vi.mocked(db.select).mockReturnValueOnce(chain);

    const ids = await resolveDeviceIdsForAssignment('site', 'site-x', 'org-y', null);

    expect(ids).toEqual([]);
    const whereArgs = collectSqlLeafStrings(chain.where.mock.calls[0][0]);
    expect(whereArgs).toContain('site-x');
    expect(whereArgs).toContain('org-y');
  });

  it('returns [] for an unknown assignment level without querying', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ids = await resolveDeviceIdsForAssignment('bogus', 'x', null, null);
    expect(ids).toEqual([]);
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('refuses a device_group assignment whose rules reference an execution-refused field, without querying devices', async () => {
    mockReadExecutionGroupMembers.mockResolvedValueOnce({
      groups: [],
      refusedGroups: [{ id: 'group-x', refusedFields: ['hostname'] }],
    });

    const ids = await resolveDeviceIdsForAssignment('device_group', 'group-x', 'org-y', null);

    expect(ids).toEqual([]);
    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith(
      'org-y',
      'automation_schedule.execution_target_refused_agent_reported_fields',
      [{ id: 'group-x', refusedFields: ['hostname'] }],
      { partnerId: null },
    );
    // No device query — the group was refused before resolution.
    expect(db.select).not.toHaveBeenCalled();
  });

  it('attributes the refusal audit of a partner-wide policy to its partner (#13521)', async () => {
    const refused = [{ id: 'group-x', refusedFields: ['hostname'] }];
    mockReadExecutionGroupMembers.mockResolvedValueOnce({ groups: [], refusedGroups: refused });

    await resolveDeviceIdsForAssignment('device_group', 'group-x', null, 'partner-p');

    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith(
      null,
      'automation_schedule.execution_target_refused_agent_reported_fields',
      refused,
      { partnerId: 'partner-p' },
    );
  });
});

// #13824: an automation run grants a capability, so a device_group assignment
// runs on the devices of the groups the shared execution member reader returns
// (accepted groups' stored members; a reviewed group's admitted devices once
// reviewed groups run), never on a refused group's stored members.
describe('automationWorker resolveDeviceIdsForAssignment — device_group through the shared member reader', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
    mockReadExecutionGroupMembers.mockClear();
    mockAuditRefusedExecutionGroups.mockClear();
  });

  function deviceChain(rows: Array<{ id: string }>) {
    const chain: any = {
      from: vi.fn(() => chain),
      innerJoin: vi.fn(() => chain),
      where: vi.fn(() => Promise.resolve(rows)),
    };
    vi.mocked(db.select).mockReturnValueOnce(chain);
    return chain;
  }

  it('capability: runs on the reader\'s execution groups, sharing the run\'s scan', async () => {
    mockReadExecutionGroupMembers.mockResolvedValueOnce({
      groups: [{ groupId: 'group-x', source: 'members', deviceIds: ['dev-a', 'dev-b'], notAdmitted: 0 }],
      refusedGroups: [],
    });
    const chain = deviceChain([{ id: 'dev-a' }, { id: 'dev-b' }]);
    const scan = { rows: new Map(), notFound: new Set(), pending: new Map() } as any;

    const ids = await resolveDeviceIdsForAssignment('device_group', 'group-x', 'org-y', null, scan);

    expect(ids).toEqual(['dev-a', 'dev-b']);
    expect(mockReadExecutionGroupMembers).toHaveBeenCalledTimes(1);
    expect(mockReadExecutionGroupMembers).toHaveBeenCalledWith(['group-x'], { scan });
    expect((mockReadExecutionGroupMembers.mock.calls[0]?.[1] as { scan: unknown }).scan).toBe(scan);
    expect(chain.from).toHaveBeenCalledWith(devices);
    // The reader's ids travel as ONE array parameter, with the Quick Support
    // exclusion and the policy org clamp.
    const where = new PgDialect().sqlToQuery(chain.where.mock.calls[0][0]);
    expect(where.sql).toContain('= ANY(');
    expect(where.sql).toContain('::uuid[]');
    expect(where.params).toEqual(expect.arrayContaining([['dev-a', 'dev-b'], false, 'org-y']));
    expect(where.params).toContain(devices.isEphemeral);
  });

  it('capability: a reviewed group\'s admitted devices keep the owner check, clamp and ephemeral filter', async () => {
    mockReadExecutionGroupMembers.mockResolvedValueOnce({
      groups: [{ groupId: 'group-r', source: 'admissions', deviceIds: ['dev-c'], notAdmitted: 2 }],
      refusedGroups: [],
    });
    const chain = deviceChain([{ id: 'dev-c' }]);

    const ids = await resolveDeviceIdsForAssignment('device_group', 'group-r', null, 'partner-123');

    expect(ids).toEqual(['dev-c']);
    expect(chain.innerJoin.mock.calls.map((call: unknown[]) => call[0])).toEqual([organizations, deviceGroups]);
    const owner = collectSqlLeafStrings(chain.innerJoin.mock.calls[1][1]);
    expect(owner).toContain('group-r');
    expect(owner).toContain(devices.orgId);
    const where = new PgDialect().sqlToQuery(chain.where.mock.calls[0][0]);
    expect(where.params).toEqual(expect.arrayContaining([['dev-c'], false, 'partner-123']));
  });

  it('a group the reader runs on no device resolves [] without a device query', async () => {
    mockReadExecutionGroupMembers.mockResolvedValueOnce({
      groups: [{ groupId: 'group-x', source: 'members', deviceIds: [], notAdmitted: 0 }],
      refusedGroups: [],
    });

    const ids = await resolveDeviceIdsForAssignment('device_group', 'group-x', 'org-y', null);

    expect(ids).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
    expect(mockAuditRefusedExecutionGroups).not.toHaveBeenCalled();
  });

  it('audits the reader\'s refusals with the automation schedule action', async () => {
    const refused = [{ id: 'group-x', refusedFields: ['tags'] }];
    mockReadExecutionGroupMembers.mockResolvedValueOnce({ groups: [], refusedGroups: refused });

    const ids = await resolveDeviceIdsForAssignment('device_group', 'group-x', 'org-y', null);

    expect(ids).toEqual([]);
    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledTimes(1);
    expect(mockAuditRefusedExecutionGroups).toHaveBeenCalledWith(
      'org-y',
      'automation_schedule.execution_target_refused_agent_reported_fields',
      refused,
      { partnerId: null },
    );
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('processTriggerConfigPolicySchedule — run-time policy-owner load (#2286)', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
  });

  const jobData = {
    type: 'trigger-config-policy-schedule',
    configPolicyAutomationId: 'cp-auto-1',
    slotKey: '202601011000',
    scanAt: '2026-01-01T10:00:00.000Z',
    // #5080: the assigned policy travels with the dispatch; the run-time clamp
    // reads ownership by THIS id instead of reverse-mapping the feature link.
    configPolicyId: 'policy-x',
    policyId: 'policy-x',
    assignmentTargets: [{ level: 'organization', targetId: 'org-x' }],
  } as any;

  it("skips with 'config_policy_not_found' when the assigned policy resolves nothing", async () => {
    // Chain 1: cpAutomation lookup — found and enabled.
    const cpChain: any = {
      from: vi.fn(() => cpChain),
      where: vi.fn(() => cpChain),
      limit: vi.fn(() => Promise.resolve([{ id: 'cp-auto-1', featureLinkId: 'fl-1', triggerType: 'schedule', cronExpression: '0 10 * * *', timezone: 'UTC' }])),
    };
    // Chain 2: policy-owner load by assigned id — empty (policy deleted between
    // enqueue and run; race window only, given FK cascades).
    const ownerChain: any = {
      from: vi.fn(() => ownerChain),
      innerJoin: vi.fn(() => ownerChain),
      where: vi.fn(() => ownerChain),
      limit: vi.fn(() => Promise.resolve([])),
    };
    vi.mocked(db.select).mockReturnValueOnce(cpChain).mockReturnValueOnce(ownerChain);

    const result = await processTriggerConfigPolicySchedule(jobData);

    expect(result).toEqual({ skipped: 'config_policy_not_found' });
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(2);
  });

  it('threads the LOADED policy ownership into device resolution (partner clamp reaches the resolver)', async () => {
    // This is the seam that wires the clamp into the run path: if a refactor
    // dropped the policy-owner load or passed (null, null) through, the
    // resolver-level tests above would stay green while the TOCTOU hole
    // silently reopened. Prove the partnerId loaded from the DB (NOT from job
    // data — the job carries no ownership) lands in the resolver's WHERE.
    const cpChain: any = {
      from: vi.fn(() => cpChain),
      where: vi.fn(() => cpChain),
      limit: vi.fn(() => Promise.resolve([{ id: 'cp-auto-1', featureLinkId: 'fl-1', triggerType: 'schedule', cronExpression: '0 10 * * *', timezone: 'UTC' }])),
    };
    // Partner-owned library policy: orgId null, partnerId set.
    const ownerChain: any = {
      from: vi.fn(() => ownerChain),
      where: vi.fn(() => ownerChain),
      limit: vi.fn(() => Promise.resolve([{ orgId: null, partnerId: 'partner-123', status: 'active' }])),
    };
    // Chain 3: the effectiveness check — the automation's link is still
    // effective for the assigned policy (#5080).
    const effectiveChain: any = {
      from: vi.fn(() => effectiveChain),
      where: vi.fn(() => effectiveChain),
      limit: vi.fn(() => Promise.resolve([{ id: 'fl-1' }])),
    };
    // Chain 4: the resolver's clamped organization branch. Resolves no devices
    // so the handler stops at 'no_target_devices' — before the maintenance
    // filter and BullMQ enqueue, which are irrelevant to this seam.
    const resolveChain: any = {
      from: vi.fn(() => resolveChain),
      innerJoin: vi.fn(() => resolveChain),
      where: vi.fn(() => Promise.resolve([])),
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(cpChain)
      .mockReturnValueOnce(ownerChain)
      .mockReturnValueOnce(effectiveChain)
      .mockReturnValueOnce({ from: vi.fn(function (this: unknown) { return this; }), where: vi.fn(() => Promise.resolve([{ level: 'organization', targetId: 'org-x' }])) } as any)
      .mockReturnValueOnce(resolveChain);

    const result = await processTriggerConfigPolicySchedule(jobData);

    expect(result).toEqual({ skipped: 'no_target_devices' });
    // Partner-owned → the subset branch re-clamps via the organizations join.
    expect(resolveChain.innerJoin).toHaveBeenCalledTimes(1);
    expect(resolveChain.innerJoin.mock.calls[0][0]).toBe(organizations);
    const whereArgs = collectSqlLeafStrings(resolveChain.where.mock.calls[0][0]);
    expect(whereArgs).toContain('org-x');
    expect(whereArgs).toContain('partner-123');
  });
});
