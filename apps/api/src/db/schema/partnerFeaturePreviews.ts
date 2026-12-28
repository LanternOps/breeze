import { sql } from 'drizzle-orm';
import { check, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { partners } from './orgs';
import { users } from './users';

// Preview features per partner (#13604) — migration 2027-02-11-150000-partner-feature-previews.sql.
// RLS shape 3 partner-axis: partner_id only, deliberately NO org_id, so its only
// registration is PARTNER_TENANT_TABLES (rls-coverage). A row means the hidden feature
// is switched on for that partner; switching it off deletes the row. Partner-axis read,
// system-only write, no UPDATE grant. Read and write it through
// services/partnerFeaturePreviews.ts, never directly from a request context —
// organization-scoped tokens see zero rows here by design.
export const partnerFeaturePreviews = pgTable('partner_feature_previews', {
  partnerId: uuid('partner_id').notNull().references(() => partners.id, { onDelete: 'cascade' }),
  featureKey: text('feature_key').notNull(),
  reason: text('reason').notNull(),
  enabledBy: uuid('enabled_by').references(() => users.id, { onDelete: 'set null' }),
  enabledAt: timestamp('enabled_at', { withTimezone: true }).defaultNow().notNull()
}, (t) => [
  primaryKey({ name: 'partner_feature_previews_pkey', columns: [t.partnerId, t.featureKey] }),
  check('partner_feature_previews_key_len_chk', sql`char_length(${t.featureKey}) BETWEEN 1 AND 64`),
  check('partner_feature_previews_reason_len_chk', sql`char_length(${t.reason}) BETWEEN 10 AND 500`)
]);

export type PartnerFeaturePreviewRow = typeof partnerFeaturePreviews.$inferSelect;
