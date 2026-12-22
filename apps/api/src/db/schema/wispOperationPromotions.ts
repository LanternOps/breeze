// apps/api/src/db/schema/wispOperationPromotions.ts
import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { WispPromotionRevokeVia } from '@breeze/shared';
import { organizations } from './orgs';

/**
 * #12956 W03a (wave map C12; plan D2): a Wisp promotion of one operation for
 * one org, earned on that org's own proven record and approved by two
 * different people. Created by `2027-02-02-140000-wisp-operation-promotions.sql`;
 * this file is for queries only (the migration is the source of truth).
 *
 * Validity is derived when read: unrevoked, bound to the current partner
 * baseline triage agent (`agentId`), and no adverse Wisp attempt for
 * (org, op) newer than `promotedAt`.
 *
 * Writers, enforced by `wisp_operation_promotions_guard()`:
 *  - the promotion executor inserts, in system scope, an unrevoked row;
 *  - a revoke writes the four `revoked*` columns once, from NULL: outside
 *    system scope only as `operator` naming the signed-in person, in system
 *    scope as `operator` with a person, as `org_merge`, or (W03b,
 *    `2027-02-02-160400-wisp-operation-promotions-late-failure.sql`) as
 *    `late_failure` with no person;
 *  - only system scope (tenant erasure) deletes.
 *
 * `agentId`, `promotingIntentId` and the three user ids carry no FK: they are
 * historical copies that must outlive the rows they name.
 */
export const wispOperationPromotions = pgTable('wisp_operation_promotions', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').notNull(),
  opKey: text('op_key').notNull(),
  promotingIntentId: uuid('promoting_intent_id').notNull().unique(),
  requestedByUserId: uuid('requested_by_user_id').notNull(),
  approvedByUserId: uuid('approved_by_user_id').notNull(),
  promotedAt: timestamp('promoted_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedByUserId: uuid('revoked_by_user_id'),
  revokedVia: text('revoked_via').$type<WispPromotionRevokeVia>(),
  revokedReason: text('revoked_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  check(
    'wisp_operation_promotions_op_key_chk',
    sql`char_length(${t.opKey}) BETWEEN 1 AND 200 AND ${t.opKey} = 'manage_services:restart'`,
  ),
  check(
    'wisp_operation_promotions_distinct_people_chk',
    sql`${t.requestedByUserId} <> ${t.approvedByUserId}`,
  ),
  check(
    'wisp_operation_promotions_revoked_via_chk',
    sql`${t.revokedVia} IS NULL OR ${t.revokedVia} IN ('operator', 'org_merge', 'late_failure')`,
  ),
  check(
    'wisp_operation_promotions_revoked_reason_chk',
    sql`${t.revokedReason} IS NULL OR char_length(${t.revokedReason}) BETWEEN 1 AND 500`,
  ),
  check(
    'wisp_operation_promotions_revoke_shape_chk',
    sql`(${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL AND ${t.revokedVia} IS NULL AND ${t.revokedReason} IS NULL)
      OR (${t.revokedAt} IS NOT NULL AND ${t.revokedVia} IS NOT NULL AND ${t.revokedReason} IS NOT NULL
          AND (${t.revokedVia} <> 'operator' OR ${t.revokedByUserId} IS NOT NULL)
          AND (${t.revokedVia} <> 'late_failure' OR ${t.revokedByUserId} IS NULL))`,
  ),
  uniqueIndex('wisp_operation_promotions_one_active_uq')
    .on(t.orgId, t.opKey)
    .where(sql`${t.revokedAt} IS NULL`),
  index('wisp_operation_promotions_org_op_promoted_idx').on(t.orgId, t.opKey, t.promotedAt.desc()),
]);

export type WispOperationPromotion = typeof wispOperationPromotions.$inferSelect;
export type NewWispOperationPromotion = typeof wispOperationPromotions.$inferInsert;
