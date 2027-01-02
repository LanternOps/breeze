import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderButton } from '../services/emailLayout';

const { insertValuesMock, selectMock, updateSetMock, sendEmailMock, getEmailServiceMock, withSystemDbAccessContextMock } = vi.hoisted(() => {
  const insertValuesMock = vi.fn().mockResolvedValue([]);
  // Records context enter/exit so tests can prove every push dispatch happens
  // AFTER the system DB context closes (#1105).
  const withSystemDbAccessContextMock = vi.fn(async (fn: () => unknown) => {
    push.order.push('ctx:enter');
    const r = await fn();
    push.order.push('ctx:exit');
    return r;
  });
  return {
    insertValuesMock,
    selectMock: vi.fn(),
    updateSetMock: vi.fn(),
    sendEmailMock: vi.fn().mockResolvedValue(undefined),
    getEmailServiceMock: vi.fn(),
    withSystemDbAccessContextMock
  };
});

vi.mock('bullmq', () => ({
  Queue: vi.fn(() => ({ add: vi.fn() })), Worker: vi.fn(),
  DelayedError: class DelayedError extends Error { constructor() { super('delayed'); this.name = 'DelayedError'; } },
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/email', () => ({ getEmailService: getEmailServiceMock }));
const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: sentry.captureException }));
// outboundThreading.ts reads TICKETS_INBOUND_DOMAIN via getConfig(). The specifier
// from this file (in jobs/) is '../config/validate', which resolves to the same
// apps/api/src/config/validate.ts that outboundThreading imports as '../../config/validate'.
const inboundConfig = vi.hoisted(() => ({ domain: 'tickets.example.com' as string | undefined }));
vi.mock('../config/validate', () => ({ getConfig: () => ({ TICKETS_INBOUND_DOMAIN: inboundConfig.domain }) }));
vi.mock('../db', () => ({
  // Correct mock name: the worker uses withSystemDbAccessContext (not runWithSystemDbAccess)
  withSystemDbAccessContext: withSystemDbAccessContextMock,
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(() => selectMock()) }))
      }))
    })),
    insert: vi.fn(() => ({ values: vi.fn((v: unknown) => { insertValuesMock(v); return { returning: vi.fn(() => Promise.resolve([])) }; }) })),
    // anchor-stamp UPDATE: db.update(tickets).set({...}).where(...)
    update: vi.fn(() => ({ set: vi.fn((v: unknown) => { updateSetMock(v); return { where: vi.fn(() => Promise.resolve([])) }; }) }))
  }
}));
vi.mock('../db/schema', () => ({
  tickets: { id: 'id' },
  ticketComments: { id: 'id', ticketId: 'ticketId', authorName: 'authorName' },
  partners: { id: 'id', slug: 'slug', name: 'name', settings: 'settings' },
  organizations: { id: 'id', name: 'name' },
  devices: { id: 'id', orgId: 'org_id', displayName: 'display_name', hostname: 'hostname' },
  ticketStatuses: { id: 'id', partnerId: 'partner_id', name: 'name' },
  userNotifications: {},
  users: { id: 'id', partnerId: 'partner_id', status: 'status', email: 'email' },
  mobileDevices: { userId: 'user_id', fcmToken: 'fcm_token', apnsToken: 'apns_token', platform: 'platform', status: 'status', notificationsEnabled: 'notifications_enabled', quietHours: 'quiet_hours' },
  ticketPushPreferences: { userId: 'user_id', assignedEnabled: 'assigned_enabled', slaScope: 'sla_scope', pushoverUserKeyEncrypted: 'pushover_user_key_encrypted' },
  ticketApprovalRequests: { id: 'id' },
  portalBranding: { orgId: 'org_id', enableTickets: 'enable_tickets' },
  ticketStatusEnum: { enumValues: ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'] },
  ticketSourceEnum: { enumValues: ['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist'] }
}));
// M365 mailbox routing: default to "no connected mailbox" so these existing tests
// exercise the unchanged EmailService path (and don't consume a selectMock read).
vi.mock('../services/ticketMailbox/resolveOutboundMailbox', () => ({
  resolveOutboundMailbox: vi.fn(async () => null)
}));
vi.mock('../services/ticketMailbox/graphReplySender', () => ({
  sendThreadedReply: vi.fn(async () => {}),
  sendNewMail: vi.fn(async () => {})
}));
vi.mock('../services/inboundEmail/commentNotificationPortalHref', () => ({
  resolveCommentNotificationPortalHref: vi.fn(async () => ({
    href: 'https://example.test/portal/tickets/t-1',
    hasPortalUser: false,
  })),
}));

// ── W07 (#3901): push fan-out collaborators ────────────────────────────────
const push = vi.hoisted(() => ({
  createNotification: vi.fn(async (_input: { userId: string; dedupeKey?: string }) => 'n-1' as string | null),
  loadUserCandidate: vi.fn(async (id: string) => ({ userId: id, partnerId: 'p-1', status: 'active', email: 'tech@msp.example' })),
  loadTicketPushPrefs: vi.fn(async (): Promise<Partial<import('@breeze/shared').TicketPushPreferences>> =>
    ({ assignedEnabled: true, slaScope: 'owned' })),
  listAnySlaSubscribers: vi.fn(async () => ({ users: [] as unknown[], truncated: false })),
  isAuthorisedForTicket: vi.fn(async (_userId: string, _partnerId: string, _orgId: string, _deviceId?: string | null) => true),
  // The worker's gate is the canonical `isEligibleTicketRecipient`. `../db` is
  // mocked in this suite, so the real predicate cannot run here: this seam
  // delegates its permission arm to the `isAuthorisedForTicket` mock the suite
  // already steers, so every existing knob and assertion keeps its meaning.
  // The predicate's OWN contract (active status, same partner, current
  // device-site ceiling) is proven against real code in
  // services/ticketPush.test.ts and end-to-end against Postgres in
  // __tests__/integration/ticketPushFanout.integration.test.ts.
  isEligibleTicketRecipient: vi.fn(async (
    c: { userId: string; partnerId: string; status: string },
    partnerId: string,
    orgId: string,
    deviceId?: string | null
  ) => c.status === 'active'
    && c.partnerId === partnerId
    && await push.isAuthorisedForTicket(c.userId, partnerId, orgId, deviceId)),
  admitPush: vi.fn(async (pending: { userId: string; spec: unknown }[]) => pending),
  resolvePushJobs: vi.fn(async (pending: { userId: string; spec: unknown }[]) =>
    pending.map((p) => ({ tokens: [{ token: 'tok', platform: 'ios', provider: 'apns' }], spec: p.spec }))),
  dispatchPushToTokens: vi.fn(async () => ({ tokensFound: 1, dispatched: 1, errors: 0 })),
  order: [] as string[],
}));
vi.mock('../services/userNotifications', () => ({ createNotification: push.createNotification }));
const pushoverMock = vi.hoisted(() => ({ send: vi.fn(async (..._a: unknown[]) => ({ success: true })) }));
// Key selection and sealing are covered against a real DB in
// ticketPushoverKey.integration.test.ts; here only the user id asked for matters.
const keyMock = vi.hoisted(() => ({ load: vi.fn(async (_userId: string): Promise<string | null> => null) }));
vi.mock('../services/ticketPushover', () => ({ loadUserPushoverKey: keyMock.load }));
vi.mock('../services/notificationSenders', async (orig) => {
  const actual = await orig<typeof import('../services/notificationSenders')>();
  return { ...actual, sendPushoverNotification: pushoverMock.send };
});
vi.mock('../services/ticketPush', async (orig) => {
  const actual = await orig<typeof import('../services/ticketPush')>();
  return {
    ...actual,
    loadUserCandidate: push.loadUserCandidate,
    loadTicketPushPrefs: push.loadTicketPushPrefs,
    listAnySlaSubscribers: push.listAnySlaSubscribers,
    isAuthorisedForTicket: push.isAuthorisedForTicket,
    isEligibleTicketRecipient: push.isEligibleTicketRecipient,
    admitPush: (...a: [never]) => { push.order.push('admit'); return push.admitPush(...a); },
    resolvePushJobs: (...a: [never]) => { push.order.push('tokens'); return push.resolvePushJobs(...a); },
  };
});
vi.mock('../services/expoPush', async (orig) => {
  const actual = await orig<typeof import('../services/expoPush')>();
  return {
    ...actual,
    dispatchPushToTokens: (...a: unknown[]) => { push.order.push('dispatch'); return push.dispatchPushToTokens(...(a as [])); },
  };
});

import { resolveCommentNotificationPortalHref } from '../services/inboundEmail/commentNotificationPortalHref';
import { resolveOutboundMailbox } from '../services/ticketMailbox/resolveOutboundMailbox';
import { sendNewMail } from '../services/ticketMailbox/graphReplySender';
import { handleTicketEvent, processTicketEventJob, ticketPayloadKey, TICKET_HELD_MAX_AGE_MS } from './ticketNotifyWorker';

describe('handleTicketEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateSetMock.mockReset();
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => unknown) => fn());
    getEmailServiceMock.mockReturnValue({ sendEmail: sendEmailMock });
  });

  it('invokes withSystemDbAccessContext for job-processing path', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', subject: 'Printer', submitterEmail: null }])
      .mockResolvedValueOnce([{ id: 'u-2', email: 'tech@msp.example' }]);

    await handleTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-1', payload: { assigneeId: 'u-2' }
    });

    expect(withSystemDbAccessContextMock).toHaveBeenCalled();
  });

  it('ticket.assigned inserts an in-app notification for the assignee', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', subject: 'Printer', submitterEmail: null }])
      .mockResolvedValueOnce([{ id: 'u-2', email: 'tech@msp.example' }]);

    await handleTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-2', payload: { assigneeId: 'u-2' }
    });

    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u-2', type: 'ticket', link: '/tickets#T-2026-0042'
    }));
    // Spec §8.2: mail to the assignee (a TECHNICIAN) is platform-lane — staff
    // mailboxes usually live on the very domain being sent from.
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      purpose: 'ticket.staff_notification'
    }));
  });

  it('strips embedded line breaks from the ticket subject before composing the assignee email subject header', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', ticketNumber: 'KQ04YOHZ-N', subject: 'Printer down\r\nBcc: other@example.com', submitterEmail: null }])
      .mockResolvedValueOnce([{ id: 'u-2', email: 'tech@msp.example' }]);

    await handleTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-2b', payload: { assigneeId: 'u-2' }
    });

    const arg = sendEmailMock.mock.calls[0]![0] as { subject: string };
    expect(arg.subject).not.toMatch(/[\r\n]/);
  });

  it('skips self-assignment notifications', async () => {
    await handleTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-2', eventId: 'evt-3', payload: { assigneeId: 'u-2' }
    });
    expect(push.createNotification).not.toHaveBeenCalled();
  });

  it('public comment emails the requester', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0042', ticketNumber: 'KQ04YOHZ-N', subject: 'Printer', submitterEmail: 'enduser@acme.example' }])
      // A ticket row carrying partnerId makes collectRequesterEmail read the
      // partner for its inbound slug/override, which the FIFO must supply.
      .mockResolvedValueOnce([{ slug: 'acme', settings: null }]);
    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-4', payload: { commentId: 'c-1', isPublic: true }
    });
    // Spec §8.2: mail to the REQUESTER (a customer) is the partner's `support`
    // stream.
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      to: 'enduser@acme.example',
      subject: expect.stringContaining('T-2026-0042'),
      purpose: 'ticket.customer_notification'
    }));
    // W04 is the wave where a null partnerId would actually cost something: it
    // is the ticket row's OWN partner_id (no new read), and a regression to
    // null would silently switch the `support` stream off for every ticket.
    // Folded into this case rather than a trailing one because the file's
    // beforeEach clears sendEmailMock between cases.
    const arg = sendEmailMock.mock.calls[0]![0] as { partnerId?: string | null; trigger?: string; headers?: Record<string, string> };
    expect(arg.partnerId).toBe('p-1');
    // #12249: same purpose as the autoresponse, but a technician caused it, so
    // the partner's own (internal) bucket. Classified by call site, not purpose.
    expect(arg.trigger).toBe('internal');
    // Spec §8.5: threading is decided by TICKETS_INBOUND_DOMAIN and nothing
    // else. If a From change could ever move the Message-ID, an inbound reply
    // would stop matching its ticket — the failure mode that loses a customer's
    // reply. (The exact anchors are pinned by the threading cases below; this
    // asserts the domain is untouched by the partner lane.)
    for (const key of ['Message-ID', 'In-Reply-To', 'References']) {
      const value = arg.headers?.[key];
      if (value === undefined) continue;
      expect(value).toContain('@tickets.example.com>');
    }
  });

  it('internal comment sends nothing to the requester', async () => {
    selectMock.mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', ticketNumber: 'KQ04YOHZ-N', subject: 'Printer', submitterEmail: 'enduser@acme.example' }]);
    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-5', payload: { commentId: 'c-1', isPublic: false }
    });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('inbound public comment does NOT email the requester (echo-guard)', async () => {
    // An inbound comment originates FROM the requester's own email — emailing them
    // back would create a mail loop. The guard is: isPublic && !inbound.
    selectMock.mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', ticketNumber: 'KQ04YOHZ-N', subject: 'Printer', submitterEmail: 'enduser@acme.example' }]);
    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-6', payload: { commentId: 'c-1', isPublic: true, inbound: true }
    });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('non-inbound public comment still emails the requester', async () => {
    // Sanity-check that the guard only fires when inbound:true.
    selectMock.mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', ticketNumber: 'KQ04YOHZ-N', subject: 'Printer', submitterEmail: 'enduser@acme.example' }]);
    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-7', payload: { commentId: 'c-2', isPublic: true, inbound: false }
    });
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      to: 'enduser@acme.example'
    }));
  });

  it('public comment html is laid out with portal path, default sentence, and no SECRET', async () => {
    selectMock
      .mockResolvedValueOnce([{
        id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0042', ticketNumber: 'KQ04YOHZ-N',
        subject: 'Printer', submitterEmail: 'enduser@acme.example', submitterName: 'Ada',
      }])
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme MSP', settings: {} }])
      .mockResolvedValueOnce([{ name: 'Ada Co' }]);

    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-html-1', payload: { commentId: 'c-1', isPublic: true },
    });

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const arg = sendEmailMock.mock.calls[0]![0] as { html: string; subject: string };
    expect(arg.html).toContain('<!doctype html>');
    expect(arg.html).toContain('/tickets/');
    expect(arg.html).toContain('Your ticket has a new reply. Sign in to the portal to view it.');
    expect(arg.html).not.toContain('SECRET');
    expect(arg.subject).not.toContain('SECRET');
  });

  it('uses custom ticket_comment_notification html and never includes SECRET', async () => {
    selectMock
      .mockResolvedValueOnce([{
        id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-9', ticketNumber: 'KQ-9',
        subject: 'Printer', submitterEmail: 'enduser@acme.example',
      }])
      .mockResolvedValueOnce([{
        slug: 'acme',
        name: 'Acme MSP',
        settings: {
          emailTemplates: {
            ticket_comment_notification: {
              subject: null,
              heading: null,
              buttonLabel: null,
              html: 'Hi {{ticket_number}}',
            },
          },
        },
      }])
      .mockResolvedValueOnce([{ name: 'Ada Co' }]);

    await handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-html-2', payload: { commentId: 'c-1', isPublic: true },
    });

    const arg = sendEmailMock.mock.calls[0]![0] as { html: string };
    expect(arg.html).toContain('Hi T-9');
    expect(arg.html).toContain('<!doctype html>');
    expect(arg.html).not.toContain('SECRET');
  });

  it('comment event with no EmailService and no mailbox resolves without sending', async () => {
    getEmailServiceMock.mockReturnValue(null);
    selectMock
      .mockResolvedValueOnce([{
        id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1',
        subject: 'Printer', submitterEmail: 'enduser@acme.example',
      }])
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme', settings: {} }])
      .mockResolvedValueOnce([{ name: 'Org' }]);

    await expect(handleTicketEvent({
      type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-html-3', payload: { commentId: 'c-1', isPublic: true },
    })).resolves.toBeUndefined();

    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('resolved customer email uses layout and includes the resolution note', async () => {
    selectMock
      .mockResolvedValueOnce([{
        id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0099', ticketNumber: 'KQ04YOHZ-N',
        subject: 'Slow VPN', submitterEmail: 'user@acme.example',
        resolutionNote: 'Replaced NIC', status: 'resolved',
      }])
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme', settings: {} }])
      .mockResolvedValueOnce([{ name: 'Ada Co' }]);

    await handleTicketEvent({
      type: 'ticket.status_changed', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-html-4', payload: { from: 'open', to: 'resolved' },
    });

    const arg = sendEmailMock.mock.calls[0]![0] as { html: string; partnerName?: string | null };
    expect(arg.html).toContain('<!doctype html>');
    expect(arg.html).toContain('Replaced NIC');
    expect(arg.partnerName).toBe('Acme');
  });

  it('autoresponse customer email uses layout', async () => {
    selectMock
      .mockResolvedValueOnce([{
        id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N',
        subject: 'printer down', submitterEmail: 'jane@x.com', emailThreadKey: null,
      }])
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme MSP', settings: {} }])
      .mockResolvedValueOnce([{ name: 'Jane Co' }]);

    await handleTicketEvent({
      type: 'ticket.autoresponse', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-html-5',
      payload: { to: 'jane@x.com', internalNumber: 'T-2026-0001', subject: 'printer down' },
    });

    const arg = sendEmailMock.mock.calls[0]![0] as { html: string };
    expect(arg.html).toContain('<!doctype html>');
  });

  it('threads the outbound public-comment reply (Message-ID/In-Reply-To/Reply-To + subject token)', async () => {
    // Two selects in order: the ticket row, then the partner (slug + settings) row.
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N', subject: 'printer down', submitterEmail: 'jane@x.com', emailThreadKey: null }])
      .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);

    await handleTicketEvent({
      type: 'ticket.commented',
      ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-8',
      payload: { commentId: 'c-9', isPublic: true /* inbound omitted = false */ }
    } as never);

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const arg = sendEmailMock.mock.calls[0]![0] as { to: string; subject: string; replyTo?: string; headers?: Record<string, string> };
    expect(arg.to).toBe('jane@x.com');
    expect(arg.subject).toBe('[T-2026-0001] New reply: printer down');
    expect(arg.replyTo).toBe('acme@tickets.example.com');
    expect(arg.headers!['Message-ID']).toBe('<ticket-t-1-c-9@tickets.example.com>');
    expect(arg.headers!['In-Reply-To']).toBe('<ticket-t-1@tickets.example.com>');
    expect(arg.headers!['References']).toBe('<ticket-t-1@tickets.example.com>');

    // The thread anchor was stamped onto the ticket (first reply, emailThreadKey was null).
    expect(updateSetMock).toHaveBeenCalledWith(expect.objectContaining({
      emailThreadKey: '<ticket-t-1@tickets.example.com>'
    }));
  });

  it('honors the partner self-hosted inbound override as Reply-To', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N', subject: 'printer down', submitterEmail: 'jane@x.com', emailThreadKey: null }])
      .mockResolvedValueOnce([{ slug: 'acme', settings: { ticketing: { inbound: { address: 'support@helpdesk.theirmsp.com' } } } }]);

    await handleTicketEvent({
      type: 'ticket.commented',
      ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-9',
      payload: { commentId: 'c-9', isPublic: true }
    } as never);

    const arg = sendEmailMock.mock.calls[0]![0] as { replyTo?: string };
    expect(arg.replyTo).toBe('support@helpdesk.theirmsp.com');
  });

  it('does NOT re-stamp emailThreadKey when the ticket already has one', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N', subject: 'printer down', submitterEmail: 'jane@x.com', emailThreadKey: '<existing@x>' }])
      .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);

    await handleTicketEvent({
      type: 'ticket.commented',
      ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-10',
      payload: { commentId: 'c-9', isPublic: true }
    } as never);

    expect(updateSetMock).not.toHaveBeenCalled();
    // But In-Reply-To/References still point at the deterministic ticket anchor.
    const arg = sendEmailMock.mock.calls[0]![0] as { headers?: Record<string, string> };
    expect(arg.headers!['In-Reply-To']).toBe('<ticket-t-1@tickets.example.com>');
  });

  it.each([
    ['comment', { type: 'ticket.commented', payload: { commentId: 'c-9', isPublic: true } }, '[KQ04YOHZ-N] New reply: printer down'],
    ['resolved', { type: 'ticket.status_changed', payload: { from: 'open', to: 'resolved', resolutionNote: null } }, '[KQ04YOHZ-N] Resolved: printer down'],
  ])('#12865: a ticket without a T-number gets its %s email under the 10-character code', async (_label, event, subject) => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: null, ticketNumber: 'KQ04YOHZ-N', subject: 'printer down', submitterEmail: 'jane@x.com', emailThreadKey: null, status: 'resolved' }])
      .mockResolvedValueOnce([{ slug: 'acme', settings: {} }]);
    await handleTicketEvent({ ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1', actorUserId: 'u-1', eventId: `evt-legacy-${_label}`, ...event } as never);
    const arg = sendEmailMock.mock.calls[0]![0] as { subject: string };
    expect(arg.subject).toBe(subject);
  });

  describe('a reply to the Resolved email', () => {
    const HINT = 'reply to this email instead';
    const resolve = async (settings: Record<string, unknown> = {}) => {
      selectMock
        .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N', subject: 'printer down', submitterEmail: 'jane@example.com', emailThreadKey: null, status: 'resolved' }])
        .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme MSP', settings }]);
      await handleTicketEvent({
        type: 'ticket.status_changed',
        ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
        actorUserId: 'u-1', eventId: 'evt-11',
        payload: { from: 'open', to: 'resolved', resolutionNote: null }
      } as never);
    };
    const sent = () => {
      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      return sendEmailMock.mock.calls[0]![0] as { subject: string; html: string; headers?: Record<string, string>; replyTo?: string };
    };
    afterEach(() => { inboundConfig.domain = 'tickets.example.com'; });

    it('goes to the ticket address, without thread headers (no anchor collision with the autoresponse)', async () => {
      await resolve();
      const arg = sent();
      expect(arg.replyTo).toBe('acme@tickets.example.com');
      expect(arg.html).toContain(HINT);
      // The subject carries the number that files the reply.
      expect(arg.subject).toBe('[T-2026-0001] Resolved: printer down');
      expect(arg.headers).toBeUndefined();
      expect(updateSetMock).not.toHaveBeenCalled();
    });

    it('goes to the address of a self-hosted override', async () => {
      await resolve({ ticketing: { inbound: { enabled: true, address: 'support@example.com' } } });
      expect(sent().replyTo).toBe('support@example.com');
    });

    it('is not asked for where no address takes replies', async () => {
      inboundConfig.domain = undefined;
      await resolve();
      const arg = sent();
      expect(arg.replyTo).toBeUndefined();
      expect(arg.html).not.toContain(HINT);
    });

    it('is not asked for, nor led to the address that drops it, while email-to-ticket is off', async () => {
      await resolve({ ticketing: { inbound: { enabled: false } } });
      const arg = sent();
      expect(arg.replyTo).toBeUndefined();
      expect(arg.html).not.toContain(HINT);
    });

    it.each([[true, true], [false, false]])(
      'from a connected Microsoft 365 mailbox, needs no address (email-to-ticket %s: asked for %s)',
      async (enabled, asked) => {
        inboundConfig.domain = undefined;
        vi.mocked(resolveOutboundMailbox).mockResolvedValueOnce({ tenantId: 'x', mailbox: 'support@example.com', originalMessageId: null });
        await resolve({ ticketing: { inbound: { enabled } } });
        expect(sendEmailMock).not.toHaveBeenCalled();
        const html = vi.mocked(sendNewMail).mock.calls[0]![3];
        expect(html.includes(HINT)).toBe(asked);
      },
    );
  });

  it('sends a threaded, Auto-Submitted autoresponse on ticket.autoresponse', async () => {
    // Three selects in order: the ticket row, the partner (slug + settings) row, then the org row.
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N', subject: 'printer down', submitterEmail: 'jane@x.com', emailThreadKey: null }])
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme MSP', settings: {} }])
      .mockResolvedValueOnce([{ name: 'Jane Co' }]);

    await handleTicketEvent({
      type: 'ticket.autoresponse',
      ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-12',
      payload: { to: 'jane@x.com', internalNumber: 'T-2026-0001', subject: 'printer down' }
    } as never);

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const arg = sendEmailMock.mock.calls[0]![0] as { to: string; subject: string; replyTo?: string; headers?: Record<string, string>; partnerName?: string | null };
    expect(arg.to).toBe('jane@x.com');
    expect(arg.partnerName).toBe('Acme MSP');
    expect(arg.subject).toBe('[T-2026-0001] We received your request: printer down');
    expect(arg.replyTo).toBe('acme@tickets.example.com');
    expect(arg.headers!['Auto-Submitted']).toBe('auto-replied');
    expect(arg.headers!['Message-ID']).toBe('<ticket-t-1@tickets.example.com>');
    // #12249: anyone who emails the inbound address causes this mail, so it
    // counts against the EXTERNAL bucket and can never stop the partner's mail.
    expect((arg as { trigger?: string }).trigger).toBe('external');
  });

  it('renders the partner custom auto-reply with ticket/org/partner merge variables', async () => {
    // ticket row carries submitterName; partner has a custom subject+body template; org name resolves.
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N', subject: 'printer down', submitterName: 'Jane Doe', submitterEmail: 'jane@x.com', emailThreadKey: null }])
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme MSP', settings: { ticketing: { inbound: {
        autoresponseSubject: 'Re: {{ticket_subject}} [{{ticket_number}}]',
        autoresponseBody: 'Hi {{requester_name}} at {{org_name}} — {{partner_name}} got it ({{requester_email}}).',
      } } } }])
      .mockResolvedValueOnce([{ name: 'Jane Co' }]);

    await handleTicketEvent({
      type: 'ticket.autoresponse',
      ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-13',
      payload: { to: 'jane@x.com', internalNumber: 'T-2026-0001', subject: 'printer down' }
    } as never);

    const arg = sendEmailMock.mock.calls[0]![0] as { subject: string; html: string };
    expect(arg.subject).toBe('Re: printer down [T-2026-0001]');
    // Every variable resolves from its real source: submitterName, org row, partner.name, payload.to.
    expect(arg.html).toContain('Hi Jane Doe at Jane Co — Acme MSP got it (jane@x.com).');
  });

  it('#12865: a ticket without a T-number acknowledges with its 10-character code', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: null, ticketNumber: 'KQ04YOHZ-N', subject: 'printer down', submitterEmail: 'jane@x.com', emailThreadKey: null }])
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme MSP', settings: {} }])
      .mockResolvedValueOnce([{ name: 'Jane Co' }]);

    await handleTicketEvent({
      type: 'ticket.autoresponse',
      ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-12-legacy',
      payload: { to: 'jane@x.com', internalNumber: null, subject: 'printer down' }
    } as never);

    const arg = sendEmailMock.mock.calls[0]![0] as { subject: string; html: string };
    expect(arg.subject).toBe('[KQ04YOHZ-N] We received your request: printer down');
    expect(arg.html).toContain('KQ04YOHZ-N');
  });

  it('autoresponse honors the partner self-hosted inbound override as Reply-To', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N', subject: 'printer down', submitterEmail: 'jane@x.com', emailThreadKey: null }])
      .mockResolvedValueOnce([{ slug: 'acme', name: 'Acme MSP', settings: { ticketing: { inbound: { address: 'support@helpdesk.theirmsp.com' } } } }])
      .mockResolvedValueOnce([{ name: 'Jane Co' }]);

    await handleTicketEvent({
      type: 'ticket.autoresponse',
      ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-14',
      payload: { to: 'jane@x.com', internalNumber: 'T-2026-0001', subject: 'printer down' }
    } as never);

    const arg = sendEmailMock.mock.calls[0]![0] as { replyTo?: string };
    expect(arg.replyTo).toBe('support@helpdesk.theirmsp.com');
  });

  it('works without an email service configured (in-app only)', async () => {
    getEmailServiceMock.mockReturnValue(null);
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', subject: 'Printer', submitterEmail: null }])
      .mockResolvedValueOnce([{ id: 'u-2', email: 'tech@msp.example' }]);
    await expect(handleTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-15', payload: { assigneeId: 'u-2' }
    })).resolves.toBeUndefined();
    expect(push.createNotification).toHaveBeenCalled();
  });

  it('throws (for BullMQ retry) when the ticket row is not found', async () => {
    // Ticket not yet committed — pre-commit emission contract: worker must retry.
    selectMock.mockResolvedValueOnce([]); // no ticket row

    await expect(handleTicketEvent({
      type: 'ticket.assigned', ticketId: 'missing', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-16', payload: { assigneeId: 'u-2' }
    })).rejects.toThrow(/not found/i);
  });

  it('resolves without throwing when email send fails, in-app notification still inserted exactly once', async () => {
    sendEmailMock.mockRejectedValueOnce(new Error('SMTP timeout'));
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0099', ticketNumber: 'KQ04YOHZ-N', subject: 'Email breaks', submitterEmail: null }])
      .mockResolvedValueOnce([{ id: 'u-2', email: 'tech@msp.example' }]);

    await expect(handleTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-17', payload: { assigneeId: 'u-2' }
    })).resolves.toBeUndefined();

    expect(push.createNotification).toHaveBeenCalledTimes(1);
    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u-2', type: 'ticket'
    }));
  });

  // ── FK contract: assignee-first ordering ───────────────────────────────────

  it('resolves silently when assignee user row is missing — no insert, no email, no throw', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', subject: 'Printer', submitterEmail: null }]);
    push.loadUserCandidate.mockResolvedValueOnce(null as never); // deleted user

    await expect(handleTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-18', payload: { assigneeId: 'u-deleted' }
    })).resolves.toBeUndefined();

    expect(push.createNotification).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  // ── ticket.sla_breached fan-out tests ──────────────────────────────────────

  it('ticket.sla_breached notifies the assignee in-app and by email', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N', subject: 'Printer', submitterEmail: 'requester@acme.example' }])
      .mockResolvedValueOnce([{ id: 'u-2', email: 'tech@msp.example' }]);

    await handleTicketEvent({
      type: 'ticket.sla_breached', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-19', payload: { target: 'response', internalNumber: 'T-2026-0001', subject: 'Printer', assigneeId: 'u-2' }
    });

    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u-2',
      orgId: 'o-1',
      type: 'ticket',
      priority: 'normal',
      title: 'SLA breached: T-2026-0001',
      message: expect.stringContaining('response'),
      link: '/tickets#T-2026-0001'
    }));
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      to: 'tech@msp.example',
      subject: 'SLA breached: T-2026-0001 — Printer',
      html: expect.stringContaining('response')
    }));
  });

  it('strips embedded line breaks from the ticket subject before composing the SLA-breach email subject header', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ04YOHZ-N', subject: 'Printer down\r\nBcc: other@example.com', submitterEmail: 'requester@acme.example' }])
      .mockResolvedValueOnce([{ id: 'u-2', email: 'tech@msp.example' }]);

    await handleTicketEvent({
      type: 'ticket.sla_breached', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-19b',
      payload: { target: 'response', internalNumber: 'T-2026-0001', subject: 'Printer', assigneeId: 'u-2' }
    });

    const arg = sendEmailMock.mock.calls[0]![0] as { subject: string };
    expect(arg.subject).not.toMatch(/[\r\n]/);
  });

  it('ticket.sla_breached with a deleted assignee and no subscribers creates no notification and no email', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0001', subject: 'Printer', submitterEmail: null }]);
    push.loadUserCandidate.mockResolvedValueOnce(null as never); // deleted user

    await expect(handleTicketEvent({
      type: 'ticket.sla_breached', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-20', payload: { target: 'resolution', internalNumber: 'T-2026-0001', subject: 'Printer', assigneeId: 'u-deleted' }
    })).resolves.toBeUndefined();

    expect(push.createNotification).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();

    vi.clearAllMocks();
    selectMock.mockReset();
    // W07: an UNASSIGNED breach is no longer an early return — the 'any'
    // subscriber fan-out still runs, so the ticket row IS read. With no
    // subscribers, nobody is notified.
    selectMock.mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0001', subject: 'Printer', submitterEmail: null }]);

    await expect(handleTicketEvent({
      type: 'ticket.sla_breached', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-21', payload: { target: 'response', internalNumber: 'T-2026-0001', subject: 'Printer', assigneeId: null }
    })).resolves.toBeUndefined();

    expect(push.createNotification).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('ticket.sla_breached throws when the ticket row is missing (retryable, pre-commit contract)', async () => {
    selectMock.mockResolvedValueOnce([]); // no ticket row

    await expect(handleTicketEvent({
      type: 'ticket.sla_breached', ticketId: 'missing', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: null, eventId: 'evt-22', payload: { target: 'response', internalNumber: 'T-2026-0001', subject: 'Printer', assigneeId: 'u-2' }
    })).rejects.toThrow(/not found/i);
  });

  // ── ticket.status_changed fan-out tests ────────────────────────────────────

  it('ticket.status_changed to resolved sends email with internal number and HTML-escaped resolution note', async () => {
    const xssNote = '<script>alert("xss")</script>';
    // #3828 wave-6-3 task 2: resolutionNote no longer rides the event payload
    // — the worker reads it off THIS ticket row instead.
    selectMock.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0099', ticketNumber: 'KQ04YOHZ-N', subject: 'Slow VPN',
      submitterEmail: 'user@acme.example', resolutionNote: xssNote, status: 'resolved'
    }]);

    await handleTicketEvent({
      type: 'ticket.status_changed', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-23', payload: { from: 'open', to: 'resolved' }
    });

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const call = sendEmailMock.mock.calls[0]![0] as { to: string; subject: string; html: string };
    expect(call.to).toBe('user@acme.example');
    expect(call.subject).toContain('T-2026-0099');
    // HTML-escaped entities must appear; raw tag must NOT
    expect(call.html).toContain('&lt;script&gt;');
    expect(call.html).not.toContain('<script>');
  });

  it('sends resolved mail without a portal button when the portal URL is unusable', async () => {
    vi.mocked(resolveCommentNotificationPortalHref).mockRejectedValueOnce(
      new Error('Invalid portal ticket URL'),
    );
    selectMock.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0099', ticketNumber: 'KQ04YOHZ-N', subject: 'Slow VPN',
      submitterEmail: 'user@acme.example', resolutionNote: 'Fixed', status: 'resolved',
    }]);

    await handleTicketEvent({
      type: 'ticket.status_changed', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-portal-fallback', payload: { from: 'open', to: 'resolved' },
    });

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const html = (sendEmailMock.mock.calls[0]![0] as { html: string }).html;
    expect(html).toContain('Your ticket has been resolved.');
    expect(html).toContain('Fixed');
    expect(html).not.toContain('href="https://example.test/portal/tickets/t-1"');
    expect(html).not.toMatch(/%%BREEZE_CTA_/);
  });

  it('ticket.updated is an explicit no-op — no ticket lookup, no insert, no email', async () => {
    await handleTicketEvent({
      type: 'ticket.updated', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-24', payload: { changed: ['subject', 'priority'] }
    });
    expect(selectMock).not.toHaveBeenCalled();
    expect(push.createNotification).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('ticket.approval_requested / approval_decided route to the approval arms (#4617 W04), never "unhandled"', async () => {
    // Behaviour lives in ticketNotifyWorker.approval.test.ts (real schema tables);
    // here only the routing: an invisible request retries, a missing decided one drops.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      selectMock.mockResolvedValue([]);
      await expect(handleTicketEvent({
        type: 'ticket.approval_requested', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1', actorUserId: null,
        eventId: 'evt-apr-1', payload: { requestId: 'r-1', trigger: 'budget', revision: 1, created: true },
      })).rejects.toThrow(/likely uncommitted/);
      await handleTicketEvent({
        type: 'ticket.approval_decided', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1', actorUserId: null,
        eventId: 'evt-apr-2', payload: { requestId: 'r-1', trigger: 'budget', status: 'expired' },
      });
      expect(push.createNotification).not.toHaveBeenCalled();
      expect(sendEmailMock).not.toHaveBeenCalled();
      expect(warn.mock.calls.some((c) => String(c[0]).includes('Unhandled event type'))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('ticket.status_changed to pending sends no email', async () => {
    selectMock.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0099', ticketNumber: 'KQ04YOHZ-N', subject: 'Slow VPN',
      submitterEmail: 'user@acme.example'
    }]);

    await handleTicketEvent({
      type: 'ticket.status_changed', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-25', payload: { from: 'open', to: 'pending' }
    });

    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('ticket.status_changed to resolved with null submitterEmail resolves without sending email', async () => {
    selectMock.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0099', ticketNumber: 'KQ04YOHZ-N', subject: 'Slow VPN',
      submitterEmail: null, resolutionNote: 'All done', status: 'resolved'
    }]);

    await expect(handleTicketEvent({
      type: 'ticket.status_changed', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-26', payload: { from: 'open', to: 'resolved' }
    })).resolves.toBeUndefined();

    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('ticket.status_changed to resolved retries when the fetched ticket row is STALE (status not yet resolved) — read-your-own-write race guard', async () => {
    // Pre-commit emission contract extends to status changes: the row can exist
    // (unlike the "missing row" case) but still be stale relative to the event
    // that queued this job — e.g. the requester's transaction hasn't committed
    // yet, or (worse) a reopen->re-resolve race where resolution_note still
    // holds the PREVIOUS resolution text. The worker must retry, not email.
    selectMock.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0099', ticketNumber: 'KQ04YOHZ-N', subject: 'Slow VPN',
      submitterEmail: 'user@acme.example', resolutionNote: null, status: 'open'
    }]);

    await expect(handleTicketEvent({
      type: 'ticket.status_changed', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-27', payload: { from: 'open', to: 'resolved' }
    })).rejects.toThrow(/not yet visible/i);

    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('ticket.status_changed to resolved does NOT throw when the row has already advanced past resolved (resolve→closed race within the retry window) — composes email from the committed resolutionNote', async () => {
    // The transition described by THIS event (open -> resolved) already committed —
    // the row has simply moved on again (resolved -> closed) by the time this job
    // runs. That is a committed, not a stale, read: status !== payload.from proves
    // the resolve happened, so the guard must not conflate this with the
    // not-yet-committed case (previous test) and must send using the
    // resolutionNote written by that committed resolve.
    selectMock.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0099', ticketNumber: 'KQ04YOHZ-N', subject: 'Slow VPN',
      submitterEmail: 'user@acme.example', resolutionNote: 'Fixed and closed', status: 'closed'
    }]);

    await expect(handleTicketEvent({
      type: 'ticket.status_changed', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-28', payload: { from: 'open', to: 'resolved' }
    })).resolves.toBeUndefined();

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const call = sendEmailMock.mock.calls[0]![0] as { html: string };
    expect(call.html).toContain('Fixed and closed');
  });

  it('ticket.created with assigneeId fans out in-app row and email (same as ticket.assigned)', async () => {
    selectMock
      .mockResolvedValueOnce([{ id: 't-2', orgId: 'o-1', internalNumber: 'T-2026-0100', subject: 'New ticket', submitterEmail: null }])
      .mockResolvedValueOnce([{ name: 'Acme' }]); // getOrgName for the push spec
    // W07: the assignee row now comes from ticketPush.loadUserCandidate, not a
    // raw select, so its email is supplied here.
    push.loadUserCandidate.mockResolvedValueOnce({ userId: 'u-3', partnerId: 'p-1', status: 'active', email: 'assignee@msp.example' });

    await handleTicketEvent({
      type: 'ticket.created', ticketId: 't-2', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'evt-29', payload: { internalNumber: 'T-2026-0100', assigneeId: 'u-3', source: 'manual' }
    });

    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u-3', type: 'ticket', link: '/tickets#T-2026-0100'
    }));
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      to: 'assignee@msp.example',
      subject: expect.stringContaining('T-2026-0100')
    }));
  });
});

// Whether an answer arrives is one decision for every mail to a requester
// (replyRoute). Each mail is sent in each way a company can take mail.
describe('a mail to the requester asks for an answer only where one arrives', () => {
  const ASKS = /reply to this email/i;
  const BREEZE = 'acme@tickets.example.com';
  const MAILBOX = { tenantId: 'x', mailbox: 'support@example.com', originalMessageId: null };
  const TICKET_ROW = {
    id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0001', ticketNumber: 'KQ-1', subject: 'printer down',
    submitterEmail: 'jane@example.com', emailThreadKey: null, status: 'resolved', assignedTo: null, deletedAt: null, deviceId: null,
  };
  const SOURCE_ROW = { ...TICKET_ROW, id: 't-2', internalNumber: 'T-2026-0002', ticketNumber: 'KQ-2', mergedIntoTicketId: 't-1' };
  const MAILS = {
    ticket_comment_notification: { rows: [TICKET_ROW], event: { type: 'ticket.commented', payload: { commentId: 'c-1', isPublic: true } } },
    ticket_resolved: { rows: [TICKET_ROW], event: { type: 'ticket.status_changed', payload: { from: 'open', to: 'resolved' } } },
    // Never leaves from the connected mailbox, so that mailbox does not take its answer.
    ticket_merged: { rows: [TICKET_ROW, SOURCE_ROW], event: { type: 'ticket.merged', payload: { sourceTicketId: 't-2', targetTicketId: 't-1', notifyRequester: true } } },
    ticket_autoresponse: { rows: [TICKET_ROW], event: { type: 'ticket.autoresponse', payload: { to: 'jane@example.com', internalNumber: 'T-2026-0001', subject: 'printer down' } } },
  } as const;
  type Mail = keyof typeof MAILS;

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => unknown) => fn());
    getEmailServiceMock.mockReturnValue({ sendEmail: sendEmailMock });
  });
  afterEach(() => {
    inboundConfig.domain = 'tickets.example.com';
    vi.mocked(resolveOutboundMailbox).mockImplementation(async () => null);
  });

  async function send(mail: Mail, settings: Record<string, unknown>): Promise<{ html: string; replyTo?: string }> {
    selectMock.mockResolvedValue([]);
    for (const row of MAILS[mail].rows) selectMock.mockResolvedValueOnce([row]);
    selectMock.mockResolvedValueOnce([{ slug: 'acme', name: 'Acme MSP', settings }]);
    await handleTicketEvent({
      ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1', actorUserId: 'u-1', eventId: 'evt-reply', ...MAILS[mail].event,
    } as never);
    const graph = vi.mocked(sendNewMail).mock.calls.map((c) => ({ html: c[3] as string, replyTo: undefined }));
    const sent = [...graph, ...sendEmailMock.mock.calls.map((c) => c[0] as { html: string; replyTo?: string })];
    expect(sent).toHaveLength(1);
    return sent[0]!;
  }

  // `m365` = the connected mailbox sends the customer mail. A Google mailbox only
  // brings mail in (resolveOutboundMailbox answers null for it), so what it sends is
  // answered at the address of Breeze or nowhere.
  const WAYS = [
    { way: 'switch off', enabled: false, domain: true, m365: false, asks: false, replyTo: undefined },
    { way: 'switch off, Microsoft 365 mailbox', enabled: false, domain: true, m365: true, asks: false, replyTo: undefined },
    { way: 'on without an address', enabled: true, domain: false, m365: false, asks: false, replyTo: undefined },
    { way: 'on with the address of Breeze', enabled: true, domain: true, m365: false, asks: true, replyTo: BREEZE },
    { way: 'Microsoft 365 mailbox, no address', enabled: true, domain: false, m365: true, asks: 'from the mailbox', replyTo: undefined },
    { way: 'Microsoft 365 mailbox and the address of Breeze', enabled: true, domain: true, m365: true, asks: true, replyTo: 'not from the mailbox' },
    { way: 'Google mailbox, no address', enabled: true, domain: false, m365: false, asks: false, replyTo: undefined },
    { way: 'Google mailbox and the address of Breeze', enabled: true, domain: true, m365: false, asks: true, replyTo: BREEZE },
  ] as const;

  describe.each(Object.keys(MAILS) as Mail[])('%s', (mail) => {
    it.each(WAYS)('$way', async ({ enabled, domain, m365, asks, replyTo }) => {
      inboundConfig.domain = domain ? 'tickets.example.com' : undefined;
      vi.mocked(resolveOutboundMailbox).mockImplementation(async () => (m365 ? MAILBOX : null));
      const sent = await send(mail, { ticketing: { inbound: { enabled } } });
      expect(ASKS.test(sent.html)).toBe(asks === 'from the mailbox' ? mail !== 'ticket_merged' : asks);
      expect(sent.replyTo).toBe(replyTo === 'not from the mailbox' ? (mail === 'ticket_merged' ? BREEZE : undefined) : replyTo);
      expect(sent.html).not.toMatch(/\{\{|<p[^>]*>\s*<\/p>/);
    });
  });

  it('asks in the words each mail always had', async () => {
    const words = {
      ticket_comment_notification: 'You can also reply to this email.',
      ticket_resolved: 'If you do not have a portal account, reply to this email instead.',
      ticket_merged: 'Reply to this email to add more detail; it goes to T-2026-0001.',
      ticket_autoresponse: 'Reply to this email to add more detail; our team will follow up.',
    } satisfies Record<Mail, string>;
    for (const mail of Object.keys(MAILS) as Mail[]) {
      vi.clearAllMocks();
      expect((await send(mail, {})).html, mail).toContain(words[mail]);
    }
  });

  it.each(Object.keys(MAILS) as Mail[])('%s: a text the company wrote itself keeps its words, and can use the sentence', async (mail) => {
    const html = '<p>Our own words. You can also reply to this email.</p><p>[{{reply_hint}}]</p>';
    const settings = (enabled: boolean) => ({
      ticketing: { inbound: { enabled } },
      emailTemplates: { [mail]: { subject: null, heading: null, buttonLabel: null, html } },
    });
    const off = (await send(mail, settings(false))).html;
    expect(off).toContain('Our own words. You can also reply to this email.');
    expect(off).toContain('[]');
    vi.clearAllMocks();
    const on = (await send(mail, settings(true))).html;
    expect(on).toContain('Our own words. You can also reply to this email.');
    expect(on.includes('[]')).toBe(mail === 'ticket_resolved');
  });
});

// ---------------------------------------------------------------------------
// W07 (#3901): ticket push fan-out
// ---------------------------------------------------------------------------

const TICKET = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', deviceId: null, assignedTo: 'u-2', deletedAt: null, internalNumber: 'T-2026-0042', subject: 'Printer', submitterEmail: null };

const assigned = (over: Record<string, unknown> = {}) => ({
  type: 'ticket.assigned' as const, ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1', actorUserId: 'u-1',
  eventId: 'evt-1', payload: { assigneeId: 'u-2' }, ...over,
});

function resetPushMocks(): void {
  vi.clearAllMocks();
  selectMock.mockReset();
  push.order.length = 0;
  push.createNotification.mockResolvedValue('n-1');
  push.loadUserCandidate.mockImplementation(async (id: string) => ({ userId: id, partnerId: 'p-1', status: 'active', email: 'tech@msp.example' }));
  push.loadTicketPushPrefs.mockResolvedValue({ assignedEnabled: true, slaScope: 'owned' });
  push.listAnySlaSubscribers.mockResolvedValue({ users: [], truncated: false });
  push.isAuthorisedForTicket.mockResolvedValue(true);
  push.isEligibleTicketRecipient.mockImplementation(async (
    c: { userId: string; partnerId: string; status: string },
    partnerId: string,
    orgId: string,
    deviceId?: string | null
  ) => c.status === 'active'
    && c.partnerId === partnerId
    && await push.isAuthorisedForTicket(c.userId, partnerId, orgId, deviceId));
  push.admitPush.mockImplementation(async (pending: { userId: string; spec: unknown }[]) => pending);
  push.resolvePushJobs.mockImplementation(async (pending: { userId: string; spec: unknown }[]) =>
    pending.map((p) => ({ tokens: [{ token: 'tok', platform: 'ios', provider: 'apns' }], spec: p.spec })));
  push.dispatchPushToTokens.mockResolvedValue({ tokensFound: 1, dispatched: 1, errors: 0 });
  withSystemDbAccessContextMock.mockImplementation(async (fn: () => unknown) => {
    push.order.push('ctx:enter');
    const r = await fn();
    push.order.push('ctx:exit');
    return r;
  });
  getEmailServiceMock.mockReturnValue({ sendEmail: sendEmailMock });
}

describe('ticket.merged (#8972 W1, spec §3.7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    updateSetMock.mockReset();
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => unknown) => fn());
    getEmailServiceMock.mockReturnValue({ sendEmail: sendEmailMock });
  });

  const SURVIVOR = {
    id: 't-dst', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0002', ticketNumber: 'KQ-2', subject: 'Printer offline',
    assignedTo: 'u-2', deletedAt: null, deviceId: null, emailThreadKey: null, submitterEmail: 'other@acme.example',
  };
  const SOURCE = {
    id: 't-src', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0009', ticketNumber: 'KQ-9', subject: 'Printer still broken',
    mergedIntoTicketId: 't-dst', submitterEmail: 'enduser@acme.example', submitterName: 'End User', deletedAt: null,
  };
  const merged = (over: { actorUserId?: string; notifyRequester?: boolean } = {}) => handleTicketEvent({
    type: 'ticket.merged', ticketId: 't-dst', orgId: 'o-1', partnerId: 'p-1', actorUserId: over.actorUserId ?? 'u-1',
    eventId: 'evt-merge', payload: { sourceTicketId: 't-src', targetTicketId: 't-dst', notifyRequester: over.notifyRequester ?? true },
  });

  it('gives the survivor\'s assignee an in-app notice and emails the source requester ONCE, threaded to the survivor', async () => {
    selectMock.mockResolvedValue([]);
    selectMock
      .mockResolvedValueOnce([SURVIVOR])
      .mockResolvedValueOnce([SOURCE]);
    await merged();
    expect(push.createNotification).toHaveBeenCalledTimes(1);
    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u-2', type: 'ticket', link: '/tickets#T-2026-0002',
      dedupeKey: 'ticket:t-dst:merged:t-src:u-2',
    }));
    const customer = sendEmailMock.mock.calls.map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.purpose === 'ticket.customer_notification');
    expect(customer).toHaveLength(1);
    expect(customer[0]).toMatchObject({ to: 'enduser@acme.example' });
    expect(customer[0]!.subject).toContain('T-2026-0009');
    expect(customer[0]!.subject).toContain('T-2026-0002');
    expect(customer[0]!.html).toContain('T-2026-0002');
    expect((customer[0]!.headers as Record<string, string>)['In-Reply-To']).toBe('<ticket-t-dst@tickets.example.com>');
  });

  it('#12865: the merge notice names each ticket by its customer number (T-number, else the code)', async () => {
    selectMock.mockResolvedValue([]);
    selectMock
      .mockResolvedValueOnce([{ ...SURVIVOR, internalNumber: null }])
      .mockResolvedValueOnce([SOURCE]);
    await merged();
    const customer = sendEmailMock.mock.calls.map((c) => c[0] as { purpose: string; subject: string; html: string })
      .filter((e) => e.purpose === 'ticket.customer_notification');
    expect(customer[0]!.subject).toBe('[T-2026-0009] Merged into KQ-2: Printer still broken');
    expect(customer[0]!.html).toContain('KQ-2');
    expect(customer[0]!.html).not.toContain('KQ-9');
  });

  it('notifyRequester: false sends no requester email', async () => {
    selectMock.mockResolvedValue([]);
    selectMock.mockResolvedValueOnce([SURVIVOR]).mockResolvedValueOnce([SOURCE]);
    await merged({ notifyRequester: false });
    expect(sendEmailMock.mock.calls.filter((c) => (c[0] as { purpose: string }).purpose === 'ticket.customer_notification')).toEqual([]);
  });

  it('no assignee notice when the assignee did the merge', async () => {
    selectMock.mockResolvedValue([]);
    selectMock.mockResolvedValueOnce([SURVIVOR]).mockResolvedValueOnce([SOURCE]);
    await merged({ actorUserId: 'u-2', notifyRequester: false });
    expect(push.createNotification).not.toHaveBeenCalled();
  });

  it('retries (throws) while the source does not yet read as merged (pre-commit emission)', async () => {
    selectMock.mockResolvedValueOnce([SURVIVOR]).mockResolvedValueOnce([{ ...SOURCE, mergedIntoTicketId: null }]);
    await expect(merged()).rejects.toThrow(/not yet visible/i);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});

describe('ticket push fan-out (W07)', () => {
  beforeEach(() => {
    resetPushMocks();
    // getTicket, then getOrgName.
    selectMock.mockResolvedValueOnce([TICKET]).mockResolvedValueOnce([{ name: 'Acme' }]);
  });

  it('assigned: writes the in-app row with the dedupe key, then pushes after the context exits', async () => {
    await handleTicketEvent(assigned() as never);
    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u-2', orgId: 'o-1', type: 'ticket', dedupeKey: 'ticket:t-1:assigned:u-2:evt-1',
    }));
    expect(push.dispatchPushToTokens).toHaveBeenCalledWith(
      [{ token: 'tok', platform: 'ios', provider: 'apns' }],
      expect.objectContaining({ title: 'Ticket assigned to you', body: 'T-2026-0042 \u00b7 Acme' }),
      'ticket',
    );
    // #1105: the notification context closes BEFORE the Redis throttle
    // admission; the device read runs in its own short second context.
    // The last short context resolves the optional ticket-assignment Pushover,
    // after email and push are done, so it can never delay them.
    expect(push.order).toEqual(['ctx:enter', 'ctx:exit', 'admit', 'ctx:enter', 'tokens', 'ctx:exit', 'dispatch', 'ctx:enter', 'ctx:exit']);
    expect(sendEmailMock).toHaveBeenCalled();
  });

  it('dedupe replay (createNotification -> null): no push, no email', async () => {
    push.createNotification.mockResolvedValueOnce(null);
    await handleTicketEvent(assigned() as never);
    expect(push.dispatchPushToTokens).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('falls back to job.id when the event has no eventId (pre-deploy jobs)', async () => {
    await handleTicketEvent({ ...assigned(), eventId: undefined } as never, 'job-77');
    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'ticket:t-1:assigned:u-2:job-77' }));
  });

  it('foreign-partner assignee: no row, no push, no email, reported', async () => {
    push.loadUserCandidate.mockResolvedValueOnce({ userId: 'u-2', partnerId: 'p-OTHER', status: 'active', email: 'x@y' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await handleTicketEvent(assigned() as never);
    expect(push.createNotification).not.toHaveBeenCalled();
    expect(push.dispatchPushToTokens).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('assignedEnabled=false: in-app + email, no push', async () => {
    push.loadTicketPushPrefs.mockResolvedValueOnce({ assignedEnabled: false, slaScope: 'owned' });
    await handleTicketEvent(assigned() as never);
    expect(push.createNotification).toHaveBeenCalled();
    expect(sendEmailMock).toHaveBeenCalled();
    expect(push.admitPush).toHaveBeenCalledWith([]);
  });

  it('assignee lacking current ticket access receives no row, email, or push', async () => {
    push.isAuthorisedForTicket.mockResolvedValueOnce(false);
    await handleTicketEvent(assigned() as never);
    expect(push.createNotification).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(push.admitPush).toHaveBeenCalledWith([]);
  });

  /**
   * REGRESSION (#4281 review): `status !== 'active'` was a TERMINAL gate on the
   * whole collector, so an invited (not-yet-onboarded) technician assigned a
   * ticket silently lost the in-app row AND the assignment email that main sent
   * unconditionally. Account status is a PUSH precondition (a device cannot be
   * registered without a login), never a reason to withhold the inbox row.
   */
  it('invited assignee receives no subject-bearing notification channel', async () => {
    push.loadUserCandidate.mockResolvedValueOnce({ userId: 'u-2', partnerId: 'p-1', status: 'invited', email: 'invited@msp.example' });
    await handleTicketEvent(assigned() as never);
    expect(push.createNotification).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(push.dispatchPushToTokens).not.toHaveBeenCalled();
  });

  /**
   * REGRESSION (#4281 review): `tickets.partner_id` is deliberately NULLABLE
   * (see 2026-06-09-a-native-ticketing-core.sql — "old API code may still
   * insert tickets without it during a rolling deploy"), and both emitters
   * propagate the null verbatim. `assertSamePartner(candidate, null)` returns
   * false, which made the whole recipient terminal AND raised a Sentry error
   * framed as a forgery signal. A missing event partner gates the PUSH (already
   * conditional on event.partnerId) — never the row or the email.
   */
  it('legacy null event partner is resolved from the current ticket before every channel', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await handleTicketEvent({ ...assigned(), partnerId: null } as never);
    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-2' }));
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(push.isAuthorisedForTicket).toHaveBeenCalledWith('u-2', 'p-1', 'o-1', null);
    expect(sentry.captureException).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('stale assignment event cannot notify a user who is no longer assigned', async () => {
    selectMock.mockReset();
    selectMock.mockResolvedValueOnce([{ ...TICKET, assignedTo: 'u-3' }]);
    await handleTicketEvent(assigned() as never);
    expect(push.loadUserCandidate).not.toHaveBeenCalled();
    expect(push.createNotification).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  /**
   * REGRESSION (#4281 review): the up-to-500-recipient fan-out held one pooled
   * Postgres connection in an OPEN transaction across a Redis `multi()` and an
   * N-query device read per recipient (the #1105 class the worker's own comment
   * claims to avoid). The throttle admission is Redis-only and must run with no
   * DB context open; the device read gets its own short, batched context.
   */
  it('the Redis throttle admission runs AFTER the notification context closes (#1105)', async () => {
    await handleTicketEvent(assigned() as never);
    const firstExit = push.order.indexOf('ctx:exit');
    expect(firstExit).toBeGreaterThanOrEqual(0);
    expect(push.order.slice(0, firstExit)).not.toContain('admit');
    expect(push.order.slice(0, firstExit)).not.toContain('tokens');
    expect(push.order.indexOf('admit')).toBeGreaterThan(firstExit);
  });

  it('throttled / quiet-hours / apns-off: row + email, no dispatch', async () => {
    push.admitPush.mockResolvedValueOnce([]);
    await handleTicketEvent(assigned() as never);
    expect(push.dispatchPushToTokens).not.toHaveBeenCalled();
    expect(sendEmailMock).toHaveBeenCalled();
  });
});

describe('sla_breached fan-out (W07)', () => {
  const breach = (assigneeId: string | null) => ({
    type: 'ticket.sla_breached' as const, ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1', actorUserId: null, eventId: 'evt-2',
    payload: { target: 'response' as const, internalNumber: 'T-2026-0042', subject: 'Printer', assigneeId },
  });
  beforeEach(() => {
    resetPushMocks();
    selectMock.mockResolvedValueOnce([TICKET]).mockResolvedValueOnce([{ name: 'Acme' }]);
  });

  it("owner with slaScope 'owned' gets row + push + email; key has no eventId", async () => {
    await handleTicketEvent(breach('u-2') as never);
    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-2', dedupeKey: 'ticket:t-1:sla:response:u-2' }));
    expect(push.dispatchPushToTokens).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ title: 'SLA breached (response)' }), 'ticket');
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("owner with slaScope 'off' still gets the in-app row and the email — only the push stops (D6)", async () => {
    push.loadTicketPushPrefs.mockResolvedValueOnce({ assignedEnabled: true, slaScope: 'off' });
    await handleTicketEvent(breach('u-2') as never);
    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-2', dedupeKey: 'ticket:t-1:sla:response:u-2' }));
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(push.admitPush).toHaveBeenCalledWith([]);
    expect(push.dispatchPushToTokens).not.toHaveBeenCalled();
    // Channel preference is evaluated only after the security boundary.
    expect(push.isAuthorisedForTicket).toHaveBeenCalledWith('u-2', 'p-1', 'o-1', null);
  });

  it('owner who cannot access the current ticket receives no SLA channel', async () => {
    push.isAuthorisedForTicket.mockResolvedValueOnce(false);
    await handleTicketEvent(breach('u-2') as never);
    expect(push.createNotification).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(push.admitPush).toHaveBeenCalledWith([]);
  });

  it("an unauthorised 'any' subscriber gets NO row at all (asymmetry with the owner is deliberate)", async () => {
    push.listAnySlaSubscribers.mockResolvedValueOnce({ users: [{ userId: 'u-5', partnerId: 'p-1', status: 'active', email: null }], truncated: false });
    push.isAuthorisedForTicket.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await handleTicketEvent(breach('u-2') as never);
    const recipients = push.createNotification.mock.calls.map((c) => c[0].userId);
    expect(recipients).toEqual(['u-2']);
  });

  it("unassigned breach reaches only 'any' subscribers; no email", async () => {
    push.listAnySlaSubscribers.mockResolvedValueOnce({ users: [
      { userId: 'u-5', partnerId: 'p-1', status: 'active', email: null },
      { userId: 'u-6', partnerId: 'p-1', status: 'active', email: null },
    ], truncated: false });
    await handleTicketEvent(breach(null) as never);
    expect(push.createNotification).toHaveBeenCalledTimes(2);
    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-5', dedupeKey: 'ticket:t-1:sla:response:u-5' }));
    expect(push.dispatchPushToTokens).toHaveBeenCalledTimes(2);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("'any' subscriber who is also the owner is notified once", async () => {
    push.loadTicketPushPrefs.mockResolvedValueOnce({ assignedEnabled: true, slaScope: 'any' });
    push.listAnySlaSubscribers.mockResolvedValueOnce({ users: [{ userId: 'u-2', partnerId: 'p-1', status: 'active', email: 'a@b' }], truncated: false });
    await handleTicketEvent(breach('u-2') as never);
    expect(push.createNotification).toHaveBeenCalledTimes(1);
  });

  it("'any' subscriber without org access is filtered", async () => {
    push.listAnySlaSubscribers.mockResolvedValueOnce({ users: [{ userId: 'u-5', partnerId: 'p-1', status: 'active', email: null }], truncated: false });
    push.isAuthorisedForTicket.mockResolvedValueOnce(false);
    await handleTicketEvent(breach(null) as never);
    expect(push.createNotification).not.toHaveBeenCalled();
  });

  /**
   * REGRESSION (#4281 review): the owner's SLA email was pushed onto `emails`
   * BEFORE `notify()` ran the dedupe check, so a redelivered BullMQ job
   * suppressed the duplicate row and the duplicate push but re-emailed the
   * owner — contradicting the wave's stated invariant ("a retry re-pushes
   * nothing and re-emails nobody"). The assigned branch already got this right.
   */
  it('replay (createNotification -> null) re-emails nobody and re-pushes nothing', async () => {
    push.createNotification.mockResolvedValueOnce(null);
    await handleTicketEvent(breach('u-2') as never);
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(push.dispatchPushToTokens).not.toHaveBeenCalled();
  });

  it('invited owner receives no subject-bearing SLA channel', async () => {
    push.loadUserCandidate.mockResolvedValueOnce({ userId: 'u-2', partnerId: 'p-1', status: 'invited', email: 'tech@msp.example' });
    await handleTicketEvent(breach('u-2') as never);
    expect(push.createNotification).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(push.dispatchPushToTokens).not.toHaveBeenCalled();
  });

  it('null event partner: current ticket partner authorizes every SLA channel', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await handleTicketEvent({ ...breach('u-2'), partnerId: null } as never);
    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-2' }));
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(push.dispatchPushToTokens).toHaveBeenCalledTimes(1);
    expect(sentry.captureException).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('every dispatch happens after the system context exits', async () => {
    push.listAnySlaSubscribers.mockResolvedValueOnce({ users: [{ userId: 'u-5', partnerId: 'p-1', status: 'active', email: null }], truncated: false });
    await handleTicketEvent(breach('u-2') as never);
    const exitAt = push.order.lastIndexOf('ctx:exit');
    expect(push.order.filter((x) => x === 'dispatch').length).toBe(2);
    expect(push.order.slice(0, exitAt)).not.toContain('dispatch');
  });
});

describe('assignee notification: rich email', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => unknown) => fn());
    getEmailServiceMock.mockReturnValue({ sendEmail: sendEmailMock });
    process.env.DASHBOARD_URL = 'https://rmm.example.com/';
    // Fallback for every read after the queued ticket row (org name, device name).
    selectMock.mockResolvedValue([{ name: 'Client Co', displayName: 'FRONT-DESK-01', hostname: 'fd01' }]);
  });
  afterEach(() => {
    delete process.env.DASHBOARD_URL;
  });

  const ticketRow = { id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', ticketNumber: 'KQ04YOHZ-N', subject: 'Printer <down>', description: 'Line one\nLine <two>', priority: 'high', status: 'new', submitterName: 'Jane', submitterEmail: 'jane@client.example', deviceId: null };
  const event = { type: 'ticket.created' as const, ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1', actorUserId: 'u-1', eventId: 'evt-rich', payload: { assigneeId: 'u-2' } };

  it('sends an escaped assignee email with customer, priority, status, requester, body and an absolute link', async () => {
    selectMock.mockResolvedValueOnce([ticketRow]);

    await handleTicketEvent(event as never);

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const html = (sendEmailMock.mock.calls[0]![0] as { html: string }).html;
    expect(html).toContain('Client Co');
    expect(html).toContain('T-2026-0042');
    expect(html).toContain('high');
    expect(html).toContain('new');
    expect(html).toContain('Printer &lt;down&gt;');
    expect(html).toContain('Line one<br>Line &lt;two&gt;');
    expect(html).toContain('jane@client.example');
    expect(html).toContain('https://rmm.example.com/tickets/t-1');
    expect(html).not.toContain('<down>');
    expect(html).not.toContain('<two>');
    expect(html).not.toContain('FRONT-DESK-01'); // no linked device
    expect(html).toMatch(/>Status<\/td><td[^>]*>new</); // no custom status: core status
  });

  it('escapes every interpolated value (customer, number, priority, status, requester, device)', async () => {
    const x = '<img src=x onerror=alert(1)>';
    selectMock.mockResolvedValueOnce([{ ...ticketRow, internalNumber: `T-${x}`, priority: `high${x}`, status: `new${x}`, submitterName: `Jane${x}`, submitterEmail: `j${x}@client.example`, deviceId: 'd-1' }]);
    selectMock.mockResolvedValue([{ name: `Client${x}`, displayName: `Desk${x}`, hostname: 'fd01' }]);

    await handleTicketEvent(event as never);

    const html = (sendEmailMock.mock.calls[0]![0] as { html: string }).html;
    expect(html).not.toContain('<img');
    expect(html.split('&lt;img src=x onerror=alert(1)&gt;').length - 1).toBeGreaterThanOrEqual(6);
  });

  it('falls back to the hostname when the device display name is blank', async () => {
    selectMock.mockResolvedValueOnce([{ ...ticketRow, deviceId: 'd-1' }]);
    selectMock.mockResolvedValue([{ name: 'Client Co', displayName: '   ', hostname: 'WS-01' }]);

    await handleTicketEvent(event as never);

    expect((sendEmailMock.mock.calls[0]![0] as { html: string }).html).toMatch(/>Device<\/td><td[^>]*>WS-01</);
  });

  it('names the linked device when the ticket has one', async () => {
    selectMock.mockResolvedValueOnce([{ ...ticketRow, deviceId: 'd-1' }]);

    await handleTicketEvent(event as never);

    const html = (sendEmailMock.mock.calls[0]![0] as { html: string }).html;
    expect(html).toContain('FRONT-DESK-01');
  });

  it('shows the partner\'s configured status name when the ticket uses a custom status', async () => {
    selectMock.mockResolvedValueOnce([{ ...ticketRow, statusId: 's-1' }]);
    selectMock.mockResolvedValue([{ name: 'Waiting on vendor' }]);

    await handleTicketEvent(event as never);

    const html = (sendEmailMock.mock.calls[0]![0] as { html: string }).html;
    expect(html).toMatch(/>Status<\/td><td[^>]*>Waiting on vendor</);
  });

  it('renders inside the shared email layout (renderLayout + renderButton)', async () => {
    selectMock.mockResolvedValueOnce([ticketRow]);

    await handleTicketEvent(event as never);

    const html = (sendEmailMock.mock.calls[0]![0] as { html: string }).html;
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain(renderButton('Open ticket', 'https://rmm.example.com/tickets/t-1'));
    expect(html).toContain('Assigned to you: Printer &lt;down&gt;</h1>');
  });

  it('cuts the body at 1,200 characters (code points), keeping an emoji at the boundary whole', async () => {
    selectMock.mockResolvedValueOnce([{ ...ticketRow, description: `${'a'.repeat(1199)}\u{1F600}tail` }]);

    await handleTicketEvent(event as never);

    const html = (sendEmailMock.mock.calls[0]![0] as { html: string }).html;
    expect(html).toContain(`${'a'.repeat(1199)}\u{1F600}`);
    expect(html).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(html).not.toContain('tail');
  });

  it('counts an all-emoji body in characters, not UTF-16 units', async () => {
    selectMock.mockResolvedValueOnce([{ ...ticketRow, description: '\u{1F600}'.repeat(1300) }]);

    await handleTicketEvent(event as never);

    const html = (sendEmailMock.mock.calls[0]![0] as { html: string }).html;
    expect(html).toContain('\u{1F600}'.repeat(1200));
    expect(html).not.toContain('\u{1F600}'.repeat(1201));
  });

  // One case per lookup: moving ANY of the three below createNotification
  // would let it run after the anchor, so createNotification would have been
  // called by the time it throws and the first assertion below fails.
  it.each([
    { lookup: 'org name', before: [] as unknown[][] },
    { lookup: 'device name', before: [[{ name: 'Client Co' }]] },
    { lookup: 'status name', before: [[{ name: 'Client Co' }], [{ displayName: 'FRONT-DESK-01', hostname: 'fd01' }]] },
  ])('a failing $lookup lookup throws BEFORE the dedupe anchor, so the retry can still send', async ({ before }) => {
    const row = { ...ticketRow, deviceId: 'd-1', statusId: 's-1' };
    selectMock.mockResolvedValueOnce([row]);
    for (const r of before) selectMock.mockResolvedValueOnce(r);
    selectMock.mockRejectedValueOnce(new Error('connection reset'));

    await expect(handleTicketEvent(event as never)).rejects.toThrow('connection reset');
    expect(push.createNotification).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();

    // BullMQ retry of the same event: no dedupe row was written, so it sends once.
    selectMock.mockResolvedValueOnce([row]);
    selectMock.mockResolvedValueOnce([{ name: 'Client Co' }]);
    selectMock.mockResolvedValueOnce([{ displayName: 'FRONT-DESK-01', hostname: 'fd01' }]);
    selectMock.mockResolvedValueOnce([{ name: 'Waiting on vendor' }]);
    await handleTicketEvent(event as never);
    expect(push.createNotification).toHaveBeenCalledTimes(1);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const html = (sendEmailMock.mock.calls[0]![0] as { html: string }).html;
    expect(html).toContain('FRONT-DESK-01');
    expect(html).toMatch(/>Status<\/td><td[^>]*>Waiting on vendor</);
  });

  it('a replayed event (dedupe anchor already written) sends no email', async () => {
    push.createNotification.mockResolvedValueOnce(null);
    selectMock.mockResolvedValueOnce([ticketRow]);

    await handleTicketEvent(event as never);

    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});

describe('ticket-assignment Pushover to the assignee\'s own key', () => {
  const ticketRow = { id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', ticketNumber: 'KQ04YOHZ-N', subject: 'Printer down', description: 'x', priority: 'urgent', status: 'new', submitterName: 'Jane', submitterEmail: 'jane@client.example', deviceId: null };
  const event = { type: 'ticket.created' as const, ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1', actorUserId: 'u-1', eventId: 'evt-po', payload: { assigneeId: 'u-2' } };
  const APP = 'a'.repeat(30);
  const TEAM = 't'.repeat(30);
  const MINE = 'm'.repeat(30);
  // One fallback row serves every read after the ticket: org name, partner
  // settings and the assignee's (mock-opened) personal key.
  const withState = (notifications: Record<string, unknown>, personalKey: string | null) => {
    selectMock.mockResolvedValue([{ name: 'Client Co', settings: { notifications } }]);
    // Only the ASSIGNEE (u-2) has this key; asking for anyone else returns null.
    keyMock.load.mockImplementation(async (userId: string) => (userId === 'u-2' ? personalKey : null));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => unknown) => fn());
    getEmailServiceMock.mockReturnValue({ sendEmail: sendEmailMock });
    pushoverMock.send.mockResolvedValue({ success: true });
    process.env.DASHBOARD_URL = 'https://rmm.example.com';
  });
  afterEach(() => {
    delete process.env.DASHBOARD_URL;
  });

  it('pushes only to the assignee\'s own key, after the email', async () => {
    withState({ pushoverAppToken: APP, pushoverDefaultUser: TEAM, pushoverTicketAssignmentFallback: true }, MINE);
    selectMock.mockResolvedValueOnce([ticketRow]);

    await handleTicketEvent(event as never);

    expect(pushoverMock.send).toHaveBeenCalledTimes(1);
    const [config, payload] = pushoverMock.send.mock.calls[0]! as [Record<string, unknown>, Record<string, unknown>];
    expect(config).toMatchObject({ token: APP, user: MINE });
    expect(payload).toMatchObject({ alertName: 'Client Co: ticket assigned', severity: 'high', dashboardUrl: 'https://rmm.example.com/tickets/t-1' });
    expect(sendEmailMock.mock.invocationCallOrder[0]!).toBeLessThan(pushoverMock.send.mock.invocationCallOrder[0]!);
    expect(keyMock.load).toHaveBeenCalledWith('u-2');
    // Pushover's own reads happen only after the email went out.
    expect(sendEmailMock.mock.invocationCallOrder[0]!).toBeLessThan(keyMock.load.mock.invocationCallOrder[0]!);
    expect(keyMock.load).not.toHaveBeenCalledWith('u-1');
  });

  it('uses the ticket-derived priority, never the partner default priority, and keeps the partner sound', async () => {
    // A partner whose alert channels default to emergency (2) must not turn a
    // low-priority assignment into a repeating emergency push.
    withState({ pushoverAppToken: APP, pushoverDefaultPriority: 2, pushoverDefaultSound: 'siren' }, MINE);
    selectMock.mockResolvedValueOnce([{ ...ticketRow, priority: 'low' }]);

    await handleTicketEvent(event as never);

    expect(pushoverMock.send).toHaveBeenCalledTimes(1);
    const [config, payload] = pushoverMock.send.mock.calls[0]! as [Record<string, unknown>, Record<string, unknown>];
    expect(config).toMatchObject({ token: APP, user: MINE, sound: 'siren' });
    expect(config).not.toHaveProperty('priority');
    expect(payload).toMatchObject({ severity: 'low' });

    // What the real sender puts on the wire for that config and payload.
    const { sendPushoverNotification: realSend } = await vi.importActual<typeof import('../services/notificationSenders')>('../services/notificationSenders');
    const fetchMock = vi.fn(async (_url: unknown, _init?: { body?: string }) => new Response(JSON.stringify({ status: 1, request: 'r' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await realSend(config as never, payload as never);
    } finally {
      vi.unstubAllGlobals();
    }
    const form = new URLSearchParams(fetchMock.mock.calls[0]![1]!.body!);
    expect(form.get('priority')).toBe('-1');
    expect(form.get('sound')).toBe('siren');
    expect(form.has('retry')).toBe(false);
    expect(form.has('expire')).toBe(false);
  });

  it('a failure while preparing Pushover still sends the email and never fails the job', async () => {
    withState({ pushoverAppToken: APP }, MINE);
    keyMock.load.mockRejectedValueOnce(new Error('db down'));
    selectMock.mockResolvedValueOnce([ticketRow]);

    await expect(handleTicketEvent(event as never)).resolves.toBeUndefined();
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(pushoverMock.send).not.toHaveBeenCalled();
  });

  it('sends nothing for an assignee without a key while the partner fallback is off (default)', async () => {
    withState({ pushoverAppToken: APP, pushoverDefaultUser: TEAM }, null);
    selectMock.mockResolvedValueOnce([ticketRow]);

    await handleTicketEvent(event as never);

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(pushoverMock.send).not.toHaveBeenCalled();
  });

  it('uses the partner default key for an assignee without a key only when the fallback is on', async () => {
    withState({ pushoverAppToken: APP, pushoverDefaultUser: TEAM, pushoverTicketAssignmentFallback: true }, null);
    selectMock.mockResolvedValueOnce([ticketRow]);

    await handleTicketEvent(event as never);

    expect(pushoverMock.send).toHaveBeenCalledTimes(1);
    expect(pushoverMock.send.mock.calls[0]![0]).toMatchObject({ token: APP, user: TEAM });
  });

  it('sends nothing without a partner application token, even with a personal key', async () => {
    withState({ pushoverDefaultUser: TEAM, pushoverTicketAssignmentFallback: true }, MINE);
    selectMock.mockResolvedValueOnce([ticketRow]);

    await handleTicketEvent(event as never);

    expect(pushoverMock.send).not.toHaveBeenCalled();
  });

  it('a Pushover failure never fails the job or the email', async () => {
    withState({ pushoverAppToken: APP }, MINE);
    pushoverMock.send.mockRejectedValueOnce(new Error('network'));
    selectMock.mockResolvedValueOnce([ticketRow]);

    await expect(handleTicketEvent(event as never)).resolves.toBeUndefined();
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it('a replayed event (dedupe anchor already written) sends no Pushover', async () => {
    withState({ pushoverAppToken: APP }, MINE);
    push.createNotification.mockResolvedValueOnce(null);
    selectMock.mockResolvedValueOnce([ticketRow]);

    await handleTicketEvent(event as never);

    expect(pushoverMock.send).not.toHaveBeenCalled();
  });
});

/**
 * #12249: a held customer mail is not retried three times in six seconds and
 * then lost. The job is moved to the held error's retryAt, without spending an
 * attempt, while it is younger than TICKET_HELD_MAX_AGE_MS; past that it is
 * dropped with a logged reason. Payloads already delivered are recorded on the
 * job so a re-run does not send them twice.
 */
describe('held customer mail (#12249)', () => {
  const NOW = Date.UTC(2026, 10, 19, 15, 0, 0);
  const MIDNIGHT = new Date(Date.UTC(2026, 10, 20, 0, 0, 0));
  const heldError = (retryAt: Date) => Object.assign(new Error('held'), {
    name: 'EmailSendHeldError', reason: 'over_cap', partnerId: 'p-1', purpose: 'ticket.customer_notification', retryAt,
  });
  const commented = {
    type: 'ticket.commented', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
    actorUserId: 'u-1', eventId: 'evt-held', payload: { commentId: 'c-1', isPublic: true },
  } as const;
  const primeRequesterReads = () => selectMock
    .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-2026-0042', ticketNumber: 'KQ04YOHZ-N', subject: 'Printer', submitterEmail: 'enduser@acme.example' }])
    .mockResolvedValueOnce([{ slug: 'acme', settings: null }]);
  function fakeJob(over: { timestamp?: number; data?: Record<string, unknown> } = {}) {
    const job = {
      id: 'job-1',
      timestamp: over.timestamp ?? NOW - 60_000,
      data: { ...commented, ...(over.data ?? {}) } as Record<string, unknown>,
      updateData: vi.fn(async (d: Record<string, unknown>) => { job.data = d; }),
      moveToDelayed: vi.fn(async (_at: number, _token?: string) => undefined),
    };
    return job;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => unknown) => fn());
    getEmailServiceMock.mockReturnValue({ sendEmail: sendEmailMock });
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    sendEmailMock.mockReset().mockResolvedValue(undefined);
  });

  it('moves the job to retryAt without spending an attempt while inside the maximum age', async () => {
    primeRequesterReads();
    sendEmailMock.mockRejectedValueOnce(heldError(MIDNIGHT));
    const job = fakeJob();
    await expect(processTicketEventJob(job as never, 'lock-token')).rejects.toMatchObject({ name: 'DelayedError' });
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    const [at, token] = job.moveToDelayed.mock.calls[0]!;
    expect(token).toBe('lock-token');
    expect(at).toBeGreaterThanOrEqual(MIDNIGHT.getTime());
    expect(at).toBeLessThanOrEqual(MIDNIGHT.getTime() + 15 * 60 * 1000);
    // Nothing was delivered before the hold, so nothing is skipped on the re-run.
    expect(job.updateData).toHaveBeenCalledWith(expect.objectContaining({ heldDeliveredKeys: [] }));
  });

  it('drops the job with a logged reason once retryAt is past the maximum age', async () => {
    primeRequesterReads();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sendEmailMock.mockRejectedValueOnce(heldError(MIDNIGHT));
    // First attempted long enough ago that midnight is past its deadline.
    const job = fakeJob({ timestamp: MIDNIGHT.getTime() - TICKET_HELD_MAX_AGE_MS - 1 });
    await expect(processTicketEventJob(job as never, 'lock-token')).resolves.toBeUndefined();
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[email] held send dropped', expect.objectContaining({
      site: 'ticketNotifyWorker', reason: 'over_cap', partnerId: 'p-1', jobId: 'job-1',
    }));
    // Identifiers only: the recipient never reaches the log.
    expect(JSON.stringify(warn.mock.calls)).not.toContain('enduser@acme.example');
  });

  it('a payload already delivered before the hold is not sent again on the re-run', async () => {
    primeRequesterReads();
    await handleTicketEvent(commented as never);
    const sent = sendEmailMock.mock.calls[0]![0] as { purpose: string; to: string; subject: string };
    const key = ticketPayloadKey(sent);
    // Hashed: no recipient or subject in the job's Redis data.
    expect(key).toMatch(/^[0-9a-f]{64}$/);

    primeRequesterReads();
    sendEmailMock.mockClear();
    await processTicketEventJob(fakeJob({ data: { heldDeliveredKeys: [key] } }) as never, 'lock-token');
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('without the lock token the held error is thrown for the normal retry', async () => {
    primeRequesterReads();
    sendEmailMock.mockRejectedValueOnce(heldError(MIDNIGHT));
    const job = fakeJob();
    await expect(processTicketEventJob(job as never, undefined)).rejects.toMatchObject({ name: 'EmailSendHeldError' });
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });

  it('a non-held send failure still throws for the normal BullMQ retry', async () => {
    primeRequesterReads();
    sendEmailMock.mockRejectedValueOnce(new Error('smtp down'));
    const job = fakeJob();
    await expect(processTicketEventJob(job as never, 'lock-token')).rejects.toThrow('smtp down');
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });
});

const presence = vi.hoisted(() => vi.fn());
vi.mock('../services/assistRequests/presence', () => ({ readAssistPresenceHolder: presence }));

describe('ticket.requester_replied', () => {
  const reply = {
    type: 'ticket.requester_replied', ticketId: 't-1', orgId: 'o-1', partnerId: null, eventId: 'evt',
    payload: { commentId: 'c', channel: 'assist', previousTicketId: null, liveUserId: 'live' },
  } as const;

  beforeEach(() => {
    resetPushMocks();
    presence.mockResolvedValue({ userId: 'live', name: 'Lee' });
    selectMock
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', internalNumber: 'T-1', assignedTo: 'tech' }])
      .mockResolvedValueOnce([{ authorName: 'Sam' }])
      .mockResolvedValueOnce([{ name: 'Org' }]);
    push.loadTicketPushPrefs.mockResolvedValue({ assignedEnabled: false, repliesEnabled: true, slaScope: 'off' });
  });

  it('reads presence before collection and sends only the other technician a reply', async () => {
    await handleTicketEvent(reply);
    expect(presence).toHaveBeenCalledWith('t-1');
    expect(presence.mock.invocationCallOrder[0]!).toBeLessThan(withSystemDbAccessContextMock.mock.invocationCallOrder[0]!);
    expect(push.createNotification).toHaveBeenCalledTimes(1);
    expect(push.createNotification).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'ticket:t-1:reply:evt:tech' }));
    expect(push.dispatchPushToTokens).toHaveBeenCalledTimes(1);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it.each(['replay', 'opt-out'])('writes through the bell dedupe key but sends no push on %s', async mode => {
    if (mode === 'replay') push.createNotification.mockResolvedValue(null);
    else push.loadTicketPushPrefs.mockResolvedValue({ assignedEnabled: true, repliesEnabled: false, slaScope: 'owned' });
    await handleTicketEvent(reply);
    expect(push.createNotification).toHaveBeenCalledTimes(1);
    expect(push.dispatchPushToTokens).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});
