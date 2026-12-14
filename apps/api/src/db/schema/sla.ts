import {
  check,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organizations } from './orgs';
import { devices } from './devices';

export const backupSlaConfigs = pgTable(
  'backup_sla_configs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id),
    name: varchar('name', { length: 200 }).notNull(),
    rpoTargetMinutes: integer('rpo_target_minutes').notNull(),
    rtoTargetMinutes: integer('rto_target_minutes').notNull(),
    targetDevices: jsonb('target_devices').$type<string[]>().default([]),
    targetGroups: jsonb('target_groups').$type<string[]>().default([]),
    seedOverdueGraceDays: integer('seed_overdue_grace_days').notNull().default(30),
    alertOnBreach: boolean('alert_on_breach').notNull().default(true),
    isActive: boolean('is_active').notNull().default(true),
    // Stamped by the SLA worker after it checks this config's targets. NULL =
    // never evaluated, so the dashboard reports it as not measured, not 100%.
    lastEvaluatedAt: timestamp('last_evaluated_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    seedGraceChk: check('backup_sla_configs_seed_grace_chk', sql`${table.seedOverdueGraceDays} BETWEEN 1 AND 365`),
    orgIdx: index('sla_configs_org_idx').on(table.orgId),
  })
);

export const backupSlaEvents = pgTable(
  'backup_sla_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orgId: uuid('org_id')
      .notNull()
      .references(() => organizations.id),
    slaConfigId: uuid('sla_config_id')
      .notNull()
      .references(() => backupSlaConfigs.id),
    deviceId: uuid('device_id').references(() => devices.id),
    eventType: varchar('event_type', { length: 30 }).notNull(),
    details: jsonb('details'),
    notificationHeld: boolean('notification_held').notNull().default(false),
    detectedAt: timestamp('detected_at').defaultNow().notNull(),
    resolvedAt: timestamp('resolved_at'),
  },
  (table) => ({
    orgIdx: index('sla_events_org_idx').on(table.orgId),
    configIdx: index('sla_events_config_idx').on(table.slaConfigId),
    deviceIdx: index('sla_events_device_idx').on(table.deviceId),
  })
);
