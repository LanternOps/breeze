/**
 * AI-run helpdesk loop W06 (#4176, W00 C8): the `ticket_ai_reply` carrier's
 * arguments (TicketReplyIntentArguments), immutable once minted by
 * createTicketReplyIntent. `contentDigest` is the lowercase-hex SHA-256 the
 * ticket_comments_ai_reply_guard trigger recomputes over the inserted text.
 *
 * Its own module (registered in aiToolSchemas.toolInputSchemas) so the tool
 * module and the mint path do not load the whole schema registry.
 */
import { TICKET_REPLY_CLASSES } from '@breeze/shared';
import { z } from 'zod';

export const ticketReplyIntentSchema = z.strictObject({
  ticketId: z.string().guid(),
  replyClass: z.enum(TICKET_REPLY_CLASSES),
  recipientEmail: z.string().trim().toLowerCase().email().max(320),
  contentDigest: z.string().regex(/^[0-9a-f]{64}$/),
  disclosureVersion: z.string().min(1).max(64),
  templateVersion: z.string().min(1).max(64).optional(),
  promptVersion: z.string().min(1).max(64),
});
