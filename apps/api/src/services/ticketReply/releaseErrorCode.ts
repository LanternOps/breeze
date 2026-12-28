/**
 * AI-run helpdesk loop W07 (#4176, W00 C9): a held `ticket_ai_reply` release
 * returns `{"error": "<hold code>: <detail>"}`. The release worker records that
 * hold code as the intent's `error_code` (instead of the generic
 * `tool_returned_error`), so the ticket card and the approvals inbox can say
 * why the reply went to a person.
 */
import { TICKET_REPLY_HOLD_CODES, TICKET_REPLY_INTENT_ACTION, type TicketReplyHoldCode } from '@breeze/shared';

export function ticketReplyHoldErrorCode(actionName: string, storedResult: unknown): TicketReplyHoldCode | null {
  if (actionName !== TICKET_REPLY_INTENT_ACTION) return null;
  const error = (storedResult as { error?: unknown } | null)?.error;
  if (typeof error !== 'string') return null;
  const prefix = error.split(':', 1)[0]!.trim();
  return (TICKET_REPLY_HOLD_CODES as readonly string[]).includes(prefix) ? (prefix as TicketReplyHoldCode) : null;
}
