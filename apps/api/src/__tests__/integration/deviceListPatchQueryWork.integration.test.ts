/**
 * The work a patch sort or a patch filter of `POST /devices/query` does
 * (feature #13852 W6a3), against real Postgres as `breeze_app`:
 *
 * - a patch sort reads each matching device's rows for the one value it orders
 *   by, and the whole projection for the page's rows only;
 * - whether the latest install attempt failed is read from each device's
 *   attempts, in the page and in the count;
 * - a date filter stops at the row that decides it.
 *
 * The bounds count plan work, not time (as
 * reviewedGroupReadsWithoutStatistics.integration.test.ts): each statement the
 * list sends is captured through the postgres.js `debug` hook on the app
 * role's pool, then run again under EXPLAIN ANALYZE in the same transaction,
 * so it plans with the request's role and settings. The last case runs the
 * counters on a statement that does do the per-row work.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListPatchQueryWork.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import type { DeviceListQueryInput } from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { buildOrgAccessClosures } from '../../middleware/auth';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import type { DeviceListAuth } from '../../services/deviceListQuery/scope';
import { latestInstallAttemptFailedSql } from '../../services/patchInstallAttemptSql';
import { listQuery, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';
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

const runDb = it.runIf(!!process.env.DATABASE_URL);

const DEVICES = 600;
const ROWS_PER_DEVICE = 40;
const PENDING_PER_DEVICE = 4;
const PAGE_SIZE = 10;
/** Devices with an install attempt, each at one outstanding patch: half by job, half by command. */
const ATTEMPTED = 12;
/** What the projection's own values may read for the page's rows. */
const PAGE_ROWS = PAGE_SIZE * ROWS_PER_DEVICE;
const PAGE_PENDING = PAGE_SIZE * PENDING_PER_DEVICE;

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

/**
 * Rows the plan's scans of `table` read: returned or filtered out, over all
 * loops. EXPLAIN rounds both to whole rows per loop, so a scan that finds a row
 * in few of its loops counts as none: `scansOf` says whether it ran.
 */
function rowsRead(plan: PlanNode, table: string): number {
  return Math.round(nodesOf(plan)
    .filter((node) => node['Relation Name'] === table && node['Node Type'] !== 'Bitmap Index Scan')
    .reduce((sum, node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)
      + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 0), 0));
}

/** How many times the plan scanned `table`. */
function scansOf(plan: PlanNode, table: string): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === table)
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** How many (device, patch) pairs the latest-attempt rule was evaluated for (`pjr` is its job read). */
function attemptRuleRuns(plan: PlanNode): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === 'patch_job_results' && node.Alias === 'pjr')
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** How many devices the "was it scanned" rule was evaluated for (`evidence` is its patch row read). */
function scanEvidenceRuns(plan: PlanNode): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === 'device_patches' && node.Alias?.startsWith('evidence'))
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** How many times an aggregate ran: once per device when a value is computed device by device. */
function aggregateRuns(plan: PlanNode): number {
  return nodesOf(plan)
    .filter((node) => node['Node Type'] === 'Aggregate')
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

async function explain(statement: Captured): Promise<PlanNode> {
  const client = (db as unknown as { session: { client: postgres.Sql } }).session.client;
  const parameters = statement.parameters.map((p, i) => (statement.types[i] ? client.typed(p as never, statement.types[i]!) : p));
  const [row] = await client.unsafe(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement.query}`, parameters as never[]);
  const raw = (row as Record<string, unknown>)['QUERY PLAN'];
  return ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan;
}

/** The statements `work` sends that match `pattern`, each planned and run again in the same transaction. */
async function plansOf<T>(work: () => Promise<T>, pattern: RegExp): Promise<{ value: T; plans: PlanNode[] }> {
  recorder.statements = [];
  recorder.recording = true;
  let value: T;
  try {
    value = await work();
  } finally {
    recorder.recording = false;
  }
  const plans: PlanNode[] = [];
  for (const statement of recorder.statements.filter((s) => pattern.test(s.query))) plans.push(await explain(statement));
  return { value, plans };
}

/**
 * Organization A: DEVICES devices of ROWS_PER_DEVICE patch rows, the first
 * PENDING_PER_DEVICE outstanding. The first ATTEMPTED devices have one failed
 * attempt at their first outstanding patch. Organization B: 3 of the same.
 */
async function seed(): Promise<{ f: TwoPartners }> {
  const f = await seedTwoPartners();
  const admin = getTestDb();
  // `patches` is a global table: its rows outlive a test, so each seed tags its own.
  const tag = `work-${randomUUID()}`;
  await admin.execute(sql`
    INSERT INTO patches (source, external_id, title, severity, os_types)
    SELECT (ARRAY['microsoft', 'third_party'])[(i % 2) + 1]::patch_source, ${`${tag}:`} || i, 'Work patch ' || i,
      (ARRAY['critical', 'important', 'low'])[(i % 3) + 1]::patch_severity, ARRAY['windows']
    FROM generate_series(1, ${ROWS_PER_DEVICE}) i`);
  for (const [orgId, siteId, n] of [[f.p1.orgA, f.p1.siteA1, DEVICES], [f.p1.orgB, f.p1.siteB1, 3]] as const) {
    await admin.execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${orgId}::uuid, ${siteId}::uuid, gen_random_uuid()::text, 'work-' || lpad(n::text, 5, '0'), 'windows', '11', 'amd64', '1'
        FROM generate_series(1, ${n}) n`);
  }
  await admin.execute(sql`
    INSERT INTO device_patches (device_id, org_id, patch_id, status, installed_at, last_checked_at)
    SELECT d.id, d.org_id, p.id, (CASE WHEN p.n <= ${PENDING_PER_DEVICE} THEN 'pending' ELSE 'installed' END)::device_patch_status,
      CASE WHEN p.n > ${PENDING_PER_DEVICE} THEN (now() AT TIME ZONE 'UTC') - interval '10 days' END,
      (now() AT TIME ZONE 'UTC') - interval '1 day'
    FROM devices d CROSS JOIN (SELECT id, split_part(external_id, ':', 2)::int AS n FROM patches WHERE external_id LIKE ${`${tag}:%`}) p
    WHERE d.org_id IN (${f.p1.orgA}::uuid, ${f.p1.orgB}::uuid)`);
  const target = sql`(
    SELECT d.id AS device_id, d.org_id, row_number() OVER (ORDER BY d.hostname) AS n,
           (SELECT id FROM patches WHERE external_id = ${`${tag}:1`}) AS patch_id
      FROM devices d WHERE d.org_id = ${f.p1.orgA}::uuid)`;
  await admin.execute(sql`
    WITH job AS (INSERT INTO patch_jobs (org_id, name, status) VALUES (${f.p1.orgA}::uuid, 'work job', 'completed') RETURNING id)
    INSERT INTO patch_job_results (job_id, device_id, patch_id, status, completed_at)
    SELECT job.id, t.device_id, t.patch_id, 'failed', now() AT TIME ZONE 'UTC' FROM job, ${target} t WHERE t.n <= ${ATTEMPTED} AND t.n % 2 = 0`);
  await admin.execute(sql`
    INSERT INTO device_commands (device_id, type, payload, status, submitted_org_id, created_at, completed_at)
    SELECT t.device_id, 'install_patches', jsonb_build_object('patchIds', jsonb_build_array(t.patch_id::text)), 'timeout', t.org_id,
      now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'
    FROM ${target} t WHERE t.n <= ${ATTEMPTED} AND t.n % 2 = 1`);
  for (const table of ['devices', 'device_patches', 'patches', 'patch_job_results', 'patch_jobs', 'device_commands', 'device_workloads', 'patch_approvals', 'organizations']) {
    await admin.execute(sql.raw(`ANALYZE public.${table}`));
  }
  return { f };
}

function partner(f: TwoPartners): { auth: DeviceListAuth; context: DbAccessContext } {
  const orgIds = [f.p1.orgA, f.p1.orgB];
  return {
    auth: { scope: 'partner', orgId: null, partnerId: f.p1.id, partnerOrgAccess: 'all', accessibleOrgIds: orgIds,
      ...buildOrgAccessClosures(orgIds) } as DeviceListAuth,
    context: { scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [f.p1.id], userId: null, currentPartnerId: f.p1.id },
  };
}

const PAGE = /WITH list_/;
const COUNT = /AS agent_count/;

/** The page's and the count's plan of one list request by the partner's user. */
async function listPlans(f: TwoPartners, request: Record<string, unknown>) {
  const { auth, context } = partner(f);
  const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'patch', args: {} }], ...request }) as DeviceListQueryInput;
  return withDbAccessContext(context, async () => {
    const { value, plans } = await plansOf(() => runDeviceListQuery(auth, undefined, query), new RegExp(`${PAGE.source}|${COUNT.source}`));
    // The list reads its page, then its count (the order `run.ts` documents).
    expect(recorder.statements.filter((s) => PAGE.test(s.query) || COUNT.test(s.query)).map((s) => (PAGE.test(s.query) ? 'page' : 'count')))
      .toEqual(['page', 'count']);
    return { result: value, page: plans[0]!, count: plans[1]! };
  });
}

const filter = (field: string, operator: string, value?: unknown) =>
  ({ filter: { operator: 'AND', conditions: [{ field, operator, value }] } });

/** `name: n`, when `n` is over its bound; the tests expect the list of these to be empty. */
const over = (name: string, n: number, bound: number): string[] => (n <= bound ? [] : [`${name}: ${n} > ${bound}`]);

describe('POST /devices/query: the work of a patch sort and a patch filter', () => {
  runDb('a patch sort reads one value per matching device, and the whole projection for the page only', async () => {
    const { f } = await seed();
    const pendingRows = (DEVICES + 3) * PENDING_PER_DEVICE;
    const misses: string[] = [];
    for (const key of ['patch.attention', 'patch.pending', 'patch.critical', 'patch.os', 'patch.thirdParty', 'patch.failed', 'patch.approved', 'patch.awaitingApproval']) {
      const { result, page } = await listPlans(f, { sort: { key, dir: 'desc' } });
      expect(result.data).toHaveLength(PAGE_SIZE);
      misses.push(...over(`${key} patch rows`, rowsRead(page, 'device_patches'), pendingRows + 2 * PAGE_ROWS));
      // The outcome of an attempt is read for the patches an attempt names, plus the page's outstanding rows.
      misses.push(...over(`${key} attempt rule`, attemptRuleRuns(page), ATTEMPTED + PAGE_PENDING));
    }
    // These keys are grouped in one pass: no aggregate per matching device, only the projection's for the page.
    for (const key of ['patch.attention', 'patch.pending', 'patch.critical', 'patch.os', 'patch.thirdParty', 'patch.staleImages',
      'patch.lastScannedAt', 'patch.lastInstalledAt', 'patch.lastActivity']) {
      const { page } = await listPlans(f, { sort: { key, dir: 'desc' } });
      // The page's `installable` (#14586) reads its devices' pending rows once more, and its `compliant` one row
      // of each device: that it was scanned. The pass over a device's install attempts reads its pending rows too,
      // for a device that has an attempt (#15466). How many of those are on the page differs from run to run: all
      // devices tie on these keys, and ties fall to the random device id.
      misses.push(...over(`${key} patch rows`, rowsRead(page, 'device_patches'),
        (DEVICES + 3) * ROWS_PER_DEVICE + PAGE_ROWS + 2 * PAGE_PENDING + PAGE_SIZE));
      misses.push(...over(`${key} aggregates`, aggregateRuns(page), DEVICES / 2));
      // Whether a device was scanned is read for the page's devices, not for every matching one.
      expect(scanEvidenceRuns(page), key).toBe(PAGE_SIZE);
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('a filter on failed, approved or awaiting patches reads each device\'s install attempts once', async () => {
    const { f } = await seed();
    const all = DEVICES + 3;
    const misses: string[] = [];
    for (const [field, operator, value, total] of [
      ['patch.failed', 'greaterThan', 0, ATTEMPTED],
      ['patch.failed', 'equals', 0, all - ATTEMPTED],
      ['patch.failed', 'greaterThanOrEquals', 2, 0],
      ['patch.awaitingApproval', 'greaterThan', 3, all - ATTEMPTED],
      ['patch.awaitingApproval', 'greaterThan', 0, all],
      ['patch.approved', 'equals', 0, all],
    ] as const) {
      const { result, page, count } = await listPlans(f, filter(field, operator, value));
      const name = `${field} ${operator} ${value}`;
      expect({ name, total: result.pagination.total }).toEqual({ name, total });
      // The first row that is not failed decides "any": at most one evaluation per device besides the failed rows.
      const bound = ATTEMPTED + (field === 'patch.awaitingApproval' && value === 0 ? all : 0);
      misses.push(...over(`${name} count`, attemptRuleRuns(count), bound));
      misses.push(...over(`${name} page`, attemptRuleRuns(page), bound + PAGE_PENDING));
      // Outstanding rows no attempt names are not read at all for `failed`.
      if (field === 'patch.failed') {
        misses.push(...over(`${name} count patch rows`, rowsRead(count, 'device_patches'), ATTEMPTED));
        // The attempts are read, at most once per device.
        expect(scansOf(count, 'patch_job_results'), name).toBeGreaterThan(0);
        misses.push(...over(`${name} count attempt reads`, scansOf(count, 'patch_job_results'), all));
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('a date filter stops at the first row that decides it', async () => {
    const { f } = await seed();
    const misses: string[] = [];
    // At most one deciding row per test, plus the outstanding rows passed on the way to an installed one.
    const bound = (DEVICES + 3) * 2 * (PENDING_PER_DEVICE + 1);
    for (const field of ['patch.lastScannedAt', 'patch.lastInstalledAt', 'patch.lastActivity']) {
      for (const [operator, value, total] of [
        ['withinLast', { amount: 60, unit: 'days' }, DEVICES + 3],
        ['notWithinLast', { amount: 60, unit: 'days' }, 0],
        ['isNull', undefined, 0],
      ] as const) {
        const { result, count } = await listPlans(f, filter(field, operator, value));
        const name = `${field} ${operator}`;
        expect({ name, total: result.pagination.total }).toEqual({ name, total });
        misses.push(...over(name, rowsRead(count, 'device_patches'), bound));
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('the filter for one patch reads that patch\'s row of each device, not its other rows', async () => {
    const { f } = await seed();
    const misses: string[] = [];
    for (const [status, total] of [['pending', DEVICES + 3], ['installed', 0]] as const) {
      const [row] = await getTestDb().execute<{ patch_id: string }>(sql`
        SELECT patch_id FROM device_patches WHERE org_id = ${f.p1.orgB}::uuid AND status = ${status}::device_patch_status ORDER BY patch_id LIMIT 1`);
      const { result, count } = await listPlans(f, filter('patch.missing', 'equals', row!.patch_id));
      expect(result.pagination.total, status).toBe(total);
      misses.push(...over(`${status} count patch rows`, rowsRead(count, 'device_patches'), DEVICES + 3));
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('a request for one small organization reads that organization\'s rows only', async () => {
    const { f } = await seed();
    const misses: string[] = [];
    for (const request of [
      { sort: { key: 'patch.attention', dir: 'desc' } }, { sort: { key: 'patch.lastActivity', dir: 'desc' } },
      { sort: { key: 'patch.failed', dir: 'desc' } }, filter('patch.failed', 'equals', 0), filter('patch.approved', 'lessThan', 2),
    ]) {
      const { result, page, count } = await listPlans(f, { ...request, scope: { orgIds: [f.p1.orgB] } });
      expect(result.pagination.total).toBe(3);
      misses.push(...over(`${JSON.stringify(request)} page`, rowsRead(page, 'device_patches'), 4 * 3 * ROWS_PER_DEVICE));
      misses.push(...over(`${JSON.stringify(request)} count`, rowsRead(count, 'device_patches'), 4 * 3 * ROWS_PER_DEVICE));
    }
    expect(misses).toEqual([]);
  }, 120_000);

  // Control: on a statement that evaluates the rule per outstanding patch and
  // reads every row, the counters report that work, above every bound used here.
  runDb('the counters report per-row work', async () => {
    const { f } = await seed();
    const pendingRows = (DEVICES + 3) * PENDING_PER_DEVICE;
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT count(*) AS control FROM devices d CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE dp.status = 'pending' AND ${latestInstallAttemptFailedSql(sql`dp.device_id`, sql`dp.patch_id`, sql`d.org_id`)}) AS failed
          FROM device_patches dp WHERE dp.device_id = d.id) x WHERE x.failed > 0`), /AS control/));
    expect(plans).toHaveLength(1);
    expect(attemptRuleRuns(plans[0]!)).toBeGreaterThanOrEqual(pendingRows);
    expect(rowsRead(plans[0]!, 'device_patches')).toBeGreaterThanOrEqual((DEVICES + 3) * ROWS_PER_DEVICE);
    expect(pendingRows).toBeGreaterThan(10 * (ATTEMPTED + PAGE_PENDING));
  }, 120_000);
});
