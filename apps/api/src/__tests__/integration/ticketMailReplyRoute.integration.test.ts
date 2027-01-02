/**
 * Which mails to a requester ask for an answer, with the connected mailbox read from
 * real rows: resolveOutboundMailbox decides which kind sends, and a unit test can only
 * assume its answer. No inbound domain is configured, so the mailbox is the one way in.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => ({ email: vi.fn(async (_mail: { html: string; replyTo?: string }) => undefined), graph: vi.fn(async (..._args: unknown[]) => undefined) }));
vi.mock('../../services/email', () => ({ getEmailService: () => ({ sendEmail: sent.email }) }));
vi.mock('../../services/ticketMailbox/graphReplySender', () => ({ sendThreadedReply: vi.fn(), sendNewMail: sent.graph }));
vi.mock('../../config/validate', async (original) => ({
  ...(await original<typeof import('../../config/validate')>()),
  getConfig: () => ({ TICKETS_INBOUND_DOMAIN: undefined }),
}));

import { ticketComments, tickets } from '../../db/schema';
import { ticketMailboxConnections, ticketMailboxTenantOwnerships } from '../../db/schema/ticketMailbox';
import { handleTicketEvent } from '../../jobs/ticketNotifyWorker';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const ASKS = /reply to this email/i;
const TENANT = '11111111-1111-4111-8111-111111111111';

describe('mails to the requester ask for an answer where the connected mailbox takes it', () => {
  let partnerId: string;
  let orgId: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    partnerId = (await createPartner()).id;
    orgId = (await createOrganization({ partnerId })).id;
  });

  async function connect(provider: 'm365' | 'gmail') {
    const db = getTestDb();
    if (provider === 'm365') {
      await db.insert(ticketMailboxTenantOwnerships).values({ tenantId: TENANT, partnerId, verifiedMicrosoftOid: TENANT });
    }
    await db.insert(ticketMailboxConnections).values({
      partnerId, provider, status: 'connected', mailboxAddress: 'support@example.com', eligibleAfter: new Date(),
      ...(provider === 'm365' ? { tenantId: TENANT } : { orgId, googleAccountSub: 'sub-1' }),
    });
  }
  async function ticket(number: string, mergedIntoTicketId?: string) {
    const [row] = await getTestDb().insert(tickets).values({
      orgId, partnerId, ticketNumber: number, internalNumber: number, subject: 'Printer', status: mergedIntoTicketId ? 'closed' : 'open', source: 'email',
      submitterEmail: 'requester@example.com', ...(mergedIntoTicketId ? { mergedIntoTicketId, mergedAt: new Date() } : {}),
    }).returning({ id: tickets.id });
    return row!.id;
  }
  async function publicReply() {
    const ticketId = await ticket('T-2026-0001');
    const [comment] = await getTestDb().insert(ticketComments).values({
      ticketId, authorName: 'Tech', authorType: 'internal', commentType: 'comment', content: 'On it.', isPublic: true,
    }).returning({ id: ticketComments.id });
    await handleTicketEvent({
      type: 'ticket.commented', ticketId, orgId, partnerId, actorUserId: null, eventId: 'evt-1',
      payload: { commentId: comment!.id, isPublic: true },
    } as never);
  }
  async function merge() {
    const survivor = await ticket('T-2026-0001');
    const source = await ticket('T-2026-0002', survivor);
    await handleTicketEvent({
      type: 'ticket.merged', ticketId: survivor, orgId, partnerId, actorUserId: null, eventId: 'evt-2',
      payload: { sourceTicketId: source, targetTicketId: survivor, notifyRequester: true },
    } as never);
  }

  it('Microsoft 365: the public reply leaves from the mailbox and asks', async () => {
    await connect('m365');
    await publicReply();
    expect(sent.email).not.toHaveBeenCalled();
    expect(sent.graph).toHaveBeenCalledTimes(1);
    expect(sent.graph.mock.calls[0]![3]).toMatch(ASKS);
  });

  it('Google: the public reply leaves from the mail service, which no answer reaches, and does not ask', async () => {
    await connect('gmail');
    await publicReply();
    expect(sent.graph).not.toHaveBeenCalled();
    expect(sent.email).toHaveBeenCalledTimes(1);
    expect(sent.email.mock.calls[0]![0].html).not.toMatch(ASKS);
    expect(sent.email.mock.calls[0]![0].replyTo).toBeUndefined();
  });

  it('Microsoft 365: the merge mail does not leave from the mailbox, so it does not ask', async () => {
    await connect('m365');
    await merge();
    expect(sent.graph).not.toHaveBeenCalled();
    expect(sent.email).toHaveBeenCalledTimes(1);
    expect(sent.email.mock.calls[0]![0].html).not.toMatch(ASKS);
  });
});
