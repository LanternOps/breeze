import { bigint, date, foreignKey, index, integer, pgTable, primaryKey, smallint, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { organizations } from './orgs';
import { snmpDevices } from './snmp';

/**
 * Printer supplies (#13018, spec §5.3). Four tenancy shape 1 tables keyed on the SNMP enrollment
 * (`snmp_device_id`, never `device_id`: these rows do not name a Breeze agent device). Raw values only; decoding
 * (sentinels, percentages, type names) happens at read time.
 *
 * Each table names its enrollment through the composite FK (snmp_device_id, org_id) -> snmp_devices (id, org_id)
 * ON DELETE CASCADE. The migration (2027-02-03-100000-network-printers.sql) also makes it DEFERRABLE INITIALLY
 * IMMEDIATE, which Drizzle cannot express. RLS, forced, with the four breeze_org_isolation_* policies.
 */

/** Current printer state, one row per enrollment that has ever returned printer data. */
export const networkPrinters = pgTable('network_printers', {
  snmpDeviceId: uuid('snmp_device_id').primaryKey(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  serialNumber: varchar('serial_number', { length: 128 }),
  lifeCount: bigint('life_count', { mode: 'number' }),
  lifeCountInstance: varchar('life_count_instance', { length: 200 }),
  detectedErrorState: varchar('detected_error_state', { length: 64 }),
  firstReadingAt: timestamp('first_reading_at', { withTimezone: true }).notNull(),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
}, (table) => ({
  enrollmentOrgFk: foreignKey({
    name: 'network_printers_snmp_device_org_fk',
    columns: [table.snmpDeviceId, table.orgId],
    foreignColumns: [snmpDevices.id, snmpDevices.orgId],
  }).onDelete('cascade'),
  orgIdx: index('network_printers_org_id_idx').on(table.orgId),
}));

/** Current state of one supply slot. `level` and `max_capacity` keep the printer's negative sentinels. */
export const networkPrinterSupplies = pgTable('network_printer_supplies', {
  snmpDeviceId: uuid('snmp_device_id').notNull(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  supplyInstance: varchar('supply_instance', { length: 200 }).notNull(),
  supplyType: smallint('supply_type'),
  description: varchar('description', { length: 255 }),
  colorant: varchar('colorant', { length: 64 }),
  level: integer('level'),
  maxCapacity: integer('max_capacity'),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
}, (table) => ({
  pk: primaryKey({ name: 'network_printer_supplies_pkey', columns: [table.snmpDeviceId, table.supplyInstance] }),
  enrollmentOrgFk: foreignKey({
    name: 'network_printer_supplies_snmp_device_org_fk',
    columns: [table.snmpDeviceId, table.orgId],
    foreignColumns: [snmpDevices.id, snmpDevices.orgId],
  }).onDelete('cascade'),
  orgIdx: index('network_printer_supplies_org_id_idx').on(table.orgId),
}));

/** One page-counter reading per enrollment per UTC day: the highest count and the last serial seen that day. */
export const networkPrinterDailyReadings = pgTable('network_printer_daily_readings', {
  snmpDeviceId: uuid('snmp_device_id').notNull(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  readingDate: date('reading_date').notNull(),
  lifeCount: bigint('life_count', { mode: 'number' }),
  serialNumber: varchar('serial_number', { length: 128 }),
}, (table) => ({
  pk: primaryKey({ name: 'network_printer_daily_readings_pkey', columns: [table.snmpDeviceId, table.readingDate] }),
  enrollmentOrgFk: foreignKey({
    name: 'network_printer_daily_readings_snmp_device_org_fk',
    columns: [table.snmpDeviceId, table.orgId],
    foreignColumns: [snmpDevices.id, snmpDevices.orgId],
  }).onDelete('cascade'),
  orgDateIdx: index('network_printer_daily_readings_org_date_idx').on(table.orgId, table.readingDate),
}));

/** One level reading per supply slot per UTC day: the last raw level and capacity of the day. */
export const networkPrinterSupplyDailyReadings = pgTable('network_printer_supply_daily_readings', {
  snmpDeviceId: uuid('snmp_device_id').notNull(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  supplyInstance: varchar('supply_instance', { length: 200 }).notNull(),
  readingDate: date('reading_date').notNull(),
  level: integer('level'),
  maxCapacity: integer('max_capacity'),
}, (table) => ({
  pk: primaryKey({
    name: 'network_printer_supply_daily_readings_pkey',
    columns: [table.snmpDeviceId, table.supplyInstance, table.readingDate],
  }),
  enrollmentOrgFk: foreignKey({
    name: 'network_printer_supply_daily_readings_snmp_device_org_fk',
    columns: [table.snmpDeviceId, table.orgId],
    foreignColumns: [snmpDevices.id, snmpDevices.orgId],
  }).onDelete('cascade'),
  orgDateIdx: index('network_printer_supply_daily_readings_org_date_idx').on(table.orgId, table.readingDate),
}));
