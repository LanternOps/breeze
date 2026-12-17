import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  tables: [] as string[],
  rows: new Map<string, unknown[][]>(),
  customerReplyRecipient: vi.fn(),
  aiReplyChannelHold: vi.fn(),
  loadAiReplyDisclosure: vi.fn(),
  audit: vi.fn(),
  notify: vi.fn(),
  capture: vi.fn(),
}));

vi.mock('../db', async () => {
  const { getTableName } = await vi.importActual<typeof import('drizzle-orm')>('drizzle-orm');
  return {
    db: {
      select: () => {
        let table = '';
        const c: Record<string, unknown> = {};
        c.from = (t: never) => { table = getTableName(t); h.tables.push(table); return c; };
        c.where = () => c;
        c.limit = async () => h.rows.get(table)?.shift() ?? [];
        return c;
      },
    },
  };
});
vi.mock('../services/auditService', () => ({ createAuditLog: h.audit }));
vi.mock('../services/sentry', () => ({ captureMessage: h.capture }));
vi.mock('../services/userNotifications', () => ({ createNotification: h.notify }));
vi.mock('../services/ticketMailbox/customerReplyRecipient', () => ({
  customerReplyRecipient: h.customerReplyRecipient,
  aiReplyChannelHold: h.aiReplyChannelHold,
}));
vi.mock('../services/ticketReply/disclosure', () => ({ loadAiReplyDisclosure: h.loadAiReplyDisclosure }));

import { aiReplyDisclosureEmailHtml, collectAiReplyEmail, type AiReplyMailDeps } from './ticketAiReplyMail';

const ORG = '11111111-1111-4111-8111-111111111111';
const TICKET = '33333333-3333-4333-8333-333333333333';
const INTENT = '44444444-4444-4444-8444-444444444444';
const DISCLOSURE = 'AI assistant · Acme IT uses an AI assistant to answer routine requests. Reply to this message to reach our team.';
const TICKET_ROW = { id: TICKET, orgId: ORG, partnerId: 'p-1', submitterEmail: 'requester@example.com', assignedTo: 'tech-1', internalNumber: 'T-1', subject: 'Printer', deletedAt: null } as never;
const event = { ticketId: TICKET, orgId: ORG, payload: { commentId: 'c-1', aiReplyIntentId: INTENT } };

function arrangeIntent(over: { status?: string; recipientEmail?: string; ticketId?: string } = {}) {
  h.rows.set('action_intents', [[{ id: INTENT, status: over.status ?? 'completed', arguments: { ticketId: over.ticketId ?? TICKET, recipientEmail: over.recipientEmail ?? 'requester@example.com', disclosureVersion: '1' } }]]);
}

function deps(fullMessageReply = false): AiReplyMailDeps & { compose: ReturnType<typeof vi.fn> } {
  const compose = vi.fn(async (_t: unknown, opts: { bodyBeforeCta?: string; replyText?: string }) => ({
    html: `<html><p>You have a new reply.</p>${opts.bodyBeforeCta ?? ''}${opts.replyText ? `<pre>${opts.replyText}</pre>` : ''}</html>`,
    subject: 'Re: Printer', replyTo: 'support@example.com', fullMessageReply, partnerName: 'Acme IT',
  }));
  return {
    getTicket: vi.fn(async () => TICKET_ROW),
    compose,
    threadingHeaders: () => ({ 'In-Reply-To': '<a@example.com>' }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.tables = [];
  h.rows = new Map();
  arrangeIntent();
  h.customerReplyRecipient.mockResolvedValue('requester@example.com');
  h.aiReplyChannelHold.mockResolvedValue(null);
  h.loadAiReplyDisclosure.mockResolvedValue({ disclosureLine: DISCLOSURE, disclosureVersion: '1' });
});

describe('collectAiReplyEmail (W07 #4176)', () => {
  it('sends an AI reply to the pinned recipient, not the lane default', async () => {
    h.customerReplyRecipient.mockResolvedValue('requester@example.com');
    arrangeIntent({ recipientEmail: 'requester@example.com' });
    const [payload] = await collectAiReplyEmail(event, deps());
    expect(payload).toMatchObject({ to: 'requester@example.com', aiReply: true, purpose: 'ticket.customer_notification' });
  });

  it('notice mode carries the locked disclosure block and never queries ticket_comments', async () => {
    const [payload] = await collectAiReplyEmail(event, deps(false));
    expect(payload!.html).toContain('<strong>AI assistant</strong>');
    expect(payload!.html).toContain('data-breeze-ai-disclosure="1"');
    expect(h.tables).not.toContain('ticket_comments');
  });

  it('a custom partner template cannot drop the disclosure block (it is spliced by the renderer, not the template)', async () => {
    const d = deps(false);
    await collectAiReplyEmail(event, d);
    expect(d.compose).toHaveBeenLastCalledWith(TICKET_ROW, { bodyBeforeCta: aiReplyDisclosureEmailHtml(DISCLOSURE) });
  });

  it('the disclosure block is escaped', () => {
    expect(aiReplyDisclosureEmailHtml('AI assistant · <b>Acme</b> & co')).toContain('&lt;b&gt;Acme&lt;/b&gt; &amp; co');
  });

  it('text mode renders the published text, which carries its own disclosure', async () => {
    h.rows.set('ticket_comments', [[{ content: `Which printer?\n\n${DISCLOSURE}` }]]);
    const d = deps(true);
    const [payload] = await collectAiReplyEmail(event, d);
    // Rendered through compose (the with-reply layout), never with the locked block as well.
    expect(d.compose).toHaveBeenLastCalledWith(TICKET_ROW, { replyText: `Which printer?\n\n${DISCLOSURE}` });
    expect(payload!.html).toContain(DISCLOSURE);
    expect(payload!.html).not.toContain('data-breeze-ai-disclosure');
  });

  it('recipient changed after publish withholds the email', async () => {
    h.customerReplyRecipient.mockResolvedValue('other@example.com');
    expect(await collectAiReplyEmail(event, deps())).toEqual([]);
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ticket.ai_reply.email_withheld', details: { intentId: INTENT, reason: 'recipient_changed' } }));
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'tech-1', title: 'An AI reply is in the portal but was not emailed' }));
    expect(h.capture).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ eventCode: 'ticket_ai_reply_email_withheld' }));
  });

  it('graph lane refused for an AI reply when unpinned', async () => {
    h.aiReplyChannelHold.mockResolvedValue('reply_channel_unpinned');
    expect(await collectAiReplyEmail(event, deps())).toEqual([]);
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ details: { intentId: INTENT, reason: 'channel_unpinned' } }));
  });

  it('an intent from another org is not honoured', async () => {
    h.rows.set('action_intents', [[]]); // the org predicate matches nothing
    await expect(collectAiReplyEmail(event, deps())).rejects.toThrow(/not visible/);
  });

  it('an intent naming another ticket sends nothing', async () => {
    arrangeIntent({ ticketId: '99999999-9999-4999-8999-999999999999' });
    expect(await collectAiReplyEmail(event, deps())).toEqual([]);
  });

  it('a release still executing is retried, never mailed early', async () => {
    arrangeIntent({ status: 'executing' });
    await expect(collectAiReplyEmail(event, deps())).rejects.toThrow(/not committed/);
  });

  it('a failed release sends nothing', async () => {
    arrangeIntent({ status: 'failed' });
    expect(await collectAiReplyEmail(event, deps())).toEqual([]);
  });
});
