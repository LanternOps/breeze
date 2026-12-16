/**
 * The work a `fleetFinding` sort or filter of `POST /devices/query` does
 * (feature #13852 W6b), against real Postgres as `breeze_app`: the finding's
 * member rows are read in one set-based pass per statement, plus one keyed
 * lookup per row of the page for the projection's values, never once per
 * matching device.
 *
 * The bounds count plan work, not time (as
 * deviceListPatchQueryWork.integration.test.ts): each statement the list sends
 * is captured through the postgres.js `debug` hook on the app role's pool,
 * then run again under EXPLAIN ANALYZE in the same transaction, so it plans
 * with the request's role and settings. The last case runs the counters on a
 * statement that does read the member rows once per device.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts --maxWorkers=1 src/__tests__/integration/deviceListFleetFindingQueryWork.integration.test.ts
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
const MEMBERS = 40;
/** Member rows of other findings of the same organization, on the same devices. */
const OTHER_FINDINGS = 5;
const PAGE_SIZE = 10;

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Subplan Name'?: string;
  Plans?: PlanNode[];
}

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

/** Rows the plan's scans of `table` read: returned or filtered out, over all loops. */
function rowsRead(plan: PlanNode, table: string): number {
  return Math.round(nodesOf(plan)
    .filter((node) => node['Relation Name'] === table && node['Node Type'] !== 'Bitmap Index Scan')
    .reduce((sum, node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)
      + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 0), 0));
}

/** How many times the plan scanned `table` (a scan per loop, so a lookup per device counts once per device). */
function scansOf(plan: PlanNode, table: string): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === table && node['Node Type'] !== 'Bitmap Index Scan')
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** How many reads of the finding's whole member list the plan made: its scans that returned every member's row. */
function filterScans(plan: PlanNode): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === 'fleet_finding_devices' && node['Actual Rows'] === MEMBERS)
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** Every plan node's rows (emitted and removed) times its loops. */
function planWork(plan: PlanNode): number {
  return Math.round(nodesOf(plan).reduce((sum, node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)
    + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 0), 0));
}

/**
 * The plan reads the member list into one value, once, that each device then
 * looks its own key up in: one InitPlan that reads `fleet_finding_devices` and
 * no device (an InitPlan around it, the count of the devices, reads both), ran
 * once and returned one row.
 */
function readsMembersOnce(plan: PlanNode): boolean {
  const reads = nodesOf(plan).filter((node) => {
    const tables = nodesOf(node).map((inner) => inner['Relation Name']);
    return /^InitPlan/.test(node['Subplan Name'] ?? '') && tables.includes('fleet_finding_devices') && !tables.includes('devices');
  });
  return reads.length === 1 && reads[0]!['Actual Loops'] === 1 && reads[0]!['Actual Rows'] === 1;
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
 * Organization A: DEVICES devices; the finding's first MEMBERS of them are
 * members, and OTHER_FINDINGS other findings of A each name every one of the
 * first MEMBERS * OTHER_FINDINGS devices. Organization B: 3 devices.
 */
async function seed(): Promise<{ f: TwoPartners; findingId: string }> {
  const f = await seedTwoPartners();
  const admin = getTestDb();
  for (const [orgId, siteId, n] of [[f.p1.orgA, f.p1.siteA1, DEVICES], [f.p1.orgB, f.p1.siteB1, 3]] as const) {
    await admin.execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${orgId}::uuid, ${siteId}::uuid, gen_random_uuid()::text, 'ffwork-' || lpad(n::text, 5, '0'), 'windows', '11', 'amd64', '1'
        FROM generate_series(1, ${n}) n`);
  }
  const findingIds = Array.from({ length: OTHER_FINDINGS + 1 }, () => randomUUID());
  for (const [i, id] of findingIds.entries()) {
    await admin.execute(sql`
      INSERT INTO fleet_findings (id, org_id, kind, semantic_key, title, first_seen_at, last_seen_at)
      VALUES (${id}::uuid, ${f.p1.orgA}::uuid, 'reliability_offenders', ${`ffwork:${id}`}, 'Work finding', now(), now())`);
    const members = i === 0 ? MEMBERS : MEMBERS * OTHER_FINDINGS;
    await admin.execute(sql`
      INSERT INTO fleet_finding_devices (finding_id, org_id, device_id, source_kind, first_seen_at, last_seen_at)
      SELECT ${id}::uuid, d.org_id, d.id, (ARRAY['log_correlation', 'device_reliability'])[(d.n % 2) + 1],
             now() - (d.n || ' hours')::interval, now() - (d.n || ' minutes')::interval
        FROM (SELECT id, org_id, row_number() OVER (ORDER BY hostname) AS n FROM devices WHERE org_id = ${f.p1.orgA}::uuid) d
       WHERE d.n <= ${members}`);
  }
  for (const table of ['devices', 'fleet_findings', 'fleet_finding_devices', 'organizations']) {
    await admin.execute(sql.raw(`ANALYZE public.${table}`));
  }
  return { f, findingId: findingIds[0]! };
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

async function listPlans(f: TwoPartners, findingId: string, request: Record<string, unknown>) {
  const { auth, context } = partner(f);
  const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'fleetFinding', args: { findingId } }], ...request }) as DeviceListQueryInput;
  return withDbAccessContext(context, async () => {
    const { value, plans } = await plansOf(() => runDeviceListQuery(auth, undefined, query), new RegExp(`${PAGE.source}|${COUNT.source}`));
    expect(recorder.statements.filter((s) => PAGE.test(s.query) || COUNT.test(s.query)).map((s) => (PAGE.test(s.query) ? 'page' : 'count')))
      .toEqual(['page', 'count']);
    return { result: value, page: plans[0]!, count: plans[1]! };
  });
}

const filter = (field: string, operator: string, value?: unknown) =>
  ({ filter: { operator: 'AND', conditions: [{ field, operator, value }] } });

const CONDITIONS = 20;
type Leaf = { field: string; operator: string; value: unknown };
const member = (): Leaf => ({ field: 'fleetFinding.member', operator: 'equals', value: true });
const group = (operator: 'AND' | 'OR', conditions: unknown[]) => ({ operator, conditions });

/**
 * A filter of one condition, and one of CONDITIONS conditions that matches the
 * same devices and is evaluated to its last condition for some: an AND of
 * conditions every member meets, an OR of conditions no other device meets.
 * `[name, total, few, many]`.
 */
function manyConditions(): Array<[string, number, Record<string, unknown>, Record<string, unknown>]> {
  const anyKind = (i: number): Leaf => ({ field: 'fleetFinding.sourceKind', operator: 'in', value: ['log_correlation', 'device_reliability', `none-${i}`] });
  const noKind = (i: number): Leaf => ({ field: 'fleetFinding.sourceKind', operator: 'equals', value: `none-${i}` });
  const of = (n: number, leaf: (i: number) => Leaf) => Array.from({ length: n }, (_, i) => leaf(i));
  const mixed = (n: number, kind: (i: number) => Leaf) => of(n, (i) => (i % 2 === 0 ? member() : kind(i)));
  const one = { filter: group('AND', [member()]) };
  return [
    ['AND of member', MEMBERS, one, { filter: group('AND', of(CONDITIONS, member)) }],
    ['AND of sourceKind', MEMBERS, { filter: group('AND', [anyKind(0)]) }, { filter: group('AND', of(CONDITIONS, anyKind)) }],
    ['AND of both', MEMBERS, one, { filter: group('AND', mixed(CONDITIONS, anyKind)) }],
    ['OR of both', MEMBERS, one, { filter: group('OR', mixed(CONDITIONS, noKind)) }],
    ['AND of ORs', MEMBERS, one, { filter: group('AND', [group('OR', mixed(CONDITIONS / 2, noKind)), group('OR', mixed(CONDITIONS / 2, noKind))]) }],
  ];
}

/** `name: n`, when `n` is over its bound; the tests expect the list of these to be empty. */
const over = (name: string, n: number, bound: number): string[] => (n <= bound ? [] : [`${name}: ${n} > ${bound}`]);

const ROWS_OF_FINDING = MEMBERS;
/** One set-based read of the finding's rows per statement, plus at most one keyed lookup per page row. */
const PAGE_SCANS = 2 + PAGE_SIZE;
const COUNT_SCANS = 2;
/** A few plan rows per device. A pass over the member list for each would be MEMBERS of them. */
const WORK_BOUND = (MEMBERS / 4) * DEVICES;

describe('POST /devices/query: the work of a fleetFinding sort and filter', () => {
  runDb('a sort reads the finding\'s member rows once, and the projection for the page only', async () => {
    const { f, findingId } = await seed();
    const misses: string[] = [];
    for (const key of ['fleetFinding.lastSeenAt', 'fleetFinding.firstSeenAt', 'fleetFinding.sourceKind']) {
      for (const dir of ['asc', 'desc'] as const) {
        const { result, page, count } = await listPlans(f, findingId, { sort: { key, dir } });
        const name = `${key} ${dir}`;
        expect(result.data, name).toHaveLength(PAGE_SIZE);
        expect(result.pagination.total, name).toBe(DEVICES + 3);
        misses.push(...over(`${name} page scans`, scansOf(page, 'fleet_finding_devices'), PAGE_SCANS));
        misses.push(...over(`${name} page rows`, rowsRead(page, 'fleet_finding_devices'), ROWS_OF_FINDING + PAGE_SIZE));
        // The count takes no projection join and no sort.
        misses.push(...over(`${name} count scans`, scansOf(count, 'fleet_finding_devices'), 0));
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('a filter reads the finding\'s member rows once per statement', async () => {
    const { f, findingId } = await seed();
    const misses: string[] = [];
    for (const [field, operator, value, total] of [
      ['fleetFinding.member', 'equals', true, MEMBERS],
      ['fleetFinding.member', 'equals', false, DEVICES + 3 - MEMBERS],
      ['fleetFinding.member', 'notEquals', true, DEVICES + 3 - MEMBERS],
      ['fleetFinding.sourceKind', 'equals', 'log_correlation', MEMBERS / 2],
      ['fleetFinding.sourceKind', 'in', ['log_correlation', 'device_reliability'], MEMBERS],
    ] as const) {
      const name = `${field} ${operator} ${JSON.stringify(value)}`;
      for (const sort of [undefined, { key: 'fleetFinding.lastSeenAt', dir: 'desc' }]) {
        const label = `${name}${sort ? ' sorted' : ''}`;
        const { result, page, count } = await listPlans(f, findingId, { ...filter(field, operator, value), ...(sort ? { sort } : {}) });
        expect({ label, total: result.pagination.total }).toEqual({ label, total });
        misses.push(...over(`${label} count scans`, scansOf(count, 'fleet_finding_devices'), COUNT_SCANS));
        // A lookup in the list read once per device, not a pass over the member list per device.
        if (!readsMembersOnce(count)) misses.push(`${label} count: the member list is not read once into one value`);
        misses.push(...over(`${label} count work`, planWork(count), WORK_BOUND));
        misses.push(...over(`${label} count rows`, rowsRead(count, 'fleet_finding_devices'), 2 * ROWS_OF_FINDING));
        misses.push(...over(`${label} page scans`, scansOf(page, 'fleet_finding_devices'), PAGE_SCANS + COUNT_SCANS));
        misses.push(...over(`${label} page rows`, rowsRead(page, 'fleet_finding_devices'), 3 * ROWS_OF_FINDING + PAGE_SIZE));
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('20 conditions read the finding\'s member rows as often as one condition does', async () => {
    const { f, findingId } = await seed();
    const misses: string[] = [];
    for (const [name, total, few, many] of manyConditions()) {
      const requests = [few, many].map((request) => ({ ...request, sort: { key: 'hostname', dir: 'asc' } }));
      const [one, twenty] = [await listPlans(f, findingId, requests[0]!), await listPlans(f, findingId, requests[1]!)];
      expect({ name, totals: [one.result.pagination.total, twenty.result.pagination.total] }).toEqual({ name, totals: [total, total] });
      for (const kind of ['page', 'count'] as const) {
        const label = `${name} ${kind}`;
        // The filter does read the member rows, and all of its conditions read them in that one scan.
        expect(filterScans(one[kind]), label).toBe(1);
        misses.push(...over(`${label} filter scans`, filterScans(twenty[kind]), 1));
        misses.push(...over(`${label} scans`, scansOf(twenty[kind], 'fleet_finding_devices'), scansOf(one[kind], 'fleet_finding_devices')));
        misses.push(...over(`${label} rows`, rowsRead(twenty[kind], 'fleet_finding_devices'), rowsRead(one[kind], 'fleet_finding_devices')));
        misses.push(...over(`${label} finding scans`, scansOf(twenty[kind], 'fleet_findings'), scansOf(one[kind], 'fleet_findings')));
        misses.push(...over(`${label} work`, planWork(twenty[kind]), planWork(one[kind])));
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  // Control: conditions that each read the member rows for themselves are
  // reported by the counters the test above compares, once per condition.
  runDb('the counters report a read per condition', async () => {
    const { f, findingId } = await seed();
    const member = (kind: string) => sql`coalesce((d.id, d.org_id) IN (SELECT ffd.device_id, ffd.org_id
      FROM fleet_finding_devices ffd JOIN fleet_findings ff ON ff.id = ffd.finding_id AND ff.org_id = ffd.org_id
     WHERE ffd.finding_id = ${findingId}::uuid AND ffd.source_kind <> ${kind}), false)`;
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT count(*) AS control FROM devices d WHERE ${sql.join(Array.from({ length: CONDITIONS }, (_, i) => member(`none-${i}`)), sql` AND `)}`), /AS control/));
    expect(filterScans(plans[0]!)).toBe(CONDITIONS);
    expect(rowsRead(plans[0]!, 'fleet_finding_devices')).toBeGreaterThanOrEqual(CONDITIONS * MEMBERS);
  }, 120_000);

  // Control: on a statement that looks the member row up once per device, the
  // counters report that work, above every bound used here.
  runDb('the counters report per-device work', async () => {
    const { f, findingId } = await seed();
    await getTestDb().execute(sql`SELECT 1`);
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT count(*) AS control FROM devices d CROSS JOIN LATERAL (
        SELECT count(*) AS n FROM fleet_finding_devices ffd
         WHERE ffd.finding_id = ${findingId}::uuid AND ffd.device_id = d.id) x
       WHERE x.n = 0`), /AS control/));
    expect(plans).toHaveLength(1);
    expect(scansOf(plans[0]!, 'fleet_finding_devices')).toBeGreaterThanOrEqual(DEVICES);
    expect(DEVICES).toBeGreaterThan(10 * (PAGE_SCANS + COUNT_SCANS));
  }, 120_000);
});
