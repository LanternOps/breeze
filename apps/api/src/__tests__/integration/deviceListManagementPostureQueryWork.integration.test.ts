/**
 * The work a `managementPosture` sort or filter of `POST /devices/query` does
 * (feature #13852 W6b), against real Postgres as `breeze_app`: every value is
 * an expression on the device row the list already reads, so a sort is one pass
 * over the matching devices, with no per-device lateral, subquery or join. A
 * filter is one pass too; the one thing it adds per device is the read its
 * conditions share, which takes the scan from the row once however many
 * conditions test it and reads no table. The projection's values are read for
 * the page's rows only.
 *
 * The bounds count plan work, not time (as #14027 and
 * deviceListPatchQueryWork.integration.test.ts): each statement the list sends
 * is captured through the postgres.js `debug` hook on the app role's pool, then
 * run again under EXPLAIN ANALYZE in the same transaction, so it plans with
 * the request's role and settings. The last case runs the counters on the
 * per-device lateral form, which they must report.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListManagementPostureQueryWork.integration.test.ts
 */
import './setup';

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

const DEVICES = 1500;
const ENTRIES_PER_DEVICE = 12;
const PAGE_SIZE = 10;
const PRODUCT = 'Product 3';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Function Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
}

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

/** Every plan node's rows (emitted and removed) times its loops: the plan's work (#14027). */
function planWork(plan: PlanNode): number {
  return Math.round(nodesOf(plan).reduce((sum, node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)
    + (node['Rows Removed by Join Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 0), 0));
}

/** The most times any one node ran: once per device when something is computed device by device in a node of its own. */
function maxLoops(plan: PlanNode): number {
  return Math.max(...nodesOf(plan).map((node) => node['Actual Loops'] ?? 0));
}

const nodeName = (node: PlanNode & { Alias?: string }): string =>
  `${node['Node Type']}:${node['Relation Name'] ?? node['Function Name'] ?? ''}:${node.Alias ?? ''}`;

/** The nodes that ran more than `bound` times, by name. */
function loopyNodes(plan: PlanNode, bound: number): Set<string> {
  return new Set(nodesOf(plan).filter((node) => (node['Actual Loops'] ?? 0) > bound).map(nodeName));
}

/** Function scans (set-returning functions such as `jsonb_array_elements`) times their loops. */
function functionScans(plan: PlanNode): number {
  return nodesOf(plan).filter((node) => node['Node Type'] === 'Function Scan').reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** Blocks the plan read, scans stored out of line included: each time one is read again, its blocks count again. */
const blocksRead = (plan: PlanNode): number => (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);

/** How many times the plan scanned `devices`. */
function deviceScans(plan: PlanNode): number {
  return nodesOf(plan).filter((node) => node['Relation Name'] === 'devices').reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

async function explain(statement: Captured): Promise<PlanNode> {
  const client = (db as unknown as { session: { client: postgres.Sql } }).session.client;
  const parameters = statement.parameters.map((p, i) => (statement.types[i] ? client.typed(p as never, statement.types[i]!) : p));
  const [row] = await client.unsafe(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${statement.query}`, parameters as never[]);
  const raw = (row as Record<string, unknown>)['QUERY PLAN'];
  return ((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan;
}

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
 * Organization A: DEVICES devices whose rmm category lists ENTRIES_PER_DEVICE
 * products; `Product 3` is active on every third device, installed on every
 * third other, and absent on the rest. Every tenth device was never scanned.
 */
async function seed(): Promise<{ f: TwoPartners }> {
  const f = await seedTwoPartners();
  const admin = getTestDb();
  await admin.execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, management_posture)
    SELECT ${f.p1.orgA}::uuid, ${f.p1.siteA1}::uuid, gen_random_uuid()::text, 'mp-' || lpad(n::text, 5, '0'), 'windows', '11', 'amd64', '1',
      CASE WHEN n % 10 = 0 THEN NULL ELSE jsonb_build_object(
        'collectedAt', to_char(timestamptz '2026-12-01 00:00Z' - n * interval '1 hour', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
        'categories', jsonb_build_object('rmm', (
          SELECT jsonb_agg(jsonb_build_object(
            'name', 'Product ' || CASE WHEN e = 3 AND n % 3 = 2 THEN 99 ELSE e END,
            'status', CASE WHEN n % 3 = 0 THEN 'active' ELSE 'installed' END,
            'version', (n % 17) || '.' || e))
          FROM generate_series(1, ${ENTRIES_PER_DEVICE}) e)))
      END
    FROM generate_series(1, ${DEVICES}) n`);
  // The baseline and the filtered list both check parked organizations. Give
  // them the same statistics before comparing the plan nodes and their work.
  await admin.execute(sql.raw('ANALYZE public.devices, public.organizations'));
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
const include = [{ name: 'managementPosture', args: { category: 'rmm', product: PRODUCT } }];

async function listPlans(f: TwoPartners, request: Record<string, unknown>) {
  const { auth, context } = partner(f);
  const query = listQuery({ pageSize: PAGE_SIZE, include, ...request }) as DeviceListQueryInput;
  return withDbAccessContext(context, async () => {
    const { value, plans } = await plansOf(() => runDeviceListQuery(auth, undefined, query), new RegExp(`${PAGE.source}|${COUNT.source}`));
    expect(recorder.statements.filter((s) => PAGE.test(s.query) || COUNT.test(s.query)).map((s) => (PAGE.test(s.query) ? 'page' : 'count')))
      .toEqual(['page', 'count']);
    return { result: value, page: plans[0]!, count: plans[1]! };
  });
}

const filter = (field: string, operator: string, value?: unknown) =>
  ({ filter: { operator: 'AND', conditions: [{ field, operator, value }] } });

/** `name: n`, when `n` is over its bound; the tests expect the list of these to be empty. */
const over = (name: string, n: number, bound: number): string[] => (n <= bound ? [] : [`${name}: ${n} > ${bound}`]);

/** Above the list's own statement: one pass, a few plan rows per device in scope, whatever the number of entries each scan lists. */
const WORK_BOUND = 4 * DEVICES;
/** A node may run once per page row (reading the page's fields), never once per device in scope. */
const LOOP_BOUND = 5 * PAGE_SIZE;

/**
 * The list's own statement with no projection, sorted by name: its scope
 * conditions already run some nodes once per device (the parked-organization
 * test), which the projection neither adds to nor changes.
 */
async function baseline(f: TwoPartners): Promise<{ loopy: Set<string>; work: number }> {
  const { page, count } = await listPlans(f, { include: undefined, sort: { key: 'hostname', dir: 'asc' } });
  return { loopy: new Set([...loopyNodes(page, LOOP_BOUND), ...loopyNodes(count, LOOP_BOUND)]), work: Math.max(planWork(page), planWork(count)) };
}

/**
 * The nodes of the read a filter's conditions share (`filterRead`), which runs
 * once per device: the join of its one row and the two levels of its
 * expressions. None of them scans a table or walks a set.
 */
const SHARED_READ_NODES: ReadonlySet<string> = new Set(['Nested Loop::', 'Result::', 'Subquery Scan::stored']);

function checkPlan(name: string, plan: PlanNode, base: { loopy: Set<string>; work: number }, allowed: ReadonlySet<string> = new Set()): string[] {
  const added = [...loopyNodes(plan, LOOP_BOUND)].filter((node) => !base.loopy.has(node) && !allowed.has(node));
  return [
    ...over(`${name} work`, planWork(plan), base.work + WORK_BOUND),
    ...added.map((node) => `${name} runs ${node} once per device`),
    // One scan of the matching devices, plus the page's own rows read by id.
    ...over(`${name} device scans`, deviceScans(plan), 1 + PAGE_SIZE),
  ];
}

describe('POST /devices/query: the work of a managementPosture sort and filter', () => {
  runDb('each sort key, both directions, is one pass over the matching devices', async () => {
    const { f } = await seed();
    const base = await baseline(f);
    const misses: string[] = [];
    for (const key of ['managementPosture.status', 'managementPosture.version', 'managementPosture.scannedAt']) {
      for (const dir of ['asc', 'desc'] as const) {
        const { result, page, count } = await listPlans(f, { sort: { key, dir } });
        expect(result.data).toHaveLength(PAGE_SIZE);
        expect(result.pagination.total).toBe(DEVICES);
        misses.push(...checkPlan(`${key} ${dir} page`, page, base), ...checkPlan(`${key} ${dir} count`, count, base));
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('each filter field and operator is one pass, in the page and the count', async () => {
    const { f } = await seed();
    const base = await baseline(f);
    const scanned = DEVICES - DEVICES / 10;
    const misses: string[] = [];
    for (const [field, operator, value, total] of [
      ['managementPosture.detected', 'equals', true, 900],
      ['managementPosture.detected', 'notEquals', true, 600],
      ['managementPosture.scannedAt', 'isNull', undefined, DEVICES / 10],
      ['managementPosture.scannedAt', 'isNotNull', undefined, scanned],
      ['managementPosture.scannedAt', 'before', '2030-01-01', scanned],
      ['managementPosture.scannedAt', 'after', '2030-01-01', 0],
      ['managementPosture.scannedAt', 'withinLast', { amount: 1, unit: 'days' }, 0],
      ['managementPosture.scannedAt', 'notWithinLast', { amount: 1, unit: 'days' }, scanned],
    ] as const) {
      const name = `${field} ${operator}`;
      const { result, page, count } = await listPlans(f, { ...filter(field, operator, value), sort: { key: 'managementPosture.version', dir: 'desc' } });
      expect({ name, total: result.pagination.total }).toEqual({ name, total });
      misses.push(...checkPlan(`${name} page`, page, base, SHARED_READ_NODES), ...checkPlan(`${name} count`, count, base, SHARED_READ_NODES));
    }
    expect(misses).toEqual([]);
  }, 120_000);

  /** Organization A with STORED devices whose scan is stored out of line: large text that does not compress. */
  const STORED = 40;
  const CONDITIONS = 20;
  async function seedStored(): Promise<TwoPartners> {
    const f = await seedTwoPartners();
    const admin = getTestDb();
    await admin.execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, management_posture)
      SELECT ${f.p1.orgA}::uuid, ${f.p1.siteA1}::uuid, gen_random_uuid()::text, 'mps-' || lpad(n::text, 5, '0'), 'windows', '11', 'amd64', '1',
        jsonb_build_object('collectedAt', '2026-12-01T00:00:00Z', 'categories', jsonb_build_object(
          'rmm', jsonb_build_array(jsonb_build_object('name', ${PRODUCT}::text, 'status', 'active', 'version', '1')),
          'mdm', (SELECT jsonb_agg(jsonb_build_object('name', gen_random_uuid()::text || gen_random_uuid()::text, 'status', 'active')) FROM generate_series(1, 400 + n * 0) e)))
      FROM generate_series(1, ${STORED}) n`);
    await admin.execute(sql.raw('VACUUM (ANALYZE) public.devices'));
    return f;
  }
  /** Conditions that hold for every stored device (AND) or for none (OR), so each is evaluated. */
  const many = (operator: 'AND' | 'OR', fields: readonly string[], n: number) => ({
    filter: { operator, conditions: Array.from({ length: n }, (_, i) => {
      const field = fields[i % fields.length]!;
      return field === 'managementPosture.detected'
        ? { field, operator: 'equals', value: operator === 'AND' }
        : { field, operator: operator === 'AND' ? 'before' : 'after', value: `2099-01-${String(i + 1).padStart(2, '0')}` };
    }) },
  });

  runDb('20 conditions read each device\'s stored scan as often as one condition per field does', async () => {
    const f = await seedStored();
    const misses: string[] = [];
    const both = ['managementPosture.detected', 'managementPosture.scannedAt'];
    const control = async (read: ReturnType<typeof sql>) => blocksRead((await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT count(${read}) AS control FROM devices d`), /AS control/))).plans[0]!);
    const none = await control(sql`pg_column_size(d.management_posture)`);
    /** Blocks of one read of every device's scan, and what two reads in one expression add: the counter sees each. */
    const once = await control(sql`d.management_posture ->> 'collectedAt'`) - none;
    expect(once).toBeGreaterThanOrEqual(STORED * 2);
    expect(await control(sql`(d.management_posture ->> 'collectedAt') || (d.management_posture ->> 'other') || (d.management_posture ->> 'collectedAt')`) - none)
      .toBeGreaterThanOrEqual(2 * once);
    const unfiltered = blocksRead((await listPlans(f, {})).count);
    for (const operator of ['AND', 'OR'] as const) {
      for (const fields of [[both[0]!], [both[1]!], both]) {
        const few = await listPlans(f, many(operator, fields, fields.length));
        const twenty = await listPlans(f, many(operator, fields, CONDITIONS));
        const total = operator === 'AND' ? STORED : 0;
        expect([few.result.pagination.total, twenty.result.pagination.total]).toEqual([total, total]);
        for (const kind of ['page', 'count'] as const) {
          misses.push(...over(`${operator} ${fields.join()} ${kind} blocks`, blocksRead(twenty[kind]), blocksRead(few[kind]) + once / 4));
        }
        // The filter reads each stored scan once, whatever it takes from it: the count reads nothing else of it.
        misses.push(...over(`${operator} ${fields.join()} count blocks over no filter`, blocksRead(twenty.count) - unfiltered, 1.25 * once));
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  // Control: the same value read through a per-device lateral over the scan's
  // entries (the drill-down's shape) is reported by every counter used here.
  runDb('the counters report per-device work', async () => {
    const { f } = await seed();
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT d.id AS control FROM devices d LEFT JOIN LATERAL (
        SELECT e.value FROM jsonb_array_elements(coalesce(d.management_posture->'categories'->'rmm', '[]'::jsonb)) e
         WHERE e.value->>'name' = ${PRODUCT}
         ORDER BY CASE e.value->>'status' WHEN 'active' THEN 0 WHEN 'installed' THEN 1 ELSE 2 END LIMIT 1) x ON true
      ORDER BY x.value->>'version' DESC NULLS LAST, d.id LIMIT ${PAGE_SIZE}`), /AS control/));
    expect(plans).toHaveLength(1);
    const plan = plans[0]!;
    expect(maxLoops(plan)).toBeGreaterThanOrEqual(DEVICES);
    expect([...loopyNodes(plan, LOOP_BOUND)]).toContain('Function Scan:jsonb_array_elements:e');
    expect(functionScans(plan)).toBeGreaterThan(DEVICES / 2);
    expect(planWork(plan)).toBeGreaterThan(WORK_BOUND);
  }, 120_000);
});
