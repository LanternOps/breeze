/**
 * The work a onedrive sort or filter of `POST /devices/query` does (feature
 * #13852 W6b), against real Postgres as `breeze_app`:
 *
 * - a onedrive sort reads each matching device's state row once, for the one
 *   value it orders by, and the whole projection for the page's rows only;
 * - a onedrive filter reads each matching device's state row at most once;
 * - a request for one small organization reads that organization's rows only.
 *
 * The bounds count plan work, not time (as
 * deviceListPatchQueryWork.integration.test.ts): each statement the list sends
 * is captured through the postgres.js `debug` hook on the app role's pool, then
 * run again under EXPLAIN ANALYZE in the same transaction, so it plans with the
 * request's role and settings. The projection's Known Folder Move counts expand
 * each device's folder map (`jsonb_each`), so the function scans of a plan say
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
import { DEVICE_LIST_PROJECTION_SORT_KEYS, type DeviceListQueryInput } from '@breeze/shared';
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

async function explain(statement: Captured): Promise<PlanNode> {
  const client = (db as unknown as { session: { client: postgres.Sql } }).session.client;
  const parameters = statement.parameters.map((p, i) => (statement.types[i] ? client.typed(p as never, statement.types[i]!) : p));
  const [row] = await client.unsafe(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement.query}`, parameters as never[]);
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
