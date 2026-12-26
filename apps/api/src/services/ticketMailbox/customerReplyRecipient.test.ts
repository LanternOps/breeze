import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ resolveOutboundMailbox: vi.fn(), requesterReplyAddress: vi.fn() }));
vi.mock('./resolveOutboundMailbox', () => ({ resolveOutboundMailbox: h.resolveOutboundMailbox }));
vi.mock('../inboundEmail/requesterReplyAddress', () => ({ requesterReplyAddress: h.requesterReplyAddress }));

import { aiReplyChannelHold, customerReplyRecipient, GRAPH_REPLY_RECIPIENTS_PINNED } from './customerReplyRecipient';

const TICKET = { id: '33333333-3333-4333-8333-333333333333', partnerId: 'p-1', submitterEmail: ' Requester@Example.com ' };

describe('customerReplyRecipient (W07 #4176, W00 C10; #12268 W1)', () => {
  beforeEach(() => h.requesterReplyAddress.mockReset());

  it('is the requester reply address (stored Reply-To, else the submitter), lower-cased and trimmed', async () => {
    h.requesterReplyAddress.mockResolvedValue(' Jane.Home@Example.com ');
    expect(await customerReplyRecipient(TICKET)).toBe('jane.home@example.com');
    expect(h.requesterReplyAddress).toHaveBeenCalledWith(TICKET);
  });

  it('is null when the ticket has no requester address', async () => {
    h.requesterReplyAddress.mockResolvedValue(null);
    expect(await customerReplyRecipient({ ...TICKET, submitterEmail: null })).toBeNull();
    h.requesterReplyAddress.mockResolvedValue('   ');
    expect(await customerReplyRecipient({ ...TICKET, submitterEmail: '   ' })).toBeNull();
  });
});

describe('aiReplyChannelHold (W07 #4176, W00 C9)', () => {
  beforeEach(() => h.resolveOutboundMailbox.mockReset());

  it('the AI reply hold on a connected mailbox is still on (lifting it is a separate change from #12268 W1)', () => {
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
