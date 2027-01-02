import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const PARTNER_ID = '11111111-1111-4111-8111-111111111111';
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_ID = '99999999-9999-4999-8999-999999999999';
const NEW_TICKET_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_TICKET_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CLOSED_TICKET_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const PORTAL_USER_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const CONTACT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

type AuthState = { accessibleOrgIds: string[] | null };

const { authRef, mockDb, hoisted } = vi.hoisted(() => ({
  authRef: { current: { accessibleOrgIds: null as string[] | null } as AuthState },
  mockDb: { select: vi.fn(), update: vi.fn(), transaction: vi.fn() },
  hoisted: {
    createTicket: vi.fn(),
    getPortalUserForValidation: vi.fn(),
    addTicketComment: vi.fn(),
    claimMessageLink: vi.fn(),
    findLinkByMessageId: vi.fn(),
    resolveConfirmedContact: vi.fn(),
    findPortalUserByEmail: vi.fn(),
    matchContactByEmail: vi.fn(),
    insertEmailAuthoredComment: vi.fn(),
    ticketThreadAnchor: vi.fn(),
    writeAuditEvent: vi.fn(),
    getOrgPolicy: vi.fn(),
    applyDlp: vi.fn(),
    draftTicketFromEmail: vi.fn(),
    checkBudgetDetailed: vi.fn(),
    resolveModel: vi.fn(),
    anthropicClientFor: vi.fn(),
    settleInvocation: vi.fn(),
    reserveAiBudget: vi.fn(),
    markAiBudgetReservationIndeterminate: vi.fn(),
    releaseUnusedAiBudgetReservation: vi.fn(),
    captureException: vi.fn(),
    anthropicClient: { messages: { create: vi.fn() } },
  },
}));

vi.mock('../../middleware/officeAddinTechAuth', () => ({
  officeAddinTechAuthMiddleware: vi.fn(async (c: any, next: any) => {
    const accessibleOrgIds = authRef.current.accessibleOrgIds;
    c.set('officeAddinAuth', {
      userId: USER_ID,
      partnerId: PARTNER_ID,
      bindingId: 'binding-1',
      token: 'tok',
      user: { email: 'tech@partner.example', name: 'Tech Person' },
      accessibleOrgIds,
      partnerOrgAccess: accessibleOrgIds === null ? 'all' : 'selected',
      permissions: {},
      canAccessOrg: (orgId: string) => accessibleOrgIds === null || accessibleOrgIds.includes(orgId),
      canAccessSite: () => true,
    });
    return next();
  }),
  requireAddinCapability: vi.fn(() => async (_c: any, next: any) => next()),
}));

// runOutsideDbContext/withSystemDbAccessContext passthroughs exist because the
// real ticketEmailLinks module (importActual'd below for normalizeMessageId)
// imports them at module load.
vi.mock('../../db', () => ({
  db: mockDb,
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));

vi.mock('../../db/schema', () => ({
  tickets: {
    __table: 'tickets',
    id: 'tickets.id',
    orgId: 'tickets.org_id',
    partnerId: 'tickets.partner_id',
    internalNumber: 'tickets.internal_number',
    subject: 'tickets.subject',
    status: 'tickets.status',
    priority: 'tickets.priority',
    updatedAt: 'tickets.updated_at',
    submitterEmail: 'tickets.submitter_email',
    ticketType: 'tickets.ticket_type',
    emailThreadKey: 'tickets.email_thread_key',
    emailMessageId: 'tickets.email_message_id',
    deletedAt: 'tickets.deleted_at',
  },
  partners: {
    __table: 'partners',
    id: 'partners.id',
    aiForOfficeEnabled: 'partners.ai_for_office_enabled',
  },
}));

vi.mock('../../services/aiCostTracker', () => ({
  checkBudgetDetailed: hoisted.checkBudgetDetailed,
}));

vi.mock('../../services/aiModels/resolveModel', () => ({
  resolveModel: hoisted.resolveModel,
}));

vi.mock('../../services/aiModels/connectionFactory', async (importOriginal) => ({
  // Real MessageDispatchError: failoverDispatch's pre-output check reads it.
  MessageDispatchError: (await importOriginal<typeof import('../../services/aiModels/connectionFactory')>()).MessageDispatchError,
  anthropicClientFor: hoisted.anthropicClientFor,
}));

// W09 failover cools a failed offering down in Redis: never touched here.
vi.mock('../../services/aiModels/offeringHealth', () => ({
  noteProviderFailure: vi.fn(async () => undefined),
}));

vi.mock('../../services/aiModels/settleInvocation', () => ({
  settleInvocation: hoisted.settleInvocation,
}));

vi.mock('../../services/aiBudgetReservations', () => ({
  reserveAiBudget: hoisted.reserveAiBudget,
  markAiBudgetReservationIndeterminate: hoisted.markAiBudgetReservationIndeterminate,
  releaseUnusedAiBudgetReservation: hoisted.releaseUnusedAiBudgetReservation,
}));

vi.mock('../../services/sentry', () => ({
  captureException: hoisted.captureException,
  captureMessage: vi.fn(),
}));

vi.mock('../../services/ticketService', async (importOriginal) => ({
  // Real mapper: the route delegates its toSummary to it, and it's pure.
  toAddinTicketSummary: (await importOriginal<typeof import('../../services/ticketService')>()).toAddinTicketSummary,
  createTicket: hoisted.createTicket,
  getPortalUserForValidation: hoisted.getPortalUserForValidation,
  addTicketComment: hoisted.addTicketComment,
  TicketServiceError: class TicketServiceError extends Error {
    constructor(message: string, public status = 400) {
      super(message);
      this.name = 'TicketServiceError';
    }
  },
}));

vi.mock('../../services/contacts/crud', () => ({
  matchContactByEmail: hoisted.matchContactByEmail,
}));

vi.mock('../../services/inboundEmail/emailComments', async (importOriginal) => ({
  emailAuthorRole: (await importOriginal<typeof import('../../services/inboundEmail/emailComments')>()).emailAuthorRole,
  insertEmailAuthoredComment: hoisted.insertEmailAuthoredComment,
}));

vi.mock('../../services/ticketEmailLinks', async () => {
  const actual = await vi.importActual<typeof import('../../services/ticketEmailLinks')>(
    '../../services/ticketEmailLinks'
  );
  return {
    normalizeMessageId: actual.normalizeMessageId,
    claimMessageLink: hoisted.claimMessageLink,
    findLinkByMessageId: hoisted.findLinkByMessageId,
  };
});

vi.mock('../../services/officeAddin/addinContacts', () => ({
  resolveConfirmedContact: hoisted.resolveConfirmedContact,
  findPortalUserByEmail: hoisted.findPortalUserByEmail,
}));

vi.mock('../../services/inboundEmail/outboundThreading', () => ({
  ticketThreadAnchor: hoisted.ticketThreadAnchor,
}));

vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: hoisted.writeAuditEvent,
}));

vi.mock('../../services/clientAiPolicy', () => ({
  getOrgPolicy: hoisted.getOrgPolicy,
}));

vi.mock('../../services/clientAiDlp', () => ({
  applyDlp: hoisted.applyDlp,
}));

vi.mock('../../services/officeAddin/aiEmailDraft', async (importOriginal) => ({
  draftTicketFromEmail: hoisted.draftTicketFromEmail,
  // Real error class: the route's failure-path metering branches on instanceof.
  EmailDraftFailedError: (await importOriginal<typeof import('../../services/officeAddin/aiEmailDraft')>())
    .EmailDraftFailedError,
}));

vi.mock('../../services/aiAgent', () => ({
  resolveDefaultModel: () => 'claude-x',
}));

import { officeAddinTicketRoutes } from './tickets';
import { TicketServiceError } from '../../services/ticketService';
import { EmailDraftFailedError } from '../../services/officeAddin/aiEmailDraft';
import { LlmUnavailableError } from '../../services/llm/llmUnavailableError';
import { turnBindingFrom } from '../../services/aiModels/turnBinding';
import { makeResolvedModel } from '../../services/aiModels/__fixtures__/resolvedModel';

const msgFixture = {
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', stop_sequence: null,
  content: [{ type: 'text', text: '{}' }],
  usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
} as never;
const attemptsFixture = [{ wireModel: 'claude-sonnet-5-5', message: msgFixture }];
const RESERVATION_ID = '12121212-1212-4121-8121-121212121212';

// --- db chain mock -----------------------------------------------------------
// `select(...).from(tickets).where(...).limit(1)` drains a queue of canned rows;
// `update(tickets).set(...).where(...)` records the SET payload.
let ticketSelectQueue: unknown[][] = [];
let updateSets: Record<string, unknown>[] = [];
// One entry per ticket SELECT, in order — the real drizzle condition object, so
// the presence/absence of the soft-delete predicate is inspectable.
let selectWhereArgs: string[] = [];
// The draft route's entitlement lookup (`select({ enabled: partners.aiForOfficeEnabled })`)
// is answered from its own slot rather than the ticket queue, so it never
// consumes a canned ticket row and the ticket-route tests are unaffected.
let partnerAiEnabled = true;

function primeDb() {
  mockDb.select.mockImplementation(
    ((cols?: Record<string, unknown>) => ({
      from: () => ({
        where: (...args: unknown[]) => {
          if (cols && 'enabled' in cols) {
            return { limit: () => Promise.resolve(partnerAiEnabled ? [{ enabled: true }] : [{ enabled: false }]) };
          }
          selectWhereArgs.push(JSON.stringify(args));
          return { limit: () => Promise.resolve(ticketSelectQueue.shift() ?? []) };
        },
      }),
    })) as never
  );
  mockDb.update.mockImplementation(
    (() => ({
      set: (values: Record<string, unknown>) => {
        updateSets.push(values);
        return { where: () => Promise.resolve([]) };
      },
    })) as never
  );
  // Nested transaction == savepoint in production (drizzle postgres-js). Here it
  // just runs the callback so a thrown MessageClaimRaceError still propagates to
  // the route's catch — the ACTUAL rollback is proven in
  // __tests__/integration/ticketEmailLinksClaim.integration.test.ts.
  mockDb.transaction.mockImplementation((async (cb: (tx: unknown) => Promise<unknown>) => cb({})) as never);
}

function makeApp() {
  const app = new Hono();
  // Mirrors ./index.ts: the router registers '/draft', '/from-email' and
  // '/:id/link-email' and is mounted under '/tickets', keeping the external
  // paths the tests exercise unchanged.
  app.route('/tickets', officeAddinTicketRoutes);
  return app;
}

function post(body: unknown) {
  return makeApp().request('/tickets/from-email', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postDraft(body: unknown) {
  return makeApp().request('/tickets/draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postLink(ticketId: string, body: unknown) {
  return makeApp().request(`/tickets/${ticketId}/link-email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const MSG_ID = '<abc-123@customer.example>';

const baseBody = {
  orgId: ORG_A,
  subject: 'Printer is on fire',
  description: 'Smoke everywhere.',
  from: { email: 'customer@acme.com', name: 'Customer Person' },
  internetMessageId: MSG_ID,
  requester: { kind: 'raw' as const },
};

function ticketRow(overrides: Record<string, unknown> = {}) {
  return {
    id: NEW_TICKET_ID,
    orgId: ORG_A,
    partnerId: PARTNER_ID,
    internalNumber: 'T-2026-0042',
    subject: 'Printer is on fire',
    status: 'new',
    priority: 'normal',
    updatedAt: new Date('2026-08-15T00:00:00Z'),
    submitterEmail: 'customer@acme.com',
    submittedBy: null,
    requesterContactId: null,
    ticketType: 'incident',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.reserveAiBudget.mockResolvedValue({
    kind: 'unlimited',
    reservationId: '12121212-1212-4121-8121-121212121212',
    dailyPeriodKey: '2026-09-06',
    monthlyPeriodKey: '2026-09-01',
    status: 'active',
  });
  hoisted.markAiBudgetReservationIndeterminate.mockResolvedValue({
    kind: 'indeterminate',
    reservationId: '12121212-1212-4121-8121-121212121212',
  });
  hoisted.releaseUnusedAiBudgetReservation.mockResolvedValue({
    kind: 'released',
    reservationId: '12121212-1212-4121-8121-121212121212',
  });
  authRef.current = { accessibleOrgIds: null };
  ticketSelectQueue = [];
  updateSets = [];
  selectWhereArgs = [];
  partnerAiEnabled = true;
  primeDb();
  hoisted.findLinkByMessageId.mockResolvedValue(null);
  hoisted.ticketThreadAnchor.mockReturnValue('<ticket-' + NEW_TICKET_ID + '@tickets.example.com>');
  hoisted.createTicket.mockResolvedValue(ticketRow());
  hoisted.claimMessageLink.mockResolvedValue({ created: true, link: { id: 'link-1' } });
  hoisted.findPortalUserByEmail.mockResolvedValue(null);
  hoisted.matchContactByEmail.mockResolvedValue({ kind: 'no-match' });
  hoisted.insertEmailAuthoredComment.mockResolvedValue({ commentId: 'comment-1' });
  hoisted.addTicketComment.mockResolvedValue({ comment: { id: 'comment-1' }, firstResponseStamped: false });
  process.env.ANTHROPIC_API_KEY = 'test-key';
  hoisted.resolveModel.mockResolvedValue(makeResolvedModel('platform'));
  hoisted.anthropicClientFor.mockReturnValue(hoisted.anthropicClient);
  hoisted.settleInvocation.mockResolvedValue({ costCents: 1, invocationIds: ['inv-1'], deferred: false });
  hoisted.getOrgPolicy.mockResolvedValue({ dlpConfig: {} });
  hoisted.applyDlp.mockResolvedValue({ action: 'allow', text: 'redacted body', redactions: [] });
  hoisted.draftTicketFromEmail.mockResolvedValue({
    subject: 'Fix Outlook crash',
    summary: 'The customer reports Outlook crashes on launch.',
    suggestedTimeMinutes: 15,
    attempts: attemptsFixture,
  });
  hoisted.checkBudgetDetailed.mockResolvedValue(null);
});

describe('POST /tickets/from-email', () => {
  it('answers 409 with the code when the service desk is off', async () => {
    hoisted.createTicket.mockRejectedValue(Object.assign(new TicketServiceError('turned off', 409), { code: 'service_management_off' }));
    const res = await post(baseBody);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'turned off', code: 'service_management_off' });
  });

  it('creates an email-source ticket, stamps threading, and claims the message id', async () => {
    const res = await post(baseBody);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.alreadyExisted).toBe(false);
    expect(body.ticket.id).toBe(NEW_TICKET_ID);
    expect(body.ticket.internalNumber).toBe('T-2026-0042');
    expect(body.ticket.matchesSubmitter).toBe(true);

    const [input, actor] = hoisted.createTicket.mock.calls[0]!;
    expect(input).toMatchObject({
      source: 'email',
      orgId: ORG_A,
      subject: 'Printer is on fire',
      description: 'Smoke everywhere.',
      submitterEmail: 'customer@acme.com',
      submitterName: 'Customer Person',
    });
    expect(input.submittedBy ?? null).toBeNull();
    expect(actor).toMatchObject({ userId: USER_ID, email: 'tech@partner.example' });

    // Threading stamp: the customer's own Message-ID + the generated anchor.
    expect(updateSets).toHaveLength(1);
    expect(updateSets[0]).toEqual({
      emailMessageId: MSG_ID,
      emailThreadKey: `<ticket-${NEW_TICKET_ID}@tickets.example.com>`,
    });

    expect(hoisted.claimMessageLink).toHaveBeenCalledWith(
      expect.objectContaining({
        ticketId: NEW_TICKET_ID,
        orgId: ORG_A,
        partnerId: PARTNER_ID,
        messageId: MSG_ID,
        origin: 'addin_create',
        visibility: 'public',
        linkedBy: USER_ID,
      })
    );

    expect(hoisted.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'office_addin.ticket.created_from_email', resourceId: NEW_TICKET_ID })
    );
  });

  it('falls back to the customer Message-ID as the thread key when no inbound domain is configured', async () => {
    hoisted.ticketThreadAnchor.mockReturnValue(null);
    const res = await post(baseBody);
    expect(res.status).toBe(201);
    expect(updateSets[0]).toEqual({ emailMessageId: MSG_ID, emailThreadKey: MSG_ID });
  });

  it('replays idempotently: an already-linked message in the same org returns 200 with the original ticket', async () => {
    hoisted.findLinkByMessageId.mockResolvedValue({
      id: 'link-1',
      ticketId: OTHER_TICKET_ID,
      orgId: ORG_A,
      partnerId: PARTNER_ID,
      messageId: MSG_ID,
      origin: 'addin_create',
      visibility: 'public',
      linkedBy: USER_ID,
      commentId: null,
    });
    ticketSelectQueue.push([ticketRow({ id: OTHER_TICKET_ID, subject: 'Original' })]);

    const res = await post(baseBody);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.alreadyExisted).toBe(true);
    expect(body.ticket.id).toBe(OTHER_TICKET_ID);
    expect(hoisted.createTicket).not.toHaveBeenCalled();
    expect(hoisted.claimMessageLink).not.toHaveBeenCalled();
  });

  it('409s when the message is already linked to a ticket in a different org', async () => {
    hoisted.findLinkByMessageId.mockResolvedValue({
      id: 'link-1',
      ticketId: OTHER_TICKET_ID,
      orgId: ORG_B,
      partnerId: PARTNER_ID,
      messageId: MSG_ID,
      origin: 'inbound',
      visibility: 'public',
      linkedBy: null,
      commentId: null,
    });
    ticketSelectQueue.push([ticketRow({ id: OTHER_TICKET_ID, orgId: ORG_B, subject: 'Poller ticket' })]);

    const res = await post(baseBody);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('message_linked_elsewhere');
    expect(body.ticket.id).toBe(OTHER_TICKET_ID);
    expect(hoisted.createTicket).not.toHaveBeenCalled();
  });

  it('409s with no ticket body when the message is linked inside an org the technician cannot see', async () => {
    authRef.current = { accessibleOrgIds: [ORG_A] };
    hoisted.findLinkByMessageId.mockResolvedValue({
      id: 'link-1',
      ticketId: OTHER_TICKET_ID,
      orgId: ORG_B, // outside the grant
      partnerId: PARTNER_ID,
      messageId: MSG_ID,
      origin: 'inbound',
      visibility: 'public',
      linkedBy: null,
      commentId: null,
    });

    const res = await post(baseBody);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({ error: 'message_linked_elsewhere', ticket: null });
    expect(mockDb.select).not.toHaveBeenCalled(); // never even loads the hidden ticket
  });

  it('losing the claim race rolls the created ticket back and returns the winner association', async () => {
    hoisted.claimMessageLink.mockResolvedValue({
      created: false,
      existing: {
        id: 'link-1',
        ticketId: OTHER_TICKET_ID,
        orgId: ORG_A,
        partnerId: PARTNER_ID,
        messageId: MSG_ID,
        origin: 'inbound',
        visibility: 'public',
        linkedBy: null,
        commentId: null,
      },
    });
    ticketSelectQueue.push([ticketRow({ id: OTHER_TICKET_ID, subject: 'Winner' })]);

    const res = await post(baseBody);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.alreadyExisted).toBe(true);
    expect(body.ticket.id).toBe(OTHER_TICKET_ID);
    // The create+claim ran inside a nested transaction (savepoint) so the throw
    // discards the losing ticket rather than the whole request.
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    // No audit event for a ticket that no longer exists.
    expect(hoisted.writeAuditEvent).not.toHaveBeenCalled();
  });

  // ---- #3258 follow-up: the add-in's confirmed requester is a CONTACT ----
  // A `portal_users` row is a LOGIN, minted only when portal access is granted.
  // The add-in needs a person to attribute the ticket to, not a login, so it
  // resolves a contact and passes `requesterContactId`.

  it('creates a confirmed CONTACT and sets it as the ticket requester', async () => {
    hoisted.resolveConfirmedContact.mockResolvedValue({ contactId: CONTACT_ID, outcome: 'created' });
    const res = await post({
      ...baseBody,
      requester: { kind: 'create_contact', email: 'New.Person@acme.com', name: 'New Person' },
    });
    expect(res.status).toBe(201);
    // The technician is the acting user — this is a confirmed action, not an
    // ingest side effect, so `contacts.created_by` names who confirmed it.
    expect(hoisted.resolveConfirmedContact).toHaveBeenCalledWith(
      ORG_A,
      { email: 'New.Person@acme.com', name: 'New Person' },
      { userId: USER_ID },
    );
    const created = hoisted.createTicket.mock.calls[0]![0];
    expect(created.requesterContactId).toBe(CONTACT_ID);
    // No login is minted, so nothing is attributed to one.
    expect(created.submittedBy).toBeUndefined();
  });

  it('records the contact outcome and id in the audit event', async () => {
    // Without this the audit says only requesterKind, so "did this ticket get a
    // requester, and if not why" is unanswerable from the log.
    hoisted.resolveConfirmedContact.mockResolvedValue({ contactId: CONTACT_ID, outcome: 'linked' });
    await post({
      ...baseBody,
      requester: { kind: 'create_contact', email: 'New.Person@acme.com', name: 'New Person' },
    });
    expect(hoisted.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        details: expect.objectContaining({
          requesterKind: 'create_contact',
          contactLink: 'linked',
          requesterContactId: CONTACT_ID,
        }),
      })
    );
  });

  it('audits contactLink=null for a requester that resolves no contact', async () => {
    hoisted.getPortalUserForValidation.mockResolvedValue({
      id: PORTAL_USER_ID, orgId: ORG_A, name: 'Known', email: 'known@acme.com',
    });
    await post({ ...baseBody, requester: { kind: 'portal_user', id: PORTAL_USER_ID } });
    expect(hoisted.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        details: expect.objectContaining({ requesterKind: 'portal_user', contactLink: null }),
      })
    );
  });

  it('still creates the ticket when the contact resolver THROWS', async () => {
    // A contacts failure is ours, not the technician's. Losing the email they
    // are filing would be a far worse outcome than an unattributed ticket.
    hoisted.resolveConfirmedContact.mockRejectedValue(new Error('deadlock detected'));
    const res = await post({
      ...baseBody,
      requester: { kind: 'create_contact', email: 'New.Person@acme.com', name: 'New Person' },
    });
    expect(res.status).toBe(201);
    const created = hoisted.createTicket.mock.calls[0]![0];
    expect(created.requesterContactId).toBeUndefined();
    // The snapshot still carries who it came from.
    expect(created.submitterEmail).toBe(baseBody.from.email);
    expect(hoisted.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ details: expect.objectContaining({ contactLink: 'link-failed' }) })
    );
  });

  it('still creates the ticket when the address is a shared mailbox', async () => {
    // Several contacts share the address, so the person is genuinely unknown.
    // The ticket keeps the submitter name/email snapshot and is simply not
    // attributed to a contact — refusing the ticket would be worse.
    hoisted.resolveConfirmedContact.mockResolvedValue({ contactId: null, outcome: 'ambiguous' });
    const res = await post({
      ...baseBody,
      requester: { kind: 'create_contact', email: 'support@acme.com', name: null },
    });
    expect(res.status).toBe(201);
    const created = hoisted.createTicket.mock.calls[0]![0];
    expect(created.requesterContactId).toBeUndefined();
    expect(created.submittedBy).toBeUndefined();
    expect(created.submitterEmail).toBe(baseBody.from.email);
  });

  it('carries the contact link of a named EXISTING portal-user requester', async () => {
    // The portal_user branch is unchanged: createTicket derives the contact
    // from that login's own contact_id.
    hoisted.getPortalUserForValidation.mockResolvedValue({
      id: PORTAL_USER_ID,
      orgId: ORG_A,
      name: 'Known',
      email: 'known@acme.com',
    });
    const res = await post({ ...baseBody, requester: { kind: 'portal_user', id: PORTAL_USER_ID } });
    expect(res.status).toBe(201);
    expect(hoisted.resolveConfirmedContact).not.toHaveBeenCalled();
    expect(hoisted.createTicket.mock.calls[0]![0].submittedBy).toBe(PORTAL_USER_ID);
  });

  it('404s when the named portal-user requester belongs to another org', async () => {
    hoisted.getPortalUserForValidation.mockResolvedValue({
      id: PORTAL_USER_ID,
      orgId: ORG_B,
      name: 'Elsewhere',
      email: 'x@b.com',
    });
    const res = await post({ ...baseBody, requester: { kind: 'portal_user', id: PORTAL_USER_ID } });
    expect(res.status).toBe(404);
    expect(hoisted.createTicket).not.toHaveBeenCalled();
  });

  it('404s when the org is outside the technician accessible set', async () => {
    authRef.current = { accessibleOrgIds: [ORG_B] };
    const res = await post(baseBody);
    expect(res.status).toBe(404);
    expect(hoisted.createTicket).not.toHaveBeenCalled();
  });

  it('carries the closed ticket thread key and description prefix for a follow-up', async () => {
    ticketSelectQueue.push([
      ticketRow({
        id: CLOSED_TICKET_ID,
        status: 'closed',
        internalNumber: 'T-2026-0001',
        emailThreadKey: '<ticket-old@tickets.example.com>',
      }),
    ]);

    const res = await post({ ...baseBody, followUpOf: { ticketId: CLOSED_TICKET_ID } });
    expect(res.status).toBe(201);
    expect(hoisted.createTicket.mock.calls[0]![0].description).toBe(
      'Re: T-2026-0001 (continued)\n\nSmoke everywhere.'
    );
    // #8883 W5 (Gate B14): explicit continuation provenance — routing is skipped.
    expect(hoisted.createTicket.mock.calls[0]![0].continuationOfTicketId).toBe(CLOSED_TICKET_ID);
    expect(updateSets[0]).toEqual({
      emailMessageId: MSG_ID,
      emailThreadKey: '<ticket-old@tickets.example.com>',
    });
  });

  it('404s on a cross-org follow-up even when the technician can reach both orgs', async () => {
    authRef.current = { accessibleOrgIds: [ORG_A, ORG_B] };
    // Closed, reachable, same partner — but it lives in ORG_B while the new
    // ticket is requested in ORG_A. Carrying its thread key would hijack ORG_B's
    // thread onto an ORG_A ticket (findTicketInPartner matches partner-wide).
    ticketSelectQueue.push([
      ticketRow({
        id: CLOSED_TICKET_ID,
        orgId: ORG_B,
        status: 'closed',
        internalNumber: 'T-2026-0001',
        emailThreadKey: '<ticket-orgb@tickets.example.com>',
      }),
    ]);

    const res = await post({ ...baseBody, followUpOf: { ticketId: CLOSED_TICKET_ID } });
    expect(res.status).toBe(404);
    expect(hoisted.createTicket).not.toHaveBeenCalled();
  });

  it('excludes soft-deleted tickets from the follow-up lookup but not from the link fast path', async () => {
    ticketSelectQueue.push([
      ticketRow({ id: CLOSED_TICKET_ID, status: 'closed', emailThreadKey: '<old@x>' }),
    ]);
    await post({ ...baseBody, followUpOf: { ticketId: CLOSED_TICKET_ID } });
    // A deleted closed original must not spawn a continuation (threadMatcher.ts).
    expect(selectWhereArgs[0]).toContain('tickets.deleted_at');

    // The fast path must still resolve a link whose ticket was soft-deleted —
    // hiding it would mint a duplicate for an already-claimed message.
    selectWhereArgs = [];
    hoisted.findLinkByMessageId.mockResolvedValue({
      id: 'link-1',
      ticketId: OTHER_TICKET_ID,
      orgId: ORG_A,
      partnerId: PARTNER_ID,
      messageId: MSG_ID,
      origin: 'inbound',
      visibility: 'public',
      linkedBy: null,
      commentId: null,
    });
    ticketSelectQueue.push([ticketRow({ id: OTHER_TICKET_ID })]);
    const res = await post(baseBody);
    expect(res.status).toBe(200);
    expect(selectWhereArgs[0]).not.toContain('tickets.deleted_at');
  });

  it('400s when the follow-up target is not closed', async () => {
    ticketSelectQueue.push([ticketRow({ id: CLOSED_TICKET_ID, status: 'open' })]);
    const res = await post({ ...baseBody, followUpOf: { ticketId: CLOSED_TICKET_ID } });
    expect(res.status).toBe(400);
    expect(hoisted.createTicket).not.toHaveBeenCalled();
  });

  it('creates the ticket with no ledger row when the host supplies no internetMessageId', async () => {
    const res = await post({ ...baseBody, internetMessageId: null });
    expect(res.status).toBe(201);
    expect(hoisted.findLinkByMessageId).not.toHaveBeenCalled();
    expect(hoisted.claimMessageLink).not.toHaveBeenCalled();
    expect(updateSets[0]).toEqual({ emailMessageId: null, emailThreadKey: `<ticket-${NEW_TICKET_ID}@tickets.example.com>` });
  });

  it('400s on an invalid body', async () => {
    const res = await post({ ...baseBody, subject: '' });
    expect(res.status).toBe(400);
  });
});

describe('POST /tickets/:id/link-email', () => {
  const linkBody = {
    visibility: 'public' as const,
    from: { email: 'customer@acme.com', name: 'Customer Person' },
    internetMessageId: MSG_ID,
    subject: 'Printer is on fire',
    bodyText: 'Smoke everywhere.',
  };

  it('links a public email: insertEmailAuthoredComment, no firstResponseAt stamp, ledger row', async () => {
    ticketSelectQueue.push([ticketRow({ submittedBy: PORTAL_USER_ID })]); // loadTicket(NEW_TICKET_ID)
    hoisted.findPortalUserByEmail.mockResolvedValue({ id: PORTAL_USER_ID, name: 'Stored Name' });
    hoisted.insertEmailAuthoredComment.mockResolvedValue({ commentId: 'comment-42' });

    const res = await postLink(NEW_TICKET_ID, linkBody);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({ linked: true, commentId: 'comment-42' });

    expect(hoisted.findPortalUserByEmail).toHaveBeenCalledWith(ORG_A, 'customer@acme.com');
    expect(hoisted.insertEmailAuthoredComment).toHaveBeenCalledWith({
      ticketId: NEW_TICKET_ID,
      authorRole: 'requester',
      senderPortalUserId: PORTAL_USER_ID,
      authorName: 'Stored Name', // stored portal-user name preferred over the spoofable display name
      content: `From: Customer Person <customer@acme.com>\nSubject: Printer is on fire\n\nSmoke everywhere.`,
    });

    // Public link must NEVER go through addTicketComment — no firstResponseAt stamp.
    expect(hoisted.addTicketComment).not.toHaveBeenCalled();

    expect(hoisted.claimMessageLink).toHaveBeenCalledWith(
      expect.objectContaining({
        ticketId: NEW_TICKET_ID,
        orgId: ORG_A,
        partnerId: PARTNER_ID,
        messageId: MSG_ID,
        origin: 'addin_link',
        visibility: 'public',
        linkedBy: USER_ID,
        commentId: 'comment-42',
      })
    );
    expect(hoisted.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'office_addin.ticket.email_linked', resourceId: NEW_TICKET_ID })
    );
  });

  it.each([
    ['tech@partner.example', 'technician'],
    ['unknown@acme.com', 'participant'],
  ])('links mail from %s as %s', async (email, authorRole) => {
    ticketSelectQueue.push([ticketRow()]);
    const res = await postLink(NEW_TICKET_ID, { ...linkBody, from: { email } });
    expect(res.status).toBe(201);
    expect(hoisted.insertEmailAuthoredComment).toHaveBeenCalledWith(expect.objectContaining({ authorRole }));
  });

  it('uses a matching requester contact only for the role', async () => {
    ticketSelectQueue.push([ticketRow({ requesterContactId: CONTACT_ID })]);
    hoisted.matchContactByEmail.mockResolvedValue({ kind: 'contact', contactId: CONTACT_ID });
    const res = await postLink(NEW_TICKET_ID, linkBody);
    expect(res.status).toBe(201);
    expect(hoisted.matchContactByEmail).toHaveBeenCalledWith(mockDb, ORG_A, linkBody.from.email);
    const [comment] = hoisted.insertEmailAuthoredComment.mock.calls[0]!;
    expect(comment.authorRole).toBe('requester');
    expect(comment).not.toHaveProperty('senderContactId');
  });

  it('links an internal note via addTicketComment as a technician-authored comment', async () => {
    ticketSelectQueue.push([ticketRow()]);
    hoisted.addTicketComment.mockResolvedValue({ comment: { id: 'comment-99' }, firstResponseStamped: false });

    const res = await postLink(NEW_TICKET_ID, { ...linkBody, visibility: 'internal' });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({ linked: true, commentId: 'comment-99' });

    expect(hoisted.addTicketComment).toHaveBeenCalledWith(
      NEW_TICKET_ID,
      {
        content: `From: Customer Person <customer@acme.com>\nSubject: Printer is on fire\n\nSmoke everywhere.`,
        isPublic: false,
      },
      expect.objectContaining({ userId: USER_ID, email: 'tech@partner.example' })
    );
    expect(hoisted.insertEmailAuthoredComment).not.toHaveBeenCalled();

    expect(hoisted.claimMessageLink).toHaveBeenCalledWith(
      expect.objectContaining({ visibility: 'internal', origin: 'addin_link', commentId: 'comment-99' })
    );
  });

  it('replays idempotently when the message is already linked to THIS ticket: 200, no second comment', async () => {
    hoisted.findLinkByMessageId.mockResolvedValue({
      id: 'link-1',
      ticketId: NEW_TICKET_ID,
      orgId: ORG_A,
      partnerId: PARTNER_ID,
      messageId: MSG_ID,
      origin: 'addin_link',
      visibility: 'public',
      linkedBy: USER_ID,
      commentId: 'comment-1',
    });
    ticketSelectQueue.push([ticketRow()]); // loadTicket(NEW_TICKET_ID)

    const res = await postLink(NEW_TICKET_ID, linkBody);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ linked: true, alreadyLinked: true, commentId: 'comment-1' });
    expect(hoisted.insertEmailAuthoredComment).not.toHaveBeenCalled();
    expect(hoisted.addTicketComment).not.toHaveBeenCalled();
    expect(hoisted.claimMessageLink).not.toHaveBeenCalled();
  });

  it('409s when the message is already linked to a DIFFERENT ticket', async () => {
    hoisted.findLinkByMessageId.mockResolvedValue({
      id: 'link-1',
      ticketId: OTHER_TICKET_ID,
      orgId: ORG_A,
      partnerId: PARTNER_ID,
      messageId: MSG_ID,
      origin: 'inbound',
      visibility: 'public',
      linkedBy: null,
      commentId: null,
    });
    ticketSelectQueue.push([ticketRow()]); // loadTicket(NEW_TICKET_ID)
    ticketSelectQueue.push([ticketRow({ id: OTHER_TICKET_ID, subject: 'Other ticket' })]); // respondToLinkConflict's loadTicket

    const res = await postLink(NEW_TICKET_ID, linkBody);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('message_linked_elsewhere');
    expect(body.ticket.id).toBe(OTHER_TICKET_ID);
    expect(body.ticket).not.toHaveProperty('submittedBy');
    expect(body.ticket).not.toHaveProperty('requesterContactId');
    expect(hoisted.insertEmailAuthoredComment).not.toHaveBeenCalled();
    expect(hoisted.addTicketComment).not.toHaveBeenCalled();
  });

  it('409s ticket_closed with NO comment inserted when the target ticket is closed', async () => {
    ticketSelectQueue.push([
      ticketRow({ status: 'closed', internalNumber: 'T-2026-0007', emailThreadKey: '<old@tickets.example.com>' }),
    ]);

    const res = await postLink(NEW_TICKET_ID, linkBody);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({
      error: 'ticket_closed',
      ticket: { id: NEW_TICKET_ID, internalNumber: 'T-2026-0007', emailThreadKey: '<old@tickets.example.com>' },
    });
    expect(hoisted.insertEmailAuthoredComment).not.toHaveBeenCalled();
    expect(hoisted.addTicketComment).not.toHaveBeenCalled();
    expect(hoisted.claimMessageLink).not.toHaveBeenCalled();
  });

  it('404s when the target ticket is soft-deleted', async () => {
    ticketSelectQueue.push([]); // loadTicket excludeDeleted finds nothing
    const res = await postLink(NEW_TICKET_ID, linkBody);
    expect(res.status).toBe(404);
    expect(selectWhereArgs[0]).toContain('tickets.deleted_at');
    expect(hoisted.insertEmailAuthoredComment).not.toHaveBeenCalled();
  });

  it('404s when the target ticket lives in an org the technician cannot access', async () => {
    authRef.current = { accessibleOrgIds: [ORG_B] };
    ticketSelectQueue.push([ticketRow({ orgId: ORG_A })]);
    const res = await postLink(NEW_TICKET_ID, linkBody);
    expect(res.status).toBe(404);
    expect(hoisted.insertEmailAuthoredComment).not.toHaveBeenCalled();
  });

  it('creates the comment with no ledger row when the host supplies no internetMessageId, 201', async () => {
    ticketSelectQueue.push([ticketRow()]);
    const res = await postLink(NEW_TICKET_ID, { ...linkBody, internetMessageId: null });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({ linked: true, commentId: 'comment-1' });
    expect(hoisted.findLinkByMessageId).not.toHaveBeenCalled();
    expect(hoisted.claimMessageLink).not.toHaveBeenCalled();
  });

  it('400s on an invalid body', async () => {
    ticketSelectQueue.push([ticketRow()]);
    const res = await postLink(NEW_TICKET_ID, { ...linkBody, visibility: 'nope' });
    expect(res.status).toBe(400);
  });
});

const draftBody = {
  orgId: ORG_A,
  subject: 'Outlook will not open',
  bodyText: 'My Outlook crashes every time I open it.',
};

function failed(attempts: unknown[], providerOutcomeUnknown = false) {
  return new EmailDraftFailedError('Failed to draft ticket from email: nope', attempts as never, providerOutcomeUnknown);
}

describe('POST /tickets/draft', () => {
  it.each([
    ['ai_disabled', true],
    ['daily_budget', false],
    ['monthly_budget', false],
    ['credits_exhausted', false],
  ])('402s on %s before DLP, reservation or provider work', async (reason, permanent) => {
    hoisted.checkBudgetDetailed.mockResolvedValueOnce({
      reason,
      permanent,
      message: 'AI budget unavailable',
    });

    const res = await postDraft(draftBody);

    expect(res.status).toBe(402);
    // #9450: only the credit gate is coded; caps and ai_disabled keep the plain body.
    expect(await res.json()).toEqual(
      reason === 'credits_exhausted'
        ? { error: 'AI budget unavailable', code: 'credits_exhausted' }
        : { error: 'AI budget unavailable' },
    );
    expect(hoisted.checkBudgetDetailed).toHaveBeenCalledWith(ORG_A, 'platform');
    expect(hoisted.getOrgPolicy).not.toHaveBeenCalled();
    expect(hoisted.applyDlp).not.toHaveBeenCalled();
    expect(hoisted.reserveAiBudget).not.toHaveBeenCalled();
    expect(hoisted.draftTicketFromEmail).not.toHaveBeenCalled();
    expect(hoisted.settleInvocation).not.toHaveBeenCalled();
  });

  it('fails closed when the budget lookup errors, before DLP or provider work', async () => {
    hoisted.checkBudgetDetailed.mockRejectedValueOnce(new Error('budget database unavailable'));

    const res = await postDraft(draftBody);

    expect(res.status).toBe(500);
    expect(hoisted.getOrgPolicy).not.toHaveBeenCalled();
    expect(hoisted.applyDlp).not.toHaveBeenCalled();
    expect(hoisted.reserveAiBudget).not.toHaveBeenCalled();
    expect(hoisted.draftTicketFromEmail).not.toHaveBeenCalled();
    expect(hoisted.settleInvocation).not.toHaveBeenCalled();
  });

  it('does not call the provider after durable budget admission denies', async () => {
    hoisted.reserveAiBudget.mockResolvedValueOnce({
      kind: 'denied', reason: 'daily_budget', message: 'Daily AI budget exhausted ($1.00)',
    });

    const res = await postDraft(draftBody);

    expect(res.status).toBe(429);
    expect(hoisted.draftTicketFromEmail).not.toHaveBeenCalled();
    expect(hoisted.settleInvocation).not.toHaveBeenCalled();
  });

  it('resolves office_ticket for the technician, admits and reserves with the resolved funding + binding, and settles through settleInvocation', async () => {
    const resolved = makeResolvedModel('anthropic_byok');
    hoisted.resolveModel.mockResolvedValue(resolved);

    const res = await postDraft(draftBody);

    expect(res.status).toBe(200);
    expect(hoisted.resolveModel).toHaveBeenCalledWith({
      partnerId: PARTNER_ID, orgId: ORG_A, userId: USER_ID, surface: 'office_ticket', maxTokens: 1024,
    });
    expect(hoisted.anthropicClientFor).toHaveBeenCalledWith(resolved, { surface: 'one_shot_email_draft', orgId: ORG_A });
    expect(hoisted.checkBudgetDetailed).toHaveBeenCalledWith(ORG_A, 'partner_key');
    expect(hoisted.reserveAiBudget).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_A, billingSource: 'partner_key', binding: turnBindingFrom(resolved),
    }));
    expect(hoisted.settleInvocation).toHaveBeenCalledTimes(1);
    expect(hoisted.settleInvocation).toHaveBeenCalledWith(expect.objectContaining({
      binding: turnBindingFrom(resolved), orgId: ORG_A, userId: USER_ID, sessionId: null, agentRunId: null,
      sourceRef: 'office_email_draft', reservationId: RESERVATION_ID,
      usage: [expect.objectContaining({ model: 'claude-sonnet-5-5', tokens: expect.objectContaining({ input: 100, output: 50 }) })],
    }));
  });

  it('returns the prefill only (never the raw provider attempts), sending the DLP-redacted text to the model', async () => {
    const resolved = makeResolvedModel('platform');
    hoisted.resolveModel.mockResolvedValue(resolved);
    const res = await postDraft(draftBody);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.draft).toEqual({
      subject: 'Fix Outlook crash',
      summary: 'The customer reports Outlook crashes on launch.',
      suggestedTimeMinutes: 15,
    });
    expect(hoisted.draftTicketFromEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: draftBody.subject,
        bodyText: 'redacted body',
        resolved,
        client: hoisted.anthropicClient,
      })
    );
    expect(hoisted.checkBudgetDetailed).toHaveBeenCalledWith(ORG_A, 'platform');
  });

  it('403s when the partner has no AI-for-Office entitlement, before the model resolves/DLP', async () => {
    partnerAiEnabled = false;
    const res = await postDraft(draftBody);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'ai_not_enabled' });
    expect(hoisted.resolveModel).not.toHaveBeenCalled();
    expect(hoisted.applyDlp).not.toHaveBeenCalled();
    expect(hoisted.draftTicketFromEmail).not.toHaveBeenCalled();
    expect(hoisted.settleInvocation).not.toHaveBeenCalled();
  });

  it('still returns the draft when settlement throws, keeps the reservation indeterminate, and reports it scrubbed (review S3)', async () => {
    hoisted.settleInvocation.mockRejectedValue(Object.assign(new Error('Failed query: insert … params: sk-ant-secret'), { params: ['sk-ant-secret'] }));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postDraft(draftBody);
    expect(res.status).toBe(200);
    expect(errSpy).toHaveBeenCalledWith('[office-addin] draft usage accounting failed', expect.objectContaining({
      reservationId: RESERVATION_ID, error: expect.any(String),
    }));
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain('sk-ant-secret');
    expect(hoisted.markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({ orgId: ORG_A, reservationId: RESERVATION_ID });
    const report = hoisted.captureException.mock.calls.find(([e]) => /office draft usage settlement failed/.test(String((e as Error).message)));
    expect(report).toBeDefined();
    expect(String((report![0] as Error).message)).not.toContain('sk-ant-secret');
    expect(report![2]).toEqual(expect.objectContaining({ org_id: ORG_A, ai_reservation_id: RESERVATION_ID }));
    errSpy.mockRestore();
  });

  it('an UNRECORDED settlement (deferred, not persisted) keeps the reservation indeterminate (review S1)', async () => {
    hoisted.settleInvocation.mockResolvedValue({ costCents: 1, invocationIds: [], deferred: true, unrecorded: true });
    const res = await postDraft(draftBody);
    expect(res.status).toBe(200);
    expect(hoisted.markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({ orgId: ORG_A, reservationId: RESERVATION_ID });
  });

  it('404s when the technician cannot access the org', async () => {
    authRef.current = { accessibleOrgIds: [ORG_B] };
    const res = await postDraft(draftBody);
    expect(res.status).toBe(404);
    expect(hoisted.draftTicketFromEmail).not.toHaveBeenCalled();
  });

  it('a keyless deployment answers 503 ai_unavailable (legacy contract) without DLP or the model', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    hoisted.resolveModel.mockResolvedValue({
      ok: false, reason: 'connection_unavailable', recoverable: true, offeringId: 'off-1', message: 'conn',
    });
    const res = await postDraft(draftBody);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'ai_unavailable' });
    expect(hoisted.applyDlp).not.toHaveBeenCalled();
    expect(hoisted.draftTicketFromEmail).not.toHaveBeenCalled();
  });

  it('a recoverable resolver failure answers 409 with the code, before budget, DLP or provider work', async () => {
    hoisted.resolveModel.mockResolvedValue({
      ok: false, reason: 'model_unavailable', recoverable: true, offeringId: 'off-1', message: 'Model gone.',
    });
    const res = await postDraft(draftBody);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Model gone.', code: 'model_unavailable', recoverable: true });
    expect(hoisted.checkBudgetDetailed).not.toHaveBeenCalled();
    expect(hoisted.applyDlp).not.toHaveBeenCalled();
    expect(hoisted.reserveAiBudget).not.toHaveBeenCalled();
  });

  it('503s before budget/DLP when the connection key is unusable at client construction', async () => {
    hoisted.anthropicClientFor.mockImplementationOnce(() => { throw new LlmUnavailableError('no key'); });

    const res = await postDraft(draftBody);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'ai_unavailable' });
    expect(hoisted.applyDlp).not.toHaveBeenCalled();
    expect(hoisted.draftTicketFromEmail).not.toHaveBeenCalled();
  });

  it('422s when DLP blocks the body, and never calls the model', async () => {
    hoisted.applyDlp.mockResolvedValue({ action: 'block', blockReason: 'dlp_blocked:creditCard', redactions: [] });
    const res = await postDraft(draftBody);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body).toEqual({ error: 'dlp_blocked' });
    expect(hoisted.draftTicketFromEmail).not.toHaveBeenCalled();
  });

  it('503s when the model call throws, and logs it instead of swallowing', async () => {
    hoisted.draftTicketFromEmail.mockRejectedValue(new Error('model exploded'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postDraft(draftBody);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ error: 'ai_unavailable' });
    expect(errSpy).toHaveBeenCalledWith('[office-addin] draft failed', 'model exploded');
    // A plain Error carries no attempts — nothing to bill; the outcome is unknown.
    expect(hoisted.settleInvocation).not.toHaveBeenCalled();
    expect(hoisted.markAiBudgetReservationIndeterminate).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it('bills the burned tokens when the draft fails after the provider answered', async () => {
    hoisted.draftTicketFromEmail.mockRejectedValue(failed([...attemptsFixture, ...attemptsFixture]));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postDraft(draftBody);
    expect(res.status).toBe(503);
    expect(hoisted.settleInvocation).toHaveBeenCalledTimes(1);
    const arg = hoisted.settleInvocation.mock.calls[0]![0] as { usage: unknown[]; reservationId: string };
    expect(arg.usage).toHaveLength(2);
    expect(arg.reservationId).toBe(RESERVATION_ID);
    expect(hoisted.releaseUnusedAiBudgetReservation).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('a refused attempt whose fallback then threw (outcome unknown) is settled with an error outcome, not left indeterminate', async () => {
    const refused = { ...(msgFixture as object), stop_reason: 'refusal', stop_details: { category: 'cyber' } };
    hoisted.draftTicketFromEmail.mockRejectedValue(failed([{ wireModel: 'claude-sonnet-5-5', message: refused }], true));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postDraft(draftBody);
    expect(res.status).toBe(503);
    expect(hoisted.markAiBudgetReservationIndeterminate).not.toHaveBeenCalled();
    expect(hoisted.settleInvocation).toHaveBeenCalledWith(expect.objectContaining({
      sourceRef: 'office_email_draft', reservationId: RESERVATION_ID,
      usage: [expect.objectContaining({ model: 'claude-sonnet-5-5', tokens: expect.objectContaining({ input: 100, output: 50 }) })],
      outcome: expect.objectContaining({ stopReason: 'error' }),
    }));
    errSpy.mockRestore();
  });

  it('failure-path settlement stays best-effort: a settlement throw still returns the 503', async () => {
    hoisted.draftTicketFromEmail.mockRejectedValue(failed(attemptsFixture));
    hoisted.settleInvocation.mockRejectedValue(new Error('meter down'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postDraft(draftBody);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'ai_unavailable' });
    expect(errSpy).toHaveBeenCalledWith('[office-addin] draft usage accounting failed', expect.objectContaining({ error: 'meter down' }));
    errSpy.mockRestore();
  });

  it('releases the reservation, unbilled, when a known failure made no provider call', async () => {
    hoisted.draftTicketFromEmail.mockRejectedValue(failed([]));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postDraft(draftBody);
    expect(res.status).toBe(503);
    expect(hoisted.settleInvocation).not.toHaveBeenCalled();
    expect(hoisted.releaseUnusedAiBudgetReservation).toHaveBeenCalledWith({ orgId: ORG_A, reservationId: RESERVATION_ID });
    expect(hoisted.markAiBudgetReservationIndeterminate).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('keeps an ambiguous transport failure indeterminate instead of releasing it', async () => {
    hoisted.draftTicketFromEmail.mockRejectedValue(failed([], true));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postDraft(draftBody);
    expect(res.status).toBe(503);
    expect(hoisted.settleInvocation).not.toHaveBeenCalled();
    expect(hoisted.releaseUnusedAiBudgetReservation).not.toHaveBeenCalled();
    expect(hoisted.markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({ orgId: ORG_A, reservationId: RESERVATION_ID });
    errSpy.mockRestore();
  });

  it('passes the reserved remainder to the drafter as the budget (the drafter prices it from the registry rate)', async () => {
    hoisted.reserveAiBudget.mockResolvedValueOnce({
      kind: 'reserved',
      reservedCostCents: 42.5,
      reservationId: RESERVATION_ID,
      dailyPeriodKey: '2026-09-06',
      monthlyPeriodKey: '2026-09-01',
      status: 'active',
    });

    const res = await postDraft(draftBody);

    expect(res.status).toBe(200);
    const arg = hoisted.draftTicketFromEmail.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg.budgetCents).toBe(42.5);
    expect(arg).not.toHaveProperty('calculateCostCents');
  });

  it('503s when the model call exceeds the timeout, retaining capacity, then bills the late result', async () => {
    vi.useFakeTimers();
    hoisted.draftTicketFromEmail.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ subject: 's', summary: 'x', suggestedTimeMinutes: 5, attempts: attemptsFixture }), 30_000))
    );
    const resPromise = postDraft(draftBody);
    await vi.advanceTimersByTimeAsync(20_001);
    const res = await resPromise;
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'ai_unavailable' });
    expect(hoisted.settleInvocation).not.toHaveBeenCalled();
    // Unknown outcome: capacity is RETAINED (indeterminate), never released.
    expect(hoisted.markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({ orgId: ORG_A, reservationId: RESERVATION_ID });
    expect(hoisted.releaseUnusedAiBudgetReservation).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.runAllTicks();
    expect(hoisted.settleInvocation).toHaveBeenCalledTimes(1);
    expect(hoisted.settleInvocation).toHaveBeenCalledWith(expect.objectContaining({
      sourceRef: 'office_email_draft', reservationId: RESERVATION_ID, userId: USER_ID,
    }));
    vi.useRealTimers();
  });

  it('bills a late token-bearing failure after the response timeout', async () => {
    vi.useFakeTimers();
    hoisted.draftTicketFromEmail.mockImplementation(
      () => new Promise((_resolve, reject) => setTimeout(
        () => reject(failed(attemptsFixture)),
        30_000,
      )),
    );

    const resPromise = postDraft(draftBody);
    await vi.advanceTimersByTimeAsync(20_001);
    expect((await resPromise).status).toBe(503);
    expect(hoisted.settleInvocation).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.runAllTicks();
    expect(hoisted.settleInvocation).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('400s on an invalid body', async () => {
    const res = await postDraft({ ...draftBody, orgId: 'not-a-uuid' });
    expect(res.status).toBe(400);
  });

  describe('W09 failover (#7607)', () => {
    const HOP0_RESERVATION = '13131313-1313-4131-8131-131313131313';
    const HOP1_RESERVATION = '14141414-1414-4141-8141-141414141414';
    const reserved = (reservationId: string, reservedCostCents: number) => ({
      kind: 'reserved', reservationId, reservedCostCents,
      dailyPeriodKey: '2026-09-06', monthlyPeriodKey: '2026-09-01', status: 'active',
    });
    const overloaded = () => Object.assign(new Error('Overloaded'), {
      status: 529, error: { type: 'error', error: { type: 'overloaded_error' } },
    });
    // What draftTicketFromEmail throws when createMessage rejects: the provider
    // error as `cause`, every completed attempt carried.
    const providerFailure = (attempts: unknown[]) => new EmailDraftFailedError(
      'Failed to draft ticket from email: attempt 1: Overloaded', attempts as never, true, { cause: overloaded() },
    );
    const primary = () => makeResolvedModel('platform', {
      surface: 'office_ticket', offering: { id: 'p', displayName: 'P' }, failoverRemaining: ['k'],
    });
    const backup = () => makeResolvedModel('anthropic_byok', {
      surface: 'office_ticket', offering: { id: 'k', displayName: 'K' }, wireModel: 'claude-haiku-4-5',
      failover: { fromOfferingId: 'p', hop: 1, cause: 'overloaded' }, failoverRemaining: [],
    });
    const draftOutcome = (wireModel: string) => ({
      subject: 'Fix Outlook crash', summary: 'Crashes on launch.', suggestedTimeMinutes: 15,
      attempts: [{ wireModel, message: msgFixture }],
    });
    const settledRows = () => hoisted.settleInvocation.mock.calls.map((c) => {
      const arg = c[0] as { binding: { offeringId: string }; usage: unknown[]; reservationId: string };
      return [arg.binding.offeringId, arg.reservationId, arg.usage.length];
    });

    beforeEach(() => {
      // clearAllMocks keeps queued *Once values: reset what these cases script.
      hoisted.resolveModel.mockReset();
      hoisted.reserveAiBudget.mockReset();
      hoisted.draftTicketFromEmail.mockReset();
      hoisted.checkBudgetDetailed.mockReset();
      hoisted.checkBudgetDetailed.mockResolvedValue(null);
      hoisted.resolveModel.mockResolvedValueOnce(primary()).mockResolvedValueOnce(backup());
      hoisted.reserveAiBudget
        .mockResolvedValueOnce(reserved(HOP0_RESERVATION, 80))
        .mockResolvedValueOnce(reserved(HOP1_RESERVATION, 20));
      consoleSpies = [
        vi.spyOn(console, 'error').mockImplementation(() => {}),
        vi.spyOn(console, 'warn').mockImplementation(() => {}),
      ];
    });
    let consoleSpies: Array<{ mockRestore: () => void }> = [];

    afterEach(() => {
      vi.useRealTimers();
      for (const spy of consoleSpies) spy.mockRestore();
    });

    it('a 529 before any attempt fails over; each hop is reserved and settled on its own', async () => {
      hoisted.draftTicketFromEmail
        .mockRejectedValueOnce(providerFailure([]))
        .mockResolvedValueOnce(draftOutcome('claude-haiku-4-5'));

      const res = await postDraft(draftBody);

      expect(res.status).toBe(200);
      expect((await res.json()).draft).toEqual({ subject: 'Fix Outlook crash', summary: 'Crashes on launch.', suggestedTimeMinutes: 15 });
      expect(hoisted.resolveModel).toHaveBeenLastCalledWith(expect.objectContaining({
        partnerId: PARTNER_ID, orgId: ORG_A, userId: USER_ID, surface: 'office_ticket', maxTokens: 1024,
        excludeOfferingIds: ['p'], failoverCause: 'overloaded',
        failoverOrigin: { offeringId: 'p', funding: 'platform', connectionId: null },
      }));
      // The backup hop is admitted for ITS funding before it is reserved.
      expect(hoisted.checkBudgetDetailed).toHaveBeenLastCalledWith(ORG_A, 'partner_key');
      const keys = hoisted.reserveAiBudget.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toMatch(/^office-email-draft:/);
      expect(keys[1]).toBe(`${keys[0]}:hop:1`);
      expect(hoisted.reserveAiBudget.mock.calls[1]![0]).toMatchObject({ billingSource: 'partner_key', binding: turnBindingFrom(backup()) });
      expect(hoisted.anthropicClientFor).toHaveBeenLastCalledWith(
        expect.objectContaining({ offering: { id: 'k', displayName: 'K' } }), { surface: 'one_shot_email_draft', orgId: ORG_A },
      );
      expect(settledRows()).toEqual([['p', HOP0_RESERVATION, 0], ['k', HOP1_RESERVATION, 1]]);
      expect(hoisted.settleInvocation.mock.calls.every(([arg]) =>
        (arg as { sourceRef: string }).sourceRef === 'office_email_draft' && (arg as { sessionId: unknown }).sessionId === null,
      )).toBe(true);
      expect(hoisted.markAiBudgetReservationIndeterminate).not.toHaveBeenCalled();
      expect(hoisted.releaseUnusedAiBudgetReservation).not.toHaveBeenCalled();
    });

    it("the backup hop drafts within ITS OWN reservation, never hop 0's", async () => {
      hoisted.draftTicketFromEmail
        .mockRejectedValueOnce(providerFailure([]))
        .mockResolvedValueOnce(draftOutcome('claude-haiku-4-5'));

      const res = await postDraft(draftBody);

      expect(res.status).toBe(200);
      const calls = hoisted.draftTicketFromEmail.mock.calls.map((c) => c[0] as { budgetCents?: number; resolved: { offering: { id: string } } });
      expect(calls.map((c) => [c.resolved.offering.id, c.budgetCents])).toEqual([['p', 80], ['k', 20]]);
    });

    it('attempt 2 failing after attempt 1 returned a message never fails over (burned tokens bill on hop 0)', async () => {
      // Attempt 1 answered (no usable text), attempt 2 then hit a 529.
      hoisted.draftTicketFromEmail.mockRejectedValueOnce(providerFailure([{ wireModel: 'claude-sonnet-5-5', message: msgFixture }]));

      const res = await postDraft(draftBody);

      expect(res.status).toBe(503);
      expect(hoisted.resolveModel).toHaveBeenCalledTimes(1);
      expect(hoisted.reserveAiBudget).toHaveBeenCalledTimes(1);
      expect(settledRows()).toEqual([['p', HOP0_RESERVATION, 1]]);
    });

    it('with no fallback list configured, a 529 keeps the W03 single-reservation behaviour', async () => {
      hoisted.resolveModel.mockReset();
      hoisted.resolveModel.mockResolvedValue(makeResolvedModel('platform', { surface: 'office_ticket', offering: { id: 'p', displayName: 'P' } }));
      hoisted.draftTicketFromEmail.mockRejectedValueOnce(providerFailure([]));

      const res = await postDraft(draftBody);

      expect(res.status).toBe(503);
      expect(hoisted.resolveModel).toHaveBeenCalledTimes(1);
      expect(hoisted.reserveAiBudget).toHaveBeenCalledTimes(1);
      expect(hoisted.draftTicketFromEmail).toHaveBeenCalledTimes(1);
      expect(hoisted.settleInvocation).not.toHaveBeenCalled();
      expect(hoisted.markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({ orgId: ORG_A, reservationId: HOP0_RESERVATION });
    });

    it('a backup refused at admission answers 503 with hop 0 already settled and nothing else touched', async () => {
      hoisted.draftTicketFromEmail.mockRejectedValueOnce(providerFailure([]));
      hoisted.checkBudgetDetailed
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ reason: 'daily_budget', permanent: false, message: 'Daily AI budget exhausted' });

      const res = await postDraft(draftBody);

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'ai_unavailable' });
      expect(hoisted.reserveAiBudget).toHaveBeenCalledTimes(1);
      expect(hoisted.draftTicketFromEmail).toHaveBeenCalledTimes(1);
      expect(settledRows()).toEqual([['p', HOP0_RESERVATION, 0]]);
      expect(hoisted.markAiBudgetReservationIndeterminate).not.toHaveBeenCalled();
      expect(hoisted.releaseUnusedAiBudgetReservation).not.toHaveBeenCalled();
    });

    it('a timeout marks the IN-FLIGHT hop indeterminate and late-settles on the hop that served', async () => {
      vi.useFakeTimers();
      hoisted.draftTicketFromEmail
        .mockRejectedValueOnce(providerFailure([]))
        .mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(draftOutcome('claude-haiku-4-5')), 30_000)));

      const resPromise = postDraft(draftBody);
      await vi.advanceTimersByTimeAsync(20_001);
      expect((await resPromise).status).toBe(503);
      expect(hoisted.markAiBudgetReservationIndeterminate).toHaveBeenCalledTimes(1);
      expect(hoisted.markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({ orgId: ORG_A, reservationId: HOP1_RESERVATION });
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.runAllTicks();
      expect(settledRows()).toEqual([['p', HOP0_RESERVATION, 0], ['k', HOP1_RESERVATION, 1]]);
    });

    it('a hop that fails after the response timed out never fails over to a further hop', async () => {
      vi.useFakeTimers();
      hoisted.draftTicketFromEmail.mockImplementationOnce(
        () => new Promise((_resolve, reject) => setTimeout(() => reject(providerFailure([])), 30_000)),
      );

      const resPromise = postDraft(draftBody);
      await vi.advanceTimersByTimeAsync(20_001);
      expect((await resPromise).status).toBe(503);
      expect(hoisted.markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({ orgId: ORG_A, reservationId: HOP0_RESERVATION });
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.runAllTicks();
      // Nobody is waiting for the draft any more: no backup is reserved or dispatched.
      expect(hoisted.reserveAiBudget).toHaveBeenCalledTimes(1);
      expect(hoisted.draftTicketFromEmail).toHaveBeenCalledTimes(1);
    });
  });
});

// #7900 / #8592 W01: ticketType on the add-in surface (additive).
describe('POST /tickets/from-email — ticketType', () => {
  it('forwards an explicit ticketType to createTicket and returns it on the summary', async () => {
    hoisted.createTicket.mockResolvedValueOnce(ticketRow({ ticketType: 'service_request' }));
    const res = await post({ ...baseBody, ticketType: 'service_request' });
    expect(res.status).toBe(201);
    expect(hoisted.createTicket.mock.calls[0]![0]).toMatchObject({ source: 'email', ticketType: 'service_request' });
    expect((await res.json()).ticket.ticketType).toBe('service_request');
  });

  it('sends no ticketType when the add-in omits it (the service defaults to incident)', async () => {
    const res = await post(baseBody);
    expect(res.status).toBe(201);
    expect(hoisted.createTicket.mock.calls[0]![0]).not.toHaveProperty('ticketType');
    expect((await res.json()).ticket.ticketType).toBe('incident');
  });

  it('400s on an unknown ticketType', async () => {
    const res = await post({ ...baseBody, ticketType: 'outage' });
    expect(res.status).toBe(400);
    expect(hoisted.createTicket).not.toHaveBeenCalled();
  });
});
