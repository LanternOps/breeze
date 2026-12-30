/**
 * The work a onedrive value, sort or filter of `POST /devices/query` does
 * (feature #13852 W6b), against real Postgres as `breeze_app`:
 *
 * - a onedrive sort reads each matching device's state row once, for the one
 *   value it orders by, and the whole projection for the page's rows only;
 * - a onedrive filter reads each matching device's state row at most once;
 * - a request for one small organization reads that organization's rows only;
 * - no value, sort or filter reads a stored folder map or list: the counts are
 *   columns of the state row (`ONEDRIVE_STATE_COUNT_SQL`), so a device whose
 *   JSON is several MB, compressible or not, adds no work to a page, a count, a
 *   sort or 20 filter conditions, and its counts are exact; a map or list
 *   stored as unknown (JSON null) reads as blank;
 * - a onedrive fact in a list that does not include the projection, and in the
 *   rule of a group, reads each device's state row once however many conditions
 *   test it;
 * - 20 conditions read a device's state row as often as one does, and beside
 *   another projection's filter fields each projection makes its one shared
 *   read per device.
 *
 * The bounds count plan work, not time (as
 * deviceListPatchQueryWork.integration.test.ts): each statement the list sends
 * is captured through the postgres.js `debug` hook on the app role's pool, then
 * run again under EXPLAIN ANALYZE in the same transaction, so it plans with the
 * request's role and settings. Blocks count every page a plan touched, stored
 * JSON out of line included, so a read of a large value shows; controls show
 * that a statement reading the JSON does grow with it.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListOneDriveQueryWork.integration.test.ts
 */
import './setup';

import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import {
  DEVICE_LIST_PROJECTION_SORT_KEYS, type DeviceListOneDriveProjection, type DeviceListQueryInput, type FilterConditionGroup,
} from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { buildOrgAccessClosures } from '../../middleware/auth';
import { evaluateFilterInOrgs } from '../../services/filterEngine';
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
const SMALL = 3;
const ALL = DEVICES + SMALL;
const PAGE_SIZE = 10;
const TABLE = 'onedrive_device_state';

/** The state row's device key: unique, on `device_id` alone (`expectDeviceKey`). */
const DEVICE_KEY = 'onedrive_device_state_pkey';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Function Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Temp Written Blocks'?: number;
  Plans?: PlanNode[];
}

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

/** A scan that looks up one device's row by the unique device key: each loop reads at most one row. */
const probesDeviceKey = (node: PlanNode): boolean => node['Node Type'] === 'Index Scan'
  && node['Index Name'] === DEVICE_KEY && /^\(device_id = [\w.]+\)$/.test(node['Index Cond'] ?? '');

/**
 * Rows the plan's scans of `table` read: returned or filtered out, over all loops.
 *
 * EXPLAIN reports each figure per loop, rounded: Postgres 16 prints `Actual
 * Rows` and the removed rows as whole numbers, Postgres 18 prints `Actual Rows`
 * to two decimals and the removed rows still whole. A device-key lookup that
 * finds a matching row in half its loops and filters the other half reads one
 * row per loop; 16 shows that as 0 + 1, 18 as 0.5 + 1. Such a lookup reads at
 * most one row per loop, so its figure counts as at most 1: a second read of a
 * device's row is a second loop (or a second scan) and still counts.
 */
function rowsRead(plan: PlanNode, table: string): number {
  return Math.round(nodesOf(plan)
    .filter((node) => node['Relation Name'] === table && node['Node Type'] !== 'Bitmap Index Scan')
    .reduce((sum, node) => {
      const perLoop = (node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0);
      return sum + (probesDeviceKey(node) ? Math.min(perLoop, 1) : perLoop) * (node['Actual Loops'] ?? 0);
    }, 0));
}

/**
 * `index` is unique, whole-table, and keyed on the `device_id` column alone (one
 * key column, no expression): what `rowsRead` relies on for a device-key lookup.
 */
async function expectDeviceKey(index: string): Promise<void> {
  const rows = await getTestDb().execute(sql`
    SELECT i.indisunique AS "unique", i.indpred IS NULL AS "whole", i.indexprs IS NULL AS "plain", i.indnkeyatts::int AS "keys",
           (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a
             WHERE a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)) AS "columns"
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = ${index} AND c.relnamespace = 'public'::regnamespace`);
  expect(Array.from(rows)).toEqual([{ unique: true, whole: true, plain: true, keys: 1, columns: ['device_id'] }]);
}

/** How many times the plan scanned `table`. */
function scansOf(plan: PlanNode, table: string): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === table && node['Node Type'] !== 'Bitmap Index Scan')
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** Function scans of the plan over JSON (a folder map or a list expanded): none when only the stored counts are read. */
function jsonScans(plan: PlanNode): number {
  return nodesOf(plan)
    .filter((node) => node['Node Type'] === 'Function Scan' && (node['Function Name'] ?? '').startsWith('jsonb_'))
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** Blocks the plan read, stored lists and folder maps out of line included: each time one is read again, its blocks count again. */
const blocksRead = (plan: PlanNode): number => (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);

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
 * Organization A: DEVICES devices, each with a state row (three folders, one
 * library, drift on every fifth). Organization B: SMALL of the same.
 */
async function seed(): Promise<TwoPartners> {
  const f = await seedTwoPartners();
  const admin = getTestDb();
  for (const [orgId, siteId, n] of [[f.p1.orgA, f.p1.siteA1, DEVICES], [f.p1.orgB, f.p1.siteB1, SMALL]] as const) {
    await admin.execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${orgId}::uuid, ${siteId}::uuid, gen_random_uuid()::text, 'odw-' || lpad(n::text, 5, '0'), 'windows', '11', 'amd64', '1'
        FROM generate_series(1, ${n}) n`);
  }
  await admin.execute(sql`
    INSERT INTO onedrive_device_state (device_id, org_id, signed_in, files_on_demand_on, kfm_folder_states,
      mounted_libraries, entitled_libraries, drift_entries, last_reported_at)
    SELECT d.id, d.org_id, n % 2 = 0, n % 3 = 0,
      jsonb_build_object('Desktop', 'redirected', 'Documents', CASE WHEN n % 4 = 0 THEN 'notRedirected' ELSE 'redirected' END, 'Pictures', 'redirected'),
      jsonb_build_array('lib-' || (n % 7)), jsonb_build_array('lib-1', 'lib-2'),
      CASE WHEN n % 5 = 0 THEN jsonb_build_array(jsonb_build_object('reason', 'notMounted')) ELSE '[]'::jsonb END,
      (now() AT TIME ZONE 'UTC') - (n || ' minutes')::interval
    FROM (SELECT id, org_id, row_number() OVER (ORDER BY hostname) AS n FROM devices
           WHERE org_id IN (${f.p1.orgA}::uuid, ${f.p1.orgB}::uuid)) d`);
  for (const table of ['devices', TABLE, 'organizations']) await admin.execute(sql.raw(`ANALYZE public.${table}`));
  await expectDeviceKey(DEVICE_KEY);
  return f;
}

function partner(f: TwoPartners): { auth: DeviceListAuth; context: DbAccessContext } {
  const orgIds = [f.p1.orgA, f.p1.orgB];
  return {
    auth: { scope: 'partner', orgId: null, partnerId: f.p1.id, partnerOrgAccess: 'all', accessibleOrgIds: orgIds,
      ...buildOrgAccessClosures(orgIds) } as DeviceListAuth,
    context: { scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [f.p1.id], userId: null, currentPartnerId: f.p1.id },
  };
}

/** The stored JSON of a state row. */
const JSON_COLUMNS = /kfm_folder_states|mounted_libraries|entitled_libraries|drift_entries|signed_in_upns/;

const PAGE = /WITH list_/;
const COUNT = /AS agent_count/;

async function listPlans(f: TwoPartners, request: Record<string, unknown>) {
  const { auth, context } = partner(f);
  const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'onedrive' }], ...request }) as DeviceListQueryInput;
  return withDbAccessContext(context, async () => {
    const { value, plans } = await plansOf(() => runDeviceListQuery(auth, undefined, query), new RegExp(`${PAGE.source}|${COUNT.source}`));
    const sent = recorder.statements.filter((s) => PAGE.test(s.query) || COUNT.test(s.query));
    expect(sent.map((s) => (COUNT.test(s.query) ? 'count' : 'page'))).toEqual(['page', 'count']);
    // Neither statement names a stored folder map or list: only the counts stored beside them.
    for (const statement of sent) expect(statement.query).not.toMatch(JSON_COLUMNS);
    return { result: value, page: plans[0]!, count: plans[1]! };
  });
}

const filter = (field: string, operator: string, value?: unknown) =>
  ({ filter: { operator: 'AND', conditions: [{ field, operator, value }] } });

const over = (name: string, n: number, bound: number): string[] => (n <= bound ? [] : [`${name}: ${n} > ${bound}`]);

const SORT_KEYS = DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith('onedrive.'));

describe('POST /devices/query: the work of a onedrive sort and a onedrive filter', () => {
  runDb('a onedrive sort reads one state row per matching device, and the whole projection for the page only', async () => {
    const f = await seed();
    expect(SORT_KEYS.length).toBe(8);
    const misses: string[] = [];
    for (const key of SORT_KEYS) {
      for (const dir of ['asc', 'desc']) {
        const { result, page } = await listPlans(f, { sort: { key, dir } });
        expect(result.data).toHaveLength(PAGE_SIZE);
        const name = `${key} ${dir}`;
        misses.push(...over(`${name} state rows`, rowsRead(page, TABLE), ALL + PAGE_SIZE));
        misses.push(...over(`${name} state scans`, scansOf(page, TABLE), ALL + PAGE_SIZE));
        misses.push(...over(`${name} JSON scans`, jsonScans(page), 0));
      }
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('a onedrive filter reads each matching device\'s state row at most once', async () => {
    const f = await seed();
    const misses: string[] = [];
    const cases: Array<[string, string, unknown, number]> = [
      ['onedrive.reported', 'equals', true, ALL],
      ['onedrive.reported', 'equals', false, 0],
      ['onedrive.signedIn', 'equals', true, 301],
      ['onedrive.filesOnDemandOn', 'notEquals', true, 402],
      ['onedrive.kfmProtected', 'equals', false, 150],
      ['onedrive.kfmRedirected', 'lessThan', 3, 150],
      ['onedrive.driftCount', 'greaterThan', 0, 120],
      ['onedrive.mountedCount', 'equals', 1, ALL],
      ['onedrive.entitledCount', 'greaterThanOrEquals', 2, ALL],
      ['onedrive.kfmFolders', 'equals', 3, ALL],
      ['onedrive.lastReportedAt', 'withinLast', { amount: 1, unit: 'days' }, ALL],
      ['onedrive.lastReportedAt', 'isNull', undefined, 0],
    ];
    for (const [field, operator, value, total] of cases) {
      const { result, page, count } = await listPlans(f, filter(field, operator, value));
      const name = `${field} ${operator} ${JSON.stringify(value)}`;
      expect({ name, total: result.pagination.total }).toEqual({ name, total });
      misses.push(...over(`${name} count rows`, rowsRead(count, TABLE), ALL));
      misses.push(...over(`${name} count scans`, scansOf(count, TABLE), ALL));
      misses.push(...over(`${name} page rows`, rowsRead(page, TABLE), ALL + PAGE_SIZE));
      misses.push(...over(`${name} JSON scans`, jsonScans(page) + jsonScans(count), 0));
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('a request for one small organization reads that organization\'s rows only', async () => {
    const f = await seed();
    const misses: string[] = [];
    for (const request of [
      { sort: { key: 'onedrive.driftCount', dir: 'desc' } }, { sort: { key: 'onedrive.kfmRedirected', dir: 'asc' } },
      filter('onedrive.reported', 'equals', true), filter('onedrive.kfmFolders', 'equals', 3),
    ]) {
      const { result, page, count } = await listPlans(f, { ...request, scope: { orgIds: [f.p1.orgB] } });
      expect(result.pagination.total).toBe(SMALL);
      const name = JSON.stringify(request);
      misses.push(...over(`${name} page rows`, rowsRead(page, TABLE), 4 * SMALL));
      misses.push(...over(`${name} count rows`, rowsRead(count, TABLE), 4 * SMALL));
    }
    expect(misses).toEqual([]);
  }, 120_000);

  /**
   * Organization A with six devices, each with a state row of three folders and
   * one entry per list. `big` then replaces the first device's (`odl-1`) folder
   * map and lists, written straight to the table as a row stored before the
   * heartbeat applied its bounds would be (its counts are still exact).
   */
  async function seedSix(big?: { entries: number; compressible: boolean }) {
    const f = await seedTwoPartners();
    const admin = getTestDb();
    await admin.execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${f.p1.orgA}::uuid, ${f.p1.siteA1}::uuid, gen_random_uuid()::text, 'odl-' || n, 'windows', '11', 'amd64', '1' FROM generate_series(1, 6) n`);
    await admin.execute(sql`
      INSERT INTO onedrive_device_state (device_id, org_id, signed_in, files_on_demand_on, kfm_folder_states, mounted_libraries, entitled_libraries, drift_entries)
      SELECT id, org_id, true, true, '{"Desktop": "redirected", "Documents": "not_redirected", "Pictures": "redirected"}'::jsonb, '["a"]'::jsonb, '["a"]'::jsonb, '[{"reason": "not_mounted"}]'::jsonb
        FROM devices WHERE org_id = ${f.p1.orgA}::uuid`);
    if (big) {
      // Random text is stored at about its size; one repeated text compresses to a small fraction of it.
      const text = big.compressible ? sql`repeat('C:\\Users\\u\\Contoso\\Library', 2)` : sql`gen_random_uuid()::text || gen_random_uuid()::text`;
      const list = sql`(SELECT jsonb_agg(${text}) FROM generate_series(1, ${big.entries}::int) n)`;
      await admin.execute(sql`
        UPDATE onedrive_device_state SET
          kfm_folder_states = (SELECT jsonb_object_agg('f' || n || ${big.compressible ? sql`''` : sql`gen_random_uuid()::text`}, 'redirected') FROM generate_series(1, ${big.entries}::int) n),
          mounted_libraries = ${list}, entitled_libraries = ${list}, drift_entries = ${list}
        WHERE device_id = (SELECT id FROM devices WHERE org_id = ${f.p1.orgA}::uuid AND hostname = 'odl-1')`);
    }
    // Vacuumed, so a block count holds no dead rows of the writes before.
    for (const table of ['devices', TABLE, 'organizations']) await admin.execute(sql.raw(`VACUUM (ANALYZE) public.${table}`));
    const [sizes] = await admin.execute(sql`
      SELECT pg_column_size(ods.mounted_libraries) AS stored, octet_length(ods.mounted_libraries::text) AS text,
             pg_column_size(ods.kfm_folder_states) AS map_stored, octet_length(ods.kfm_folder_states::text) AS map_text
        FROM onedrive_device_state ods JOIN devices d ON d.id = ods.device_id
       WHERE d.org_id = ${f.p1.orgA}::uuid AND d.hostname = 'odl-1'`) as unknown as Array<{ stored: number; text: number; map_stored: number; map_text: number }>;
    return { f, sizes: sizes! };
  }

  type Row = { id: string; hostname: string; projections: { onedrive: DeviceListOneDriveProjection } };
  const rowOf = (result: { data: unknown }, hostname = 'odl-1') => (result.data as unknown as Row[]).find((row) => row.hostname === hostname)!;
  const MB = 1024 * 1024;
  const COUNTS = ['kfmFolders', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount'] as const;

  /** `n` conditions over the counts that hold for every device with a count (AND) or for none (OR), so every one is evaluated. */
  const conditions = (operator: 'AND' | 'OR', n: number, fields: readonly string[] = COUNTS) => ({
    filter: { operator, conditions: Array.from({ length: n }, (_, i) => ({
      field: `onedrive.${fields[i % fields.length]}`, operator: operator === 'AND' ? 'notEquals' : 'equals', value: 1_000_000 + i,
    })) },
  });

  /** Every kind of read of the counts: the page, each sort, each filter, many filters, and all of them at once. */
  const REQUESTS: ReadonlyArray<Record<string, unknown>> = [
    {},
    ...['kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount'].map((key) => ({ sort: { key: `onedrive.${key}`, dir: 'desc' } })),
    ...COUNTS.map((name) => filter(`onedrive.${name}`, 'notEquals', 1_000_000)),
    filter('onedrive.kfmProtected', 'equals', false),
    conditions('AND', 20), conditions('OR', 20),
    { ...conditions('AND', 20), sort: { key: 'onedrive.driftCount', dir: 'desc' } },
  ];

  /** Blocks of one statement that measures one list of every device: what reading a stored list costs. */
  const controlBlocks = async (f: TwoPartners) => {
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT sum(jsonb_array_length(ods.mounted_libraries)) AS control FROM onedrive_device_state ods`), /AS control/));
    return blocksRead(plans[0]!);
  };
  /** A few blocks either way: visibility, index descents. */
  const SLACK = 4;

  for (const compressible of [false, true]) {
    const kind = compressible ? 'compressible' : 'incompressible';

    runDb(`an old ${kind} map and lists of several MB read their exact counts in the value, every sort and every filter; JSON null reads as blank`, async () => {
      const entries = compressible ? 200_000 : 50_000;
      const { f, sizes } = await seedSix({ entries, compressible });
      expect(sizes.text).toBeGreaterThan(3 * MB);
      if (compressible) expect(sizes.stored, 'stored far below its size').toBeLessThan(sizes.text / 20);
      // odl-2's map and lists were over the heartbeat's bounds: stored as unknown (JSON null).
      await getTestDb().execute(sql`
        UPDATE onedrive_device_state SET kfm_folder_states = 'null'::jsonb, mounted_libraries = 'null'::jsonb,
          entitled_libraries = 'null'::jsonb, drift_entries = 'null'::jsonb
        WHERE device_id = (SELECT id FROM devices WHERE org_id = ${f.p1.orgA}::uuid AND hostname = 'odl-2')`);
      const { result } = await listPlans(f, {});
      const device = rowOf(result);
      // Exact: no bound applied to a stored count.
      expect(device.projections.onedrive).toMatchObject({
        reported: true, signedIn: true, filesOnDemandOn: true,
        kfmFolders: entries, kfmRedirected: entries, kfmProtected: true, mountedCount: entries, entitledCount: entries, driftCount: entries,
      });
      const unknown = rowOf(result, 'odl-2');
      expect(unknown.projections.onedrive).toMatchObject({
        reported: true, signedIn: true, kfmFolders: null, kfmRedirected: null, kfmProtected: null, mountedCount: null, entitledCount: null, driftCount: null,
      });
      expect(rowOf(result, 'odl-3').projections.onedrive).toMatchObject({ kfmFolders: 3, kfmRedirected: 2, mountedCount: 1, entitledCount: 1, driftCount: 1 });

      // A device with no state, to sort beside: it and the unknown one are blank, so both are at the same end;
      // the large device sorts by its count.
      await getTestDb().execute(sql`
        INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
        VALUES (${f.p1.orgA}::uuid, ${f.p1.siteA1}::uuid, gen_random_uuid()::text, 'odl-none', 'windows', '11', 'amd64', '1')`);
      for (const key of ['kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount']) {
        for (const dir of ['asc', 'desc']) {
          const names = ((await listPlans(f, { sort: { key: `onedrive.${key}`, dir } })).result.data as unknown as Row[]).map((row) => row.hostname);
          expect(names, `${key} ${dir}`).toHaveLength(7);
          const blank = [names.indexOf('odl-2'), names.indexOf('odl-none')].sort();
          expect([[0, 1], [5, 6]], `${key} ${dir} ${names.join()}`).toContainEqual(blank);
          const counted = names.filter((name) => name !== 'odl-2' && name !== 'odl-none');
          expect(counted.indexOf('odl-1'), `${key} ${dir} ${names.join()}`).toBe(dir === 'desc' ? 0 : 4);
        }
      }
      // A filter compares the exact count; a blank value matches no comparison of a count, as a device with no state.
      for (const name of COUNTS) {
        const over = (await listPlans(f, filter(`onedrive.${name}`, 'greaterThan', entries - 1))).result;
        expect((over.data as unknown as Row[]).map((row) => row.hostname), name).toEqual(['odl-1']);
        const all = (await listPlans(f, filter(`onedrive.${name}`, 'greaterThanOrEquals', 0))).result;
        expect(all.pagination.total, name).toBe(5);
      }
      const matches: string[] = [];
      for (const name of COUNTS) {
        for (const [operator, value] of [['equals', 0], ['notEquals', 0], ['notEquals', 1_000_000], ['greaterThan', 0], ['lessThan', 1_000_000], ['lessThanOrEquals', 1_000_000]] as const) {
          const found = (await listPlans(f, filter(`onedrive.${name}`, operator, value))).result;
          if ((found.data as unknown as Row[]).some((row) => row.id === unknown.id)) matches.push(`${name} ${operator} ${value}`);
        }
      }
      for (const [operator, value] of [['equals', true], ['equals', false], ['notEquals', true], ['notEquals', false]] as const) {
        const found = (await listPlans(f, filter('onedrive.kfmProtected', operator, value))).result;
        if ((found.data as unknown as Row[]).some((row) => row.id === unknown.id)) matches.push(`kfmProtected ${operator} ${value}`);
      }
      // "Is not" on folder protection is the exception: it finds a device that reported without the value.
      expect(matches).toEqual(['kfmProtected notEquals true', 'kfmProtected notEquals false']);
      // Both reported.
      expect((await listPlans(f, filter('onedrive.reported', 'equals', true))).result.pagination.total).toBe(6);
    }, 180_000);
  }

  runDb('one device holding an old map and lists of several MB, compressible or not, adds no work to a page, a count, a sort or 20 conditions', async () => {
    const seeds = [
      ['small', await seedSix()],
      ['incompressible', await seedSix({ entries: 50_000, compressible: false })],
      ['compressible', await seedSix({ entries: 200_000, compressible: true })],
    ] as const;
    const blocks = new Map<string, number[]>();
    const controls = new Map<string, number>();
    const misses: string[] = [];
    for (const [name, { f, sizes }] of seeds) {
      if (name !== 'small') expect(sizes.text, name).toBeGreaterThan(3 * MB);
      const row: number[] = [];
      for (const request of REQUESTS) {
        const { page, count } = await listPlans(f, request);
        row.push(blocksRead(page), blocksRead(count));
        misses.push(...over(`${name} ${JSON.stringify(request).slice(0, 60)} JSON scans`, jsonScans(page) + jsonScans(count), 0));
      }
      blocks.set(name, row);
      controls.set(name, await controlBlocks(f));
    }
    const small = blocks.get('small')!;
    for (const name of ['incompressible', 'compressible']) {
      blocks.get(name)!.forEach((n, i) => {
        misses.push(...over(`${name} ${i % 2 ? 'count' : 'page'} ${JSON.stringify(REQUESTS[i >> 1]).slice(0, 80)}`, n, small[i]! + SLACK));
      });
    }
    expect(misses).toEqual([]);
    // Control: a statement that reads one of the stored lists does grow with it, compressed or not.
    expect(controls.get('incompressible')! - controls.get('small')!).toBeGreaterThan(200);
    expect(controls.get('compressible')! - controls.get('small')!).toBeGreaterThan(SLACK);
  }, 300_000);

  runDb('20 conditions read a device\'s state row as often as one condition per value does', async () => {
    const { f } = await seedSix({ entries: 50_000, compressible: false });
    const misses: string[] = [];
    for (const operator of ['AND', 'OR'] as const) {
      for (const fields of [['kfmFolders'], COUNTS]) {
        const few = await listPlans(f, conditions(operator, fields.length, fields));
        const many = await listPlans(f, conditions(operator, 20, fields));
        // AND: all six devices (odl-1's counts are exact, 50,000 each, and equal none of the values).
        const total = operator === 'AND' ? 6 : 0;
        expect([few.result.pagination.total, many.result.pagination.total]).toEqual([total, total]);
        const name = `${operator} ${fields.join()}`;
        for (const kind of ['page', 'count'] as const) {
          misses.push(...over(`${name} ${kind} state rows`, rowsRead(many[kind], TABLE), rowsRead(few[kind], TABLE)));
          misses.push(...over(`${name} ${kind} state scans`, scansOf(many[kind], TABLE), scansOf(few[kind], TABLE)));
          misses.push(...over(`${name} ${kind} blocks`, blocksRead(many[kind]), blocksRead(few[kind]) + SLACK));
        }
      }
    }
    expect(misses).toEqual([]);
  }, 180_000);

  runDb('filter fields of two projections in one request: each projection makes one shared read per device', async () => {
    const f = await seed();
    await getTestDb().execute(sql`
      INSERT INTO security_status (device_id, org_id, provider, encryption_status, encryption_details, local_admin_summary)
      SELECT d.id, d.org_id, 'other', 'encrypted', '{"source": "bitlocker"}'::jsonb, '{"accounts": [{}, {}]}'::jsonb
        FROM devices d WHERE d.org_id IN (${f.p1.orgA}::uuid, ${f.p1.orgB}::uuid)`);
    await getTestDb().execute(sql`ANALYZE public.security_status`);
    const include = [{ name: 'onedrive' }, { name: 'securityStatus' }];
    const both = (n: number, operator: 'AND' | 'OR') => ({
      include,
      filter: { operator, conditions: Array.from({ length: n }, (_, i) => (i % 2
        ? { field: 'securityStatus.adminAccounts', operator: operator === 'AND' ? 'notEquals' : 'equals', value: 1_000 + i }
        : { field: `onedrive.${COUNTS[(i >> 1) % COUNTS.length]}`, operator: operator === 'AND' ? 'notEquals' : 'equals', value: 1_000_000 + i })) },
    });
    const misses: string[] = [];
    for (const operator of ['AND', 'OR'] as const) {
      const few = await listPlans(f, both(2, operator));
      const many = await listPlans(f, both(20, operator));
      expect([few.result.pagination.total, many.result.pagination.total]).toEqual(operator === 'AND' ? [ALL, ALL] : [0, 0]);
      for (const kind of ['page', 'count'] as const) {
        const plan = many[kind];
        for (const table of [TABLE, 'security_status']) {
          const name = `${operator} ${kind} ${table}`;
          // One shared read per matching device for the filter, and the page's own lateral for its rows.
          misses.push(...over(`${name} scans`, scansOf(plan, table), ALL + (kind === 'page' ? PAGE_SIZE : 0)));
          misses.push(...over(`${name} rows`, rowsRead(plan, table), ALL + (kind === 'page' ? PAGE_SIZE : 0)));
          misses.push(...over(`${name} as many as two conditions`, scansOf(plan, table), scansOf(few[kind], table)));
        }
      }
    }
    expect(misses).toEqual([]);
  }, 180_000);

  /** Every fact at once: conditions that hold for every device (AND), or for none (OR), so each one is evaluated. */
  const everyFact = (operator: 'AND' | 'OR') => ({ operator, conditions: [
    ...conditions(operator, 20).filter.conditions,
    ...COUNTS.map((name) => ({ field: `onedrive.${name}`, operator: operator === 'AND' ? 'isNotNull' : 'isNull' })),
    { field: 'onedrive.kfmProtected', operator: operator === 'AND' ? 'isNotNull' : 'isNull' },
  ] });

  runDb('a fact without its projection reads each state once', async () => {
    const f = await seed();
    const misses: string[] = [];
    const cases = [
      ...COUNTS.map((name) => filter(`onedrive.${name}`, 'notEquals', 1_000_000).filter),
      filter('onedrive.kfmProtected', 'isNotNull').filter, filter('onedrive.reported', 'equals', true).filter,
      filter('onedrive.lastReportedAt', 'isNotNull').filter, everyFact('AND'), everyFact('OR'),
    ];
    for (const rule of cases) {
      const { result, page, count } = await listPlans(f, { include: [], filter: rule });
      const name = JSON.stringify(rule).slice(0, 90);
      expect({ name, total: result.pagination.total }).toEqual({ name, total: rule.operator === 'OR' ? 0 : ALL });
      for (const [kind, plan] of [['page', page], ['count', count]] as const) {
        misses.push(...over(`${name} ${kind} rows`, rowsRead(plan, TABLE), ALL));
        misses.push(...over(`${name} ${kind} scans`, scansOf(plan, TABLE), ALL));
        misses.push(...over(`${name} ${kind} JSON scans`, jsonScans(plan), 0));
      }
    }
    expect(misses).toEqual([]);
  }, 180_000);

  runDb('a group\'s rule reads each state once', async () => {
    const f = await seed();
    const misses: string[] = [];
    for (const operator of ['AND', 'OR'] as const) {
      const rule = everyFact(operator) as unknown as FilterConditionGroup;
      const { value, plans } = await withDbAccessContext(partner(f).context, async () => {
        const answer = await plansOf(() => evaluateFilterInOrgs(rule, { orgIds: [f.p1.orgA] }), /list_filter_onedrive/);
        for (const statement of recorder.statements) expect(statement.query).not.toMatch(JSON_COLUMNS);
        return answer;
      });
      expect(value.deviceIds).toHaveLength(operator === 'AND' ? DEVICES : 0);
      // One statement answers the rule, and it reads the state of that organization's devices only.
      expect(plans).toHaveLength(1);
      misses.push(...over(`${operator} rows`, rowsRead(plans[0]!, TABLE), ALL));
      misses.push(...over(`${operator} scans`, scansOf(plans[0]!, TABLE), DEVICES));
      misses.push(...over(`${operator} JSON scans`, jsonScans(plans[0]!), 0));
    }
    expect(misses).toEqual([]);
  }, 120_000);

  // Control: on a statement that tests the same 20 conditions as separate reads,
  // the scan and row counters report that work, far above the bounds used here.
  // `OFFSET 0` keeps each condition its own subquery, run per device (a subplan,
  // not a join): without it Postgres 18 turns the 20 lookups of the same unique
  // key into one read of the row (it removes the self-joins), and the statement
  // would not do the per-condition work this control is for.
  runDb('the counters report per-condition reads', async () => {
    const f = await seed();
    const reads = Array.from({ length: 20 }, (_, i) => sql`EXISTS (SELECT 1 FROM onedrive_device_state ods WHERE ods.device_id = d.id AND ods.mounted_library_count <> ${1_000_000 + i} OFFSET 0)`);
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT count(*) AS control FROM devices d WHERE ${sql.join(reads, sql` AND `)}`), /AS control/));
    expect(plans).toHaveLength(1);
    expect(scansOf(plans[0]!, TABLE)).toBeGreaterThanOrEqual(2 * ALL);
    expect(rowsRead(plans[0]!, TABLE)).toBeGreaterThanOrEqual(2 * ALL);
  }, 120_000);
});
