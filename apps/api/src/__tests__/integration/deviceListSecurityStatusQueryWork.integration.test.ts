/**
 * The work a `securityStatus` sort or filter of `POST /devices/query` does
 * (feature #13852 W6b), against real Postgres as `breeze_app`:
 *
 * - every sort key reads each matching device's report row once, in one pass,
 *   and the whole projection (every value, the JSON reports parsed) for the
 *   page's rows only;
 * - every filter field decides from at most one report row per matching device,
 *   in the page and in the count;
 * - a request for one organization reads that organization's reports only.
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
import { DEVICE_LIST_SECURITY_STATUS_SORT_KEYS, type DeviceListQueryInput } from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { buildOrgAccessClosures } from '../../middleware/auth';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import type { DeviceListAuth } from '../../services/deviceListQuery/scope';
import { DEVICE_LIST_PROJECTIONS } from '../../services/deviceListQuery/projections';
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
async function listPlans(f: TwoPartners, request: Record<string, unknown>) {
  const { auth, context } = partner(f);
  const query = listQuery({ pageSize: PAGE_SIZE, include: [{ name: 'securityStatus' }], ...request }) as DeviceListQueryInput;
  return withDbAccessContext(context, async () => {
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
  ['securityStatus.provider', 'equals', 'sophos'],
  ['securityStatus.provider', 'equals', 'other'],
  ['securityStatus.realTimeProtection', 'equals', false],
  ['securityStatus.realTimeProtection', 'isNull', undefined],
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
  ['securityStatus.localAccounts', 'lessThan', 4],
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
