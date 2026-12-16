import { eq } from 'drizzle-orm';
import { tickets } from '../db/schema';
import type { DbExecutor } from './ticketRowLock';

/**
 * A public reply moves the ticket's updated time (#14083), whichever side
 * wrote it: a technician (console, Partner API, a sent draft, an AI reply), or
 * the requester (Breeze Assist, the portal, inbound email). Lists sorted by
 * `updated_at`, and the "Updated" time the portal shows, then reflect a fresh
 * customer reply the same way they reflect a technician's.
 *
 * Only `updated_at` changes. SLA clocks, status, first response and
 * notifications stay with their own writers. Internal notes, system feed lines
 * and imported comments do not call this: an internal note leaves the updated
 * time where it was.
 *
 * Call it on the executor that inserted the comment, inside the same
 * transaction, after the ticket row lock (services/ticketRowLock.ts).
 */
export async function touchTicketForPublicReply(
  executor: Pick<DbExecutor, 'update'>,
  ticketId: string,
  at: Date = new Date(),
): Promise<void> {
  await executor.update(tickets).set({ updatedAt: at }).where(eq(tickets.id, ticketId));
}
