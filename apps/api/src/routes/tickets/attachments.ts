import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { TICKET_ATTACHMENT_LIMITS } from '@breeze/shared';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { db } from '../../db';
import { ATTACHMENT_META_COLUMNS, ticketAttachments } from '../../db/schema/ticketAttachments';
import { ticketComments } from '../../db/schema';
import { requirePermission, requireScope } from '../../middleware/auth';
import { userRateLimit } from '../../middleware/userRateLimit';
import { createAuditLogAsync } from '../../services/auditService';
import { sniffAttachmentMime } from '../../services/attachmentSniff';
import {
  AttachmentExpiredError,
  AttachmentStorageError,
  deleteBytes,
  openBytes,
  putBytes,
} from '../../services/ticketAttachmentStorage';
import { getScopedTicketOr404 } from './tickets';
import { lockTicketForWrite } from '../../services/ticketRowLock';
import { deleteTicketAttachmentRow } from '../../services/ticketAttachmentRowDelete';
import { isMergedTombstone, TicketMergedError } from '../../services/ticketMerge/errors';
import { captureException } from '../../services/sentry';
import { contentDispositionFor, sanitizeAttachmentFilename } from '../../services/attachmentFilename';

// Re-exported: portal/tickets.ts and existing tests import them from here.
export { contentDispositionFor, sanitizeAttachmentFilename };

/**
 * Ticket comment attachments (W08 #3902).
 *
 * Upload is step 1 of the two-step protocol (spec D2): this route writes a
 * PENDING row (comment_id NULL) and returns its id; POST /tickets/:id/comments
 * then claims those ids inside the comment transaction. Abandoned pending rows
 * are reaped after 24h.
 *
 * No new permission is introduced — every route here reuses
 * PERMISSIONS.TICKETS_{READ,WRITE,MANAGE}. See attachments.permissions.test.ts.
 */
export const ticketAttachmentRoutes = new Hono();

const idParam = z.object({ id: z.string().guid() });

/** JSON error body shape shared by every attachment route. */
function fail(
  c: { json: (b: unknown, s: number) => Response },
  status: 400 | 403 | 404 | 409 | 410 | 413 | 415 | 429 | 503,
  code: string,
  message: string,
): Response {
  return c.json({ error: message, code }, status);
}

/**
 * #8972 W0: lock the ticket, then re-check it on the locked row with the
 * answers the unlocked read gave: gone or moved to another org since the read
 * → 404 (the row would otherwise be stamped with the old org after a mover
 * rewrote the ticket's children), deleted meanwhile → 409.
 */
async function lockTicketForAttach(
  c: { json: (b: unknown, s: number) => Response },
  ticket: { id: string; orgId: string },
): Promise<Response | null> {
  const locked = await lockTicketForWrite(db, ticket.id);
  if (!locked || locked.orgId !== ticket.orgId) return fail(c, 404, 'TICKET_NOT_FOUND', 'Ticket not found');
  if (locked.deletedAt) return fail(c, 409, 'TICKET_DELETED', 'Cannot attach files to a deleted ticket');
  // #8972 W1: a merged tombstone is read-only (409 TICKET_MERGED).
  if (isMergedTombstone(locked)) return c.json(new TicketMergedError(locked.id, locked.mergedIntoTicketId!).toBody(), 409);
  return null;
}


/** Collect every File value in a parsed multipart body, under any key. */
function collectFiles(body: Record<string, unknown>): File[] {
  const files: File[] = [];
  for (const value of Object.values(body)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item instanceof File) files.push(item);
    }
  }
  return files;
}

// POST /tickets/:id/attachments — multipart, exactly one file part.
ticketAttachmentRoutes.post(
  '/:id/attachments',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', idParam),
  userRateLimit('ticket-attachment-upload', 30, 60),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    if (auth.scope === 'organization' && !auth.orgId) {
      return fail(c, 403, 'ORG_CONTEXT_REQUIRED', 'Organization context required');
    }

    // includeDeleted so a soft-deleted ticket answers 409 TICKET_DELETED
    // instead of masquerading as "not found" — the client needs to know the
    // difference to stop retrying an upload it can never complete.
    const ticket = await getScopedTicketOr404(auth, id, { includeDeleted: true });
    if (!ticket) return fail(c, 404, 'TICKET_NOT_FOUND', 'Ticket not found');
    if (ticket.deletedAt) {
      return fail(c, 409, 'TICKET_DELETED', 'Cannot attach files to a deleted ticket');
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = (await c.req.parseBody({ all: true })) as Record<string, unknown>;
    } catch {
      return fail(c, 400, 'INVALID_MULTIPART', 'Expected a multipart body with exactly one file part');
    }
    const files = collectFiles(parsed);
    if (files.length !== 1) {
      return fail(c, 400, 'INVALID_MULTIPART', 'Expected exactly one file part named "file"');
    }
    const file = files[0]!;

    const buf = Buffer.from(await file.arrayBuffer());
    if (buf.length === 0) return fail(c, 400, 'EMPTY_ATTACHMENT', 'Attachment is empty');
    if (buf.length > TICKET_ATTACHMENT_LIMITS.maxBytes) {
      return fail(c, 413, 'ATTACHMENT_TOO_LARGE', 'Attachment too large (max 10 MB)');
    }

    // The client's Content-Type is NEVER consulted (spec D4) — magic bytes only.
    const contentType = sniffAttachmentMime(buf);
    if (!contentType) {
      return fail(
        c, 415, 'UNSUPPORTED_ATTACHMENT_TYPE',
        'Only JPEG, PNG, WebP images and PDFs can be attached',
      );
    }

    // Soft cap, deliberately un-locked: a race can overshoot by a request or
    // two, and the reaper clears the excess. A lock here would serialize every
    // technician's uploads for no tenant-safety gain.
    const pending = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(ticketAttachments)
      .where(and(
        eq(ticketAttachments.uploadedByUserId, auth.user.id),
        isNull(ticketAttachments.commentId),
      ));
    if ((pending[0]?.count ?? 0) >= TICKET_ATTACHMENT_LIMITS.maxPendingPerUser) {
      return fail(
        c, 429, 'TOO_MANY_PENDING',
        'Too many attachments waiting to be posted — send or discard some first',
      );
    }

    const attachmentId = randomUUID();
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const originalFilename = sanitizeAttachmentFilename(file.name ?? '');

    // Put BEFORE insert: a put failure leaves no row at all.
    let stored: Awaited<ReturnType<typeof putBytes>>;
    try {
      stored = await putBytes(attachmentId, buf, contentType, sha256);
    } catch (err) {
      if (err instanceof AttachmentStorageError) {
        captureException(err);
        return fail(c, 503, 'STORAGE_UNAVAILABLE', 'Attachment storage is unavailable — try again shortly');
      }
      throw err;
    }

    // Compensating delete. It must NEVER mask the original fault — the
    // deleteBinary docstring in s3Storage states the same contract.
    const discardStored = async () => {
      try {
        await deleteBytes({
          storageBackend: stored.backend,
          storageKey: stored.storageKey,
          data: stored.data,
        });
      } catch (cleanupErr) {
        captureException(cleanupErr);
      }
    };

    // #8972 W0: ticket row lock before the row, taken AFTER the storage write
    // so the lock is never held across the upload (the compensating delete on
    // a refused or failed insert does run under it).
    const refused = await lockTicketForAttach(c, ticket);
    if (refused) {
      await discardStored();
      return refused;
    }
    let row;
    try {
      const inserted = await db
        .insert(ticketAttachments)
        .values({
          id: attachmentId,
          orgId: ticket.orgId,
          ticketId: ticket.id,
          commentId: null,
          uploadedByUserId: auth.user.id,
          storageBackend: stored.backend,
          storageKey: stored.storageKey,
          data: stored.data,
          contentType,
          byteSize: buf.length,
          originalFilename,
          sha256,
        })
        .returning(ATTACHMENT_META_COLUMNS);
      row = inserted[0]!;
    } catch (err) {
      await discardStored();
      throw err;
    }

    // Audit details deliberately omit the filename: it can carry customer PII.
    await createAuditLogAsync({
      orgId: ticket.orgId,
      actorId: auth.user.id,
      action: 'ticket.attachment.upload',
      resourceType: 'ticket',
      resourceId: ticket.id,
      details: { attachmentId, byteSize: buf.length, contentType },
      result: 'success',
    });

    return c.json({ data: { ...row, createdAt: row.createdAt } }, 201);
  },
);

const fromArtifactSchema = z.object({ handle: z.string().guid() });

/**
 * POST /tickets/:id/attachments/from-artifact — attach an AI run artifact to a
 * ticket BY REFERENCE (execution-plane spec §6.3).
 *
 * No bytes move. The row records the artifact's own metadata (name, type, size,
 * digest) so the comments feed renders identically to an upload, and points at
 * the artifact for content. That is the whole point: a 128 MiB analysis output
 * must not be duplicated into the ticket store, and a technician must not have
 * to download-then-reupload to put a finding in front of a customer.
 *
 * ORG: resolved against the TICKET's org, never the caller's. A partner-scope
 * technician can reach many orgs; resolving against theirs would let a sibling
 * org's file land on this customer's ticket. `resolveArtifact` returns null for
 * not-found AND forbidden alike, so this answers one 404 for both.
 *
 * The attachment lands PENDING (comment_id null, attached_at null), exactly
 * like an upload: the technician posts it with a comment, which is what the
 * `ticket_attachments_attached_chk` shape encodes.
 */
ticketAttachmentRoutes.post(
  '/:id/attachments/from-artifact',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', idParam),
  zValidator('json', fromArtifactSchema),
  userRateLimit('ticket-attachment-from-artifact', 30, 60),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { handle } = c.req.valid('json');

    if (auth.scope === 'organization' && !auth.orgId) {
      return fail(c, 403, 'ORG_CONTEXT_REQUIRED', 'Organization context required');
    }

    const ticket = await getScopedTicketOr404(auth, id, { includeDeleted: true });
    if (!ticket) return fail(c, 404, 'TICKET_NOT_FOUND', 'Ticket not found');
    if (ticket.deletedAt) {
      return fail(c, 409, 'TICKET_DELETED', 'Cannot attach files to a deleted ticket');
    }

    // Imported LAZILY: `artifactService` reads `aiRunArtifacts` off the
    // `db/schema` barrel, and this module is in the static graph of the whole
    // ticket route surface. A top-level import puts that table into every
    // ticket suite's module graph and breaks the ones whose partial
    // `vi.mock('../../db/schema')` factories do not declare it. Same reason
    // `ticketAttachmentStorage.openBytes` defers it.
    //
    // OBJECT-LEVEL check (not a coarse permission): `findArtifactForAuth` is
    // the SAME authorization helper the canonical `GET /ai/artifacts/:id`
    // route uses — it proves the CALLER may read this specific artifact under
    // their own org-axis scoping, without requiring `ai_agents:read` as a
    // standing grant (seeded technician roles hold `tickets:write` without
    // it). That alone is not sufficient: a partner-scope caller can read
    // artifacts across many orgs, so the artifact must ALSO belong to the
    // TICKET's own org — never the caller's — or a sibling org's file could
    // land on this customer's ticket.
    const { findArtifactForAuth } = await import('../../services/artifacts/artifactService');
    const artifact = await findArtifactForAuth(handle, auth);
    if (!artifact || artifact.orgId !== ticket.orgId) {
      return fail(c, 404, 'ARTIFACT_NOT_FOUND', 'No such artifact is available to this organization');
    }

    // #8972 W0: ticket first, re-checked on the locked row (the artifact's org
    // was matched against the org read above).
    const refused = await lockTicketForAttach(c, ticket);
    if (refused) return refused;
    const [row] = await db
      .insert(ticketAttachments)
      .values({
        id: randomUUID(),
        orgId: ticket.orgId,
        ticketId: ticket.id,
        commentId: null,
        uploadedByUserId: auth.user.id,
        storageBackend: 'artifact',
        storageKey: null,
        data: null,
        artifactId: artifact.id,
        contentType: artifact.contentType,
        byteSize: artifact.bytes,
        // Already sanitised to <= 200 chars by W01's `sanitizeArtifactName`; the
        // column allows 255, so this cannot truncate.
        originalFilename: artifact.name,
        sha256: artifact.sha256,
      })
      .returning(ATTACHMENT_META_COLUMNS);

    // Filename deliberately omitted from the audit details, matching the upload
    // path: an artifact name can carry customer identifiers.
    await createAuditLogAsync({
      orgId: ticket.orgId,
      actorId: auth.user.id,
      action: 'ticket.attachment.from_artifact',
      resourceType: 'ticket',
      resourceId: ticket.id,
      details: {
        attachmentId: row!.id,
        artifactId: artifact.id,
        runId: artifact.runId,
        byteSize: artifact.bytes,
      },
      result: 'success',
    });

    return c.json({ data: row }, 201);
  },
);

const contentParam = z.object({ id: z.string().guid(), attachmentId: z.string().guid() });

function callerCanManageTickets(c: { get: (k: 'permissions') => unknown }): boolean {
  const perms = c.get('permissions') as UserPermissions | undefined;
  return perms
    ? hasPermission(perms, PERMISSIONS.TICKETS_MANAGE.resource, PERMISSIONS.TICKETS_MANAGE.action)
    : false;
}

/**
 * One attachment plus its parent comment's visibility fields. `data`,
 * `storage_key` and `artifact_id` are selected here BECAUSE this is the byte
 * path — every other read uses ATTACHMENT_META_COLUMNS (spec D10).
 */
async function loadAttachmentRow(ticketId: string, attachmentId: string) {
  const rows = await db
    .select({
      attachment: {
        id: ticketAttachments.id,
        // The byte path resolves an artifact-backed row against the
        // ATTACHMENT's own org, never the caller's — a partner-scope
        // technician can reach many orgs and `resolveArtifact` must be asked
        // about exactly one. This adds a column to the PROJECTION only; the
        // WHERE below is still (id, ticketId), with tenancy from RLS and the
        // route guard.
        orgId: ticketAttachments.orgId,
        ticketId: ticketAttachments.ticketId,
        commentId: ticketAttachments.commentId,
        uploadedByUserId: ticketAttachments.uploadedByUserId,
        storageBackend: ticketAttachments.storageBackend,
        storageKey: ticketAttachments.storageKey,
        data: ticketAttachments.data,
        // Null on an uploaded row, and ALSO null on an artifact-backed row
        // whose artifact expired (ON DELETE SET NULL) — that second case is
        // the 410, and it is unreachable if this column is not selected.
        artifactId: ticketAttachments.artifactId,
        contentType: ticketAttachments.contentType,
        byteSize: ticketAttachments.byteSize,
        originalFilename: ticketAttachments.originalFilename,
        sha256: ticketAttachments.sha256,
        createdAt: ticketAttachments.createdAt,
      },
      comment: {
        id: ticketComments.id,
        isPublic: ticketComments.isPublic,
        deletedAt: ticketComments.deletedAt,
        userId: ticketComments.userId,
      },
    })
    .from(ticketAttachments)
    .leftJoin(ticketComments, eq(ticketComments.id, ticketAttachments.commentId))
    .where(and(eq(ticketAttachments.id, attachmentId), eq(ticketAttachments.ticketId, ticketId)))
    .limit(1);
  return rows[0] ?? null;
}


// GET /tickets/:id/attachments/:attachmentId/content — authenticated bytes.
// Never a public or presigned URL (spec D7).
ticketAttachmentRoutes.get(
  '/:id/attachments/:attachmentId/content',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('param', contentParam),
  async (c) => {
    const auth = c.get('auth');
    const { id, attachmentId } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return fail(c, 403, 'ORG_CONTEXT_REQUIRED', 'Organization context required');
    }
    const canManage = callerCanManageTickets(c);

    // Every rung below returns a BARE 404 so the route never discloses that an
    // attachment exists to someone who may not see it.
    const ticket = await getScopedTicketOr404(auth, id, { includeDeleted: canManage });
    if (!ticket) return fail(c, 404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');

    const row = await loadAttachmentRow(id, attachmentId);
    if (!row) return fail(c, 404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');
    const att = row.attachment;

    if (!att.commentId) {
      // Pending upload: visible only to its own uploader.
      if (att.uploadedByUserId !== auth.user.id) {
        return fail(c, 404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');
      }
    } else if (row.comment?.deletedAt && !canManage) {
      // A soft-deleted comment hides its attachments (rows and objects are
      // kept so a restore is free — spec open question 8).
      return fail(c, 404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');
    }

    const etag = `"${att.sha256}"`;
    // Short-circuit BEFORE opening the bytes — a 304 that still fetched from
    // the object store is a silent egress bill.
    if (c.req.header('If-None-Match') === etag) {
      return c.body(null, 304, {
        ETag: etag,
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      });
    }

    let opened: Awaited<ReturnType<typeof openBytes>>;
    try {
      opened = await openBytes(att, { orgId: att.orgId });
    } catch (err) {
      // An artifact-backed attachment whose artifact expired is a 410, not a
      // 503 and not a 404: the ticket still records that a file was attached
      // and by whom, and the technician deserves to be told it expired rather
      // than left to think they misremembered. Checked BEFORE the storage-fault
      // branch, which would otherwise swallow it as a transport error.
      if (err instanceof AttachmentExpiredError) {
        return fail(c, 410, 'ATTACHMENT_EXPIRED', err.message);
      }
      captureException(err);
      return fail(c, 503, 'STORAGE_UNAVAILABLE', 'Attachment storage is unavailable — try again shortly');
    }
    if (!opened.body) {
      console.error('[ticket-attachments] object missing for row', { attachmentId, backend: att.storageBackend });
      return fail(c, 404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');
    }

    const headers: Record<string, string> = {
      ETag: etag,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      // The STORED content type, sniffed at upload — never the client's.
      'Content-Type': att.contentType,
      'Content-Disposition': contentDispositionFor(att.contentType, att.originalFilename),
    };
    const length = opened.contentLength ?? att.byteSize;
    if (typeof length === 'number') headers['Content-Length'] = String(length);

    if (Buffer.isBuffer(opened.body)) {
      return c.body(new Uint8Array(opened.body), 200, headers);
    }
    return c.body(Readable.toWeb(opened.body) as ReadableStream, 200, headers);
  },
);

// DELETE /tickets/:id/attachments/:attachmentId — hard delete, object first.
ticketAttachmentRoutes.delete(
  '/:id/attachments/:attachmentId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_WRITE.resource, PERMISSIONS.TICKETS_WRITE.action),
  zValidator('param', contentParam),
  async (c) => {
    const auth = c.get('auth');
    const { id, attachmentId } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return fail(c, 403, 'ORG_CONTEXT_REQUIRED', 'Organization context required');
    }
    const canManage = callerCanManageTickets(c);

    const ticket = await getScopedTicketOr404(auth, id, { includeDeleted: canManage });
    if (!ticket) return fail(c, 404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');

    const row = await loadAttachmentRow(id, attachmentId);
    if (!row) return fail(c, 404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');
    const att = row.attachment;

    const isOwn = att.uploadedByUserId === auth.user.id;
    if (!isOwn && !canManage) {
      return fail(c, 403, 'ATTACHMENT_NOT_DELETABLE', "Deleting another user's attachment requires ticket management permission");
    }
    // #8972 W1: a merged tombstone is read-only. Refused BEFORE the object
    // delete: once the bytes are gone the row must go too, so the locked step
    // below cannot refuse (a merge moves attachments by row, keeping the id).
    if (ticket.mergedIntoTicketId) {
      return c.json(new TicketMergedError(ticket.id, ticket.mergedIntoTicketId).toBody(), 409);
    }

    // Object BEFORE row: reversed, a failed object delete would leave bytes in
    // the bucket with no row left to find them by — the same reasoning as the
    // org-erasure ordering in spec D9. A storage fault leaves the row intact
    // and the delete is safely retryable.
    try {
      await deleteBytes(att);
    } catch (err) {
      captureException(err);
      return fail(c, 503, 'STORAGE_UNAVAILABLE', 'Attachment storage is unavailable — try again shortly');
    }
    // #8972 W0: ticket first; after the object delete, so no lock spans storage I/O.
    const outcome = await deleteTicketAttachmentRow(ticket.id, attachmentId);
    if (outcome === 'already_deleted') {
      // Another delete of the same attachment (a second click) finished
      // first and wrote its own audit row: the same answer as a repeat that
      // arrives after it, and nothing to record.
      return fail(c, 404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');
    }
    if (outcome === 'out_of_reach') {
      // The row moved out of reach (e.g. the ticket changed org) after the
      // access check. The bytes are already gone: record and report the
      // incomplete delete instead of a success.
      await createAuditLogAsync({
        orgId: ticket.orgId,
        actorId: auth.user.id,
        action: 'ticket.attachment.delete',
        resourceType: 'ticket',
        resourceId: ticket.id,
        details: { attachmentId, byteSize: att.byteSize, contentType: att.contentType, rowDeleted: false },
        result: 'failure',
        errorMessage: 'The attachment record was not deleted',
      });
      return fail(c, 409, 'ATTACHMENT_DELETE_INCOMPLETE', 'The attachment changed while it was being deleted — reload the ticket');
    }

    await createAuditLogAsync({
      orgId: ticket.orgId,
      actorId: auth.user.id,
      action: 'ticket.attachment.delete',
      resourceType: 'ticket',
      resourceId: ticket.id,
      details: { attachmentId, byteSize: att.byteSize, contentType: att.contentType },
      result: 'success',
    });

    return c.body(null, 204);
  },
);
