#!/usr/bin/env tsx
/**
 * Network asset list benchmark (#15701, spec §8.4). NOT run in CI. Measures `GET /network/assets` and its summary at the
 * services the route calls, on 100,000 network assets in one partner of 300 organizations, three sites each: one SNMP
 * enrollment for every fourth asset, one or two network checks for every fifth, a scan profile with three ranges on
 * each site, and one asset in twenty outside them. It writes all of that, so it needs a database that is thrown away.
 *
 * The limits are fixed BEFORE the run in ./network-asset-list-benchmark.lib.ts. Every case runs as the unprivileged
 * request role under `withDbAccessContext`, for three callers: 2 warm-ups, then 20 runs. Then each of its statements is
 * explained once for the same caller, which names the indexes it reads. A case over its limit, or not measured, makes
 * the exit code 1.
 *
 * NETWORK_ASSET_BENCHMARK_CONFIRM=1 DATABASE_URL=… DATABASE_URL_APP=… pnpm --filter @breeze/api network-asset-list:benchmark
 * The database is migrated first (`pnpm db:migrate`).
 * Options: --keep-data (the next run measures it again and writes nothing), --cleanup (removes only what this script marked;
 * to throw the database away is quicker).
 *
 * It prints two tables: one with times, for the person who runs it, and one without, for a pull request.
 */
import { randomUUID } from 'node:crypto';
import { inArray, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { networkAssetListQuerySchema, SNMP_ATTENTION_STATES, type FilterCondition } from '@breeze/shared';
import { closeDb, db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../src/db';
import { startPolicyPredicatePass } from '../src/db/policyPredicatePass';
import { buildOrgAccessClosures, type AuthContext } from '../src/middleware/auth';
import { DeviceListQueryError } from '../src/services/deviceListQuery/errors';
import { boundedRead, DEVICE_LIST_REQUEST_DEADLINE_MS } from '../src/services/deviceListQuery/run';
import { assetBaseFrom } from '../src/services/networkAssetList/assetBase';
import { runNetworkAssetList } from '../src/services/networkAssetList/run';
import { runNetworkAssetSummary } from '../src/services/networkAssetList/summary';
import { networkAssetScopeCondition, resolveNetworkAssetScope, type NetworkAssetScope } from '../src/services/networkAssetScope';
import type { UserPermissions } from '../src/services/permissions';
import { cascadeDeletePartner } from '../src/services/tenantCascade';
import { percentile } from './device-list-query-benchmark.lib';
import {
  assetFixtureDistribution, evaluateAssetBenchmark, exitCodeOf, formatAssetReport, formatAssetVerdicts,
  parseAssetBenchmarkArgs, scansOf,
  type AssetBenchmarkCaller, type AssetBenchmarkCase, type AssetBenchmarkResult, type PlanNode,
} from './network-asset-list-benchmark.lib';

const TAG = 'network-asset-list-benchmark';
const WARMUPS = 2;
const RUNS = 20;
const SITES_PER_ORG = 3;
const PAGE = 50;
/** Assets written or removed in one transaction. The triggers of `discovered_assets` update one row for each site every time, so a long one gets slower with each asset. */
const BATCH = 1_000;
const WRITERS = 4;
/** The changes the triggers queue for the network map. Nobody takes them here, and each asset looks for its own among those of its site. */
const emptyQueue = (orgId: string): Promise<unknown> => query(sql`DELETE FROM topology_change_outbox WHERE org_id = ${orgId}`);

type Fleet = { partnerId: string; orgIds: string[]; largeOrgId: string; largeOrgSiteId: string; largeOrgProfileId: string };
type Caller = { name: AssetBenchmarkCaller; scope: NetworkAssetScope; context: DbAccessContext };

const query = <T extends Record<string, unknown>>(statement: SQL): Promise<T[]> =>
  withSystemDbAccessContext(async () => [...await db.execute<T>(statement)] as T[], TAG);

function first<T>(rows: readonly T[], what: string): T {
  if (rows[0] === undefined) throw new Error(`benchmark: ${what} is missing`);
  return rows[0];
}

/** Runs `work` for each item, `WRITERS` at a time. */
async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const rest = [...items];
  await Promise.all(Array.from({ length: WRITERS }, async () => {
    for (let item = rest.shift(); item !== undefined; item = rest.shift()) await work(item);
  }));
}

async function seedOrganization(orgId: string, assets: number): Promise<void> {
  await withSystemDbAccessContext(async () => {
    await db.execute(sql`INSERT INTO sites (org_id, name) SELECT ${orgId}::uuid, 'Site ' || s FROM generate_series(1, ${SITES_PER_ORG}::int) s`);
    // Each site scans three quarters of a /14 of its own; the last quarter is what lies outside.
    await db.execute(sql`
      INSERT INTO discovery_profiles (org_id, site_id, name, subnets)
      SELECT org_id, id, 'Scan of ' || name,
             ARRAY(SELECT '10.' || (right(name, 1)::int * 4 + block) || '.0.0/16' FROM generate_series(0, 2) block)
        FROM sites WHERE org_id = ${orgId}`);
    // Twenty scans for each profile; the last one found the assets.
    await db.execute(sql`
      INSERT INTO discovery_jobs (org_id, site_id, profile_id, status, created_at)
      SELECT org_id, site_id, id, 'completed', now() - n * interval '1 day' FROM discovery_profiles, generate_series(0, 19) n
       WHERE org_id = ${orgId}`);
  }, `${TAG}.seed`);
  for (let from = 1; from <= assets; from += BATCH) {
    await query(sql`
      -- What an asset has does not follow from its site (n % 3), so each caller finds something of everything.
      WITH place AS (
        SELECT s.id AS site_id, right(s.name, 1)::int AS s,
               (SELECT j.id FROM discovery_jobs j WHERE j.org_id = s.org_id AND j.site_id = s.id ORDER BY j.created_at DESC LIMIT 1) AS job_id
          FROM sites s WHERE s.org_id = ${orgId}
      )
      INSERT INTO discovered_assets (org_id, site_id, ip_address, mac_address, hostname, label, asset_type, approval_status,
                                     manufacturer, model, tags, open_ports, first_seen_at, last_seen_at, last_job_id)
      SELECT ${orgId}::uuid, place.site_id,
             ('10.' || (place.s * 4 + CASE WHEN n % 20 = 0 THEN 3 ELSE n / 3 % 3 END) || '.' || (n / 250) || '.' || (n % 250 + 1))::inet,
             '02:' || substr(md5(${orgId} || n), 1, 2) || ':' || substr(md5(${orgId} || n), 3, 2) || ':'
               || substr(md5(${orgId} || n), 5, 2) || ':' || substr(md5(${orgId} || n), 7, 2) || ':' || substr(md5(${orgId} || n), 9, 2),
             CASE WHEN n % 4 <> 1 THEN 'host-' || n || '.example.com' END,
             CASE WHEN n % 4 = 0 THEN 'Asset ' || n END,
             (enum_range(NULL::discovered_asset_type))[1 + n % 14],
             (enum_range(NULL::discovered_asset_approval_status))[1 + n / 3 % 3],
             (ARRAY['Cisco', 'HP', 'Aruba', 'Ubiquiti', NULL])[1 + n % 5], CASE WHEN n % 2 = 0 THEN 'Model ' || n % 40 END,
             CASE WHEN n % 6 = 0 THEN ARRAY['core'] ELSE '{}' END, '[{"port": 443, "service": "https"}]'::jsonb,
             now() - interval '1 year', CASE WHEN n % 25 <> 0 THEN now() - (n * 7919 % 2592000) * interval '1 second' END, place.job_id
        FROM generate_series(${from}::int, ${Math.min(from + BATCH - 1, assets)}::int) n JOIN place ON place.s = 1 + n % ${SITES_PER_ORG}::int`);
    await emptyQueue(orgId);
  }
  await withSystemDbAccessContext(async () => {
    await db.execute(sql`
      INSERT INTO snmp_devices (org_id, asset_id, name, ip_address, snmp_version, is_active, last_polled, last_status)
      SELECT org_id, id, 'x', host(ip_address), 'v2c', n % 6 <> 0, CASE WHEN n % 7 <> 0 THEN now() END,
             (ARRAY['online', 'online', 'online', 'offline', 'warning', 'no_template', 'no_agent_in_site'])[1 + n % 7]
        FROM (SELECT *, row_number() OVER (ORDER BY ip_address) AS n FROM discovered_assets WHERE org_id = ${orgId}) a WHERE n % 4 = 0`);
    await db.execute(sql`
      INSERT INTO network_monitors (org_id, site_id, asset_id, name, monitor_type, target, is_active, retired_at)
      SELECT org_id, site_id, id, 'x', 'icmp_ping', host(ip_address), (n + c) % 4 <> 0, CASE WHEN n % 50 = 0 THEN now() END
        FROM (SELECT *, row_number() OVER (ORDER BY ip_address) AS n FROM discovered_assets WHERE org_id = ${orgId}) a, generate_series(1, 2) c
       WHERE n % 5 = 0 AND (c = 1 OR n % 2 = 0)`);
  }, `${TAG}.seed`);
}

async function seed(partnerId: string): Promise<void> {
  const counts = assetFixtureDistribution();
  await query(sql`
    INSERT INTO partners (id, name, slug, status, settings)
    VALUES (${partnerId}, ${TAG}, ${`${TAG}-${partnerId}`}, 'active', jsonb_build_object('benchmark', ${TAG}::text))`);
  await query(sql`
    INSERT INTO organizations (partner_id, name, slug, type, status, settings, currency_code)
    SELECT ${partnerId}::uuid, 'Customer ' || n, 'benchmark-na-org-' || n, 'customer', 'active',
           jsonb_build_object('benchmark', ${TAG}::text, 'ordinal', n), 'USD'
      FROM generate_series(0, ${counts.length - 1}::int) n`);
  const orgs = await query<{ id: string }>(sql`
    SELECT id FROM organizations WHERE partner_id = ${partnerId} ORDER BY (settings->>'ordinal')::int`);
  if (orgs.length !== counts.length) throw new Error(`expected ${counts.length} organizations, got ${orgs.length}`);
  // The large one is the first, so it does not end alone.
  await each([...orgs.entries()], ([ordinal, { id }]) => seedOrganization(id, counts[ordinal]!));
}

/** Only the owner of a table can analyze it; for the request role the server warns and skips it. */
async function analyze(): Promise<void> {
  const owner = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    for (const table of ['organizations', 'sites', 'discovery_profiles', 'discovery_jobs', 'discovered_assets', 'snmp_devices', 'network_monitors']) {
      await owner`ANALYZE ${owner(table)}`;
      const [statistics] = await owner`SELECT 1 FROM pg_stats WHERE schemaname = 'public' AND tablename = ${table} LIMIT 1`;
      if (!statistics) throw new Error(`${table} has no planner statistics`);
    }
  } finally {
    await owner.end();
  }
}

/** What an earlier or this run wrote, whole, or an error: a part of the data would give a part of the time. */
async function fleetOf(partnerId: string): Promise<Fleet> {
  const orgs = await query<{ id: string }>(sql`
    SELECT id FROM organizations WHERE partner_id = ${partnerId} ORDER BY (settings->>'ordinal')::int`);
  const written = first(await query<{ assets: string; enrollments: string }>(sql`
    SELECT (SELECT count(*) FROM discovered_assets a JOIN organizations o ON o.id = a.org_id WHERE o.partner_id = ${partnerId}) AS assets,
           (SELECT count(*) FROM snmp_devices d JOIN organizations o ON o.id = d.org_id WHERE o.partner_id = ${partnerId}) AS enrollments`), 'the count');
  console.log(`[${TAG}] ${written.assets} assets in ${orgs.length} organizations`);
  // The enrollments are written last, in one transaction with the checks: one for every fourth asset.
  const expected = assetFixtureDistribution();
  if (Number(written.assets) !== expected.reduce((a, b) => a + b, 0)
    || Number(written.enrollments) !== expected.reduce((a, b) => a + Math.floor(b / 4), 0)) {
    throw new Error('the data is not complete: remove it with --cleanup and run again');
  }
  await analyze();
  const largeOrgId = first(orgs, 'the large organization').id;
  const profile = first(await query<{ id: string; site_id: string }>(sql`
    SELECT id, site_id FROM discovery_profiles WHERE org_id = ${largeOrgId} ORDER BY name LIMIT 1`), 'its profile');
  return { partnerId, orgIds: orgs.map(({ id }) => id), largeOrgId, largeOrgSiteId: profile.site_id, largeOrgProfileId: profile.id };
}

/** The three callers, each with the scope the route would give it. */
function callersOf(fleet: Fleet): Caller[] {
  const caller = (name: AssetBenchmarkCaller, orgIds: string[], asked: { orgId?: string }, allowedSiteIds?: string[]): Caller => {
    const partner = !allowedSiteIds;
    const auth = {
      scope: partner ? 'partner' : 'organization', orgId: partner ? null : fleet.largeOrgId, partnerId: fleet.partnerId,
      accessibleOrgIds: orgIds, ...buildOrgAccessClosures(orgIds),
    } as unknown as AuthContext;
    const resolved = resolveNetworkAssetScope(auth, { allowedSiteIds } as UserPermissions, asked);
    if (!resolved.ok) throw new Error(resolved.error);
    return {
      name, scope: resolved.scope,
      context: {
        scope: partner ? 'partner' : 'organization', orgId: partner ? null : fleet.largeOrgId, accessibleOrgIds: orgIds,
        ...(partner ? { accessiblePartnerIds: [fleet.partnerId] } : {}), userId: randomUUID(), currentPartnerId: fleet.partnerId,
      },
    };
  };
  return [
    caller('all organizations', fleet.orgIds, {}),
    caller('one organization', fleet.orgIds, { orgId: fleet.largeOrgId }),
    caller('some sites', [fleet.largeOrgId], {}, [fleet.largeOrgSiteId]),
  ];
}

const asked = (...conditions: FilterCondition[]) => ({ filter: JSON.stringify({ operator: 'AND', conditions }) });
const OUTSIDE: FilterCondition = { field: 'network', operator: 'equals', value: 'outside' };

/** The request of each case that is a page of the list. */
const requestsOf = (fleet: Fleet, lastPage: number): Record<Exclude<AssetBenchmarkCase, 'total' | 'summary'>, Record<string, string>> => ({
  firstPage: {},
  lastPage: { page: String(lastPage) },
  byName: { sortBy: 'name', sortDir: 'asc' },
  byAddress: { sortBy: 'ip', sortDir: 'asc' },
  byMonitoring: { sortBy: 'monitoring', sortDir: 'asc' },
  byCollection: { sortBy: 'collection', sortDir: 'asc' },
  monitored: { monitored: 'true' },
  monitoredActive: { monitored: 'true', ...asked({ field: 'monitoring', operator: 'equals', value: 'active' }) },
  monitoredPaused: { monitored: 'true', ...asked({ field: 'monitoring', operator: 'equals', value: 'paused' }) },
  monitoredAttention: { monitored: 'true', ...asked({ field: 'collection', operator: 'in', value: [...SNMP_ATTENTION_STATES] }) },
  searchMuch: { search: 'host' },
  searchLittle: { search: 'host-120.' },
  searchNothing: { search: 'no such asset' },
  outside: asked(OUTSIDE),
  outsideWithProfile: asked(OUTSIDE, { field: 'profile', operator: 'equals', value: fleet.largeOrgProfileId }),
});

type Statement = { sql: string; params: unknown[] };

/** The statements that `work` reads assets with, as they are sent. The services have no hook, so this listens where a statement becomes text. */
async function statementsOf(work: () => Promise<unknown>): Promise<Statement[]> {
  const original = PgDialect.prototype.sqlToQuery;
  const heard: Statement[] = [];
  PgDialect.prototype.sqlToQuery = function listen(this: PgDialect, ...args: Parameters<typeof original>) {
    const rendered = original.apply(this, args);
    if (rendered.sql.includes('"discovered_assets"')) heard.push({ sql: rendered.sql, params: rendered.params });
    return rendered;
  };
  try {
    await work();
  } finally {
    PgDialect.prototype.sqlToQuery = original;
  }
  return heard;
}

/** A statement again, each parameter in its place. */
function again({ sql: text, params }: Statement): SQL {
  const parts = text.split(/\$(\d+)/);
  return sql.join(parts.map((part, i) => (i % 2 === 0 ? sql.raw(part) : sql`${params[Number(part) - 1]}`)));
}

/** What the statements read, by their plans for this caller, under the settings the list reads with but without its time limit. */
async function scansOfStatements(caller: Caller, statements: readonly Statement[]): Promise<string[]> {
  const scans = new Set<string>();
  for (const statement of statements) {
    const [row] = await withDbAccessContext(caller.context, async () => {
      await db.execute(sql`SELECT set_config('jit', 'off', true)`);
      return db.execute<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(sql`EXPLAIN (FORMAT JSON) ${again(statement)}`);
    });
    for (const { Plan } of row!['QUERY PLAN']) for (const scan of scansOf(Plan)) scans.add(scan);
  }
  return [...scans].sort();
}

/** Whether `work` was refused for its time. */
async function ranTooLong(work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work();
    return false;
  } catch (error) {
    if (error instanceof DeviceListQueryError && error.status === 503) return true;
    throw error;
  }
}

async function measure(name: AssetBenchmarkCase, caller: Caller, work: () => Promise<unknown>): Promise<AssetBenchmarkResult> {
  // A run that ran too long has not come to its last statements, so the run with the most of them counts. A case that is
  // met has a run that ended.
  let statements: Statement[] = [];
  const run = async (): Promise<boolean> => {
    let refused = false;
    const heard = await statementsOf(async () => { refused = await ranTooLong(work); });
    if (heard.length > statements.length) statements = heard;
    return refused;
  };
  // The first runs fill the caches, also when they run too long.
  let tooLong = 0;
  for (let i = 0; i < WARMUPS; i++) tooLong = (await run()) ? 1 : 0;
  const times: number[] = [];
  // One of 20 is beyond the p95, two are not: then the case has missed. A last warm-up that ran too long is one of them.
  while (times.length < RUNS && tooLong < 2) {
    const started = performance.now();
    if (await run()) {
      tooLong++;
      times.push(DEVICE_LIST_REQUEST_DEADLINE_MS);
    } else {
      times.push(performance.now() - started);
    }
  }
  const scans = await scansOfStatements(caller, statements);
  console.log(`[${TAG}] ${name}, ${caller.name}: ${tooLong < 2 ? 'measured' : 'ran too long'}`);
  return tooLong < 2
    ? { name, caller: caller.name, p50: percentile(times, 50), p95: percentile(times, 95), max: Math.max(...times), scans }
    : { name, caller: caller.name, p50: null, p95: null, max: null, scans };
}

async function runCases(fleet: Fleet): Promise<AssetBenchmarkResult[]> {
  const results: AssetBenchmarkResult[] = [];
  for (const caller of callersOf(fleet)) {
    const { scope, context } = caller;
    const list = (request: Record<string, string>) => withDbAccessContext(context, () =>
      runNetworkAssetList({ scope, query: networkAssetListQuerySchema.parse({ limit: String(PAGE), ...request }) }));
    // The statement of the total as `run.ts` makes it for a request without a filter. Written again here, because a
    // request whose page runs too long never comes to it.
    const count = (): SQL => sql`SELECT count(*) AS total FROM ${assetBaseFrom(scope, new Set())} WHERE ${networkAssetScopeCondition(scope)}`;
    const total = () => withDbAccessContext(context, () => boundedRead(
      Date.now() + DEVICE_LIST_REQUEST_DEADLINE_MS, Date.now, (tx) => tx.execute<{ total: string }>(count()), undefined, 'counts'));
    // Without a time limit: the last page has to be known also where the read is slow.
    const [{ total: assets } = { total: '0' }] = [...await withDbAccessContext(context, () => db.execute<{ total: string }>(count()))];
    if (Number(assets) === 0) throw new Error(`benchmark: ${caller.name} sees no asset`);

    for (const [name, request] of Object.entries(requestsOf(fleet, Math.ceil(Number(assets) / PAGE)))) {
      results.push(await measure(name as AssetBenchmarkCase, caller, () => list(request)));
    }
    results.push(await measure('total', caller, total));
    results.push(await measure('summary', caller, () => withDbAccessContext(context, () => runNetworkAssetSummary({ scope, profileId: null }))));
  }
  return results;
}

async function cleanup(partnerId?: string): Promise<void> {
  const partners = await query<{ id: string }>(sql`
    SELECT id FROM partners WHERE settings->>'benchmark' = ${TAG} ${partnerId ? sql`AND id = ${partnerId}` : sql``} ORDER BY id`);
  // The assets in batches, for the reason of `BATCH`; the rest is the cascade's.
  const orgs = partners.length === 0 ? [] : await query<{ id: string }>(sql`
    SELECT id FROM organizations WHERE ${inArray(sql`partner_id`, partners.map(({ id }) => id))} ORDER BY (settings->>'ordinal')::int`);
  await each(orgs, async ({ id }) => {
    await query(sql`DELETE FROM network_monitors WHERE org_id = ${id}`);
    await query(sql`DELETE FROM snmp_devices WHERE org_id = ${id}`);
    for (let removed = BATCH; removed === BATCH;) {
      removed = (await query(sql`
        DELETE FROM discovered_assets WHERE id IN (SELECT id FROM discovered_assets WHERE org_id = ${id} LIMIT ${BATCH}) RETURNING id`)).length;
      await emptyQueue(id);
    }
  });
  // The cascade opens its own contexts: never wrap it in one.
  for (const { id } of partners) await cascadeDeletePartner(id, '00000000-0000-0000-0000-000000000000');
}

async function main(): Promise<void> {
  const options = parseAssetBenchmarkArgs(process.argv.slice(2));
  if (process.env.NETWORK_ASSET_BENCHMARK_CONFIRM !== '1') {
    throw new Error('NETWORK_ASSET_BENCHMARK_CONFIRM=1 is required: this writes 100,000 made-up network assets');
  }
  if (options.cleanup) return cleanup();
  // What the API does after its start, so that the database is one of a running install.
  const pass = await startPolicyPredicatePass({
    role: 'all', config: { enabled: true, autoMigrate: true, databaseUrl: process.env.DATABASE_URL },
  }).done;
  if (pass.status !== 'completed' || pass.remainingPolicies !== 0) throw new Error(`the start-up pass did not end: ${JSON.stringify(pass)}`);
  const [kept] = await query<{ id: string }>(sql`SELECT id FROM partners WHERE settings->>'benchmark' = ${TAG} ORDER BY id LIMIT 1`);
  const partnerId = kept?.id ?? randomUUID();
  try {
    if (!kept) await seed(partnerId);
    const results = await runCases(await fleetOf(partnerId));
    console.log(formatAssetReport(results));
    console.log(`\n${formatAssetVerdicts(results)}\n`);
    const verdict = evaluateAssetBenchmark(results);
    if (!verdict.pass) console.error(verdict.misses.join('\n'));
    process.exitCode = exitCodeOf(verdict);
  } finally {
    if (options.keepData) console.log(`[${TAG}] kept partner ${partnerId}; remove it with --cleanup`);
    else await cleanup(partnerId);
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => { await closeDb(); });
