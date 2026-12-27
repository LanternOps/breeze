/**
 * Quotes whose send never finished (#15344).
 *
 * Two ways to end up here: the delayed job of a scheduled send is gone, or the
 * server stopped after the quote became `sent` and before the email step ended.
 * Both become a failure reason that the quote page already shows. Nothing is
 * mailed from here: the recipients and the message of a scheduled send live in
 * its job only, and for the second case nobody knows whether the email went
 * out. The technician decides.
 *
 * Runs in the 15-minute tick of `jobs/quoteExpiryReaper.ts`, under system scope.
 */
import { and, eq, isNotNull, lt, sql } from 'drizzle-orm';
import { db } from '../db';
import { quotes } from '../db/schema/quotes';

/**
 * How long after its send time a scheduled send counts as gone. The undo window
 * is five minutes at most and the job then waits only for a free worker, so a
 * quote is never sent later than this: the job claims `send_job_id`, which the
 * pass below removes.
 */
export const SCHEDULED_SEND_OVERDUE_MS = 15 * 60 * 1000;
/** How long the email step of a send may take. The mail transports time out well inside it. */
export const SEND_EMAIL_PENDING_MAX_MS = 15 * 60 * 1000;

/** Drafts whose scheduled send should have run by now. Returns the quote ids. */
export async function failOverdueScheduledSends(now: Date): Promise<string[]> {
  const rows = await db.update(quotes)
    .set({ sendScheduledAt: null, sendJobId: null, sendEmailReason: 'schedule_failed' })
    .where(and(
      eq(quotes.status, 'draft'),
      isNotNull(quotes.sendJobId),
      lt(quotes.sendScheduledAt, new Date(now.getTime() - SCHEDULED_SEND_OVERDUE_MS)),
    ))
    .returning({ id: quotes.id });
  return rows.map((r) => r.id);
}

/**
 * Sent quotes whose email step never reported back. A quote in any other status
 * needs no warning (the customer opened or answered it, or it was replaced), so
 * only its mark is removed. Returns the ids that got the reason.
 */
export async function failUnconfirmedSends(now: Date): Promise<string[]> {
  const rows = await db.update(quotes)
    .set({
      sendEmailPendingSince: null,
      sendEmailReason: sql`CASE WHEN ${quotes.status} = 'sent' THEN 'send_unconfirmed' ELSE ${quotes.sendEmailReason} END`,
    })
    .where(lt(quotes.sendEmailPendingSince, new Date(now.getTime() - SEND_EMAIL_PENDING_MAX_MS)))
    .returning({ id: quotes.id, status: quotes.status });
  return rows.filter((r) => r.status === 'sent').map((r) => r.id);
}
