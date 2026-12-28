import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolveOutboundMailbox: vi.fn() }));
vi.mock('./resolveOutboundMailbox', () => ({ resolveOutboundMailbox: h.resolveOutboundMailbox }));

import { aiReplyChannelHold, customerReplyRecipient, GRAPH_REPLY_RECIPIENTS_PINNED } from './customerReplyRecipient';

const TICKET = { id: '33333333-3333-4333-8333-333333333333', partnerId: 'p-1', submitterEmail: ' Requester@Example.com ' };

describe('customerReplyRecipient (W07 #4176, W00 C10)', () => {
  it('is the lower-cased, trimmed submitter address until #12268 W1 adds a stored Reply-To', async () => {
    expect(await customerReplyRecipient(TICKET)).toBe('requester@example.com');
  });

  it('is null when the ticket has no requester address', async () => {
    expect(await customerReplyRecipient({ ...TICKET, submitterEmail: null })).toBeNull();
    expect(await customerReplyRecipient({ ...TICKET, submitterEmail: '   ' })).toBeNull();
  });
});

describe('aiReplyChannelHold (W07 #4176, W00 C9)', () => {
  beforeEach(() => h.resolveOutboundMailbox.mockReset());

  it('the Graph lane cannot pin recipients yet: the flag is false until #12268 W1 Task 3 lands', () => {
    expect(GRAPH_REPLY_RECIPIENTS_PINNED).toBe(false);
  });

  it('holds on a connected mailbox while recipients are not pinned', async () => {
    h.resolveOutboundMailbox.mockResolvedValue({ tenantId: 't', mailbox: 'support@example.com', originalMessageId: 'm1' });
    expect(await aiReplyChannelHold(TICKET)).toBe('reply_channel_unpinned');
    expect(h.resolveOutboundMailbox).toHaveBeenCalledWith(TICKET.id, TICKET.partnerId);
  });

  it('the platform lane (no connected mailbox) does not hold', async () => {
    h.resolveOutboundMailbox.mockResolvedValue(null);
    expect(await aiReplyChannelHold(TICKET)).toBeNull();
  });
});
