#!/usr/bin/env tsx
/**
 * Partner group evaluation capacity benchmark (#10521 W2b). NOT run in CI.
 * Writes 9,960 devices and 1,195,200 software rows. Requires an isolated DB
 * and Redis on production-class infrastructure (the 1-vCPU managed DB class),
 * with no other Breeze workers. Never point it at a customer fleet.
 *
 * Acceptance is fixed BEFORE the run in ./partner-group-eval-benchmark.lib.ts:
 * cold <=60s/0 failed orgs; steady <=30s/0 writes; filter p95 <=250ms,
 * large org <=400ms; churn <=900s/job p95 <=200ms/0 failures/0 deadlocks;
 * sweep <=600s; foreground probe p95 <=50ms. --skip-churn is diagnostic only
 * and deliberately cannot produce a passing acceptance report.
 *
 * PARTNER_GROUP_BENCHMARK_CONFIRM=1 pnpm --filter @breeze/api partner-group-eval:benchmark
 * Options: --keep-data, --cleanup (only tagged fixtures), --skip-churn,
 * --org-groups=10,50,200.
 * Use --cleanup before repeating a --keep-data run. The driver never starts
 * the partner evaluation worker: it drains injected jobs in memory, serially.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, closeDb, withDbAccessContext, withSystemDbAccessContext } from '../src/db';
import {
  createDeviceGroupReevaluationWorker, getDeviceGroupReevaluationQueue,
  scheduleDeviceGroupReevaluation, shutdownDeviceGroupJobs,
} from '../src/jobs/deviceGroupJobs';
import {
  processPartnerGroupEvaluation, runPartnerGroupSweep,
  type PartnerGroupEvaluationJobData,
} from '../src/jobs/partnerGroupEvaluationJobs';
import { processOrgGroupEvaluation } from '../src/jobs/orgGroupEvaluationJobs';
import {
  getPeripheralPolicyDistributionQueue, shutdownPeripheralJobs,
} from '../src/jobs/peripheralJobs';
import { closeRedis } from '../src/services/redis';
import { extractFieldsFromFilter, type FilterCondition, type FilterConditionGroup } from '../src/services/filterEngine';
import type { AuthContext } from '../src/middleware/auth';
import { SOFTWARE_GROUP_FILTER_FIELDS } from '../src/services/softwareGroupFilterFields';
import { cascadeDeletePartner } from '../src/services/tenantCascade';
import type { PartnerGroupOrgResult } from '../src/services/partnerGroupEvaluation';
import { pgErrorCode } from '../src/utils/pgErrors';
import {
  evaluateBenchmarkResult, formatReport, parseBenchmarkArgs, percentile,
  type PartnerGroupBenchmarkOptions, type PartnerGroupBenchmarkResult,
} from './partner-group-eval-benchmark.lib';

const TAG = 'partner-group-eval-benchmark';
const TARGET_NAMES = ['PowerChute Business Edition Agent', ...Array.from({ length: 9 }, (_, i) => `Benchmark Target ${i + 1}`)];
const probeId = randomUUID();
const probeMs: number[] = [];
type Fleet = { partnerId: string; largeOrgId: string; groupIds: string[] };

async function query<T extends Record<string, unknown>>(statement: SQL) {
  return withSystemDbAccessContext(async () => [...await db.execute<T>(statement)], TAG);
}
function requireFirst<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('benchmark query unexpectedly returned no rows');
  return row;
}
function head(groupId: string): PartnerGroupEvaluationJobData {
  return { type: 'partner-group-evaluation', groupId, revision: null, afterOrgId: null,
    failedOrgs: 0, evaluatedOrgs: 0, reason: TAG, queuedAt: new Date().toISOString() };
}

async function seed(partnerId: string): Promise<Fleet> {
  await query(sql`
    INSERT INTO partners (id, name, slug, status, settings)
    VALUES (${partnerId}, ${TAG}, ${`${TAG}-${partnerId}`}, 'active', jsonb_build_object('benchmark', ${TAG}::text))
  `);
  // Set-based org/site/device/software generation; each device-writing
  // transaction touches ONE org, preserving the export advisory-lock order.
  await query(sql`
    INSERT INTO organizations (partner_id, name, slug, type, status, settings, currency_code)
    SELECT ${partnerId}::uuid, ${TAG} || '-org-' || n, 'benchmark-org-' || n, 'customer', 'active',
      jsonb_build_object('benchmark', ${TAG}::text, 'ordinal', n), 'USD'
    FROM generate_series(0, 199) n
  `);
  const orgs = await query<{ id: string; ordinal: number }>(sql`
    SELECT id, (settings->>'ordinal')::integer AS ordinal FROM organizations
    WHERE partner_id = ${partnerId} ORDER BY id
  `);
  let largeOrgId: string | undefined;
  for (const org of orgs) {
    if (org.ordinal === 199) largeOrgId = org.id;
    await withSystemDbAccessContext(async () => {
      const site = requireFirst([...await db.execute<{ id: string }>(sql`
        INSERT INTO sites (org_id, name) VALUES (${org.id}, ${TAG}) RETURNING id
      `)]);
      await db.execute(sql`
        INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version,
          architecture, agent_version, is_ephemeral)
        SELECT ${org.id}::uuid, ${site.id}::uuid, gen_random_uuid()::text,
          'benchmark-device-' || n, 'linux', '1', 'amd64', '1', false
        FROM generate_series(0, ${org.ordinal === 199 ? 1999 : 39}) n
      `);
      await db.execute(sql`
        INSERT INTO software_inventory (device_id, org_id, name, version, vendor)
        SELECT d.id, d.org_id, 'Benchmark Common Software ' || n, '1', ${TAG}
        FROM devices d CROSS JOIN generate_series(1, 119) n WHERE d.org_id = ${org.id}
      `);
      await db.execute(sql`
        INSERT INTO software_inventory (device_id, org_id, name, version, vendor)
        SELECT id, org_id, (ARRAY[${sql.join(TARGET_NAMES.map(name => sql`${name}`), sql`, `)}]::text[])
          [(substring(hostname from '[0-9]+$')::integer % 10) + 1], '1', ${TAG}
        FROM devices WHERE org_id = ${org.id}
      `);
    }, `${TAG}.seedOrg`);
  }
  if (!largeOrgId) throw new Error('large benchmark org missing');
  const groupIds: string[] = [];
  for (const [index, name] of TARGET_NAMES.entries()) {
    const filter = { operator: 'AND', conditions: [{ field: 'software.installed', operator: 'equals', value: name }] };
    const group = requireFirst(await query<{ id: string }>(sql`
      INSERT INTO device_groups (partner_id, org_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${partnerId}, NULL, ${`${TAG}-group-${index}`}, 'dynamic', ${JSON.stringify(filter)}::jsonb,
        ARRAY['software.installed']::text[]) RETURNING id
    `));
    groupIds.push(group.id);
  }
  return { partnerId, largeOrgId, groupIds };
}

async function evaluateJobs(pending: PartnerGroupEvaluationJobData[]): Promise<PartnerGroupOrgResult[]> {
  const results: PartnerGroupOrgResult[] = [];
  const enqueue = async (data: PartnerGroupEvaluationJobData) => { pending.push(data); };
  let pages = 0;
  while (pending.length > 0) {
    const data = pending.shift();
    if (!data) break;
    if (++pages > 10_000) throw new Error('benchmark job drain exceeded 10,000 pages');
    const result = await processPartnerGroupEvaluation(data, { enqueue });
    if (result.status === 'gone' || result.status === 'superseded') {
      throw new Error(`unexpected benchmark group state: ${result.status}`);
    }
    results.push(...result.orgResults);
  }
  return results;
}
function assertEvaluated(results: PartnerGroupOrgResult[], expected: number): void {
  if (results.length !== expected || results.some(result => !result.ok || result.status !== 'evaluated')) {
    throw new Error(`benchmark expected ${expected} successful org evaluations; got ${results.length}, failures=${results.filter(r => !r.ok).length}`);
  }
}

/** One query at a time, on its own context/connection, sampled every 250ms. */
async function withProbe<T>(work: () => Promise<T>): Promise<T> {
  let stop = false;
  let probeError: unknown;
  const probing = (async () => {
    while (!stop) {
      const started = performance.now();
      // An unrelated indexed lookup (absent id) never takes a fleet row lock.
      await query(sql`SELECT id FROM devices WHERE id = ${probeId}`);
      probeMs.push(performance.now() - started);
      await sleep(Math.max(0, 250 - (performance.now() - started)));
    }
  })().catch(error => { probeError = error; });
  try { return await work(); }
  finally {
    stop = true;
    await probing;
    if (probeError) throw probeError;
  }
}
async function deadlocks(): Promise<number> {
  const row = requireFirst(await query<{ deadlocks: string }>(sql`
    SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()
  `));
  return Number(row.deadlocks);
}

type ChurnDevice = { id: string; orgId: string };

async function readFleetDevices(fleet: Fleet): Promise<ChurnDevice[]> {
  const deviceRows = await query<{ id: string; orgId: string }>(sql`
    SELECT d.id, d.org_id AS "orgId" FROM devices d JOIN organizations o ON o.id = d.org_id
    WHERE o.partner_id = ${fleet.partnerId} ORDER BY d.org_id, d.id
  `);
  if (deviceRows.length !== 9960) throw new Error(`expected 9960 devices, got ${deviceRows.length}`);
  return deviceRows;
}

function rotateSoftware(orgId: string) {
  return query(sql`
    UPDATE software_inventory s SET name = names.next
    FROM (VALUES ${sql.join(TARGET_NAMES.map((name, i) => sql`(${name}, ${TARGET_NAMES[(i + 1) % TARGET_NAMES.length] ?? TARGET_NAMES[0]})`), sql`, `)}) names(previous, next)
    WHERE s.org_id = ${orgId} AND s.vendor = ${TAG} AND s.name = names.previous
  `);
}

async function runChurnJobs(
  deviceRows: ChurnDevice[],
  changedFields: readonly string[],
  compete?: (isRunning: () => boolean) => Promise<void>,
  startOnActive = false,
) {
  const queue = getDeviceGroupReevaluationQueue();
  const beforeDeadlocks = await deadlocks();
  const started = performance.now();
  const failures = new Set<string>();
  const finished = new Set<string>();
  const completedJobs = new Map<string, { processingMs: number; queuedAtMs: number }>();
  let deadlockAttempts = 0;
  let workerError: unknown;
  const worker = createDeviceGroupReevaluationWorker();
  worker.on('completed', job => {
    finished.add(job.data.deviceId);
    if (job.finishedOn === undefined || job.processedOn === undefined) {
      workerError = new Error('completed job has no timing metadata');
    } else {
      completedJobs.set(job.data.deviceId, {
        processingMs: job.finishedOn - job.processedOn, queuedAtMs: job.timestamp,
      });
    }
  });
  // Failed events include retry attempts; a recovered 40P01 still fails the
  // benchmark, even if BullMQ eventually marks that job completed.
  worker.on('failed', (job, error) => {
    if (!job) { workerError = error; return; }
    failures.add(job.data.deviceId);
    if (pgErrorCode(error) === '40P01' || /40P01|deadlock detected/i.test(error.message)) deadlockAttempts += 1;
    if (job.attemptsMade >= (job.opts.attempts ?? 1)) finished.add(job.data.deviceId);
  });
  worker.on('error', error => { workerError = error; });
  let stop = false;
  let concurrentError: unknown;
  let competing = Promise.resolve();
  const startCompeting = () => {
    if (!stop && compete) competing = compete(() => !stop && (!startOnActive || finished.size < deviceRows.length))
      .catch(error => { concurrentError = error; });
  };
  if (startOnActive) worker.once('active', startCompeting);
  else startCompeting();
  try {
    for (let offset = 0; offset < deviceRows.length; offset += 100) {
      await Promise.all(deviceRows.slice(offset, offset + 100).map(device => scheduleDeviceGroupReevaluation({
        deviceId: device.id, orgId: device.orgId, eventType: 'device.updated',
        changedFields: [...changedFields], reason: TAG,
      })));
    }
    while (finished.size < deviceRows.length) {
      if (workerError) throw workerError;
      if (concurrentError) throw concurrentError;
      if (performance.now() - started > 1_800_000) throw new Error('churn did not drain within 30 minutes');
      await sleep(250);
    }
    const drainSeconds = (performance.now() - started) / 1000;
    stop = true;
    await competing;
    if (workerError) throw workerError;
    if (concurrentError) throw concurrentError;
    const afterDeadlocks = await deadlocks();
    return {
      drainSeconds, completedJobs, failedJobs: failures.size, deadlockAttempts,
      databaseDeadlocks: afterDeadlocks - beforeDeadlocks,
    };
  } finally {
    stop = true;
    await worker.close();
    await competing;
    // Retained jobs belong to this fixture only; never obliterate a queue.
    for (const device of deviceRows) {
      const job = await queue.getJob(`group-reeval-${device.id}`);
      if (job) await job.remove();
    }
  }
}

async function churn(fleet: Fleet, competingWholeGroup: boolean) {
  const deviceRows = await readFleetDevices(fleet);
  // Rotating inventory changes each device's result in two partner groups.
  assertEvaluated(await evaluateJobs(fleet.groupIds.map(head)), 2000);
  for (const orgId of new Set(deviceRows.map(device => device.orgId))) await rotateSoftware(orgId);
  const run = await runChurnJobs(deviceRows, SOFTWARE_GROUP_FILTER_FIELDS,
    competingWholeGroup ? async isRunning => {
      // Finish at least one pass, then repeat until churn drains.
      do {
        for (const groupId of fleet.groupIds) assertEvaluated(await evaluateJobs([head(groupId)]), 200);
      } while (isRunning());
    } : undefined);
  const jobMs = [...run.completedJobs.values()].map(job => job.processingMs);
  console.log(`[${TAG}] churn (${competingWholeGroup ? 'mixed' : 'pure'}) database deadlock delta=${run.databaseDeadlocks}, deadlock attempts=${run.deadlockAttempts}, completed=${jobMs.length}, failed jobs=${run.failedJobs}`);
  return {
    churnDrainSeconds: run.drainSeconds, churnJobP95Ms: jobMs.length ? percentile(jobMs, 95) : null,
    churnFailedJobs: run.failedJobs, churnDeadlocks: Math.max(run.databaseDeadlocks, run.deadlockAttempts),
  };
}

const CUSTOM_FIELD_KEY = 'benchmark_churn';
const ORG_CHURN_FIELDS = [
  ...SOFTWARE_GROUP_FILTER_FIELDS, 'tags', `custom.${CUSTOM_FIELD_KEY}`,
  'osType', 'osVersion', 'osBuild', 'status',
];

function orgGroupFilter(siteId: string, index: number): FilterConditionGroup {
  const variant = Math.floor(index / 6);
  const status: FilterCondition = { field: 'status', operator: 'equals', value: variant % 2 ? 'online' : 'offline' };
  const rules: FilterCondition[][] = [
    // Status also selects the site groups for churn when the site stays fixed.
    [{ field: 'siteId', operator: 'equals', value: siteId }, status],
    [status],
    [{ field: 'osType', operator: 'equals', value: variant % 2 ? 'windows' : 'linux' }],
    [{ field: 'software.installed', operator: 'equals', value: requireFirst(TARGET_NAMES.slice(variant % TARGET_NAMES.length)) }],
    [{ field: 'tags', operator: 'hasAny', value: [TAG] }],
    [{ field: `custom.${CUSTOM_FIELD_KEY}`, operator: 'equals', value: 'churn-a' }],
  ];
  return { operator: 'AND', conditions: requireFirst(rules.slice(index % rules.length)) };
}

async function seedOrgGroups(orgId: string, siteId: string, first: number, end: number): Promise<void> {
  for (let offset = first; offset < end; offset += 100) {
    const rows = [];
    for (let index = offset; index < Math.min(offset + 100, end); index++) {
      const filter = orgGroupFilter(siteId, index);
      const fields = extractFieldsFromFilter(filter).map(field => sql`${field}`);
      rows.push(sql`(${orgId}::uuid, ${`${TAG}-org-group-${index}`}, 'dynamic'::device_group_type,
        ${JSON.stringify(filter)}::jsonb, ARRAY[${sql.join(fields, sql`, `)}]::text[])`);
    }
    await query(sql`
      INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
      VALUES ${sql.join(rows, sql`, `)}
    `);
  }
}

async function sweepOrgGroups(fleet: Fleet): Promise<void> {
  const groups = await query<{ id: string; orgId: string }>(sql`
    SELECT g.id, g.org_id AS "orgId" FROM device_groups g JOIN organizations o ON o.id = g.org_id
    WHERE o.partner_id = ${fleet.partnerId} AND g.type = 'dynamic'
    ORDER BY g.org_id <> ${fleet.largeOrgId}, g.org_id, g.id
  `);
  for (const group of groups) {
    const result = await processOrgGroupEvaluation({ groupId: group.id, reason: 'periodic_sweep' });
    if (result.status !== 'evaluated' || result.orgId !== group.orgId) {
      throw new Error(`benchmark could not evaluate org group ${group.id}: ${result.status}`);
    }
  }
}

async function countOrgGroupMembershipLogs(fleet: Fleet): Promise<number> {
  const row = requireFirst(await query<{ count: string }>(sql`
    SELECT count(*)::text AS count FROM group_membership_log l
    JOIN device_groups g ON g.id = l.group_id JOIN organizations o ON o.id = g.org_id
    WHERE o.partner_id = ${fleet.partnerId}
  `));
  return Number(row.count);
}

async function changeOrgChurnInputs(orgId: string, definitionId: string, round: number): Promise<void> {
  await rotateSoftware(orgId);
  await withSystemDbAccessContext(async () => {
    await db.execute(sql`
      UPDATE devices
      SET tags = ${round % 2 ? sql`ARRAY[${TAG}]::text[]` : sql`ARRAY[]::text[]`},
        os_type = ${round % 2 ? 'windows' : 'linux'}::os_type,
        os_version = ${String(round + 1)}, os_build = ${String(round + 1)}, last_seen_at = now(),
        status = CASE WHEN substring(hostname from '[0-9]+$')::integer % 2 = ${round % 2}
          THEN 'online'::device_status ELSE 'offline'::device_status END
      WHERE org_id = ${orgId}
    `);
    await db.execute(sql`
      INSERT INTO device_custom_field_values (org_id, device_id, definition_id, field_key, value_text)
      SELECT org_id, id, ${definitionId}::uuid, ${CUSTOM_FIELD_KEY}, ${round % 2 ? 'churn-a' : 'churn-b'}
      FROM devices WHERE org_id = ${orgId}
      ON CONFLICT (device_id, definition_id) DO UPDATE SET value_text = EXCLUDED.value_text
    `);
  }, `${TAG}.changeOrgChurnInputs`);
}

async function createDevicesListProbe(fleet: Fleet): Promise<() => Promise<void>> {
  // The list query is inline in the route. Mount its validator and handler in
  // an in-process Hono app with a fixture-scoped request context.
  const { coreRoutes } = await import('../src/routes/devices/core');
  const handlers = coreRoutes.routes.filter(route => route.method === 'GET' && route.path === '/');
  if (handlers.length !== 4) throw new Error('benchmark expects four Devices-list route handlers');
  const [scope, permission, validator, list] = handlers;
  if (!scope || !permission || !validator || !list) throw new Error('Devices-list route missing');
  const { largeOrgId: orgId, partnerId } = fleet;
  const group = requireFirst(await query<{ id: string }>(sql`
    SELECT id FROM device_groups WHERE org_id = ${orgId} AND name = ${`${TAG}-org-group-0`}
  `));
  const auth: AuthContext = {
    principal: { kind: 'system', reason: TAG },
    user: { id: randomUUID(), email: '', name: TAG, isPlatformAdmin: false },
    token: null, scope: 'organization', partnerId, orgId, accessibleOrgIds: [orgId],
    orgCondition: column => eq(column, orgId), canAccessOrg: id => id === orgId,
  };
  const app = new Hono();
  app.use('/devices', (c, next) => {
    c.set('auth', auth);
    return withDbAccessContext({
      scope: 'organization', orgId, accessibleOrgIds: [orgId], currentPartnerId: partnerId,
    }, next);
  });
  app.get('/devices', validator.handler, list.handler);
  // The list API accepts a single group ID through its groupIds parameter.
  const path = `/devices?groupIds=${group.id}&includeTotal=true`;
  return async () => {
    const response = await app.request(path);
    if (!response.ok) throw new Error(`Devices-list benchmark returned HTTP ${response.status}: ${await response.text()}`);
    await response.arrayBuffer();
  };
}

async function measureDevicesList(request: () => Promise<void>, isRunning: () => boolean): Promise<number | null> {
  const samples: number[] = [];
  while (isRunning()) {
    const started = performance.now();
    await request();
    const duration = performance.now() - started;
    samples.push(duration);
    if (isRunning()) await sleep(Math.max(0, 250 - duration));
  }
  return samples.length ? percentile(samples, 95) : null;
}

async function measureOrgGroupQueueLag(
  fleet: Fleet, since: string, completedJobs: Awaited<ReturnType<typeof runChurnJobs>>['completedJobs'],
): Promise<number | null> {
  // Use the timestamp of the last membership-log write for each device, including
  // sweep writes. These timestamps are transaction times and approximate visibility.
  const rows = await query<{ deviceId: string; changedAtMs: number }>(sql`
    SELECT l.device_id AS "deviceId", extract(epoch FROM max(l.created_at)
      AT TIME ZONE current_setting('TimeZone'))::double precision * 1000 AS "changedAtMs"
    FROM group_membership_log l
    JOIN device_groups g ON g.id = l.group_id JOIN organizations o ON o.id = g.org_id
    WHERE o.partner_id = ${fleet.partnerId} AND l.created_at >= ${since}::timestamp
    GROUP BY l.device_id
  `);
  const samples = rows.flatMap(row => {
    const job = completedJobs.get(row.deviceId);
    return job && row.changedAtMs >= job.queuedAtMs ? [row.changedAtMs - job.queuedAtMs] : [];
  });
  return samples.length ? percentile(samples, 95) : null;
}

async function runOrgGroupScenario(fleet: Fleet, options: PartnerGroupBenchmarkOptions) {
  const sites = await query<{ id: string; orgId: string }>(sql`
    SELECT s.id, s.org_id AS "orgId" FROM sites s JOIN organizations o ON o.id = s.org_id
    WHERE o.partner_id = ${fleet.partnerId} ORDER BY s.org_id
  `);
  const largeSite = requireFirst(sites.filter(site => site.orgId === fleet.largeOrgId));
  // Give each smaller org one group so the widened sweep covers the fleet.
  for (const [index, site] of sites.entries()) {
    if (site.orgId !== fleet.largeOrgId) await seedOrgGroups(site.orgId, site.id, index, index + 1);
  }
  const counts = [...new Set(options.orgGroups)].sort((a, b) => a - b);
  const maxCount = Math.max(...counts);
  const jobP95ByCount = new Map<number, number | null>();
  let orgGroupChurnDrainSeconds: number | null = null;
  let orgGroupChurnFailedJobs: number | null = null;
  let orgGroupChurnDeadlocks: number | null = null;
  let orgGroupWidenedSweepSeconds: number | null = null;
  let orgGroupQueueLagP95Ms: number | null = null;
  let orgGroupDevicesListP95Ms: number | null = null;
  if (options.skipChurn) {
    await seedOrgGroups(fleet.largeOrgId, largeSite.id, 0, maxCount);
  } else {
    const definition = requireFirst(await query<{ id: string }>(sql`
      INSERT INTO custom_field_definitions (partner_id, name, field_key, type)
      VALUES (${fleet.partnerId}, 'Benchmark churn', ${CUSTOM_FIELD_KEY}, 'text') RETURNING id
    `));
    const devices = await readFleetDevices(fleet);
    const largeOrgDevices = devices.filter(device => device.orgId === fleet.largeOrgId);
    if (largeOrgDevices.length !== 2000) throw new Error('expected 2000 devices in the large benchmark org');
    const orderedFleet = [...largeOrgDevices, ...devices.filter(device => device.orgId !== fleet.largeOrgId)];
    let seeded = 0;
    orgGroupChurnFailedJobs = 0;
    orgGroupChurnDeadlocks = 0;
    for (const [index, count] of counts.entries()) {
      await seedOrgGroups(fleet.largeOrgId, largeSite.id, seeded, count);
      seeded = count;
      await sweepOrgGroups(fleet);
      const fullFleet = count === maxCount;
      const churnDevices = fullFleet ? orderedFleet : largeOrgDevices;
      const { since } = requireFirst(await query<{ since: string }>(sql`SELECT clock_timestamp()::timestamp::text AS since`));
      for (const orgId of new Set(churnDevices.map(device => device.orgId))) {
        await changeOrgChurnInputs(orgId, definition.id, index + 1);
      }
      const probe = fullFleet ? await createDevicesListProbe(fleet) : undefined;
      const run = await runChurnJobs(churnDevices, ORG_CHURN_FIELDS, probe ? async isRunning => {
        const started = performance.now();
        // Wait for both measurements so cleanup cannot race a still-running sweep or request.
        const [sweep, list] = await Promise.allSettled([
          sweepOrgGroups(fleet).then(() => (performance.now() - started) / 1000),
          measureDevicesList(probe, isRunning),
        ]);
        if (sweep.status === 'rejected') throw sweep.reason;
        if (list.status === 'rejected') throw list.reason;
        orgGroupWidenedSweepSeconds = sweep.value;
        orgGroupDevicesListP95Ms = list.value;
      } : undefined, true);
      const jobMs = largeOrgDevices.flatMap(device => {
        const job = run.completedJobs.get(device.id);
        return job ? [job.processingMs] : [];
      });
      const jobP95 = jobMs.length ? percentile(jobMs, 95) : null;
      jobP95ByCount.set(count, jobP95);
      console.log(`[${TAG}] org groups K=${count}: job p95=${jobP95 ?? 'not measured'} ms`);
      orgGroupChurnFailedJobs += run.failedJobs;
      orgGroupChurnDeadlocks += Math.max(run.databaseDeadlocks, run.deadlockAttempts);
      if (fullFleet) {
        orgGroupChurnDrainSeconds = run.drainSeconds;
        orgGroupQueueLagP95Ms = await measureOrgGroupQueueLag(fleet, since, run.completedJobs);
      }
    }
  }
  await sweepOrgGroups(fleet);
  const before = await countOrgGroupMembershipLogs(fleet);
  await sweepOrgGroups(fleet);
  return {
    orgGroupChurnJobP95MsK10: jobP95ByCount.get(10) ?? null,
    orgGroupChurnJobP95MsK50: jobP95ByCount.get(50) ?? null,
    orgGroupChurnJobP95MsK200: jobP95ByCount.get(200) ?? null,
    orgGroupChurnDrainSeconds, orgGroupChurnFailedJobs, orgGroupChurnDeadlocks,
    orgGroupSteadyStateMembershipWrites: await countOrgGroupMembershipLogs(fleet) - before,
    orgGroupWidenedSweepSeconds, orgGroupQueueLagP95Ms, orgGroupDevicesListP95Ms,
  };
}

async function cleanup(partnerId?: string): Promise<void> {
  const partners = await query<{ id: string }>(sql`
    SELECT id FROM partners WHERE settings->>'benchmark' = ${TAG}
      ${partnerId ? sql`AND id = ${partnerId}` : sql``} ORDER BY id
  `);
  for (const partner of partners) {
    const devices = await query<{ id: string }>(sql`
      SELECT d.id FROM devices d JOIN organizations o ON o.id = d.org_id WHERE o.partner_id = ${partner.id}
    `);
    const queues = [getDeviceGroupReevaluationQueue(), getPeripheralPolicyDistributionQueue()];
    for (const queue of queues) {
      if ((await queue.getWorkers()).length) throw new Error('stop external workers before benchmark cleanup');
    }
    for (let offset = 0; offset < devices.length; offset += 100) {
      await Promise.all(devices.slice(offset, offset + 100).map(async device => {
        const reeval = await getDeviceGroupReevaluationQueue().getJob(`group-reeval-${device.id}`);
        if (reeval) await reeval.remove();
        const peripheral = await getPeripheralPolicyDistributionQueue().getJob(`policy-reconciliation-${device.id}`);
        if (peripheral) await peripheral.remove();
      }));
    }
    // This helper owns its contexts: NEVER wrap the cross-org cascade in one.
    await cascadeDeletePartner(partner.id, '00000000-0000-0000-0000-000000000000');
  }
}

async function main(): Promise<void> {
  const options = parseBenchmarkArgs(process.argv.slice(2));
  if (process.env.PARTNER_GROUP_BENCHMARK_CONFIRM !== '1') {
    throw new Error('PARTNER_GROUP_BENCHMARK_CONFIRM=1 is required: this writes a large synthetic fleet');
  }
  if (options.cleanup) { await cleanup(); return; }
  for (const queue of [getDeviceGroupReevaluationQueue(), getPeripheralPolicyDistributionQueue()]) {
    if ((await queue.getWorkers()).length) throw new Error('benchmark requires isolated Redis with no other workers');
    const counts = await queue.getJobCounts('wait', 'active', 'delayed', 'paused');
    if (Object.values(counts).some(count => count > 0)) throw new Error('benchmark requires empty work queues');
  }
  const groups = await query(sql`SELECT id FROM device_groups WHERE type = 'dynamic' AND filter_conditions IS NOT NULL LIMIT 1`);
  if (groups.length) throw new Error('benchmark requires an isolated DB without existing dynamic groups; use --cleanup for retained fixtures');
  const runPartnerId = randomUUID();
  let fleet: Fleet | undefined;
  try {
    console.log(`[${TAG}] seeding 200 orgs, 9960 devices, 1195200 inventory rows`);
    fleet = await seed(runPartnerId);
    const groupId = fleet.groupIds[0];
    if (!groupId) throw new Error('benchmark group missing');
    const coldStarted = performance.now();
    const cold = await withProbe(() => evaluateJobs([head(groupId)]));
    const coldEvalSeconds = (performance.now() - coldStarted) / 1000;
    if (cold.length !== 200) throw new Error(`cold evaluation covered ${cold.length} orgs, expected 200`);
    // Every 10th device carries the group-0 target: 199 × 4 + 200 = 996 members.
    const coldAdded = cold.reduce((count, org) => count + org.added, 0);
    console.log(`[${TAG}] cold evaluation materialized ${coldAdded} memberships`);
    if (coldAdded !== 996) throw new Error(`cold evaluation added ${coldAdded} memberships, expected 996`);
    const steadyStarted = performance.now();
    const steady = await evaluateJobs([head(groupId)]);
    const steadyStateSeconds = (performance.now() - steadyStarted) / 1000;
    assertEvaluated(steady, 200);
    const large = cold.find(result => result.orgId === fleet?.largeOrgId);
    if (!large) throw new Error('large-org measurement missing');
    const churnResult = options.skipChurn
      ? { churnDrainSeconds: null, churnJobP95Ms: null, churnFailedJobs: null, churnDeadlocks: null }
      : await (async () => {
        const pure = await churn(fleet, false);
        const mixed = await churn(fleet, true);
        console.log(`[${TAG}] mixed churn: drain=${mixed.churnDrainSeconds.toFixed(1)}s jobP95=${mixed.churnJobP95Ms}ms failed=${mixed.churnFailedJobs} deadlocks=${mixed.churnDeadlocks}`);
        return { ...pure,
          churnFailedJobs: pure.churnFailedJobs + mixed.churnFailedJobs,
          churnDeadlocks: pure.churnDeadlocks + mixed.churnDeadlocks };
      })();
    const sweepStarted = performance.now();
    await withProbe(async () => {
      const pending: PartnerGroupEvaluationJobData[] = [];
      const counts = await runPartnerGroupSweep({ random: () => 0,
        enqueue: async data => { pending.push(data); } });
      if (counts.partnerGroups !== 10 || counts.orgGroups !== 0) throw new Error('unexpected sweep fixture size');
      assertEvaluated(await evaluateJobs(pending), 2000);
    });
    const sweepSeconds = (performance.now() - sweepStarted) / 1000;
    const orgGroupResult = await runOrgGroupScenario(fleet, options);
    const result: PartnerGroupBenchmarkResult = {
      coldEvalSeconds, coldFailedOrgs: cold.filter(result => !result.ok).length,
      steadyStateSeconds, steadyStateMembershipWrites: steady.reduce((count, org) => count + org.added + org.removed, 0),
      perOrgFilterP95Ms: percentile(cold.map(org => org.filterMs), 95), largeOrgFilterMs: large.filterMs,
      ...churnResult, sweepSeconds, probeP95Ms: percentile(probeMs, 95),
      ...orgGroupResult,
    };
    console.log(formatReport(result));
    const verdict = evaluateBenchmarkResult(result);
    if (!verdict.pass) { console.error(verdict.failures.join('\n')); process.exitCode = 1; }
  } finally {
    if (!options.keepData) await cleanup(runPartnerId);
    else console.log(`[${TAG}] retained partner ${runPartnerId}; remove with --cleanup`);
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await shutdownDeviceGroupJobs();
  await shutdownPeripheralJobs();
  await closeRedis();
  await closeDb();
});
