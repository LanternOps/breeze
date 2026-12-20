import { sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { sendOpsAlert } from '../opsAlerts';
import { fetchSignedFeed, type SignedFeedCursor, type SignedFeedRejection, type SignedFeedResult } from '../signedFeed/client';
import { applyFeedEntries, feedEntrySchema, type FeedApplyResult, type FeedEntry } from './feedApply';
import { PATCH_ADVISORY_FEED_NAMESPACE, readPatchAdvisoryFeedConfig } from './feedConfig';

/**
 * One sync of the signed patch advisory feed (#14129 W5a, spec §10.3 and §13).
 *
 *   disabled         PATCH_ADVISORY_FEED_ENABLED is off. No request, no write.
 *   not_configured   no feed URL or no feed key (env or default). No request, no write.
 *   up_to_date       the signed manifest is the one already applied (or another run applied it).
 *   applied          verified entries were applied and the cursor moved, in one system transaction.
 *   rejected         nothing applied, the cursor kept; the error is stored, and the platform is
 *                    alerted unless an alert for the same error text was already delivered.
 *
 * A database failure while applying rolls the whole apply back (entries and cursor), is recorded
 * and alerted the same way as `apply_failed: …`, and is then rethrown so the worker reports it.
 *
 * The network fetch runs outside any DB context, so no transaction is held open across it (the
 * rule in jobs/wingetIndexSyncWorker.ts). The cursor read, the apply, an up-to-date check and an
 * error record each open their own short system context.
 */

export type PatchAdvisoryFeedSyncResult =
  | { status: 'disabled' | 'not_configured' | 'up_to_date' }
  | { status: 'applied'; lastSeq: number; result: FeedApplyResult }
  | { status: 'rejected'; reason: SignedFeedRejection; detail: string; alerted: boolean };

export type PatchAdvisoryFeedSyncDeps = {
  now?: () => Date;
  fetchFeed?: (cursor: SignedFeedCursor) => Promise<SignedFeedResult<FeedEntry>>;
  sendAlert?: typeof sendOpsAlert;
};

const MAX_ERROR_CHARS = 2000;
/** The aggregator's run lock (aggregate.ts). Held while applying so the two never lock rows in opposite orders. */
const AGGREGATOR_RUN_LOCK = 'patch-advisory-aggregator';

type CursorRow = {
  last_seq: number | string;
  last_manifest_hash: string | null;
  last_error: string | null;
  last_alerted_error: string | null;
};

function inSystem<T>(fn: () => Promise<T>, label: string): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

async function readCursorRow(lock: boolean): Promise<CursorRow | undefined> {
  const [row] = [...await db.execute<CursorRow>(lock
    ? sql`SELECT last_seq, last_manifest_hash, last_error, last_alerted_error FROM signed_feed_cursors WHERE namespace = ${PATCH_ADVISORY_FEED_NAMESPACE} FOR UPDATE`
    : sql`SELECT last_seq, last_manifest_hash, last_error, last_alerted_error FROM signed_feed_cursors WHERE namespace = ${PATCH_ADVISORY_FEED_NAMESPACE}`)];
  return row;
}

/** The row, created at seq 0 if absent, locked for this transaction. */
async function lockCursorRow(): Promise<CursorRow> {
  await db.execute(sql`
    INSERT INTO signed_feed_cursors (namespace) VALUES (${PATCH_ADVISORY_FEED_NAMESPACE})
    ON CONFLICT (namespace) DO NOTHING
  `);
  const row = await readCursorRow(true);
  if (!row) throw new Error('signed_feed_cursors row missing after insert');
  return row;
}

const toCursor = (row: CursorRow | undefined): SignedFeedCursor => ({
  lastSeq: row ? Number(row.last_seq) : 0,
  lastManifestHash: row?.last_manifest_hash ?? null,
});

const sameCursor = (a: SignedFeedCursor, b: SignedFeedCursor) =>
  a.lastSeq === b.lastSeq && a.lastManifestHash === b.lastManifestHash;

/**
 * Stores the error on the cursor row, then alerts unless an alert for this exact text was already
 * delivered. Only a delivered alert is remembered, so a failed or unconfigured delivery is retried
 * on the next run. Returns whether an alert was delivered.
 */
async function recordFailure(message: string, at: Date, sendAlert: typeof sendOpsAlert): Promise<boolean> {
  const iso = at.toISOString();
  const alreadyAlerted = await inSystem(async () => {
    const row = await lockCursorRow();
    await db.execute(sql`
      UPDATE signed_feed_cursors
         SET last_error = ${message}, last_error_at = ${iso}::timestamptz, last_checked_at = ${iso}::timestamptz
       WHERE namespace = ${PATCH_ADVISORY_FEED_NAMESPACE}
    `);
    return row.last_alerted_error;
  }, 'patchAdvisoryFeed.recordError');
  if (alreadyAlerted === message) return false;

  let delivered = false;
  try {
    delivered = await sendAlert({
      title: 'Patch advisory feed rejected',
      body: `The signed patch advisory feed was not applied. Nothing changed: the last good state is kept, and entries already applied expire on their own.\n\n${message}`,
    });
  } catch (err) {
    console.error('[patchAdvisoryFeed] ops alert delivery threw', err);
  }
  if (!delivered) {
    console.error(`[patchAdvisoryFeed] ops alert not delivered; it is retried on the next run: ${message}`);
    return false;
  }
  await inSystem(() => db.execute(sql`
    UPDATE signed_feed_cursors SET last_alerted_error = ${message} WHERE namespace = ${PATCH_ADVISORY_FEED_NAMESPACE}
  `), 'patchAdvisoryFeed.recordAlert');
  return true;
}

export async function runPatchAdvisoryFeedSync(deps: PatchAdvisoryFeedSyncDeps = {}): Promise<PatchAdvisoryFeedSyncResult> {
  const config = readPatchAdvisoryFeedConfig();
  if (!config.enabled) return { status: 'disabled' };
  if (!config.configured) return { status: 'not_configured' };

  const now = deps.now ?? (() => new Date());
  const startCursor = toCursor(await inSystem(() => readCursorRow(false), 'patchAdvisoryFeed.readCursor'));

  const fetchFeed = deps.fetchFeed ?? ((cursor: SignedFeedCursor) => fetchSignedFeed<FeedEntry>({
    namespace: PATCH_ADVISORY_FEED_NAMESPACE,
    baseUrl: config.url,
    publicKeys: config.publicKeys,
    entrySchema: feedEntrySchema,
  }, cursor));
  const fetched = await runOutsideDbContext(() => fetchFeed(startCursor));

  const sendAlert = deps.sendAlert ?? sendOpsAlert;
  if (fetched.status === 'rejected') {
    const message = `${fetched.reason}: ${fetched.detail}`.slice(0, MAX_ERROR_CHARS);
    console.warn(`[patchAdvisoryFeed] feed rejected; nothing applied, last good state kept: ${message}`);
    const alerted = await recordFailure(message, now(), sendAlert);
    return { status: 'rejected', reason: fetched.reason, detail: fetched.detail, alerted };
  }

  const checkedAt = now();
  if (fetched.status === 'up_to_date') {
    await inSystem(async () => {
      await lockCursorRow();
      await db.execute(sql`
        UPDATE signed_feed_cursors
           SET last_checked_at = ${checkedAt.toISOString()}::timestamptz,
               last_error = NULL, last_error_at = NULL, last_alerted_error = NULL
         WHERE namespace = ${PATCH_ADVISORY_FEED_NAMESPACE}
      `);
    }, 'patchAdvisoryFeed.upToDate');
    return { status: 'up_to_date' };
  }

  try {
    return await inSystem(async (): Promise<PatchAdvisoryFeedSyncResult> => {
      const locked = toCursor(await lockCursorRow());
      if (!sameCursor(locked, startCursor)) {
        // Another run (the hourly job and a forced sync) applied since this one read the cursor.
        return { status: 'up_to_date' };
      }
      // Waits for a running aggregation; the aggregator skips a run while this is held.
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${AGGREGATOR_RUN_LOCK}, 0))`);
      const result = await applyFeedEntries(fetched.entries, checkedAt);
      const at = checkedAt.toISOString();
      await db.execute(sql`
        UPDATE signed_feed_cursors
           SET last_seq = ${fetched.cursor.lastSeq},
               last_manifest_hash = ${fetched.cursor.lastManifestHash},
               last_applied_at = ${at}::timestamptz,
               last_checked_at = ${at}::timestamptz,
               last_error = NULL,
               last_error_at = NULL,
               last_alerted_error = NULL
         WHERE namespace = ${PATCH_ADVISORY_FEED_NAMESPACE}
      `);
      return { status: 'applied', lastSeq: fetched.cursor.lastSeq, result };
    }, 'patchAdvisoryFeed.apply');
  } catch (err) {
    // The apply transaction rolled back: no entry and no cursor change committed.
    const detail = err instanceof Error ? err.message : String(err);
    const message = `apply_failed: ${detail}`.slice(0, MAX_ERROR_CHARS);
    console.error('[patchAdvisoryFeed] applying verified entries failed; nothing applied', err);
    try {
      await recordFailure(message, now(), sendAlert);
    } catch (recordErr) {
      console.error('[patchAdvisoryFeed] could not record the apply failure', recordErr);
    }
    throw err;
  }
}

export type PatchAdvisoryFeedStatus = {
  enabled: boolean;
  configured: boolean;
  url: string | null;
  publicKeyCount: number;
  cursor: {
    lastSeq: number;
    lastManifestHash: string | null;
    lastAppliedAt: string | null;
    lastCheckedAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
  } | null;
};

type StatusRow = CursorRow & {
  last_applied_at: Date | string | null;
  last_checked_at: Date | string | null;
  last_error_at: Date | string | null;
};

const iso = (v: Date | string | null): string | null => (v == null ? null : (v instanceof Date ? v : new Date(v)).toISOString());

/** The configuration (never a key) and the cursor row, for the platform status page. */
export async function readPatchAdvisoryFeedStatus(): Promise<PatchAdvisoryFeedStatus> {
  const config = readPatchAdvisoryFeedConfig();
  const [row] = await inSystem(async () => [...await db.execute<StatusRow>(sql`
    SELECT last_seq, last_manifest_hash, last_applied_at, last_checked_at, last_error, last_error_at
      FROM signed_feed_cursors WHERE namespace = ${PATCH_ADVISORY_FEED_NAMESPACE}
  `)], 'patchAdvisoryFeed.status');
  return {
    enabled: config.enabled,
    configured: config.configured,
    url: config.url || null,
    publicKeyCount: config.publicKeys.length,
    cursor: row
      ? {
          lastSeq: Number(row.last_seq),
          lastManifestHash: row.last_manifest_hash,
          lastAppliedAt: iso(row.last_applied_at),
          lastCheckedAt: iso(row.last_checked_at),
          lastError: row.last_error,
          lastErrorAt: iso(row.last_error_at),
        }
      : null,
  };
}
