import { sql } from 'drizzle-orm';
import {
  char, check, foreignKey, index, integer, pgTable, timestamp, unique, uniqueIndex, uuid, varchar,
} from 'drizzle-orm/pg-core';
import { organizations } from './orgs';
import { devices } from './devices';

/**
 * Per-person Breeze Assist credentials (#13240 W04, spec §4). One row per
 * minted credential: the device, the OS account it was minted for, and the
 * sha256 of the credential (`brz_p_` prefix); the plaintext is never stored.
 *
 * Tenancy shape 1 (direct org_id, RLS enabled + forced). Migration:
 * 2027-02-11-100900-helper-principal-tokens.sql. Deleted on a device org move
 * (BEFORE trigger breeze_helper_principal_tokens_device_moved, and
 * CORE_DEVICE_ORG_MOVE_DELETE_TABLES) and on device delete.
 *
 * `agentId` and `ownershipEpoch` are the install binding, copied from the
 * device at mint: a credential is live only while both still equal the
 * device's current values (services/helperPrincipalTokens.ts).
 */
export const helperPrincipalTokens = pgTable('helper_principal_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  deviceId: uuid('device_id').notNull(),
  agentId: varchar('agent_id', { length: 64 }).notNull(),
  ownershipEpoch: integer('ownership_epoch').notNull(),
  /** `win:<SID>`, `mac:<GeneratedUID>` or `lin:<uid>:<account epoch>`. */
  principalKey: varchar('principal_key', { length: 200 }).notNull(),
  principalKind: varchar('principal_kind', { length: 20 }).notNull(),
  /** Display text only; never used to decide ownership. */
  displayUsername: varchar('display_username', { length: 256 }),
  winSessionId: integer('win_session_id'),
  tokenHash: char('token_hash', { length: 64 }).notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokeReason: varchar('revoke_reason', { length: 40 }),
}, (table) => [
  unique('helper_principal_tokens_token_hash_uniq').on(table.tokenHash),
  foreignKey({ name: 'helper_principal_tokens_device_fk', columns: [table.deviceId, table.orgId],
    foreignColumns: [devices.id, devices.orgId] }).onDelete('cascade'),
  uniqueIndex('helper_principal_tokens_live_owner_uq').on(table.deviceId, table.principalKey).where(sql`revoked_at IS NULL`),
  index('helper_principal_tokens_device_idx').on(table.deviceId),
  index('helper_principal_tokens_org_idx').on(table.orgId),
  index('helper_principal_tokens_retention_idx').on(sql`coalesce(${table.revokedAt}, ${table.expiresAt})`),
  check('helper_principal_tokens_kind_chk', sql`principal_kind IN ('windows_sid', 'macos_guid', 'linux_uid')`),
]);

export type HelperPrincipalTokenRow = typeof helperPrincipalTokens.$inferSelect;
