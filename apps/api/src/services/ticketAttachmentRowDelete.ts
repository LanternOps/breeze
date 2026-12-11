import { eq } from 'drizzle-orm';
import { db } from '../db';
import { ticketAttachments } from '../db/schema/ticketAttachments';
import { lockTicketForWrite } from './ticketRowLock';

/**
 * What the row half of an attachment delete found under the ticket lock.
 * - `deleted`: this call removed the row.
 * - `already_deleted`: the ticket is still in the caller's reach but the row
 *   is gone: another delete of the same attachment (a second click, another
 *   tab) removed it first. The delete the caller asked for has happened.
 * - `out_of_reach`: the ticket (with its attachments) is no longer visible to
 *   the caller, for example it moved to an org the caller cannot write. The
 *   row survives with its bytes gone, so the caller reports a failure.
 */
export type TicketAttachmentRowDeleteOutcome = 'deleted' | 'already_deleted' | 'out_of_reach';

/**
 * The row half of a ticket attachment delete, shared by every door that
 * deletes one (the staff route and the assistant's attachment tool). Callers
 * delete the bytes first (a storage fault then leaves the row, so the delete
 * stays retryable) and call this after, so no lock spans storage I/O.
 *
 * Locks the ticket first (ticketRowLock.ts), then deletes the row by id. A
 * merge moves attachments by row and keeps the id (merges stay inside one
 * org), so the id alone is the right key, and an attachment row is in the
 * same org as its ticket: when the locked ticket is visible and the delete
 * matched nothing, the row no longer exists.
 */
export async function deleteTicketAttachmentRow(ticketId: string, attachmentId: string): Promise<TicketAttachmentRowDeleteOutcome> {
  const locked = await lockTicketForWrite(db, ticketId);
  const removed = await db
    .delete(ticketAttachments)
    .where(eq(ticketAttachments.id, attachmentId))
    .returning({ id: ticketAttachments.id });
  if (removed.length > 0) return 'deleted';
  return locked ? 'already_deleted' : 'out_of_reach';
}
