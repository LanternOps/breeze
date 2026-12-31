import { Job, Queue, Worker } from 'bullmq';
import { and, eq, isNotNull } from 'drizzle-orm';
import * as dbModule from '../db';
import { patches, thirdPartyPackageCatalog } from '../db/schema';
import {
  queryOsvForPackage,
  OsvRateLimitError,
  OsvServerError,
} from '../services/osvClient';
import { getBullMQConnection, isRedisAvailable } from '../services/redis';
import { attachWorkerObservability } from './workerObservability';
import { jobSchedule } from './scheduleRegistry';

const { db } = dbModule;

const QUEUE_NAME = 'cve-enrichment';
const JOB_NAME = 'enrich';
const DEFAULT_BATCH_LIMIT = 100;

type CveEnrichmentJobData = {
  limit?: number;
};

/** Rows per run; a job's own `limit` can only lower it. */
const MAX_BATCH_LIMIT = DEFAULT_BATCH_LIMIT;

export function clampCveEnrichmentLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_BATCH_LIMIT;
  return Math.min(MAX_BATCH_LIMIT, Math.max(1, Math.trunc(value)));
}

/**
 * One short system context per statement. The OSV calls between them hold no
 * database connection: a run is a sequential loop of network calls, and a
 * context held across it pins a pooled connection for the whole run.
 */
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  const outside = dbModule.runOutsideDbContext;
  const run = () => (typeof withSystem === 'function' ? withSystem(fn) : fn());
  return typeof outside === 'function' ? outside(run) : run();
};

let enrichmentQueue: Queue<CveEnrichmentJobData> | null = null;
let enrichmentWorker: Worker<CveEnrichmentJobData> | null = null;

export function getCveEnrichmentQueue(): Queue<CveEnrichmentJobData> {
  if (!enrichmentQueue) {
    enrichmentQueue = new Queue<CveEnrichmentJobData>(QUEUE_NAME, {
      connection: getBullMQConnection(),
    });
  }
  return enrichmentQueue;
}

const SEVERITY_RANK: Record<string, number> = {
  critical: 4,
  important: 3,
  moderate: 2,
  low: 1,
  unknown: 0,
};

export interface CveEnrichmentSummary {
  scanned: number;
  updated: number;
  errors: number;
}

export async function runCveEnrichmentBatch(
  { limit }: { limit?: unknown } = {}
): Promise<CveEnrichmentSummary> {
  const summary: CveEnrichmentSummary = { scanned: 0, updated: 0, errors: 0 };
  const rowLimit = clampCveEnrichmentLimit(limit);

  // The shared `patches.severity` is read by every tenant, so nothing a
  // device reported may drive it. The row is matched to its curated entry by
  // the marker set from the row's key (`curated_catalog_id`), not by the
  // device-written `package_id`; the package name and version queried are the
  // catalog's own (`package_id`, `last_tested_version`, kept by the release
  // test worker), not the device-written `version`. A row with no curated
  // entry, or an entry with no tested version, is not enriched: its shared
  // severity stays the curated default or 'unknown', and each tenant reads
  // its own device's reported severity on top (patchSeverityOverlay.ts).
  const rows = await runWithSystemDbAccess(() => db
    .select({
      patchId: patches.id,
      catalogId: patches.curatedCatalogId,
      packageId: thirdPartyPackageCatalog.packageId,
      currentSeverity: patches.severity,
      currentCveIds: patches.cveIds,
      defaultSeverity: thirdPartyPackageCatalog.defaultSeverity,
      ecosystem: thirdPartyPackageCatalog.osvEcosystem,
      version: thirdPartyPackageCatalog.lastTestedVersion,
    })
    .from(patches)
    .innerJoin(thirdPartyPackageCatalog, eq(thirdPartyPackageCatalog.id, patches.curatedCatalogId))
    .where(
      and(
        eq(patches.source, 'third_party'),
        isNotNull(thirdPartyPackageCatalog.osvEcosystem),
        isNotNull(thirdPartyPackageCatalog.lastTestedVersion)
      )
    )
    .limit(rowLimit));

  let consecutiveServerErrors = 0;

  for (const row of rows) {
    summary.scanned++;
    if (!row.ecosystem || !row.packageId) continue;
    if (!row.version) {
      // Without a version we can't query OSV meaningfully. Skip quietly.
      if (process.env.LOG_LEVEL === 'debug') {
        // eslint-disable-next-line no-console
        console.debug('[cveEnrichment] skipping row without version', {
          patchId: row.patchId,
          packageId: row.packageId,
        });
      }
      continue;
    }

    try {
      const osv = await queryOsvForPackage({
        ecosystem: row.ecosystem,
        name: row.packageId,
        version: row.version,
      });

      consecutiveServerErrors = 0;

      // The row's CVEs and severity are those of the catalog's tested version
      // as it stands now: the curated default raised by that version's CVEs.
      // The version can change between runs, so the previous values (another
      // version's) are replaced, not kept or ratcheted; a version with no CVEs
      // clears them.
      const defaultSeverity = row.defaultSeverity ?? 'unknown';
      const defaultRank = SEVERITY_RANK[defaultSeverity] ?? 0;
      const osvRank = osv.maxSeverity ? (SEVERITY_RANK[osv.maxSeverity] ?? 0) : 0;
      const nextSeverity = osv.maxSeverity && osvRank > defaultRank ? osv.maxSeverity : defaultSeverity;
      const nextCveIds = osv.cveIds.length > 0 ? osv.cveIds : null;

      const currentCveIds = row.currentCveIds && row.currentCveIds.length > 0 ? row.currentCveIds : null;
      const sameCves = (currentCveIds ?? []).join('\0') === (nextCveIds ?? []).join('\0');
      if (sameCves && row.currentSeverity === nextSeverity) continue;

      // Only while the row is still marked with the entry it was read with:
      // deleting the entry during the lookup clears the marker and the
      // classification it supplied, which this write must not put back.
      const catalogId = row.catalogId;
      if (!catalogId) continue;
      await runWithSystemDbAccess(() => db
        .update(patches)
        .set({
          cveIds: nextCveIds,
          severity: nextSeverity,
          updatedAt: new Date(),
        })
        .where(and(
          eq(patches.id, row.patchId),
          eq(patches.curatedCatalogId, catalogId),
        )));
      summary.updated++;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[cveEnrichment] OSV lookup failed', {
        patchId: row.patchId,
        ecosystem: row.ecosystem,
        packageId: row.packageId,
        version: row.version,
        error: err instanceof Error ? err.message : String(err),
      });
      summary.errors++;

      if (err instanceof OsvRateLimitError) {
        // Stop hammering OSV — abort and rethrow so the scheduler backs off.
        throw err;
      }
      if (err instanceof OsvServerError) {
        consecutiveServerErrors++;
        if (consecutiveServerErrors >= 3) {
          throw err;
        }
      } else {
        consecutiveServerErrors = 0;
      }
    }
  }

  return summary;
}

export function createCveEnrichmentWorker(): Worker<CveEnrichmentJobData> {
  return new Worker<CveEnrichmentJobData>(
    QUEUE_NAME,
    async (job: Job<CveEnrichmentJobData>) => {
      if (job.name !== JOB_NAME) {
        console.warn(`[CveEnrichment] Ignoring unknown job name: ${job.name}`);
        return { scanned: 0, updated: 0, errors: 0, skipped: true };
      }

      // No context wrapper: the batch opens one short context per statement
      // and calls OSV with none held. The job's limit is clamped there.
      return runCveEnrichmentBatch({ limit: job.data?.limit });
    },
    {
      connection: getBullMQConnection(),
      concurrency: 1,
    }
  );
}

export async function initializeCveEnrichmentWorker(): Promise<void> {
  if (!isRedisAvailable()) {
    console.warn('[CveEnrichment] Redis unavailable; queue worker disabled (inline fallback enabled)');
    return;
  }

  try {
    enrichmentWorker = createCveEnrichmentWorker();
    attachWorkerObservability(enrichmentWorker, 'cveEnrichmentWorker');

    enrichmentWorker.on('error', (error) => {
      console.error('[CveEnrichment] Worker error:', error);
    });

    enrichmentWorker.on('failed', (job, error) => {
      console.error(`[CveEnrichment] Job ${job?.id} failed:`, error);
    });

    const queue = getCveEnrichmentQueue();
    const existingJobs = await queue.getRepeatableJobs();
    for (const job of existingJobs) {
      await queue.removeRepeatableByKey(job.key);
    }

    await queue.add(
      JOB_NAME,
      { limit: DEFAULT_BATCH_LIMIT },
      {
        // Daily at a registry-allocated slot. NOT `every: 24h` — BullMQ anchors
        // `every` to the Unix epoch, so every 24h job fires at 00:00:00.000 UTC
        // together (see jobs/scheduleRegistry.ts).
        repeat: { pattern: jobSchedule('cve-enrichment') },
        removeOnComplete: { count: 5 },
        removeOnFail: { count: 10 },
      }
    );

    console.log('[CveEnrichment] Worker initialized');
  } catch (error) {
    console.error('[CveEnrichment] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownCveEnrichmentWorker(): Promise<void> {
  if (enrichmentWorker) {
    await enrichmentWorker.close();
    enrichmentWorker = null;
  }
  if (enrichmentQueue) {
    await enrichmentQueue.close();
    enrichmentQueue = null;
  }
}
