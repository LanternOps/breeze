import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));

import { isTicketReplyApproval, type ApprovalRequest } from '../../services/approvals';
import {
  TICKET_REPLY_EDIT_NOTE,
  TICKET_REPLY_TITLE,
  TICKET_REPLY_UNREADABLE,
  canApproveTicketReply,
  ticketReplyRecipientLine,
  type TicketReplyDetailDto,
} from './ticketReplyCopy';

const readable: TicketReplyDetailDto = {
  readable: true,
  content: 'Which printer is it?',
  recipient: 'requester@example.com',
  ticketNumber: 'TKT-42',
  replyClass: 'info_request',
};

describe('isTicketReplyApproval', () => {
  it('keys on the ticket_ai_reply tool name', () => {
    const base = { actionToolName: 'ticket_ai_reply' } as unknown as ApprovalRequest;
    expect(isTicketReplyApproval(base)).toBe(true);
    expect(isTicketReplyApproval({ ...base, actionToolName: 'run_script' })).toBe(false);
  });
});

describe('ticket reply copy', () => {
  it('renders recipient and text, no edit control', () => {
    expect(TICKET_REPLY_TITLE).toBe('AI reply to the customer');
    expect(ticketReplyRecipientLine(readable)).toBe('To: requester@example.com');
    expect(TICKET_REPLY_EDIT_NOTE).toBe('Edit on the web to change the text.');
    expect(TICKET_REPLY_UNREADABLE).toBe(
      'This reply changed after it was offered. Open the ticket on the web to review it.',
    );
  });

  it('approve is disabled while unreadable', () => {
    expect(canApproveTicketReply(readable)).toBe(true);
    expect(canApproveTicketReply({ readable: false })).toBe(false);
    expect(canApproveTicketReply(null)).toBe(false);
  });
});
