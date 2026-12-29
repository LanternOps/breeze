import {
  pgTable,
  uuid,
  varchar,
  text,
  boolean,
  integer,
  timestamp,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core';
import { partners, organizations } from './index';

/**
 * Native Weavestream documentation integration (partner-scoped, modeled on
 * cipp_integrations / pax8_integrations).
 *
 * Weavestream is the store: articles, folders, and passwords live there.
 * Breeze is the front door: one connection per partner, one mapping row per
 * Breeze org -> Weavestream company, and a health snapshot for the
 * Documentation tab. The API key is sealed with encryptForColumn bound to
 * `weavestream_integrations.api_key_encrypted` (v3 AAD).
 */
export const weavestreamIntegrations = pgTable(
  'weavestream_integrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    partnerId: uuid('partner_id')
      .notNull()
      .references(() => partners.id),
    name: varchar('name', { length: 255 }).notNull().default('Weavestream'),
    baseUrl: varchar('base_url', { length: 500 }).notNull(),
    apiKeyEncrypted: text('api_key_encrypted'),
    isActive: boolean('is_active').notNull().default(true),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    lastSyncStatus: varchar('last_sync_status', { length: 50 }),
    lastSyncError: text('last_sync_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_weavestream_integrations_partner_id').on(t.partnerId),
    uniqueIndex('uq_weavestream_integrations_active_partner').on(t.partnerId),
  ],
);

export type WeavestreamIntegrationRow = typeof weavestreamIntegrations.$inferSelect;
export type NewWeavestreamIntegrationRow = typeof weavestreamIntegrations.$inferInsert;

/**
 * Breeze org -> Weavestream company mapping. `orgId` is nullable so a
 * connection can exist before any client is mapped; unmapped companies are
 * discovered and shown, and `ignored` rows are parked (not deleted) so
 * re-discovery is stable.
 */
export const weavestreamCompanyMappings = pgTable(
  'weavestream_company_mappings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id')
      .notNull()
      .references(() => weavestreamIntegrations.id),
    partnerId: uuid('partner_id')
      .notNull()
      .references(() => partners.id),
    weavestreamCompanyId: varchar('weavestream_company_id', { length: 255 }).notNull(),
    weavestreamCompanyName: varchar('weavestream_company_name', { length: 255 }),
    orgId: uuid('org_id').references(() => organizations.id),
    ignored: boolean('ignored').notNull().default(false),
    source: varchar('source', { length: 50 }).notNull().default('manual'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_weavestream_company_mappings_integration_id').on(t.integrationId),
    index('idx_weavestream_company_mappings_partner_id').on(t.partnerId),
    index('idx_weavestream_company_mappings_org_id').on(t.orgId),
    uniqueIndex('uq_weavestream_company_mappings_company').on(t.integrationId, t.weavestreamCompanyId),
  ],
);

export type WeavestreamCompanyMappingRow = typeof weavestreamCompanyMappings.$inferSelect;
export type NewWeavestreamCompanyMappingRow = typeof weavestreamCompanyMappings.$inferInsert;

/**
 * Workspace health snapshot: counts only, never secret values. Filled by
 * `Sync now` / discovery so the Documentation tab can show per-company
 * article/password totals without a live Weavestream round-trip.
 */
export const weavestreamCompanyStats = pgTable(
  'weavestream_company_stats',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id')
      .notNull()
      .references(() => weavestreamIntegrations.id),
    partnerId: uuid('partner_id')
      .notNull()
      .references(() => partners.id),
    weavestreamCompanyId: varchar('weavestream_company_id', { length: 255 }).notNull(),
    weavestreamCompanyName: varchar('weavestream_company_name', { length: 255 }),
    orgId: uuid('org_id').references(() => organizations.id),
    articleCount: integer('article_count').notNull().default(0),
    passwordCount: integer('password_count').notNull().default(0),
    folderCount: integer('folder_count').notNull().default(0),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_weavestream_company_stats_integration_id').on(t.integrationId),
    index('idx_weavestream_company_stats_partner_id').on(t.partnerId),
    uniqueIndex('uq_weavestream_company_stats_company').on(t.integrationId, t.weavestreamCompanyId),
  ],
);

export type WeavestreamCompanyStatsRow = typeof weavestreamCompanyStats.$inferSelect;
export type NewWeavestreamCompanyStatsRow = typeof weavestreamCompanyStats.$inferInsert;
