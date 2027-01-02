import {
  boolean,
  index,
  uniqueIndex,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { partners } from './orgs';
import { organizations } from './orgs';

// Native CIPP integration (partner-scoped, modeled on Pax8).
// One CIPP instance per partner; each Breeze org maps to one CIPP tenant
// via cipp_tenant_mappings (the client mapper).
export const cippIntegrations = pgTable(
  'cipp_integrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    partnerId: uuid('partner_id').notNull().references(() => partners.id),
    name: varchar('name', { length: 255 }).notNull().default('CIPP'),
    baseUrl: varchar('base_url', { length: 500 }).notNull(),
    clientId: varchar('client_id', { length: 255 }),
    clientSecretEncrypted: text('client_secret_encrypted'),
    tenantId: varchar('tenant_id', { length: 255 }),
    apiScope: varchar('api_scope', { length: 500 }),
    syncIntervalMinutes: integer('sync_interval_minutes').notNull().default(60),
    importContacts: boolean('import_contacts').notNull().default(false),
    // CIPP-added contacts are confirmed on arrival (the badge is noise for
    // machine-added contacts); domains the sync writes are verified through
    // the CIPP backend. Both are partner-level yes/no toggles.
    autoConfirmContacts: boolean('auto_confirm_contacts').notNull().default(true),
    autoConfirmDomains: boolean('auto_confirm_domains').notNull().default(true),
    // CIPP Entra App integration: store the CIPP-SAM app credentials
    // alongside the CIPP integration data. The .env is manually edited by
    // devs; the DB value is stored but not used yet. When devs are ready,
    // they manually edit .env to point at CIPP-SAM.
    entraClientId: varchar('entra_client_id', { length: 255 }),
    entraClientSecretEncrypted: text('entra_client_secret_encrypted'),
    entraTenantId: varchar('entra_tenant_id', { length: 255 }),
    entraEnabled: boolean('entra_enabled').notNull().default(false),
    // User-import filter: preset name ('all-users-guests', 'all-users-no-guests',
    // 'active-enabled-licensed', 'enabled', 'licensed') or
    // { mode: 'custom', includeGuests, enabledOnly, licensedOnly, privilegedOnly, licensedOrPrivileged }
    userImportFilter: jsonb('user_import_filter').notNull().default({
      preset: 'active-enabled-licensed',
    }),
    isActive: boolean('is_active').notNull().default(true),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    lastSyncStatus: varchar('last_sync_status', { length: 50 }),
    lastSyncError: text('last_sync_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('idx_cipp_integrations_partner_id').on(t.partnerId)],
);

export const cippTenantMappings = pgTable(
  'cipp_tenant_mappings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id').notNull().references(() => cippIntegrations.id),
    partnerId: uuid('partner_id').notNull().references(() => partners.id),
    cippTenantId: varchar('cipp_tenant_id', { length: 255 }).notNull(),
    cippTenantDomain: varchar('cipp_tenant_domain', { length: 255 }),
    cippTenantName: varchar('cipp_tenant_name', { length: 255 }),
    cippDelegatedPrivilegeStatus: text('cipp_delegated_privilege_status'),
    cippExcluded: boolean('cipp_excluded').notNull().default(false),
    orgId: uuid('org_id').references(() => organizations.id),
    ignored: boolean('ignored').notNull().default(false),
    source: varchar('source', { length: 50 }).notNull().default('manual'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_cipp_tenant_mappings_integration_id').on(t.integrationId),
    index('idx_cipp_tenant_mappings_partner_id').on(t.partnerId),
    index('idx_cipp_tenant_mappings_org_id').on(t.orgId),
    // One CIPP tenant per Breeze org (partial in migration: WHERE org_id IS NOT NULL).
    uniqueIndex('uq_cipp_tenant_mappings_org').on(t.integrationId, t.orgId).where(sql`${t.orgId} IS NOT NULL`),
  ],
);

// Deep-data tables (unchanged shape from the former extension, now core).
export const cippGroups = pgTable(
  'cipp_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id').references(() => cippIntegrations.id),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    tenantId: varchar('tenant_id', { length: 255 }).notNull(),
    groupId: varchar('group_id', { length: 255 }).notNull(),
    displayName: varchar('display_name', { length: 255 }),
    description: text('description'),
    groupTypes: jsonb('group_types').notNull().default([]),
    visibility: varchar('visibility', { length: 50 }),
    membershipRule: text('membership_rule'),
    createdOn: timestamp('created_on', { withTimezone: true }),
    updatedOn: timestamp('updated_on', { withTimezone: true }),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_cipp_groups_org_tenant').on(t.orgId, t.tenantId),
    index('idx_cipp_groups_integration_id').on(t.integrationId),
    uniqueIndex('uq_cipp_groups_org_tenant_group').on(t.orgId, t.tenantId, t.groupId),
  ],
);

export const cippLicenses = pgTable(
  'cipp_licenses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id').references(() => cippIntegrations.id),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    tenantId: varchar('tenant_id', { length: 255 }).notNull(),
    // `sku`, not `sku_id`: the sync inserts into `sku` and conflicts on
    // (org_id, tenant_id, sku), and production has always carried that name.
    sku: text('sku').notNull(),
    skuPartNumber: varchar('sku_part_number', { length: 255 }),
    consumed: integer('consumed').notNull().default(0),
    available: integer('available').notNull().default(0),
    warning: integer('warning').notNull().default(0),
    prepaid: integer('prepaid').notNull().default(0),
    state: text('state'),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_cipp_licenses_org_tenant').on(t.orgId, t.tenantId),
    uniqueIndex('uq_cipp_licenses_org_tenant_sku').on(t.orgId, t.tenantId, t.sku),
  ],
);

export const cippDevices = pgTable(
  'cipp_devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id').references(() => cippIntegrations.id),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    tenantId: varchar('tenant_id', { length: 255 }).notNull(),
    deviceId: varchar('device_id', { length: 255 }).notNull(),
    displayName: varchar('display_name', { length: 255 }),
    trustType: varchar('trust_type', { length: 50 }),
    complianceState: varchar('compliance_state', { length: 50 }),
    operatingSystem: varchar('operating_system', { length: 255 }),
    osVersion: varchar('os_version', { length: 255 }),
    model: varchar('model', { length: 255 }),
    manufacturer: varchar('manufacturer', { length: 255 }),
    enrollmentState: varchar('enrollment_state', { length: 50 }),
    enrollmentDate: timestamp('enrollment_date', { withTimezone: true }),
    azureAdDeviceId: text('azure_ad_device_id'),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_cipp_devices_org_tenant').on(t.orgId, t.tenantId),
    uniqueIndex('uq_cipp_devices_org_tenant_device').on(t.orgId, t.tenantId, t.deviceId),
  ],
);

export const cippMfa = pgTable(
  'cipp_mfa',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id').references(() => cippIntegrations.id),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    tenantId: varchar('tenant_id', { length: 255 }).notNull(),
    upn: varchar('upn', { length: 255 }).notNull(),
    displayName: varchar('display_name', { length: 255 }),
    mfaEnabled: boolean('mfa_enabled').notNull().default(false),
    isAdmin: boolean('is_admin').notNull().default(false),
    methods: jsonb('methods').notNull().default([]),
    syncedAt: timestamp('synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_cipp_mfa_org_tenant').on(t.orgId, t.tenantId),
    uniqueIndex('uq_cipp_mfa_org_tenant_upn').on(t.orgId, t.tenantId, t.upn),
  ],
);

export const cippSyncRuns = pgTable(
  'cipp_sync_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id').references(() => cippIntegrations.id),
    orgId: uuid('org_id').references(() => organizations.id),
    tenantId: varchar('tenant_id', { length: 255 }),
    kind: varchar('kind', { length: 50 }).notNull().default('sync'),
    status: varchar('status', { length: 20 }).notNull().default('running'),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [index('idx_cipp_sync_runs_integration_id').on(t.integrationId)],
);

export const cippTechCommands = pgTable(
  'cipp_tech_commands',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id').references(() => cippIntegrations.id),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    tenantId: varchar('tenant_id', { length: 255 }),
    command: varchar('command', { length: 255 }).notNull(),
    status: varchar('status', { length: 20 }).notNull().default('running'),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [index('idx_cipp_tech_commands_org_id').on(t.orgId)],
);