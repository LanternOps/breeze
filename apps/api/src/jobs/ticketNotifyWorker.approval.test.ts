/**
 * Customer work approval notifications (#4617 W04 T3), driven through the real
 * worker entry point (`handleTicketEvent`). A sibling of
 * ticketNotifyWorker.test.ts (same precedent as ticketNotifyWorker.leak.test.ts):
 * the main suite fakes `../db/schema` with string columns, while these tests
 * need the real table objects so the fake DB below can answer per table — and
 * so a ticket comment planted in the fixtures is only reachable if the code
 * under test actually reads `ticket_comments`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const h = vi.hoisted(() => ({
  rows: new Map<string, unknown[]>(),
  tablesRead: [] as string[],
  sendEmail: vi.fn(async (_p: Record<string, unknown>) => undefined),
  createNotification: vi.fn(async (_i: Record<string, unknown>) => 'n-1' as string | null),
  redisSet: vi.fn(async (..._a: unknown[]) => 'OK' as string | null),
  redisEval: vi.fn(async (..._a: unknown[]) => 1),
  emailServiceAvailable: true,
  redisAvailable: true,
  portalBase: vi.fn(() => 'https://msp.example/portal'),
  resolvePolicy: vi.fn(async (_orgId: string): Promise<unknown> => undefined),
  loadUserCandidate: vi.fn(async (id: string) => ({ userId: id, partnerId: 'p-1', status: 'active', email: `${id}@msp.example` })),
}));

vi.mock('bullmq', () => ({ Queue: vi.fn(() => ({ add: vi.fn() })), Worker: vi.fn() }));
vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({})),
  getRedis: vi.fn(() => (h.redisAvailable ? { set: h.redisSet, eval: h.redisEval } : null)),
}));
vi.mock('../services/email', () => ({ getEmailService: () => (h.emailServiceAvailable ? { sendEmail: h.sendEmail } : null) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../config/validate', () => ({ getConfig: () => ({ TICKETS_INBOUND_DOMAIN: 'tickets.example.com' }) }));
vi.mock('../services/ticketMailbox/resolveOutboundMailbox', () => ({ resolveOutboundMailbox: vi.fn(async () => null) }));
vi.mock('../services/ticketMailbox/graphReplySender', () => ({ sendThreadedReply: vi.fn(), sendNewMail: vi.fn() }));
vi.mock('../services/userNotifications', () => ({ createNotification: h.createNotification }));
vi.mock('../services/portal/timezone', () => ({ resolveOrgTimezone: vi.fn(async () => 'America/Denver') }));
vi.mock('../services/portalAccessPolicy', async (orig) => ({
  ...(await orig<typeof import('../services/portalAccessPolicy')>()), resolvePortalAccessPolicy: h.resolvePolicy,
}));
vi.mock('../services/portalUrl', () => ({ portalBase: () => h.portalBase() }));
vi.mock('../services/ticketPush', async (orig) => {
  const actual = await orig<typeof import('../services/ticketPush')>();
  return {
    ...actual,
    loadUserCandidate: h.loadUserCandidate,
    isEligibleTicketRecipient: vi.fn(async (c: { status: string; partnerId: string }, partnerId: string) =>
      c.status === 'active' && c.partnerId === partnerId),
    admitPush: vi.fn(async () => []),
    resolvePushJobs: vi.fn(async () => []),
  };
});

// Table-keyed fake: every select resolves the fixture rows of the table it
// read FROM (filters are not evaluated — fixtures hold exactly one row per
// table), and records which tables were read. Exception: a portal login is
// returned only when the query names its address and org.
vi.mock('../db', () => {
  const chain = () => {
    let table = '';
    const c: Record<string, unknown> = {};
    c.from = (t: unknown) => { table = getTableName(t as never); h.tablesRead.push(table); return c; };
    let params: unknown[] = [];
    c.where = (cond: SQL) => { if (table === 'portal_users') params = new PgDialect().sqlToQuery(cond).params; return c; };
    const rows = () => (h.rows.get(table) ?? []).filter((row) =>
      table !== 'portal_users' || ['orgId', 'email'].every((k) => params.includes((row as Record<string, unknown>)[k])));
    for (const m of ['innerJoin', 'leftJoin', 'orderBy', 'limit']) c[m] = () => c;
    c.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(rows()).then(resolve, reject);
    return c;
  };
  return {
    db: { select: () => chain(), update: () => ({ set: () => ({ where: async () => [] }) }) },
    withSystemDbAccessContext: async <T>(fn: () => Promise<T>) => fn(),
    withDbTransaction: async <T>(fn: () => Promise<T>) => fn(),
    runOutsideDbContext: <T>(fn: () => T) => fn(),
  };
});

import { emailTemplateFieldDefaults, type PortalAccessPolicyRowValues } from '@breeze/shared';
import { pickEffectivePortalAccessPolicy } from '../services/portalAccessPolicy';
import { captureException } from '../services/sentry';
import { handleTicketEvent } from './ticketNotifyWorker';
import { APPROVAL_NOTIFY_COOLDOWN_SECONDS } from './ticketApprovalNotify';

const REQ = '11111111-1111-4111-8111-111111111111';
const TICKET = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';

const SECRETS = ['SECRET-INTERNAL-NOTE', 'SECRET-DESCRIPTION', 'SECRET-TIME-NOTE', 'SECRET-STAFF-MESSAGE', 'Tina Technician'];

function requestRow(over: Record<string, unknown> = {}) {
  return {
    id: REQ, orgId: ORG, ticketId: TICKET, trigger: 'budget', origin: 'auto', status: 'pending', revision: 2,
    enforcement: 'soft', requestedByUserId: 'staff-requester', requestedAt: new Date('2026-12-01T10:00:00Z'),
    expiresAt: new Date('2026-12-04T10:00:00Z'), message: 'SECRET-STAFF-MESSAGE',
    budgetMinutesAtRequest: 600, consumedMinutesAtRequest: 585, budgetAmountAtRequest: '1500.00',
    consumedAmountAtRequest: '1462.50', currencyCode: 'USD', requestedExtensionMinutes: 150,
    requestedExtensionAmount: '375.00', coverageStartsAt: null, coverageEndsAt: null, afterHoursWorkTypeId: null,
    approverEmails: ['approver@customer.example'], notifyEmails: ['requester@customer.example'],
    decidedAt: null, decisionOrigin: null, decidedByPortalUserId: null, decidedByUserId: null, signerName: null,
    signerEmail: null, decisionMethod: null, decisionReference: null, decisionNote: null, decidedRevision: null,
    approvedExtensionMinutes: null, approvedExtensionAmount: null, ipAddress: null, userAgent: null,
    createdAt: new Date(), updatedAt: new Date(),
    ...over,
  };
}

const login = (email: string, over: Record<string, unknown> = {}) =>
  ({ orgId: ORG, email, status: 'active', browserAccess: 'granted', authMethod: 'password', hasPassword: true, provider: null, ...over });

/** The organization's sign-in settings; the defaults are password only. */
const policy = (org: Partial<PortalAccessPolicyRowValues> = {}) => pickEffectivePortalAccessPolicy(
  { entraEnabled: null, googleEnabled: null, passwordMode: null, selfRegistrationMode: null, ssoNewPersonMode: null, ssoSessionMaxHours: null, ...org },
  null, { entra: true, google: true, selfRegistration: false }, { entraTenantProven: true, googleDomainVerified: true });

function seed(o: { request?: Record<string, unknown> | null; ticket?: Record<string, unknown>; partnerSettings?: unknown; enableTickets?: boolean | null; branding?: Record<string, unknown>; logins?: Array<Record<string, unknown>> } = {}) {
  h.rows.clear();
  if (o.request !== null) h.rows.set('ticket_approval_requests', [requestRow(o.request ?? {})]);
  h.rows.set('tickets', [{
    id: TICKET, orgId: ORG, partnerId: 'p-1', internalNumber: 'T-1042', ticketNumber: 'TKT-1', subject: 'Server migration',
    description: 'SECRET-DESCRIPTION', assignedTo: 'tech-1', deletedAt: null, deviceId: null, ...(o.ticket ?? {}),
  }]);
  h.rows.set('organizations', [{ id: ORG, name: 'Customer Co', partnerId: 'p-1' }]);
  h.rows.set('partners', [{ id: 'p-1', name: 'Lantern IT', settings: o.partnerSettings ?? {} }]);
  h.rows.set('portal_branding', o.branding ? [{ enableTickets: true, ...o.branding }]
    : o.enableTickets === null || o.enableTickets === undefined ? [] : [{ enableTickets: o.enableTickets }]);
  h.rows.set('portal_users', o.logins ?? [login('approver@customer.example')]);
  // Planted content no customer email may ever carry.
  h.rows.set('ticket_comments', [{ id: 'c-1', ticketId: TICKET, content: 'SECRET-INTERNAL-NOTE', isPublic: false, authorName: 'Tina Technician' }]);
  h.rows.set('time_entries', [{ id: 'te-1', ticketId: TICKET, notes: 'SECRET-TIME-NOTE', userId: 'tech-1' }]);
  h.rows.set('users', [{ id: 'tech-1', name: 'Tina Technician', email: 'tina@msp.example' }]);
}

const requested = (over: Record<string, unknown> = {}) => ({
  type: 'ticket.approval_requested' as const, ticketId: TICKET, orgId: ORG, partnerId: 'p-1', actorUserId: null,
  eventId: 'evt-r1', payload: { requestId: REQ, trigger: 'budget' as const, revision: 2, created: true, ...over },
});
const decided = (status: 'approved' | 'denied' | 'expired' | 'cancelled', actorUserId: string | null = null) => ({
  type: 'ticket.approval_decided' as const, ticketId: TICKET, orgId: ORG, partnerId: 'p-1', actorUserId,
  eventId: `evt-d-${status}`, payload: { requestId: REQ, trigger: 'budget' as const, status },
});

const sent = () => h.sendEmail.mock.calls.map((c) => c[0] as { to: string; subject: string; html: string; purpose: string; partnerId?: string });

beforeEach(() => {
  vi.clearAllMocks();
  h.tablesRead.length = 0;
  h.redisAvailable = true;
  h.emailServiceAvailable = true;
  h.redisSet.mockResolvedValue('OK');
  h.createNotification.mockResolvedValue('n-1');
  h.portalBase.mockReturnValue('https://msp.example/portal');
  h.resolvePolicy.mockResolvedValue(policy());
});

describe('ticket.approval_requested', () => {
  it('sends approvers and notify recipients DISTINCT templates, one message per address, on the partner lane', async () => {
    seed();
    await handleTicketEvent(requested());
    const mails = sent();
    expect(mails.map((m) => m.to).sort()).toEqual(['approver@customer.example', 'requester@customer.example']);
    const approver = mails.find((m) => m.to === 'approver@customer.example')!;
    const notify = mails.find((m) => m.to === 'requester@customer.example')!;
    expect(approver.subject).toBe('[T-1042] Your approval is needed: Server migration');
    expect(notify.subject).toBe('[T-1042] Approval requested: Server migration');
    for (const m of mails) {
      // #12865: one number, the T-number; the 10-character code is not shown beside it.
      expect(m.subject).not.toContain('TKT-1');
      expect(m.html).not.toContain('TKT-1');
    }
    expect(approver.html).toContain('T-1042');
    expect(approver.html).toContain('Up to 2 h 30 m');
    expect(approver.html).toContain('$375.00');
    expect(approver.html).toContain('Budget 10 h, used 9 h 45 m');
    // The deep link points at the authenticated portal page and carries no token.
    expect(approver.html).toContain('https://msp.example/portal/approvals#11111111-1111-4111-8111-111111111111');
    expect(approver.html).not.toMatch(/token=|[?&]t=/);
    for (const m of mails) {
      expect(m.purpose).toBe('ticket.customer_notification');
      expect(m.partnerId).toBe('p-1');
    }
  });

  it('no customer email ever carries ticket comments, the description, time-entry notes, staff names or the staff message', async () => {
    seed();
    await handleTicketEvent(requested());
    seed({ request: { status: 'approved', decidedAt: new Date() } });
    await handleTicketEvent(decided('approved'));
    const mails = sent();
    expect(mails.length).toBeGreaterThanOrEqual(3);
    for (const m of mails) for (const secret of SECRETS) {
      expect(m.html, `${m.subject} leaked ${secret}`).not.toContain(secret);
      expect(m.subject).not.toContain(secret);
    }
    expect(h.tablesRead).not.toContain('ticket_comments');
    expect(h.tablesRead).not.toContain('time_entries');
  });

  it('#12865: a ticket without a T-number names itself by its 10-character code', async () => {
    seed({ ticket: { internalNumber: null } });
    await handleTicketEvent(requested());
    const approver = sent().find((m) => m.to === 'approver@customer.example')!;
    expect(approver.subject).toBe('[TKT-1] Your approval is needed: Server migration');
  });

  it('a partner template override applies to the approver email', async () => {
    seed({ partnerSettings: { emailTemplates: { ticket_approval_requested_approver: {
      subject: 'Please sign off on {{ticket_number}}', heading: null, buttonLabel: 'Open the portal', html: null,
    } } } });
    await handleTicketEvent(requested());
    const approver = sent().find((m) => m.to === 'approver@customer.example')!;
    expect(approver.subject).toBe('Please sign off on T-1042');
    expect(approver.html).toContain('Open the portal');
    // The notify template is not touched by the approver override.
    expect(sent().find((m) => m.to === 'requester@customer.example')!.subject).toBe('[T-1042] Approval requested: Server migration');
  });

  it('with no approver on file, staff get the in-app notice (once per request) and the requester is still told', async () => {
    seed({ request: { approverEmails: [] } });
    await handleTicketEvent(requested());
    const notices = h.createNotification.mock.calls.map((c) => c[0] as { userId: string; title: string; dedupeKey: string; link: string });
    expect(notices.map((n) => n.userId).sort()).toEqual(['staff-requester', 'tech-1']);
    for (const n of notices) {
      expect(n.title).toBe('No approver on file: T-1042');
      expect(n.dedupeKey).toBe(`ticket-approval:${REQ}:no-approver:${n.userId}`);
      expect(n.link).toBe('/tickets#T-1042');
    }
    expect(sent().map((m) => m.to)).toEqual(['requester@customer.example']);
  });

  it('when the org switched portal ticketing off, no customer email is sent and staff are told to record on behalf', async () => {
    seed({ enableTickets: false });
    await handleTicketEvent(requested());
    expect(h.sendEmail).not.toHaveBeenCalled();
    const notices = h.createNotification.mock.calls.map((c) => c[0] as { title: string; message: string; dedupeKey: string });
    expect(notices).toHaveLength(2);
    expect(notices[0]!.title).toBe('Portal approvals are off: T-1042');
    expect(notices[0]!.message).toMatch(/record the decision on the customer's behalf/);
    expect(notices[0]!.dedupeKey).toMatch(new RegExp(`^ticket-approval:${REQ}:portal-off:`));
  });

  it('a missing branding row is fail-open: emails go out', async () => {
    seed({ enableTickets: null });
    await handleTicketEvent(requested());
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
  });

  it('a request not yet visible (uncommitted) throws so BullMQ retries, and sends nothing', async () => {
    seed({ request: null });
    await expect(handleTicketEvent(requested())).rejects.toThrow(/likely uncommitted/);
    seed({ request: { revision: 1 } });
    await expect(handleTicketEvent(requested({ revision: 2 }))).rejects.toThrow(/likely uncommitted/);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('a superseded revision or a request no longer pending sends nothing', async () => {
    seed({ request: { revision: 3 } });
    await handleTicketEvent(requested({ revision: 2 }));
    seed({ request: { status: 'cancelled' } });
    await handleTicketEvent(requested());
    seed({ ticket: { deletedAt: new Date() } });
    await handleTicketEvent(requested());
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(h.createNotification).not.toHaveBeenCalled();
  });

  it(`throttles re-notification per request: one claim per ${APPROVAL_NOTIFY_COOLDOWN_SECONDS}s window`, async () => {
    expect(APPROVAL_NOTIFY_COOLDOWN_SECONDS).toBe(15 * 60);
    seed();
    await handleTicketEvent(requested());
    expect(h.redisSet).toHaveBeenCalledWith(`ticket-approval-notify:${REQ}`, 'evt-r1', 'EX', 900, 'NX');
    expect(h.sendEmail).toHaveBeenCalledTimes(2);

    // A burst of held entries bumps the revision; inside the window the claim fails.
    h.redisSet.mockResolvedValue(null);
    seed({ request: { revision: 3 } });
    await handleTicketEvent({ ...requested({ revision: 3, created: false }), eventId: 'evt-r2' });
    seed({ request: { revision: 4 } });
    await handleTicketEvent({ ...requested({ revision: 4, created: false }), eventId: 'evt-r3' });
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
  });

  it('a throttled event still writes the staff notice (in-app is not throttled; it dedupes per request)', async () => {
    h.redisSet.mockResolvedValue(null);
    seed({ request: { approverEmails: [] } });
    await handleTicketEvent(requested());
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(h.createNotification).toHaveBeenCalledTimes(2);
  });

  it('fails OPEN when Redis is unavailable or errors: the approval email is sent', async () => {
    h.redisAvailable = false;
    seed();
    await handleTicketEvent(requested());
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
    h.redisAvailable = true;
    h.redisSet.mockRejectedValue(new Error('redis down'));
    await handleTicketEvent({ ...requested(), eventId: 'evt-r9' });
    expect(h.sendEmail).toHaveBeenCalledTimes(4);
  });

  it('one recipient failing does not stop the others or fail the job', async () => {
    seed();
    h.sendEmail.mockRejectedValueOnce(new Error('bounce'));
    await expect(handleTicketEvent(requested())).resolves.toBeUndefined();
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
  });

  it('when EVERY send fails, the throttle claim is released and the job throws so BullMQ retries', async () => {
    seed();
    h.sendEmail.mockRejectedValue(new Error('smtp down'));
    await expect(handleTicketEvent(requested())).rejects.toThrow(/approval email/);
    // Compare-and-delete: only this event's own claim is released.
    expect(h.redisEval).toHaveBeenCalledWith(expect.stringContaining('del'), 1, `ticket-approval-notify:${REQ}`, 'evt-r1');
    h.sendEmail.mockReset();
    h.sendEmail.mockResolvedValue(undefined);
  });

  it('with no email transport configured the claim is released and the job throws', async () => {
    seed();
    h.emailServiceAvailable = false;
    await expect(handleTicketEvent(requested())).rejects.toThrow(/approval email/);
    expect(h.redisEval).toHaveBeenCalled();
  });

  it('the notify copy never claims a billing contact exists', async () => {
    seed({ request: { approverEmails: [] } });
    await handleTicketEvent(requested());
    expect(sent()[0]!.html).not.toMatch(/billing contact/i);
  });

  it('an after-hours request states the work in words, with no budget figures', async () => {
    seed({ request: {
      trigger: 'after_hours', requestedExtensionMinutes: null, requestedExtensionAmount: null,
      budgetMinutesAtRequest: null, consumedMinutesAtRequest: null, budgetAmountAtRequest: null, consumedAmountAtRequest: null,
      coverageStartsAt: new Date('2026-12-05T01:00:00Z'), coverageEndsAt: new Date('2026-12-05T05:00:00Z'),
    } });
    await handleTicketEvent({ ...requested(), payload: { ...requested().payload, trigger: 'after_hours' } });
    const approver = sent().find((m) => m.to === 'approver@customer.example')!;
    expect(approver.html).toContain('After-hours work');
    expect(approver.html).not.toContain('Budget');
  });
});

describe('ticket.approval_requested: an approver without a portal login', () => {
  const approverMail = () => sent().find((m) => m.to === 'approver@customer.example')!;
  const support = { supportPhone: '555 0100', supportEmail: 'help@example.com' };
  const HINT = 'You don&#39;t need a portal account to answer.';

  it('is told whom to call or write to, and is not asked to sign in', async () => {
    seed({ logins: [], branding: support });
    await handleTicketEvent(requested());
    const { html, subject } = approverMail();
    expect(subject).toBe('[T-1042] Your approval is needed: Server migration');
    expect(html).toContain(`${HINT} Call 555 0100 or write to help@example.com with your answer and the ticket number T-1042, and someone will record your decision.`);
    // The decision cannot be made from here, so there is no button to a sign-in page.
    expect(html).not.toMatch(/sign in/i);
    expect(html).not.toContain('/approvals#');
    // A reply does not reach the ticket, so none is offered.
    expect(html).not.toMatch(/reply/i);
    // The ask and the deadline stay.
    expect(html).toContain('Up to 2 h 30 m ($375.00) more');
    expect(html).toContain('Please decide by Dec 4, 2026');
  });

  it('an approver with a login keeps the button and gets no hint', async () => {
    seed({ branding: support });
    await handleTicketEvent(requested());
    expect(approverMail().html).toContain('Sign in to the portal to approve or decline. Please decide by Dec 4, 2026');
    expect(approverMail().html).toContain('/approvals#');
    expect(approverMail().html).not.toContain(HINT);
  });

  it('each approver gets the mail that fits their own login', async () => {
    seed({ branding: support, request: { approverEmails: ['approver@customer.example', 'nologin@customer.example'] } });
    await handleTicketEvent(requested());
    const mails = sent();
    expect(mails).toHaveLength(3);
    expect(approverMail().html).not.toContain(HINT);
    expect(mails.find((m) => m.to === 'nologin@customer.example')!.html).toContain(HINT);
    // The requester's copy asks for nothing, so it does not change.
    expect(mails.find((m) => m.to === 'requester@customer.example')!.html).not.toContain(HINT);
  });

  it.each([
    ['not set up yet', { status: 'invited' }],
    ['disabled', { status: 'disabled' }],
    ['without browser access', { browserAccess: 'none' }],
    ['of another organization', { orgId: '44444444-4444-4444-8444-444444444444' }],
  ])('a login %s cannot decide, so it counts as none', async (_name, over) => {
    seed({ logins: [login('approver@customer.example', over)] });
    await handleTicketEvent(requested());
    expect(approverMail().html).toContain(HINT);
  });

  it.each([
    ['Microsoft', { entraEnabled: true }, '"Sign in with Microsoft"'],
    ['Google', { googleEnabled: true }, '"Sign in with Google"'],
    ['both', { entraEnabled: true, googleEnabled: true }, '"Sign in with Microsoft" or "Sign in with Google"'],
  ])('someone new whom a first sign-in with %s may let in gets the button and the contact', async (_name, providers, buttons) => {
    h.resolvePolicy.mockResolvedValue(policy({ ...providers, ssoNewPersonMode: 'instant' }));
    seed({ logins: [], branding: support });
    await handleTicketEvent(requested());
    const { html } = approverMail();
    expect(html).toContain(`Sign in with your work account: choose ${buttons.replaceAll('"', '&quot;')} in the portal. `
      + 'If you can&#39;t sign in, call 555 0100 or write to help@example.com with your answer and the ticket number T-1042, and someone will record your decision.');
    expect(html).toContain('/approvals#');
    // One request to sign in, not two.
    expect(html).not.toContain('Sign in to the portal to approve or decline.');
  });

  it('when the sign-in settings cannot be read, the mail goes out with both ways and the failure is logged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.resolvePolicy.mockRejectedValue(new Error('policy read failed'));
    seed({ branding: support });
    await handleTicketEvent(requested());
    expect(approverMail().html).toContain('Sign in to the portal to answer. If you can&#39;t sign in, call 555 0100');
    expect(approverMail().html).toContain('/approvals#');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('portal access policy unavailable'), 'policy read failed');
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'policy read failed' }));
    log.mockRestore();
  });

  it('falls back to the support contact of the partner, then to its name', async () => {
    seed({ logins: [], branding: { supportEmail: ' ', supportPhone: null }, partnerSettings: { contact: { supportPhone: '555 0199', phone: '555 0111', email: 'private@example.com' } } });
    await handleTicketEvent(requested());
    expect(approverMail().html).toContain(`${HINT} Call 555 0199 with your answer`);
    h.sendEmail.mockClear();
    // The general company contact is not a support contact: never shown to customers.
    seed({ logins: [], partnerSettings: { contact: { phone: '555 0111', email: 'private@example.com' } } });
    await handleTicketEvent(requested());
    expect(approverMail().html).toContain(`${HINT} Contact Lantern IT with your answer`);
    expect(approverMail().html).not.toContain('private@example.com');
  });

  it('the hint survives a text the partner saved', async () => {
    seed({ logins: [], branding: support, partnerSettings: { emailTemplates: { ticket_approval_requested_approver: {
      subject: null, heading: null, buttonLabel: null, html: '<p>Own words.</p><p>{{cta_button}}</p><p>Kind regards</p>',
    } } } });
    await handleTicketEvent(requested());
    expect(approverMail().html).toMatch(/Own words\.[\s\S]*Call 555 0100[\s\S]*Kind regards/);
  });

  // Copies saved before the wording changed still say "deny".
  it.each(['decline', 'deny'])('a saved copy of the default text ("%s") loses its sign-in sentence, and only for those without a login', async (word) => {
    const html = emailTemplateFieldDefaults('ticket_approval_requested_approver').html
      .replace('more work', 'extra work').replace('approve or decline', `approve or ${word}`);
    const partnerSettings = { emailTemplates: { ticket_approval_requested_approver: { subject: null, heading: null, buttonLabel: null, html } } };
    seed({ logins: [], branding: support, partnerSettings });
    await handleTicketEvent(requested());
    expect(approverMail().html).toContain('extra work');
    expect(approverMail().html).not.toMatch(/sign in/i);
    expect(approverMail().html).toContain('Please decide by Dec 4, 2026');
    h.sendEmail.mockClear();
    seed({ branding: support, partnerSettings });
    await handleTicketEvent(requested());
    expect(approverMail().html).toContain(`Sign in to the portal to approve or ${word}.`);
  });

  it('escapes what staff typed as the support contact', async () => {
    seed({ logins: [], branding: { supportPhone: '<b>1</b>' } });
    await handleTicketEvent(requested());
    expect(approverMail().html).toContain('Call &lt;b&gt;1&lt;/b&gt; with');
  });

  it('without a portal address nobody can press a button, so everybody gets the hint', async () => {
    h.portalBase.mockImplementation(() => { throw new Error('no portal URL'); });
    seed({ branding: support });
    await handleTicketEvent(requested());
    expect(approverMail().html).toContain(HINT);
    expect(approverMail().html).not.toMatch(/sign in/i);
  });
});

describe('ticket.approval_decided', () => {
  it('notifies the ticket assignee and the requesting user in-app, and confirms to the customer recipients', async () => {
    seed({ request: { status: 'approved', decidedAt: new Date() } });
    await handleTicketEvent(decided('approved'));
    const notices = h.createNotification.mock.calls.map((c) => c[0] as { userId: string; title: string; dedupeKey: string; orgId: string });
    expect(notices.map((n) => n.userId).sort()).toEqual(['staff-requester', 'tech-1']);
    expect(notices[0]!.title).toBe('Customer approved more work: T-1042');
    expect(notices[0]!.orgId).toBe(ORG);
    expect(notices[0]!.dedupeKey).toBe(`ticket-approval:${REQ}:decided:approved:${notices[0]!.userId}`);
    const mails = sent();
    expect(mails.map((m) => m.to).sort()).toEqual(['approver@customer.example', 'requester@customer.example']);
    expect(mails[0]!.subject).toBe('[T-1042] Work approval approved: Server migration');
  });

  it('tells the customer "declined", the word of the portal pages, and staff "denied" as before', async () => {
    seed({ request: { status: 'denied', decidedAt: new Date() } });
    await handleTicketEvent(decided('denied'));
    const mails = sent();
    expect(mails).toHaveLength(2);
    for (const m of mails) {
      expect(m.subject).toBe('[T-1042] Work approval declined: Server migration');
      expect(m.html).toContain('>Work approval declined</h1>');
      expect(m.html).toContain('was declined.');
      expect(m.html).not.toMatch(/den(y|ied)/i);
    }
    expect((h.createNotification.mock.calls[0]![0] as { title: string }).title).toBe('Customer denied more work: T-1042');
    // The stored status still names the claim, so a decision is confirmed once.
    expect(h.redisSet).toHaveBeenCalledWith(`ticket-approval-notify:${REQ}:decided:denied`, 'evt-d-denied', 'EX', 7 * 24 * 3600, 'NX');
  });

  it('does not notify the staff member who recorded the decision themselves', async () => {
    seed({ request: { status: 'denied', decidedAt: new Date() } });
    await handleTicketEvent(decided('denied', 'tech-1'));
    expect(h.createNotification.mock.calls.map((c) => (c[0] as { userId: string }).userId)).toEqual(['staff-requester']);
  });

  it.each(['expired', 'cancelled'] as const)('a %s request notifies staff but sends the customer nothing', async (status) => {
    seed({ request: { status } });
    await handleTicketEvent(decided(status));
    expect(h.createNotification).toHaveBeenCalled();
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('a decision whose row still reads pending (rolled back or uncommitted) sends no email and retries', async () => {
    seed({ request: { status: 'pending' } });
    await expect(handleTicketEvent(decided('approved'))).rejects.toThrow(/likely uncommitted/);
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(h.createNotification).not.toHaveBeenCalled();
  });

  it('a decided event that no longer matches the stored status, or whose request is gone, sends nothing', async () => {
    seed({ request: { status: 'denied' } });
    await handleTicketEvent(decided('approved'));
    seed({ request: null });
    await handleTicketEvent(decided('approved'));
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(h.createNotification).not.toHaveBeenCalled();
  });

  it('the customer confirmation is sent at most once per request and status', async () => {
    seed({ request: { status: 'approved', decidedAt: new Date() } });
    await handleTicketEvent(decided('approved'));
    expect(h.redisSet).toHaveBeenCalledWith(`ticket-approval-notify:${REQ}:decided:approved`, 'evt-d-approved', 'EX', 7 * 24 * 3600, 'NX');
    h.redisSet.mockResolvedValue(null);
    await handleTicketEvent(decided('approved'));
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
  });
});
