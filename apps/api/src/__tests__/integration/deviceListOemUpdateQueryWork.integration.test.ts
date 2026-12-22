/**
 * The work an `oemUpdate` sort or filter of `POST /devices/query` does
 * (feature #13852 W6b, #13868), against real Postgres as `breeze_app`:
 *
 * - a sort reads each matching device's status and policy side at most once,
 *   and the projection's own values for the page's rows only;
 * - a filter leaf reads them at most once per device, in the page and the count;
 * - a request for one small organization reads that organization's rows only.
 *
 * Both tables hold at most one row per device. Postgres may read them by one
 * index probe per matching device (it does on this fixture: the alternative
 * hashes every tenant's rows) or by one hashed pass; either reads each row
 * once. The bounds fail when a device's row is read twice, which is what
 * evaluating the projection for every matching device on top of the sort, or a
 * leaf re-read per condition, would do.
 *
 * The bounds count plan work, not time (as deviceListPatchQueryWork and
 * reviewedGroupReadsWithoutStatistics): each statement the list sends is
 * captured through the postgres.js `debug` hook on the app role's pool, then
 * run again under EXPLAIN ANALYZE in the same transaction, so it plans with the
 * request's role and settings. The last case runs the counters on a statement
 * that reads the status row twice per device.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListOemUpdateQueryWork.integration.test.ts
 */
import './setup';

import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQueryInput } from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { buildOrgAccessClosures } from '../../middleware/auth';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import type { DeviceListAuth } from '../../services/deviceListQuery/scope';
import { oemGatesFingerprint } from '../../services/oemUpdates/policySideStore';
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
const SMALL = 3;
const ALL = DEVICES + SMALL;
const PAGE_SIZE = 10;
const STATUS = 'device_oem_update_status';
const SIDE = 'device_oem_policy_side';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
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

/** How many times the plan scanned `table`: once per device when it is probed device by device, once when hashed. */
function scansOf(plan: PlanNode, table: string): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === table && node['Node Type'] !== 'Bitmap Index Scan')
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
 * Organization A: DEVICES devices, organization B: SMALL. Every device has a
 * status row and a trusted policy side; one in ten failed its last run, every
 * other one has a lane, and every third one ran in the last week.
 */
async function seed(): Promise<{ f: TwoPartners }> {
  vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'true');
  const f = await seedTwoPartners();
  const admin = getTestDb();
  for (const [orgId, siteId, n] of [[f.p1.orgA, f.p1.siteA1, DEVICES], [f.p1.orgB, f.p1.siteB1, SMALL]] as const) {
    await admin.execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${orgId}::uuid, ${siteId}::uuid, gen_random_uuid()::text, 'oem-' || lpad(n::text, 5, '0'), 'windows', '11', 'amd64', '1'
        FROM generate_series(1, ${n}) n`);
  }
  const numbered = sql`(SELECT d.id, d.org_id, row_number() OVER (ORDER BY d.hostname) AS n FROM devices d
    WHERE d.org_id IN (${f.p1.orgA}::uuid, ${f.p1.orgB}::uuid))`;
  await admin.execute(sql`
    INSERT INTO device_oem_update_status (device_id, org_id, lane, applicability, occurrence_key, attempts, last_outcome, last_attempt_at, last_success_at)
    SELECT t.id, t.org_id, (ARRAY['dell', 'hp', 'lenovo', 'surface'])[(t.n % 4) + 1], 'applicable', 'occ-1', 1,
      CASE WHEN t.n % 10 = 0 THEN 'failed' ELSE 'success' END,
      now() - make_interval(days => (t.n % 21)::int),
      CASE WHEN t.n % 10 = 0 THEN NULL ELSE now() - make_interval(days => (t.n % 21)::int) END
    FROM ${numbered} t`);
  await admin.execute(sql`
    INSERT INTO device_oem_policy_side (device_id, org_id, offered_lane, gates_fingerprint, link_enabled, reboot_mode, occurrence_key, managed_since)
    SELECT t.id, t.org_id, CASE WHEN t.n % 2 = 0 THEN 'dell' END, ${oemGatesFingerprint()}, true, 'overnight', 'occ-1', now() - interval '90 days'
    FROM ${numbered} t`);
  for (const table of ['devices', STATUS, SIDE, 'organizations']) {
    await admin.execute(sql.raw(`ANALYZE public.${table}`));
  }
  return { f };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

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
  const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'oemUpdate' }], ...request }) as DeviceListQueryInput;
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

const SORT_KEYS = ['oemUpdate.state', 'oemUpdate.lane', 'oemUpdate.lastAttemptAt', 'oemUpdate.lastSuccessAt'];
const FILTERS: Array<[string, string, unknown]> = [
  ['oemUpdate.state', 'equals', 'failing'],
  ['oemUpdate.state', 'in', ['failing', 'overdue']],
  ['oemUpdate.state', 'notIn', ['up_to_date']],
  ['oemUpdate.lane', 'equals', 'dell'],
  ['oemUpdate.lane', 'isNull', undefined],
  ['oemUpdate.lastAttemptAt', 'withinLast', { amount: 7, unit: 'days' }],
  ['oemUpdate.lastSuccessAt', 'isNull', undefined],
];

const CONDITIONS = 20;
/** By field, the `i`th condition that holds for most seeded devices (AND) or for none (OR). */
const MANY: Record<string, (operator: 'AND' | 'OR', i: number) => { operator: string; value?: unknown }> = {
  'oemUpdate.state': (operator) => ({ operator: operator === 'AND' ? 'notEquals' : 'equals', value: 'not_managed' }),
  'oemUpdate.lane': (operator) => ({ operator: operator === 'AND' ? 'isNotNull' : 'isNull' }),
  'oemUpdate.lastAttemptAt': (operator, i) => ({ operator: operator === 'AND' ? 'before' : 'after', value: `2099-01-${String(i + 1).padStart(2, '0')}` }),
  'oemUpdate.lastSuccessAt': (operator, i) => ({ operator: operator === 'AND' ? 'before' : 'after', value: `2099-01-${String(i + 1).padStart(2, '0')}` }),
};
const manyConditions = (operator: 'AND' | 'OR', fields: readonly string[], n: number) => ({
  filter: { operator, conditions: Array.from({ length: n }, (_, i) => {
    const field = fields[i % fields.length]!;
    return { field, ...MANY[field]!(operator, i) };
  }) },
});

describe('POST /devices/query: the work of an oemUpdate sort and filter', () => {
  runDb('a sort reads each matching device\'s rows at most once, and the projection for the page only', async () => {
    const { f } = await seed();
    const misses: string[] = [];
    for (const key of SORT_KEYS) {
      for (const dir of ['asc', 'desc']) {
        const { result, page } = await listPlans(f, { sort: { key, dir } });
        expect(result.data).toHaveLength(PAGE_SIZE);
        const name = `${key} ${dir}`;
        // The sort value reads each matching device's row once, then the projection one per page row.
        // The value is read for every matching device, not only the page.
        expect(rowsRead(page, STATUS), name).toBeGreaterThanOrEqual(ALL);
        for (const table of [STATUS, SIDE]) {
          misses.push(...over(`${name} ${table} scans`, scansOf(page, table), ALL + PAGE_SIZE));
          misses.push(...over(`${name} ${table} rows`, rowsRead(page, table), ALL + PAGE_SIZE));
        }
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('a filter reads each device\'s rows at most once, in the page and the count', async () => {
    const { f } = await seed();
    const misses: string[] = [];
    for (const [field, operator, value] of FILTERS) {
      const { page, count } = await listPlans(f, filter(field, operator, value));
      const name = `${field} ${operator}`;
      const tables = field.endsWith('At') ? [STATUS] : [STATUS, SIDE];
      for (const table of tables) {
        expect(scansOf(count, table), `${name} ${table}`).toBeGreaterThan(0);
        misses.push(...over(`${name} count ${table} scans`, scansOf(count, table), ALL));
        misses.push(...over(`${name} count ${table} rows`, rowsRead(count, table), ALL));
        misses.push(...over(`${name} page ${table} scans`, scansOf(page, table), ALL + PAGE_SIZE));
        misses.push(...over(`${name} page ${table} rows`, rowsRead(page, table), ALL + PAGE_SIZE));
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('20 conditions read each device\'s rows as often as one condition does', async () => {
    const { f } = await seed();
    const misses: string[] = [];
    for (const operator of ['AND', 'OR'] as const) {
      for (const fields of [...Object.keys(MANY).map((field) => [field]), Object.keys(MANY)]) {
        const few = await listPlans(f, manyConditions(operator, fields, fields.length));
        const { result, page, count } = await listPlans(f, manyConditions(operator, fields, CONDITIONS));
        const name = `${operator} ${fields.join()}`;
        // More conditions of the same kinds match the same devices: most of them (AND) or none (OR), so every one is evaluated.
        expect({ name, total: result.pagination.total }).toEqual({ name, total: few.result.pagination.total });
        if (operator === 'AND') expect(result.pagination.total, name).toBeGreaterThanOrEqual(ALL / 2);
        else expect(result.pagination.total, name).toBe(0);
        const datesOnly = fields.every((field) => field.endsWith('At'));
        if (datesOnly) misses.push(...over(`${name} count ${SIDE} scans`, scansOf(count, SIDE), 0));
        for (const table of datesOnly ? [STATUS] : [STATUS, SIDE]) {
          expect(scansOf(count, table), `${name} ${table}`).toBeGreaterThan(0);
          misses.push(...over(`${name} count ${table} scans`, scansOf(count, table), ALL));
          misses.push(...over(`${name} count ${table} rows`, rowsRead(count, table), ALL));
          misses.push(...over(`${name} page ${table} scans`, scansOf(page, table), ALL + PAGE_SIZE));
          misses.push(...over(`${name} page ${table} rows`, rowsRead(page, table), ALL + PAGE_SIZE));
        }
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('a request for one small organization reads that organization\'s rows only', async () => {
    const { f } = await seed();
    const misses: string[] = [];
    for (const request of [
      { sort: { key: 'oemUpdate.state', dir: 'desc' } }, { sort: { key: 'oemUpdate.lastAttemptAt', dir: 'asc' } },
      filter('oemUpdate.state', 'equals', 'up_to_date'), filter('oemUpdate.lastSuccessAt', 'isNotNull'),
    ]) {
      const { result, page, count } = await listPlans(f, { ...request, scope: { orgIds: [f.p1.orgB] } });
      expect(result.data.length).toBeGreaterThan(0);
      const name = JSON.stringify(request);
      for (const table of [STATUS, SIDE]) {
        misses.push(...over(`${name} page ${table}`, rowsRead(page, table), 3 * SMALL));
        misses.push(...over(`${name} count ${table}`, rowsRead(count, table), 3 * SMALL));
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  // Control: on a statement that reads each device's status row twice (two
  // conditions, each its own read), the counters report it, above every bound used here.
  runDb('the counters report a row read twice per device', async () => {
    const { f } = await seed();
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT count(*) AS control FROM devices d
       WHERE (SELECT s.last_outcome FROM device_oem_update_status s WHERE s.device_id = d.id) = 'failed'
          OR (SELECT s.lane FROM device_oem_update_status s WHERE s.device_id = d.id) = 'hp'`), /AS control/));
    expect(plans).toHaveLength(1);
    expect(scansOf(plans[0]!, STATUS)).toBeGreaterThan(ALL + PAGE_SIZE);
    expect(rowsRead(plans[0]!, STATUS)).toBeGreaterThan(ALL + PAGE_SIZE);
  }, 120_000);
});
