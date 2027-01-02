import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { OutcomeFailureClass, PatchProvider } from '@breeze/shared';
import { users } from './users';

/**
 * Instance advisories: "version V of package P is doing damage on several partners' devices"
 * (#14129, wave W4a; plan W4a Task 1, spec §9 and §11). Migration:
 * 2027-02-24-100300-patch-advisories.sql, which also owns the pattern CHECKs on package ids and
 * versions, the RLS policies, and the advisory branch of `breeze_patch_held_versions()`.
 *
 * Instance-level: no org_id, no partner_id, and no device text. A row holds only a public winget
 * package id (it must be in `winget_package_index`), a version string, a severity and a failure
 * class. Counts are never stored; the platform review page computes them on demand.
 *
 * RLS: any context may SELECT `active` and `withdrawn` rows (enforcement reads them through the
 * resolver); `candidate` and `expired` rows are system-only. Every write is system-only. Listed in
 * `INTENTIONAL_UNSCOPED` (rls-coverage).
 *
 * Identity is case-insensitive like the hold table's: uniqueness is on
 * (source, lower(package_id), lower(version)).
 */

export const PATCH_ADVISORY_STATES = ['candidate', 'active', 'withdrawn', 'expired'] as const;
export type PatchAdvisoryState = (typeof PATCH_ADVISORY_STATES)[number];
export const PATCH_ADVISORY_SEVERITIES = ['removes_app', 'fails_to_install'] as const;
export type PatchAdvisorySeverity = (typeof PATCH_ADVISORY_SEVERITIES)[number];
export const PATCH_ADVISORY_ORIGINS = ['instance', 'feed'] as const;
export type PatchAdvisoryOrigin = (typeof PATCH_ADVISORY_ORIGINS)[number];

export const patchAdvisories = pgTable('patch_advisories', {
  id: uuid('id').primaryKey().defaultRandom(),
  origin: text('origin').$type<PatchAdvisoryOrigin>().notNull(),
  source: text('source').$type<PatchProvider>().notNull(),
  packageId: text('package_id').notNull(),
  version: text('version').notNull(),
  severity: text('severity').$type<PatchAdvisorySeverity>().notNull(),
  /** The most common version's-fault class behind a `fails_to_install`; platform admins only. */
  failureClass: text('failure_class').$type<OutcomeFailureClass>(),
  state: text('state').$type<PatchAdvisoryState>().notNull().default('candidate'),
  firstFlaggedAt: timestamp('first_flagged_at', { withTimezone: true }).notNull().defaultNow(),
  activatedAt: timestamp('activated_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  /** The last withdrawal. Kept when new evidence brings the row back as a candidate. */
  withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
  withdrawalReason: text('withdrawal_reason'),
  publishState: text('publish_state').$type<'none' | 'approved'>().notNull().default('none'),
  reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
  feedId: text('feed_id'),
  feedRevision: integer('feed_revision'),
  contentHash: text('content_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('patch_advisories_key_uidx').on(
    table.source,
    sql`lower(${table.packageId})`,
    sql`lower(${table.version})`,
  ),
  index('patch_advisories_state_expires_idx').on(table.state, table.expiresAt),
  index('patch_advisories_reviewed_by_idx').on(table.reviewedBy),
  check('patch_advisories_origin_chk', sql`origin IN ('instance', 'feed')`),
  check('patch_advisories_source_chk', sql`source IN ('winget')`),
  check('patch_advisories_severity_chk', sql`severity IN ('removes_app', 'fails_to_install')`),
  check('patch_advisories_state_chk', sql`state IN ('candidate', 'active', 'withdrawn', 'expired')`),
  check('patch_advisories_publish_state_chk', sql`publish_state IN ('none', 'approved')`),
]);
