import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Request records for organization erasure and merge jobs (see
 * services/orgJobRequests.ts and
 * migrations/2027-02-15-120000-org-job-requests.sql).
 *
 * Tenancy: none. Deliberately no org_id column and no foreign key to
 * organizations: the row outlives the organization the erasure deletes.
 * Forced RLS, one system-only policy; breeze_app may SELECT/INSERT/UPDATE.
 */
export const ORG_JOB_REQUEST_KINDS = ['tenant_erasure', 'org_merge'] as const;
export type OrgJobRequestKind = (typeof ORG_JOB_REQUEST_KINDS)[number];

export const ORG_JOB_REQUEST_BASES = [
  'platform_admin',
  'org_merge',
  'merge_shell',
  'archive_purge',
  'evidence_hold_release',
] as const;
export type OrgJobRequestBasis = (typeof ORG_JOB_REQUEST_BASES)[number];

/** How a claimed request ended. A closed request is never claimable again. */
export const ORG_JOB_REQUEST_OUTCOMES = ['completed', 'refused', 'failed'] as const;
export type OrgJobRequestOutcome = (typeof ORG_JOB_REQUEST_OUTCOMES)[number];

export const orgJobRequests = pgTable('org_job_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: text('kind').$type<OrgJobRequestKind>().notNull(),
  subjectOrgId: uuid('subject_org_id').notNull(),
  survivorOrgId: uuid('survivor_org_id'),
  subjectPartnerId: uuid('subject_partner_id'),
  requestedBy: uuid('requested_by'),
  basis: text('basis').$type<OrgJobRequestBasis>().notNull(),
  confirmation: text('confirmation'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
  claimedByJob: text('claimed_by_job'),
  /** Last sign of life of the erasure that holds the claim (services/erasurePulse.ts). */
  aliveAt: timestamp('alive_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  outcome: text('outcome').$type<OrgJobRequestOutcome>(),
  outcomeReason: text('outcome_reason'),
}, (table) => ({
  subjectIdx: index('org_job_requests_subject_idx').on(table.subjectOrgId, table.kind),
}));
