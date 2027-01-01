import { and, eq, type SQL } from 'drizzle-orm';
import { quoteRecipients, quotes } from '../../db/schema/quotes';

/**
 * Who may accept or decline a proposal: only an address it was sent to. The one
 * rule, as a condition on quote_recipients: the page's `canAccept`, accept and
 * decline ask it for one proposal, the dashboard for every open one (then
 * `quoteId` is the column of the outer query). Status and expiry are separate
 * questions, answered by the quote.
 */
export function sentTo(
  quoteId: string | typeof quotes.id,
  user: { orgId: string; email: string },
): SQL | undefined {
  return and(
    eq(quoteRecipients.quoteId, quoteId),
    eq(quoteRecipients.orgId, user.orgId),
    eq(quoteRecipients.email, user.email.trim().toLowerCase()),
  );
}
