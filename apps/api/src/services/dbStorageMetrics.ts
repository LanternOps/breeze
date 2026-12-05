/**
 * #11732: database size and storage limit, for the storage headroom alerts in
 * monitoring/rules/breeze-rules.yml (`breeze-database-storage`).
 *
 * On 2026-11-11 a managed Postgres hit its storage limit and its provider made
 * it read-only; nothing alerted on the cause. The API is the one component
 * every deployment runs against its database, managed or not, so it publishes
 * what the rules need without depending on postgres-exporter:
 *
 *   breeze_db_size_bytes{datname}   pg_database_size(current_database()),
 *                                   sampled every 5 minutes. Absent until the
 *                                   first sample succeeds.
 *   breeze_db_storage_limit_bytes   DB_STORAGE_LIMIT_GB: bytes; -1 for "host"
 *                                   (Postgres disk is watched by node-exporter);
 *                                   0 when unset or invalid, which the
 *                                   BreezeDbStorageLimitUnknown rule reports.
 *   breeze_db_storage_last_sample_timestamp_seconds
 *                                   unix time of the last successful sample (0
 *                                   before the first), for BreezeDbStorageSampleStale.
 *
 * What SQL cannot see: the volume's free space. pg_database_size() counts the
 * database's own files, not WAL, temp files, other databases or provider
 * overhead, so the limit is the operator's statement of the provisioned size,
 * and the runbook says to set it slightly below that.
 *
 * API role only (index.ts). The worker does not import this module.
 */
import { Gauge, type Registry } from 'prom-client';
import { sql } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../db';
import { metricsRegistry } from './metricsRegistry';

export const DB_STORAGE_SAMPLE_INTERVAL_MS = 5 * 60_000;
export const DB_STORAGE_LIMIT_ENV = 'DB_STORAGE_LIMIT_GB';

const GIB = 1024 ** 3;

export type DbStorageLimit =
  | { kind: 'bytes'; bytes: number }
  | { kind: 'host' }
  | { kind: 'unset' }
  | { kind: 'invalid'; raw: string };

/** `DB_STORAGE_LIMIT_GB`: a positive number of GiB, or `host`. */
export function parseDbStorageLimit(raw: string | undefined): DbStorageLimit {
  const value = raw?.trim() ?? '';
  if (value === '') return { kind: 'unset' };
  if (value.toLowerCase() === 'host') return { kind: 'host' };
  if (!/^\d+(\.\d+)?$/.test(value)) return { kind: 'invalid', raw: raw as string };
  const gib = Number(value);
  if (!Number.isFinite(gib) || gib <= 0) return { kind: 'invalid', raw: raw as string };
  return { kind: 'bytes', bytes: gib * GIB };
}

export function dbStorageLimitGaugeValue(limit: DbStorageLimit): number {
  if (limit.kind === 'bytes') return limit.bytes;
  if (limit.kind === 'host') return -1;
  return 0;
}

export interface DbSizeSample {
  datname: string;
  bytes: number;
}

export interface DbStorageSource {
  limit(): DbStorageLimit;
  lastSize(): DbSizeSample | null;
  /** Unix ms of the last successful sample, 0 before the first. */
  lastSampleAt(): number;
}

export interface DbStorageSampler extends DbStorageSource {
  sample(): Promise<void>;
}

export function createDbStorageSampler(deps: {
  querySize: () => Promise<DbSizeSample>;
  limit: DbStorageLimit;
  now: () => number;
}): DbStorageSampler {
  let lastSize: DbSizeSample | null = null;
  let lastSampleAt = 0;
  let running = false;
  let lastFailure: string | null = null;

  const fail = (message: string): void => {
    // A repeated failure is logged once: it would otherwise repeat every five
    // minutes for as long as it lasts. BreezeDbStorageSampleStale keeps it visible.
    if (message === lastFailure) return;
    lastFailure = message;
    console.warn(
      `[db-storage] database size sample failed: ${message}. The storage headroom alerts use the ` +
        'last good sample until one succeeds.',
    );
  };

  return {
    limit: () => deps.limit,
    lastSize: () => lastSize,
    lastSampleAt: () => lastSampleAt,
    async sample(): Promise<void> {
      if (running) return;
      running = true;
      try {
        const result = await deps.querySize();
        if (!Number.isFinite(result.bytes) || result.bytes < 0 || !result.datname) {
          fail(`unexpected result ${JSON.stringify(result)}`);
          return;
        }
        lastSize = result;
        lastSampleAt = deps.now();
        if (lastFailure !== null) {
          console.log('[db-storage] database size sampling recovered.');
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

/** Registers the three series on `registry`, read from `source` at scrape time. */
export function registerDbStorageMetrics(registry: Registry, source: DbStorageSource): void {
  new Gauge({
    name: 'breeze_db_size_bytes',
    help: 'Size of the Breeze database (pg_database_size), sampled every 5 minutes; absent until the first sample',
    labelNames: ['datname'] as const,
    registers: [registry],
    collect() {
      this.reset();
      const size = source.lastSize();
      if (size) this.labels(size.datname).set(size.bytes);
    },
  });
  new Gauge({
    name: 'breeze_db_storage_limit_bytes',
    help: 'DB_STORAGE_LIMIT_GB in bytes; -1 = "host" (disk watched by node-exporter); 0 = not set or invalid',
    registers: [registry],
    collect() {
      this.set(dbStorageLimitGaugeValue(source.limit()));
    },
  });
  new Gauge({
    name: 'breeze_db_storage_last_sample_timestamp_seconds',
    help: 'Unix time of the last successful database size sample; 0 before the first',
    registers: [registry],
    collect() {
      this.set(Math.floor(source.lastSampleAt() / 1000));
    },
  });
}

/**
 * The size query's row, from drizzle's bare array or a `{ rows }` wrapper.
 * An unexpected shape yields an empty name or NaN, which the sampler rejects
 * and reports instead of publishing. Exported for tests.
 */
export function parseDatabaseSizeResult(result: unknown): DbSizeSample {
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown[] } | null)?.rows;
  const row = (Array.isArray(rows) ? rows[0] : undefined) as { datname?: unknown; bytes?: unknown } | undefined;
  return {
    datname: typeof row?.datname === 'string' ? row.datname : '',
    bytes: typeof row?.bytes === 'string' ? Number(row.bytes) : Number.NaN,
  };
}

async function queryDatabaseSize(): Promise<DbSizeSample> {
  return parseDatabaseSizeResult(
    await withSystemDbAccessContext(async () =>
      db.execute(sql`select current_database() as datname, pg_database_size(current_database())::text as bytes`),
    ),
  );
}

function describeLimit(limit: DbStorageLimit): string {
  switch (limit.kind) {
    case 'bytes':
      return `storage limit ${limit.bytes / GIB} GiB`;
    case 'host':
      return 'storage limit "host" (headroom from node-exporter disk alerts)';
    case 'unset':
      return `${DB_STORAGE_LIMIT_ENV} is not set: no alert can fire before the database runs out of storage`;
    case 'invalid':
      return `${DB_STORAGE_LIMIT_ENV}=${JSON.stringify(limit.raw)} is not a positive number of GB or "host", ` +
        'so it is ignored: no alert can fire before the database runs out of storage';
  }
}

let timer: NodeJS.Timeout | null = null;
// One sampler per process, so a stop/start keeps the series it registered.
let processSampler: DbStorageSampler | null = null;

/** Starts sampling in this process. Idempotent; returns the interval in ms. */
export function startDbStorageSampler(): number {
  if (timer) return DB_STORAGE_SAMPLE_INTERVAL_MS;
  if (!processSampler) {
    processSampler = createDbStorageSampler({
      querySize: queryDatabaseSize,
      limit: parseDbStorageLimit(process.env[DB_STORAGE_LIMIT_ENV]),
      now: Date.now,
    });
    registerDbStorageMetrics(metricsRegistry, processSampler);
  }
  const sampler = processSampler;
  const limit = sampler.limit();
  const line = `[db-storage] sampling database size every ${DB_STORAGE_SAMPLE_INTERVAL_MS / 60_000} min; ${describeLimit(limit)}.`;
  if (limit.kind === 'unset' || limit.kind === 'invalid') console.warn(line);
  else console.log(line);
  void sampler.sample();
  timer = setInterval(() => {
    void sampler.sample();
  }, DB_STORAGE_SAMPLE_INTERVAL_MS);
  timer.unref?.();
  return DB_STORAGE_SAMPLE_INTERVAL_MS;
}

export function stopDbStorageSampler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
