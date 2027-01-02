import { foreignKey, index, pgTable, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { devices } from './devices';
import { organizations } from './orgs';

/**
 * Receipts for the agent's BitLocker restart events (#12321). One row per
 * (device, event id): a resent event finds its receipt and is acknowledged
 * again without a second audit row. `rejectedReason` marks a malformed event
 * that was acknowledged so it cannot block the agent's queue.
 *
 * Shape 5: device-scoped agent-write table with a denormalized org_id and a
 * direct breeze_has_org_access(org_id) policy (migration
 * 2027-02-19-140000-restart-bitlocker-event-receipts.sql).
 */
export const restartBitLockerEventReceipts = pgTable('restart_bitlocker_event_receipts', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').notNull(),
  /** The agent's event id: 32 lowercase hex characters. */
  eventId: varchar('event_id', { length: 32 }).notNull(),
  outcome: varchar('outcome', { length: 32 }).notNull(),
  rejectedReason: varchar('rejected_reason', { length: 64 }),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({
    columns: [table.deviceId, table.orgId],
    foreignColumns: [devices.id, devices.orgId],
    name: 'restart_bitlocker_event_receipts_device_org_fk',
  }).onDelete('cascade'),
  uniqueIndex('restart_bitlocker_event_receipts_device_event_uq').on(table.deviceId, table.eventId),
  index('restart_bitlocker_event_receipts_org_received_idx').on(table.orgId, table.receivedAt),
  // The observation retention job's age scan (#13202, 2027-02-19-200000).
  index('restart_bitlocker_event_receipts_received_at_idx').on(table.receivedAt),
]);

export type RestartBitLockerEventReceiptRow = typeof restartBitLockerEventReceipts.$inferSelect;
