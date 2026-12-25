import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mirrors ticketNotifyWorker.test.ts scaffolding, plus configurable mocks for the
// M365 mailbox resolver and Graph senders so we can assert the customer-facing fork.
const {
  insertValuesMock, selectMock, updateSetMock, sendEmailMock, getEmailServiceMock,
  withSystemDbAccessContextMock, resolveMailboxMock, sendThreadedMock, sendNewMock,
  resolvePortalHrefMock, requesterReplyMock,
} = vi.hoisted(() => ({
  // Email-first replies W1: the requester's reply address (its own suite covers
  // the query). Default: today's behaviour, the submitter's address.
  requesterReplyMock: vi.fn(async (t: { submitterEmail: string | null }) => t.submitterEmail ?? null),
  insertValuesMock: vi.fn().mockResolvedValue([]),
  selectMock: vi.fn(),
  updateSetMock: vi.fn(),
  sendEmailMock: vi.fn().mockResolvedValue(undefined),
  getEmailServiceMock: vi.fn(),
  withSystemDbAccessContextMock: vi.fn((fn: () => unknown) => fn()),
  resolveMailboxMock: vi.fn(),
  sendThreadedMock: vi.fn(async () => {}),
  sendNewMock: vi.fn(async () => {}),
  resolvePortalHrefMock: vi.fn(async () => ({
    href: 'https://example.test/portal/tickets/t-1',
    hasPortalUser: false,
  })),
}));

vi.mock('bullmq', () => ({ Queue: vi.fn(() => ({ add: vi.fn() })), Worker: vi.fn() }));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/email', () => ({ getEmailService: getEmailServiceMock }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../config/validate', () => ({ getConfig: () => ({ TICKETS_INBOUND_DOMAIN: 'tickets.example.com' }) }));
vi.mock('../db', () => ({
  withSystemDbAccessContext: withSystemDbAccessContextMock,
  db: {
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => selectMock()) })) })) })),
    insert: vi.fn(() => ({ values: vi.fn((v: unknown) => { insertValuesMock(v); return { returning: vi.fn(() => Promise.resolve([])) }; }) })),
    update: vi.fn(() => ({ set: vi.fn((v: unknown) => { updateSetMock(v); return { where: vi.fn(() => Promise.resolve([])) }; }) })),
  },
}));
vi.mock('../db/schema', () => ({
  tickets: { id: 'id' },
  partners: { id: 'id', slug: 'slug', name: 'name', settings: 'settings' },
  organizations: { id: 'id', name: 'name' },
  ticketComments: { id: 'id', ticketId: 'ticketId', content: 'content', isPublic: 'isPublic', deletedAt: 'deletedAt' },
  userNotifications: {},
  users: { id: 'id', partnerId: 'partner_id', status: 'status', email: 'email' },
  mobileDevices: { userId: 'user_id', fcmToken: 'fcm_token', apnsToken: 'apns_token', platform: 'platform', status: 'status', notificationsEnabled: 'notifications_enabled', quietHours: 'quiet_hours' },
  ticketPushPreferences: { userId: 'user_id', assignedEnabled: 'assigned_enabled', slaScope: 'sla_scope' },
  ticketStatusEnum: { enumValues: ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'] },
  ticketSourceEnum: { enumValues: ['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist'] },
}));
// W07 (#3901): the assignee branch now writes through createNotification and
// consults the ticketPush helpers. Stub them so this file keeps testing exactly
// what it is about — the Graph-vs-EmailService fork — and nothing else.
const gfPush = vi.hoisted(() => ({
  createNotification: vi.fn(async () => 'n-1' as string | null),
  loadUserCandidate: vi.fn(async (id: string) => ({ userId: id, partnerId: 'p-1', status: 'active', email: 'tech@msp.example' })),
  loadTicketPushPrefs: vi.fn(async () => ({ assignedEnabled: false, slaScope: 'off' as const })),
  listAnySlaSubscribers: vi.fn(async () => ({ users: [] as unknown[], truncated: false })),
  isAuthorisedForTicket: vi.fn(async (_userId: string, _partnerId: string, _orgId: string, _deviceId?: string | null) => false),
  // The worker gates every subject-bearing channel on the canonical
  // isEligibleTicketRecipient; delegate it to the isAuthorisedForTicket stub
  // this file already steers so the fork stays the only thing under test.
  isEligibleTicketRecipient: vi.fn(async (
    c: { userId: string; partnerId: string; status: string },
    partnerId: string,
    orgId: string,
    deviceId?: string | null
  ) => c.status === 'active'
    && c.partnerId === partnerId
    && await gfPush.isAuthorisedForTicket(c.userId, partnerId, orgId, deviceId)),
  admitPush: vi.fn(async () => []),
  resolvePushJobs: vi.fn(async () => []),
}));
vi.mock('../services/userNotifications', () => ({ createNotification: gfPush.createNotification }));
vi.mock('../services/ticketPush', async (orig) => ({
  ...(await orig<typeof import('../services/ticketPush')>()),
  loadUserCandidate: gfPush.loadUserCandidate,
  loadTicketPushPrefs: gfPush.loadTicketPushPrefs,
  listAnySlaSubscribers: gfPush.listAnySlaSubscribers,
  isAuthorisedForTicket: gfPush.isAuthorisedForTicket,
  isEligibleTicketRecipient: gfPush.isEligibleTicketRecipient,
  admitPush: gfPush.admitPush,
  resolvePushJobs: gfPush.resolvePushJobs,
}));
vi.mock('../db/schema/mobile', () => ({
  mobileDevices: { userId: 'user_id', fcmToken: 'fcm_token', apnsToken: 'apns_token', platform: 'platform', status: 'status', notificationsEnabled: 'notifications_enabled', quietHours: 'quiet_hours' },
}));
vi.mock('../services/ticketMailbox/resolveOutboundMailbox', () => ({ resolveOutboundMailbox: resolveMailboxMock }));
vi.mock('../services/ticketMailbox/graphReplySender', () => ({ sendThreadedReply: sendThreadedMock, sendNewMail: sendNewMock }));
vi.mock('../services/inboundEmail/requesterReplyAddress', () => ({ requesterReplyAddress: requesterReplyMock }));
// W07 (#4176): the AI reply collector, so a test can hand the send loop an AI
// payload on a Graph lane (which the real collector withholds first).
const collectAiReplyEmailMock = vi.hoisted(() => vi.fn());
vi.mock('./ticketAiReplyMail', () => ({ collectAiReplyEmail: collectAiReplyEmailMock }));
vi.mock('../services/inboundEmail/commentNotificationPortalHref', () => ({
  resolveCommentNotificationPortalHref: resolvePortalHrefMock,
}));

import { handleTicketEvent } from './ticketNotifyWorker';

const MAILBOX = { tenantId: '11111111-1111-1111-1111-111111111111', mailbox: 'support@a.com' };

describe('ticketNotifyWorker M365 Graph fork', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    resolveMailboxMock.mockReset();
    requesterReplyMock.mockClear();
    withSystemDbAccessContextMock.mockImplementation((fn: () => unknown) => fn());
    getEmailServiceMock.mockReturnValue({ sendEmail: sendEmailMock });
  });

  it('routes a threaded public reply through sendThreadedReply, not EmailService', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1', ticketNumber: 'KQ-1', subject: 'Printer', submitterEmail: 'cust@x.com' }]) // getTicket
      .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]); // partner (replyTo)
    resolveMailboxMock.mockResolvedValue({ ...MAILBOX, originalMessageId: 'orig-1' });

    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-1', payload: { commentId: 'c-1', isPublic: true },
    });

    expect(sendThreadedMock).toHaveBeenCalledTimes(1);
    expect(sendThreadedMock).toHaveBeenCalledWith(MAILBOX, 'orig-1', expect.stringContaining('<!doctype html>'), { to: 'cust@x.com' });
    expect(sendNewMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  // W07 (#4176): the send loop's last line of defence. The collector withholds
  // an AI reply on an unpinned Graph lane; if one ever reached the loop, the
  // Graph lane must refuse it rather than let createReply pick its recipients.
  it('graph lane refused for an AI reply while recipients are not pinned', async () => {
    collectAiReplyEmailMock.mockResolvedValueOnce([{
      to: 'cust@x.com', subject: 'Re: Printer', html: '<p>x</p>', purpose: 'ticket.customer_notification', trigger: 'internal',
      partnerId: 'p-1', partnerName: 'Acme', aiReply: true, graphMailbox: { ...MAILBOX, originalMessageId: 'orig-1' },
    }]);
    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-ai', payload: { commentId: 'c-1', isPublic: true, aiReplyIntentId: 'intent-1' },
    } as never).catch(() => undefined);
    expect(collectAiReplyEmailMock).toHaveBeenCalled();
    expect(sendThreadedMock).not.toHaveBeenCalled();
    expect(sendNewMock).not.toHaveBeenCalled();
  });

  // The compose adapter the worker hands the AI reply collector (the collector's
  // own suite fakes compose). Text mode: the reply text is rendered, and the
  // locked block is not added as well (the text ends with its disclosure line).
  // Notice mode: the locked block is rendered and no reply text is.
  it('AI reply compose adapter renders the reply text or the disclosure block, never neither', async () => {
    const TICKET_ROW = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1', ticketNumber: 'KQ-1', subject: 'Printer', submitterEmail: 'cust@x.com' };
    const BLOCK = '<p data-breeze-ai-disclosure="1">AI-DISCLOSURE-BLOCK</p>';
    const out: { text?: string; notice?: string; both?: string } = {};
    selectMock
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme', settings: {} }]).mockResolvedValueOnce([{ name: 'Acme Org' }])
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme', settings: {} }]).mockResolvedValueOnce([{ name: 'Acme Org' }])
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme', settings: {} }]).mockResolvedValueOnce([{ name: 'Acme Org' }]);
    collectAiReplyEmailMock.mockImplementationOnce(async (_event: unknown, deps: { compose: (t: unknown, o: { bodyBeforeCta?: string; replyText?: string }) => Promise<{ html: string }> }) => {
      out.text = (await deps.compose(TICKET_ROW, { replyText: 'AI-REPLY-TEXT <b>&' })).html;
      out.notice = (await deps.compose(TICKET_ROW, { bodyBeforeCta: BLOCK })).html;
      out.both = (await deps.compose(TICKET_ROW, { replyText: 'AI-REPLY-TEXT', bodyBeforeCta: BLOCK })).html;
      return [];
    });
    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-ai-compose', payload: { commentId: 'c-1', isPublic: true, aiReplyIntentId: 'intent-1' },
    } as never);

    expect(out.text!.split('AI-REPLY-TEXT').length - 1).toBe(1);
    expect(out.text).toContain('AI-REPLY-TEXT &lt;b&gt;&amp;'); // escaped
    expect(out.text).not.toContain('AI-DISCLOSURE-BLOCK');
    expect(out.notice!.split('AI-DISCLOSURE-BLOCK').length - 1).toBe(1);
    expect(out.notice).not.toContain('AI-REPLY-TEXT');
    expect(out.both!.split('AI-REPLY-TEXT').length - 1).toBe(1);
    expect(out.both).not.toContain('AI-DISCLOSURE-BLOCK');
  });

  it('appends the comment body on the Graph path when fullMessageReply is on, to the requester only', async () => {
    // Email-first replies W1 inverted this test (it was "does NOT append ... on the
    // Graph path"). The `!graphMailbox` gate is gone because the Graph draft's
    // recipients are now replaced with exactly payload.to (sendThreadedReply), so
    // the text rides the connected-mailbox lane like the platform lane.
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1', ticketNumber: 'KQ-1', subject: 'Printer', submitterEmail: 'cust@x.com' }]) // getTicket
      .mockResolvedValueOnce([{ slug: 'acme', settings: { ticketing: { inbound: { fullMessageReply: true } } } }]) // partner: fullMessageReply ON
      .mockResolvedValueOnce([{ name: 'Acme Org' }]) // compose: getOrgName
      .mockResolvedValue([{ content: 'GRAPH-COMMENT-BODY', isPublic: true, deletedAt: null }]); // comment
    resolveMailboxMock.mockResolvedValue({ ...MAILBOX, originalMessageId: 'orig-1' });

    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-fmr-graph', payload: { commentId: 'c-1', isPublic: true },
    } as never);

    expect(sendThreadedMock).toHaveBeenCalledTimes(1);
    const call = sendThreadedMock.mock.calls[0]! as unknown as unknown[];
    expect(call[2] as string).toContain('GRAPH-COMMENT-BODY');
    expect(call[3]).toEqual({ to: 'cust@x.com' });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("threaded autoresponse carries the rendered template subject, not Graph's RE: (#12200)", async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N', subject: 'printer down', submitterEmail: 'jane@x.com', emailThreadKey: null }]) // getTicket
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme MSP', settings: {} }]) // partner
      .mockResolvedValueOnce([{ name: 'Jane Co' }]); // org name
    resolveMailboxMock.mockResolvedValue({ ...MAILBOX, originalMessageId: 'orig-1' });

    await handleTicketEvent({
      type: 'ticket.autoresponse', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-ar-graph',
      payload: { to: 'jane.home@x.com', internalNumber: 'T-2026-0001', subject: 'printer down' },
    } as never);

    expect(sendThreadedMock).toHaveBeenCalledTimes(1);
    const call = sendThreadedMock.mock.calls[0]! as unknown as unknown[];
    expect(call[0]).toEqual(MAILBOX);
    expect(call[1]).toBe('orig-1');
    const opts = call[3] as { to?: string; subject?: string } | undefined;
    expect(opts?.subject).toBe('[T-2026-0001] We received your request: printer down');
    // Recipient replace: the autoresponse goes to event.payload.to only (the
    // ingest-time reply address), never the ticket's submitterEmail.
    expect(opts?.to).toBe('jane.home@x.com');
    expect(sendNewMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('threaded technician reply does NOT override the subject (keeps RE:)', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1', ticketNumber: 'KQ-1', subject: 'Printer', submitterEmail: 'cust@x.com' }])
      .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);
    resolveMailboxMock.mockResolvedValue({ ...MAILBOX, originalMessageId: 'orig-1' });

    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-tech-subj', payload: { commentId: 'c-1', isPublic: true },
    });

    expect(sendThreadedMock).toHaveBeenCalledTimes(1);
    const call = sendThreadedMock.mock.calls[0]! as unknown as unknown[];
    // Options carry the recipient only: no subject, so Graph's RE: stays.
    expect(call[3]).toEqual({ to: 'cust@x.com' });
  });

  it("a follow-up from a Cc'd colleague: the threaded reply still goes to the requester's reply address only", async () => {
    // Review focus 1. resolveOutboundMailbox threads on the newest inbound message,
    // here a colleague's follow-up; createReply would address the colleague. The
    // worker pins the recipient to the requester's reply address.
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1', ticketNumber: 'KQ-1', subject: 'Printer', submitterEmail: 'cust@x.com' }])
      .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);
    resolveMailboxMock.mockResolvedValue({ ...MAILBOX, originalMessageId: 'colleague-followup' });
    requesterReplyMock.mockResolvedValueOnce('cust.home@x.com');

    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-cc', payload: { commentId: 'c-1', isPublic: true },
    });

    const call = sendThreadedMock.mock.calls[0]! as unknown as unknown[];
    expect(call[1]).toBe('colleague-followup');
    expect(call[3]).toEqual({ to: 'cust.home@x.com' });
  });

  it('uses sendNewMail when the mailbox is connected but there is no original message id', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1', ticketNumber: 'KQ-1', subject: 'Printer', submitterEmail: 'cust@x.com' }])
      .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);
    resolveMailboxMock.mockResolvedValue({ ...MAILBOX, originalMessageId: null });

    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-2', payload: { commentId: 'c-1', isPublic: true },
    });

    expect(sendNewMock).toHaveBeenCalledTimes(1);
    expect(sendNewMock).toHaveBeenCalledWith(
      MAILBOX, 'cust@x.com', expect.stringContaining('T-1'), expect.stringContaining('<!doctype html>'),
    );
    expect(sendThreadedMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  describe('reply address (email-first replies W1, Refs #8758)', () => {
    const WEB_FORM_TICKET = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1', ticketNumber: 'KQ-1', subject: 'Contact form', submitterEmail: 'no-reply@forms.example' };

    it.each([
      ['platform', null],
      ['graph', { ...MAILBOX, originalMessageId: null }],
    ] as const)('web-form ticket replies to the stored Reply-To (%s lane)', async (_lane, mailbox) => {
      selectMock
        .mockResolvedValueOnce([WEB_FORM_TICKET])
        .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);
      resolveMailboxMock.mockResolvedValue(mailbox);
      requesterReplyMock.mockResolvedValueOnce('jane@customer.example');

      await handleTicketEvent({
        type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
        actorUserId: 'u-1', eventId: 'evt-rt', payload: { commentId: 'c-1', isPublic: true },
      });

      expect(requesterReplyMock).toHaveBeenCalledWith(expect.objectContaining({ id: 't-1', submitterEmail: 'no-reply@forms.example' }));
      const to = mailbox
        ? (sendNewMock.mock.calls[0] as unknown as unknown[] | undefined)?.[1]
        : (sendEmailMock.mock.calls[0]?.[0] as { to?: string } | undefined)?.to;
      expect(to).toBe('jane@customer.example');
    });

    it('resolved notice on the graph lane: threaded, recipient pinned to the stored Reply-To', async () => {
      selectMock
        .mockResolvedValueOnce([{ ...WEB_FORM_TICKET, status: 'resolved' }])
        .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);
      resolveMailboxMock.mockResolvedValue({ ...MAILBOX, originalMessageId: 'orig-1' });
      requesterReplyMock.mockResolvedValueOnce('jane@customer.example');

      await handleTicketEvent({
        type: 'ticket.status_changed', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
        actorUserId: 'u-1', eventId: 'evt-rt-res-g', payload: { from: 'open', to: 'resolved', resolutionNote: null },
      } as never);

      expect(sendThreadedMock).toHaveBeenCalledTimes(1);
      const call = sendThreadedMock.mock.calls[0]! as unknown as unknown[];
      expect(call[1]).toBe('orig-1');
      expect(call[3]).toEqual({ to: 'jane@customer.example' });
      expect(sendEmailMock).not.toHaveBeenCalled();
    });

    it('resolved notice goes to the stored Reply-To', async () => {
      selectMock
        .mockResolvedValueOnce([{ ...WEB_FORM_TICKET, status: 'resolved' }])
        .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);
      resolveMailboxMock.mockResolvedValue(null);
      requesterReplyMock.mockResolvedValueOnce('jane@customer.example');

      await handleTicketEvent({
        type: 'ticket.status_changed', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
        actorUserId: 'u-1', eventId: 'evt-rt-res', payload: { from: 'open', to: 'resolved', resolutionNote: null },
      } as never);

      expect((sendEmailMock.mock.calls[0]?.[0] as { to?: string } | undefined)?.to).toBe('jane@customer.example');
    });

    it('no Reply-To falls back to submitterEmail', async () => {
      selectMock
        .mockResolvedValueOnce([WEB_FORM_TICKET])
        .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);
      resolveMailboxMock.mockResolvedValue(null);

      await handleTicketEvent({
        type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
        actorUserId: 'u-1', eventId: 'evt-rt-none', payload: { commentId: 'c-1', isPublic: true },
      });

      expect((sendEmailMock.mock.calls[0]?.[0] as { to?: string } | undefined)?.to).toBe('no-reply@forms.example');
    });
  });

  it('falls back to EmailService when no verified outbound mailbox resolves', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1', ticketNumber: 'KQ-1', subject: 'Printer', submitterEmail: 'cust@x.com' }])
      .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);
    resolveMailboxMock.mockResolvedValue(null);

    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-3', payload: { commentId: 'c-1', isPublic: true },
    });

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(resolveMailboxMock).toHaveBeenCalledWith('t-1', 'p-1');
    expect(sendThreadedMock).not.toHaveBeenCalled();
    expect(sendNewMock).not.toHaveBeenCalled();
  });

  it('NEVER routes assignee/tech notifications through Graph (ticket.assigned uses EmailService)', async () => {
    gfPush.isAuthorisedForTicket.mockResolvedValue(true);
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1', ticketNumber: 'KQ-1', subject: 'Printer', submitterEmail: 'cust@x.com' }]) // getTicket
      .mockResolvedValueOnce([{ name: 'Acme' }]); // org name (assignee now via loadUserCandidate)
    // Even if a mailbox WERE connected, the assignee path must never consult it.
    resolveMailboxMock.mockResolvedValue({ ...MAILBOX, originalMessageId: 'orig-1' });

    await handleTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-4', payload: { assigneeId: 'u-2' },
    });

    expect(sendThreadedMock).not.toHaveBeenCalled();
    expect(sendNewMock).not.toHaveBeenCalled();
    expect(resolveMailboxMock).not.toHaveBeenCalled();
    expect(sendEmailMock).toHaveBeenCalled();
  });
});
