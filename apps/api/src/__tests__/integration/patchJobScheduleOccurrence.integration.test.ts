/**
 * One scheduled patch job per policy occurrence, enforced by the database.
 *
 * The scheduler's existence read and its insert run in separate short
 * transactions, so two scans in different processes can both find no job for
 * a due occurrence. The occurrence key (policy, org, timezone, occurrence) is
 * unique on `patch_jobs`, and the scheduler inserts with ON CONFLICT DO
 * NOTHING on that index, so only one of them creates the job. These cases
 * run the scheduler's own insert (`insertScheduledOccurrenceJob`, the one
 * `scanAndCreateJobs` calls) in both interleavings against a real Postgres:
 * one after the other, and two transactions that are open at the same time.
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { and, eq, sql, TransactionRollbackError } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { patchJobs } from '../../db/schema';
import { insertScheduledOccurrenceJob } from '../../services/patchScheduleOccurrence';
import { createOrganization, createPartner } from './db-utils';

type Occurrence = { orgId: string; configPolicyId: string; timezone: string; occurrenceKey: string };

async function insertOccurrenceJob(o: Occurrence, name = 'Scheduled Patch Job - occurrence test') {
  const job = await insertScheduledOccurrenceJob({
    orgId: o.orgId,
    configPolicyId: o.configPolicyId,
    ringId: null,
    name,
    patches: {},
    targets: {
      deviceIds: [],
      configPolicyId: o.configPolicyId,
      resolvedTimezone: o.timezone,
      scheduleOccurrenceKey: o.occurrenceKey,
    },
    scheduledAt: new Date(),
    deviceCount: 0,
  });
  return job ? [job] : [];
}

async function newOccurrence(overrides: Partial<Occurrence> = {}): Promise<Occurrence> {
  const partner = await createPartner({});
  const org = await createOrganization({ partnerId: partner.id });
  return {
    orgId: org.id,
    configPolicyId: randomUUID(),
    timezone: 'UTC',
    occurrenceKey: '2026-12-08T02:00',
    ...overrides,
  };
}

async function countJobs(o: Occurrence): Promise<number> {
  const adminDb = getTestDb() as never as typeof db;
  const rows = await adminDb
    .select({ id: patchJobs.id })
    .from(patchJobs)
    .where(and(eq(patchJobs.orgId, o.orgId), eq(patchJobs.configPolicyId, o.configPolicyId)));
  return rows.length;
}

describe('patch_jobs schedule occurrence key', () => {
  it('a second scan after the first committed creates nothing', async () => {
    const o = await newOccurrence();
    const first = await withSystemDbAccessContext(() => insertOccurrenceJob(o));
    const second = await withSystemDbAccessContext(() => insertOccurrenceJob(o));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
    expect(await countJobs(o)).toBe(1);
  });

  it('two scans whose transactions are open at the same time create one job', async () => {
    const o = await newOccurrence();
    let releaseFirst!: () => void;
    const firstMayCommit = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstInserted!: () => void;
    const firstHasInserted = new Promise<void>((resolve) => { firstInserted = resolve; });

    const first = withSystemDbAccessContext(async () => {
      const rows = await insertOccurrenceJob(o);
      firstInserted();
      await firstMayCommit; // hold the transaction open while the second inserts
      return rows;
    });
    await firstHasInserted;
    // The second insert waits on the first's uncommitted key, then does nothing.
    const second = withSystemDbAccessContext(() => insertOccurrenceJob(o));
    await new Promise((resolve) => setTimeout(resolve, 200));
    releaseFirst();

    const [a, b] = await Promise.all([first, second]);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
    expect(await countJobs(o)).toBe(1);
  });

  it('a different occurrence, timezone or org still gets its own job', async () => {
    const o = await newOccurrence();
    const other = await newOccurrence({ configPolicyId: o.configPolicyId });
    expect(await withSystemDbAccessContext(() => insertOccurrenceJob(o))).toHaveLength(1);
    expect(await withSystemDbAccessContext(() => insertOccurrenceJob({ ...o, occurrenceKey: '2026-12-09T02:00' }))).toHaveLength(1);
    expect(await withSystemDbAccessContext(() => insertOccurrenceJob({ ...o, timezone: 'Europe/Berlin' }))).toHaveLength(1);
    expect(await withSystemDbAccessContext(() => insertOccurrenceJob(other))).toHaveLength(1);
    expect(await countJobs(o)).toBe(3);
  });
});

describe('patch_jobs schedule occurrence key — rows from before the key', () => {
  it('leaves unmarked rows out, so earlier duplicates stay valid', async () => {
    const o = await newOccurrence();
    const adminDb = getTestDb() as never as typeof db;
    const legacy = {
      orgId: o.orgId,
      configPolicyId: o.configPolicyId,
      name: 'Scheduled Patch Job - earlier release',
      patches: {},
      targets: { deviceIds: [], resolvedTimezone: o.timezone, scheduleOccurrenceKey: o.occurrenceKey },
      status: 'completed' as const,
    };
    await adminDb.insert(patchJobs).values(legacy);
    await adminDb.insert(patchJobs).values(legacy);
    expect(await countJobs(o)).toBe(2);
  });
});

describe('patch_jobs schedule occurrence key — other unique keys', () => {
  it('a conflict on a different unique index still raises', async () => {
    const adminDb = getTestDb() as never as typeof db;
    const probe = `occurrence-probe-${randomUUID()}`;
    const indexName = `patch_jobs_probe_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    // A unique key that only this test's rows can meet, standing in for any
    // future unique key on patch_jobs other than the occurrence key.
    await adminDb.execute(
      sql.raw(`CREATE UNIQUE INDEX ${indexName} ON patch_jobs (name) WHERE name = '${probe}'`),
    );
    try {
      const o = await newOccurrence();
      expect(await withSystemDbAccessContext(() => insertOccurrenceJob(o, probe))).toHaveLength(1);
      // A different occurrence, so only the probe index conflicts.
      await expect(
        withSystemDbAccessContext(() => insertOccurrenceJob({ ...o, occurrenceKey: '2026-12-09T02:00' }, probe)),
      ).rejects.toThrow();
      expect(await countJobs(o)).toBe(1);
    } finally {
      await adminDb.execute(sql.raw(`DROP INDEX IF EXISTS ${indexName}`));
    }
  });
});

describe('patch_jobs schedule occurrence key — the migration on existing data', () => {
  const migrationSql = readFileSync(
    fileURLToPath(new URL('../../../migrations/2027-02-16-110000-patch-jobs-schedule-occurrence-unique.sql', import.meta.url)),
    'utf8',
  );

  it('builds the index over rows that already repeat an occurrence, leaving them as they are', async () => {
    const o = await newOccurrence();
    const adminDb = getTestDb() as never as typeof db;
    let indexState: { valid: boolean; dupes: number } | undefined;
    await adminDb.transaction(async (tx) => {
      // As on a database from before this release: no index yet, and two
      // jobs for the same occurrence written by two scans.
      await tx.execute(sql.raw('DROP INDEX IF EXISTS patch_jobs_schedule_occurrence_unique'));
      const legacy = {
        orgId: o.orgId,
        configPolicyId: o.configPolicyId,
        name: 'Scheduled Patch Job - before the key',
        patches: {},
        targets: { deviceIds: [], resolvedTimezone: o.timezone, scheduleOccurrenceKey: o.occurrenceKey },
        status: 'completed' as const,
      };
      await tx.insert(patchJobs).values([legacy, legacy]);

      await tx.execute(sql.raw(migrationSql));

      const [state] = await tx.execute<{ valid: boolean; dupes: number }>(sql`
        SELECT
          (SELECT indisvalid FROM pg_index WHERE indexrelid = 'patch_jobs_schedule_occurrence_unique'::regclass) AS valid,
          (SELECT count(*)::int FROM patch_jobs WHERE org_id = ${o.orgId} AND config_policy_id = ${o.configPolicyId}) AS dupes
      `);
      indexState = state;
      // Leave the shared test database as it was: rolling back restores the
      // index for every other file.
      tx.rollback();
    }).catch((error: unknown) => {
      if (!(error instanceof TransactionRollbackError)) throw error;
    });
    expect(indexState).toEqual({ valid: true, dupes: 2 });
  });
});
