/**
 * The work a onedrive sort or filter of `POST /devices/query` does (feature
 * #13852 W6b), against real Postgres as `breeze_app`:
 *
 * - a onedrive sort reads each matching device's state row once, for the one
 *   value it orders by, and the whole projection for the page's rows only;
 * - a onedrive filter reads each matching device's state row at most once;
 * - a request for one small organization reads that organization's rows only;
 * - however many entries a device's stored folder map and lists hold, a value, a
 *   sort and a filter read a bounded number of them, and a filter reads them once
 *   per device however many conditions it has;
 * - a folder map or a list stored over its size gate is never read: every value,
 *   sort and filter on it answers as blank, and the blocks a request reads do not
 *   grow with the stored size;
 * - a list under the gate is read from storage once per read of its device.
 *
 * The bounds count plan work, not time (as
 * deviceListPatchQueryWork.integration.test.ts): each statement the list sends
 * is captured through the postgres.js `debug` hook on the app role's pool, then
 * run again under EXPLAIN ANALYZE in the same transaction, so it plans with the
 * request's role and settings. The projection's Known Folder Move counts expand
 * each device's folder map (`jsonb_path_query`), so the function scans of a plan say
 * for how many devices the whole projection ran. The last case runs the
 * counters on a statement that does run it for every device.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListOneDriveQueryWork.integration.test.ts
 */
import './setup';

import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import { DEVICE_LIST_PROJECTION_SORT_KEYS, type DeviceListOneDriveProjection, type DeviceListQueryInput } from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { buildOrgAccessClosures } from '../../middleware/auth';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import type { DeviceListAuth } from '../../services/deviceListQuery/scope';
import { KFM_ENTRIES_READ, KFM_MAP_BYTES, LIST_BYTES } from '../../services/deviceListQuery/projections/onedrive';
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

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Function Name'?: string;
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

/** Rows the plan's scans of `table` read: returned or filtered out, over all loops. */
function rowsRead(plan: PlanNode, table: string): number {
  return Math.round(nodesOf(plan)
    .filter((node) => node['Relation Name'] === table && node['Node Type'] !== 'Bitmap Index Scan')
    .reduce((sum, node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)
      + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 0), 0));
}

/** How many times the plan scanned `table`. */
function scansOf(plan: PlanNode, table: string): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === table && node['Node Type'] !== 'Bitmap Index Scan')
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** How many devices' folder maps the plan expanded. */
function folderExpansions(plan: PlanNode): number {
  return nodesOf(plan)
    .filter((node) => node['Node Type'] === 'Function Scan' && (node['Function Name'] ?? '').startsWith('jsonb_'))
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** Folder-map entries the plan's expansions returned, over all loops. */
function entriesRead(plan: PlanNode): number {
  return nodesOf(plan)
    .filter((node) => node['Node Type'] === 'Function Scan' && (node['Function Name'] ?? '').startsWith('jsonb_'))
    .reduce((sum, node) => sum + (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 0), 0);
}

/**
 * Blocks the plan wrote to temporary files. A set-returning JSON function builds its whole result
 * before a LIMIT above it sees a row, so EXPLAIN's row counts cannot tell a
 * bounded expansion from a cut one; under a small work_mem the rows it built
 * spill, and this counts them.
 */
const spilled = (plan: PlanNode): number => plan['Temp Written Blocks'] ?? 0;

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

const PAGE = /WITH list_/;
const COUNT = /AS agent_count/;

async function listPlans(f: TwoPartners, request: Record<string, unknown>) {
  const { auth, context } = partner(f);
  const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'onedrive' }], ...request }) as DeviceListQueryInput;
  return withDbAccessContext(context, async () => {
    await db.execute(sql`SELECT set_config('work_mem', '64kB', true)`);
    const { value, plans } = await plansOf(() => runDeviceListQuery(auth, undefined, query), new RegExp(`${PAGE.source}|${COUNT.source}`));
    const kinds = recorder.statements.filter((s) => PAGE.test(s.query) || COUNT.test(s.query)).map((s) => (COUNT.test(s.query) ? 'count' : 'page'));
    expect(kinds).toEqual(['page', 'count']);
    return { result: value, page: plans[0]!, count: plans[1]! };
  });
}

const filter = (field: string, operator: string, value?: unknown) =>
  ({ filter: { operator: 'AND', conditions: [{ field, operator, value }] } });

const over = (name: string, n: number, bound: number): string[] => (n <= bound ? [] : [`${name}: ${n} > ${bound}`]);

const SORT_KEYS = DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith('onedrive.'));
/** The keys whose value is a Known Folder Move count, read from each matching device's folder map. */
const FOLDER_KEYS = new Set(['onedrive.kfmRedirected']);

describe('POST /devices/query: the work of a onedrive sort and a onedrive filter', () => {
  runDb('a onedrive sort reads one state row per matching device, and the whole projection for the page only', async () => {
    const f = await seed();
    expect(SORT_KEYS.length).toBe(7);
    const misses: string[] = [];
    for (const key of SORT_KEYS) {
      for (const dir of ['asc', 'desc']) {
        const { result, page } = await listPlans(f, { sort: { key, dir } });
        expect(result.data).toHaveLength(PAGE_SIZE);
        const name = `${key} ${dir}`;
        misses.push(...over(`${name} state rows`, rowsRead(page, TABLE), ALL + PAGE_SIZE));
        misses.push(...over(`${name} state scans`, scansOf(page, TABLE), ALL + PAGE_SIZE));
        // The projection's folder counts run for the page; a folder key reads each device's map once more.
        misses.push(...over(`${name} folder maps`, folderExpansions(page), (FOLDER_KEYS.has(key) ? ALL : 0) + 2 * PAGE_SIZE));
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
      const folders = field.startsWith('onedrive.kfm') ? ALL : 0;
      misses.push(...over(`${name} count rows`, rowsRead(count, TABLE), ALL));
      misses.push(...over(`${name} count scans`, scansOf(count, TABLE), ALL));
      misses.push(...over(`${name} count folder maps`, folderExpansions(count), folders));
      misses.push(...over(`${name} page rows`, rowsRead(page, TABLE), ALL + PAGE_SIZE));
      misses.push(...over(`${name} page folder maps`, folderExpansions(page), folders + 2 * PAGE_SIZE));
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
   * Organization A with six devices, each with a state row of three folders. The
   * first device's folder map then holds `entries` more folders, all redirected,
   * and each of its lists `entries` entries.
   */
  async function seedLarge(entries: number) {
    const f = await seedTwoPartners();
    const admin = getTestDb();
    await admin.execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT ${f.p1.orgA}::uuid, ${f.p1.siteA1}::uuid, gen_random_uuid()::text, 'odl-' || n, 'windows', '11', 'amd64', '1' FROM generate_series(1, 6) n`);
    await admin.execute(sql`
      INSERT INTO onedrive_device_state (device_id, org_id, signed_in, files_on_demand_on, kfm_folder_states, mounted_libraries, entitled_libraries, drift_entries)
      SELECT id, org_id, true, true, '{"Desktop": "redirected", "Documents": "not_redirected", "Pictures": "redirected"}'::jsonb, '["a"]'::jsonb, '["a"]'::jsonb, '[]'::jsonb
        FROM devices WHERE org_id = ${f.p1.orgA}::uuid`);
    const list = sql`(SELECT jsonb_agg('lib-' || n) FROM generate_series(1, ${entries}::int) n)`;
    await admin.execute(sql`
      UPDATE onedrive_device_state SET
        kfm_folder_states = kfm_folder_states || (SELECT jsonb_object_agg('f' || n, 'redirected') FROM generate_series(1, ${entries}::int) n),
        mounted_libraries = ${list}, entitled_libraries = ${list}, drift_entries = ${list}
      WHERE device_id = (SELECT id FROM devices WHERE org_id = ${f.p1.orgA}::uuid AND hostname = 'odl-1')`);
    for (const table of ['devices', TABLE, 'organizations']) await admin.execute(sql.raw(`ANALYZE public.${table}`));
    return f;
  }

  type LargeRow = { id: string; hostname: string; projections: { onedrive: DeviceListOneDriveProjection } };
  const large = (result: { data: unknown }) => (result.data as LargeRow[]).find((row) => row.hostname === 'odl-1')!;

  const LARGE = 20_000;
  runDb('a folder map of more folders than are read: the value, every sort and every filter answer from the same bounded read', async () => {
    expect(KFM_ENTRIES_READ).toBe(64);
    const entries = 200;
    const f = await seedLarge(entries);
    const { result } = await listPlans(f, {});
    const value = large(result).projections.onedrive;
    expect(value).toMatchObject({ kfmFolders: 64, kfmRedirected: 64, kfmProtected: true, mountedCount: entries, entitledCount: entries, driftCount: entries });
    const others = (result.data as unknown as LargeRow[]).filter((row) => row.hostname !== 'odl-1');
    expect(others.map((row) => row.projections.onedrive.kfmFolders)).toEqual([3, 3, 3, 3, 3]);

    const sorted = await listPlans(f, { sort: { key: 'onedrive.kfmRedirected', dir: 'desc' } });
    const values = (sorted.result.data as unknown as LargeRow[]).map((row) => row.projections.onedrive.kfmRedirected!);
    expect(values).toEqual([...values].sort((a, b) => b - a));
    for (const name of ['kfmFolders', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount'] as const) {
      const equal = await listPlans(f, filter(`onedrive.${name}`, 'equals', value[name]));
      expect((equal.result.data as unknown as LargeRow[]).map((row) => row.id), name).toContain(large(result).id);
      const more = await listPlans(f, filter(`onedrive.${name}`, 'greaterThan', value[name]));
      expect(more.result.pagination.total, name).toBe(0);
    }
    const isProtected = await listPlans(f, filter('onedrive.kfmProtected', 'equals', true));
    expect(isProtected.result.pagination.total).toBe(1);
  }, 120_000);

  /**
   * `seedLarge`'s six devices, the first one's folder map and lists replaced by
   * ones of about `bytes` bytes each, of random text so they are stored at that
   * size, out of line.
   */
  async function seedStored(bytes: number) {
    const f = await seedLarge(1);
    const admin = getTestDb();
    const n = Math.ceil(bytes / 36);
    const list = sql`(SELECT jsonb_agg(gen_random_uuid()::text) FROM generate_series(1, ${n}::int) n)`;
    await admin.execute(sql`
      UPDATE onedrive_device_state SET
        kfm_folder_states = '{"Desktop": "redirected", "Documents": "redirected", "Pictures": "redirected"}'::jsonb
          || (SELECT jsonb_object_agg(gen_random_uuid()::text, 'redirected') FROM generate_series(1, ${n}::int) n),
        mounted_libraries = ${list}, entitled_libraries = ${list}, drift_entries = ${list}
      WHERE device_id = (SELECT id FROM devices WHERE org_id = ${f.p1.orgA}::uuid AND hostname = 'odl-1')`);
    // Vacuumed, so a block count holds no dead rows of the tests before.
    for (const table of ['devices', TABLE, 'organizations']) await admin.execute(sql.raw(`VACUUM (ANALYZE) public.${table}`));
    const [sizes] = await admin.execute(sql`
      SELECT pg_column_size(kfm_folder_states) AS map, least(pg_column_size(mounted_libraries), pg_column_size(entitled_libraries), pg_column_size(drift_entries)) AS list
        FROM onedrive_device_state ods JOIN devices d ON d.id = ods.device_id WHERE d.org_id = ${f.p1.orgA}::uuid AND d.hostname = 'odl-1'`) as unknown as Array<{ map: number; list: number }>;
    return { f, entries: n, sizes: sizes! };
  }

  const COUNTS = ['kfmFolders', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount'] as const;
  const MB = 1024 * 1024;

  runDb('a map and lists of several MB read as blank in the value, every sort, every filter and the count', async () => {
    expect([KFM_MAP_BYTES, LIST_BYTES]).toEqual([4096, 32768]);
    const { f, sizes } = await seedStored(3 * MB);
    expect(sizes.list).toBeGreaterThan(3 * MB);
    expect(sizes.map).toBeGreaterThan(LIST_BYTES);
    const { result } = await listPlans(f, {});
    const device = large(result);
    // The state is reported, and what is stored beside the JSON still reads.
    expect(device.projections.onedrive).toMatchObject({
      reported: true, signedIn: true, filesOnDemandOn: true,
      kfmFolders: null, kfmRedirected: null, kfmProtected: null, mountedCount: null, entitledCount: null, driftCount: null,
    });
    expect(device.projections.onedrive.lastReportedAt).not.toBeNull();

    // A device with no state, to sort beside: both are blank, so both are at the same end.
    const admin = getTestDb();
    await admin.execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      VALUES (${f.p1.orgA}::uuid, ${f.p1.siteA1}::uuid, gen_random_uuid()::text, 'odl-none', 'windows', '11', 'amd64', '1')`);
    for (const key of ['kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount']) {
      for (const dir of ['asc', 'desc']) {
        const names = ((await listPlans(f, { sort: { key: `onedrive.${key}`, dir } })).result.data as unknown as LargeRow[]).map((row) => row.hostname);
        expect(names, `${key} ${dir}`).toHaveLength(7);
        const blank = [names.indexOf('odl-1'), names.indexOf('odl-none')].sort();
        expect([[0, 1], [5, 6]], `${key} ${dir} ${names.join()}`).toContainEqual(blank);
      }
    }
    // A blank value matches no comparison, as a device with no state.
    const matches: string[] = [];
    for (const name of COUNTS) {
      for (const [operator, value] of [['equals', 0], ['notEquals', 0], ['notEquals', 1_000_000], ['greaterThan', 0], ['greaterThanOrEquals', 0], ['lessThan', 1_000_000], ['lessThanOrEquals', 1_000_000]] as const) {
        const found = (await listPlans(f, filter(`onedrive.${name}`, operator, value))).result;
        if ((found.data as unknown as LargeRow[]).some((row) => row.id === device.id)) matches.push(`${name} ${operator} ${value}`);
        if (operator === 'greaterThanOrEquals') expect(found.pagination.total, name).toBe(5);
      }
    }
    for (const [operator, value] of [['equals', true], ['equals', false], ['notEquals', true], ['notEquals', false]] as const) {
      const found = (await listPlans(f, filter('onedrive.kfmProtected', operator, value))).result;
      if ((found.data as unknown as LargeRow[]).some((row) => row.id === device.id)) matches.push(`kfmProtected ${operator} ${value}`);
      expect(found.pagination.total).toBe((operator === 'equals') === value ? 0 : 5);
    }
    expect(matches).toEqual([]);
    // It did report.
    expect((await listPlans(f, filter('onedrive.reported', 'equals', true))).result.pagination.total).toBe(6);
  }, 180_000);

  /** `n` conditions over the folder map and the lists that hold for every device (AND) or for none (OR), so every one is evaluated. */
  const JSON_COUNTS = ['kfmFolders', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount'];
  const conditions = (operator: 'AND' | 'OR', n: number, fields: readonly string[]) => ({
    filter: { operator, conditions: Array.from({ length: n }, (_, i) => ({
      field: `onedrive.${fields[i % fields.length]}`, operator: operator === 'AND' ? 'notEquals' : 'equals', value: 1_000_000 + i,
    })) },
  });

  runDb('the work of a request does not grow with a folder map\'s entries', async () => {
    const misses: string[] = [];
    for (const entries of [1_000, LARGE]) {
      const f = await seedLarge(entries);
      for (const request of [
        {}, { sort: { key: 'onedrive.kfmRedirected', dir: 'desc' } }, conditions('AND', 1, ['kfmFolders']), conditions('AND', 20, JSON_COUNTS),
      ]) {
        const { page, count } = await listPlans(f, request);
        for (const [kind, plan] of [['page', page], ['count', count]] as const) {
          const name = `${entries} ${kind} ${JSON.stringify(request).slice(0, 80)}`;
          // Six devices, read at most once by the filter, once by the sort and once for the page.
          misses.push(...over(`${name} entries`, entriesRead(plan), 2 * 6 * KFM_ENTRIES_READ));
          misses.push(...over(`${name} spilled`, spilled(plan), 0));
        }
      }
    }
    expect(misses).toEqual([]);
  }, 180_000);

  runDb('20 conditions read a device\'s folder map and lists as often as one condition per value does', async () => {
    const f = await seedLarge(200);
    const misses: string[] = [];
    for (const operator of ['AND', 'OR'] as const) {
      for (const fields of [['kfmFolders'], JSON_COUNTS]) {
        const few = await listPlans(f, conditions(operator, fields.length, fields));
        const many = await listPlans(f, conditions(operator, 20, fields));
        const total = operator === 'AND' ? 6 : 0;
        expect([few.result.pagination.total, many.result.pagination.total]).toEqual([total, total]);
        const name = `${operator} ${fields.join()}`;
        for (const kind of ['page', 'count'] as const) {
          expect(folderExpansions(few[kind]), `${name} ${kind}`).toBeGreaterThan(0);
          misses.push(...over(`${name} ${kind} folder maps`, folderExpansions(many[kind]), folderExpansions(few[kind])));
          misses.push(...over(`${name} ${kind} state rows`, rowsRead(many[kind], TABLE), rowsRead(few[kind], TABLE)));
          misses.push(...over(`${name} ${kind} blocks`, blocksRead(many[kind]), blocksRead(few[kind])));
        }
      }
    }
    expect(misses).toEqual([]);
  }, 180_000);

  /** Every kind of read of the folder map and the lists: the value, each sort, each filter, many filters, and all of them at once. */
  const JSON_REQUESTS: ReadonlyArray<Record<string, unknown>> = [
    {},
    ...['kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount'].map((key) => ({ sort: { key: `onedrive.${key}`, dir: 'desc' } })),
    ...COUNTS.map((name) => filter(`onedrive.${name}`, 'notEquals', 1_000_000)),
    filter('onedrive.kfmProtected', 'equals', false),
    conditions('AND', 20, JSON_COUNTS), conditions('OR', 20, JSON_COUNTS),
    { ...conditions('AND', 20, JSON_COUNTS), sort: { key: 'onedrive.driftCount', dir: 'desc' } },
  ];
  /** Blocks of one statement that measures one list of every device: what reading the stored lists costs. */
  const controlBlocks = async (f: TwoPartners, read = sql`jsonb_array_length(ods.mounted_libraries)`) => {
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT sum(${read}) AS control FROM onedrive_device_state ods`), /AS control/));
    return blocksRead(plans[0]!);
  };
  /** A few blocks either way: visibility, index descents. */
  const SLACK = 4;

  runDb('the blocks a request reads do not grow with the size a map and the lists are stored at', async () => {
    const blocks: number[][] = [];
    const controls: number[] = [];
    for (const bytes of [LIST_BYTES + 4096, 1 * MB, 4 * MB]) {
      const { f, sizes } = await seedStored(bytes);
      expect(sizes.map).toBeGreaterThan(KFM_MAP_BYTES);
      expect(sizes.list).toBeGreaterThan(LIST_BYTES);
      const row: number[] = [];
      for (const request of JSON_REQUESTS) {
        const { page, count } = await listPlans(f, request);
        row.push(blocksRead(page), blocksRead(count));
      }
      blocks.push(row);
      controls.push(await controlBlocks(f));
    }
    const misses = blocks.slice(1).flatMap((row, size) => row.flatMap((n, i) =>
      over(`size ${size + 1} ${i % 2 ? 'count' : 'page'} ${JSON.stringify(JSON_REQUESTS[i >> 1]).slice(0, 80)}`, n, blocks[0]![i]! + SLACK)));
    expect(misses).toEqual([]);
    // Control: a statement that reads one of the lists does grow, by about the stored size.
    expect(controls[1]! - controls[0]!).toBeGreaterThan(50);
    expect(controls[2]! - controls[1]!).toBeGreaterThan(200);
  }, 180_000);

  runDb('a list under the gate is read once per read of its device, however many conditions test it', async () => {
    const { f, entries, sizes } = await seedStored(28_000);
    expect(sizes.list).toBeLessThanOrEqual(LIST_BYTES);
    const { result } = await listPlans(f, {});
    expect(large(result).projections.onedrive).toMatchObject({ mountedCount: entries, entitledCount: entries, driftCount: entries });
    const none = await controlBlocks(f, sql`pg_column_size(ods.mounted_libraries)`);
    const once = await controlBlocks(f) - none;
    // Less than half a read, so the bounds below tell one read from two.
    const slack = Math.floor((once - 1) / 2);
    expect(slack).toBeGreaterThan(0);
    // Control: reading it twice costs twice, so a second read would show.
    expect(await controlBlocks(f, sql`(CASE WHEN jsonb_typeof(ods.mounted_libraries) = 'array' THEN jsonb_array_length(ods.mounted_libraries) END)`) - none)
      .toBeGreaterThanOrEqual(2 * once);
    const misses: string[] = [];
    const base = await listPlans(f, filter('onedrive.kfmFolders', 'notEquals', 1_000_000));
    for (const [name, request] of [
      ['one condition', conditions('AND', 1, ['mountedCount'])], ['20 conditions', conditions('AND', 20, ['mountedCount'])], ['20 alternatives', conditions('OR', 20, ['mountedCount'])],
    ] as const) {
      const { count } = await listPlans(f, request);
      misses.push(...over(name, blocksRead(count), blocksRead(base.count) + once + slack));
    }
    // The page reads each of the three lists once; a sort by one reads it once more. Beside the same requests over lists that are not read.
    const requests = [['page', {}, 3], ['sorted page', { sort: { key: 'onedrive.mountedCount', dir: 'desc' } }, 4]] as const;
    const read: number[] = [];
    for (const [, request] of requests) read.push(blocksRead((await listPlans(f, request)).page));
    const unread = await seedStored(LIST_BYTES + 4096);
    for (const [i, [name, request, lists]] of requests.entries()) {
      misses.push(...over(name, read[i]!, blocksRead((await listPlans(unread.f, request)).page) + lists * once + slack));
    }
    expect(misses).toEqual([]);
  }, 180_000);

  // Control: cutting an unbounded expansion still builds every entry, and the
  // spill counter says so where the row counter does not.
  runDb('the spill counter reports an expansion that is only cut after it ran', async () => {
    const f = await seedLarge(LARGE);
    const { plans } = await withDbAccessContext(partner(f).context, async () => {
      await db.execute(sql`SELECT set_config('work_mem', '64kB', true)`);
      return plansOf(() => db.execute(sql`
        SELECT (SELECT count(*) FROM (SELECT * FROM jsonb_each(ods.kfm_folder_states) LIMIT 64) e) AS control FROM onedrive_device_state ods`), /AS control/);
    });
    expect(entriesRead(plans[0]!)).toBeLessThanOrEqual(6 * 64);
    expect(spilled(plans[0]!)).toBeGreaterThan(0);
  }, 120_000);

  // Control: on a statement that expands every device's folder map, the counter
  // reports that work, far above the page bound used here.
  runDb('the counters report per-device work', async () => {
    const f = await seed();
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT count(*) AS control FROM devices d LEFT JOIN LATERAL (
        SELECT (SELECT count(*) FROM jsonb_each(ods.kfm_folder_states) e WHERE e.value = '"redirected"'::jsonb) AS redirected
          FROM onedrive_device_state ods WHERE ods.device_id = d.id) x ON true WHERE x.redirected >= 0`), /AS control/));
    expect(plans).toHaveLength(1);
    expect(folderExpansions(plans[0]!)).toBeGreaterThanOrEqual(ALL);
    expect(ALL).toBeGreaterThan(10 * 2 * PAGE_SIZE);
  }, 120_000);
});
