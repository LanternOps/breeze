/**
 * #14166 — pacing must not change WHICH rows the time-series sweeps delete.
 *
 * Each case seeds the same rows twice. The first time the statement the job
 * issued before pacing (copied here, not imported) prunes them; the second time
 * the real worker processor does, with small batches so that it loops. The
 * surviving rows must be identical. Rows sit on and 1 ms either side of the
 * cutoff, in two organizations, through the unprivileged `breeze_app` pool
 * (forced RLS): a batch that forgot system scope deletes nothing and fails.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { processors } = vi.hoisted(() => {
  process.env.DEVICE_METRICS_RETENTION_BATCH_SIZE = '3';
  process.env.DEVICE_METRICS_RETENTION_BATCH_PAUSE_MS = '5';
  process.env.PROCESS_SAMPLE_RETENTION_BATCH_SIZE = '3';
  process.env.PROCESS_SAMPLE_RETENTION_BATCH_PAUSE_MS = '5';
  return { processors: new Map<string, (job: { data: Record<string, unknown> }) => Promise<any>>() };
});

// Only the queue transport is faked: the processor and its database are real.
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Worker: class {
    constructor(name: string, processor: (job: { data: Record<string, unknown> }) => Promise<unknown>) {
      processors.set(name, processor);
    }
    on() { return this; }
    async close() { /* nothing to close */ }
  },
}));

import './setup';

import { sql } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceMetrics, deviceProcessSamples } from '../../db/schema';
import { createDeviceMetricsRetentionWorker } from '../../jobs/deviceMetricsRetention';
import { createProcessSampleRetentionWorker } from '../../jobs/processSampleRetention';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.now();
/** Milliseconds relative to the cutoff; only the negative ones are expired. */
const OFFSETS = [-40 * DAY_MS, -DAY_MS, -3_600_000, -1_000, -1, 0, 1, 1_000, 3_600_000, DAY_MS];

const SWEEPS = [
  {
    table: 'device_metrics', queue: 'device-metrics-retention', days: 30,
    create: createDeviceMetricsRetentionWorker,
    seed: (deviceId: string, orgId: string, timestamp: Date) => getTestDb().insert(deviceMetrics).values({
      deviceId, orgId, timestamp, cpuPercent: 1, ramPercent: 1, ramUsedMb: 1, diskPercent: 1, diskUsedGb: 1,
    }),
  },
  {
    table: 'device_process_samples', queue: 'process-sample-retention', days: 7,
    create: createProcessSampleRetentionWorker,
    seed: (deviceId: string, orgId: string, timestamp: Date) => getTestDb().insert(deviceProcessSamples).values({
      deviceId, orgId, timestamp, topProcesses: [],
    }),
  },
];

describe.each(SWEEPS)('$table retention keeps the same rows as before pacing', (sweep) => {
  const devices: Array<{ deviceId: string; orgId: string }> = [];
  const cutoff = NOW - sweep.days * DAY_MS;

  beforeEach(async () => {
    devices.length = 0;
    const partner = await createPartner();
    for (let i = 0; i < 2; i += 1) {
      const org = await createOrganization({ partnerId: partner.id });
      const site = await createSite({ orgId: org.id });
      const device = await createDevice({ orgId: org.id, siteId: site.id });
      devices.push({ deviceId: device.id, orgId: org.id });
    }
    // Both prunes must compute the same cutoff.
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  afterAll(() => { vi.restoreAllMocks(); });

  async function seed(): Promise<void> {
    await getTestDb().execute(sql.raw(`DELETE FROM ${sweep.table}`));
    for (const { deviceId, orgId } of devices) {
      for (const offset of OFFSETS) await sweep.seed(deviceId, orgId, new Date(cutoff + offset));
    }
  }

  async function survivors(): Promise<string[]> {
    const rows = await getTestDb().execute(sql.raw(
      `SELECT device_id || ' ' || "timestamp"::text AS k FROM ${sweep.table} ORDER BY 1`,
    ));
    return (rows as unknown as Array<{ k: string }>).map((r) => r.k);
  }

  it('matches the old statement row for row', async () => {
    await seed();
    const cutoffIso = new Date(cutoff).toISOString();
    const table = sql.raw(sweep.table);
    await withSystemDbAccessContext(() => db.execute(sql`
      DELETE FROM ${table}
      WHERE ctid IN (
        SELECT ctid
        FROM ${table}
        WHERE "timestamp" < ${cutoffIso}
        LIMIT ${10_000}
      )
    `));
    const before = await survivors();

    await seed();
    sweep.create();
    const result = await processors.get(sweep.queue)!({ data: {} });

    const after = await survivors();
    expect(after).toEqual(before);
    // Five expired and five kept rows per device; batches of 3 need four passes.
    expect(after).toHaveLength(10);
    expect(result).toMatchObject({ deleted: 10, batches: 4, hasMore: false });
  });
});

describe('process-sample prune index', () => {
  it('has a valid btree index that leads with "timestamp"', async () => {
    const rows = await getTestDb().execute(sql`
      SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def
      FROM pg_index i
      WHERE i.indexrelid = to_regclass('public.device_process_samples_timestamp_idx')
    `) as unknown as Array<{ valid: boolean; def: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ valid: true });
    expect(rows[0]!.def).toMatch(/USING btree \("timestamp"\)$/);
  });
});
