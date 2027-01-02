import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------
// #1896 — patchSchedulerWorker.scanAndCreateJobs must NOT run the whole scan
// (policies → assignments → devices → maintenance checks → insert) inside ONE
// held system DB context. That single open transaction pinned a pooled
// connection for the entire multi-policy/device scan (#1105 conn-hold pattern).
// The fix gives each DB touch its OWN short context. We track context depth and
// assert: every DB op (and each chunk of the maintenance read) runs at
// depth 1, depth never nests beyond 1, and many separate contexts are opened —
// i.e. no single context spans the scan.
// ---------------------------------------------------------------------------

let contextDepth = 0;
const dbCallDepths: number[] = [];
const maintenanceDepths: number[] = [];
let contextOpenCount = 0;
let maxDepth = 0;
let selectResults: unknown[][] = [];
// What the patch_jobs insert returns: the new row, or none when the occurrence
// key already holds a job (ON CONFLICT DO NOTHING).
let insertReturns: unknown[] = [{ id: 'job-1' }];
const insertChains: Array<Record<string, ReturnType<typeof vi.fn>>> = [];
// Statements the scheduler sends through db.execute (the occurrence insert).
const executedStatements: unknown[] = [];

function chain(result: unknown) {
  const c: Record<string, unknown> = {};
  for (const m of [
    'from', 'where', 'limit', 'values', 'returning',
    'set', 'onConflictDoNothing', 'onConflictDoUpdate', 'innerJoin', 'leftJoin',
  ]) {
    c[m] = vi.fn(() => c);
  }
  (c as { then: unknown }).then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return c;
}

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => {
      dbCallDepths.push(contextDepth);
      return chain(selectResults.shift() ?? []);
    }),
    insert: vi.fn(() => {
      dbCallDepths.push(contextDepth);
      const c = chain(insertReturns);
      insertChains.push(c as Record<string, ReturnType<typeof vi.fn>>);
      return c;
    }),
    execute: vi.fn(async (statement: unknown) => {
      dbCallDepths.push(contextDepth);
      executedStatements.push(statement);
      return insertReturns;
    }),
    update: vi.fn(() => {
      dbCallDepths.push(contextDepth);
      return chain(undefined);
    }),
    delete: vi.fn(() => {
      dbCallDepths.push(contextDepth);
      return chain(undefined);
    }),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    contextOpenCount += 1;
    contextDepth += 1;
    maxDepth = Math.max(maxDepth, contextDepth);
    try {
      return await fn();
    } finally {
      contextDepth -= 1;
    }
  }),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../db/schema', () => ({
  configurationPolicies: { id: 'cp.id', name: 'cp.name', orgId: 'cp.orgId', status: 'cp.status' },
  configPolicyEffectiveFeatureLinks: { id: 'fl.id', configPolicyId: 'fl.cpId', featureType: 'fl.type' },
  configPolicyAssignments: { configPolicyId: 'a.cpId', level: 'a.level', targetId: 'a.targetId' },
  patchJobs: { id: 'pj.id', configPolicyId: 'pj.cpId', orgId: 'pj.orgId', createdAt: 'pj.createdAt' },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    isEphemeral: 'devices.isEphemeral',
    deviceRole: 'devices.deviceRole',
    osType: 'devices.osType',
  },
  deviceGroupMemberships: { deviceId: 'dgm.deviceId', groupId: 'dgm.groupId', orgId: 'dgm.orgId' },
  deviceGroups: { id: 'dg.id', orgId: 'dg.orgId' },
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partnerId',
    settings: 'organizations.settings',
    type: 'organizations.type',
  },
  partners: { id: 'partners.id', timezone: 'partners.timezone', settings: 'partners.settings' },
  sites: { id: 'sites.id', timezone: 'sites.timezone' },
}));

// Each read's context, by its number, so two chunks in one context would show.
const maintenanceContexts: number[] = [];
const resolveMaintenanceSettingsForDevices = vi.fn(async (_deviceIds: readonly string[]) => {
  maintenanceDepths.push(contextDepth);
  maintenanceContexts.push(contextOpenCount);
  return new Map<string, null>();
});
vi.mock('../services/maintenanceWindowBatch', () => ({ resolveMaintenanceSettingsForDevices }));
const winnerDepths: number[] = [];
type Winner = { configPolicyId: string; featurePolicyId: string | null; assignmentLevel: string } | null;
let winnerFor: (deviceId: string) => Winner = () => null;
const resolvePatchPolicyWinnersForDevices = vi.fn(async (deviceIds: readonly string[]) => {
  winnerDepths.push(contextDepth);
  return new Map(deviceIds.map((id) => [id, winnerFor(id)] as const));
});
vi.mock('../services/featureConfigResolver', async (importActual) => ({
  // The real role/OS predicate (pure) is used by the shared assignment resolver.
  matchesRoleOsFilter: (await importActual<typeof import('../services/featureConfigResolver')>()).matchesRoleOsFilter,
  maintenanceWindowStatusOf: (await importActual<typeof import('../services/featureConfigResolver')>()).maintenanceWindowStatusOf,
  resolvePatchPolicyWinnersForDevices,
}));

const loadPolicyLocalPatchConfig = vi.fn(async () => ({
  ring: { valid: true, ringId: 'ring-1', classification: 'ok' },
  settings: { scheduleFrequency: 'daily', scheduleTime: '02:00' },
}));
vi.mock('../services/configPolicyPatching', () => ({
  backfillMissingPatchSettings: vi.fn(),
  listAllPatchInventory: vi.fn(),
  loadPolicyLocalPatchConfig,
  summarizePatchInventory: vi.fn(),
}));

const selectStaleScheduledJobIds = vi.fn(async () => {
  dbCallDepths.push(contextDepth);
  return [];
});
vi.mock('./patchJobExecutor', () => ({
  enqueuePatchJob: vi.fn(),
  selectStaleScheduledJobIds,
  filterOrphanedJobIds: vi.fn(async () => []),
}));

vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/patchJobFinalizer', () => ({ finalizePatchJobDevice: vi.fn() }));
vi.mock('../services/sensitiveCommandPayload', () => ({
  terminalPayloadErasureSet: vi.fn(() => ({ payload: null })),
}));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/patchJobSnapshot', () => ({ buildPatchesSnapshot: vi.fn(() => ({})) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('bullmq', () => ({ Queue: class {}, Worker: class {}, Job: class {} }));

const { captureException } = await import('../services/sentry');
const { __testOnly } = await import('./patchSchedulerWorker');

const { scanAndCreateJobs } = __testOnly;

describe('patchSchedulerWorker.scanAndCreateJobs — DB context boundaries (#1896)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // 02:00 UTC so a daily/02:00 schedule for a UTC device is due now.
    vi.setSystemTime(new Date('2026-06-25T02:00:00.000Z'));
    contextDepth = 0;
    contextOpenCount = 0;
    maxDepth = 0;
    dbCallDepths.length = 0;
    maintenanceDepths.length = 0;
    maintenanceContexts.length = 0;
    winnerDepths.length = 0;
    winnerFor = () => null;
    selectResults = [];
    insertReturns = [{ id: 'job-1' }];
    insertChains.length = 0;
    executedStatements.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Two scans in different processes can both pass the existence read for the
  // same due occurrence. The occurrence key is unique in the database over
  // rows the scheduler marks: the insert that loses does nothing, and the scan
  // neither counts nor enqueues it. These cases run the scheduler itself and
  // read the statement it sends.
  function occurrenceInsert(): { sql: string; params: unknown[] } {
    const inserts = executedStatements
      .map((statement) => new PgDialect().sqlToQuery(statement as SQL))
      .filter((q) => /insert into patch_jobs/i.test(q.sql));
    expect(inserts).toHaveLength(1);
    const text = inserts[0]!.sql.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').toLowerCase();
    return { sql: text, params: inserts[0]!.params };
  }

  it('marks the occurrence job so the occurrence index covers it', async () => {
    selectResults = dueOnePolicyOneDevice();

    const result = await scanAndCreateJobs();

    expect(result.created).toBe(1);
    const targets = occurrenceInsert().params
      .filter((p): p is string => typeof p === 'string' && p.startsWith('{'))
      .map((p) => JSON.parse(p) as Record<string, unknown>)
      .find((t) => 'scheduleOccurrenceKey' in t);
    expect(targets).toMatchObject({
      resolvedTimezone: 'UTC',
      scheduleOccurrenceKey: '2026-06-25T02:00',
      scheduleOccurrenceUnique: true,
    });
    expect(result.enqueueJobIds).toEqual(['job-1']);
  });

  it('does nothing only on a conflict of the occurrence index, named as the conflict target', async () => {
    selectResults = dueOnePolicyOneDevice();

    await scanAndCreateJobs();

    expect(occurrenceInsert().sql).toContain(
      ("on conflict (org_id, config_policy_id, (targets->>'resolvedTimezone'), (targets->>'scheduleOccurrenceKey')) " +
        "where (targets->>'scheduleOccurrenceUnique') = 'true' do nothing").toLowerCase(),
    );
  });

  it('creates and enqueues nothing when another scan already created the occurrence job', async () => {
    selectResults = dueOnePolicyOneDevice();
    insertReturns = [];

    const result = await scanAndCreateJobs();

    occurrenceInsert();
    expect(result.created).toBe(0);
    expect(result.enqueueJobIds).toEqual([]);
  });

  it('runs each DB op (incl. maintenance read) in its own short context — no single context spans the scan', async () => {
    selectResults = [
      // 1. patchPoliciesWithSchedules
      [{ configPolicyId: 'cp-1', policyName: 'Daily Patch', policyOrgId: 'org-1', featureLinkId: 'fl-1' }],
      // 2. assignments
      [{ level: 'device', targetId: 'dev-1' }],
      // 3. resolveDeviceIdsForAssignment (device case)
      [{ id: 'dev-1', deviceRole: 'workstation', osType: 'windows' }],
      // 4. loadDeviceSchedulingContexts (join) — UTC device so 02:00 schedule is due
      [{ deviceId: 'dev-1', orgId: 'org-1', siteTimezone: 'UTC', orgSettings: null, partnerTimezone: null, partnerSettings: null }],
      // 5. hasExistingOccurrenceJob — none exists yet
      [],
    ];

    const result = await scanAndCreateJobs();

    // The due path completed end-to-end (proves we exercised maintenance + insert).
    expect(result.created).toBe(1);
    expect(resolveMaintenanceSettingsForDevices).toHaveBeenCalledWith(['dev-1']);

    // Every DB read/write ran inside a context...
    expect(dbCallDepths.length).toBeGreaterThan(0);
    for (const depth of dbCallDepths) expect(depth).toBe(1);
    // ...including the maintenance read and the #9632 winner lookup.
    expect(maintenanceDepths).toEqual([1]);
    expect(resolvePatchPolicyWinnersForDevices).toHaveBeenCalledWith(['dev-1']);
    expect(winnerDepths).toEqual([1]);
    // No nesting: depth never exceeded 1 (i.e. no big outer wrapper around the scan).
    expect(maxDepth).toBe(1);
    // Many SEPARATE short contexts were opened — not one spanning the whole scan.
    expect(contextOpenCount).toBeGreaterThanOrEqual(5);
  });

  // #9632: closest level wins. The due-path fixture above, with the device's
  // winning patch policy set per case.
  function dueOnePolicyOneDevice() {
    return [
      [{ configPolicyId: 'cp-1', policyName: 'Broad', policyOrgId: 'org-1', featureLinkId: 'fl-1' }],
      [{ level: 'organization', targetId: 'org-1' }],
      [{ id: 'dev-1', deviceRole: 'workstation', osType: 'windows' }],
      [{ deviceId: 'dev-1', orgId: 'org-1', siteTimezone: 'UTC', orgSettings: null, partnerTimezone: null, partnerSettings: null }],
      [],
    ];
  }

  // A job from before the update holds the name that the zone had then.
  it.each([
    ['none for the same zone under its former name', 'Asia/Calcutta', 0],
    ['one when the job there is of another zone', 'Asia/Dubai', 1],
  ])('creates %s', async (_label, resolvedTimezone, created) => {
    vi.setSystemTime(new Date('2026-06-24T20:30:00.000Z')); // 02:00 on 25 June in India
    const [policies, assignments, found, contexts] = dueOnePolicyOneDevice();
    selectResults = [
      policies!, assignments!, found!,
      [{ ...(contexts![0] as object), siteTimezone: 'Asia/Calcutta' }],
      [{ id: 'job-0', targets: { resolvedTimezone, scheduleOccurrenceKey: '2026-06-25T02:00' } }],
    ];

    expect((await scanAndCreateJobs()).created).toBe(created);
  });

  function dueOnePolicyManyDevices(ids: string[]) {
    const [policies, assignments, , , existing] = dueOnePolicyOneDevice();
    return [
      policies!,
      assignments!,
      ids.map((id) => ({ id, deviceRole: 'workstation', osType: 'windows' })),
      ids.map((deviceId) => ({ deviceId, orgId: 'org-1', siteTimezone: 'UTC', orgSettings: null, partnerTimezone: null, partnerSettings: null })),
      existing!,
    ];
  }
  const manyIds = Array.from({ length: 1001 }, (_, i) => `dev-${i}`);

  it('reads the maintenance windows of at most 500 devices per context', async () => {
    selectResults = dueOnePolicyManyDevices(manyIds);

    const result = await scanAndCreateJobs();

    expect(result.created).toBe(1);
    expect(resolveMaintenanceSettingsForDevices.mock.calls.map(([ids]) => ids.length)).toEqual([500, 500, 1]);
    expect(resolveMaintenanceSettingsForDevices.mock.calls.flatMap(([ids]) => ids)).toEqual(manyIds);
    expect(maintenanceDepths).toEqual([1, 1, 1]);
    expect(new Set(maintenanceContexts).size).toBe(3);
  });

  it('creates no job when a later chunk of the maintenance read fails', async () => {
    selectResults = dueOnePolicyManyDevices(manyIds);
    resolveMaintenanceSettingsForDevices.mockResolvedValueOnce(new Map()).mockRejectedValueOnce(new Error('remaining connection slots'));

    const result = await scanAndCreateJobs();

    expect(result.created).toBe(0);
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error), undefined, { org_id: 'org-1' }, { fingerprint: ['patch-scheduler', 'policy-failed'] },
    );
  });

  it('does not schedule a device whose patch settings are won by a different (closer) policy (#9632)', async () => {
    selectResults = dueOnePolicyOneDevice();
    winnerFor = () => ({ configPolicyId: 'cp-pilot', featurePolicyId: 'ring-pilot', assignmentLevel: 'device_group' });

    const result = await scanAndCreateJobs();

    expect(result.created).toBe(0);
    // Dropped before the maintenance read and the insert.
    expect(resolveMaintenanceSettingsForDevices).not.toHaveBeenCalled();
  });

  it('schedules the device when this policy is its winner (#9632)', async () => {
    selectResults = dueOnePolicyOneDevice();
    winnerFor = () => ({ configPolicyId: 'cp-1', featurePolicyId: 'ring-1', assignmentLevel: 'organization' });

    const result = await scanAndCreateJobs();

    expect(result.created).toBe(1);
  });

  it('retries a transient winner-lookup failure inside the due minute and still schedules (#9632)', async () => {
    selectResults = dueOnePolicyOneDevice();
    winnerFor = () => ({ configPolicyId: 'cp-1', featurePolicyId: 'ring-1', assignmentLevel: 'organization' });
    resolvePatchPolicyWinnersForDevices.mockRejectedValueOnce(new Error('remaining connection slots'));

    const pending = scanAndCreateJobs();
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(resolvePatchPolicyWinnersForDevices).toHaveBeenCalledTimes(2);
    expect(result.created).toBe(1);
    expect(captureException).not.toHaveBeenCalled();
  });

  it('fails closed and reports to Sentry when every winner-lookup attempt fails (#9632)', async () => {
    selectResults = dueOnePolicyOneDevice();
    for (let i = 0; i < 3; i += 1) {
      resolvePatchPolicyWinnersForDevices.mockRejectedValueOnce(new Error('remaining connection slots'));
    }

    const pending = scanAndCreateJobs();
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(resolvePatchPolicyWinnersForDevices).toHaveBeenCalledTimes(3);
    expect(result.created).toBe(0);
    expect(resolveMaintenanceSettingsForDevices).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      undefined,
      { patch_scheduler_stage: 'closest_wins_resolve_failed' },
      { fingerprint: ['patch-scheduler', 'closest-wins-resolve-failed'] },
    );
  });

  it('spends the retries once per tick: a second due policy tries the failing lookup once, without waiting (#9632)', async () => {
    selectResults = [
      [
        { configPolicyId: 'cp-1', policyName: 'Broad', policyOrgId: 'org-1', featureLinkId: 'fl-1' },
        { configPolicyId: 'cp-2', policyName: 'Other', policyOrgId: 'org-2', featureLinkId: 'fl-2' },
      ],
      // cp-1: assignments, expansion, scheduling contexts, occurrence check
      [{ level: 'organization', targetId: 'org-1' }],
      [{ id: 'dev-1', deviceRole: 'workstation', osType: 'windows' }],
      [{ deviceId: 'dev-1', orgId: 'org-1', siteTimezone: 'UTC', orgSettings: null, partnerTimezone: null, partnerSettings: null }],
      [],
      // cp-2: the same for its own device
      [{ level: 'organization', targetId: 'org-2' }],
      [{ id: 'dev-2', deviceRole: 'workstation', osType: 'windows' }],
      [{ deviceId: 'dev-2', orgId: 'org-2', siteTimezone: 'UTC', orgSettings: null, partnerTimezone: null, partnerSettings: null }],
      [],
    ];
    for (let i = 0; i < 4; i += 1) {
      resolvePatchPolicyWinnersForDevices.mockRejectedValueOnce(new Error('remaining connection slots'));
    }

    const pending = scanAndCreateJobs();
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(resolvePatchPolicyWinnersForDevices).toHaveBeenCalledTimes(4); // 3 for cp-1, then 1 for cp-2
    expect(result.created).toBe(0);
    expect(captureException).toHaveBeenCalledTimes(2);
  });

  it('leaves the device out and reports to Sentry when the closer winner cannot be scheduled (#9632, #8678)', async () => {
    selectResults = dueOnePolicyOneDevice();
    winnerFor = () => ({ configPolicyId: 'cp-pilot', featurePolicyId: 'ring-gone', assignmentLevel: 'device_group' });
    // First load: cp-1 in the scan loop (valid). Second: the winner cp-pilot (disabled ring).
    loadPolicyLocalPatchConfig
      .mockImplementationOnce(async () => ({
        ring: { valid: true, ringId: 'ring-1', classification: 'ok' },
        settings: { scheduleFrequency: 'daily', scheduleTime: '02:00' },
      }))
      .mockImplementationOnce(async () => ({
        ring: { valid: false, ringId: 'ring-gone', classification: 'disabled_ring' },
        settings: { scheduleFrequency: 'daily', scheduleTime: '02:00' },
      }));

    const result = await scanAndCreateJobs();

    expect(result.created).toBe(0);
    expect(loadPolicyLocalPatchConfig).toHaveBeenCalledWith('cp-pilot');
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      undefined,
      { patch_scheduler_stage: 'closest_wins_winner_unschedulable' },
      { fingerprint: ['patch-scheduler', 'closest-wins-winner-unschedulable'] },
    );
  });

  // BREEZE-1A. A failed orphan-recovery read yields an EMPTY stale-jobs list,
  // which downstream cannot tell apart from "nothing is orphaned" — so the
  // sweep looked complete and cleared every reconcile streak, holding the
  // stall escalation permanently out of reach under exactly the DB pressure
  // that causes the read to fail. Reporting it to Sentry (which the previous
  // revision did) does not fix that; the caller has to be TOLD the answer is
  // incomplete.
  it('marks the stale-jobs read incomplete when it fails, instead of returning a clean empty list', async () => {
    selectResults = [[]]; // no due policies — we only care about the reconcile read
    selectStaleScheduledJobIds.mockRejectedValueOnce(new Error('remaining connection slots'));

    const result = await scanAndCreateJobs();

    expect(result.staleScheduledJobs).toEqual([]);
    expect(result.staleScheduledJobsComplete).toBe(false);
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      undefined,
      { patch_reconcile_stage: 'stale_read_failed' },
    );
  });

  it('marks the stale-jobs read complete on the happy path', async () => {
    selectResults = [[]];

    const result = await scanAndCreateJobs();

    expect(result.staleScheduledJobsComplete).toBe(true);
  });
});
