import {
  boolean,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { partners } from './orgs';
import { organizations } from './orgs';

// Documentation (Weavestream) integration — partner-scoped, modeled on the
// native CIPP / Pax8 integrations. One Weavestream connection per partner;
// each Breeze org maps to exactly one Weavestream company through
// documentation_company_mappings (the client mapper).
//
// Tenancy: RLS shape 3 (partner-axis). No org_id on the connection row, so it
// is partner-wide state, not an org-cascade table. The mapping row carries a
// nullable org_id; org_id is never a tenancy axis on its own.
export const documentationIntegrations = pgTable(
  'documentation_integrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    partnerId: uuid('partner_id').notNull().references(() => partners.id),
    // Weavestream is the store; Breeze is the control surface.
    baseUrl: varchar('base_url', { length: 500 }).notNull(),
    // Sealed at rest via encryptedColumnRegistry (general application key).
    apiKeyEncrypted: text('api_key_encrypted'),
    isActive: boolean('is_active').notNull().default(true),
    lastTestedAt: timestamp('last_tested_at', { withTimezone: true }),
    lastTestStatus: varchar('last_test_status', { length: 20 }),
    lastTestError: text('last_test_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_documentation_integrations_partner_id').on(t.partnerId),
    uniqueIndex('documentation_integrations_id_partner_idx').on(t.id, t.partnerId),
  ],
);

export const documentationCompanyMappings = pgTable(
  'documentation_company_mappings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id').notNull(),
    partnerId: uuid('partner_id').notNull().references(() => partners.id),
    weavestreamCompanyId: varchar('weavestream_company_id', { length: 128 }).notNull(),
    weavestreamCompanyName: varchar('weavestream_company_name', { length: 255 }),
    // Null = discovered but not yet assigned to a Breeze org.
    orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'set null' }),
    ignored: boolean('ignored').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_documentation_company_mappings_integration_id').on(t.integrationId),
    index('idx_documentation_company_mappings_partner_id').on(t.partnerId),
    index('idx_documentation_company_mappings_org_id').on(t.orgId),
  ],
);
