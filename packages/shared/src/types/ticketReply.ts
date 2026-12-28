/**
 * AI-run helpdesk loop W06 (#4176, W00 C8/C9) — the reply authorisation
 * contracts shared by the API (W06 builds the backstop; W07 sends; W08
 * graduates) and any client that renders a hold.
 *
 * The SQL guard `ticket_comments_ai_reply_guard_fn()` repeats
 * TICKET_REPLY_INTENT_ACTION and TICKET_REPLY_HUMAN_DECIDED_VIA verbatim; a
 * change here is a migration, not a constant edit.
 */
import type { TicketReplyClass } from './ticketTriage';

/** The approval carrier (action_intents.action_name) a customer-visible AI reply consumes. */
export const TICKET_REPLY_INTENT_ACTION = 'ticket_ai_reply' as const;

/** W00 C9: why a reply goes to a person instead of being offered or sent. Order is part of the contract. */
export const TICKET_REPLY_HOLD_CODES = [
  'reply_requester_unverified',
  'reply_sensitive_topic',
  'reply_class_not_allowed',
  'reply_recipient_mismatch',
  'reply_consecutive_limit',
  'reply_daily_cap',
  'reply_loop_suspected',
  'reply_multi_requester_ticket',
  'reply_claim_unsupported',
  'reply_intent_invalid',
  // W07 (#4176, W00 C9): the org's effective mode is no longer `review`; the
  // ticket's mail would go out through an M365 mailbox whose recipients are not
  // pinned (#12268 W1); the text carries a link other than the ticket's portal
  // link, or a data: URI.
  'reply_mode_inactive',
  'reply_channel_unpinned',
  'reply_content_disallowed',
] as const;
export type TicketReplyHoldCode = (typeof TICKET_REPLY_HOLD_CODES)[number];

/** W00 C8 — the carrier's arguments, immutable once minted (action_intents_block_content_update). */
export interface TicketReplyIntentArguments {
  /** Lowercase canonical uuid: the guard compares it as text with ticket_comments.ticket_id. */
  ticketId: string;
  replyClass: TicketReplyClass;
  /** Trimmed and lowercased; pinned for W07's send-time recipient re-check. */
  recipientEmail: string;
  /** Lowercase hex SHA-256 (64 chars) of the UTF-8 bytes of the exact comment content. */
  contentDigest: string;
  /** 1..64 chars: the version id of the disclosure wording inside the content. */
  disclosureVersion: string;
  /** W08; 1..64 chars. */
  templateVersion?: string;
  /** ai_agent_runs.prompt_version; 1..64 chars. */
  promptVersion: string;
}

/** The only decided_via values the W06 guard accepts: decisions a person made. */
export const TICKET_REPLY_HUMAN_DECIDED_VIA = ['session_tap', 'webauthn_platform', 'mobile_hw_key'] as const;

/** W08 sets this policy_authorization_key on a graduated auto approval. The W06 guard refuses that shape. */
export const TICKET_REPLY_GRADUATED_AUTHORIZATION_KEY = 'ticket_ai_reply:graduated' as const;
