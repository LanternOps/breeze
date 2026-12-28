#!/usr/bin/env tsx
/**
 * Developer probe for per-device group re-evaluation jobs (#13870). NOT run in
 * CI and not an acceptance benchmark (that is partner-group-eval:benchmark).
 *
 * Seeds one tagged partner with one organization, PROBE_DEVICES devices and
 * PROBE_GROUPS dynamic groups over status, siteId+status, osType, osVersion and
 * tags. For each concurrency in PROBE_C it changes all four fields on every
 * device, queues one re-evaluation job per device and drains the queue with a
 * BullMQ worker that runs `runDeviceGroupReevaluationJob`, as the real worker
 * does. A sampler on its own connection reads pg_stat_activity every 10 ms
 * and averages how many backends sit in each state:
 *   wait_export_org_lock     waiting on the organization's partner-export lock
 *   wait_device_reeval_lock  waiting on the per-device re-evaluation lock
 *   wait_other_lock:<event>  waiting on any other lock
 *   running                  executing SQL
 *   idle_in_transaction      inside a transaction, waiting on the client
 * The fixture is removed with cascadeDeletePartner when the run ends.
 *
 * Point it at a throwaway database only (`pnpm test-stack up`):
 *   GROUP_REEVAL_PROBE_CONFIRM=1 PROBE_GROUPS=50 PROBE_DEVICES=300 PROBE_C=1,4 \
 *     DATABASE_URL=... REDIS_URL=... npx tsx scripts/group-reeval-lock-probe.ts
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import postgres from 'postgres';
import { Worker } from 'bullmq';
import { sql, type SQL } from 'drizzle-orm';
import { db, closeDb, withSystemDbAccessContext } from '../src/db';
import {
  DEVICE_GROUP_REEVALUATION_DELAY_MS, DEVICE_GROUP_REEVALUATION_QUEUE, deviceGroupReevaluationJobId,
  getDeviceGroupReevaluationQueue, runDeviceGroupReevaluationJob, scheduleDeviceGroupReevaluation, shutdownDeviceGroupJobs,
} from '../src/jobs/deviceGroupJobs';
import { processOrgGroupEvaluation } from '../src/jobs/orgGroupEvaluationJobs';
import { getPeripheralPolicyDistributionQueue, shutdownPeripheralJobs } from '../src/jobs/peripheralJobs';
import { closeRedis, getBullMQConnection } from '../src/services/redis';
import { cascadeDeletePartner } from '../src/services/tenantCascade';
import { extractFieldsFromFilter, type FilterConditionGroup } from '../src/services/filterEngine';

const TAG = 'group-reeval-lock-probe';
const SYSTEM_ACTOR = '00000000-0000-0000-0000-000000000000';
const CHANGED_FIELDS = ['tags', 'osType', 'osVersion', 'status'];

function positiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

const query = <T extends Record<string, unknown>>(statement: SQL) =>
  withSystemDbAccessContext(async () => [...await db.execute<T>(statement)] as T[]);

function filterFor(siteId: string, i: number): FilterConditionGroup {
  const flip = Math.floor(i / 5) % 2;
  const status = { field: 'status', operator: 'equals', value: flip ? 'online' : 'offline' };
  const rules = [
    [{ field: 'siteId', operator: 'equals', value: siteId }, status],
    [status],
    [{ field: 'osType', operator: 'equals', value: flip ? 'windows' : 'linux' }],
    [{ field: 'tags', operator: 'hasAny', value: [TAG] }],
    [{ field: 'osVersion', operator: 'equals', value: flip ? '2' : '3' }],
  ];
  return { operator: 'AND', conditions: rules[i % rules.length] } as FilterConditionGroup;
}

/** Every device changes all four fields; the status, osType and tags groups flip every round, the osVersion groups only in the first rounds. */
async function changeEveryDevice(orgId: string, round: number): Promise<void> {
  await query(sql`UPDATE devices SET
    tags = ${round % 2 ? sql`ARRAY[${TAG}]::text[]` : sql`ARRAY[]::text[]`},
    os_type = ${round % 2 ? 'windows' : 'linux'}::os_type, os_version = ${String(round + 1)},
    status = CASE WHEN substring(hostname from '[0-9]+$')::integer % 2 = ${round % 2}
      THEN 'online'::device_status ELSE 'offline'::device_status END
    WHERE org_id = ${orgId}`);
}

function startSampler(url: string) {
  const sampler = postgres(url, { max: 1 });
  const totals: Record<string, number> = {};
  let samples = 0;
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      const rows = await sampler<{ state: string; n: number }[]>`
        SELECT CASE
          WHEN wait_event_type = 'Lock' AND wait_event = 'advisory'
            AND query ILIKE '%export_lock_orgs_exclusive%' THEN 'wait_export_org_lock'
          WHEN wait_event_type = 'Lock' AND wait_event = 'advisory'
            AND query LIKE '%1000401%' THEN 'wait_device_reeval_lock'
          WHEN wait_event_type = 'Lock' THEN 'wait_other_lock:' || wait_event
          WHEN state = 'active' THEN 'running'
          WHEN state = 'idle in transaction' THEN 'idle_in_transaction'
          ELSE 'other' END AS state, count(*)::int AS n
        FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND backend_type = 'client backend' AND state <> 'idle'
        GROUP BY 1`;
      samples++;
      for (const row of rows) totals[row.state] = (totals[row.state] ?? 0) + row.n;
      await sleep(10);
    }
  })();
  return async () => {
    stop = true;
    await loop;
    await sampler.end();
    return { samples, totals };
  };
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] ?? 0;
}

async function drainAtConcurrency(orgId: string, deviceIds: string[], concurrency: number, round: number) {
  await changeEveryDevice(orgId, round);
  const queue = getDeviceGroupReevaluationQueue();
  for (const deviceId of deviceIds) {
    await scheduleDeviceGroupReevaluation({
      deviceId, orgId, eventType: 'device.updated', changedFields: CHANGED_FIELDS, reason: TAG,
    });
  }
  const durations: number[] = [];
  let failed = 0;
  let firstActive = 0;
  let lastDone = 0;
  const worker = new Worker(DEVICE_GROUP_REEVALUATION_QUEUE, async (job) => runDeviceGroupReevaluationJob(job.data),
    { connection: getBullMQConnection(), concurrency, autorun: false });
  worker.on('active', () => { if (!firstActive) firstActive = performance.now(); });
  worker.on('completed', (job) => { durations.push((job.finishedOn ?? 0) - (job.processedOn ?? 0)); lastDone = performance.now(); });
  worker.on('failed', (_job, error) => { failed++; lastDone = performance.now(); console.error(`[${TAG}] job failed:`, error.message); });
  // Jobs carry the re-evaluation delay; sample from when they become runnable.
  await sleep(DEVICE_GROUP_REEVALUATION_DELAY_MS + 200);
  const stopSampler = startSampler(process.env.DATABASE_URL!);
  void worker.run();
  while (durations.length + failed < deviceIds.length) await sleep(50);
  const { samples, totals } = await stopSampler();
  await worker.close();
  for (const deviceId of deviceIds) {
    const job = await queue.getJob(deviceGroupReevaluationJobId(deviceId));
    if (job) await job.remove().catch(() => {});
  }
  const drainSeconds = (lastDone - firstActive) / 1000;
  return {
    concurrency, jobs: durations.length, failed,
    drainSeconds: +drainSeconds.toFixed(2),
    jobsPerSecond: +(durations.length / drainSeconds).toFixed(1),
    jobMsP50: percentile(durations, 50), jobMsP95: percentile(durations, 95),
    meanBackendsByState: Object.fromEntries(Object.entries(totals)
      .sort(([a], [b]) => a.localeCompare(b)).map(([state, n]) => [state, +(n / samples).toFixed(2)])),
    samples,
  };
}

async function main(): Promise<void> {
  if (process.env.GROUP_REEVAL_PROBE_CONFIRM !== '1') {
    throw new Error('Refusing to run: set GROUP_REEVAL_PROBE_CONFIRM=1 and point DATABASE_URL at a throwaway database.');
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const groupCount = positiveInt('PROBE_GROUPS', 50);
  const deviceCount = positiveInt('PROBE_DEVICES', 300);
  const concurrencies = (process.env.PROBE_C ?? '1,4').split(',').map((value) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) throw new Error('PROBE_C must be a comma-separated list of positive integers');
    return n;
  });

  const partnerId = randomUUID();
  await query(sql`INSERT INTO partners (id, name, slug, status, settings)
    VALUES (${partnerId}, ${TAG}, ${`${TAG}-${partnerId}`}, 'active', jsonb_build_object('probe', ${TAG}::text))`);
  try {
    const [org] = await query<{ id: string }>(sql`INSERT INTO organizations (partner_id, name, slug, type, status, settings, currency_code)
      VALUES (${partnerId}, ${TAG}, ${`${TAG}-${partnerId}`}, 'customer', 'active', '{}'::jsonb, 'USD') RETURNING id`);
    if (!org) throw new Error('organization insert returned no row');
    const [site] = await query<{ id: string }>(sql`INSERT INTO sites (org_id, name) VALUES (${org.id}, ${TAG}) RETURNING id`);
    if (!site) throw new Error('site insert returned no row');
    await query(sql`INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, is_ephemeral)
      SELECT ${org.id}::uuid, ${site.id}::uuid, gen_random_uuid()::text, 'probe-device-' || n, 'linux', '1', 'amd64', '1', false
      FROM generate_series(0, ${deviceCount - 1}) n`);
    for (let i = 0; i < groupCount; i++) {
      const filter = filterFor(site.id, i);
      const fields = extractFieldsFromFilter(filter).map((field) => sql`${field}`);
      await query(sql`INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
        VALUES (${org.id}, ${`${TAG}-g${i}`}, 'dynamic', ${JSON.stringify(filter)}::jsonb, ARRAY[${sql.join(fields, sql`, `)}]::text[])`);
    }
    const groups = await query<{ id: string }>(sql`SELECT id FROM device_groups WHERE org_id = ${org.id}`);
    const deviceIds = (await query<{ id: string }>(sql`SELECT id FROM devices WHERE org_id = ${org.id}`)).map((row) => row.id);
    for (const group of groups) await processOrgGroupEvaluation({ groupId: group.id, reason: 'periodic_sweep' });
    console.log(`[${TAG}] one organization, ${deviceIds.length} devices, ${groups.length} dynamic groups`);

    let round = 0;
    for (const concurrency of concurrencies) {
      round++;
      console.log(JSON.stringify(await drainAtConcurrency(org.id, deviceIds, concurrency, round)));
    }
  } finally {
    const remaining = await query<{ id: string }>(sql`SELECT d.id FROM devices d
      JOIN organizations o ON o.id = d.org_id WHERE o.partner_id = ${partnerId}`);
    for (const device of remaining) {
      const job = await getPeripheralPolicyDistributionQueue().getJob(`policy-reconciliation-${device.id}`);
      if (job) await job.remove().catch(() => {});
    }
    await cascadeDeletePartner(partnerId, SYSTEM_ACTOR);
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await shutdownDeviceGroupJobs();
  await shutdownPeripheralJobs();
  await closeRedis();
  await closeDb();
});
