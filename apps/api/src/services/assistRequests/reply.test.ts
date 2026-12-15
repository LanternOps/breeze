import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, expect, it, vi } from 'vitest';
import { ticketOutbox } from '../../db/schema';
import { pendingReplyAttachments, replyToAssistRequest } from './reply';

it('claims only the named pending uploads of the originating request, ticket and organization', () => {
  const ids = ['d6afd77f-1df1-4b5f-aba1-6bcde4acefe2', 'c24f4562-bc7f-433b-892c-4f8325862537'];
  const source = { id: 'request', ticketId: 'ticket', orgId: 'org' };
  const query = new PgDialect().sqlToQuery(pendingReplyAttachments(ids, source));
  expect(query.sql).toBe('("ticket_attachments"."id" = ANY(ARRAY[$1::uuid, $2::uuid])'
    + ' and "ticket_attachments"."assist_request_id" = $3 and "ticket_attachments"."ticket_id" = $4'
    + ' and "ticket_attachments"."org_id" = $5 and "ticket_attachments"."comment_id" is null)');
  expect(query.params).toEqual([...ids, source.id, source.ticketId, source.orgId]);
});

const touchMock = vi.hoisted(() => vi.fn());
vi.mock('../ticketReplyActivity', () => ({ touchTicketForPublicReply: touchMock }));

const mocks = vi.hoisted(() => ({
  presence: vi.fn(), lookup: vi.fn(), lock: vi.fn(), existing: vi.fn(), outbox: vi.fn(),
  system: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('./presence', () => ({ readAssistPresenceHolder: mocks.presence }));
vi.mock('./ownedTicket', () => ({ lookupTicket: mocks.lookup, lockOwnedRequest: mocks.lock, owned: vi.fn() }));
vi.mock('./access', () => ({ readAssistDeviceBinding: async () => true }));
vi.mock('./create', () => ({
  lockRequestNonce: async () => null,
  insertAssistRequest: async () => ({ ticketId: 'new', request: { id: 'next' } }),
}));
vi.mock('./list', () => ({ getOwnedRequestSummary: async () => ({ id: 'next' }) }));
vi.mock('../ticketEvents', () => ({ emitTicketEvent: vi.fn() }));
vi.mock('../../db', async importOriginal => ({
  ...await importOriginal<typeof import('../../db')>(),
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: mocks.system,
  withDbTransaction: (fn: () => unknown) => fn(),
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: mocks.existing }) }) }),
    insert: (table: unknown) => ({
      values: table === ticketOutbox ? mocks.outbox : () => ({ returning: () => [{ id: 'comment' }] }),
    }),
    update: () => ({ set: () => ({ where: () => ({ returning: () => [{ id: 'upload' }] }) }) }),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookup.mockResolvedValue('ticket');
  mocks.existing.mockResolvedValue([]);
  mocks.presence.mockResolvedValue({ userId: 'tech', name: 'Pat' });
});

function reply(status: string, body: string, attachmentIds: string[]) {
  mocks.lock.mockResolvedValue({
    ticket: { id: 'ticket', status, partnerId: 'partner' },
    row: { id: 'request', ticketId: 'ticket', orgId: 'org' },
  });
  return replyToAssistRequest(
    { id: 'device', agentId: 'agent', ownershipEpoch: 1, orgId: 'org' },
    { principalKey: 'owner', principalKind: 'windows_sid', displayUsername: null },
    'request', { body, attachmentIds, clientNonce: 'nonce' },
  );
}

it.each([
  { status: 'open', ticketId: 'ticket' },
  { status: 'closed', ticketId: 'new' },
])('#14083: touches the ticket receiving the $status Assist reply', async ({ status, ticketId }) => {
  expect(await reply(status, 'Reply', ['upload'])).toMatchObject({ status: 201 });
  expect(touchMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), ticketId);
});

it.each([
  { status: 'open', body: 'Reply', attachmentIds: [] },
  { status: 'open', body: '', attachmentIds: ['upload'] },
  { status: 'closed', body: 'Reply', attachmentIds: [] },
  { status: 'closed', body: 'Reply', attachmentIds: ['upload'] },
])('announces one $status reply with attachments $attachmentIds', async ({ status, body, attachmentIds }) => {
  expect(await reply(status, body, attachmentIds)).toMatchObject({ status: 201 });
  const closed = status === 'closed';
  expect(mocks.outbox.mock.calls.map(([row]) => row).filter(row => row.eventType === 'ticket.requester_replied'))
    .toEqual([{
      orgId: 'org', ticketId: closed ? 'new' : 'ticket', eventType: 'ticket.requester_replied',
      payload: {
        commentId: closed && !attachmentIds.length ? null : 'comment',
        previousTicketId: closed ? 'ticket' : null, channel: 'assist', liveUserId: 'tech',
      },
    }]);
  expect(mocks.presence).toHaveBeenCalledExactlyOnceWith('ticket');
  expect(mocks.lookup).toHaveBeenCalledBefore(mocks.presence);
  expect(mocks.presence).toHaveBeenCalledBefore(mocks.system);
});

it('still announces a reply when presence is unreadable', async () => {
  mocks.presence.mockResolvedValue(null);
  expect(await reply('open', 'Reply', [])).toMatchObject({ status: 201 });
  expect(mocks.outbox).toHaveBeenCalledWith(expect.objectContaining({
    eventType: 'ticket.requester_replied', payload: expect.objectContaining({ liveUserId: null }),
  }));
});

it('writes no outbox row on nonce replay', async () => {
  mocks.existing.mockResolvedValue([{ id: 'comment' }]);
  expect(await reply('open', 'Reply', [])).toMatchObject({ status: 200 });
  expect(mocks.outbox).not.toHaveBeenCalled();
});
