import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { organizations } from './orgs';

/**
 * How far the event logs of an organization have been forwarded
 * (services/logForwardingCursor.ts). Tenancy shape 1 (org_id). One row for each
 * organization that forwards its logs.
 */
export const logForwardingCursors = pgTable('log_forwarding_cursors', {
  orgId: uuid('org_id').primaryKey().references(() => organizations.id, { onDelete: 'cascade' }),
  // `created_at` and `id` of the last event that is done. Compared in SQL only: a
  // JavaScript Date would lose the microseconds.
  positionAt: timestamp('position_at').notNull(),
  positionId: uuid('position_id').notNull(),
  claimToken: uuid('claim_token'),
  claimedUntil: timestamp('claimed_until', { withTimezone: true }),
  failures: integer('failures').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  lastError: text('last_error'),
  /** When it was reported that this organization is far behind; cleared by the next success. */
  behindReportedAt: timestamp('behind_reported_at', { withTimezone: true }),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('log_forwarding_cursors_claim_chk', sql`(${table.claimToken} IS NULL) = (${table.claimedUntil} IS NULL)`),
]);
