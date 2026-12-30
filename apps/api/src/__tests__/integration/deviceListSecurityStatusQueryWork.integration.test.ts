/**
 * The work a `securityStatus` sort or filter of `POST /devices/query` does
 * (feature #13852 W6b), against real Postgres as `breeze_app`:
 *
 * - every sort key reads each matching device's report row once, in one pass,
 *   and the whole projection (every value, the JSON reports parsed) for the
 *   page's rows only;
 * - every filter field decides from at most one report row per matching device,
 *   in the page and in the count, and so does the same field in a request without
 *   the projection and in a group's rule;
 * - a request for one organization reads that organization's reports only;
 * - however many entries a report's JSON lists hold, a value, a sort and a filter
 *   read a bounded number of them, and a filter reads them once per device
 *   however many conditions it has;
 * - each of a report's JSON columns is read from storage once per read of its
 *   device, whatever number of volumes, checks or accounts it lists.
 *
 * The bounds count plan work, not time, as
 * deviceListPatchQueryWork.integration.test.ts does, with its method: each
 * statement the list sends is captured on the app role's pool and run again
 * under EXPLAIN ANALYZE in the same transaction. The last case runs the
 * counters on a statement that does do the per-device work.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListSecurityStatusQueryWork.integration.test.ts
 */
import './setup';

import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { describe, expect, it, vi } from 'vitest';
import {
  DEVICE_FACTS,
  DEVICE_LIST_SECURITY_STATUS_SORT_KEYS,
  deviceFactField,
  type DeviceListQueryInput,
  type DeviceListSecurityStatusProjection,
  type FilterConditionGroup,
} from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { buildOrgAccessClosures } from '../../middleware/auth';
import { deviceFactCompiler } from '../../services/deviceFacts';
import { readDeviceListCounts } from '../../services/deviceListQuery/counts';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import type { DeviceListAuth } from '../../services/deviceListQuery/scope';
import { DEVICE_LIST_PROJECTIONS } from '../../services/deviceListQuery/projections';
import { ACCOUNTS_READ, CHECKS_READ, VOLUMES_READ } from '../../services/deviceListQuery/projections/securityStatusValues';
import { evaluateFilterInOrgs } from '../../services/filterEngine';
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
const SMALL_ORG = 3;
const ALL = DEVICES + SMALL_ORG;
const PAGE_SIZE = 10;
/** Organization A devices with an active escrowed key. */
const ESCROWED = DEVICES / 2;
/** How often a set-based read may scan a table: once, and once more where the planner splits it. */
const PASSES = 2;
/** The alias of the report row inside the projection's lateral. */
const PROJECTION_ROW = 'ss';
/** JSON lists the projection may walk per page row (volumes, checks, accounts). */
const LISTS_PER_ROW = 10;

/** The report row's device key: unique, on `device_id` alone (`expectDeviceKey`). */
const DEVICE_KEY = 'security_status_device_id_unique';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  Alias?: string;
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

/** A scan that looks up one device's report by the unique device key: each loop reads at most one row. */
const probesDeviceKey = (node: PlanNode): boolean => node['Node Type'] === 'Index Scan'
  && node['Index Name'] === DEVICE_KEY && /^\(device_id = [\w.]+\)$/.test(node['Index Cond'] ?? '');

/**
 * Rows the plan's scans of `table` read: returned or filtered out, over all
 * loops. EXPLAIN reports each figure per loop, rounded: Postgres 16 prints
 * `Actual Rows` and the removed rows as whole numbers, so a scan that finds a
 * row in few of its loops counts as none (`scansOf` says whether it ran);
 * Postgres 18 prints `Actual Rows` to two decimals and the removed rows still
 * whole. A device-key lookup that returns its row in a third of its loops and
 * filters it out in the rest reads one row per loop; 16 shows that as 0 + 1,
 * 18 as 0.33 + 1. Such a lookup reads at most one row per loop, so its figure
 * counts as at most 1: a second read of a device's report is a second loop
 * (or a second scan) and still counts.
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
    .filter((node) => node['Relation Name'] === table)
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** How many times the plan ran the projection itself (its own report row, by its alias). */
function projectionRuns(plan: PlanNode): number {
  return nodesOf(plan)
    .filter((node) => node['Relation Name'] === 'security_status' && node.Alias === PROJECTION_ROW)
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** How many JSON lists the plan walked. */
function listWalks(plan: PlanNode): number {
  return nodesOf(plan)
    .filter((node) => node['Node Type'] === 'Function Scan')
    .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0);
}

/** Entries of JSON lists the plan's walks returned, over all loops. */
function entriesRead(plan: PlanNode): number {
  return nodesOf(plan)
    .filter((node) => node['Node Type'] === 'Function Scan')
    .reduce((sum, node) => sum + (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 0), 0);
}

/**
 * Blocks the plan wrote to temporary files. `jsonb_array_elements` builds its
 * whole result before a LIMIT above it sees a row; under a small work_mem the
 * rows it built spill, and this counts them.
 */
const spilled = (plan: PlanNode): number => plan['Temp Written Blocks'] ?? 0;

/** Blocks the plan read, reports stored out of line included: each time one is read again, its blocks count again. */
const blocksRead = (plan: PlanNode): number => (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);

async function explain(statement: Captured): Promise<PlanNode> {
  const client = (db as unknown as { session: { client: postgres.Sql } }).session.client;
  const parameters = statement.parameters.map((p, i) => (statement.types[i] ? client.typed(p as never, statement.types[i]!) : p));
  const [row] = await client.unsafe(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${statement.query}`, parameters as never[]);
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
 * Organization A: DEVICES devices, one in seven offline and one in eleven with
 * no report, the rest covering providers, states, password policies and account
 * summaries; every second one has an active recovery key. Organization B: SMALL_ORG of the same.
 */
async function seed(): Promise<TwoPartners> {
  const f = await seedTwoPartners();
  const admin = getTestDb();
  for (const [orgId, siteId, n] of [[f.p1.orgA, f.p1.siteA1, DEVICES], [f.p1.orgB, f.p1.siteB1, SMALL_ORG]] as const) {
    await admin.execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, status, os_type, os_version, architecture, agent_version)
      SELECT ${orgId}::uuid, ${siteId}::uuid, gen_random_uuid()::text, 'work-' || lpad(n::text, 5, '0'), (CASE WHEN n % 7 = 0 THEN 'offline' ELSE 'online' END)::device_status, 'linux', '1', 'amd64', '1'
        FROM generate_series(1, ${n}) n`);
  }
  await admin.execute(sql`
    INSERT INTO security_status (device_id, org_id, provider, real_time_protection, threat_count, last_scan, definitions_date,
      firewall_enabled, encryption_status, encryption_details, local_admin_summary, password_policy_summary)
    SELECT d.id, d.org_id, (ARRAY['windows_defender', 'sophos', 'other'])[1 + d.n % 3]::security_provider, d.n % 3 <> 0, d.n % 5,
      timestamp '2026-12-01' + d.n * interval '1 minute', timestamp '2026-11-01' + d.n * interval '1 minute', d.n % 4 <> 0,
      (ARRAY['encrypted', 'unencrypted', 'partial'])[1 + d.n % 3],
      '{"source": "lsblk", "volumes": [{"mount": "/", "method": "none", "protected": false}, {"mount": "/home", "method": "luks", "protected": true}]}'::jsonb,
      '{"accounts": [{"username": "a"}, {"username": "b"}], "localAccountCount": 4}'::jsonb,
      CASE WHEN d.n % 2 = 0 THEN '{"checks": [{"key": "a", "pass": true}, {"key": "b", "pass": true}]}'::jsonb ELSE '{"minLength": 8}'::jsonb END
    FROM (SELECT id, org_id, row_number() OVER (ORDER BY hostname) AS n FROM devices WHERE org_id IN (${f.p1.orgA}::uuid, ${f.p1.orgB}::uuid)) d
    WHERE d.n % 11 <> 0`);
  await admin.execute(sql`
    INSERT INTO device_recovery_keys (device_id, org_id, key_type, volume_mount, encrypted_key, key_fingerprint, status)
    SELECT d.id, d.org_id, 'luks', '/', 'x', md5(d.id::text), 'active'
    FROM (SELECT id, org_id, row_number() OVER (ORDER BY hostname) AS n FROM devices WHERE org_id = ${f.p1.orgA}::uuid) d
    WHERE d.n % 2 = 0`);
  for (const table of ['devices', 'security_status', 'device_recovery_keys', 'organizations']) {
    await admin.execute(sql.raw(`ANALYZE public.${table}`));
  }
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

/** JSON lists a value walks over the whole organization; every other value reads columns only. */
const LISTS: Record<string, number> = {
  'securityStatus.encryptionMethod': ALL, 'securityStatus.passwordPolicyCompliant': ALL,
  'securityStatus.adminAccounts': ALL, 'securityStatus.localAccounts': ALL,
};

const PAGE = /WITH list_/;
const COUNT = /AS agent_count/;

/** The page's and the count's plan of one list request by the partner's user. */
async function listPlans(f: TwoPartners, request: Record<string, unknown>, { workMem }: { workMem?: string } = {}) {
  const { auth, context } = partner(f);
  const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'securityStatus' }], ...request }) as DeviceListQueryInput;
  return withDbAccessContext(context, async () => {
    if (workMem) await db.execute(sql`SELECT set_config('work_mem', ${workMem}, true)`);
    const { value, plans } = await plansOf(() => runDeviceListQuery(auth, undefined, query), new RegExp(`${PAGE.source}|${COUNT.source}`));
    expect(recorder.statements.filter((s) => PAGE.test(s.query) || COUNT.test(s.query)).map((s) => (PAGE.test(s.query) ? 'page' : 'count')))
      .toEqual(['page', 'count']);
    return { result: value, page: plans[0]!, count: plans[1]! };
  });
}

/** `name: n`, when `n` is over its bound; the tests expect the list of these to be empty. */
const over = (name: string, n: number, bound: number): string[] => (n <= bound ? [] : [`${name}: ${n} > ${bound}`]);

/** One condition per filter field and kind of comparison. */
const FILTERS: ReadonlyArray<readonly [string, string, unknown]> = [
  ['securityStatus.status', 'equals', 'protected'],
  ['securityStatus.status', 'notEquals', 'protected'],
  ['securityStatus.status', 'equals', 'offline'],
  ['securityStatus.riskLevel', 'in', ['high', 'critical']],
  ['securityStatus.antivirusStatus', 'equals', 'protected'],
  ['securityStatus.provider', 'equals', 'sophos'],
  ['securityStatus.provider', 'equals', 'other'],
  ['securityStatus.realTimeProtection', 'equals', false],
  ['securityStatus.realTimeProtection', 'notEquals', true],
  ['securityStatus.reported', 'equals', false],
  ['securityStatus.reported', 'equals', true],
  ['securityStatus.threatsDetected', 'greaterThan', 2],
  ['securityStatus.threatsDetected', 'lessThan', 2],
  ['securityStatus.firewallEnabled', 'equals', true],
  ['securityStatus.encryptionStatus', 'equals', 'partial'],
  ['securityStatus.encryptionStatus', 'equals', 'unencrypted'],
  ['securityStatus.encryptionMethod', 'equals', 'luks'],
  ['securityStatus.recoveryKeyEscrowed', 'equals', true],
  ['securityStatus.recoveryKeyEscrowed', 'equals', false],
  ['securityStatus.passwordPolicyCompliant', 'equals', true],
  ['securityStatus.passwordPolicyCompliant', 'equals', false],
  ['securityStatus.adminAccounts', 'greaterThanOrEquals', 2],
  // Every report counts 4: only a device with no report row had fewer, and it no longer matches.
  ['securityStatus.localAccounts', 'lessThanOrEquals', 4],
];

describe('POST /devices/query: the work of a securityStatus sort and filter', () => {
  runDb('each sort key reads one report per matching device, and the projection for the page only', async () => {
    const f = await seed();
    const misses: string[] = [];
    for (const key of DEVICE_LIST_SECURITY_STATUS_SORT_KEYS) {
      for (const dir of ['asc', 'desc'] as const) {
        const { result, page } = await listPlans(f, { sort: { key, dir } });
        expect(result.data).toHaveLength(PAGE_SIZE);
        const name = `${key} ${dir}`;
        misses.push(...over(`${name} projections`, projectionRuns(page), PAGE_SIZE));
        misses.push(...over(`${name} reports`, rowsRead(page, 'security_status'), (key === 'securityStatus.recoveryKeyEscrowed' ? 0 : ALL) + PAGE_SIZE));
        misses.push(...over(`${name} keys`, rowsRead(page, 'device_recovery_keys'), (key === 'securityStatus.recoveryKeyEscrowed' ? ESCROWED : 0) + PAGE_SIZE));
        // JSON is walked once per device where the key needs it, and for the page's rows.
        const perDevice = LISTS[key] ?? 0;
        misses.push(...over(`${name} lists`, listWalks(page), perDevice + PAGE_SIZE * LISTS_PER_ROW));
        // One pass over the reports (or the keys), plus the page's own rows. The posture keys also join the
        // device for its status, and may reach its one report by the unique index: at most once per device.
        const posture = key === 'securityStatus.status' || key === 'securityStatus.riskLevel';
        misses.push(...over(`${name} report scans`, scansOf(page, 'security_status'), (posture ? ALL : PASSES) + PAGE_SIZE));
        misses.push(...over(`${name} key scans`, scansOf(page, 'device_recovery_keys'), PASSES + PAGE_SIZE));
      }
    }
    expect(misses).toEqual([]);
  }, 180_000);

  runDb('each filter field reads at most one report per matching device', async () => {
    const f = await seed();
    const misses: string[] = [];
    for (const [field, operator, value] of FILTERS) {
      const { result, page, count } = await listPlans(f, { filter: { operator: 'AND', conditions: [{ field, operator, value }] } });
      const name = `${field} ${operator} ${JSON.stringify(value)}`;
      // The condition decides: neither every device nor none.
      expect(result.pagination.total, name).toBeGreaterThan(0);
      expect(result.pagination.total, name).toBeLessThan(ALL);
      const keys = field === 'securityStatus.recoveryKeyEscrowed';
      misses.push(...over(`${name} count reports`, rowsRead(count, 'security_status'), keys ? 0 : ALL));
      misses.push(...over(`${name} page reports`, rowsRead(page, 'security_status'), (keys ? 0 : ALL) + PAGE_SIZE));
      misses.push(...over(`${name} count keys`, rowsRead(count, 'device_recovery_keys'), keys ? ESCROWED : 0));
      misses.push(...over(`${name} projections`, projectionRuns(page), PAGE_SIZE));
      expect(projectionRuns(count), name).toBe(0);
      misses.push(...over(`${name} lists`, listWalks(count), LISTS[field] ?? 0));
      misses.push(...over(`${name} count key scans`, scansOf(count, 'device_recovery_keys'), keys ? ALL : 0));
    }
    expect(misses).toEqual([]);
  }, 180_000);

  /** Every fact of the family: one condition per field and kind of comparison, and "is unknown" of the counts. */
  const FACT_FILTERS = [
    ...FILTERS.filter(([field]) => deviceFactField(field) !== undefined),
    ['securityStatus.adminAccounts', 'isNotNull', undefined] as const,
  ];
  const conditionOf = ([field, operator, value]: (typeof FACT_FILTERS)[number]) => ({ field, operator, ...(value === undefined ? {} : { value }) });
  /** All of them at once: the reports' lists are walked for the method, the policy and the counts. */
  const ALL_LISTS = ALL * 3;

  runDb('a fact without its projection reads each report once', async () => {
    const f = await seed();
    expect(new Set(FACT_FILTERS.map(([field]) => field)).size).toBe(DEVICE_FACTS.security.fields.length);
    const misses: string[] = [];
    const measure = async (name: string, filter: unknown, bounds: { reports: number; keys: number; lists: number }) => {
      const { result, page, count } = await listPlans(f, { filter, include: undefined });
      expect(result.pagination.total, name).toBeGreaterThan(0);
      for (const [kind, plan] of [['page', page], ['count', count]] as const) {
        misses.push(...over(`${name} ${kind} reports`, rowsRead(plan, 'security_status'), bounds.reports));
        misses.push(...over(`${name} ${kind} keys`, rowsRead(plan, 'device_recovery_keys'), bounds.keys));
        misses.push(...over(`${name} ${kind} lists`, listWalks(plan), bounds.lists));
        // Its values are read by the filter alone: no projection runs, not for the page either.
        expect(projectionRuns(plan), name).toBe(0);
      }
      return { page, count };
    };
    for (const filter of FACT_FILTERS) {
      const [field] = filter;
      const keys = field === 'securityStatus.recoveryKeyEscrowed';
      const { count } = await measure(JSON.stringify(filter), { operator: 'AND', conditions: [conditionOf(filter)] },
        { reports: keys ? 0 : ALL, keys: keys ? ESCROWED : 0, lists: LISTS[field] ?? 0 });
      if (LISTS[field]) expect(listWalks(count), field).toBeGreaterThan(0);
    }
    // However many conditions test the JSON values, in an AND or an OR, a device's report is read for them once.
    const json = FACT_FILTERS.filter(([field]) => deviceFactCompiler(field)!.sharedRead).map(conditionOf);
    expect(json.length).toBeGreaterThan(5);
    await measure('any of the JSON facts', { operator: 'OR', conditions: json }, { reports: ALL, keys: 0, lists: ALL_LISTS });
    await measure('nested', { operator: 'AND', conditions: [json[0]!, { operator: 'OR', conditions: json.slice(1) }] }, { reports: ALL, keys: 0, lists: ALL_LISTS });
    expect(misses).toEqual([]);
  }, 180_000);

  runDb("a group's rule reads each report once", async () => {
    const f = await seed();
    const misses: string[] = [];
    const json = FACT_FILTERS.filter(([field]) => deviceFactCompiler(field)!.sharedRead);
    const rules: Array<[string, unknown, number, number]> = [
      ...json.map((filter): [string, unknown, number, number] => [JSON.stringify(filter), { operator: 'AND', conditions: [conditionOf(filter)] }, ALL, LISTS[filter[0]] ?? 0]),
      ['any of the JSON facts', { operator: 'OR', conditions: json.map(conditionOf) }, ALL, ALL_LISTS],
      // The firewall is a condition of its own, on a plain column: its look at the report comes beside the shared read.
      ['with a plain fact', { operator: 'AND', conditions: [conditionOf(['securityStatus.firewallEnabled', 'equals', true]), ...json.slice(-3).map(conditionOf)] }, 2 * ALL, ALL_LISTS],
    ];
    for (const [name, rule, reports, lists] of rules) {
      const { value, plans } = await withDbAccessContext(partner(f).context, () => plansOf(
        () => evaluateFilterInOrgs(rule as FilterConditionGroup, { orgIds: [f.p1.orgA, f.p1.orgB] }), /from "devices"/));
      expect(plans, name).toHaveLength(1);
      expect(value.totalCount, name).toBeGreaterThan(0);
      misses.push(...over(`${name} reports`, rowsRead(plans[0]!, 'security_status'), reports));
      misses.push(...over(`${name} lists`, listWalks(plans[0]!), lists));
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('a sort under a filter reads its value for the matching devices only', async () => {
    const f = await seed();
    const misses: string[] = [];
    // Devices that differ by hostname, so the filter itself reads no report.
    const filter = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'work-0000' }] };
    for (const key of DEVICE_LIST_SECURITY_STATUS_SORT_KEYS) {
      const { result, page } = await listPlans(f, { filter, sort: { key, dir: 'desc' } });
      const matching = result.pagination.total!;
      expect(matching).toBe(9 + SMALL_ORG);
      misses.push(...over(`${key} lists`, listWalks(page), (LISTS[key] ? matching : 0) + PAGE_SIZE * LISTS_PER_ROW));
      misses.push(...over(`${key} projections`, projectionRuns(page), PAGE_SIZE));
    }
    expect(misses).toEqual([]);
  }, 120_000);

  runDb('a request for one small organization reads that organization\'s reports only', async () => {
    const f = await seed();
    const misses: string[] = [];
    const requests = [
      ...DEVICE_LIST_SECURITY_STATUS_SORT_KEYS.map((key) => ({ sort: { key, dir: 'desc' } })),
      ...FILTERS.map(([field, operator, value]) => ({ filter: { operator: 'AND', conditions: [{ field, operator, value }] } })),
    ];
    for (const request of requests) {
      const { result, page, count } = await listPlans(f, { ...request, scope: { orgIds: [f.p1.orgB] } });
      const total = result.pagination.total ?? 0;
      const name = JSON.stringify(request);
      misses.push(...over(`${name} total`, total, SMALL_ORG));
      misses.push(...over(`${name} page`, rowsRead(page, 'security_status'), 2 * SMALL_ORG));
      misses.push(...over(`${name} count`, rowsRead(count, 'security_status'), SMALL_ORG));
    }
    expect(misses).toEqual([]);
  }, 180_000);

  /**
   * Organization A with six online devices. The first one's report holds
   * `entries` volumes, checks and accounts: only the last volume is protected,
   * only the last check fails, and no account count is reported beside the list.
   */
  async function seedLarge(entries: number) {
    const f = await seedTwoPartners();
    const admin = getTestDb();
    await admin.execute(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, status, os_type, os_version, architecture, agent_version)
      SELECT ${f.p1.orgA}::uuid, ${f.p1.siteA1}::uuid, gen_random_uuid()::text, 'large-' || n, 'online', 'linux', '1', 'amd64', '1' FROM generate_series(1, 6) n`);
    const list = (entry: ReturnType<typeof sql>) => sql`(SELECT jsonb_agg(${entry} ORDER BY n) FROM generate_series(1, d.entries) n)`;
    await admin.execute(sql`
      INSERT INTO security_status (device_id, org_id, provider, encryption_status, encryption_details, local_admin_summary, password_policy_summary)
      SELECT d.id, d.org_id, 'other', 'encrypted',
        jsonb_build_object('source', 'lsblk', 'volumes', ${list(sql`jsonb_build_object('mount', '/' || n, 'method', 'luks', 'protected', n = d.entries)`)}),
        jsonb_build_object('accounts', ${list(sql`jsonb_build_object('username', 'u' || n)`)}),
        jsonb_build_object('checks', ${list(sql`jsonb_build_object('key', 'c' || n, 'pass', n < d.entries)`)})
      FROM (SELECT id, org_id, CASE WHEN hostname = 'large-1' THEN ${entries}::int ELSE 2 END AS entries FROM devices WHERE org_id = ${f.p1.orgA}::uuid) d`);
    for (const table of ['devices', 'security_status', 'organizations']) await admin.execute(sql.raw(`ANALYZE public.${table}`));
    return f;
  }

  type LargeRow = { id: string; hostname: string; projections: { securityStatus: DeviceListSecurityStatusProjection } };
  const rowsOf = (result: { data: unknown }) => result.data as LargeRow[];
  const one = (field: string, operator: string, value: unknown) =>
    ({ filter: { operator: 'AND', conditions: [{ field: `securityStatus.${field}`, operator, value }] } });

  const LARGE = 20_000;

  runDb('a report of many thousands of entries: every value, sort and filter answers from the same first entries', async () => {
    expect([VOLUMES_READ, CHECKS_READ, ACCOUNTS_READ]).toEqual([100, 100, 1000]);
    const f = await seedLarge(LARGE);
    const { result } = await listPlans(f, {});
    const large = rowsOf(result).find((row) => row.hostname === 'large-1')!;
    const value = large.projections.securityStatus;
    expect(value.encryptionVolumes).toHaveLength(VOLUMES_READ);
    expect(value.passwordPolicyChecks).toHaveLength(CHECKS_READ);
    // The protected volume and the failing check are past the entries read.
    expect(value).toMatchObject({ encryptionMethod: 'unknown', passwordPolicyCompliant: true, localAccounts: ACCOUNTS_READ, adminAccounts: ACCOUNTS_READ });
    for (const row of rowsOf(result).filter((r) => r.id !== large.id)) {
      expect(row.projections.securityStatus).toMatchObject({ encryptionMethod: 'luks', passwordPolicyCompliant: false, localAccounts: 2, adminAccounts: 2 });
    }

    // The large device is alone in each of its values, so each sort puts it at one end and each filter finds only it.
    for (const [key, dir] of [['encryptionMethod', 'desc'], ['passwordPolicyCompliant', 'desc'], ['localAccounts', 'desc'], ['adminAccounts', 'desc']] as const) {
      const sorted = await listPlans(f, { sort: { key: `securityStatus.${key}`, dir } });
      expect(rowsOf(sorted.result)[0]!.id, key).toBe(large.id);
      const equal = await listPlans(f, one(key, 'equals', value[key]));
      expect(rowsOf(equal.result).map((row) => row.id), key).toEqual([large.id]);
      expect(equal.result.pagination.total, key).toBe(1);
    }
    expect((await listPlans(f, one('localAccounts', 'greaterThan', ACCOUNTS_READ))).result.pagination.total).toBe(0);
  }, 120_000);

  /** `n` conditions over the JSON lists that hold for every device (AND) or for none (OR), so every one is evaluated. */
  const LIST_FIELDS = ['encryptionMethod', 'adminAccounts', 'localAccounts'];
  const conditions = (operator: 'AND' | 'OR', n: number, fields: readonly string[]) => ({
    filter: { operator, conditions: Array.from({ length: n }, (_, i) => {
      const field = fields[i % fields.length]!;
      return { field: `securityStatus.${field}`, operator: operator === 'AND' ? 'notEquals' : 'equals', value: field === 'encryptionMethod' ? `none-${i}` : 1_000_000 + i };
    }) },
  });

  runDb('the work of a request does not grow with a report\'s entries', async () => {
    const misses: string[] = [];
    for (const entries of [2_000, LARGE]) {
      const f = await seedLarge(entries);
      const requests = [{}, ...Object.keys(LISTS).map((key) => ({ sort: { key, dir: 'desc' } })),
        ...Object.keys(LISTS).map((field) => one(field.split('.')[1]!, 'notEquals', field.endsWith('Method') ? 'x' : field.endsWith('Compliant') ? true : 1_000_000)),
        conditions('AND', 20, LIST_FIELDS)];
      for (const request of requests) {
        const { page, count } = await listPlans(f, request, { workMem: '512kB' });
        for (const [kind, plan] of [['page', page], ['count', count]] as const) {
          const name = `${entries} ${kind} ${JSON.stringify(request).slice(0, 90)}`;
          // One large device: the filter and the sort walk at most every list once each, the page's row LISTS_PER_ROW lists.
          misses.push(...over(`${name} entries`, entriesRead(plan), (kind === 'page' ? LISTS_PER_ROW + 8 : 4) * (ACCOUNTS_READ + 12)));
          misses.push(...over(`${name} spilled`, spilled(plan), 0));
        }
      }
    }
    expect(misses).toEqual([]);
  }, 180_000);

  runDb('20 conditions walk a report\'s lists as often as one condition per value does', async () => {
    const f = await seedLarge(LARGE);
    const misses: string[] = [];
    for (const operator of ['AND', 'OR'] as const) {
      for (const fields of [...LIST_FIELDS.map((field) => [field]), LIST_FIELDS]) {
        const few = await listPlans(f, conditions(operator, fields.length, fields));
        const many = await listPlans(f, conditions(operator, 20, fields));
        const total = operator === 'AND' ? 6 : 0;
        expect([few.result.pagination.total, many.result.pagination.total]).toEqual([total, total]);
        const name = `${operator} ${fields.join()}`;
        for (const kind of ['page', 'count'] as const) {
          expect(listWalks(few[kind]), `${name} ${kind}`).toBeGreaterThan(0);
          misses.push(...over(`${name} ${kind} lists`, listWalks(many[kind]), listWalks(few[kind])));
          misses.push(...over(`${name} ${kind} entries`, entriesRead(many[kind]), entriesRead(few[kind])));
          misses.push(...over(`${name} ${kind} reports`, rowsRead(many[kind], 'security_status'), rowsRead(few[kind], 'security_status')));
          misses.push(...over(`${name} ${kind} blocks`, blocksRead(many[kind]), blocksRead(few[kind])));
        }
      }
    }
    expect(misses).toEqual([]);
  }, 180_000);

  /**
   * `seedLarge`'s six devices; the first one's three JSON columns then hold
   * `STORED` entries each of deterministic padding, near the ingest limit of a column.
   * `listed` of them are in the list the projection walks and the rest under a key
   * it does not read, so the stored size is the same whatever `listed` is.
   * `listed` null tests empty columns, then sets inline password and account summaries.
   * Its encryption state is unread, so every encryption value takes the volumes.
   */
  const STORED = 100;
  async function storeReport(f: TwoPartners, listed: number | null) {
    const admin = getTestDb();
    // Same 504 bytes per entry in both reports, varied enough to keep the columns out of line.
    const list = (key: string, from: number, to: number, entry: ReturnType<typeof sql>) =>
      sql`(SELECT coalesce(jsonb_agg(${entry} || jsonb_build_object('note', (
               SELECT string_agg(md5(${key}::text || ':' || n || ':' || part)::uuid::text, '' ORDER BY part)
                 FROM generate_series(1, 14) part
             )) ORDER BY n), '[]'::jsonb)
             FROM generate_series(${from}::int, ${to}::int) n)`;
    const doc = (key: string, entry: ReturnType<typeof sql>) => listed === null
      ? sql`NULL::jsonb`
      : sql`jsonb_build_object(${key}::text, ${list(key, 1, listed, entry)}, 'unread', ${list(key, listed + 1, STORED, entry)})`;
    await admin.execute(sql`
      UPDATE security_status SET
        encryption_status = 'unknown',
        encryption_details = ${doc('volumes', sql`jsonb_build_object('mount', 'V' || n, 'method', '6', 'status', 1, 'protected', true, 'percentEncrypted', 100)`)} || '{"source": "BitLocker"}'::jsonb,
        password_policy_summary = ${doc('checks', sql`jsonb_build_object('key', 'c' || n, 'pass', true)`)},
        local_admin_summary = ${doc('accounts', sql`jsonb_build_object('username', 'u' || n)`)}
      WHERE device_id = (SELECT id FROM devices WHERE org_id = ${f.p1.orgA}::uuid AND hostname = 'large-1')`);
    if (listed === null) {
      // With no checks on large-1, it is unknown and the other five fail, so "not
      // false" keeps it alone. Test that case first, then let the baseline page
      // project large-1 without an out-of-line read.
      const compliant = one('passwordPolicyCompliant', 'notEquals', false);
      const { result: unknown } = await listPlans(f, compliant);
      expect(rowsOf(unknown).map((r) => [r.hostname, r.projections.securityStatus!.passwordPolicyCompliant])).toEqual([['large-1', null]]);
      // A missing account summary no longer matches a count filter (#14388).
      // Verify that first, then use an inline empty list so all measured pages
      // include the same device and retain the full storage-read budget check.
      for (const field of ['adminAccounts', 'localAccounts']) {
        const { result } = await listPlans(f, one(field, 'notEquals', 1_000_000));
        expect(result.pagination.total, field).toBe(5);
        expect(rowsOf(result).some((r) => r.hostname === 'large-1'), field).toBe(false);
      }
      await admin.execute(sql`
        UPDATE security_status SET
          password_policy_summary = '{"checks":[{"key":"c1","pass":true}]}'::jsonb,
          local_admin_summary = '{"accounts":[]}'::jsonb
        WHERE device_id = (SELECT id FROM devices WHERE org_id = ${f.p1.orgA}::uuid AND hostname = 'large-1')`);
    }
    for (const table of ['devices', 'security_status', 'organizations']) await admin.execute(sql.raw(`VACUUM (ANALYZE) public.${table}`));
  }
  /** Blocks of one statement over the stored reports. */
  const controlBlocks = async (f: TwoPartners, read: ReturnType<typeof sql>) => {
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT count(${read}) AS control FROM security_status ss`), /AS control/));
    return blocksRead(plans[0]!);
  };
  /** A few blocks either way: visibility, index descents. */
  const SLACK = 4;

  runDb('each JSON column of a report is read from storage once per read of its device, for 1 entry as for 100', async () => {
    const requests: ReadonlyArray<{ columns: number; page: number; request: Record<string, unknown> }> = [
      // `columns`: JSON columns the count reads (the filter's); `page`: the filter's, the sort's and the row's three.
      { columns: 0, page: 3, request: {} },
      ...Object.keys(LISTS).map((key) => ({ columns: 0, page: 4, request: { sort: { key, dir: 'desc' } } })),
      ...Object.keys(LISTS).map((field) => ({ columns: 1, page: 4,
        request: one(field.split('.')[1]!, 'notEquals', field.endsWith('Method') ? 'x' : field.endsWith('Compliant') ? false : 1_000_000) })),
      // The encryption state reads the volumes of a device whose state word is unread.
      { columns: 0, page: 4, request: { sort: { key: 'securityStatus.encryptionStatus', dir: 'desc' } } },
      { columns: 1, page: 4, request: one('encryptionStatus', 'notEquals', 'partial') },
      { columns: 2, page: 5, request: conditions('AND', 20, LIST_FIELDS) },
      { columns: 2, page: 6, request: { ...conditions('AND', 20, LIST_FIELDS), sort: { key: 'securityStatus.passwordPolicyCompliant', dir: 'desc' } } },
    ];
    // Keep the same tenant, devices and row identities under all three plans.
    const f = await seedLarge(2);
    const blocks = new Map<number | null, number[]>();
    let once = 0;
    for (const listed of [null, 1, STORED]) {
      await storeReport(f, listed);
      const row: number[] = [];
      for (const { request } of requests) {
        const { result, page, count } = await listPlans(f, request);
        row.push(blocksRead(page), blocksRead(count));
        const value = rowsOf(result).find((r) => r.hostname === 'large-1')?.projections.securityStatus;
        expect(value, JSON.stringify(request)).toBeTruthy();
        if (value && listed !== null) {
          expect(value).toMatchObject({ encryptionStatus: 'encrypted', encryptionMethod: 'bitlocker', passwordPolicyCompliant: true, localAccounts: listed, adminAccounts: listed });
          expect(value.encryptionVolumes).toHaveLength(listed);
          expect(value.encryptionVolumes![listed - 1]).toEqual({ drive: `V${listed}`, encrypted: true, method: 'xtsaes128', status: 'FullyEncrypted', percentEncrypted: 100 });
          expect(value.passwordPolicyChecks).toHaveLength(listed);
        }
      }
      blocks.set(listed, row);
      if (listed === STORED) {
        const none = await controlBlocks(f, sql`pg_column_size(ss.encryption_details)`);
        once = await controlBlocks(f, sql`ss.encryption_details ->> 'source'`) - none;
        // Control: an expression that reads the report beside each volume reads it again for each of them.
        const perVolume = await controlBlocks(f, sql`(SELECT count(*) FROM jsonb_array_elements(ss.encryption_details -> 'volumes') v(volume)
          WHERE ss.encryption_details ->> 'source' IS DISTINCT FROM v.volume ->> 'mount')`) - none;
        expect(once).toBeGreaterThan(SLACK);
        expect(perVolume).toBeGreaterThan(STORED * once);
      }
    }
    const misses = requests.flatMap(({ columns, page, request }, i) => {
      const name = JSON.stringify(request).slice(0, 90);
      const [empty, few, many] = [null, 1, STORED].map((listed) => blocks.get(listed)!.slice(2 * i, 2 * i + 2)) as [number[], number[], number[]];
      return [
        ...over(`${name} page, ${STORED} entries against 1`, many[0]!, few[0]! + page * SLACK),
        ...over(`${name} count, ${STORED} entries against 1`, many[1]!, few[1]! + SLACK),
        ...over(`${name} page`, many[0]!, empty[0]! + page * (once + SLACK)),
        ...over(`${name} count`, many[1]!, empty[1]! + columns * (once + SLACK)),
      ];
    });
    expect(misses).toEqual([]);
  }, 180_000);

  // A plan that joins the devices to the reports in a loop over a sequential
  // scan, the device's match tested after the scan's own filter, runs a
  // condition inside an EXISTS on every report stored before the device's, for
  // every device. The planner may take it for a small organization, so the
  // number of reads must not depend on the plan or on the order of the table.
  runDb('the encryption state reads the details of a device once per statement, whatever the plan and the order of the reports, and only where the state word is unread', async () => {
    const f = await seedLarge(2);
    const { auth, context } = partner(f);
    const state = (value: string) => ({ field: 'securityStatus.encryptionStatus', operator: 'equals', value });
    const method = (value: string) => ({ field: 'securityStatus.encryptionMethod', operator: 'equals', value });
    const where = (...conditions: unknown[]) => ({ filter: { operator: 'AND', conditions } });
    // `reads`: of the details, by the count or the tiles, with the state word unread, then read.
    const requests: ReadonlyArray<{ name: string; reads: [number, number]; request?: Record<string, unknown>; tiles?: unknown[] }> = [
      { name: 'one condition', reads: [1, 0], request: one('encryptionStatus', 'notEquals', 'partial') },
      { name: 'notIn', reads: [1, 0], request: one('encryptionStatus', 'notIn', ['partial', 'unencrypted']) },
      { name: 'OR', reads: [1, 0], request: { filter: { operator: 'OR', conditions: ['unencrypted', 'unknown', 'encrypted'].map(state) } } },
      { name: 'with the method', reads: [1, 1], request: where({ ...state('partial'), operator: 'notEquals' }, { ...method('x'), operator: 'notEquals' }) },
      { name: 'sort', reads: [0, 0], request: { sort: { key: 'securityStatus.encryptionStatus', dir: 'desc' } } },
      { name: 'state tiles', reads: [1, 0], tiles: ['encrypted', 'partial', 'unencrypted', 'unknown'].map((v) => ({ key: v, ...where(state(v)) })) },
      { name: 'state and method tiles', reads: [1, 1], tiles: [{ key: 'encrypted', ...where(state('encrypted')) }, { key: 'unknown', ...where(state('unknown')) },
        { key: 'bitlocker', ...where(method('bitlocker')) }, { key: 'luks', ...where(method('luks')) }] },
    ];
    const settings: Record<string, string[]> = { 'default plan': [], 'loop over a sequential scan': ['enable_indexscan', 'enable_bitmapscan', 'enable_indexonlyscan', 'enable_hashjoin', 'enable_mergejoin', 'enable_material'] };
    const measure = async () => {
      const blocks = new Map<string, number[]>();
      for (const [plan, off] of Object.entries(settings)) for (const { name, request = {}, tiles } of requests) {
        const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'securityStatus' }], ...request }) as DeviceListQueryInput;
        const { value, plans } = await withDbAccessContext(context, async () => {
          for (const setting of off) await db.execute(sql`SELECT set_config(${setting}, 'off', true)`);
          return plansOf<unknown>(() => (tiles ? readDeviceListCounts(auth, undefined, query, tiles as never) : runDeviceListQuery(auth, undefined, query)),
            tiles ? /per_class/ : new RegExp(`${PAGE.source}|${COUNT.source}`));
        });
        expect(plans, name).toHaveLength(tiles ? 1 : 2);
        if (tiles) expect((value as { counts: Record<string, number> }).counts, name).toMatchObject({ encrypted: 6 });
        else expect(rowsOf(value as { data: unknown }).map((row) => row.hostname), name).toContain('large-1');
        blocks.set(`${plan}, ${name}`, plans.map(blocksRead));
      }
      return blocks;
    };
    const admin = getTestDb();
    const misses: string[] = [];
    for (const [i, word] of ['unknown', 'encrypted'].entries()) {
      const store = async (stored: boolean) => {
        await storeReport(f, STORED);
        // A report read from out of line, or one small enough to stay in the row, with the same values.
        await admin.execute(sql`UPDATE security_status SET encryption_status = ${word},
            encryption_details = CASE WHEN ${stored} THEN encryption_details ELSE '{"source": "BitLocker", "volumes": [{"mount": "V1", "method": "6", "protected": true}]}'::jsonb END
          WHERE device_id = (SELECT id FROM devices WHERE org_id = ${f.p1.orgA}::uuid AND hostname = 'large-1')`);
        // Every other report moves behind the large one in the table.
        await admin.execute(sql`UPDATE security_status SET threat_count = threat_count
          WHERE device_id <> (SELECT id FROM devices WHERE org_id = ${f.p1.orgA}::uuid AND hostname = 'large-1')`);
        await admin.execute(sql.raw('ANALYZE public.security_status'));
        const [first] = Array.from(await admin.execute(sql`SELECT d.hostname FROM security_status s JOIN devices d ON d.id = s.device_id ORDER BY s.ctid LIMIT 1`));
        expect(first).toEqual({ hostname: 'large-1' });
      };
      await store(false);
      const inline = await measure();
      await store(true);
      const large = await measure();
      const once = await controlBlocks(f, sql`ss.encryption_details ->> 'source'`) - await controlBlocks(f, sql`pg_column_size(ss.encryption_details)`);
      // One read more costs more than the slack, so the bound below tells one from two.
      expect(once).toBeGreaterThan(SLACK);
      for (const plan of Object.keys(settings)) for (const { name, reads, tiles } of requests) {
        const key = `${plan}, ${name}`;
        const added = large.get(key)!.map((n, statement) => n - inline.get(key)![statement]!);
        const last = reads[i]!;
        // The page: its filter's reads, or its sort's, and the row's own one read of the details.
        const page = name === 'sort' ? 1 - i : last;
        const bounds = tiles ? [last] : [page + 1, last];
        misses.push(...added.flatMap((n, statement) => over(`word ${word}, ${key}, ${tiles ? 'tiles' : ['page', 'count'][statement]}`, n, bounds[statement]! * once + SLACK)));
      }
    }
    expect(misses).toEqual([]);
  }, 180_000);

  // Control: cutting an unbounded walk still builds every entry, and the spill
  // counter says so where the row counter does not.
  runDb('the spill counter reports a walk that is only cut after it ran', async () => {
    const f = await seedLarge(LARGE);
    const { plans } = await withDbAccessContext(partner(f).context, async () => {
      await db.execute(sql`SELECT set_config('work_mem', '512kB', true)`);
      return plansOf(() => db.execute(sql`
        SELECT (SELECT count(*) FROM (SELECT * FROM jsonb_array_elements(ss.encryption_details -> 'volumes') LIMIT 100) v) AS control FROM security_status ss`), /AS control/);
    });
    expect(entriesRead(plans[0]!)).toBeLessThanOrEqual(6 * 100);
    expect(spilled(plans[0]!)).toBeGreaterThan(0);
  }, 120_000);

  // Control: the projection joined to every device runs once per device, and
  // the counters say so, above every bound used here.
  runDb('the counters report per-device projection work', async () => {
    const f = await seed();
    const projection = DEVICE_LIST_PROJECTIONS.securityStatus!;
    const { plans } = await withDbAccessContext(partner(f).context, () => plansOf(() => db.execute(sql`
      SELECT count(${projection.select.status}) AS control, count(${projection.select.passwordPolicyChecks}) AS checks
        FROM devices ${projection.lateral({})}`), /AS control/));
    expect(plans).toHaveLength(1);
    expect(projectionRuns(plans[0]!)).toBeGreaterThanOrEqual(ALL);
    expect(listWalks(plans[0]!)).toBeGreaterThanOrEqual(ALL);
    // The scan counter sees a probe per device that finds no row as well.
    expect(scansOf(plans[0]!, 'security_status')).toBeGreaterThanOrEqual(ALL);
    expect(ALL).toBeGreaterThan(2 * PAGE_SIZE);
  }, 120_000);
});
