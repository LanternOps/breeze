import { pgTable, uuid, varchar, text, timestamp, jsonb, pgEnum, integer, boolean, bigserial, bigint } from 'drizzle-orm/pg-core';
import { ACTOR_TYPES, AUDIT_RESULTS } from '@breeze/shared';
import { organizations } from './orgs';

// 'agent' is the Go device agent; 'ai_agent' is the autonomous AI agent
// principal (wave 3). They are different actors and must stay distinguishable
// in the audit trail. Values come from @breeze/shared so the DB enum, the
// shared union, the validators, the AI tool schemas and the OpenAPI spec all
// widen together. NOTE: this does not author the Postgres type — that is
// hand-written SQL in migrations/, so a new value still needs an
// `ALTER TYPE ... ADD VALUE` migration alongside the constant (#3908).
export const actorTypeEnum = pgEnum('actor_type', ACTOR_TYPES);
export const auditResultEnum = pgEnum('audit_result', AUDIT_RESULTS);
export const initiatedByEnum = pgEnum('initiated_by_type', ['manual', 'ai', 'automation', 'policy', 'schedule', 'agent', 'integration']);

export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').references(() => organizations.id),
  // Partner attribution for partner-scoped events (#7696). Set ONLY when
  // org_id IS NULL (CHECK audit_logs_partner_only_without_org_chk); read by the
  // SELECT-only `audit_logs_partner_scope_select` policy. Deliberately no FK to
  // partners — see migration 2026-12-05-110000-audit-logs-partner-scope.sql.
  partnerId: uuid('partner_id'),
  timestamp: timestamp('timestamp').defaultNow().notNull(),
  actorType: actorTypeEnum('actor_type').notNull(),
  actorId: uuid('actor_id').notNull(),
  actorEmail: varchar('actor_email', { length: 255 }),
  action: varchar('action', { length: 100 }).notNull(),
  resourceType: varchar('resource_type', { length: 50 }).notNull(),
  resourceId: uuid('resource_id'),
  resourceName: varchar('resource_name', { length: 255 }),
  details: jsonb('details'),
  ipAddress: varchar('ip_address', { length: 45 }),
  userAgent: text('user_agent'),
  result: auditResultEnum('result').notNull(),
  errorMessage: text('error_message'),
  checksum: varchar('checksum', { length: 128 }),
  prevChecksum: varchar('prev_checksum', { length: 128 }),
  initiatedBy: initiatedByEnum('initiated_by'),
});

// Side table for the tamper-evidence chain (issue #1002). Written ONLY by the
// deferred commit-time seal trigger (see migration 2026-06-11-h, issue #1002) — application
// code never inserts here directly. chain_seq is the chain order; the legacy
// checksum/prev_checksum columns on audit_logs are vestigial (content-only /
// NULL for new rows).
export const auditLogChain = pgTable('audit_log_chain', {
  chainSeq: bigserial('chain_seq', { mode: 'number' }).primaryKey(),
  auditId: uuid('audit_id').notNull().references(() => auditLogs.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
  contentChecksum: varchar('content_checksum', { length: 128 }).notNull(),
  prevChainChecksum: varchar('prev_chain_checksum', { length: 128 }),
  chainChecksum: varchar('chain_checksum', { length: 128 }).notNull(),
  sealedAt: timestamp('sealed_at', { withTimezone: true }).notNull().defaultNow(),
});

// External-anchor snapshots for the audit chain (issue #916). Append-only:
// breeze_app may INSERT but never UPDATE/DELETE (enforced via grants + the
// audit_chain_anchor_immutable trigger in migration 2026-06-13-c). Each row
// snapshots the audit_log_chain head (seq + checksum) and entry count for one
// org at a point in time so a forged-chain-after-DELETE — which leaves
// audit_log_verify_chain internally consistent — is still detectable as a
// backwards move / shrink against the last anchor. signature/signingKeyId are
// the app-layer Ed25519 seam (NULL when AUDIT_ANCHOR_SIGNING is not configured).
export const auditChainAnchors = pgTable('audit_chain_anchors', {
  anchorSeq: bigserial('anchor_seq', { mode: 'number' }).primaryKey(),
  orgId: uuid('org_id').references(() => organizations.id, { onDelete: 'cascade' }),
  headChainSeq: bigint('head_chain_seq', { mode: 'number' }).notNull(),
  headChainChecksum: varchar('head_chain_checksum', { length: 128 }),
  entryCount: bigint('entry_count', { mode: 'number' }).notNull(),
  signature: text('signature'),
  signingKeyId: varchar('signing_key_id', { length: 128 }),
  anchoredAt: timestamp('anchored_at', { withTimezone: true }).notNull().defaultNow(),
});

export const auditRetentionPolicies = pgTable('audit_retention_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  // Unique per org (migration 2026-10-08-100700) so upsertOrgAuditRetentionPolicy
  // can use a real ON CONFLICT — see that service for why the earlier
  // SELECT...FOR UPDATE approach was not actually race-safe.
  orgId: uuid('org_id').notNull().unique().references(() => organizations.id, { onDelete: 'cascade' }),
  retentionDays: integer('retention_days').notNull().default(365),
  archiveToS3: boolean('archive_to_s3').notNull().default(false),
  lastCleanupAt: timestamp('last_cleanup_at'),
  // A shortened window waiting out its grace period (migration
  // 2027-02-15-100800). `retentionDays` stays the enforced window until the
  // audit retention job applies this one at `pendingEffectiveAt`. Both set or
  // both null (CHECK audit_retention_policies_pending_pair_chk).
  pendingRetentionDays: integer('pending_retention_days'),
  pendingEffectiveAt: timestamp('pending_effective_at', { withTimezone: true }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
});
