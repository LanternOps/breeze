#!/usr/bin/env tsx
/**
 * Device list query capacity benchmark (#13124 W1a, plan C6). NOT run in CI.
 * Writes 10,000 devices, 400,000 software rows and 20,000 custom field values
 * under one partner of 300 organizations. Requires an isolated, production-class
 * Postgres; never point it at a customer fleet. The operator runs it (O1).
 *
 * Acceptance is fixed BEFORE the run in ./device-list-query-benchmark.lib.ts.
 * Every case runs as the unprivileged request role through the request RLS
 * context (withDbAccessContext), 5 warm-ups then 50 iterations.
 *
 * DEVICE_LIST_BENCHMARK_CONFIRM=1 pnpm --filter @breeze/api device-list-query:benchmark
 * Options: --keep-data, --cleanup (only tagged fixtures), --classes (O1b:
 * also seeds 50 network and 50 manual assets per large organization and runs
 * the class and targets cases).
 *
 * Statement count: neither this driver's precedent nor the db module exposes a
 * per-statement hook (the postgres.js client is private and drizzle() is built
 * without a logger), so the count is the delta of pg_stat_statements `calls`
 * for this database around one request. Transaction control and the RLS
 * prologue (BEGIN/COMMIT/SAVEPOINT/set_config) are excluded so the number is
 * the data statements only. When the extension is unavailable the count is
 * "not measured", which the evaluation reports as a miss.
 */
import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { DEVICE_LIST_SORT_KEYS, type DeviceListQueryInput } from '@breeze/shared';
import { closeDb, db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../src/db';
import { buildOrgAccessClosures, type AuthContext } from '../src/middleware/auth';
import { cascadeDeletePartner } from '../src/services/tenantCascade';
import { runDeviceListQuery } from '../src/services/deviceListQuery/run';
import { resolveMatchingTargets } from '../src/services/deviceListQuery/targets';
import {
  DEVICE_LIST_BENCHMARK_TARGETS, deviceListFixtureDistribution, evaluateDeviceListBenchmark,
  formatDeviceListReport, parseDeviceListBenchmarkArgs, percentile,
  type DeviceListBenchmarkOptions, type DeviceListBenchmarkResults, type DeviceListCaseRow,
} from './device-list-query-benchmark.lib';

const TAG = 'device-list-query-benchmark';
const WARMUPS = 5;
const ITERATIONS = 50;
const CONCURRENCY = 8;
const SOFTWARE_PER_DEVICE = 40;
const SITES_PER_ORG = 3;

type Fleet = {
  partnerId: string;
  orgIds: string[];
  largeOrgId: string;
  largeOrgSiteIds: string[];
  /** The ten organizations of 3,000 and 400 devices. */
  largeOrgIds: string[];
  partnerUserId: string;
  orgUserId: string;
};
type Actor = { auth: Parameters<typeof runDeviceListQuery>[0]; permissions: { allowedSiteIds?: string[] }; context: DbAccessContext };

async function query<T extends Record<string, unknown>>(statement: SQL) {
  return withSystemDbAccessContext(async () => [...await db.execute<T>(statement)], TAG);
}
function requireFirst<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('benchmark query unexpectedly returned no rows');
  return row;
}

const CLASS_ASSETS_PER_LARGE_ORG = 50;

/** O1b: 50 approved network assets and 50 manual assets in each large organization. */
async function seedClassFixtures(fleet: Fleet): Promise<void> {
  for (const [ordinal, orgId] of fleet.largeOrgIds.entries()) {
    await withSystemDbAccessContext(async () => {
      await db.execute(sql`
        INSERT INTO discovered_assets (org_id, site_id, ip_address, hostname, asset_type, approval_status)
        SELECT ${orgId}::uuid, (SELECT id FROM sites WHERE org_id = ${orgId} ORDER BY id LIMIT 1),
          ('10.' || ${ordinal} || '.0.' || n)::inet, 'net-' || ${ordinal} || '-' || n, 'printer', 'approved'
        FROM generate_series(1, ${CLASS_ASSETS_PER_LARGE_ORG}) n
      `);
      await db.execute(sql`
        INSERT INTO manual_assets (org_id, site_id, name, asset_type)
        SELECT ${orgId}::uuid, (SELECT id FROM sites WHERE org_id = ${orgId} ORDER BY id LIMIT 1),
          'manual-' || ${ordinal} || '-' || n, 'unknown'
        FROM generate_series(1, ${CLASS_ASSETS_PER_LARGE_ORG}) n
      `);
    }, `${TAG}.seedClasses`);
  }
}

export async function seedDeviceListFixture(partnerId: string): Promise<Fleet> {
  const counts = deviceListFixtureDistribution();
  await query(sql`
    INSERT INTO partners (id, name, slug, status, settings)
    VALUES (${partnerId}, ${TAG}, ${`${TAG}-${partnerId}`}, 'active', jsonb_build_object('benchmark', ${TAG}::text))
  `);
  await query(sql`
    INSERT INTO organizations (partner_id, name, slug, type, status, settings, currency_code)
    SELECT ${partnerId}::uuid, ${TAG} || '-org-' || n, 'benchmark-dl-org-' || n, 'customer', 'active',
      jsonb_build_object('benchmark', ${TAG}::text, 'ordinal', n), 'USD'
    FROM generate_series(0, ${counts.length - 1}) n
  `);
  const orgs = await query<{ id: string; ordinal: number }>(sql`
    SELECT id, (settings->>'ordinal')::integer AS ordinal FROM organizations
    WHERE partner_id = ${partnerId} ORDER BY (settings->>'ordinal')::integer
  `);
  if (orgs.length !== counts.length) throw new Error(`expected ${counts.length} orgs, got ${orgs.length}`);
  let largeOrgSiteIds: string[] = [];
  for (const org of orgs) {
    const deviceCount = counts[org.ordinal];
    if (deviceCount === undefined) throw new Error('fixture ordinal out of range');
    // One transaction per org, preserving the export advisory-lock order.
    await withSystemDbAccessContext(async () => {
      const sites = [...await db.execute<{ id: string }>(sql`
        INSERT INTO sites (org_id, name)
        SELECT ${org.id}::uuid, ${TAG} || '-site-' || s FROM generate_series(0, ${SITES_PER_ORG - 1}) s
        RETURNING id
      `)].map(row => row.id);
      if (org.ordinal === 0) largeOrgSiteIds = sites;
      const siteArray = sql`ARRAY[${sql.join(sites.map(id => sql`${id}`), sql`, `)}]::uuid[]`;
      await db.execute(sql`
        INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version,
          architecture, agent_version, is_ephemeral, status)
        SELECT ${org.id}::uuid, (${siteArray})[(n % ${SITES_PER_ORG}) + 1], gen_random_uuid()::text,
          CASE WHEN n % 10 = 0 THEN 'web-' ELSE 'host-' END || ${org.ordinal} || '-' || n,
          (ARRAY['linux', 'windows', 'macos'])[(n % 3) + 1]::os_type, '1', 'amd64', '1', false,
          CASE WHEN n % 2 = 0 THEN 'online' ELSE 'offline' END::device_status
        FROM generate_series(0, ${deviceCount - 1}) n
      `);
      await db.execute(sql`
        INSERT INTO software_inventory (device_id, org_id, name, version, vendor)
        SELECT d.id, d.org_id, 'Benchmark App ' || k, '1', ${TAG}
        FROM devices d CROSS JOIN generate_series(1, ${SOFTWARE_PER_DEVICE}) k WHERE d.org_id = ${org.id}
      `);
      // Two custom fields: a text field and a number field, org-owned definitions.
      await db.execute(sql`
        INSERT INTO custom_field_definitions (org_id, name, field_key, type) VALUES
          (${org.id}, 'Benchmark Tier', 'benchmark_tier', 'text'),
          (${org.id}, 'Benchmark Score', 'benchmark_score', 'number')
      `);
      await db.execute(sql`
        INSERT INTO device_custom_field_values (device_id, org_id, definition_id, field_key, value_text, value_number)
        SELECT d.id, d.org_id, def.id, def.field_key,
          CASE WHEN def.field_key = 'benchmark_tier' THEN 'tier-' || (abs(hashtext(d.id::text)) % 5) END,
          CASE WHEN def.field_key = 'benchmark_score' THEN (abs(hashtext(d.id::text)) % 100)::double precision END
        FROM devices d JOIN custom_field_definitions def ON def.org_id = d.org_id
        WHERE d.org_id = ${org.id} AND def.field_key IN ('benchmark_tier', 'benchmark_score')
      `);
    }, `${TAG}.seedOrg`);
  }
  const largeOrg = orgs[0];
  if (!largeOrg || largeOrgSiteIds.length !== SITES_PER_ORG) throw new Error('large benchmark org missing');

  // Users: a partner user with access to every org, and an organization user in
  // the large org restricted to ONE of its three sites (organization_users.site_ids).
  const partnerRoleId = randomUUID();
  const orgRoleId = randomUUID();
  const partnerUserId = randomUUID();
  const orgUserId = randomUUID();
  await withSystemDbAccessContext(async () => {
    await db.execute(sql`
      INSERT INTO roles (id, partner_id, scope, name) VALUES
        (${partnerRoleId}, ${partnerId}, 'partner', ${`${TAG}-partner-role`}),
        (${orgRoleId}, ${partnerId}, 'organization', ${`${TAG}-org-role`})
    `);
    await db.execute(sql`
      INSERT INTO users (id, partner_id, org_id, email, name, status) VALUES
        (${partnerUserId}, ${partnerId}, NULL, ${`${partnerUserId}@benchmark.invalid`}, ${TAG}, 'active'),
        (${orgUserId}, ${partnerId}, ${largeOrg.id}, ${`${orgUserId}@benchmark.invalid`}, ${TAG}, 'active')
    `);
    await db.execute(sql`
      INSERT INTO partner_users (partner_id, user_id, role_id, org_access)
      VALUES (${partnerId}, ${partnerUserId}, ${partnerRoleId}, 'all')
    `);
    await db.execute(sql`
      INSERT INTO organization_users (org_id, user_id, role_id, site_ids)
      VALUES (${largeOrg.id}, ${orgUserId}, ${orgRoleId}, ARRAY[${largeOrgSiteIds[0]}]::uuid[])
    `);
  }, `${TAG}.seedUsers`);
  return {
    partnerId, orgIds: orgs.map(o => o.id), largeOrgId: largeOrg.id, largeOrgSiteIds,
    largeOrgIds: orgs.filter(o => (counts[o.ordinal] ?? 0) >= 400).map(o => o.id), partnerUserId, orgUserId,
  };
}

function partnerActor(fleet: Fleet): Actor {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures(fleet.orgIds);
  return {
    auth: { scope: 'partner', orgId: null, partnerId: fleet.partnerId, partnerOrgAccess: 'all',
      accessibleOrgIds: fleet.orgIds, orgCondition, canAccessOrg } satisfies Pick<AuthContext, 'scope' | 'orgId' | 'partnerId' | 'partnerOrgAccess' | 'accessibleOrgIds' | 'orgCondition' | 'canAccessOrg'>,
    permissions: {},
    context: { scope: 'partner', orgId: null, accessibleOrgIds: fleet.orgIds,
      accessiblePartnerIds: [fleet.partnerId], userId: fleet.partnerUserId, currentPartnerId: fleet.partnerId },
  };
}
function siteRestrictedOrgActor(fleet: Fleet): Actor {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures([fleet.largeOrgId]);
  const allowedSiteId = fleet.largeOrgSiteIds[0];
  if (!allowedSiteId) throw new Error('large org site missing');
  return {
    auth: { scope: 'organization', orgId: fleet.largeOrgId, partnerId: fleet.partnerId, partnerOrgAccess: null,
      accessibleOrgIds: [fleet.largeOrgId], orgCondition, canAccessOrg },
    permissions: { allowedSiteIds: [allowedSiteId] },
    context: { scope: 'organization', orgId: fleet.largeOrgId, accessibleOrgIds: [fleet.largeOrgId],
      userId: fleet.orgUserId, currentPartnerId: fleet.partnerId },
  };
}

type Input = DeviceListQueryInput;
const base = (over: Partial<Input> = {}): Input => ({ scope: {}, class: 'agent', page: 1, pageSize: 50, includeTotal: true, ...over }) as Input;

const SOFTWARE_FILTER = { operator: 'AND', conditions: [
  { field: 'software.installed', operator: 'equals', value: 'Benchmark App 7' },
  { field: 'osType', operator: 'equals', value: 'linux' },
  { field: 'status', operator: 'equals', value: 'online' },
] } as unknown as Input['filter'];
/** The Software Inventory drawer's list (W4a): one application's devices, its version column sorted. */
const SOFTWARE_PROJECTION_INCLUDE = [{ name: 'software', args: { name: 'Benchmark App 7' } }];
const SOFTWARE_PROJECTION_FILTER = { operator: 'AND', conditions: [
  { field: 'software.app.installed', operator: 'equals', value: true },
  { field: 'osType', operator: 'equals', value: 'linux' },
  { field: 'status', operator: 'equals', value: 'online' },
] } as unknown as Input['filter'];
const CUSTOM_FILTER = { operator: 'AND', conditions: [
  { field: 'custom.benchmark_tier', operator: 'equals', value: 'tier-2' },
] } as unknown as Input['filter'];

async function run(actor: Actor, input: Input, countOnly = false): Promise<unknown> {
  return withDbAccessContext(actor.context, () =>
    runDeviceListQuery(actor.auth, actor.permissions, input, countOnly ? { countOnly: true } : undefined));
}

/** Data statements issued so far, from pg_stat_statements; null when unavailable. */
async function statementCalls(): Promise<number | null> {
  try {
    const row = requireFirst(await query<{ calls: string | null }>(sql`
      SELECT sum(calls)::text AS calls FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND query !~* 'pg_stat_statements'
        AND query !~* '^\s*(begin|commit|rollback|savepoint|release|set\s|show\s|select\s+(pg_catalog\.)?set_config)'
    `));
    return Number(row.calls ?? 0);
  } catch {
    return null;
  }
}
async function countStatements(work: () => Promise<unknown>): Promise<number | null> {
  const before = await statementCalls();
  await work();
  const after = await statementCalls();
  return before === null || after === null ? null : after - before;
}

interface Measured { samples: number[]; bytes: number; statements: number | null }
async function measure(work: () => Promise<unknown>, concurrency = 1): Promise<Measured> {
  for (let i = 0; i < WARMUPS; i++) await Promise.all(Array.from({ length: concurrency }, work));
  const samples: number[] = [];
  let bytes = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    const timed = await Promise.all(Array.from({ length: concurrency }, async () => {
      const started = performance.now();
      const page = await work();
      return { ms: performance.now() - started, bytes: Buffer.byteLength(JSON.stringify(page ?? null)) };
    }));
    for (const t of timed) { samples.push(t.ms); bytes = Math.max(bytes, t.bytes); }
  }
  const statements = concurrency === 1 ? await countStatements(work) : null;
  return { samples, bytes, statements };
}
function row(name: string, m: Measured, target: string): DeviceListCaseRow {
  return { name, p50: percentile(m.samples, 50), p95: percentile(m.samples, 95), max: Math.max(...m.samples),
    statements: m.statements, bytes: m.bytes, target };
}

async function cleanup(partnerId?: string): Promise<void> {
  const partners = await query<{ id: string }>(sql`
    SELECT id FROM partners WHERE settings->>'benchmark' = ${TAG}
      ${partnerId ? sql`AND id = ${partnerId}` : sql``} ORDER BY id
  `);
  // The cascade helper owns its contexts: NEVER wrap it in one.
  for (const partner of partners) await cascadeDeletePartner(partner.id, '00000000-0000-0000-0000-000000000000');
}

/** O1b: class `all` first and last page, and targets resolution for run-script over the 3,000-device org. */
async function runClassCases(fleet: Fleet, rows: DeviceListCaseRow[]): Promise<NonNullable<DeviceListBenchmarkResults['classesP95Ms']>> {
  const partner = partnerActor(fleet);
  const T = DEVICE_LIST_BENCHMARK_TARGETS.classesP95MsMax;
  const all = base({ class: 'all' });
  const first = await run(partner, all) as { pagination: { total: number } };
  const lastPage = Math.max(1, Math.ceil(first.pagination.total / 50));
  const firstPage = await measure(() => run(partner, all));
  rows.push(row("class 'all', page 1", firstPage, `p95 <= ${T.classAllFirstPage} ms`));
  const last = await measure(() => run(partner, { ...all, page: lastPage }));
  rows.push(row("class 'all', last page", last, `p95 <= ${T.classAllLastPage} ms`));
  const targetsQuery = base({ scope: { orgIds: [fleet.largeOrgId] } });
  const targets = await measure(() => withDbAccessContext(partner.context, () =>
    resolveMatchingTargets(partner.auth, partner.permissions, { query: targetsQuery, excluded: [], action: 'run-script' })));
  rows.push(row('targets, run-script, 3,000 matching', targets, `p95 <= ${T.targetsRunScript} ms`));
  return {
    classAllFirstPage: percentile(firstPage.samples, 95),
    classAllLastPage: percentile(last.samples, 95),
    targetsRunScript: percentile(targets.samples, 95),
  };
}

async function runCases(fleet: Fleet): Promise<{ rows: DeviceListCaseRow[]; results: DeviceListBenchmarkResults }> {
  const partner = partnerActor(fleet);
  const siteUser = siteRestrictedOrgActor(fleet);
  const T = DEVICE_LIST_BENCHMARK_TARGETS;
  const first = await run(partner, base()) as { pagination: { total: number } };
  const lastPage = Math.max(1, Math.ceil(first.pagination.total / 50));
  const rows: DeviceListCaseRow[] = [];
  const p95 = (m: Measured) => percentile(m.samples, 95);

  const firstPage = await measure(() => run(partner, base()));
  rows.push(row('all orgs, page 1, size 50', firstPage, `p95 <= ${T.latencyP95MsMax.allOrgsFirstPage} ms`));
  const last = await measure(() => run(partner, base({ page: lastPage })));
  rows.push(row('all orgs, last page', last, `p95 <= ${T.latencyP95MsMax.allOrgsLastPage} ms`));
  const software = await measure(() => run(partner, base({ filter: SOFTWARE_FILTER })));
  rows.push(row('three-condition filter (software.*)', software, `p95 <= ${T.latencyP95MsMax.filterSoftware} ms`));
  const restricted = await measure(() => run(siteUser, base({ filter: SOFTWARE_FILTER })));
  rows.push(row('same, site-restricted org user', restricted, `p95 <= ${T.latencyP95MsMax.filterSiteRestricted} ms`));
  const custom = await measure(() => run(partner, base({ filter: CUSTOM_FILTER })));
  rows.push(row('one custom.* condition', custom, `p95 <= ${T.latencyP95MsMax.filterCustom} ms`));
  const countOnly = await measure(() => run(partner, base({ filter: SOFTWARE_FILTER }), true));
  rows.push(row('count statement alone', countOnly, `p95 <= ${T.latencyP95MsMax.countOnly} ms`));
  const search = await measure(() => run(partner, base({ search: 'web' })));
  rows.push(row('search "web"', search, `p95 <= ${T.latencyP95MsMax.search} ms`));
  const concurrent = await measure(() => run(partner, base({ filter: SOFTWARE_FILTER })), CONCURRENCY);
  rows.push(row(`${CONCURRENCY} concurrent filter requests`, concurrent, `p95 <= ${T.latencyP95MsMax.concurrentFilter} ms`));
  const projection = await measure(() => run(partner, base({
    include: SOFTWARE_PROJECTION_INCLUDE, filter: SOFTWARE_PROJECTION_FILTER, sort: { key: 'software.app.version', dir: 'desc' },
  })));
  rows.push(row('software projection, three-condition filter, version sort', projection,
    `p95 <= ${T.latencyP95MsMax.softwareProjection} ms`));
  rows.push({ name: 'response size, page of 50', p50: 0, p95: 0, max: 0, statements: null, bytes: firstPage.bytes,
    target: `bytes <= ${T.responseBytesMax}` });

  const oneOrg = await countStatements(() => run(partner, base({ filter: SOFTWARE_FILTER, scope: { orgIds: [fleet.largeOrgId] } })));
  const allOrgs = await countStatements(() => run(partner, base({ filter: SOFTWARE_FILTER })));
  rows.push({ name: 'statement count, 1 org vs all orgs', p50: 0, p95: 0, max: 0,
    statements: allOrgs, bytes: 0, target: `equal (1 org = ${oneOrg ?? 'n/a'})` });

  const sortP95Ms: Record<string, number | null> = {};
  for (const key of DEVICE_LIST_SORT_KEYS) {
    const m = await measure(() => run(partner, base({ sort: { key, dir: 'asc' } })));
    sortP95Ms[key] = p95(m);
    rows.push(row(`sort ${key} asc`, m, `p95 <= ${T.sortP95MsMax} ms`));
  }
  return {
    rows,
    results: {
      latencyP95Ms: {
        allOrgsFirstPage: p95(firstPage), allOrgsLastPage: p95(last), filterSoftware: p95(software),
        filterSiteRestricted: p95(restricted), filterCustom: p95(custom), countOnly: p95(countOnly),
        search: p95(search), concurrentFilter: p95(concurrent), softwareProjection: p95(projection),
      },
      sortP95Ms,
      responseBytes: firstPage.bytes,
      statementsOneOrg: oneOrg,
      statementsAllOrgs: allOrgs,
    },
  };
}

async function main(): Promise<void> {
  const options: DeviceListBenchmarkOptions = parseDeviceListBenchmarkArgs(process.argv.slice(2));
  if (process.env.DEVICE_LIST_BENCHMARK_CONFIRM !== '1') {
    throw new Error('DEVICE_LIST_BENCHMARK_CONFIRM=1 is required: this writes a large synthetic fleet');
  }
  if (options.cleanup) { await cleanup(); return; }
  const existing = await query(sql`SELECT id FROM partners WHERE settings->>'benchmark' = ${TAG} LIMIT 1`);
  if (existing.length) throw new Error('benchmark fixture already present; use --cleanup first');
  const runPartnerId = randomUUID();
  try {
    console.log(`[${TAG}] seeding 300 orgs, 10000 devices, ${10_000 * SOFTWARE_PER_DEVICE} inventory rows`);
    const fleet = await seedDeviceListFixture(runPartnerId);
    if (options.classes) await seedClassFixtures(fleet);
    const { rows, results } = await runCases(fleet);
    if (options.classes) results.classesP95Ms = await runClassCases(fleet, rows);
    console.log(formatDeviceListReport(rows));
    const verdict = evaluateDeviceListBenchmark(results);
    if (!verdict.pass) { console.error(verdict.misses.join('\n')); process.exitCode = 1; }
  } finally {
    if (!options.keepData) await cleanup(runPartnerId);
    else console.log(`[${TAG}] retained partner ${runPartnerId}; remove with --cleanup`);
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { await closeDb(); });
