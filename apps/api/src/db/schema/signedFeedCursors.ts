import { sql } from 'drizzle-orm';
import { bigint, check, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * One cursor per signed feed the API pulls (#14129, wave W5a; plan W5a Task 2, spec §10.3 and
 * §10.4). Migration: 2027-02-25-100300-signed-feed-cursors.sql, which also owns the RLS policy.
 *
 * Instance-level: no tenant column and no tenant data. RLS is forced with one system-only policy
 * (the shape `ai_kill_state` has); listed in `INTENTIONAL_UNSCOPED` (rls-coverage). On apply, the
 * feed sync job moves the cursor in the same system transaction that applies the feed's entries.
 */
export const signedFeedCursors = pgTable('signed_feed_cursors', {
  namespace: text('namespace').primaryKey(),
  lastSeq: bigint('last_seq', { mode: 'number' }).notNull().default(0),
  /** sha256 hex of the last manifest whose entries were applied. */
  lastManifestHash: text('last_manifest_hash'),
  lastAppliedAt: timestamp('last_applied_at', { withTimezone: true }),
  lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
  /** The last rejection, kept until a later check succeeds. */
  lastError: text('last_error'),
  lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
  /** The last error an ops alert was delivered for; the same error is not alerted twice. */
  lastAlertedError: text('last_alerted_error'),
}, () => [
  check('signed_feed_cursors_namespace_chk', sql`namespace ~ '^[a-z][a-z0-9-]{0,63}$'`),
  check('signed_feed_cursors_last_seq_chk', sql`last_seq >= 0`),
  check(
    'signed_feed_cursors_manifest_hash_chk',
    sql`last_manifest_hash IS NULL OR last_manifest_hash ~ '^[0-9a-f]{64}$'`,
  ),
  check('signed_feed_cursors_last_error_chk', sql`last_error IS NULL OR char_length(last_error) <= 2000`),
  check(
    'signed_feed_cursors_last_alerted_error_chk',
    sql`last_alerted_error IS NULL OR char_length(last_alerted_error) <= 2000`,
  ),
]);

export type SignedFeedCursorRow = typeof signedFeedCursors.$inferSelect;
