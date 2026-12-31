import { beforeEach, describe, expect, it, vi } from 'vitest';

// #8972 W0: every ticket-child writer now locks the ticket row first; the lock is
// mocked here (real SQL is covered by ticketChildLockOrder.integration.test.ts).
const { lockTicketForWriteMock } = vi.hoisted(() => ({
  lockTicketForWriteMock: vi.fn(async (_tx: unknown, id: string) => ({ id, orgId: 'o-1', partnerId: 'p-1', status: 'open', deletedAt: null as Date | null, workKind: 'support' })),
}));
vi.mock('../ticketRowLock', () => ({ lockTicketForWrite: lockTicketForWriteMock, lockTicketsForWrite: vi.fn(async () => []) }));

const touchMock = vi.hoisted(() => vi.fn());
vi.mock('../ticketReplyActivity', () => ({ touchTicketForPublicReply: touchMock }));

const replyMock = vi.hoisted(() => vi.fn());
const { insertReturningMock, selectLimitMock, announceMock, noteActivity } = vi.hoisted(() => ({
  insertReturningMock: vi.fn(),
  selectLimitMock: vi.fn(),
  announceMock: vi.fn(),
  noteActivity: vi.fn(),
}));

vi.mock('../assistRequests/activity', () => ({ noteAssistStaffActivity: noteActivity }));

vi.mock('../../db', () => ({
  db: {
    insert: vi.fn(() => ({ values: vi.fn(() => ({ returning: insertReturningMock })) })),
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => ({ limit: selectLimitMock })) })) })),
  },
}));
// The two signals themselves (the inbound queue event and the outbox row) are
// pinned in ticketEventsContract.test.ts; here only what this writer hands them.
vi.mock('../ticketService', () => ({ announceCustomerComment: announceMock, writeRequesterRepliedOutbox: replyMock }));

import { db } from '../../db';
import { emailAuthorRole, insertEmailAuthoredComment } from './emailComments';

const TICKET_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = '00000000-0000-4000-8000-000000000002';

describe('emailAuthorRole', () => {
  const ticket = { submittedBy: 'portal', requesterContactId: 'contact' };
  const own = { fromEmail: ' Tech@Example.com ', technicianEmail: ' tech@example.COM ' };

  it.each([
    ['portal requester', { senderPortalUserId: 'portal' }, 'requester'],
    ['contact requester', { senderContactId: 'contact' }, 'requester'],
    ['technician address ignoring case and whitespace', own, 'technician'],
    ['other portal user', { senderPortalUserId: 'other' }, 'participant'],
    ['unmatched address', { fromEmail: 'other@example.com', technicianEmail: own.technicianEmail }, 'participant'],
    ['requester before technician', { ...own, senderContactId: 'contact' }, 'requester'],
    ['no technician email', { fromEmail: own.fromEmail }, 'participant'],
  ] as const)('classifies %s', (_, sender, expected) => {
    expect(emailAuthorRole({ ticket, senderPortalUserId: null, senderContactId: null, ...sender })).toBe(expected);
  });
});

describe('insertEmailAuthoredComment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertReturningMock.mockResolvedValue([
      { id: 'comment-1', originPrincipalKind: 'user', originPrincipalId: null },
    ]);
    selectLimitMock.mockResolvedValue([{ orgId: ORG_ID }]);
  });

  it.each([true, false])('#14083: touches the email ticket with emitEvent=%s', async (emitEvent) => {
    await insertEmailAuthoredComment({
      ticketId: TICKET_ID, authorRole: 'requester', authorName: 'Jane', content: 'Reply', emitEvent,
    });
    expect(touchMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), TICKET_ID);
  });

  // #8326 / #4176 W02: a customer's emailed reply raises the inbound event and
  // the ticket.commented outbox row through the one shared helper, with the
  // ticket row's org and the stored comment's origin.
  it('announces the comment with the ticket row org and the stored origin', async () => {
    await insertEmailAuthoredComment({
      authorRole: 'requester',
      ticketId: TICKET_ID,
      senderPortalUserId: null,
      authorName: 'Jane Known',
      content: 'It is back.',
    });

    // #8972 W0: the ticket row is locked before the comment insert
    expect(lockTicketForWriteMock).toHaveBeenCalledWith(expect.anything(), TICKET_ID);
    expect(noteActivity).toHaveBeenCalledWith(db, TICKET_ID);
    expect(announceMock).toHaveBeenCalledTimes(1);
    expect(announceMock).toHaveBeenCalledWith({
      ticketId: TICKET_ID,
      orgId: ORG_ID,
      partnerId: null,
      commentId: 'comment-1',
      originPrincipalKind: 'user',
      originPrincipalId: null,
    });
  });

  it('writes the internal reply after announcing an opted-in inbound comment', async () => {
    await insertEmailAuthoredComment({
      ticketId: TICKET_ID, authorRole: 'participant', authorName: 'Jane', content: 'Reply',
      announceRequesterReply: true,
    });
    expect(replyMock).toHaveBeenCalledExactlyOnceWith({
      ticketId: TICKET_ID, orgId: ORG_ID, commentId: 'comment-1',
      previousTicketId: null, channel: 'email', liveUserId: null,
    });
    expect(announceMock).toHaveBeenCalledBefore(replyMock);
  });

  it('does not announce a requester reply for the Office add-in public link (default)', async () => {
    await insertEmailAuthoredComment({
      ticketId: TICKET_ID, authorRole: 'requester', senderPortalUserId: 'portal',
      authorName: 'Jane', content: 'Linked email',
    });
    expect(announceMock).toHaveBeenCalledOnce();
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('announces nothing for the new-ticket attachments carrier', async () => {
    await insertEmailAuthoredComment({
      authorRole: 'requester',
      ticketId: TICKET_ID,
      authorName: 'Jane Known',
      content: 'Attachments from the original email.',
      emitEvent: false,
      announceRequesterReply: true,
    });

    expect(announceMock).not.toHaveBeenCalled();
    expect(replyMock).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(noteActivity).toHaveBeenCalledWith(db, TICKET_ID);
  });

  it('fails, so the caller transaction rolls back, when the ticket is not visible', async () => {
    selectLimitMock.mockResolvedValueOnce([]);
    await expect(insertEmailAuthoredComment({
      authorRole: 'requester',
      ticketId: TICKET_ID,
      authorName: 'Jane Known',
      content: 'It is back.',
    })).rejects.toThrow(/resolve the ticket/);
    expect(announceMock).not.toHaveBeenCalled();
  });
});
