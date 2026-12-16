/**
 * #14216 W01: how big the metric tables are and how fast they are written.
 *
 *   breeze_metric_table_bytes{table}
 *       pg_total_relation_size of the table and every partition under it
 *       (heap, indexes and TOAST), sampled every 5 minutes. Absent until the
 *       first sample succeeds, and for a table that does not exist. API role
 *       only: index.ts starts the sampler, the worker never does.
 *   breeze_metric_rows_written_total{table}
 *       Rows inserted or updated, counted by the writer after its transaction
 *       committed. Registered at import, per process: samples are counted on
 *       the API's endpoint, rollup rows on the worker's.
 *
 * A failed sample keeps the last sizes and logs one warning per distinct
 * failure. There is no staleness series: a flat gauge can mean failing samples,
 * and the `[metric-storage]` warning is what tells them apart. A database that
 * cannot be reached at all also shows in
 * breeze_db_storage_last_sample_timestamp_seconds (services/dbStorageMetrics.ts).
 */
import { Counter, Gauge, type Registry } from 'prom-client';
import { sql } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { metricsRegistry } from '../metricsRegistry';
import { CURRENT_METRIC_TABLES, PLANNED_METRIC_TABLES, type MetricTable } from './tables';

export const METRIC_TABLE_BYTES_METRIC = 'breeze_metric_table_bytes';
export const METRIC_ROWS_WRITTEN_METRIC = 'breeze_metric_rows_written_total';
export const METRIC_STORAGE_SAMPLE_INTERVAL_MS = 5 * 60_000;

/**
 * pg_total_relation_size() takes ACCESS SHARE on each partition, so partition
 * maintenance can block it. Give the connection back rather than wait; the next
 * sample is five minutes away. The statement limit also keeps one stuck query
 * from stopping the sampler, which never runs two samples at once.
 */
const SAMPLE_LOCK_TIMEOUT = '2s';
const SAMPLE_STATEMENT_TIMEOUT = '30s';

// ── rows written ─────────────────────────────────────────────────────────────

const rowsWrittenTotal =
  (metricsRegistry.getSingleMetric(METRIC_ROWS_WRITTEN_METRIC) as Counter<'table'> | undefined) ??
  new Counter({
    name: METRIC_ROWS_WRITTEN_METRIC,
    help: 'Rows inserted or updated in each metric table since process start, counted after commit',
    labelNames: ['table'] as const,
    registers: [metricsRegistry],
  });

/** Call after the writing transaction has committed, never inside it. Never throws. */
export function recordMetricRowsWritten(table: MetricTable, rows: number): void {
  if (!Number.isFinite(rows) || rows <= 0) return;
  rowsWrittenTotal.inc({ table }, rows);
}

// ── bytes ────────────────────────────────────────────────────────────────────

export interface MetricTableSize {
  table: string;
  bytes: number;
}

export interface MetricStorageSampler {
  /** The last good sample; empty before the first. */
  lastSizes(): readonly MetricTableSize[];
  sample(): Promise<void>;
}

export function createMetricStorageSampler(deps: {
  querySizes: () => Promise<MetricTableSize[]>;
}): MetricStorageSampler {
  let lastSizes: readonly MetricTableSize[] = [];
  let running = false;
  let lastFailure: string | null = null;

  const fail = (message: string): void => {
    // Logged once per distinct failure: it would otherwise repeat every five minutes.
    if (message === lastFailure) return;
    lastFailure = message;
    console.warn(
      `[metric-storage] metric table size sample failed: ${message}. ${METRIC_TABLE_BYTES_METRIC} keeps the ` +
        'last good sample until one succeeds.',
    );
  };

  return {
    lastSizes: () => lastSizes,
    async sample(): Promise<void> {
      if (running) return;
      running = true;
      try {
        const sizes = await deps.querySizes();
        const valid = sizes.every(({ table, bytes }) => table !== '' && Number.isFinite(bytes) && bytes >= 0);
        if (sizes.length === 0 || !valid) {
          fail(`unexpected result ${JSON.stringify(sizes)}`);
          return;
        }
        lastSizes = sizes;
        if (lastFailure !== null) {
          console.log('[metric-storage] metric table size sampling recovered.');
          lastFailure = null;
        }
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      } finally {
        running = false;
      }
    },
  };
}

/** Registers the gauge on `registry`, read from `source` at scrape time. */
export function registerMetricStorageGauge(
  registry: Registry,
  source: Pick<MetricStorageSampler, 'lastSizes'>,
): void {
  new Gauge({
    name: METRIC_TABLE_BYTES_METRIC,
    help: 'Total size of each metric table with its partitions, indexes and TOAST, sampled every 5 minutes',
    labelNames: ['table'] as const,
    registers: [registry],
    collect() {
      this.reset();
      for (const { table, bytes } of source.lastSizes()) this.labels(table).set(bytes);
    },
  });
}

/**
 * The size query's rows, from drizzle's bare array or a `{ rows }` wrapper. An
 * unexpected shape yields an empty name or NaN, which the sampler rejects and
 * reports instead of publishing. Exported for tests.
 */
export function parseMetricTableSizes(result: unknown): MetricTableSize[] {
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows)) return [];
  return (rows as Array<{ table_name?: unknown; bytes?: unknown }>).map((row) => ({
    table: typeof row.table_name === 'string' ? row.table_name : '',
    bytes: typeof row.bytes === 'string' ? Number(row.bytes) : Number.NaN,
  }));
}

/**
 * Bytes per metric table, the parent plus every level of partitions below it.
 * A partitioned parent has no storage of its own, so its own size reads 0.
 * Tables a later release creates are measured as soon as they exist. Exported
 * for the integration test.
 */
export async function queryMetricTableSizes(): Promise<MetricTableSize[]> {
  const names = sql.join(
    [...CURRENT_METRIC_TABLES, ...PLANNED_METRIC_TABLES].map((name) => sql`${name}`),
    sql`, `,
  );
  return parseMetricTableSizes(
    await withSystemDbAccessContext(async () => {
      await db.execute(sql`
        select set_config('lock_timeout', ${SAMPLE_LOCK_TIMEOUT}, true),
               set_config('statement_timeout', ${SAMPLE_STATEMENT_TIMEOUT}, true)
      `);
      return db.execute(sql`
        with recursive tree as (
          select c.relname::text as table_name, c.oid as relid
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname::text in (${names})
          union all
          select tree.table_name, i.inhrelid
          from tree
          join pg_inherits i on i.inhparent = tree.relid
        )
        select table_name, sum(pg_total_relation_size(relid))::bigint::text as bytes
        from tree
        group by table_name
        order by table_name
      `);
    }, 'metricsStore.tableSizes'),
  );
}

let timer: NodeJS.Timeout | null = null;
// One sampler per process, so a stop/start keeps the series it registered.
let processSampler: MetricStorageSampler | null = null;

/** Starts sampling in this process. Idempotent. */
export function startMetricStorageSampler(): void {
  if (timer) return;
  if (!processSampler) {
    processSampler = createMetricStorageSampler({ querySizes: queryMetricTableSizes });
    registerMetricStorageGauge(metricsRegistry, processSampler);
  }
  const sampler = processSampler;
  void sampler.sample();
  timer = setInterval(() => {
    void sampler.sample();
  }, METRIC_STORAGE_SAMPLE_INTERVAL_MS);
  timer.unref?.();
}

export function stopMetricStorageSampler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
