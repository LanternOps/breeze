import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { AssistAttachmentUploadErrorCode, AssistRequestAttachment, AssistRequestSummary } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { ticketAttachments } from '../../db/schema';
import { TOO_MANY_REQUESTS } from '../../middleware/rateLimitBudget';
import { sniffAttachmentMime } from '../attachmentSniff';
import { imageDimensions } from '../imageDimensions';
import { captureException } from '../sentry';
import { deleteBytes, putBytes } from '../ticketAttachmentStorage';
import { isMergedTombstone } from '../ticketMerge/errors';
import { ownedRequestFamily, readAssistDeviceBinding, resolveOwnedRequestHead,
  type RequestDevice, type RequestPrincipal } from './access';
import { lockOwnedRequest, lookupTicket, movedRequest } from './ownedTicket';
import { reserveUploadBudget } from './uploadBudget';

type HelperRead = <T>(fn: () => Promise<T>) => Promise<T>;
type Moved = { code: 'request_moved'; request: AssistRequestSummary };
type UploadResult = { status: 201; body: AssistRequestAttachment } | { status: 409; body: Moved }
  | { status: 413 | 415 | 429; body: { code: AssistAttachmentUploadErrorCode; error: string } } | null;

const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;
const limited = { status: 429, body: { code: 'rate_limited', error: TOO_MANY_REQUESTS } } as const;

export function screenshotDimensionRefusal(mime: keyof typeof extensions, bytes: Uint8Array) {
  const size = imageDimensions(mime, bytes);
  if (!size || size.width === 0 || size.height === 0) return 'unsupported_type';
  if (size.width > 16_384 || size.height > 16_384 || size.width * size.height > 100_000_000) {
    return 'dimensions_too_large';
  }
  return null;
}

export async function uploadAssistAttachment(
  device: RequestDevice, principal: RequestPrincipal, requestId: string, bytes: Buffer, inHelper: HelperRead,
): Promise<UploadResult> {
  const preflight = await inHelper(async () => {
    const head = await resolveOwnedRequestHead(device, principal, requestId);
    if (!head) return null;
    if (head !== requestId) return { moved: await movedRequest(device, principal, requestId) };
    const ticketId = await lookupTicket(device, principal, requestId);
    if (!ticketId) return null;
    return { ticketId };
  });
  if (!preflight) return null;
  if ('moved' in preflight) return preflight.moved ? { status: 409, body: preflight.moved } : null;

  const contentType = sniffAttachmentMime(bytes);
  if (!contentType || contentType === 'application/pdf') {
    return { status: 415, body: { code: 'unsupported_type', error: 'Choose a JPEG, PNG or WebP image' } };
  }
  const refusal = screenshotDimensionRefusal(contentType, bytes);
  if (refusal === 'unsupported_type') {
    return { status: 415, body: { code: refusal, error: 'Choose a JPEG, PNG or WebP image with a readable header' } };
  }
  if (refusal === 'dimensions_too_large') {
    return { status: 413, body: { code: refusal, error: 'Images must fit within 16,384 pixels per side and 100 megapixels' } };
  }
  const id = randomUUID();
  const refund = await reserveUploadBudget(device.id, principal.principalKey, id, bytes.length);
  if (!refund) return limited;
  const filename = `screenshot-${Date.now()}.${extensions[contentType]}`;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let storedKey: string | null = null;
  let committed = false;
  try {
    const stored = await putBytes(id, bytes, contentType, sha256);
    storedKey = stored.storageKey;
    const result = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      if (!await readAssistDeviceBinding(device, true)) return null;
      const locked = await lockOwnedRequest(device, principal, requestId, preflight.ticketId);
      if (!locked) return null;
      if (isMergedTombstone(locked.ticket) || locked.row.foldedIntoRequestId) return 'moved';
      await db.insert(ticketAttachments).values({
        id, orgId: device.orgId, ticketId: locked.ticket.id, assistRequestId: requestId,
        originalFilename: filename, contentType, sha256, byteSize: bytes.length,
        storageBackend: stored.backend, storageKey: stored.storageKey, data: stored.data,
      });
      return 'stored';
    }));
    if (result === 'stored') {
      committed = true;
      return { status: 201, body: { id, filename, contentType, byteSize: bytes.length } };
    }
    if (result === 'moved') {
      const moved = await inHelper(() => movedRequest(device, principal, requestId));
      if (moved) return { status: 409, body: moved };
    }
    return null;
  } finally {
    if (!committed) {
      if (storedKey) {
        try {
          await deleteBytes({ storageBackend: 's3', storageKey: storedKey, data: null });
        } catch (error) {
          captureException(error);
        }
      }
      await refund();
    }
  }
}

export function visibleAttachmentCondition(device: RequestDevice, principal: RequestPrincipal, head: string, id: string) {
  return sql`${ticketAttachments.id} = ${id} AND ${ticketAttachments.orgId} = ${device.orgId}
    AND EXISTS (
      WITH RECURSIVE family AS (${ownedRequestFamily(device, principal, head)})
      SELECT 1 FROM family f JOIN tickets t ON t.id = f.ticket_id
      WHERE t.org_id = ${device.orgId} AND t.deleted_at IS NULL AND t.id = ${ticketAttachments.ticketId}
        AND ((f.id = ${head} AND ${ticketAttachments.assistRequestId} = f.id AND ${ticketAttachments.commentId} IS NULL)
          OR EXISTS (SELECT 1 FROM ticket_comments c
            WHERE c.id = ${ticketAttachments.commentId} AND c.ticket_id = t.id
              AND c.is_public AND c.deleted_at IS NULL AND c.comment_type = 'comment'))
    )`;
}

export async function getAssistAttachment(device: RequestDevice, principal: RequestPrincipal, requestId: string, id: string) {
  const head = await resolveOwnedRequestHead(device, principal, requestId);
  if (!head) return null;
  if (head !== requestId) return movedRequest(device, principal, requestId);
  const [row] = await db.select({
    storageBackend: ticketAttachments.storageBackend, storageKey: ticketAttachments.storageKey,
    data: ticketAttachments.data, artifactId: ticketAttachments.artifactId, byteSize: ticketAttachments.byteSize,
    filename: ticketAttachments.originalFilename, contentType: ticketAttachments.contentType,
  }).from(ticketAttachments).where(visibleAttachmentCondition(device, principal, head, id)).limit(1);
  return row ?? movedRequest(device, principal, requestId);
}
