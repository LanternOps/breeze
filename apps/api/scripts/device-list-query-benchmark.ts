#!/usr/bin/env tsx
/**
 * Device list query capacity benchmark (#13124 W1a, plan C6). NOT run in CI.
 * Writes 10,000 devices, 400,000 software rows and 20,000 custom field values
 * under one partner of 300 organizations, plus the patch fixture (#13852 W6a): a
 * 2,000-row patch catalog, 800,000 device_patches rows (80 per device),
 * approvals and one ring, install attempts (jobs and commands) and container
 * workloads, one security report per device (W6b), and VM host link groups in
 * the ten large organizations (#14585). Requires an isolated, production-class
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
import { DEVICE_LIST_CLASS_SORT_KEYS, type DeviceListQueryInput } from '@breeze/shared';
import { closeDb, db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../src/db';
import { buildOrgAccessClosures, type AuthContext } from '../src/middleware/auth';
import { cascadeDeletePartner } from '../src/services/tenantCascade';
import { runDeviceListQuery } from '../src/services/deviceListQuery/run';
import { DeviceListQueryError } from '../src/services/deviceListQuery/errors';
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
const PATCH_CATALOG_SIZE = 2_000;
const PATCHES_PER_DEVICE = 80;
const GUESTS_PER_VM_HOST = 4;

type Fleet = {
  partnerId: string;
  orgIds: string[];
  largeOrgId: string;
  largeOrgSiteIds: string[];
  /** The ten organizations of 3,000 and 400 devices. */
  largeOrgIds: string[];
  partnerUserId: string;
  orgUserId: string;
  /** The update ring the patch fixture approves 200 patches for; null until seedPatchFixtures ran. */
  ringId: string | null;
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
    largeOrgIds: orgs.filter(o => (counts[o.ordinal] ?? 0) >= 400).map(o => o.id), partnerUserId, orgUserId, ringId: null,
  };
}

/** abs(hashtext(x)) without the int4 overflow on the minimum value. */
const hash = (expr: SQL): SQL => sql`abs(hashtext(${expr})::bigint)`;

/**
 * The patch fixture (#13852 W6a): catalog, per-device rows, approvals, one ring,
 * install attempts and container workloads, all set-based. `patches` is a global
 * table: its rows are tagged by `external_id` and removed by cleanup().
 */
export async function seedPatchFixtures(fleet: Fleet): Promise<string> {
  const partnerId = fleet.partnerId;
  const orgs = sql`(SELECT id FROM organizations WHERE partner_id = ${partnerId}::uuid)`;
  await query(sql`
    INSERT INTO patches (source, external_id, title, severity, os_types, vendor, version)
    SELECT (ARRAY['microsoft', 'apple', 'linux', 'third_party', 'custom'])[(i % 5) + 1]::patch_source,
      ${TAG} || ':' || i, 'Benchmark patch ' || i,
      (ARRAY['critical', 'important', 'moderate', 'low', 'unknown'])[((i / 5) % 5) + 1]::patch_severity,
      ARRAY[(ARRAY['windows', 'macos', 'linux', 'windows', 'linux'])[(i % 5) + 1]], ${TAG}, '1.' || i
    FROM generate_series(0, ${PATCH_CATALOG_SIZE - 1}) i
  `);
  // The catalog as an ordered array: index i is the patch whose external_id suffix is i.
  const catalog = sql`(SELECT array_agg(id ORDER BY split_part(external_id, ':', 2)::int) FROM patches WHERE external_id LIKE ${`${TAG}:%`})`;
  await query(sql`
    INSERT INTO device_patches (device_id, org_id, patch_id, status, installed_at, last_checked_at, reported_severity)
    SELECT x.id, x.org_id, x.cat[x.idx + 1], x.status::device_patch_status,
      CASE WHEN x.status = 'installed' THEN (now() AT TIME ZONE 'UTC') - make_interval(days => (x.h % 60)::int) END,
      (now() AT TIME ZONE 'UTC') - make_interval(hours => (x.h % 48)::int),
      CASE WHEN x.idx % 5 < 3 AND x.h % 2 = 0
        THEN (ARRAY['critical', 'important', 'moderate', 'low'])[(x.h % 4)::int + 1]::patch_severity END
    FROM (
      SELECT d.id, d.org_id, c.cat,
        ((abs(hashtext(d.id::text)::bigint) % ${PATCH_CATALOG_SIZE} + k) % ${PATCH_CATALOG_SIZE})::int AS idx,
        abs(hashtext(d.id::text || ':' || k)::bigint) AS h,
        CASE WHEN abs(hashtext(d.id::text || ':' || k)::bigint) % 100 < 10 THEN 'pending'
             WHEN abs(hashtext(d.id::text || ':' || k)::bigint) % 100 < 55 THEN 'installed'
             WHEN abs(hashtext(d.id::text || ':' || k)::bigint) % 100 < 75 THEN 'skipped'
             ELSE 'missing' END AS status
      FROM devices d
      CROSS JOIN generate_series(0, ${PATCHES_PER_DEVICE - 1}) k
      CROSS JOIN (SELECT ${catalog} AS cat) c
      WHERE d.org_id IN ${orgs}
    ) x
  `);
  await query(sql`
    INSERT INTO patch_approvals (partner_id, patch_id, ring_id, status, approved_at)
    SELECT ${partnerId}::uuid, c.cat[i + 1], NULL, 'approved', now()
    FROM (SELECT ${catalog} AS cat) c CROSS JOIN generate_series(0, ${PATCH_CATALOG_SIZE - 1}) i WHERE i % 10 < 3
  `);
  const ring = requireFirst(await query<{ id: string }>(sql`
    INSERT INTO patch_policies (partner_id, kind, name) VALUES (${partnerId}::uuid, 'ring', ${`${TAG}-ring`}) RETURNING id
  `));
  await query(sql`
    INSERT INTO patch_approvals (partner_id, patch_id, ring_id, status, approved_at)
    SELECT ${partnerId}::uuid, c.cat[i + 1], ${ring.id}::uuid, 'approved', now()
    FROM (SELECT ${catalog} AS cat) c CROSS JOIN generate_series(0, ${PATCH_CATALOG_SIZE - 1}) i WHERE i % 10 = 0
  `);

  // Install attempts on pending pairs: 1% by job result, another 1% by command.
  const pairHash = hash(sql`dp.device_id::text || dp.patch_id::text`);
  await query(sql`
    INSERT INTO patch_jobs (org_id, name, status, completed_at)
    SELECT id, ${`${TAG}-job`}, 'completed', now() FROM ${orgs} o
  `);
  await query(sql`
    WITH pairs AS (
      SELECT dp.device_id, dp.org_id, dp.patch_id, ${pairHash} AS h FROM device_patches dp
      WHERE dp.status = 'pending' AND dp.org_id IN ${orgs}
    ), picked AS (
      SELECT p.*, (SELECT pj.id FROM patch_jobs pj WHERE pj.org_id = p.org_id AND pj.name = ${`${TAG}-job`} LIMIT 1) AS job_id
      FROM pairs p WHERE p.h % 100 = 0
    ), attempts AS (
      SELECT job_id, device_id, patch_id, 'failed'::patch_job_result_status AS status,
        (now() AT TIME ZONE 'UTC') - interval '2 days' AS at FROM picked
      UNION ALL
      SELECT job_id, device_id, patch_id,
        (CASE WHEN h % 4 = 0 THEN 'running' ELSE 'completed' END)::patch_job_result_status,
        (now() AT TIME ZONE 'UTC') - interval '1 day' FROM picked WHERE (h / 100) % 2 = 0
    )
    INSERT INTO patch_job_results (job_id, device_id, patch_id, status, started_at, completed_at, created_at)
    SELECT job_id, device_id, patch_id, status, at, CASE WHEN status = 'running' THEN NULL ELSE at END, at FROM attempts
  `);
  await query(sql`
    INSERT INTO device_commands (device_id, type, payload, status, submitted_org_id, created_at, completed_at, result)
    SELECT q.device_id, 'install_patches', jsonb_build_object('patchIds', jsonb_build_array(q.patch_id::text)), q.status,
      q.org_id, q.at, q.at + interval '1 minute',
      jsonb_build_object('status', q.status, 'stdout', CASE (q.h / 100) % 3
        WHEN 0 THEN jsonb_build_object('results', jsonb_build_array(jsonb_build_object('id', q.patch_id::text, 'status', 'failed')))
        WHEN 1 THEN to_jsonb(jsonb_build_object('results', jsonb_build_array(jsonb_build_object('id', q.patch_id::text, 'status', 'failed')))::text)
        ELSE to_jsonb('install failed: exit code 1'::text) END)
    FROM (
      SELECT dp.device_id, dp.org_id, dp.patch_id, ${pairHash} AS h,
        CASE WHEN ${pairHash} % 2 = 0 THEN 'failed' ELSE 'completed' END AS status,
        (now() AT TIME ZONE 'UTC') - make_interval(days => (${pairHash} % 29)::int, hours => (${pairHash} % 23)::int) AS at
      FROM device_patches dp WHERE dp.status = 'pending' AND dp.org_id IN ${orgs}
    ) q WHERE q.h % 100 = 1
  `);
  await query(sql`
    INSERT INTO device_workloads (device_id, org_id, runtime, kind, workload_id, name, state, image_repository, image_tag, upstream_status)
    SELECT d.id, d.org_id, 'docker', 'container', 'bench-' || d.id || '-' || k, 'bench-' || k, 'running',
      'library/bench-' || k, 'latest', (ARRAY['behind', 'current', 'pending'])[((abs(hashtext(d.id::text)::bigint) + k) % 3)::int + 1]
    FROM devices d CROSS JOIN generate_series(1, 3) k
    WHERE d.org_id IN ${orgs} AND abs(hashtext(d.id::text)::bigint) % 10 = 0
  `);

  const counts = requireFirst(await query<Record<string, string>>(sql`
    SELECT
      (SELECT count(*) FROM patches WHERE external_id LIKE ${`${TAG}:%`})::text AS patches,
      (SELECT count(*) FROM device_patches WHERE org_id IN ${orgs})::text AS device_patches,
      (SELECT count(*) FROM patch_approvals WHERE partner_id = ${partnerId}::uuid)::text AS approvals,
      (SELECT count(*) FROM patch_job_results r JOIN patch_jobs j ON j.id = r.job_id WHERE j.org_id IN ${orgs})::text AS job_results,
      (SELECT count(*) FROM device_commands WHERE submitted_org_id IN ${orgs} AND type = 'install_patches')::text AS commands,
      (SELECT count(*) FROM device_workloads WHERE org_id IN ${orgs})::text AS workloads
  `));
  console.log(`[${TAG}] seeded patch fixture: ${counts.patches} patches, ${counts.device_patches} device_patches, `
    + `${counts.approvals} approvals (ring ${ring.id}), ${counts.job_results} job results, ${counts.commands} install commands, `
    + `${counts.workloads} workloads`);
  return ring.id;
}

/** The security fixture (#13852 W6b): one report per device, and an active recovery key on every third. */
export async function seedSecurityFixtures(fleet: Fleet): Promise<void> {
  const orgs = sql`(SELECT id FROM organizations WHERE partner_id = ${fleet.partnerId}::uuid)`;
  const hash = sql`abs(hashtext(d.id::text)::bigint)`;
  await query(sql`
    INSERT INTO security_status (device_id, org_id, provider, real_time_protection, threat_count, last_scan, firewall_enabled,
      encryption_status, encryption_details, local_admin_summary, password_policy_summary)
    SELECT d.id, d.org_id, (ARRAY['windows_defender', 'sophos', 'crowdstrike', 'other'])[(${hash} % 4)::int + 1]::security_provider,
      ${hash} % 5 <> 0, (${hash} % 7 / 4)::int, now() AT TIME ZONE 'UTC' - (${hash} % 1000) * interval '1 hour', ${hash} % 6 <> 0,
      (ARRAY['encrypted', 'partial', 'unencrypted'])[(${hash} % 3)::int + 1],
      '{"source": "lsblk", "volumes": [{"mount": "/", "method": "none", "protected": false}, {"mount": "/home", "method": "luks", "protected": true}]}'::jsonb,
      jsonb_build_object('accounts', '[{"username": "admin"}, {"username": "operator"}]'::jsonb, 'localAccountCount', ${hash} % 9),
      jsonb_build_object('minLength', 8 + ${hash} % 8, 'complexityEnabled', true, 'maxAgeDays', 60, 'lockoutThreshold', 5, 'historyCount', 5)
    FROM devices d WHERE d.org_id IN ${orgs}`);
  await query(sql`
    INSERT INTO device_recovery_keys (device_id, org_id, key_type, volume_mount, encrypted_key, key_fingerprint, status)
    SELECT d.id, d.org_id, 'luks', '/home', 'benchmark', md5(d.id::text), 'active'
    FROM devices d WHERE d.org_id IN ${orgs} AND ${hash} % 3 = 0`);
  await query(sql`ANALYZE security_status`);
  await query(sql`ANALYZE device_recovery_keys`);
}

/**
 * VM host link groups (#14585): every device of the ten large organizations is
 * a host or one of its four guests. The hosts are the first by name, the
 * list's default order, so its first page of 200 holds nothing but hosts.
 */
export async function seedLinkGroupFixtures(fleet: Fleet): Promise<void> {
  for (const orgId of fleet.largeOrgIds) {
    await withSystemDbAccessContext(async () => {
      await db.execute(sql`
        INSERT INTO device_link_groups (org_id, kind, name)
        SELECT ${orgId}::uuid, 'vm_host', ${TAG} || '-' || g
        FROM generate_series(0, (SELECT count(*) / ${GUESTS_PER_VM_HOST + 1} FROM devices WHERE org_id = ${orgId}) - 1) g
      `);
      await db.execute(sql`
        WITH ranked AS (
          SELECT id, row_number() OVER (ORDER BY hostname COLLATE public.natural_sort, id) - 1 AS n,
            count(*) OVER () / ${GUESTS_PER_VM_HOST + 1} AS hosts
          FROM devices WHERE org_id = ${orgId}
        ), placed AS (
          SELECT id, CASE WHEN n < hosts THEN 'host' ELSE 'guest' END AS role,
            CASE WHEN n < hosts THEN n ELSE (n - hosts) / ${GUESTS_PER_VM_HOST} END AS g
          FROM ranked
        )
        UPDATE devices d SET link_group_id = lg.id, link_group_role = placed.role
        FROM placed JOIN device_link_groups lg ON lg.org_id = ${orgId} AND lg.name = ${TAG} || '-' || placed.g
        WHERE d.id = placed.id
      `);
    }, `${TAG}.seedLinkGroups`);
  }
  await query(sql`ANALYZE devices`);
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
  // `patches` is a global table: the partner cascade does not reach it. Its approvals,
  // device_patches and job results went with the partner and its orgs.
  await query(sql`DELETE FROM patches WHERE external_id LIKE ${`${TAG}:%`}`);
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
  const hostPage = base({ pageSize: 200 });
  const hosts = (await run(partner, hostPage) as { data: Array<{ vmGuestTotal?: number | null }> }).data
    .filter((r) => r.vmGuestTotal === GUESTS_PER_VM_HOST).length;
  if (hosts !== 200) throw new Error(`the page of 200 should hold 200 VM hosts with their guests counted, got ${hosts}`);
  const vmHosts = await measure(() => run(partner, hostPage));
  rows.push(row('all orgs, page 1, size 200, all VM hosts', vmHosts, `p95 <= ${T.latencyP95MsMax.vmHostsFirstPage200} ms`));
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
  const ringId = fleet.ringId;
  if (!ringId) throw new Error('patch fixture not seeded: ringId missing');
  // A case that hits the list query timeout is a miss, not a crash: p95 null, row says timeout.
  const timedCase = async (name: string, budgetMs: number, work: () => Promise<unknown>): Promise<number | null> => {
    try {
      const m = await measure(work);
      rows.push(row(name, m, `p95 <= ${budgetMs} ms`));
      return p95(m);
    } catch (error) {
      if (error instanceof DeviceListQueryError && error.errorCode === 'LIST_QUERY_TIMEOUT') {
        rows.push({ name, p50: 0, p95: 0, max: 0, statements: null, bytes: 0, target: `timeout (p95 <= ${budgetMs} ms)` });
        return null;
      }
      throw error;
    }
  };
  const patchInclude = [{ name: 'patch', args: {} }];
  const patchSorted = await timedCase('patch projection, attention sort, page 1', T.latencyP95MsMax.patchProjectionSorted,
    () => run(partner, base({ include: patchInclude, sort: { key: 'patch.attention', dir: 'desc' } } as Partial<Input>)));
  const patchFailed = await timedCase('patch.failed > 0 with the count', T.latencyP95MsMax.patchFailedFilterWithCount,
    () => run(partner, base({ include: patchInclude, filter: { operator: 'AND', conditions: [
      { field: 'patch.failed', operator: 'greaterThan', value: 0 }] } } as unknown as Partial<Input>)));
  const patchRing = await timedCase('site-restricted org user, ring, compliant = false', T.latencyP95MsMax.patchRingSiteRestricted,
    () => run(siteUser, base({ include: [{ name: 'patch', args: { ringId } }], filter: { operator: 'AND', conditions: [
      { field: 'patch.compliant', operator: 'equals', value: false }] } } as unknown as Partial<Input>)));
  const securityInclude = [{ name: 'securityStatus' }];
  const securitySorted = await timedCase('securityStatus projection, status sort, page 1', T.latencyP95MsMax.securityStatusSorted,
    () => run(partner, base({ include: securityInclude, sort: { key: 'securityStatus.status', dir: 'desc' } } as Partial<Input>)));
  const securityPassword = await timedCase('securityStatus.passwordPolicyCompliant = false with the count', T.latencyP95MsMax.securityPasswordFilterWithCount,
    () => run(partner, base({ include: securityInclude, filter: { operator: 'AND', conditions: [
      { field: 'securityStatus.passwordPolicyCompliant', operator: 'equals', value: false }] } } as unknown as Partial<Input>)));
  rows.push({ name: 'response size, page of 50', p50: 0, p95: 0, max: 0, statements: null, bytes: firstPage.bytes,
    target: `bytes <= ${T.responseBytesMax}` });

  const oneOrg = await countStatements(() => run(partner, base({ filter: SOFTWARE_FILTER, scope: { orgIds: [fleet.largeOrgId] } })));
  const allOrgs = await countStatements(() => run(partner, base({ filter: SOFTWARE_FILTER })));
  rows.push({ name: 'statement count, 1 org vs all orgs', p50: 0, p95: 0, max: 0,
    statements: allOrgs, bytes: 0, target: `equal (1 org = ${oneOrg ?? 'n/a'})` });

  const sortP95Ms: Record<string, number | null> = {};
  for (const key of DEVICE_LIST_CLASS_SORT_KEYS.agent) {
    const m = await measure(() => run(partner, base({ sort: { key, dir: 'asc' } })));
    sortP95Ms[key] = p95(m);
    rows.push(row(`sort ${key} asc`, m, `p95 <= ${T.sortP95MsMax} ms`));
  }
  return {
    rows,
    results: {
      latencyP95Ms: {
        allOrgsFirstPage: p95(firstPage), allOrgsLastPage: p95(last), vmHostsFirstPage200: p95(vmHosts), filterSoftware: p95(software),
        filterSiteRestricted: p95(restricted), filterCustom: p95(custom), countOnly: p95(countOnly),
        search: p95(search), concurrentFilter: p95(concurrent), softwareProjection: p95(projection),
        patchProjectionSorted: patchSorted, patchFailedFilterWithCount: patchFailed, patchRingSiteRestricted: patchRing,
        securityStatusSorted: securitySorted, securityPasswordFilterWithCount: securityPassword,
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
    console.log(`[${TAG}] seeding 300 orgs, 10000 devices, ${10_000 * SOFTWARE_PER_DEVICE} inventory rows, ${10_000 * PATCHES_PER_DEVICE} device_patches rows`);
    const fleet = await seedDeviceListFixture(runPartnerId);
    await seedLinkGroupFixtures(fleet);
    fleet.ringId = await seedPatchFixtures(fleet);
    await seedSecurityFixtures(fleet);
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
