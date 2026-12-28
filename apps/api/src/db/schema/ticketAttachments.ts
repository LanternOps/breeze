import { sql } from 'drizzle-orm';
import { pgTable, uuid, varchar, text, integer, char, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { tickets, ticketComments } from './portal';
import { organizations } from './orgs';
import { users, bytea } from './users';
import { assistRequests } from './assistRequests';
import { aiRunArtifacts } from './aiWorkspace';

/**
 * Ticket comment attachments (W08, #3902). Shape 1 (direct org_id). Bytes are
 * either in S3 (storage_backend='s3', storage_key) or inline (storage_backend
 * ='db', data). comment_id NULL means "pending upload" (spec D2); never a
 * product concept of a ticket-level attachment.
 *
 * NEVER select `data` outside the content route — use ATTACHMENT_META_COLUMNS.
 * routes/tickets/tickets.test.ts asserts the feed query's compiled SQL.
 */
export const ticketAttachments = pgTable('ticket_attachments', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  ticketId: uuid('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
  commentId: uuid('comment_id').references(() => ticketComments.id, { onDelete: 'cascade' }),
  assistRequestId: uuid('assist_request_id').references(() => assistRequests.id, { onDelete: 'set null' }),
  uploadedByUserId: uuid('uploaded_by_user_id').references(() => users.id, { onDelete: 'set null' }),
  storageBackend: varchar('storage_backend', { length: 8 })
    .$type<'s3' | 'db' | 'artifact'>().notNull(),
  storageKey: text('storage_key'),
  data: bytea('data'),
  contentType: varchar('content_type', { length: 64 }).notNull(),
  byteSize: integer('byte_size').notNull(),
  originalFilename: varchar('original_filename', { length: 255 }).notNull(),
  sha256: char('sha256', { length: 64 }).notNull(),
  /**
   * The `ai_run_artifacts` row that owns this attachment's bytes, for a
   * `storage_backend = 'artifact'` row (execution-plane spec §6.3). NULL for
   * every uploaded attachment — and ALSO null on an artifact-backed row whose
   * artifact has since expired (ON DELETE SET NULL), which the content route
   * answers 410 for. Never dereference it without handling that.
   *
   * The FK itself is created by 2026-10-16-192900-artifact-attachments.sql; the
   * `.references()` here is the Drizzle-side declaration of that same
   * constraint. (Its sibling on `report_runs` is deliberately SQL-only — that
   * module IS in a real cycle, because `aiWorkspace` imports `aiAgents`, which
   * imports `reports` for `reportRuns`. Nothing reaches back into this module,
   * so no such workaround is needed here; verified by `tsc`.)
   */
  artifactId: uuid('artifact_id').references(() => aiRunArtifacts.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  attachedAt: timestamp('attached_at', { withTimezone: true }),
  /**
   * Ticket import (#8313 W1; spec 2026-10-19 §4.2): set only on a row an
   * import wrote. `migrationWindowId` is the writing window (FK-less, like
   * tickets.migration_window_id), `originPrincipalId` the window's principal
   * (FK-less, like ticket_comments.origin_principal_id) and `importSourceId`
   * the source's attachment id, the resume key, unique per principal.
   * ticket_attachments_import_shape_chk: the source id and the principal come
   * together, and an imported row has no uploader, has its window and is
   * stored in 's3' (2027-01-11-100000-ticket-import-attachments.sql).
   */
  migrationWindowId: uuid('migration_window_id'),
  originPrincipalId: uuid('origin_principal_id'),
  importSourceId: varchar('import_source_id', { length: 255 }),
}, (t) => [
  index('ticket_attachments_ticket_idx').on(t.ticketId, t.createdAt),
  // Partial indexes mirror migrations/2026-09-26-ticket-attachments.sql.
  // db:check-drift does NOT compare the Drizzle schema to the live DB, so
  // these are declared for readers, not because a check enforces them.
  index('ticket_attachments_comment_idx').on(t.commentId).where(sql`${t.commentId} IS NOT NULL`),
  index('ticket_attachments_pending_idx').on(t.uploadedByUserId, t.createdAt).where(sql`${t.commentId} IS NULL`),
  index('ticket_attachments_pending_request_idx').on(t.assistRequestId, t.createdAt).where(sql`${t.commentId} IS NULL`),
  index('ticket_attachments_org_idx').on(t.orgId),
  index('ticket_attachments_artifact_idx').on(t.artifactId).where(sql`${t.artifactId} IS NOT NULL`),
  // Built CONCURRENTLY by 2027-01-11-100100-ticket-import-attachment-indexes.sql.
  uniqueIndex('ticket_attachments_import_source_uq').on(t.originPrincipalId, t.importSourceId)
    .where(sql`${t.importSourceId} IS NOT NULL`),
  index('idx_ticket_attachments_migration_window').on(t.migrationWindowId).where(sql`${t.migrationWindowId} IS NOT NULL`),
]);

export type TicketAttachmentRow = typeof ticketAttachments.$inferSelect;

/** Client-safe column subset. Everything else (data, storageKey, sha256) is server-only. */
export const ATTACHMENT_META_COLUMNS = {
  id: ticketAttachments.id,
  commentId: ticketAttachments.commentId,
  contentType: ticketAttachments.contentType,
  byteSize: ticketAttachments.byteSize,
  originalFilename: ticketAttachments.originalFilename,
  createdAt: ticketAttachments.createdAt,
} as const;
