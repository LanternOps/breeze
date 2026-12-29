import type { AssistRequestEntryPoint } from '@breeze/shared';
import { sql } from 'drizzle-orm';
import {
  bigint, boolean, check, foreignKey, index, integer, pgSequence, pgTable,
  timestamp, uniqueIndex, uuid, varchar, type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { aiSessions } from './ai';
import { devices } from './devices';
import { organizations } from './orgs';
import { tickets } from './portal';

export const assistRequestActivitySeq = pgSequence('assist_request_activity_seq');

export const assistRequests = pgTable('assist_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  ticketId: uuid('ticket_id').notNull().unique(),
  originDeviceId: uuid('origin_device_id').references(() => devices.id, { onDelete: 'set null' }),
  originAgentId: varchar('origin_agent_id', { length: 64 }).notNull(),
  originOwnershipEpoch: integer('origin_ownership_epoch').notNull(),
  ownerKey: varchar('owner_key', { length: 200 }).notNull(),
  ownerKind: varchar('owner_kind', { length: 20 }).$type<'windows_sid' | 'macos_guid' | 'linux_uid'>().notNull(),
  ownerDisplayName: varchar('owner_display_name', { length: 256 }),
  entryPoint: varchar('entry_point', { length: 10 }).$type<AssistRequestEntryPoint>().notNull(),
  aiSessionId: uuid('ai_session_id').references(() => aiSessions.id, { onDelete: 'set null' }),
  wantsPerson: boolean('wants_person').notNull().default(false),
  blocking: boolean('blocking').notNull().default(false),
  contactHint: varchar('contact_hint', { length: 200 }),
  clientNonce: uuid('client_nonce').notNull(),
  foldedIntoRequestId: uuid('folded_into_request_id').references((): AnyPgColumn => assistRequests.id, { onDelete: 'set null' }),
  staffActivitySeq: bigint('staff_activity_seq', { mode: 'bigint' }).notNull().default(0n),
  readSeq: bigint('read_seq', { mode: 'bigint' }).notNull().default(0n),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({
    name: 'assist_requests_ticket_org_fk',
    columns: [t.ticketId, t.orgId],
    foreignColumns: [tickets.id, tickets.orgId],
  }).onDelete('cascade'),
  uniqueIndex('assist_requests_nonce_uq').on(t.originAgentId, t.originOwnershipEpoch, t.ownerKey, t.clientNonce),
  index('assist_requests_owner_idx').on(t.originDeviceId, t.originAgentId, t.originOwnershipEpoch, t.ownerKey),
  index('assist_requests_org_idx').on(t.orgId),
  index('assist_requests_folded_idx').on(t.foldedIntoRequestId).where(sql`${t.foldedIntoRequestId} IS NOT NULL`),
  check('assist_requests_entry_point_chk', sql`${t.entryPoint} IN ('form', 'chat', 'technician')`),
  check('assist_requests_owner_kind_chk', sql`${t.ownerKind} IN ('windows_sid', 'macos_guid', 'linux_uid')`),
  check('assist_requests_key_kind_chk', sql`
    (${t.ownerKind} = 'windows_sid' AND ${t.ownerKey} LIKE 'win:_%')
    OR (${t.ownerKind} = 'macos_guid' AND ${t.ownerKey} LIKE 'mac:_%')
    OR (${t.ownerKind} = 'linux_uid' AND ${t.ownerKey} LIKE 'lin:_%')
  `),
]);
