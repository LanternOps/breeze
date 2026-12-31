/**
 * #14489: Patch Management → Compliance (all update rings) went past the
 * device list's time budget for about 40 devices. The `patch` projection read
 * the latest install attempt once per outstanding row, and the planner copied
 * that lookup into each expression that used it, so a page of 45 devices with
 * 60 outstanding patches looked up the install command history about 7,650
 * times and parsed a command result for each.
 *
 * Seeded to that shape, against real Postgres as `breeze_app`: the page must
 * read each device's commands once, and parse a command result at most once per
 * (device, outstanding patch). The bounds count plan work, not time, as
 * deviceListPatchQueryWork.integration.test.ts does, so the counted requests get
 * far more time than the product allows ({@link listWithTimeToSpare}): a slow
 * machine must not end them. That the product's own limit still ends a request
 * is a case of its own, on a read that cannot finish.
 *
 * #15466: that one pass over a device's attempts was itself run again for each
 * of the device's patch rows whenever the planner joined it with a nested loop
 * and no materialize node. After ANALYZE the planner picks a hash join, which
 * hides it, so those cases take the other join strategies away
 * ({@link NESTED_LOOPS_ONLY}) before they explain the statement.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListPatchComplianceBudget.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import type { DeviceListPage, DeviceListQueryInput } from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { deviceCommands, devicePatches, patchApprovals, patches, patchJobResults, patchJobs, patchPolicies } from '../../db/schema';
import { buildOrgAccessClosures } from '../../middleware/auth';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import type { DeviceListAuth } from '../../services/deviceListQuery/scope';
import { failedInstallAttemptPatchesSql, latestInstallAttemptFailedSql } from '../../services/patchInstallAttemptSql';
import { insertDevices, listQuery, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

type Captured = { query: string; parameters: unknown[]; types: number[] };
const recorder = vi.hoisted(() => ({ recording: false, statements: [] as Captured[] }));

vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string, parameters: unknown[], types: number[]) => {
        if (recorder.recording) recorder.statements.push({ query, parameters: [...parameters], types: [...types] });
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

/** While set, the time each list statement gets instead of what the product asks for. */
const statementLimit = vi.hoisted(() => ({ ms: null as number | null }));

vi.mock('../../services/filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/filterEngine')>();
  const withFilterStatementTimeout: typeof actual.withFilterStatementTimeout = (run, options) =>
    actual.withFilterStatementTimeout(run, statementLimit.ms === null ? options : { ...options, timeoutMs: statementLimit.ms });
  return { ...actual, withFilterStatementTimeout };
});

/**
 * The list request without its time limits: each statement gets a minute, and
 * the clock stands still, so the deadline of the whole request does not pass.
 */
async function listWithTimeToSpare(auth: DeviceListAuth, query: DeviceListQueryInput): Promise<DeviceListPage> {
  const now = Date.now();
  statementLimit.ms = 60_000;
  try {
    return await runDeviceListQuery(auth, undefined, query, { clock: () => now });
  } finally {
    statementLimit.ms = null;
  }
}

const runDb = it.runIf(!!process.env.DATABASE_URL);

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  Alias?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

/** How many times the plan scanned `table`. */
function scansOf(plan: PlanNode, table: string): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === table)
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/**
 * Rows the plan's scans of `table` read: returned or filtered out, over all
 * loops. EXPLAIN rounds both to whole rows per loop.
 */
function rowsRead(plan: PlanNode, table: string): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === table && node['Node Type'] !== 'Bitmap Index Scan')
    .reduce((sum, node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)
      + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 0), 0);
}

/** Rows the plan's scans of `table` returned, over all loops: those that passed the scan's own conditions. */
function rowsReturned(plan: PlanNode, table: string): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === table)
    .reduce((sum, node) => sum + (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 0), 0);
}

/** How many command results were parsed (`e` reads one result's entries). */
function resultParses(plan: PlanNode): number {
  return nodesOf(plan).filter((node) => node['Node Type'] === 'Function Scan' && /^e(_\d+)?$/.test(node.Alias ?? ''))
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

async function explain(statement: Captured): Promise<PlanNode> {
  const client = (db as unknown as { session: { client: postgres.Sql } }).session.client;
  const parameters = statement.parameters.map((p, i) => (statement.types[i] ? client.typed(p as never, statement.types[i]!) : p));
  const [row] = await client.unsafe(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement.query}`, parameters as never[]);
  const raw = (row as Record<string, unknown>)['QUERY PLAN'];
  return ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan;
}

/**
 * The plan the planner may pick when it expects one patch row per device: a
 * nested loop whose inner side is not kept. A full sort counts as kept (it
 * replays its output on a rescan), so sorts are incremental where an index
 * gives part of the order. Transaction-local.
 */
const NESTED_LOOPS_ONLY = ['enable_hashjoin', 'enable_mergejoin', 'enable_material', 'enable_memoize', 'enable_sort'];
async function useNestedLoopsOnly(): Promise<void> {
  for (const setting of NESTED_LOOPS_ONLY) await db.execute(sql.raw(`SET LOCAL ${setting} = off`));
}

/** The settings took: no join keeps its inner side, so a repeated pass would show. */
function expectNestedLoopsOnly(plan: PlanNode): void {
  expect(nodesOf(plan).map((node) => node['Node Type']).filter((type) => /^(Hash Join|Merge Join|Materialize|Memoize)$/.test(type))).toEqual([]);
}

/**
 * The statements `work` sends that match `pattern`, each planned and run again
 * in the same transaction, after `prepare` (planner settings).
 */
async function plansOf<T>(work: () => Promise<T>, pattern: RegExp, prepare?: () => Promise<void>): Promise<{ value: T; plans: PlanNode[] }> {
  recorder.statements = [];
  recorder.recording = true;
  let value: T;
  try {
    value = await work();
  } finally {
    recorder.recording = false;
  }
  await prepare?.();
  const plans: PlanNode[] = [];
  for (const statement of recorder.statements.filter((s) => pattern.test(s.query))) plans.push(await explain(statement));
  return { value, plans };
}

/** The shape #14489 reported: a few dozen devices, many outstanding patches, a busy install history. */
const DEVICES = 45;
const ROWS = 250;
const PENDING = 60;
/** install_patches commands per device over the 90-day lookback, each naming PER_COMMAND outstanding patches. */
const COMMANDS = 40;
const PER_COMMAND = 20;
const PAGE_SIZE = 50;
/** patch_job_results rows per device, each for a patch of its own; only the first JOB_OUTSTANDING are still outstanding. */
const JOB_RESULTS = 150;
const JOB_OUTSTANDING = 10;
const JOBS = 10;
/** Devices of the cases that force the plan: enough to tell once per device from once per patch row. */
const FEW_DEVICES = 6;

/** The reported shape; with `jobs`, a history of patch jobs beside the commands and a ring that approves half the patches. */
async function seedReal(deviceCount = DEVICES, { jobs = false } = {}): Promise<TwoPartners & { ringId: string }> {
  const f = await seedTwoPartners();
  const admin = getTestDb();
  const tag = `m-${randomUUID()}`;
  await admin.execute(sql`
    INSERT INTO patches (source, external_id, title, severity, os_types)
    SELECT (ARRAY['microsoft', 'third_party', 'linux'])[(i % 3) + 1]::patch_source, ${`${tag}:`} || i, 'Patch ' || i,
      (ARRAY['critical', 'important', 'low'])[(i % 3) + 1]::patch_severity, ARRAY['windows']
    FROM generate_series(1, ${ROWS}) i`);
  await admin.execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    SELECT ${f.p1.orgA}::uuid, ${f.p1.siteA1}::uuid, gen_random_uuid()::text, 'm-' || lpad(n::text, 5, '0'), 'windows', '11', 'amd64', '1'
      FROM generate_series(1, ${deviceCount}) n`);
  await admin.execute(sql`
    INSERT INTO device_patches (device_id, org_id, patch_id, status, installed_at, last_checked_at)
    SELECT d.id, d.org_id, p.id, (CASE WHEN p.n <= ${PENDING} THEN 'pending' ELSE 'installed' END)::device_patch_status,
      CASE WHEN p.n > ${PENDING} THEN (now() AT TIME ZONE 'UTC') - interval '10 days' END,
      (now() AT TIME ZONE 'UTC') - interval '1 day'
    FROM devices d CROSS JOIN (SELECT id, split_part(external_id, ':', 2)::int AS n FROM patches WHERE external_id LIKE ${`${tag}:%`}) p
    WHERE d.org_id = ${f.p1.orgA}::uuid`);
  // COMMANDS install_patches commands per device over 90 days, each naming PER_COMMAND pending patches,
  // with an agent-like result: stdout a JSON string with one entry per patch.
  await admin.execute(sql`
    INSERT INTO device_commands (device_id, type, payload, status, submitted_org_id, created_at, completed_at, result)
    SELECT d.id, 'install_patches',
      jsonb_build_object('patchIds', ids.arr),
      (CASE WHEN c % 5 = 0 THEN 'failed' ELSE 'completed' END), d.org_id,
      (now() AT TIME ZONE 'UTC') - make_interval(days => (c * 2) % 89), (now() AT TIME ZONE 'UTC') - make_interval(days => (c * 2) % 89),
      jsonb_build_object('exitCode', 0, 'stdout', (jsonb_build_object('results', ids.results))::text, 'stderr', '')
    FROM devices d CROSS JOIN generate_series(1, ${COMMANDS}) c
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(p.id::text) AS arr,
             jsonb_agg(jsonb_build_object('id', p.id::text, 'status', CASE WHEN (c + p.n) % 7 = 0 THEN 'failed' ELSE 'installed' END,
               'message', repeat('output line ', 20))) AS results
        FROM (SELECT id, split_part(external_id, ':', 2)::int AS n FROM patches
               WHERE external_id LIKE ${`${tag}:%`} AND split_part(external_id, ':', 2)::int BETWEEN ((c * 3) % ${PENDING}) + 1 AND ((c * 3) % ${PENDING}) + ${PER_COMMAND}) p
    ) ids
    WHERE d.org_id = ${f.p1.orgA}::uuid`);
  const [ring] = await admin.insert(patchPolicies).values({ partnerId: f.p1.id, kind: 'ring', name: tag }).returning({ id: patchPolicies.id });
  if (jobs) {
    await admin.execute(sql`
      WITH job AS (
        INSERT INTO patch_jobs (org_id, name, status)
        SELECT ${f.p1.orgA}::uuid, 'm job ' || j, 'completed' FROM generate_series(0, ${JOBS - 1}) j
        RETURNING id, split_part(name, ' ', 3)::int AS j)
      INSERT INTO patch_job_results (job_id, device_id, patch_id, status, created_at, completed_at)
      SELECT job.id, d.id, p.id, (CASE WHEN p.n % 3 = 0 THEN 'failed' ELSE 'completed' END)::patch_job_result_status,
        (now() AT TIME ZONE 'UTC') - interval '20 days', (now() AT TIME ZONE 'UTC') - interval '20 days'
      FROM devices d
      CROSS JOIN (SELECT id, split_part(external_id, ':', 2)::int AS n FROM patches WHERE external_id LIKE ${`${tag}:%`}) p
      JOIN job ON job.j = p.n % ${JOBS}
      WHERE d.org_id = ${f.p1.orgA}::uuid
        AND p.n > ${PENDING - JOB_OUTSTANDING} AND p.n <= ${PENDING - JOB_OUTSTANDING + JOB_RESULTS}`);
    // The ring approves every second patch, outstanding or not.
    await admin.execute(sql`
      INSERT INTO patch_approvals (partner_id, patch_id, ring_id, status, approved_at)
      SELECT ${f.p1.id}::uuid, p.id, ${ring!.id}::uuid, 'approved', now()
        FROM patches p WHERE p.external_id LIKE ${`${tag}:%`} AND split_part(p.external_id, ':', 2)::int % 2 = 1`);
  }
  for (const table of ['devices', 'device_patches', 'patches', 'patch_job_results', 'patch_jobs', 'device_commands', 'device_workloads', 'patch_approvals', 'organizations']) {
    await admin.execute(sql.raw(`ANALYZE public.${table}`));
  }
  return { ...f, ringId: ring!.id };
}

function partner(f: TwoPartners): { auth: DeviceListAuth; context: DbAccessContext } {
  const orgIds = [f.p1.orgA, f.p1.orgB];
  return {
    auth: { scope: 'partner', orgId: null, partnerId: f.p1.id, partnerOrgAccess: 'all', accessibleOrgIds: orgIds,
      ...buildOrgAccessClosures(orgIds) } as DeviceListAuth,
    context: { scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [f.p1.id], userId: null, currentPartnerId: f.p1.id },
  };
}

/** `name: n`, when `n` is over its bound; the tests expect the list of these to be empty. */
const over = (name: string, n: number, bound: number): string[] => (n <= bound ? [] : [`${name}: ${n} > ${bound}`]);

describe('POST /devices/query: the Compliance list inside its budget (#14489)', () => {
  runDb('all rings: one pass over each device\'s install attempts, one parse per outstanding patch', async () => {
    const f = await seedReal();
    const { auth, context } = partner(f);
    const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'patch', args: {} }], sort: { key: 'patch.attention', dir: 'desc' } }) as DeviceListQueryInput;
    const { value, plans } = await withDbAccessContext(context, () => plansOf(() => listWithTimeToSpare(auth, query), /WITH list_/));
    expect(value.data).toHaveLength(DEVICES);
    expect(plans).toHaveLength(1);
    const page = plans[0]!;
    // One read of the command history per listed device (it was one per outstanding row, three times over).
    expect(scansOf(page, 'device_commands')).toBeLessThanOrEqual(DEVICES);
    // A command result is parsed at most once per (device, outstanding patch).
    expect(resultParses(page)).toBeGreaterThan(0);
    expect(resultParses(page)).toBeLessThanOrEqual(DEVICES * PENDING);
    // The values are still there: every device has its outstanding patches, some failed.
    const projected = value.data.map((row) => (row as { projections?: { patch?: { pending: number; failed: number } } }).projections?.patch);
    expect(projected.every((p) => p?.pending === PENDING)).toBe(true);
    expect(projected.some((p) => (p?.failed ?? 0) > 0)).toBe(true);
  }, 120_000);

  runDb('job results for patches that are no longer outstanding are not read (#15466)', async () => {
    const f = await seedReal(FEW_DEVICES, { jobs: true });
    const { auth, context } = partner(f);
    const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'patch', args: {} }] }) as DeviceListQueryInput;
    const { plans } = await withDbAccessContext(context, () => plansOf(() => listWithTimeToSpare(auth, query), /WITH list_/));
    expect(plans).toHaveLength(1);
    expect(scansOf(plans[0]!, 'patch_job_results')).toBeGreaterThan(0);
    // The index finds the others by device and patch.
    expect(rowsRead(plans[0]!, 'patch_job_results')).toBeLessThanOrEqual(FEW_DEVICES * JOB_OUTSTANDING);
  }, 120_000);

  runDb.each(['all rings', 'one ring'] as const)('%s: one pass over each device\'s install attempts when the planner only has nested loops (#15466)', async (view) => {
    const f = await seedReal(FEW_DEVICES, { jobs: true });
    const { auth, context } = partner(f);
    const args = view === 'one ring' ? { ringId: f.ringId } : {};
    const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'patch', args }], sort: { key: 'patch.attention', dir: 'desc' } }) as DeviceListQueryInput;
    const { value, plans } = await withDbAccessContext(context, () =>
      plansOf(() => listWithTimeToSpare(auth, query), /WITH list_/, useNestedLoopsOnly));
    expect(value.data).toHaveLength(FEW_DEVICES);
    expect(plans).toHaveLength(1);
    const page = plans[0]!;
    expectNestedLoopsOnly(page);
    const misses: string[] = [];
    for (const table of ['patch_job_results', 'device_commands']) {
      expect(scansOf(page, table), table).toBeGreaterThan(0);
      misses.push(...over(`scans of ${table}`, scansOf(page, table), FEW_DEVICES));
    }
    // Attempts at patches that are no longer outstanding do not leave their scan: no job looked up, no command
    // result parsed. (An index scan in patch order tests the array on each entry; the case above bounds the reads.)
    misses.push(...over('job results returned', rowsReturned(page, 'patch_job_results'), FEW_DEVICES * JOB_OUTSTANDING));
    misses.push(...over('job lookups', scansOf(page, 'patch_jobs'), FEW_DEVICES * JOB_OUTSTANDING));
    expect(resultParses(page)).toBeGreaterThan(0);
    misses.push(...over('command results parsed', resultParses(page), FEW_DEVICES * PENDING));
    expect(misses).toEqual([]);
  }, 120_000);

  // Control: joined to a device's rows as it is, the pass is run again for each of them under these settings,
  // so the cases above and below would report a repeat.
  runDb('the forced plan repeats a pass that is joined to the patch rows', async () => {
    const f = await seedReal(FEW_DEVICES, { jobs: true });
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT count(x.patch_id) AS control FROM devices d CROSS JOIN LATERAL (
        SELECT failed.patch_id FROM device_patches dp
          LEFT JOIN ${failedInstallAttemptPatchesSql(sql`d.id`, sql`d.org_id`, () => sql`true`)} failed ON failed.patch_id = dp.patch_id
         WHERE dp.device_id = d.id OFFSET 0) x`), /AS control/, useNestedLoopsOnly));
    expect(plans).toHaveLength(1);
    expect(scansOf(plans[0]!, 'patch_job_results')).toBeGreaterThanOrEqual(FEW_DEVICES * ROWS);
  }, 120_000);

  // The other readers of a device's failed patches (`failedPatches`): none joins them to the device's rows.
  runDb('filters and sorts on failed and approved patches read each device\'s attempts once under the same plan (#15466)', async () => {
    const f = await seedReal(FEW_DEVICES, { jobs: true });
    const { auth, context } = partner(f);
    const requests: Array<[string, Record<string, unknown>]> = [
      ...['patch.failed', 'patch.approved', 'patch.awaitingApproval'].flatMap((key): Array<[string, Record<string, unknown>]> => [
        [`sort ${key}`, { sort: { key, dir: 'desc' } }],
        [`filter ${key}`, { filter: { operator: 'AND', conditions: [{ field: key, operator: 'greaterThan', value: 1 }] } }],
      ]),
    ];
    const misses: string[] = [];
    for (const args of [{}, { ringId: f.ringId }]) {
      for (const [name, request] of requests) {
        const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'patch', args }], ...request }) as DeviceListQueryInput;
        const { plans } = await withDbAccessContext(context, () =>
          plansOf(() => listWithTimeToSpare(auth, query), /WITH list_|AS agent_count/, useNestedLoopsOnly));
        expect(plans, name).toHaveLength(2);
        const [page, count] = plans;
        expectNestedLoopsOnly(page!);
        expectNestedLoopsOnly(count!);
        for (const table of ['patch_job_results', 'device_commands']) {
          expect(scansOf(page!, table), name).toBeGreaterThan(0);
          if (name.startsWith('filter')) expect(scansOf(count!, table), name).toBeGreaterThan(0);
          // The page also reads the projection's own values, once per listed device.
          misses.push(...over(`${name} ${JSON.stringify(Object.keys(args))} page ${table}`, scansOf(page!, table), 2 * FEW_DEVICES));
          misses.push(...over(`${name} ${JSON.stringify(Object.keys(args))} count ${table}`, scansOf(count!, table), name.startsWith('filter') ? FEW_DEVICES : 0));
        }
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);
});

describe('POST /devices/query: the time limit of the product (#14489)', () => {
  runDb('ends a request whose page cannot be read, at the limit of one statement', async () => {
    const f = await seedTwoPartners();
    const { auth, context } = partner(f);
    const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'patch', args: {} }] }) as DeviceListQueryInput;
    const now = Date.now();
    let request: Promise<unknown> | undefined;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    recorder.statements = [];
    const outcome = await getTestDb().transaction(async (tx) => {
      // The page waits for this lock on any machine, so only the limit can end it.
      await tx.execute(sql`LOCK TABLE device_patches IN ACCESS EXCLUSIVE MODE`);
      recorder.recording = true;
      request = withDbAccessContext(context, () => runDeviceListQuery(auth, undefined, query, { clock: () => now }))
        .catch((error: unknown) => error);
      // Without a limit the request would wait for this transaction, and this transaction for the request.
      const stillRunning = new Promise((resolve) => { giveUp = setTimeout(() => resolve('still running'), 20_000); });
      return Promise.race([request, stillRunning]);
    }).finally(() => { clearTimeout(giveUp); recorder.recording = false; });
    await request;

    expect(outcome).toMatchObject({ status: 503, errorCode: 'LIST_QUERY_TIMEOUT', read: 'page', cause: { errorCode: 'filter_query_timeout' } });
    // The limit Postgres was given for the page.
    const limits = recorder.statements.filter((s) => s.query.includes(`set_config('statement_timeout'`)).flatMap((s) => s.parameters);
    expect(limits).toEqual(['500ms']);
  }, 120_000);
});

type AttemptOutcome = 'failed' | 'completed';
interface PatchCounts { pending: number; failed: number; approved: number; awaitingApproval: number }

describe('POST /devices/query: the patch counts follow the per-pair rule (#15466)', () => {
  runDb.each(['the planner\'s own plan', 'nested loops only'] as const)('with %s', async (plan) => {
    const f = await seedTwoPartners();
    const admin = getTestDb();
    const { auth, context } = partner(f);
    const [busy, noRows, noneOutstanding] = await insertDevices(
      Array.from({ length: 3 }, () => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1 }))) as [string, string, string];
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

    const newPatch = async (): Promise<string> => {
      const [row] = await admin.insert(patches).values({
        source: 'microsoft', externalId: `rule-${randomUUID()}`, title: 'Rule patch', severity: 'important', osTypes: ['windows'],
      }).returning({ id: patches.id });
      return row!.id;
    };
    const reported = (deviceId: string, patchId: string, status: 'pending' | 'installed') =>
      admin.insert(devicePatches).values({ deviceId, orgId: f.p1.orgA, patchId, status, lastCheckedAt: hoursAgo(1) });
    const [job] = await admin.insert(patchJobs).values({ orgId: f.p1.orgA, name: 'Rule job', status: 'completed' }).returning({ id: patchJobs.id });
    const byJob = (deviceId: string, patchId: string, status: AttemptOutcome, hours: number) =>
      admin.insert(patchJobResults).values({ jobId: job!.id, deviceId, patchId, status, createdAt: hoursAgo(hours), completedAt: hoursAgo(hours) });
    const byCommand = (deviceId: string, patchId: string, status: AttemptOutcome, hours: number) =>
      admin.insert(deviceCommands).values({
        deviceId, type: 'install_patches', payload: { patchIds: [patchId] }, status, submittedOrgId: f.p1.orgA,
        createdAt: hoursAgo(hours), completedAt: hoursAgo(hours),
        result: { stdout: JSON.stringify({ results: [{ id: patchId, status: status === 'failed' ? 'failed' : 'installed' }] }) },
      });
    const [ring] = await admin.insert(patchPolicies).values({ partnerId: f.p1.id, kind: 'ring', name: `Ring ${randomUUID()}` })
      .returning({ id: patchPolicies.id });
    const ringId = ring!.id;
    const approve = (patchId: string) =>
      admin.insert(patchApprovals).values({ partnerId: f.p1.id, patchId, ringId, status: 'approved', approvedAt: new Date() });

    // Outstanding on `busy`, one of each history, approved and not.
    const histories: Array<(patchId: string) => Promise<unknown>> = [
      async () => undefined,
      (patchId) => byJob(busy, patchId, 'failed', 5),
      (patchId) => byCommand(busy, patchId, 'failed', 5),
      // A newer success after a failure, across and within the two sources.
      async (patchId) => { await byJob(busy, patchId, 'failed', 5); await byCommand(busy, patchId, 'completed', 2); },
      async (patchId) => { await byJob(busy, patchId, 'failed', 5); await byJob(busy, patchId, 'completed', 2); },
      // A newer failure after a success.
      async (patchId) => { await byCommand(busy, patchId, 'completed', 5); await byJob(busy, patchId, 'failed', 2); },
    ];
    for (const history of histories) {
      for (const isApproved of [true, false]) {
        const patchId = await newPatch();
        await reported(busy, patchId, 'pending');
        await history(patchId);
        if (isApproved) await approve(patchId);
      }
    }
    // A failed attempt at a patch that is installed now, and at one the device no longer reports.
    for (const deviceId of [busy, noneOutstanding]) {
      const installed = await newPatch();
      await reported(deviceId, installed, 'installed');
      await byJob(deviceId, installed, 'failed', 3);
      await approve(installed);
    }
    for (const deviceId of [busy, noRows]) {
      const gone = await newPatch();
      await byJob(deviceId, gone, 'failed', 3);
      await byCommand(deviceId, gone, 'failed', 2);
      await approve(gone);
    }

    const none: PatchCounts = { pending: 0, failed: 0, approved: 0, awaitingApproval: 0 };
    for (const [args, expectedBusy] of [
      [{}, { pending: 12, failed: 6, approved: 3, awaitingApproval: 3 }],
      [{ ringId }, { pending: 6, failed: 3, approved: 3, awaitingApproval: 0 }],
    ] as Array<[{ ringId?: string }, PatchCounts]>) {
      const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'patch', args }] }) as DeviceListQueryInput;
      const page = await withDbAccessContext(context, async () => {
        if (plan === 'nested loops only') await useNestedLoopsOnly();
        return listWithTimeToSpare(auth, query);
      });
      const counts = Object.fromEntries(page.data.map((row) => {
        const value = (row as { projections?: { patch?: PatchCounts } }).projections!.patch!;
        return [row.id, { pending: value.pending, failed: value.failed, approved: value.approved, awaitingApproval: value.awaitingApproval }];
      }));
      expect(counts).toEqual({ [busy]: expectedBusy, [noRows]: none, [noneOutstanding]: none });

      // The same counts from the rule for one (device, patch) pair, evaluated row by row.
      const isApproved = sql`EXISTS (SELECT 1 FROM patch_approvals pa WHERE pa.patch_id = dp.patch_id AND pa.status = 'approved')`;
      const pairs = await admin.execute<{ id: string; pending: number; failed: number; approved: number; awaiting: number }>(sql`
        SELECT d.id, count(r.id)::int AS pending, (count(*) FILTER (WHERE r.failed))::int AS failed,
               (count(*) FILTER (WHERE NOT r.failed AND r.approved))::int AS approved,
               (count(*) FILTER (WHERE NOT r.failed AND NOT r.approved))::int AS awaiting
          FROM devices d
          LEFT JOIN LATERAL (
            SELECT dp.id, ${latestInstallAttemptFailedSql(sql`dp.device_id`, sql`dp.patch_id`, sql`d.org_id`)} AS failed, ${isApproved} AS approved
              FROM device_patches dp
             WHERE dp.device_id = d.id AND dp.status = 'pending' ${args.ringId ? sql`AND ${isApproved}` : sql``}
          ) r ON true
         WHERE d.id IN (${busy}::uuid, ${noRows}::uuid, ${noneOutstanding}::uuid)
         GROUP BY d.id`);
      expect(counts).toEqual(Object.fromEntries([...pairs].map((row) =>
        [row.id, { pending: row.pending, failed: row.failed, approved: row.approved, awaitingApproval: row.awaiting }])));
    }
  }, 120_000);
});
