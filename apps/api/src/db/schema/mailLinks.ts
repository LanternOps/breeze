import { sql } from 'drizzle-orm';
import { check, index, pgTable, smallint, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { portalUsers } from './portal';
import { users } from './users';

export const MAIL_LINK_PURPOSES = [
  'password_reset',
  'signup',
  'staff_invite',
  'portal_invite',
  'portal_password_reset',
  'portal_self_register',
] as const;
export type MailLinkPurpose = (typeof MAIL_LINK_PURPOSES)[number];

/**
 * none: whoever made the link delivers it. waiting: a mail is owed. sending: an
 * attempt holds the claim. sent: handed to the mail transport. failed: no mail
 * went out, or it could not be confirmed, and there is no further attempt.
 */
export const MAIL_LINK_MAIL_STATES = ['none', 'waiting', 'sending', 'sent', 'failed'] as const;
export type MailLinkMailState = (typeof MAIL_LINK_MAIL_STATES)[number];

/**
 * One request for a link sent by mail (migration
 * `2027-03-03-100100-mail-links.sql`, which describes the columns).
 *
 * RLS: system-only (forced; one `breeze.scope = 'system'` policy). No org_id.
 * Invitation rows follow their account through the ON DELETE CASCADE foreign
 * keys; the others name no account and are deleted when their link expires.
 * Read and written only by services/mailLinks.
 */
export const mailLinks = pgTable(
  'mail_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    purpose: varchar('purpose', { length: 32 }).$type<MailLinkPurpose>().notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    portalUserId: uuid('portal_user_id').references(() => portalUsers.id, { onDelete: 'cascade' }),
    addressDigest: varchar('address_digest', { length: 64 }),
    tokenHash: varchar('token_hash', { length: 64 }),
    payload: text('payload'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    mailState: varchar('mail_state', { length: 16 }).$type<MailLinkMailState>().notNull().default('waiting'),
    mailSends: smallint('mail_sends').notNull().default(0),
    mailClaim: uuid('mail_claim'),
    mailClaimedAt: timestamp('mail_claimed_at', { withTimezone: true }),
    mailNotBefore: timestamp('mail_not_before', { withTimezone: true }),
    mailUntil: timestamp('mail_until', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    tokenHashUq: uniqueIndex('mail_links_token_hash_uq').on(t.tokenHash).where(sql`${t.tokenHash} IS NOT NULL`),
    userIdx: index('mail_links_user_idx').on(t.userId).where(sql`${t.userId} IS NOT NULL`),
    portalUserIdx: index('mail_links_portal_user_idx').on(t.portalUserId).where(sql`${t.portalUserId} IS NOT NULL`),
    addressIdx: index('mail_links_address_idx').on(t.addressDigest, t.purpose).where(sql`${t.addressDigest} IS NOT NULL`),
    mailOpenIdx: index('mail_links_mail_open_idx').on(t.createdAt).where(sql`${t.mailState} IN ('waiting', 'sending')`),
    expiresIdx: index('mail_links_expires_idx').on(t.expiresAt),
    purposeCheck: check('mail_links_purpose_chk', sql`${t.purpose} IN ('password_reset', 'signup', 'staff_invite', 'portal_invite', 'portal_password_reset', 'portal_self_register')`),
    subjectCheck: check('mail_links_subject_chk', sql`(${t.purpose} = 'staff_invite') = (${t.userId} IS NOT NULL) AND (${t.purpose} = 'portal_invite') = (${t.portalUserId} IS NOT NULL) AND (${t.purpose} IN ('staff_invite', 'portal_invite')) = (${t.addressDigest} IS NULL)`),
    addressDigestCheck: check('mail_links_address_digest_chk', sql`${t.addressDigest} ~ '^[0-9a-f]{64}$'`),
    tokenHashCheck: check('mail_links_token_hash_chk', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
    payloadCheck: check('mail_links_payload_chk', sql`length(${t.payload}) <= 65536`),
    mailStateCheck: check('mail_links_mail_state_chk', sql`${t.mailState} IN ('none', 'waiting', 'sending', 'sent', 'failed')`),
    mailClaimCheck: check('mail_links_mail_claim_chk', sql`(${t.mailState} = 'sending') = (${t.mailClaim} IS NOT NULL)`),
    mailSendsCheck: check('mail_links_mail_sends_chk', sql`${t.mailSends} BETWEEN 0 AND 2`),
  }),
);

export type MailLinkRow = typeof mailLinks.$inferSelect;
