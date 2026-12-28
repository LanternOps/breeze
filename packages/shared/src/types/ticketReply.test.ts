import { describe, expect, it } from 'vitest';
import {
  TICKET_REPLY_GRADUATED_AUTHORIZATION_KEY,
  TICKET_REPLY_HOLD_CODES,
  TICKET_REPLY_HUMAN_DECIDED_VIA,
  TICKET_REPLY_INTENT_ACTION,
} from './ticketReply';
import * as barrel from './index';

describe('ticket reply contracts (AI-run helpdesk loop W06, W00 C8/C9)', () => {
  it('pins the W00 C9 codes in order', () => {
    expect(TICKET_REPLY_HOLD_CODES).toEqual([
      'reply_requester_unverified', 'reply_sensitive_topic', 'reply_class_not_allowed', 'reply_recipient_mismatch',
      'reply_consecutive_limit', 'reply_daily_cap', 'reply_loop_suspected', 'reply_multi_requester_ticket',
      'reply_claim_unsupported', 'reply_intent_invalid',
      // W07 (#4176, W00 C9) appends these three.
      'reply_mode_inactive', 'reply_channel_unpinned', 'reply_content_disallowed']);
  });

  it('pins the carrier name and the human decider set the SQL guard repeats', () => {
    expect(TICKET_REPLY_INTENT_ACTION).toBe('ticket_ai_reply');
    expect(TICKET_REPLY_HUMAN_DECIDED_VIA).toEqual(['session_tap', 'webauthn_platform', 'mobile_hw_key']);
    expect(TICKET_REPLY_GRADUATED_AUTHORIZATION_KEY).toBe('ticket_ai_reply:graduated');
  });

  it('is exported from the types barrel', () => {
    expect(barrel.TICKET_REPLY_INTENT_ACTION).toBe('ticket_ai_reply');
  });
});
