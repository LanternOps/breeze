/**
 * Owner-only ledger of policy text changes: one row per policy whose stored
 * text was switched to (or back from) the form that evaluates the caller's
 * tenant context once per statement.
 *
 * Created in SQL migration 2027-02-17-130000-org-access-statement-predicate.sql;
 * declared here for the drift check only and never read or written by app
 * code. breeze_app holds NO privilege on it (migration + ensureAppRole.ts).
 */
import { check, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const breezePolicyPredicateLedger = pgTable(
  'breeze_policy_predicate_ledger',
  {
    tableSchema: text('table_schema').notNull(),
    tableName: text('table_name').notNull(),
    policyName: text('policy_name').notNull(),
    state: text('state').notNull(),
    originalQual: text('original_qual'),
    originalWithCheck: text('original_with_check'),
    installedHash: text('installed_hash'),
    attempts: integer('attempts').notNull().default(0),
    lastSqlstate: text('last_sqlstate'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: 'breeze_policy_predicate_ledger_pkey',
      columns: [table.tableSchema, table.tableName, table.policyName],
    }),
    stateChk: check(
      'breeze_policy_predicate_ledger_state_chk',
      sql`${table.state} IN ('per_statement', 'per_row', 'unsupported_argument', 'lock_skipped', 'verify_failed', 'conflict', 'error')`,
    ),
  }),
);
