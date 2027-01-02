import './setup';

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { devices, metricRollups } from '../../db/schema';
import { ensureMetricRollupPartitions, runMetricRollupMaintenance } from '../../services/metricRollupMaintenance';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

/**
 * #7531 — every bucket size's retention is enforced by dropping a partition,
 * never by row DELETE.
 *
 * Before #7531 the 300s / 3600s / 86400s buckets shared one monthly partition
 * that was only dropped at the DAILY cutoff (>= 730 days), and 5-minute rows
 * were trimmed with a capped DELETE. A DELETE frees space inside an old month
 * that new writes (which go to the current month) never reuse, so the disk
 * grew ~8 GB/month per 100 agents and was never given back.
 *
 * Now each month is sub-partitioned by bucket size (`_5m`, `_1h`, `_1d`
 * leaves). These tests drive the real maintenance path as `breeze_app` and
 * assert on the catalog: an expired bucket's leaf is GONE (a DROP, which
 * returns its files to the OS), while the leaves holding in-retention hourly
 * and daily rows stay, rows intact. A legacy flat month (the pre-#7531 shape,
 * still present on every existing install) is rewritten into the new shape
 * once its 5-minute rows expire, reclaiming that month's bloat.
 *
 * Months in 2020 are used so no other suite's fixtures (2026-06, the current
 * month) can already sit in metric_rollups_default for them. Retention is
 * passed explicitly — 5m: a year (so a 2020 month is expired), hourly/daily:
 * far longer than 2020 is old (so it is not) — rather than read from env.
 */

// A year for 5-minute rows, not the production 30 days: on the 31st of a month
// all of the previous month is older than 30 days, so a run with today's date
// would drop that month's real `_5m` leaf from the shared test database.
const RETENTION = { fiveMinute: 365, hourly: 5000, daily: 6000 } as const;
const SUB_MONTH = { start: '2020-01-01 00:00:00', end: '2020-02-01 00:00:00', name: 'metric_rollups_y2020m01' };
const LEGACY_MONTH = { start: '2020-03-01 00:00:00', end: '2020-04-01 00:00:00', name: 'metric_rollups_y2020m03' };
const LEGACY_OLD_MONTH = { start: '2020-06-01 00:00:00', end: '2020-07-01 00:00:00', name: 'metric_rollups_y2020m06' };
const LEGACY_LOCK_MONTH = { start: '2020-09-01 00:00:00', end: '2020-10-01 00:00:00', name: 'metric_rollups_y2020m09' };

let orgId: string;
let deviceId: string;

async function relkind(name: string): Promise<string | null> {
  const rows = (await getTestDb().execute(sql`
    SELECT c.relkind::text AS kind
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ${name}
  `)) as unknown as Array<{ kind: string }>;
  return rows[0]?.kind ?? null;
}

async function childrenOf(parent: string): Promise<string[]> {
  const rows = (await getTestDb().execute(sql`
    SELECT child.relname AS name
    FROM pg_inherits
    JOIN pg_class child ON child.oid = pg_inherits.inhrelid
    JOIN pg_class parent ON parent.oid = pg_inherits.inhparent
    JOIN pg_namespace n ON n.oid = parent.relnamespace
    WHERE n.nspname = 'public' AND parent.relname = ${parent}
    ORDER BY child.relname
  `)) as unknown as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

async function bucketCounts(monthStart: string, monthEnd: string): Promise<Record<number, number>> {
  const rows = (await getTestDb().execute(sql`
    SELECT bucket_seconds AS "bucketSeconds", count(*)::int AS n
    FROM metric_rollups
    WHERE org_id = ${orgId}
      AND bucket_start >= ${monthStart}::timestamp
      AND bucket_start < ${monthEnd}::timestamp
    GROUP BY bucket_seconds
  `)) as unknown as Array<{ bucketSeconds: number; n: number }>;
  return Object.fromEntries(rows.map((row) => [row.bucketSeconds, row.n]));
}

async function seedMonth(monthStart: string): Promise<void> {
  const base = new Date(`${monthStart.replace(' ', 'T')}Z`);
  const rows = [
    { bucketSeconds: 300, offsets: [0, 300, 600] },
    { bucketSeconds: 3600, offsets: [0, 3600] },
    { bucketSeconds: 86400, offsets: [0] },
  ].flatMap(({ bucketSeconds, offsets }) =>
    offsets.map((offset) => ({
      orgId,
      sourceTable: 'device_metrics',
      deviceId,
      metricType: 'cpu',
      metricName: 'cpu_percent',
      bucketStart: new Date(base.getTime() + offset * 1000),
      bucketSeconds,
      avgValue: 10,
      minValue: 5,
      maxValue: 20,
      sampleCount: 5,
    })),
  );
  await getTestDb().insert(metricRollups).values(rows);
}

async function dropMonth(name: string): Promise<void> {
  await getTestDb().execute(sql.raw(`DROP TABLE IF EXISTS public."${name}"`));
  for (const suffix of ['1h', '1d']) {
    await getTestDb().execute(sql.raw(`DROP TABLE IF EXISTS metric_rollups_staging."${name}_${suffix}"`));
  }
}

/** The pre-#7531 shape: one flat monthly partition holding every bucket size. */
async function createLegacyMonth(month: { start: string; end: string; name: string }): Promise<void> {
  await getTestDb().execute(sql.raw(`
    CREATE TABLE public."${month.name}" PARTITION OF public.metric_rollups
      FOR VALUES FROM ('${month.start}') TO ('${month.end}')
  `));
  await getTestDb().execute(sql.raw(`
    ALTER TABLE public."${month.name}" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public."${month.name}" FORCE ROW LEVEL SECURITY;
    CREATE POLICY breeze_org_isolation_select ON public."${month.name}" FOR SELECT USING (public.breeze_has_org_access(org_id));
    CREATE POLICY breeze_org_isolation_insert ON public."${month.name}" FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
    CREATE POLICY breeze_org_isolation_update ON public."${month.name}" FOR UPDATE USING (public.breeze_has_org_access(org_id)) WITH CHECK (public.breeze_has_org_access(org_id));
    CREATE POLICY breeze_org_isolation_delete ON public."${month.name}" FOR DELETE USING (public.breeze_has_org_access(org_id));
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."${month.name}" TO breeze_app;
  `));
}

/** Lock requests queued (not granted) on the tables the maintenance job must never wait for. */
async function queuedLocks(): Promise<number> {
  const rows = (await getTestDb().execute(sql`
    SELECT count(*)::int AS n
    FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
    WHERE NOT l.granted AND c.relname IN ('devices', 'organizations', 'metric_rollups')
  `)) as unknown as Array<{ n: number }>;
  return rows[0]!.n;
}

/**
 * Wait until another backend is running `fn`, then give it time for several
 * lock attempts (or, with a waiting body, to queue). Without this, a slow start
 * could let the blocker commit before the call ever tried its locks.
 */
async function waitForCall(fn: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const rows = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE pid <> pg_backend_pid() AND state = 'active' AND query LIKE ${`%${fn}%`}
    `)) as unknown as Array<{ n: number }>;
    if (rows[0]!.n > 0) break;
    if (Date.now() > deadline) throw new Error(`${fn} never started`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
}

/** Wait until no backend is running `fn`: that attempt's budget has run out. */
async function waitForCallToEnd(fn: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const rows = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE pid <> pg_backend_pid() AND state = 'active' AND query LIKE ${`%${fn}%`}
    `)) as unknown as Array<{ n: number }>;
    if (rows[0]!.n === 0) return;
    if (Date.now() > deadline) throw new Error(`${fn} never finished`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Wait until some other backend holds a granted lock on `table`. */
async function waitForHeldLock(table: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const rows = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n
      FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE l.granted AND l.pid <> pg_backend_pid() AND c.relname = ${table}
    `)) as unknown as Array<{ n: number }>;
    if (rows[0]!.n > 0) return;
    if (Date.now() > deadline) throw new Error(`no backend ever held a lock on ${table}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function upsertHourly(bucketStart: string, avgValue: number): Promise<void> {
  await getTestDb()
    .insert(metricRollups)
    .values({
      orgId,
      sourceTable: 'device_metrics',
      deviceId,
      metricType: 'cpu',
      metricName: 'cpu_percent',
      bucketStart: new Date(bucketStart),
      bucketSeconds: 3600,
      avgValue,
      sampleCount: 5,
    })
    .onConflictDoUpdate({
      target: [
        metricRollups.orgId,
        metricRollups.sourceTable,
        metricRollups.deviceId,
        metricRollups.metricType,
        metricRollups.metricName,
        metricRollups.bucketSeconds,
        metricRollups.bucketStart,
      ],
      set: { avgValue },
    });
}

describe('metric rollup bucket retention by partition drop (#7531, real DB, breeze_app)', () => {
  beforeAll(async () => {
    // Non-vacuity: the code under test must run as the unprivileged app role,
    // exactly as production, or the SECURITY DEFINER seam proves nothing.
    const rows = await db.execute(sql`SELECT current_user AS who`);
    const who = (Array.isArray(rows) ? (rows[0] as { who?: unknown } | undefined) : undefined)?.who;
    expect(who).toBe('breeze_app');
  });

  beforeEach(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    orgId = org.id;
    const [device] = await getTestDb()
      .insert(devices)
      .values({
        orgId,
        siteId: site.id,
        agentId: `metric-rollup-retention-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        hostname: 'rollup-retention',
        displayName: 'rollup-retention',
        osType: 'linux',
        osVersion: 'test',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'online',
      })
      .returning({ id: devices.id });
    deviceId = device!.id;
    for (const name of [SUB_MONTH.name, 'metric_rollups_y2020m02', LEGACY_MONTH.name, LEGACY_OLD_MONTH.name, LEGACY_LOCK_MONTH.name]) {
      await dropMonth(name);
    }
  });

  it('drops the expired 5-minute leaf and keeps the in-retention hourly and daily leaves', async () => {
    // Created through the production seam, so the month has the new shape.
    const ensured = await withSystemDbAccessContext(() =>
      ensureMetricRollupPartitions({ referenceDate: new Date(Date.UTC(2020, 0, 1)), monthsBack: 0, monthsAhead: 1 }),
    );
    expect(ensured).toContain(SUB_MONTH.name);
    expect(await relkind(SUB_MONTH.name)).toBe('p');
    expect(await childrenOf(SUB_MONTH.name)).toEqual([
      `${SUB_MONTH.name}_1d`,
      `${SUB_MONTH.name}_1h`,
      `${SUB_MONTH.name}_5m`,
    ]);

    await seedMonth(SUB_MONTH.start);
    expect(await bucketCounts(SUB_MONTH.start, SUB_MONTH.end)).toEqual({ 300: 3, 3600: 2, 86400: 1 });

    // The rollup writer's ON CONFLICT upsert still resolves through both
    // partition levels (the unique key carries both partition keys).
    await upsertHourly('2020-01-01T00:00:00Z', 99);
    expect(await bucketCounts(SUB_MONTH.start, SUB_MONTH.end)).toEqual({ 300: 3, 3600: 2, 86400: 1 });

    const result = await runMetricRollupMaintenance({ now: new Date(), retentionDays: RETENTION });

    expect(result.skipped).toBeUndefined();
    expect(result.droppedBucketPartitions).toContain(`${SUB_MONTH.name}_5m`);
    expect(result.droppedBucketPartitions).not.toContain(`${SUB_MONTH.name}_1h`);
    expect(result.droppedBucketPartitions).not.toContain(`${SUB_MONTH.name}_1d`);
    // Partition level: the 5m leaf no longer exists at all (its files are
    // gone), not merely emptied by a DELETE.
    expect(await relkind(`${SUB_MONTH.name}_5m`)).toBeNull();
    expect(await childrenOf(SUB_MONTH.name)).toEqual([`${SUB_MONTH.name}_1d`, `${SUB_MONTH.name}_1h`]);
    expect(await bucketCounts(SUB_MONTH.start, SUB_MONTH.end)).toEqual({ 3600: 2, 86400: 1 });
    expect(result.droppedPartitions).not.toContain(SUB_MONTH.name);

    // Re-ensuring the month (e.g. METRIC_ROLLUP_PARTITION_MONTHS_BACK reaching
    // it) must never resurrect the dropped leaf.
    await withSystemDbAccessContext(() =>
      ensureMetricRollupPartitions({ referenceDate: new Date(Date.UTC(2020, 0, 1)), monthsBack: 0, monthsAhead: 1 }),
    );
    expect(await childrenOf(SUB_MONTH.name)).toEqual([`${SUB_MONTH.name}_1d`, `${SUB_MONTH.name}_1h`]);

    await dropMonth(SUB_MONTH.name);
    await dropMonth('metric_rollups_y2020m02');
  });

  it('rewrites a legacy flat month into per-bucket leaves once its 5-minute rows expire, reclaiming the space', async () => {
    // The pre-#7531 shape: one flat monthly partition holding every bucket
    // size. Every existing install has these for the current and past months.
    await createLegacyMonth(LEGACY_MONTH);
    expect(await relkind(LEGACY_MONTH.name)).toBe('r');
    await seedMonth(LEGACY_MONTH.start);
    expect(await bucketCounts(LEGACY_MONTH.start, LEGACY_MONTH.end)).toEqual({ 300: 3, 3600: 2, 86400: 1 });

    const result = await runMetricRollupMaintenance({ now: new Date(), retentionDays: RETENTION });

    expect(result.compactedPartitions).toContain(LEGACY_MONTH.name);
    expect(await relkind(LEGACY_MONTH.name)).toBe('p');
    // No 5m leaf: the expired rows were never copied, so they cost nothing.
    expect(await childrenOf(LEGACY_MONTH.name)).toEqual([`${LEGACY_MONTH.name}_1d`, `${LEGACY_MONTH.name}_1h`]);
    expect(await bucketCounts(LEGACY_MONTH.start, LEGACY_MONTH.end)).toEqual({ 3600: 2, 86400: 1 });

    // The rewritten month is fully converged: RLS forced + the four org
    // policies + the breeze_app grant, on the sub-parent and on every leaf.
    for (const relation of [LEGACY_MONTH.name, `${LEGACY_MONTH.name}_1h`, `${LEGACY_MONTH.name}_1d`]) {
      const [flags] = (await getTestDb().execute(sql`
        SELECT relrowsecurity AS rls, relforcerowsecurity AS forced
        FROM pg_class WHERE relname = ${relation}
      `)) as unknown as Array<{ rls: boolean; forced: boolean }>;
      expect(flags, relation).toMatchObject({ rls: true, forced: true });
      const policies = (await getTestDb().execute(sql`
        SELECT polname FROM pg_policy WHERE polrelid = ${`public.${relation}`}::regclass ORDER BY polname
      `)) as unknown as Array<{ polname: string }>;
      expect(policies.map((p) => p.polname), relation).toEqual([
        'breeze_org_isolation_delete',
        'breeze_org_isolation_insert',
        'breeze_org_isolation_select',
        'breeze_org_isolation_update',
      ]);
    }

    // The leaves adopted the parent's FKs (validated, attached as clones) and
    // its three indexes, and the writer's upsert still resolves on them.
    for (const leaf of [`${LEGACY_MONTH.name}_1h`, `${LEGACY_MONTH.name}_1d`]) {
      const fks = (await getTestDb().execute(sql`
        SELECT conname, convalidated, conparentid <> 0 AS "cloned"
        FROM pg_constraint WHERE conrelid = ${`public.${leaf}`}::regclass AND contype = 'f' ORDER BY conname
      `)) as unknown as Array<{ conname: string; convalidated: boolean; cloned: boolean }>;
      expect(fks, leaf).toEqual([
        { conname: 'metric_rollups_device_id_fkey', convalidated: true, cloned: true },
        { conname: 'metric_rollups_org_id_fkey', convalidated: true, cloned: true },
      ]);
      const [indexes] = (await getTestDb().execute(sql`
        SELECT count(*)::int AS n, bool_and(i.indisvalid) AS valid, count(*) FILTER (WHERE i.indisunique)::int AS "unique"
        FROM pg_index i WHERE i.indrelid = ${`public.${leaf}`}::regclass
      `)) as unknown as Array<{ n: number; valid: boolean; unique: number }>;
      expect(indexes, leaf).toEqual({ n: 3, valid: true, unique: 1 });
    }
    await upsertHourly('2020-03-01T00:00:00Z', 42);
    expect(await bucketCounts(LEGACY_MONTH.start, LEGACY_MONTH.end)).toEqual({ 3600: 2, 86400: 1 });

    // Idempotent: a second run leaves the month exactly as it is.
    const oid = async () =>
      ((await getTestDb().execute(sql`SELECT ${`public.${LEGACY_MONTH.name}`}::regclass::oid AS oid`)) as unknown as Array<{ oid: number }>)[0]!.oid;
    const before = await oid();
    const again = await runMetricRollupMaintenance({ now: new Date(), retentionDays: RETENTION });
    expect(again.compactedPartitions).not.toContain(LEGACY_MONTH.name);
    expect(again.failures).toEqual([]);
    expect(await oid()).toBe(before);
    expect(await bucketCounts(LEGACY_MONTH.start, LEGACY_MONTH.end)).toEqual({ 3600: 2, 86400: 1 });

    await dropMonth(LEGACY_MONTH.name);
  });
  it('compacts a legacy month past the hourly cutoff to its daily leaf only, recovering from a staged-but-rolled-back run', async () => {
    await createLegacyMonth(LEGACY_OLD_MONTH);
    await seedMonth(LEGACY_OLD_MONTH.start);

    // A previous run staged the month keeping hourly, then its compaction
    // never committed (lock timeout). Staging twice must be harmless too.
    const month = LEGACY_OLD_MONTH.start;
    for (let i = 0; i < 2; i += 1) {
      await withSystemDbAccessContext(() =>
        db.execute(sql`SELECT public.breeze_prepare_metric_rollup_compaction(${month}::timestamp, true)`),
      );
    }
    const staged = (await getTestDb().execute(sql`
      SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'metric_rollups_staging' AND c.relkind = 'r' AND c.relname LIKE ${`${LEGACY_OLD_MONTH.name}%`} ORDER BY 1
    `)) as unknown as Array<{ name: string }>;
    expect(staged.map((row) => row.name)).toEqual([`${LEGACY_OLD_MONTH.name}_1d`, `${LEGACY_OLD_MONTH.name}_1h`]);

    // Now the hourly window has passed too: only daily rows survive.
    const result = await runMetricRollupMaintenance({
      now: new Date(),
      retentionDays: { fiveMinute: 365, hourly: 365, daily: 6000 },
    });

    expect(result.compactedPartitions).toContain(LEGACY_OLD_MONTH.name);
    expect(await childrenOf(LEGACY_OLD_MONTH.name)).toEqual([`${LEGACY_OLD_MONTH.name}_1d`]);
    expect(await bucketCounts(LEGACY_OLD_MONTH.start, LEGACY_OLD_MONTH.end)).toEqual({ 86400: 1 });
    // The stale hourly stage is gone, and nothing is left in staging.
    const leftover = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'metric_rollups_staging' AND c.relkind IN ('r', 'i') AND c.relname LIKE ${`${LEGACY_OLD_MONTH.name}%`}
    `)) as unknown as Array<{ n: number }>;
    expect(leftover[0]!.n).toBe(0);

    await dropMonth(LEGACY_OLD_MONTH.name);
  });

  it('drains metric_rollups_default: expired rows are dropped, in-retention rows move into their month (#7541)', async () => {
    // Months with no partition: rows land in the default partition.
    const expired = ['2019-07-01T00:00:00Z', '2019-07-01T00:05:00Z', '2019-07-01T00:10:00Z'];
    const kept = '2035-01-01T00:00:00Z';
    await getTestDb().insert(metricRollups).values(
      [...expired, kept].map((at) => ({
        orgId,
        sourceTable: 'device_metrics',
        deviceId,
        metricType: 'cpu',
        metricName: 'cpu_percent',
        bucketStart: new Date(at),
        bucketSeconds: 300,
        avgValue: 1,
        sampleCount: 1,
      })),
    );
    const defaultCount = async () =>
      ((await getTestDb().execute(sql`
        SELECT count(*)::int AS n FROM metric_rollups_default WHERE org_id = ${orgId}
      `)) as unknown as Array<{ n: number }>)[0]!.n;
    expect(await defaultCount()).toBe(4);

    const result = await runMetricRollupMaintenance({ now: new Date(), retentionDays: RETENTION });

    expect(result.defaultPartitionRowsDeleted).toBeGreaterThanOrEqual(3);
    expect(await defaultCount()).toBe(0);
    expect(await bucketCounts('2035-01-01 00:00:00', '2035-02-01 00:00:00')).toEqual({ 300: 1 });
    // The drain created both months (2019-07 is inside the test's long daily
    // window); retention then dropped 2019-07's expired 5-minute leaf.
    await dropMonth('metric_rollups_y2035m01');
    await dropMonth('metric_rollups_y2019m07');
  });

  it('re-staging a month never waits on devices/organizations, so it cannot deadlock a request that reads both (#10829)', async () => {
    await createLegacyMonth(LEGACY_LOCK_MONTH);
    await seedMonth(LEGACY_LOCK_MONTH.start);
    const month = LEGACY_LOCK_MONTH.start;
    const prepare = () =>
      withSystemDbAccessContext(() =>
        db.execute(sql`SELECT public.breeze_prepare_metric_rollup_compaction(${month}::timestamp, true) AS "name"`),
      );
    // A first run staged the month and its compaction never committed, so the
    // next prepare must drop the stage: DROP TABLE on a table holding FKs takes
    // ACCESS EXCLUSIVE on devices and organizations.
    await prepare();

    // The production deadlock: a request holds devices (the agent auth lookup)
    // and then reads organizations (its sub-select). Before #10829 the prepare
    // took organizations, queued for devices, and Postgres cancelled one side.
    let rePrepared: Promise<unknown> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM devices LIMIT 1`);
      rePrepared = prepare();
      // Let the prepare make several attempts while devices is held.
      await waitForCall('breeze_prepare_metric_rollup_compaction');
      // NOWAIT: nothing queues on the referenced tables.
      expect(await queuedLocks()).toBe(0);
      // The request's second read completes; with the old code this is the
      // statement that hit 40P01 (or blocked until the prepare's did).
      const started = Date.now();
      await tx.execute(sql`SELECT 1 FROM organizations LIMIT 1`);
      expect(Date.now() - started).toBeLessThan(1000);
    });

    // Once the request commits, the next attempt gets the locks and re-stages.
    const rows = (await rePrepared) as unknown as Array<{ name: string }>;
    expect(rows[0]?.name).toBe(LEGACY_LOCK_MONTH.name);
    const staged = (await getTestDb().execute(sql`
      SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'metric_rollups_staging' AND c.relkind = 'r' AND c.relname LIKE ${`${LEGACY_LOCK_MONTH.name}%`} ORDER BY 1
    `)) as unknown as Array<{ name: string }>;
    expect(staged.map((row) => row.name)).toEqual([`${LEGACY_LOCK_MONTH.name}_1d`, `${LEGACY_LOCK_MONTH.name}_1h`]);

    await dropMonth(LEGACY_LOCK_MONTH.name);
  });

  it('gives up with lock_not_available instead of waiting when devices stays locked (#10829)', async () => {
    await createLegacyMonth(LEGACY_LOCK_MONTH);
    const month = LEGACY_LOCK_MONTH.start;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM devices LIMIT 1`);
      // No stage to drop, so the prepare needs SHARE ROW EXCLUSIVE only: a
      // plain reader does not block it.
      const name = (await withSystemDbAccessContext(() =>
        db.execute(sql`SELECT public.breeze_prepare_metric_rollup_compaction(${month}::timestamp, true) AS "name"`),
      )) as unknown as Array<{ name: string }>;
      expect(name[0]?.name).toBe(LEGACY_LOCK_MONTH.name);
    });

    let code: string | undefined;
    await getTestDb().transaction(async (tx) => {
      // A writer on devices conflicts with every mode the prepare takes.
      await tx.execute(sql`LOCK TABLE devices IN ROW EXCLUSIVE MODE`);
      try {
        await withSystemDbAccessContext(() =>
          db.execute(sql`SELECT public.breeze_prepare_metric_rollup_compaction(${month}::timestamp, true)`),
        );
      } catch (err) {
        const e = err as { code?: string; cause?: { code?: string } };
        code = e.cause?.code ?? e.code;
      }
    });
    expect(code).toBe('55P03');

    await dropMonth(LEGACY_LOCK_MONTH.name);
  }, 30_000);

  it('compacts without ever queuing on devices/organizations while requests hold them, cutting over once they let go (#10829)', async () => {
    await createLegacyMonth(LEGACY_LOCK_MONTH);
    await seedMonth(LEGACY_LOCK_MONTH.start);
    const month = LEGACY_LOCK_MONTH.start;
    await withSystemDbAccessContext(() =>
      db.execute(sql`SELECT public.breeze_prepare_metric_rollup_compaction(${month}::timestamp, true)`),
    );

    let compacted: Promise<unknown> | undefined;
    await getTestDb().transaction(async (tx) => {
      // A request mid-transaction on both referenced tables: the cutover's
      // ACCESS EXCLUSIVE cannot be granted until it ends.
      await tx.execute(sql`SELECT 1 FROM devices LIMIT 1`);
      await tx.execute(sql`SELECT 1 FROM organizations LIMIT 1`);
      compacted = withSystemDbAccessContext(() =>
        db.execute(sql`SELECT public.breeze_compact_metric_rollup_partition(${month}::timestamp, true) AS "name"`),
      );
      await waitForCall('breeze_compact_metric_rollup_partition');
      expect(await queuedLocks()).toBe(0);
    });

    const rows = (await compacted) as unknown as Array<{ name: string }>;
    expect(rows[0]?.name).toBe(LEGACY_LOCK_MONTH.name);
    expect(await relkind(LEGACY_LOCK_MONTH.name)).toBe('p');
    expect(await childrenOf(LEGACY_LOCK_MONTH.name)).toEqual([`${LEGACY_LOCK_MONTH.name}_1d`, `${LEGACY_LOCK_MONTH.name}_1h`]);
    expect(await bucketCounts(LEGACY_LOCK_MONTH.start, LEGACY_LOCK_MONTH.end)).toEqual({ 3600: 2, 86400: 1 });

    await dropMonth(LEGACY_LOCK_MONTH.name);
  }, 30_000);

  it('compact gives up with lock_not_available before copying when DDL holds a referenced table, never queuing (#10829)', async () => {
    await createLegacyMonth(LEGACY_LOCK_MONTH);
    await seedMonth(LEGACY_LOCK_MONTH.start);
    const month = LEGACY_LOCK_MONTH.start;
    await withSystemDbAccessContext(() =>
      db.execute(sql`SELECT public.breeze_prepare_metric_rollup_compaction(${month}::timestamp, true)`),
    );

    let code: string | undefined;
    await getTestDb().transaction(async (tx) => {
      // EXCLUSIVE conflicts with the ROW SHARE the copy's FK checks need.
      await tx.execute(sql`LOCK TABLE organizations IN EXCLUSIVE MODE`);
      const attempt = withSystemDbAccessContext(() =>
        db.execute(sql`SELECT public.breeze_compact_metric_rollup_partition(${month}::timestamp, true)`),
      ).catch((err) => {
        const e = err as { code?: string; cause?: { code?: string } };
        code = e.cause?.code ?? e.code;
      });
      await waitForCall('breeze_compact_metric_rollup_partition');
      expect(await queuedLocks()).toBe(0);
      await attempt;
    });
    expect(code).toBe('55P03');
    // Nothing was cut over: the month is still the flat legacy table.
    expect(await relkind(LEGACY_LOCK_MONTH.name)).toBe('r');

    await dropMonth(LEGACY_LOCK_MONTH.name);
  }, 30_000);

  it('retries a cutover that lost the lock race, without re-preparing, and compacts once the lock is free (#10960)', async () => {
    await createLegacyMonth(LEGACY_LOCK_MONTH);
    await seedMonth(LEGACY_LOCK_MONTH.start);

    // A request mid-transaction on devices. It does not stop the copy, but the
    // cutover's ACCESS EXCLUSIVE cannot be granted, so the first attempt uses
    // up its NOWAIT budget and rolls back the copy.
    const release = deferred();
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM devices LIMIT 1`);
      await release.promise;
    });
    await waitForHeldLock('devices');

    const run = runMetricRollupMaintenance({
      now: new Date(),
      retentionDays: RETENTION,
      // Long enough for the test to see the first attempt end and let go.
      compactionRetryBackoffMs: [2000],
    });
    await waitForCall('breeze_compact_metric_rollup_partition');
    expect(await queuedLocks()).toBe(0);
    // The first attempt's budget is 100 x 100 ms. Let it run out before letting
    // go, or this test would pass on the first attempt and prove nothing.
    await waitForCallToEnd('breeze_compact_metric_rollup_partition');
    expect(await relkind(LEGACY_LOCK_MONTH.name)).toBe('r');
    release.resolve();
    await holder;

    const result = await run;
    const failures = result.failures.filter((failure) => failure.partition === LEGACY_LOCK_MONTH.name);
    expect(failures).toEqual([]);
    expect(result.deferredCompactions).toEqual([]);
    expect(result.compactedPartitions).toContain(LEGACY_LOCK_MONTH.name);
    expect(await relkind(LEGACY_LOCK_MONTH.name)).toBe('p');
    expect(await childrenOf(LEGACY_LOCK_MONTH.name)).toEqual([`${LEGACY_LOCK_MONTH.name}_1d`, `${LEGACY_LOCK_MONTH.name}_1h`]);
    expect(await bucketCounts(LEGACY_LOCK_MONTH.start, LEGACY_LOCK_MONTH.end)).toEqual({ 3600: 2, 86400: 1 });

    await dropMonth(LEGACY_LOCK_MONTH.name);
  }, 60_000);

  it('defers a month whose cutover never gets the lock: flat, rows intact, retried by the next run (#10960)', async () => {
    await createLegacyMonth(LEGACY_LOCK_MONTH);
    await seedMonth(LEGACY_LOCK_MONTH.start);

    const release = deferred();
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM devices LIMIT 1`);
      await release.promise;
    });
    await waitForHeldLock('devices');

    // One attempt is enough to prove the outcome, and each costs the 10 s budget.
    // This 2020 month came due years ago, so it reads as stalled.
    let contended: Awaited<ReturnType<typeof runMetricRollupMaintenance>>;
    try {
      contended = await runMetricRollupMaintenance({
        now: new Date(),
        retentionDays: RETENTION,
        compactionRetryBackoffMs: [],
      });
    } finally {
      release.resolve();
      await holder;
    }

    expect(contended.compactedPartitions).not.toContain(LEGACY_LOCK_MONTH.name);
    expect(contended.deferredCompactions.find((d) => d.partition === LEGACY_LOCK_MONTH.name)).toMatchObject({
      step: 'compact',
      attempts: 1,
      stalled: true,
      error: expect.stringContaining('breeze_metric_rollup_lock_nowait'),
    });
    expect(contended.failures.find((f) => f.partition === LEGACY_LOCK_MONTH.name)?.error).toContain('days overdue');
    // Nothing was dropped or half cut over: the flat month still has every row.
    expect(await relkind(LEGACY_LOCK_MONTH.name)).toBe('r');
    expect(await bucketCounts(LEGACY_LOCK_MONTH.start, LEGACY_LOCK_MONTH.end)).toEqual({ 300: 3, 3600: 2, 86400: 1 });

    const next = await runMetricRollupMaintenance({ now: new Date(), retentionDays: RETENTION });
    expect(next.compactedPartitions).toContain(LEGACY_LOCK_MONTH.name);
    expect(next.deferredCompactions).toEqual([]);
    expect(await relkind(LEGACY_LOCK_MONTH.name)).toBe('p');
    expect(await bucketCounts(LEGACY_LOCK_MONTH.start, LEGACY_LOCK_MONTH.end)).toEqual({ 3600: 2, 86400: 1 });

    await dropMonth(LEGACY_LOCK_MONTH.name);
  }, 60_000);

  it('drops a month with a stranded stage without queuing on devices/organizations (#10829)', async () => {
    await createLegacyMonth(LEGACY_LOCK_MONTH);
    const month = LEGACY_LOCK_MONTH.start;
    await withSystemDbAccessContext(() =>
      db.execute(sql`SELECT public.breeze_prepare_metric_rollup_compaction(${month}::timestamp, true)`),
    );

    let dropped: Promise<unknown> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM devices LIMIT 1`);
      dropped = withSystemDbAccessContext(() =>
        db.execute(sql`SELECT public.breeze_drop_metric_rollup_partition(${month}::timestamp) AS "name"`),
      );
      await waitForCall('breeze_drop_metric_rollup_partition');
      expect(await queuedLocks()).toBe(0);
      await tx.execute(sql`SELECT 1 FROM organizations LIMIT 1`);
    });

    const rows = (await dropped) as unknown as Array<{ name: string }>;
    expect(rows[0]?.name).toBe(LEGACY_LOCK_MONTH.name);
    expect(await relkind(LEGACY_LOCK_MONTH.name)).toBeNull();
    const leftover = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'metric_rollups_staging' AND c.relname LIKE ${`${LEGACY_LOCK_MONTH.name}%`}
    `)) as unknown as Array<{ n: number }>;
    expect(leftover[0]!.n).toBe(0);
  }, 30_000);

  it('drops an attached month with a stranded stage without holding devices while it waits for metric_rollups (#10829)', async () => {
    await createLegacyMonth(LEGACY_LOCK_MONTH);
    const month = LEGACY_LOCK_MONTH.start;
    await withSystemDbAccessContext(() =>
      db.execute(sql`SELECT public.breeze_prepare_metric_rollup_compaction(${month}::timestamp, true)`),
    );

    // A request that reads metric_rollups and then devices. Dropping the stage
    // needs devices/organizations and dropping the attached month needs
    // metric_rollups; taking the first and queuing for the second deadlocks it.
    let dropped: Promise<unknown> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM metric_rollups LIMIT 1`);
      dropped = withSystemDbAccessContext(() =>
        db.execute(sql`SELECT public.breeze_drop_metric_rollup_partition(${month}::timestamp) AS "name"`),
      );
      await waitForCall('breeze_drop_metric_rollup_partition');
      expect(await queuedLocks()).toBe(0);
      const started = Date.now();
      await tx.execute(sql`SELECT 1 FROM devices LIMIT 1`);
      expect(Date.now() - started).toBeLessThan(1000);
    });

    const rows = (await dropped) as unknown as Array<{ name: string }>;
    expect(rows[0]?.name).toBe(LEGACY_LOCK_MONTH.name);
    expect(await relkind(LEGACY_LOCK_MONTH.name)).toBeNull();
  }, 30_000);

  it('a direct call while another maintenance run holds the advisory lock fails fast instead of racing it (#10829)', async () => {
    await createLegacyMonth(LEGACY_LOCK_MONTH);
    const month = LEGACY_LOCK_MONTH.start;
    const codeOf = (err: unknown) => {
      const e = err as { code?: string; cause?: { code?: string } };
      return e.cause?.code ?? e.code;
    };
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('metric_rollup_maintenance'))`);
      for (const call of [
        sql`SELECT public.breeze_prepare_metric_rollup_compaction(${month}::timestamp, true)`,
        sql`SELECT public.breeze_compact_metric_rollup_partition(${month}::timestamp, true)`,
        sql`SELECT public.breeze_drop_metric_rollup_partition(${month}::timestamp)`,
      ]) {
        const started = Date.now();
        const code = await withSystemDbAccessContext(() => db.execute(call)).then(
          () => 'ok',
          (err) => codeOf(err),
        );
        expect(code).toBe('55P03');
        expect(Date.now() - started).toBeLessThan(2000);
      }
    });
    // The month was left alone: no stage, still the flat table.
    expect(await relkind(LEGACY_LOCK_MONTH.name)).toBe('r');

    await dropMonth(LEGACY_LOCK_MONTH.name);
  });
});
