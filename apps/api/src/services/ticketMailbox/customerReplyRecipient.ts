/**
 * AI-run helpdesk loop W07 (#4176, W00 C10): the ONE answer to "which address
 * will the outbound lane send a customer reply to?", shared by the notify
 * worker (every customer reply) and the AI reply gate (W07), so the two can
 * never disagree.
 *
 * #12268 W1 (email-first ticket replies) made the address the Reply-To stored
 * on the ticket's creating inbound row, else the requester address
 * (`requesterReplyAddress`), and made the Graph lane set exactly that one
 * recipient and check the PATCH echo (`sendThreadedReply`).
 * `GRAPH_REPLY_RECIPIENTS_PINNED` is deliberately still false: lifting the AI
 * reply hold for connected-mailbox partners is its own change, after the W1
 * lab check on a real mailbox.
 */
import { requesterReplyAddress } from '../inboundEmail/requesterReplyAddress';
import { resolveOutboundMailbox } from './resolveOutboundMailbox';

/**
 * When false, an AI reply is withheld for a ticket whose customer mail goes
 * out through a connected Microsoft 365 mailbox. The Graph reply path now sets
 * exactly one To (no Cc/Bcc) and checks the PATCH echo (#12268 W1 Task 3), but
 * the AI reply email itself is built for the platform lane only, so the hold
 * stays until that lane is decided and lab-checked.
 */
export const GRAPH_REPLY_RECIPIENTS_PINNED = false;

export async function customerReplyRecipient(
  ticket: { id: string; partnerId: string | null; submitterEmail: string | null },
): Promise<string | null> {
  const address = (await requesterReplyAddress(ticket))?.trim().toLowerCase() ?? '';
  return address.length > 0 ? address : null;
}

/**
 * `reply_channel_unpinned` when this ticket's customer replies would go out
 * through a connected Microsoft 365 mailbox whose recipients are not pinned;
 * null on the platform lane. Runs on the caller's DB context.
 */
export async function aiReplyChannelHold(
  ticket: { id: string; partnerId: string | null },
): Promise<'reply_channel_unpinned' | null> {
  if (GRAPH_REPLY_RECIPIENTS_PINNED) return null;
  const mailbox = await resolveOutboundMailbox(ticket.id, ticket.partnerId);
  return mailbox ? 'reply_channel_unpinned' : null;
}
