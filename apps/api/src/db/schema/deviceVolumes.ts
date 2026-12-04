import {
  bigint,
  boolean,
  date,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { organizations } from './orgs';
import { devices } from './devices';

/**
 * One row per device and volume (#13090, spec 6.1): a durable identity for a
 * volume that outlives its `device_disks` row, which `syncDeviceDisks` deletes
 * whenever a report omits the volume.
 *
 * Device state, so `org_id` is the device's org, restamped by the composite FK
 * when the device moves and deleted with the device.
 */
export const deviceVolumes = pgTable('device_volumes', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').notNull(),
  /** `normalizeScanPath(osType, mountPoint)`, the key filesystem analysis uses. */
  volumeKey: varchar('volume_key', { length: 255 }).notNull(),
  /** As last reported, for display. */
  mountPoint: varchar('mount_point', { length: 255 }).notNull(),
  fsType: varchar('fs_type', { length: 50 }),
  backingDevice: varchar('backing_device', { length: 255 }),
  isOsVolume: boolean('is_os_volume'),
  /** UTC day, `YYYY-MM-DD`. */
  firstRecordedOn: date('first_recorded_on', { mode: 'string' }).notNull(),
  /** UTC day, `YYYY-MM-DD`. */
  lastRecordedOn: date('last_recorded_on', { mode: 'string' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({
    columns: [table.deviceId, table.orgId],
    foreignColumns: [devices.id, devices.orgId],
    name: 'device_volumes_device_org_fk',
  }).onUpdate('cascade').onDelete('cascade'),
  uniqueIndex('device_volumes_device_key_uq').on(table.deviceId, table.volumeKey),
  index('device_volumes_org_idx').on(table.orgId),
  // Target of device_volume_usage_daily_volume_device_fk.
  uniqueIndex('device_volumes_id_device_uq').on(table.id, table.deviceId),
]);

/**
 * One row per volume per UTC day (#13090, spec 6.2). Insert-only; the primary
 * key makes the recording insert safe to retry (`ON CONFLICT DO NOTHING`).
 * Bytes, not GB: the canonical unit for a table kept for years.
 */
export const deviceVolumeUsageDaily = pgTable('device_volume_usage_daily', {
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').notNull(),
  volumeId: uuid('volume_id').notNull(),
  /** UTC day the API received the report, `YYYY-MM-DD`. */
  sampleDay: date('sample_day', { mode: 'string' }).notNull(),
  /** When the API received the report. */
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  totalBytes: bigint('total_bytes', { mode: 'number' }).notNull(),
  usedBytes: bigint('used_bytes', { mode: 'number' }).notNull(),
  freeBytes: bigint('free_bytes', { mode: 'number' }).notNull(),
}, (table) => [
  primaryKey({ name: 'device_volume_usage_daily_pkey', columns: [table.volumeId, table.sampleDay] }),
  foreignKey({
    columns: [table.deviceId, table.orgId],
    foreignColumns: [devices.id, devices.orgId],
    name: 'device_volume_usage_daily_device_org_fk',
  }).onUpdate('cascade').onDelete('cascade'),
  // The volume must belong to this row's device (FK checks ignore RLS, so a key on
  // volume_id alone would accept another device's or org's volume). DEFERRABLE
  // INITIALLY IMMEDIATE is declared in the migration; Drizzle cannot express it.
  foreignKey({
    columns: [table.volumeId, table.deviceId],
    foreignColumns: [deviceVolumes.id, deviceVolumes.deviceId],
    name: 'device_volume_usage_daily_volume_device_fk',
  }).onUpdate('no action').onDelete('cascade'),
  index('device_volume_usage_daily_sample_day_idx').on(table.sampleDay),
  index('device_volume_usage_daily_device_idx').on(table.deviceId),
  index('device_volume_usage_daily_org_idx').on(table.orgId),
]);

export type DeviceVolume = typeof deviceVolumes.$inferSelect;
export type NewDeviceVolume = typeof deviceVolumes.$inferInsert;
export type DeviceVolumeUsageDay = typeof deviceVolumeUsageDaily.$inferSelect;
export type NewDeviceVolumeUsageDay = typeof deviceVolumeUsageDaily.$inferInsert;
