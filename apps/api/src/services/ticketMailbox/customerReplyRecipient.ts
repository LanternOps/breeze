/**
 * AI-run helpdesk loop W07 (#4176, W00 C10): the ONE answer to "which address
 * will the outbound lane send a customer reply to?", shared by the notify
 * worker (every customer reply) and the AI reply gate (W07), so the two can
 * never disagree.
 *
 * Coordination with #12268 W1 (email-first ticket replies): whichever lands
 * first owns this file. W1 Task 1 changes `customerReplyRecipient` (to the
 * stored Reply-To) here, not in the worker; W1 Task 3 makes the Graph lane set
 * its recipients explicitly and flips `GRAPH_REPLY_RECIPIENTS_PINNED`. At the
 * time of writing neither has merged, so the address is the ticket's
 * requester address and the Graph lane is unpinned.
 */
import { resolveOutboundMailbox } from './resolveOutboundMailbox';

/**
 * True only once the Graph reply path sets exactly one To (and no Cc/Bcc) and
 * checks the PATCH echo (#12268 W1 Task 3). Until then a Graph createReply
 * answers the latest inbound message's own recipient set, which may include a
 * Reply-To or Cc nobody validated, so an AI reply must not use that lane.
 */
export const GRAPH_REPLY_RECIPIENTS_PINNED = false;

export async function customerReplyRecipient(ticket: { id: string; submitterEmail: string | null }): Promise<string | null> {
  const address = ticket.submitterEmail?.trim().toLowerCase() ?? '';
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
