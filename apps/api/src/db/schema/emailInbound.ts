import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, varchar, timestamp, jsonb, boolean, integer, uniqueIndex, index, check } from 'drizzle-orm/pg-core';
import type {
  DomainCheckStatus,
  DomainVerificationClearedReason,
  DomainVerificationMethod,
} from '@breeze/shared/types/customerDomains';
import { partners } from './orgs';
import { tickets } from './portal';
import { users } from './users';
import type { DomainVerificationEvidence } from '../../services/portalDomainVerification/types';
import type { InboundLoopFacts } from '../../services/inboundEmail/loopFacts';
import type { NormalizedInboundEmail } from '../../services/inboundEmail/types';
import type { MailboxGenerationContext } from '../../services/inboundEmailQueue';

// Shape 3 (partner-axis). Audit trail + dead-letter/review queue for inbound mail.
// partner_id is nullable: rows whose recipient resolves to no partner are logged
// with parse_status='ignored' and a null partner_id (system-scope writes only).
export const ticketEmailInbound = pgTable('ticket_email_inbound', {
  id: uuid('id').primaryKey().defaultRandom(),
  partnerId: uuid('partner_id').references(() => partners.id),
  provider: varchar('provider', { length: 50 }).notNull(),
  providerMessageId: text('provider_message_id').notNull(),
  fromAddress: text('from_address'),
  toAddress: text('to_address'),
  subject: text('subject'),
  messageId: text('message_id'),
  inReplyTo: text('in_reply_to'),
  references: text('references'),
  parseStatus: varchar('parse_status', { length: 20 }).notNull(),
  ticketId: uuid('ticket_id').references(() => tickets.id, { onDelete: 'set null' }),
  error: text('error'),
  raw: jsonb('raw'),
  // W07 (#4176): normalized loop signals {v:1,...} kept at intake; NULL =
  // ingested before W07, which an AI reply treats as unknown (a hold).
  loopHeaders: jsonb('loop_headers').$type<InboundLoopFacts | null>(),
  // W07 (#4176): true when intake's sender verdict names the sender
  // (`verdictNamesSender`: verified AND a provenance that authenticated the From
  // domain). NULL = not recorded, which an AI reply treats as unknown (a hold).
  // 2027-02-11-100730-ticket-email-inbound-sender-verified.sql
  senderVerified: boolean('sender_verified'),
  createdAt: timestamp('created_at').defaultNow().notNull()
}, (t) => [
  uniqueIndex('ticket_email_inbound_provider_msg_uq').on(t.partnerId, t.providerMessageId),
  index('ticket_email_inbound_review_idx').on(t.partnerId, t.parseStatus, t.createdAt),
  // W07 (#4176): 2027-02-11-100710-ticket-email-inbound-ticket-idx.sql
  index('ticket_email_inbound_ticket_created_idx').on(t.ticketId, t.createdAt).where(sql`ticket_id IS NOT NULL`)
]);

// Mail that is accepted and not finished: one row per message, deleted in the
// transaction that writes its outcome. System-only (forced RLS, no tenant policy):
// the content is unscreened and its partner may be unknown. partner_id is for the
// partner purge and the thread order, never authority. The column notes are in
// 2027-03-02-130000-ticket-email-intake.sql; the rules in services/inboundEmail/intake.ts.
export const ticketEmailIntake = pgTable('ticket_email_intake', {
  id: uuid('id').primaryKey().defaultRandom(),
  partnerId: uuid('partner_id').references(() => partners.id, { onDelete: 'cascade' }),
  provider: varchar('provider', { length: 50 }).notNull(),
  providerMessageId: text('provider_message_id').notNull(),
  dedupeKey: text('dedupe_key').notNull(),
  threadKeys: text('thread_keys').array().notNull().default(sql`'{}'`),
  email: jsonb('email').$type<NormalizedInboundEmail>().notNull(),
  mailboxGeneration: jsonb('mailbox_generation').$type<MailboxGenerationContext>(),
  receivedAt: timestamp('received_at', { withTimezone: true }).defaultNow().notNull(),
  storedAt: timestamp('stored_at', { withTimezone: true }).defaultNow().notNull(),
  attempts: integer('attempts').notNull().default(0),
  fileFetchFailures: integer('file_fetch_failures').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
  claimToken: uuid('claim_token'),
  claimedUntil: timestamp('claimed_until', { withTimezone: true }),
  lastError: text('last_error')
}, (t) => [
  uniqueIndex('ticket_email_intake_dedupe_uq').on(t.dedupeKey),
  index('ticket_email_intake_due_idx').on(t.nextAttemptAt),
  index('ticket_email_intake_order_idx').on(t.partnerId, t.receivedAt),
  check('ticket_email_intake_claim_chk', sql`(claim_token IS NULL) = (claimed_until IS NULL)`)
]);

// Model-B seam: empty in v1; the custom-domain wizard manages it later.
export const partnerInboundDomains = pgTable('partner_inbound_domains', {
  id: uuid('id').primaryKey().defaultRandom(),
  partnerId: uuid('partner_id').notNull().references(() => partners.id),
  domain: varchar('domain', { length: 255 }).notNull(),
  provider: varchar('provider', { length: 50 }).notNull(),
  providerDomainId: text('provider_domain_id'),
  verificationStatus: varchar('verification_status', { length: 20 }).notNull().default('pending'),
  dnsRecords: jsonb('dns_records'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  verifiedAt: timestamp('verified_at')
}, (t) => [
  uniqueIndex('partner_inbound_domains_domain_uq').on(t.domain),
  index('partner_inbound_domains_partner_idx').on(t.partnerId)
]);

// Phase 5: sender-domain -> customer-org routing for email-to-ticket.
// Shape 3 (partner-axis) + denormalized org_id. The composite FK
// (org_id, partner_id) -> organizations(id, partner_id) is enforced in SQL only
// (Drizzle references() is single-column); see the 2026-06-20-a migration.
export const customerEmailDomains = pgTable('customer_email_domains', {
  id: uuid('id').primaryKey().defaultRandom(),
  partnerId: uuid('partner_id').notNull().references(() => partners.id),
  orgId: uuid('org_id').notNull(),
  domain: varchar('domain', { length: 255 }).notNull(),
  autoCreateContact: boolean('auto_create_contact').notNull().default(true),
  isActive: boolean('is_active').notNull().default(true),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  // Portal registration W5 (#11382, plan D2): ownership verification. CHECKs,
  // the clear-on-repoint trigger and the org-merge exemption live in
  // 2027-01-22-233700-portal-domain-verification.sql. Only a live checker
  // `pass` writes verified_at (inv. 2).
  verificationToken: text('verification_token'),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  verifiedMethod: text('verified_method').$type<DomainVerificationMethod>(),
  verifiedEvidence: jsonb('verified_evidence').$type<DomainVerificationEvidence>(),
  verifiedByUserId: uuid('verified_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
  lastPassedAt: timestamp('last_passed_at', { withTimezone: true }),
  lastCheckStatus: text('last_check_status').$type<DomainCheckStatus>(),
  checkFailures: integer('check_failures').notNull().default(0),
  clearedAt: timestamp('cleared_at', { withTimezone: true }),
  clearedReason: text('cleared_reason').$type<DomainVerificationClearedReason>()
}, (t) => [
  uniqueIndex('customer_email_domains_partner_domain_uq').on(t.partnerId, t.domain),
  index('customer_email_domains_lookup_idx').on(t.partnerId, t.isActive),
  // D4: a domain is verified for at most one org, platform-wide.
  uniqueIndex('customer_email_domains_verified_domain_uq').on(sql`lower(${t.domain})`).where(sql`verified_at IS NOT NULL`)
]);
