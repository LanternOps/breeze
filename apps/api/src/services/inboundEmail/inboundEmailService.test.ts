import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock harness. The db mock captures inserts/updates and serves canned select
// rows, keyed per-table via a `__t` marker on each schema mock. Query builders
// are chainable thenables so any of insert().values().returning(),
// update().set().where(), select().from().where().limit(),
// select().from().innerJoin().where().limit() resolve to the configured rows.
// ---------------------------------------------------------------------------
const { state } = vi.hoisted(() => ({
  state: {
    // canned select results, keyed by table marker
    selectRows: {} as Record<string, unknown[]>,
    // captured writes
    inserts: [] as { table: string; values: Record<string, unknown> }[],
    updates: [] as { table: string; set: Record<string, unknown> }[],
    locks: [] as { table: string; mode: string }[],
    // id to hand back from comment insert .returning()
    insertedCommentId: 'c-1' as string,
    // #6689: where-conditions of the reopen re-read, and an optional override
    // of the rows it returns (null = serve selectRows like any other select).
    reopenRereads: [] as unknown[],
    reopenRereadRows: null as unknown[] | null,
    // #11541: where-conditions and limits of every portal_users sender lookup.
    portalUserLookups: [] as { where: unknown; limit: number }[],
    // When set, portal_users lookups answer by the address bound in the query
    // (keyed lower-case) instead of serving selectRows['portal_users'].
    portalUsersByEmail: null as Record<string, unknown[]> | null,
    // Test hook: force an insert into `table` to throw (optionally with a pg `code`),
    // to exercise the durable-failed-row insert itself failing.
    failInsert: null as { table: string; code?: string; message?: string; wrapped?: boolean } | null
  }
}));

function tableName(tbl: unknown): string {
  return (tbl as { __t?: string })?.__t ?? 'unknown';
}

// Walk a drizzle SQL condition's queryChunks to find a `status <op> <literal>`
// constraint, so the tickets-select mock can honor the ne(status,'closed') /
// eq(status,'closed') split introduced by the thread-fork guard. The schema mock
// makes `tickets.status` the plain string 'status', so a status comparison serializes
// as the chunk sequence ["status", { value: [" <> "|" = " ] }, "<literal>"]. Returns
// the operator and literal, or null.
function extractStatusConstraint(cond: unknown): { op: string; value: string } | null {
  const chunks = (cond as { queryChunks?: unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) return null;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (c === 'status') {
      const opChunk = chunks[i + 1] as { value?: string[] } | undefined;
      const op = opChunk?.value?.[0];
      const literal = chunks[i + 2];
      if (typeof op === 'string' && typeof literal === 'string') {
        return { op, value: literal };
      }
    }
    const nested = extractStatusConstraint(c);
    if (nested) return nested;
  }
  return null;
}

// Walk a drizzle SQL condition's queryChunks to detect an `isNull(tickets.deletedAt)`
// predicate. The schema mock makes `tickets.deletedAt` the plain string 'deletedAt',
// so isNull serializes as the chunk sequence ["deletedAt", { value: [" is null"] }].
// When present, the tickets-select mock filters out any soft-deleted candidate row
// (deletedAt != null) — so if production ever drops the isNull filter, the mock will
// (correctly) surface the deleted row and the exclusion tests below fail.
function whereExcludesDeleted(cond: unknown): boolean {
  const chunks = (cond as { queryChunks?: unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) return false;
  for (let i = 0; i < chunks.length; i++) {
    if (chunks[i] === 'deletedAt') {
      const opChunk = chunks[i + 1] as { value?: string[] } | undefined;
      const op = opChunk?.value?.[0];
      if (typeof op === 'string' && op.includes('is null')) return true;
    }
    if (whereExcludesDeleted(chunks[i])) return true;
  }
  return false;
}

// Flatten a drizzle SQL condition into its leaf tokens: plain-string chunks
// (the mocked column names and bound literals) and raw operator text.
function flattenChunks(cond: unknown): string[] {
  if (typeof cond === 'string') return [cond];
  const raw = (cond as { value?: unknown })?.value;
  if (Array.isArray(raw) && raw.every((v) => typeof v === 'string')) return [raw.join('')];
  const chunks = (cond as { queryChunks?: unknown[] })?.queryChunks;
  if (!Array.isArray(chunks)) return [];
  return chunks.flatMap(flattenChunks);
}

vi.mock('../../db', () => {
  // select(cols).from(table).where().limit() and .innerJoin().where().limit()
  function makeSelect(cols?: Record<string, unknown>) {
    let resolvedTable = 'unknown';
    let statusConstraint: { op: string; value: string } | null = null;
    let excludesDeleted = false;
    let whereCond: unknown;
    // #6689: the reopen's `select({ status }).from(tickets)` re-read. Recorded
    // (so tests can assert its predicate) and overridable (so a test can make
    // the re-read disagree with the initial match).
    const isReopenReread = () =>
      resolvedTable === 'tickets' && cols !== undefined && Object.keys(cols).join(',') === 'status';
    const chain: Record<string, unknown> = {
      from(tbl: unknown) {
        resolvedTable = tableName(tbl);
        return chain;
      },
      innerJoin(_tbl: unknown, _on: unknown) {
        return chain;
      },
      where(w: unknown) {
        whereCond = w;
        statusConstraint = extractStatusConstraint(w);
        excludesDeleted = whereExcludesDeleted(w);
        return chain;
      },
      then(resolve: (value: unknown) => unknown) {
        return Promise.resolve(state.selectRows[resolvedTable + '_participants'] ?? []).then(resolve);
      },
      limit(_n: number) {
        if (resolvedTable === 'portal_users') state.portalUserLookups.push({ where: whereCond, limit: _n });
        if (resolvedTable === 'portal_users' && state.portalUsersByEmail) {
          const byEmail = state.portalUsersByEmail;
          const hit = flattenChunks(whereCond).find((v) => v in byEmail);
          return Promise.resolve(hit ? byEmail[hit]! : []);
        }
        if (isReopenReread()) {
          state.reopenRereads.push(whereCond);
          if (state.reopenRereadRows) return Promise.resolve(state.reopenRereadRows);
        }
        let rows = state.selectRows[resolvedTable] ?? [];
        // Honor a tickets `status` constraint so the mock can tell the live-match
        // query (ne status closed) from the closed-original lookup (eq status closed).
        if (resolvedTable === 'tickets' && statusConstraint) {
          const { op, value } = statusConstraint;
          rows = rows.filter((r) => {
            const s = (r as { status?: string }).status;
            return op.includes('<>') ? s !== value : s === value;
          });
        }
        // Honor isNull(tickets.deletedAt): a soft-deleted candidate must never match,
        // so the reply forks a new ticket instead of re-threading onto the deleted one.
        if (resolvedTable === 'tickets' && excludesDeleted) {
          rows = rows.filter((r) => (r as { deletedAt?: unknown }).deletedAt == null);
        }
        return Promise.resolve(rows);
      },
      for(mode: string) {
        state.locks.push({ table: resolvedTable, mode });
        return chain;
      },
    };
    return chain;
  }
  // runOutsideDbContext / withSystemDbAccessContext: just invoke the callback (the
  // durable-failed log path in tests runs against the same in-memory db mock).
  const runOutsideDbContext = <T,>(fn: () => T): T => fn();
  const withSystemDbAccessContext = <T,>(fn: () => Promise<T> | T): Promise<T> | T => fn();
  function makeInsert(tbl: unknown) {
    const table = tableName(tbl);
    return {
      values(values: Record<string, unknown>) {
        if (state.failInsert && state.failInsert.table === table) {
          const e = new Error(state.failInsert.message ?? 'insert failed') as Error & { code?: string; cause?: unknown };
          if (state.failInsert.code) {
            if (state.failInsert.wrapped) {
              // Production shape: postgres-js error wrapped by DrizzleQueryError — the
              // SQLSTATE is on `.cause.code`, and the top-level error has no `.code`.
              e.cause = { code: state.failInsert.code };
            } else {
              e.code = state.failInsert.code;
            }
          }
          throw e;
        }
        state.inserts.push({ table, values });
        return {
          returning() {
            return Promise.resolve([{ id: state.insertedCommentId }]);
          }
        };
      }
    };
  }
  function makeUpdate(tbl: unknown) {
    const table = tableName(tbl);
    let captured: Record<string, unknown> = {};
    const chain: Record<string, unknown> = {
      set(values: Record<string, unknown>) {
        captured = values;
        state.updates.push({ table, set: captured });
        return chain;
      },
      where(_w: unknown) {
        // resolve to empty array; reopen/stamp don't read the result
        return Promise.resolve([]);
      }
    };
    return chain;
  }
  return {
    db: {
      select: vi.fn((cols?: Record<string, unknown>) => makeSelect(cols)),
      insert: vi.fn((tbl: unknown) => makeInsert(tbl)),
      update: vi.fn((tbl: unknown) => makeUpdate(tbl))
    },
    runOutsideDbContext,
    withSystemDbAccessContext
  };
});

vi.mock('../../db/schema', () => ({
  ticketEmailInbound: { __t: 'ticket_email_inbound', id: 'id', partnerId: 'partnerId', providerMessageId: 'providerMessageId', ticketId: 'ticketId', fromAddress: 'fromAddress', raw: 'raw', parseStatus: 'parseStatus' },
  tickets: {
    __t: 'tickets',
    id: 'id', partnerId: 'partnerId', orgId: 'orgId', status: 'status', subject: 'subject',
    emailThreadKey: 'emailThreadKey', emailMessageId: 'emailMessageId',
    internalNumber: 'internalNumber', resolvedAt: 'resolvedAt', updatedAt: 'updatedAt',
    deletedAt: 'deletedAt', submittedBy: 'submittedBy', requesterContactId: 'requesterContactId',
    assignedTo: 'assignedTo', submitterEmail: 'submitterEmail'
  },
  users: { __t: 'users', id: 'id', email: 'email', partnerId: 'partnerId', orgId: 'orgId', status: 'status' },
  partnerUsers: { __t: 'partner_users', userId: 'userId', partnerId: 'partnerId', orgAccess: 'orgAccess', orgIds: 'orgIds' },
  ticketComments: { __t: 'ticket_comments', ticketId: 'ticketId' },
  portalUsers: { __t: 'portal_users', id: 'id', orgId: 'orgId', email: 'email' },
  organizations: { __t: 'organizations', id: 'id', partnerId: 'partnerId', status: 'status', type: 'type', deletedAt: 'deletedAt' },
  partners: { __t: 'partners', id: 'id', status: 'status' },
  ticketMailboxConnections: {
    __t: 'ticket_mailbox_connections', id: 'id', partnerId: 'partnerId', tenantId: 'tenantId',
    consentAttemptId: 'consentAttemptId', status: 'status'
  }
}));
// #6688: inbound attachment rows are inserted by ./inboundAttachments straight
// from the table module; give it a marker so the insert is captured by name.
vi.mock('../../db/schema/ticketAttachments', () => ({
  ticketAttachments: { __t: 'ticket_attachments' }
}));

const { captureExceptionMock, captureMessageMock } = vi.hoisted(() => ({
  captureExceptionMock: vi.fn(),
  captureMessageMock: vi.fn()
}));
vi.mock('../sentry', () => ({ captureException: captureExceptionMock, captureMessage: captureMessageMock }));

// createFromEmail's stable-anchor fallback reads TICKETS_INBOUND_DOMAIN via getConfig().
vi.mock('../../config/validate', () => ({ getConfig: () => ({ TICKETS_INBOUND_DOMAIN: 'tickets.example.com' }) }));

const { resolveMock } = vi.hoisted(() => ({ resolveMock: vi.fn() }));
vi.mock('./resolvePartner', () => ({ resolvePartnerByRecipient: resolveMock }));

// Phase 5: sender-domain routing helpers. Mocked so the dispatch-precedence
// tests don't hit the DB — resolveOrg has its own integration suite.
const { resolveOrgMock, resolveRequesterMock, loadPolicyMock } = vi.hoisted(() => ({
  resolveOrgMock: vi.fn(),
  resolveRequesterMock: vi.fn(),
  loadPolicyMock: vi.fn()
}));
vi.mock('./resolveOrg', () => ({
  resolveOrgBySenderDomain: resolveOrgMock,
  resolveEmailRequester: resolveRequesterMock,
  loadPartnerInboundPolicy: loadPolicyMock
}));

const replyMock = vi.hoisted(() => vi.fn());
const { createTicketMock, changeStatusMock, assignTicketMock, TicketServiceErrorMock, announceCustomerCommentMock } = vi.hoisted(() => ({
  assignTicketMock: vi.fn(),
  announceCustomerCommentMock: vi.fn(),
  // Stand-in for ticketService's error class: the default-assignee step
  // recognizes an eligibility refusal by instanceof + code.
  TicketServiceErrorMock: class TicketServiceError extends Error {
    constructor(message: string, public status = 400, public code?: string) {
      super(message);
    }
  },
  createTicketMock: vi.fn(),
  changeStatusMock: vi.fn()
}));
vi.mock('../assistRequests/activity', () => ({ noteAssistStaffActivity: vi.fn() }));
vi.mock('../ticketService', () => ({
  createTicket: createTicketMock,
  changeTicketStatus: changeStatusMock,
  assignTicket: assignTicketMock,
  TicketServiceError: TicketServiceErrorMock,
  // #8326 / #4176 W02 — emailComments raises the reply's inbound event and
  // ticket.commented outbox row through it (payload pinned in
  // ticketEventsContract.test.ts).
  announceCustomerComment: announceCustomerCommentMock,
  writeRequesterRepliedOutbox: replyMock,
}));

const { emitMock } = vi.hoisted(() => ({ emitMock: vi.fn() }));
vi.mock('../ticketEvents', () => ({ emitTicketEvent: emitMock }));

// PR3: createFromEmail's known-sender path now calls maybeSendAutoresponse. Stub it
// so these dispatch-service tests don't reach into Redis/emit — the gate has its own
// unit suite (autoresponder.test.ts). The `created`-path assertions here only care
// that a ticket was created + the inbound row logged.
const { maybeSendAutoresponseMock } = vi.hoisted(() => ({ maybeSendAutoresponseMock: vi.fn() }));
vi.mock('./autoresponder', () => ({ maybeSendAutoresponse: maybeSendAutoresponseMock }));
// Email-first replies W1: the partner-aware Reply-To loop guard has its own unit
// suite (replyToGuard.test.ts) and integration coverage. Here it is a stand-in
// that treats CONNECTED_MAILBOX as the partner's connected mailbox, so these
// tests pin only the wiring: which value ingest stores and hands on.
const CONNECTED_MAILBOX = 'support@acme-msp.example';
const { guardedReplyToMock } = vi.hoisted(() => ({ guardedReplyToMock: vi.fn() }));
vi.mock('./replyToGuard', () => ({ guardedReplyTo: guardedReplyToMock }));

// #4176 W05: the reply path's read-only sender-contact match (stamp only).
const { matchContactByEmailMock, createContactMock } = vi.hoisted(() => ({
  matchContactByEmailMock: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ kind: 'no-match' })),
  createContactMock: vi.fn(),
}));
vi.mock('../contacts/crud', () => ({
  matchContactByEmail: matchContactByEmailMock,
  createContact: createContactMock,
  normalizeContactEmail: (e: string | null | undefined) => (e ? e.trim().toLowerCase() : null),
}));
// Flood protection is the global BullMQ per-second queue limiter configured on the
// worker (INBOUND_QUEUE_MAX_PER_SEC); there is no per-sender Redis cap in the
// pipeline, so nothing flood-cap-related is mocked here.

// Task 4: pipeline calls claimMessageLink() to record link rows after a matched
// append and after a create. Mocked as a collaborator (like resolveOrg/ticketService
// above) rather than plumbed through the raw db mock — claimMessageLink has its own
// coverage (ticketEmailLinks.test.ts unit tests + the claim integration suite), and
// these dispatch-precedence tests only care about the pipeline's control flow.
// findTicketIdsByMessageIds is called by threadMatcher.ts (also under this mock,
// since it imports the same module) — stub it to "no link rows" so the existing
// header/subject-token matching tests are unaffected; the widening itself has its
// own coverage in the claim integration suite.
// findLinkByMessageId backs the (2b) cross-channel idempotency consult: it is
// stubbed to "no existing claim" so every pre-existing dispatch-precedence test
// keeps its original path byte-for-byte. The short-circuit it guards has its own
// coverage in the claim integration suite.
const { claimMessageLinkMock, findTicketIdsByMessageIdsMock, findLinkByMessageIdMock } = vi.hoisted(() => ({
  claimMessageLinkMock: vi.fn().mockResolvedValue({ created: true, link: {} }),
  findTicketIdsByMessageIdsMock: vi.fn().mockResolvedValue([]),
  findLinkByMessageIdMock: vi.fn().mockResolvedValue(null)
}));
vi.mock('../ticketEmailLinks', async () => {
  const actual = await vi.importActual<typeof import('../ticketEmailLinks')>('../ticketEmailLinks');
  return {
    normalizeMessageId: actual.normalizeMessageId,
    claimMessageLink: claimMessageLinkMock,
    findTicketIdsByMessageIds: findTicketIdsByMessageIdsMock,
    findLinkByMessageId: findLinkByMessageIdMock
  };
});

// #8972 W0: ticket-child writers lock the ticket row first; these select mocks have
// no .for(), so the helper is stubbed and its call is asserted below.
const { lockTicketForWriteMock } = vi.hoisted(() => ({
  lockTicketForWriteMock: vi.fn(async (_tx: unknown, id: string) => ({
    id, orgId: 'org-1', partnerId: '22222222-2222-4222-8222-222222222222', status: 'open', deletedAt: null, workKind: 'support',
  })),
}));
vi.mock('../ticketRowLock', () => ({
  lockTicketForWrite: lockTicketForWriteMock,
  lockTicketsForWrite: vi.fn(async () => new Map()),
}));

// Pass-through wrapper so a test can make rebuilding a queued Mailgun job fail.
const { normalizeMailgunFormSpy } = vi.hoisted(() => ({ normalizeMailgunFormSpy: vi.fn() }));
vi.mock('./mailgun', async () => {
  const actual = await vi.importActual<typeof import('./mailgun')>('./mailgun');
  normalizeMailgunFormSpy.mockImplementation(actual.normalizeMailgunForm);
  return { ...actual, normalizeMailgunForm: normalizeMailgunFormSpy };
});

import { processInboundEmail, InboundEmailProcessingRecorded } from './inboundEmailService';
import { MailgunInboundProvider } from './mailgun';
import type { NormalizedInboundEmail } from './types';

function email(overrides: Partial<NormalizedInboundEmail> = {}): NormalizedInboundEmail {
  const from = overrides.from ?? 'jane@customer.com';
  return {
    provider: 'mailgun',
    providerMessageId: '<msg-1@customer.com>',
    to: 'acme@tickets.example.com',
    from: 'jane@customer.com',
    fromName: 'Jane Doe',
    subject: 'printer is down',
    text: 'It is broken.',
    messageId: '<msg-1@customer.com>',
    // Default to a VERIFIED sender so the existing happy-path assertions (which all
    // predate sender-auth gating) keep exercising the trusted match/create paths.
    // The verdict is for the From address's own domain, read from the receiving
    // provider's own stamp (a Mailgun-shaped email).
    senderAuth: { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, source: 'provider-stamp', authenticatedDomain: from.slice(from.lastIndexOf('@') + 1).toLowerCase() },
    attachments: [],
    raw: { recipient: 'acme@tickets.example.com' },
    ...overrides
  };
}

function inboundOf(table = 'ticket_email_inbound') {
  return state.inserts.filter((i) => i.table === table).map((i) => i.values);
}

beforeEach(() => {
  state.selectRows = {};
  // Default: the resolved partner is active (the partner-status gate passes). Tests
  // exercising the inactive-partner `skipped` path override this.
  state.selectRows['partners'] = [{ status: 'active' }];
  state.inserts = [];
  state.updates = [];
  state.locks = [];
  state.insertedCommentId = 'c-1';
  state.reopenRereads = [];
  state.reopenRereadRows = null;
  state.portalUserLookups = [];
  state.portalUsersByEmail = null;
  state.failInsert = null;
  resolveMock.mockReset();
  createTicketMock.mockReset();
  changeStatusMock.mockReset();
  assignTicketMock.mockReset();
  assignTicketMock.mockResolvedValue({});
  emitMock.mockReset();
  announceCustomerCommentMock.mockReset();
  replyMock.mockReset();
  maybeSendAutoresponseMock.mockReset();
  guardedReplyToMock.mockReset();
  guardedReplyToMock.mockImplementation(async (n: NormalizedInboundEmail) =>
    n.replyTo && n.replyTo !== CONNECTED_MAILBOX ? n.replyTo : undefined);
  captureExceptionMock.mockReset();
  captureMessageMock.mockReset();
  createTicketMock.mockResolvedValue({ id: 't-new', internalNumber: 'T-2026-0009' });
  // Phase 5 default: no sender-domain mapping, triage off — so an unmatched
  // unknown sender still quarantines (preserves the pre-Phase-5 behavior).
  resolveOrgMock.mockReset();
  resolveOrgMock.mockResolvedValue(null);
  resolveRequesterMock.mockReset();
  loadPolicyMock.mockReset();
  loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null, dropUnverifiedSenders: false });
  // (2b) cross-channel idempotency default: nobody has claimed this message id.
  findLinkByMessageIdMock.mockReset();
  findLinkByMessageIdMock.mockResolvedValue(null);
  claimMessageLinkMock.mockReset();
  claimMessageLinkMock.mockResolvedValue({ created: true, link: {} });
});

describe('processInboundEmail', () => {
  const mailboxGeneration = {
    provider: 'm365' as const,
    connectionId: '44444444-4444-4444-8444-444444444444',
    partnerId: '22222222-2222-4222-8222-222222222222',
    tenantId: '11111111-1111-4111-8111-111111111111',
    consentAttemptId: '66666666-6666-4666-8666-666666666666',
  };

  it('discards a stale M365 generation before ticket, comment, or inbound-log writes', async () => {
    state.selectRows['ticket_mailbox_connections'] = [];

    await processInboundEmail(
      email({ provider: 'm365' as const, resolvedPartnerId: mailboxGeneration.partnerId }),
      mailboxGeneration,
    );

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(state.inserts).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it('fails closed for an M365 job with no mailbox generation', async () => {
    await processInboundEmail(email({
      provider: 'm365' as const,
      resolvedPartnerId: mailboxGeneration.partnerId,
    }));

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(state.inserts).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it('ingests an M365 job only after locking its exact active generation', async () => {
    state.selectRows['ticket_mailbox_connections'] = [{ id: mailboxGeneration.connectionId }];
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [];

    await processInboundEmail(
      email({ provider: 'm365' as const, resolvedPartnerId: 'untrusted-payload-partner' }),
      mailboxGeneration,
    );

    expect(inboundOf()).toEqual([expect.objectContaining({
      partnerId: mailboxGeneration.partnerId,
      parseStatus: 'quarantined',
    })]);
  });

  it('preserves generic inbound processing when no mailbox generation is supplied', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [];

    await processInboundEmail(email());

    expect(inboundOf()).toEqual([expect.objectContaining({ partnerId: 'p-1' })]);
  });

  it('logs ignored (partnerId null) when the recipient resolves to no partner', async () => {
    resolveMock.mockResolvedValue(null);

    await processInboundEmail(email());

    const rows = inboundOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.parseStatus).toBe('ignored');
    expect(rows[0]!.partnerId).toBeNull(); // NOT an all-zero sentinel
    expect(rows[0]!.ticketId).toBeNull();
    expect(createTicketMock).not.toHaveBeenCalled();
  });

  it('is idempotent on a duplicate provider_message_id (no create/append)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [{ id: 'existing' }];

    await processInboundEmail(email());

    expect(inboundOf()).toHaveLength(0); // no new log row written
    expect(createTicketMock).not.toHaveBeenCalled();
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);
  });

  it('dedup precedes loop/bounce suppression: a redelivered loop message logs nothing', async () => {
    // Regression: the loop/bounce, self-loop and own-outbound suppression checks log an
    // 'ignored' audit row and return. They used to run BEFORE the dedup SELECT, so a
    // REDELIVERY re-inserted that row and collided with the
    // (partner_id, provider_message_id) unique index (23505), failing the job. Dedup now
    // runs first, so a duplicate returns before any second audit insert.
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [{ id: 'existing' }]; // already logged on first delivery
    await processInboundEmail(email({ autoSubmitted: 'auto-replied' })); // a loop/bounce message

    expect(inboundOf()).toHaveLength(0); // no second audit row -> no unique-index collision
    expect(createTicketMock).not.toHaveBeenCalled();
  });

  it('suppresses a FIRST-delivery loop/bounce (Auto-Submitted: auto-replied): logs ignored, no ticket', async () => {
    // Exercises the first-delivery suppression BRANCH itself (no dup row, so dedup does
    // NOT short-circuit): ticketCreationLoopReason fires, logs an 'ignored' audit row
    // with the reason, and creates no ticket. The dedup-precedes test above only covers
    // the redelivery/dup path, so without this the suppression branch could be removed
    // and the suite would stay green.
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = []; // first delivery, no dup
    await processInboundEmail(email({ autoSubmitted: 'auto-replied' }));
    const rows = inboundOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.parseStatus).toBe('ignored');
    expect(String(rows[0]!.error)).toContain('loop/bounce suppressed');
    expect(createTicketMock).not.toHaveBeenCalled();
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);
  });

  // W07 (#4176): an AI reply is refused for automatic mail, so intake keeps the
  // normalized loop signals on BOTH insert sites (logInbound and the durable
  // failed row). A row without them reads as unknown, never as a pass.
  it('loop facts round-trip through logInbound', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    await processInboundEmail(email({ autoSubmitted: 'auto-replied', xLoop: 'gw', precedence: 'bulk', returnPath: '<>' }));
    const rows = inboundOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.loopHeaders).toEqual(expect.objectContaining({
      v: 1, autoSubmitted: 'auto-replied', xLoop: 'gw', precedence: 'bulk', returnPath: '<>', outboundMarker: null, from: 'jane@customer.com', truncated: false,
    }));
    expect(rows[0]!.senderVerified).toBe(true);
  });

  it('appends a public comment + reopens a resolved ticket on a threaded reply', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = []; // no dup
    state.selectRows['tickets'] = [{
      id: 't-1', partnerId: 'p-1', orgId: 'o-1', status: 'resolved',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001'
    }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];

    await processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' }));

    // #8972 W0: the email-authored comment writer locked the ticket row first
    expect(lockTicketForWriteMock).toHaveBeenCalledWith(expect.anything(), 't-1');

    // public inbound comment inserted directly into ticket_comments
    const comments = state.inserts.filter((i) => i.table === 'ticket_comments').map((i) => i.values);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.isPublic).toBe(true);
    expect(comments[0]!.commentType).toBe('comment');
    expect(comments[0]!.authorType).toBe('email');
    expect(comments[0]!.userId).toBeNull();
    expect(comments[0]!.portalUserId).toBe('pu-1');
    expect(comments[0]!.content).toBe('It is broken.');

    // #6689: reopen resolved -> open goes through the ticket service's
    // status-change path (outbox event, SLA ledger, feed row) with the system
    // actor — never a raw tickets UPDATE of status.
    expect(changeStatusMock).toHaveBeenCalledTimes(1);
    expect(changeStatusMock).toHaveBeenCalledWith(
      't-1',
      { status: 'open' },
      {},
      expect.objectContaining({ kind: 'system', source: 'inbound_email', name: 'Inbound Email' })
    );
    const ticketUpdates = state.updates.filter((u) => u.table === 'tickets');
    expect(ticketUpdates.some((u) => 'status' in u.set || 'resolvedAt' in u.set)).toBe(false);
    // The re-read that gates the reopen is partner-scoped and row-locked.
    expect(state.locks.some((l) => l.table === 'tickets' && l.mode === 'update')).toBe(true);

    // announced as a customer comment: the inbound event (no echo to sender)
    // and the outbox row, both raised by announceCustomerComment
    expect(announceCustomerCommentMock).toHaveBeenCalledTimes(1);
    expect(announceCustomerCommentMock).toHaveBeenCalledWith(expect.objectContaining({
      ticketId: 't-1',
      partnerId: null,
    }));

    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('matched');
    expect(log[0]!.ticketId).toBe('t-1');
  });

  // #6689: the reopen's row-locked re-read is the real gate. If the ticket is
  // no longer resolved by then, the reply is still appended but no status
  // change is attempted.
  it('does not reopen when the row-locked re-read finds the ticket no longer resolved', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [{
      id: 't-1', partnerId: 'p-1', orgId: 'o-1', status: 'resolved',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001'
    }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.reopenRereadRows = [{ status: 'open' }];

    await processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' }));

    expect(state.reopenRereads).toHaveLength(1);
    expect(changeStatusMock).not.toHaveBeenCalled();
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(1);
    expect(inboundOf()[0]!.parseStatus).toBe('matched');
  });

  it('does not reopen when the partner-scoped re-read finds no row', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [{
      id: 't-1', partnerId: 'p-1', orgId: 'o-1', status: 'resolved',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001'
    }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.reopenRereadRows = [];

    await processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' }));

    expect(changeStatusMock).not.toHaveBeenCalled();
  });

  it('scopes the reopen re-read to the ticket AND the resolved partner', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [{
      id: 't-1', partnerId: 'p-1', orgId: 'o-1', status: 'resolved',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001'
    }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];

    await processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' }));

    expect(state.reopenRereads).toHaveLength(1);
    const tokens = flattenChunks(state.reopenRereads[0]);
    const pairs = tokens.map((t, i) => `${t}${tokens[i + 1] ?? ''}${tokens[i + 2] ?? ''}`);
    expect(pairs).toContain('id = t-1');
    expect(pairs).toContain('partnerId = p-1');
  });

  it('matches on a thread key in the MIDDLE of references (not just In-Reply-To / last)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = []; // no dup
    // The matching key sits in the middle of the References chain. The query now
    // searches ALL candidate keys via inArray, so it must still match.
    state.selectRows['tickets'] = [{
      id: 't-mid', partnerId: 'p-1', orgId: 'o-1', status: 'open',
      emailThreadKey: '<msg-mid@tickets.example.com>', internalNumber: 'T-2026-0002'
    }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];

    await processInboundEmail(email({
      inReplyTo: undefined,
      references: ['<msg-0@x>', '<msg-mid@tickets.example.com>', '<msg-last@x>']
    }));

    // appended a public comment on the matched ticket (no reopen — status open)
    const comments = state.inserts.filter((i) => i.table === 'ticket_comments').map((i) => i.values);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.isPublic).toBe(true);
    // #6689: an open ticket gets no status change at all.
    expect(changeStatusMock).not.toHaveBeenCalled();

    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('matched');
    expect(log[0]!.ticketId).toBe('t-mid');
  });

  it('threads a customer self-reply via email_message_id when email_thread_key is the anchor (autoresponder-off)', async () => {
    // FIX 2: for an autoresponder-OFF partner, a ticket created with a platform
    // domain has email_thread_key = <ticket-...@domain> (the anchor) but
    // email_message_id = the customer's OWN original Message-Id. If the customer
    // replies to their own original (In-Reply-To = <cust-orig>, NOT the anchor),
    // the live-match query matches via email_message_id (the OR branch) and threads
    // onto the SAME ticket instead of forking a duplicate. The query carries both
    // keys and matches EITHER column, still partner-scoped.
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = []; // no dup
    state.selectRows['tickets'] = [{
      id: 't-self', partnerId: 'p-1', orgId: 'o-1', status: 'open',
      emailThreadKey: '<ticket-t-self@tickets.example.com>', // the anchor (NOT the cust id)
      emailMessageId: '<cust-orig@customer.com>',            // the customer's own Message-Id
      internalNumber: 'T-2026-0003'
    }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];

    // The reply's In-Reply-To is the customer's ORIGINAL Message-Id — NOT the anchor.
    await processInboundEmail(email({ inReplyTo: '<cust-orig@customer.com>' }));

    // Appended a public comment on the matched ticket (header threading via email_message_id).
    const comments = state.inserts.filter((i) => i.table === 'ticket_comments').map((i) => i.values);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.isPublic).toBe(true);

    // Did NOT fork a new ticket.
    expect(createTicketMock).not.toHaveBeenCalled();

    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('matched');
    expect(log[0]!.ticketId).toBe('t-self');
  });

  it('GUARD: refuses to touch a matched ticket from another partner (-> failed, no write)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-2', orgId: 'o-2' }];
    // matched ticket belongs to partner B, not the resolved partner A
    state.selectRows['tickets'] = [{
      id: 't-B', partnerId: 'p-2', orgId: 'o-2', status: 'open', submittedBy: 'pu-2',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001'
    }];

    // The error path now THROWS the recorded-failure sentinel (after writing the
    // durable failed row) so the outer work tx rolls back; the worker swallows it.
    await expect(processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' })))
      .rejects.toBeInstanceOf(InboundEmailProcessingRecorded);

    // NO comment appended, NO reopen
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);
    expect(changeStatusMock).not.toHaveBeenCalled();
    expect(createTicketMock).not.toHaveBeenCalled();

    // logged failed, under the RESOLVED partner (A), never matched against B
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('failed');
    expect(log[0]!.partnerId).toBe('p-1');
    expect(log[0]!.ticketId).toBeNull();
    expect(String(log[0]!.error)).toContain('cross-partner');
  });

  it('creates a source:email ticket for an unmatched known portal-user sender', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = []; // no thread/token match
    // portal-user lookup (scoped to partner) hits; org guard in createFromEmail also hits
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-created', internalNumber: 'T-2026-0010' });

    await processInboundEmail(email({ subject: 'brand new issue' }));

    expect(createTicketMock).toHaveBeenCalledTimes(1);
    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.source).toBe('email');
    expect(input.submitterEmail).toBe('jane@customer.com');
    expect(input.orgId).toBe('o-1');
    expect(input.submittedBy).toBe('pu-1');
    // W03: a portal login with no contact is not a verified requester.
    expect(input.requesterVerification).toBe('none');
    // #8883 W5: a fresh create is not a continuation, so routing runs.
    expect(input).not.toHaveProperty('continuationOfTicketId');

    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('created');
    expect(log[0]!.ticketId).toBe('t-created');

    // The known-sender fresh-create path fires the autoresponder gate exactly once,
    // with the resolved partner + the persisted ticket fields.
    expect(maybeSendAutoresponseMock).toHaveBeenCalledTimes(1);
    const [normalized, gatedPartner, gatedTicket] = maybeSendAutoresponseMock.mock.calls[0]!;
    expect((normalized as { from: string }).from).toBe('jane@customer.com');
    expect(gatedPartner).toBe('p-1');
    expect((gatedTicket as { id: string; partnerId: string }).id).toBe('t-created');
    expect((gatedTicket as { partnerId: string }).partnerId).toBe('p-1');
  });

  it('W03: a known portal-login sender linked to a contact files a matched_contact ticket', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1', contactId: 'ct-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-pc', internalNumber: 'T-2026-0012' });

    await processInboundEmail(email({ subject: 'linked login' }));

    expect((createTicketMock.mock.calls[0]![0] as Record<string, unknown>).requesterVerification).toBe('matched_contact');
  });

  describe('Reply-To at ingest (email-first replies W1, Refs #8758)', () => {
    function knownSenderCreate() {
      resolveMock.mockResolvedValue('p-1');
      state.selectRows['ticket_email_inbound'] = [];
      state.selectRows['tickets'] = [];
      state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
      state.selectRows['organizations'] = [{ id: 'o-1' }];
      createTicketMock.mockResolvedValue({ id: 't-created', internalNumber: 'T-2026-0010' });
    }

    it('stores reply_to_address on the inbound row', async () => {
      knownSenderCreate();
      await processInboundEmail(email({ subject: 'brand new issue', replyTo: 'colleague@customer.com' }));

      const log = inboundOf();
      expect(log).toHaveLength(1);
      expect(log[0]!.parseStatus).toBe('created');
      expect(log[0]!.replyToAddress).toBe('colleague@customer.com');
      // From stays the identity: submitterEmail is never the Reply-To.
      expect((createTicketMock.mock.calls[0]![0] as { submitterEmail: string }).submitterEmail).toBe('jane@customer.com');
      expect(guardedReplyToMock).toHaveBeenCalledWith(expect.objectContaining({ replyTo: 'colleague@customer.com' }), 'p-1');
      // The autoresponse gate sees the guarded value, which it mails.
      const [normalized] = maybeSendAutoresponseMock.mock.calls[0]!;
      expect((normalized as NormalizedInboundEmail).replyTo).toBe('colleague@customer.com');
    });

    it('Reply-To equal to the connected mailbox is not stored', async () => {
      knownSenderCreate();
      await processInboundEmail(email({ subject: 'brand new issue', replyTo: CONNECTED_MAILBOX }));

      const log = inboundOf();
      expect(log).toHaveLength(1);
      expect(log[0]!.replyToAddress).toBeNull();
      const [normalized] = maybeSendAutoresponseMock.mock.calls[0]!;
      expect((normalized as NormalizedInboundEmail).replyTo).toBeUndefined();
    });

    it('stores null when the message has no Reply-To', async () => {
      knownSenderCreate();
      await processInboundEmail(email({ subject: 'brand new issue' }));
      expect(inboundOf()[0]!.replyToAddress).toBeNull();
    });

    // An unverified From is spoofable: a quarantined message naming a real
    // customer in From and an attacker in Reply-To would, once staff convert it
    // from the review queue, have every reply sent to the attacker. Reply-To is
    // only kept for a sender the gate verified.
    it.each([
      ['quarantined', false],
      ['ignored', true],
    ] as const)('an unverified sender\'s Reply-To is not stored (%s)', async (status, dropUnverifiedSenders) => {
      resolveMock.mockResolvedValue('p-1');
      state.selectRows['ticket_email_inbound'] = [];
      state.selectRows['tickets'] = [];
      loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null, dropUnverifiedSenders });
      await processInboundEmail(email({
        replyTo: 'attacker@evil.example',
        senderAuth: { spf: 'fail', dkim: 'fail', dmarc: 'fail', verified: false },
      }));

      const log = inboundOf();
      expect(log).toHaveLength(1);
      expect(log[0]!.parseStatus).toBe(status);
      expect(log[0]!.replyToAddress).toBeNull();
      expect(guardedReplyToMock).not.toHaveBeenCalled();
    });

    it('never stores an unguarded Reply-To on a row with no partner', async () => {
      resolveMock.mockResolvedValue(null);
      await processInboundEmail(email({ replyTo: 'colleague@customer.com' }));
      const log = inboundOf();
      expect(log).toHaveLength(1);
      expect(log[0]!.parseStatus).toBe('ignored');
      expect(log[0]!.replyToAddress).toBeNull();
      expect(guardedReplyToMock).not.toHaveBeenCalled();
    });
  });

  it('drops an unknown sender under the drop policy — no ticket, logged ignored', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [];        // no portal user
    resolveOrgMock.mockResolvedValue(null);       // no mapped domain
    loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'drop', defaultTriageOrgId: null, dropUnverifiedSenders: false });

    await processInboundEmail(email({ from: 'stranger@nowhere.example', subject: 'unmapped' }));

    expect(createTicketMock).not.toHaveBeenCalled();
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('ignored');
    expect(String(log[0]!.error ?? '')).toContain('drop');
  });

  it('does NOT fire the autoresponder on the closed-continuation path (no submittedBy)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [{
      id: 't-closed', partnerId: 'p-1', orgId: 'o-1', status: 'closed',
      emailThreadKey: '<thread-key-old>', internalNumber: 'T-2026-0001'
    }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    state.selectRows['ticket_email_inbound_participants'] = [{ fromAddress: 'jane@customer.com', raw: {} }];
    createTicketMock.mockResolvedValue({ id: 't-linked', internalNumber: 'T-2026-0011' });

    await processInboundEmail(email({ subject: 'Re: [T-2026-0001] printer down', inReplyTo: '<thread-key-old>' }));

    expect(createTicketMock).toHaveBeenCalledTimes(1);
    // A reply to a CLOSED ticket spawns a linked ticket but is NOT a fresh acknowledgement.
    expect(maybeSendAutoresponseMock).not.toHaveBeenCalled();
    // #8883 W5 (Gate B14): explicit continuation provenance, so createTicket skips routing.
    expect((createTicketMock.mock.calls[0]![0] as Record<string, unknown>).continuationOfTicketId).toBe('t-closed');
    // W03: a closed-thread continuation names no requester: none.
    expect((createTicketMock.mock.calls[0]![0] as Record<string, unknown>).requesterVerification).toBe('none');
  });

  it('stamps a stable generated anchor on email_thread_key when the inbound email has no Message-Id', async () => {
    // PR1 stamped `n.messageId ?? null`, leaving the no-Message-Id case un-anchored so
    // the customer's NEXT reply could never thread (-> quarantine). The fallback now
    // stamps a deterministic <ticket-${id}@TICKETS_INBOUND_DOMAIN> anchor so future
    // inbound replies + outbound References both resolve to the same key.
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = []; // no thread/token match
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-anchor', internalNumber: 'T-2026-0012' });

    await processInboundEmail(email({ subject: 'no message id', messageId: undefined }));

    expect(createTicketMock).toHaveBeenCalledTimes(1);
    // The post-create tickets UPDATE stamps the generated anchor (not null).
    const stamp = state.updates.find(
      (u) => u.table === 'tickets' && Object.prototype.hasOwnProperty.call(u.set, 'emailThreadKey')
    );
    expect(stamp).toBeDefined();
    expect(stamp!.set.emailThreadKey).toBe('<ticket-t-anchor@tickets.example.com>');

    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('created');
  });

  it('stamps the deterministic anchor (NOT the inbound Message-Id) when a platform domain is configured', async () => {
    // Review fix: when TICKETS_INBOUND_DOMAIN is set, the generated anchor takes
    // PRECEDENCE over the customer's own Message-Id. The anchor is the value the
    // one-time autoresponse stamps as its Message-ID and every comment reply uses
    // for In-Reply-To/References, so the autoresponse ↔ email_thread_key ↔ outbound
    // headers all unify on ONE key — a reply to the autoresponse threads via header,
    // not just the [T-...] subject token. (The no-domain env keeps n.messageId; that
    // path is covered by integration CASE 4/5.)
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-mid2', internalNumber: 'T-2026-0013' });

    await processInboundEmail(email({ subject: 'has message id', messageId: '<real-msg@customer.com>' }));

    const stamp = state.updates.find(
      (u) => u.table === 'tickets' && Object.prototype.hasOwnProperty.call(u.set, 'emailThreadKey')
    );
    expect(stamp).toBeDefined();
    // Anchor wins over the inbound Message-Id when a domain is configured.
    expect(stamp!.set.emailThreadKey).toBe('<ticket-t-mid2@tickets.example.com>');
  });

  // #3258 W03 review I1: a portal LOGIN whose contact_id is null files a ticket
  // that nobody can claim in the portal — createTicket derives the person from
  // that column and there is nothing to derive. Recorded as a note (never an
  // error: the ticket is correct, the login's data is incomplete).
  it('notes a portal-login sender whose login carries no contact link', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1', name: 'Jane', contactId: null }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-nc', internalNumber: 'T-2026-0031' });

    await processInboundEmail(email({ subject: 'login without contact' }));

    const row = inboundOf()[0]!;
    expect(row.parseStatus).toBe('created');
    expect(row.error).toMatch(/requester not linked/i);
    expect(row.error).toMatch(/login/i);
  });

  it('adds no note when the portal-login sender IS linked to a contact', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1', name: 'Jane', contactId: 'ct-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-lc', internalNumber: 'T-2026-0032' });

    await processInboundEmail(email({ subject: 'login with contact' }));

    expect(inboundOf()[0]!.error ?? null).toBeNull();
  });

  // #11541: the sender -> portal-login lookup is case-insensitive, and a sender
  // address that resolves to more than one login fails closed (no portal-user
  // routing) instead of filing into whichever org the first row names.
  it('matches a portal-login sender case-insensitively (#11541)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1', name: 'Jane', contactId: 'ct-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-ci', internalNumber: 'T-2026-0033' });

    await processInboundEmail(email({ from: 'Jane@Customer.COM', subject: 'mixed-case sender' }));

    expect(state.portalUserLookups.length).toBeGreaterThan(0);
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const q = new PgDialect().sqlToQuery(state.portalUserLookups[0]!.where as never);
    const i = q.params.indexOf('email');
    expect(q.sql).toContain(`lower($${i + 1}) = $${i + 2}`);
    expect(q.params[i + 1]).toBe('jane@customer.com');
    // Probes for a second row so ambiguity is visible.
    expect(state.portalUserLookups[0]!.limit).toBe(2);
    expect(inboundOf()[0]!.parseStatus).toBe('created');
    expect(createTicketMock).toHaveBeenCalledTimes(1);
  });

  it('does not route by portal login when the sender matches several logins (#11541)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    // Two logins whose addresses differ only by case, in two orgs of this partner.
    state.selectRows['portal_users'] = [
      { id: 'pu-1', orgId: 'o-1', name: 'Jane', contactId: 'ct-1' },
      { id: 'pu-2', orgId: 'o-2', name: 'JANE', contactId: 'ct-2' },
    ];

    await processInboundEmail(email({ subject: 'ambiguous sender' }));

    // Same outcome as an unknown sender with no domain mapping: quarantined.
    expect(createTicketMock).not.toHaveBeenCalled();
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('quarantines an unmatched unknown sender (no ticket)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = []; // unknown sender

    await processInboundEmail(email({ subject: 'who are you' }));

    expect(createTicketMock).not.toHaveBeenCalled();
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('quarantined');
    expect(log[0]!.partnerId).toBe('p-1');
    expect(log[0]!.ticketId).toBeNull();
  });

  it('records the diagnostic and alerts Sentry when an unverified sender has no usable Mailgun verdict', async () => {
    resolveMock.mockResolvedValue('p-1');
    await processInboundEmail(email({
      senderAuth: { spf: 'unknown', dkim: 'unknown', dmarc: 'unknown', verified: false },
      senderAuthDiagnostic: 'no-mailgun-authserv'
    }));

    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('quarantined');
    // The quarantine reason carries the WHY so the audit row is self-explaining.
    expect(log[0]!.error).toContain('no-mailgun-authserv');
    // A signature-verified webhook with no usable verdict is anomalous -> Sentry warning.
    expect(captureMessageMock).toHaveBeenCalledTimes(1);
    expect(captureMessageMock.mock.calls[0]![1]).toMatchObject({
      eventCode: 'inbound_email_sender_auth_unverified',
    });
    // The diagnostic itself is asserted on the audit row above — it used to be
    // asserted inside captureMessage's `extra`, which never reached Sentry.
  });

  it('does NOT alert Sentry for an ordinary unverified sender (genuine DMARC fail, no diagnostic)', async () => {
    resolveMock.mockResolvedValue('p-1');
    await processInboundEmail(email({
      senderAuth: { spf: 'fail', dkim: 'fail', dmarc: 'fail', verified: false }
      // no senderAuthDiagnostic -> a real verdict was read, just not a pass
    }));

    const log = inboundOf();
    expect(log[0]!.parseStatus).toBe('quarantined');
    expect(log[0]!.error).toBe('unverified sender (SPF/DKIM/DMARC)');
    // The verdict stays on the row, so a technician converting it to a ticket
    // never turns it into authenticated evidence for an AI reply.
    expect(log[0]!.senderVerified).toBe(false);
    expect(captureMessageMock).not.toHaveBeenCalled();
  });

  it('names the source consulted in the quarantine reason without alerting Sentry (#10862)', async () => {
    resolveMock.mockResolvedValue('p-1');
    await processInboundEmail(email({
      senderAuth: { spf: 'fail', dkim: 'fail', dmarc: 'fail', verified: false },
      senderAuthConsulted: 'Exchange Online stamp: dmarc=fail',
    }));

    const log = inboundOf();
    expect(log[0]!.parseStatus).toBe('quarantined');
    expect(log[0]!.error).toBe('unverified sender (SPF/DKIM/DMARC): Exchange Online stamp: dmarc=fail');
    expect(captureMessageMock).not.toHaveBeenCalled();
  });

  it('creates a NEW linked ticket when the matched ticket is closed', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [{
      id: 't-closed', partnerId: 'p-1', orgId: 'o-1', status: 'closed',
      emailThreadKey: '<thread-key-old>', internalNumber: 'T-2026-0001'
    }];
    state.selectRows['organizations'] = [{ id: 'o-1' }]; // org guard passes
    state.selectRows['ticket_email_inbound_participants'] = [{ fromAddress: 'jane@customer.com', raw: {} }];
    createTicketMock.mockResolvedValue({ id: 't-linked', internalNumber: 'T-2026-0011' });

    await processInboundEmail(email({ subject: 'Re: [T-2026-0001] printer down', inReplyTo: '<thread-key-old>' }));

    expect(createTicketMock).toHaveBeenCalledTimes(1);
    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.source).toBe('email');
    expect(input.orgId).toBe('o-1');
    // continuation reference prepended to description
    expect(String(input.description)).toContain('T-2026-0001');

    // NO comment appended on the closed ticket
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);

    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('created');
    expect(log[0]!.ticketId).toBe('t-linked');
  });

  // SOFT-DELETE EXCLUSION (Phase 6): findTicketInPartner gates the live thread-key /
  // subject-token match on isNull(tickets.deletedAt). A reply whose thread key matches
  // a SOFT-DELETED ticket must NOT re-thread onto it — the deleted row is invisible to
  // the matcher, so the reply forks a brand-new ticket instead.
  it('does NOT thread onto a soft-deleted ticket — forks a new ticket instead (live match)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = []; // no dup
    // A resolved ticket matches the thread key BUT has been soft-deleted.
    state.selectRows['tickets'] = [{
      id: 't-deleted', partnerId: 'p-1', orgId: 'o-1', status: 'resolved',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001',
      deletedAt: new Date()
    }];
    // Known portal user + org so the fall-through create path succeeds.
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-fresh', internalNumber: 'T-2026-0050' });

    await processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' }));

    // The soft-deleted ticket must NOT be appended to or reopened.
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);
    expect(changeStatusMock).not.toHaveBeenCalled();
    // Instead, a brand-new ticket is created for the reply.
    expect(createTicketMock).toHaveBeenCalledTimes(1);

    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('created');
    expect(log[0]!.ticketId).toBe('t-fresh');
  });

  // findClosedTicketInPartner is likewise gated on isNull(tickets.deletedAt): a reply to
  // a soft-deleted CLOSED original must not spawn a continuation from the deleted row.
  it('does NOT spawn a continuation from a soft-deleted CLOSED original — quarantines instead', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = []; // no dup
    // A CLOSED ticket matches the subject token / thread key BUT is soft-deleted.
    state.selectRows['tickets'] = [{
      id: 't-closed-deleted', partnerId: 'p-1', orgId: 'o-1', status: 'closed',
      emailThreadKey: '<thread-key-old>', internalNumber: 'T-2026-0001',
      deletedAt: new Date()
    }];
    // Unknown sender (no portal user, no domain mapping) so the ONLY path that could
    // create a ticket is the closed-continuation — which must NOT fire for a deleted original.
    state.selectRows['portal_users'] = [];

    await processInboundEmail(email({ subject: 'Re: [T-2026-0001] printer down', inReplyTo: '<thread-key-old>' }));

    // The soft-deleted closed original is excluded → no continuation ticket created.
    expect(createTicketMock).not.toHaveBeenCalled();
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('quarantined');
    expect(log[0]!.ticketId).toBeNull();
  });

  // TEST 2 — durable failed-log path: when a WORK write throws, logInboundFailedDurable
  // still commits a `failed` row in a fresh transaction (the prior commit's key fix).
  it('a failure BEFORE partner resolution rethrows for a BullMQ retry and writes no partner-less failed row', async () => {
    const transient = new Error('recipient lookup timed out');
    resolveMock.mockRejectedValue(transient);

    await expect(processInboundEmail(email({ subject: 'No partner yet' }))).rejects.toBe(transient);
    // No partner_id NULL row: no partner-scoped review queue could ever show it.
    expect(inboundOf().filter((r) => r.parseStatus === 'failed')).toHaveLength(0);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('durable-fail: when createTicket throws, a failed row is still written, sentry is called, and it throws the recorded-failure sentinel (rolls back partial work)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = []; // no dup
    state.selectRows['tickets'] = []; // no thread match
    // Known portal user — triggers the create path.
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }]; // org guard passes

    // Simulate a DB-level error during the work write (createTicket throws).
    const dbError = new Error('deadlock detected');
    createTicketMock.mockRejectedValue(dbError);

    // (c) Throws the recorded-failure sentinel so the outer tx rolls back the
    // partial work; the durable failed row (below) is the terminal record and the
    // worker swallows this so BullMQ does not retry.
    await expect(processInboundEmail(email({ subject: 'Will fail' })))
      .rejects.toBeInstanceOf(InboundEmailProcessingRecorded);

    // (a) A ticket_email_inbound insert with parseStatus: 'failed' was still captured
    // (the durable path ran — logInboundFailedDurable opens a fresh context via the
    // pass-through runOutsideDbContext/withSystemDbAccessContext mocks).
    const failedRows = inboundOf().filter((r) => r.parseStatus === 'failed');
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]!.parseStatus).toBe('failed');
    expect(failedRows[0]!.partnerId).toBe('p-1');
    expect(String(failedRows[0]!.error)).toContain('deadlock');
    // W07 (#4176): the durable failed row keeps the loop facts too.
    expect(failedRows[0]!.loopHeaders).toEqual(expect.objectContaining({ v: 1, from: 'jane@customer.com', autoSubmitted: null }));
    expect(failedRows[0]!.senderVerified).toBe(true);

    // (b) captureException was called with the error.
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0]![0]).toBeInstanceOf(Error);
    expect((captureExceptionMock.mock.calls[0]![0] as Error).message).toContain('deadlock');
  });

  it('#8972: a ticket merged under the match is retried (BullMQ), not recorded as a terminal failed row', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    const { TicketMergedError } = await import('../ticketMerge/errors');
    const merged = new TicketMergedError('t-src', 't-survivor');
    createTicketMock.mockRejectedValue(merged);

    await expect(processInboundEmail(email({ subject: 'Raced a merge' }))).rejects.toBe(merged);
    expect(inboundOf().filter((r) => r.parseStatus === 'failed')).toEqual([]);
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('when the durable failed-row insert ALSO fails, it throws the ORIGINAL error (not the sentinel) so BullMQ retries — no silent ack', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockRejectedValue(new Error('deadlock detected'));
    // The terminal failed-row insert itself fails (e.g. DB down) — not a 23505.
    state.failInsert = { table: 'ticket_email_inbound', message: 'connection refused' };

    // Must NOT throw the swallow-me sentinel (that would make the worker ack the job
    // and drop the message unrecorded). Throws the original processing error instead.
    await expect(processInboundEmail(email({ subject: 'double fault' })))
      .rejects.not.toBeInstanceOf(InboundEmailProcessingRecorded);
    await expect(processInboundEmail(email({ subject: 'double fault' })))
      .rejects.toThrow('deadlock detected');
  });

  it('treats a 23505 on the failed-row insert as already-recorded (throws the sentinel — a concurrent retry logged it)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockRejectedValue(new Error('deadlock detected'));
    // Production shape: the 23505 is WRAPPED by DrizzleQueryError (code on .cause.code,
    // none on the top-level error). isPgUniqueViolation must still recognize it.
    state.failInsert = { table: 'ticket_email_inbound', code: '23505', message: 'duplicate key', wrapped: true };

    await expect(processInboundEmail(email({ subject: 'concurrent retry' })))
      .rejects.toBeInstanceOf(InboundEmailProcessingRecorded);
  });

  // TEST 3 — org-not-in-partner guard: when the portal-user's org is not in the
  // resolved partner, createFromEmail throws and the outcome is a durable `failed` row.
  it('org-not-in-partner guard: returns failed with "not in partner" error and no ticket created', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    // Portal-user lookup succeeds (sender is known under some org).
    state.selectRows['portal_users'] = [{ id: 'pu-2', orgId: 'o-other' }];
    // The org guard in createFromEmail: organizations select returns [] (org not in partner).
    state.selectRows['organizations'] = [];

    await expect(processInboundEmail(email({ subject: 'Org mismatch test' })))
      .rejects.toBeInstanceOf(InboundEmailProcessingRecorded);

    // No ticket was created.
    expect(createTicketMock).not.toHaveBeenCalled();

    // A failed row was written with an error message containing 'not in partner'.
    const failedRows = inboundOf().filter((r) => r.parseStatus === 'failed');
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]!.partnerId).toBe('p-1');
    expect(String(failedRows[0]!.error)).toContain('not in partner');

    // captureException was called.
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  // INGEST-TIME SELF-LOOP DROP (spec §5): mail whose sender is on our OWN inbound
  // domain (e.g. our own outbound reply or an autoresponse bounce looping back) must
  // be dropped EARLY — logged `ignored` with a self-loop note — before any
  // match/create/quarantine decision. This is the ingest-time guard; the autoresponse-
  // time `self-domain` rule in loopPrevention.ts is the separate backstop.
  it('drops self-loop mail (sender on our own inbound domain) as ignored, before any create/match', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    // Sender's domain equals the inbound domain (tickets.example.com from the config mock).
    await processInboundEmail(email({ from: 'acme@TICKETS.example.com', subject: 'looped back' }));

    // No ticket, no comment, no quarantine — the dedup SELECT/match never run.
    expect(createTicketMock).not.toHaveBeenCalled();
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);

    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('ignored');
    expect(log[0]!.partnerId).toBe('p-1');
    expect(log[0]!.ticketId).toBeNull();
    expect(String(log[0]!.error)).toContain('self-loop');
  });

  // OUR OWN OUTBOUND, LOOPING BACK (spec §8.5). With a partner sending domain
  // the sender is neither `no-reply` nor TICKETS_INBOUND_DOMAIN, so the
  // self-loop rule above cannot see it: a contact address that forwards to the
  // partner's support mailbox, which forwards into Breeze, would otherwise open
  // a ticket from our own notification.
  it('drops mail carrying X-Breeze-Outbound as ignored, before any create/match', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    await processInboundEmail(email({
      from: 'contact@customer.example', subject: 'Re: [T-1] printer', outboundMarker: '1',
    }));

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('ignored');
    expect(log[0]!.partnerId).toBe('p-1');
    expect(String(log[0]!.error)).toContain('outbound-marker');
  });

  it('drops mail whose own Message-ID we generated, as ignored', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    await processInboundEmail(email({
      from: 'contact@customer.example',
      messageId: '<ticket-t1-c1@tickets.example.com>',
    }));

    expect(createTicketMock).not.toHaveBeenCalled();
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('ignored');
    expect(String(log[0]!.error)).toContain('own-message-id');
  });

  // The rule must not swallow the pipeline's whole purpose: a customer reply
  // carries OUR anchor in In-Reply-To/References and its OWN Message-ID.
  it('processes a customer reply that quotes our anchor in In-Reply-To', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-reply', internalNumber: 'T-2026-0015' });
    await processInboundEmail(email({
      from: 'contact@customer.example',
      messageId: '<CAF=abc@mail.example.com>',
      inReplyTo: '<ticket-t1@tickets.example.com>',
      references: ['<ticket-t1@tickets.example.com>'],
    }));

    const log = inboundOf();
    expect(log[0]!.parseStatus).not.toBe('ignored');
  });

  // Spec §8.5: a technician writing in FROM the partner's own support address
  // is a person, not a loop — which is why the rule is about the MESSAGE and
  // never about the sending domain.
  it('processes a technician writing from the partner identity address', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-tech', internalNumber: 'T-2026-0016' });
    await processInboundEmail(email({
      from: 'support@mail.acme.test', messageId: '<abc@mail.acme.test>',
    }));

    const log = inboundOf();
    expect(log[0]!.parseStatus).not.toBe('ignored');
  });

  it('does NOT drop normal mail when the sender domain differs from the inbound domain', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-normal', internalNumber: 'T-2026-0014' });

    // jane@customer.com — different domain, must flow to the created path.
    await processInboundEmail(email({ subject: 'real new issue' }));

    expect(createTicketMock).toHaveBeenCalledTimes(1);
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('created');
  });

  // TEST 4 — partner-active gate: a suspended/inactive partner causes a `skipped` log
  // with no ticket creation and no comment append.
  it('partner-active gate: suspended partner yields skipped log, no ticket, no comment', async () => {
    resolveMock.mockResolvedValue('p-suspended');
    state.selectRows['ticket_email_inbound'] = [];
    // Override the default active partners row — partner is suspended.
    state.selectRows['partners'] = [{ status: 'suspended' }];

    await processInboundEmail(email({ subject: 'Suspended partner test' }));

    // No ticket, no comment.
    expect(createTicketMock).not.toHaveBeenCalled();
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);

    // A single skipped row logged under the partner.
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('skipped');
    expect(log[0]!.partnerId).toBe('p-suspended');
    // The error note mentions the status.
    expect(String(log[0]!.error)).toContain('suspended');
  });

  // SENDER-AUTH GATE (R4): the From header is spoofable. Before trusting it for any
  // identity/state action — appending a PUBLIC comment, reopening a ticket, or
  // creating a ticket as a trusted portal user — the sender domain MUST be
  // authenticated (aligned SPF+DKIM, or DMARC pass). An UNVERIFIED sender is routed
  // to the existing quarantine/review path instead of auto-acting. Mail is never
  // hard-dropped.
  it('R4: unverified sender with a valid thread match is QUARANTINED, not appended/reopened', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = []; // no dup
    // A real, matchable resolved ticket exists — but the sender is unauthenticated.
    state.selectRows['tickets'] = [{
      id: 't-1', partnerId: 'p-1', orgId: 'o-1', status: 'resolved',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001'
    }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe' }];

    await processInboundEmail(email({
      inReplyTo: '<msg-1@tickets.example.com>',
      senderAuth: { spf: 'fail', dkim: 'none', dmarc: 'fail', verified: false }
    }));

    // NO public comment appended, NO reopen.
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);
    expect(changeStatusMock).not.toHaveBeenCalled();
    expect(createTicketMock).not.toHaveBeenCalled();

    expect(replyMock).not.toHaveBeenCalled();
    // Routed to quarantine for human review.
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('quarantined');
    expect(log[0]!.partnerId).toBe('p-1');
    expect(log[0]!.ticketId).toBeNull();
  });

  it('R4: unverified known portal-user sender is QUARANTINED, not created-as-trusted', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = []; // no thread/token match
    // Sender email DOES map to a portal user — but the From header is unauthenticated,
    // so it must NOT be trusted to stamp submittedBy / skip quarantine.
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];

    await processInboundEmail(email({
      subject: 'brand new issue',
      senderAuth: { spf: 'fail', dkim: 'fail', dmarc: 'fail', verified: false }
    }));

    expect(createTicketMock).not.toHaveBeenCalled();
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('quarantined');
    expect(log[0]!.partnerId).toBe('p-1');
    expect(log[0]!.ticketId).toBeNull();
  });

  it('R4: a missing senderAuth verdict is treated as NOT verified (quarantine)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];

    // No senderAuth field at all (provider omitted verdicts) -> fail closed.
    const e = email({ subject: 'no verdict' });
    delete (e as { senderAuth?: unknown }).senderAuth;
    await processInboundEmail(e);

    expect(createTicketMock).not.toHaveBeenCalled();
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('quarantined');
  });

  it('R4: dropUnverifiedSenders DROPS an unverified sender instead of quarantining (audit row only)', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [];
    loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null, dropUnverifiedSenders: true });

    await processInboundEmail(email({ senderAuth: { spf: 'fail', dkim: 'fail', dmarc: 'fail', verified: false } }));

    expect(createTicketMock).not.toHaveBeenCalled();
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('ignored');
    expect(log[0]!.ticketId).toBeNull();
  });

  it('R4: a VERIFIED sender still appends/reopens, and stamps authorName from the stored portal-user name', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [{
      id: 't-1', partnerId: 'p-1', orgId: 'o-1', status: 'resolved',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001'
    }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1', name: 'Jane Stored-Name' }];

    await processInboundEmail(email({
      // Spoofable display name in the header — must NOT win over the stored name.
      fromName: 'Spoofed Name',
      inReplyTo: '<msg-1@tickets.example.com>',
      // The receiving provider's own stamp: a verdict that names the sender
      // (senderAuthNamesSender), which the portal-login attribution needs.
      senderAuth: { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, authenticatedDomain: 'customer.com', source: 'provider-stamp' }
    }));

    const comments = state.inserts.filter((i) => i.table === 'ticket_comments').map((i) => i.values);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.isPublic).toBe(true);
    // authorName comes from the verified portal user's stored name, not the raw header.
    expect(comments[0]!.authorName).toBe('Jane Stored-Name');

    const ticketUpdates = state.updates.filter((u) => u.table === 'tickets');
    expect(changeStatusMock).toHaveBeenCalledWith('t-1', { status: 'open' }, {}, expect.objectContaining({ kind: 'system', source: 'inbound_email' }));
    expect(ticketUpdates.some((u) => 'status' in u.set)).toBe(false);

    const log = inboundOf();
    expect(log[0]!.parseStatus).toBe('matched');
    expect(log[0]!.ticketId).toBe('t-1');
  });
});

describe('processInboundEmail — Phase 5 sender-domain routing', () => {
  beforeEach(() => {
    // Verified sender, no dup, no thread/closed match, NOT a known portal user
    // -> falls through to the new domain/triage/quarantine precedence.
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [];
    resolveMock.mockResolvedValue('p-1');
    resolveOrgMock.mockReset();
    resolveRequesterMock.mockReset();
    loadPolicyMock.mockReset();
    // Safe defaults: no domain match, quarantine unknown senders.
    resolveOrgMock.mockResolvedValue(null);
    loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null, dropUnverifiedSenders: false });
  });

  it('routes a mapped domain (autoCreateContact true) -> ticket carries the CONTACT, never a portal login', async () => {
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: true });
    resolveRequesterMock.mockResolvedValue({ kind: 'contact', contactId: 'ct-auto' });
    createTicketMock.mockResolvedValue({ id: 't-d', internalNumber: 'T-2026-0099' });

    await processInboundEmail(email());

    expect(resolveRequesterMock).toHaveBeenCalledWith('o-9', 'jane@customer.com', 'Jane Doe');
    expect(createTicketMock).toHaveBeenCalledTimes(1);
    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.orgId).toBe('o-9');
    // #3258 W03: no password-less portal_users row is minted any more.
    expect(input.submittedBy ?? null).toBeNull();
    expect(input.requesterContactId).toBe('ct-auto');
    expect(inboundOf()[0]!.parseStatus).toBe('created');
    // W03: the mocked resolution carries no trust flags, so it is unverified.
    expect(input.requesterVerification).toBe('created_contact');
  });

  it.each([
    ['an existing requester-trusted contact', { kind: 'contact', contactId: 'ct-t', created: false, trustedOrigin: true }, 'matched_contact'],
    ['a contact this message created', { kind: 'contact', contactId: 'ct-n', created: true, trustedOrigin: false }, 'created_contact'],
    ['an existing unconfirmed email contact', { kind: 'contact', contactId: 'ct-e', created: false, trustedOrigin: false }, 'created_contact'],
    ['a shared mailbox', { kind: 'none', reason: 'shared-mailbox' }, 'none'],
  ])('W03: a mapped-domain ticket for %s is stamped %s', async (_n, resolved, expected) => {
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: true });
    resolveRequesterMock.mockResolvedValue(resolved);
    createTicketMock.mockResolvedValue({ id: 't-v', internalNumber: 'T-2026-0097' });
    await processInboundEmail(email());
    expect((createTicketMock.mock.calls[0]![0] as Record<string, unknown>).requesterVerification).toBe(expected);
  });

  it('a shared mailbox still creates the ticket, with NO contact link and the snapshot kept', async () => {
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: true });
    resolveRequesterMock.mockResolvedValue({ kind: 'none', reason: 'shared-mailbox' });
    createTicketMock.mockResolvedValue({ id: 't-amb', internalNumber: 'T-2026-0098' });

    await processInboundEmail(email());

    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.submittedBy ?? null).toBeNull();
    expect(input.requesterContactId ?? null).toBeNull();
    // The snapshot is what the notify worker mails and what threadMatcher
    // binds on — it must survive an unresolvable person.
    expect(input.submitterEmail).toBe('jane@customer.com');
    expect(input.submitterName).toBe('Jane Doe');
    expect(inboundOf()[0]!.parseStatus).toBe('created');
  });

  // ---- #3258 W03 review I1: WHY a ticket came in unattributed is recorded ----
  //
  // `ticket_email_inbound.error` already carries operator notes rather than
  // only exceptions ("lost message-id claim to ticket ..."). Before this, an
  // unresolvable requester was discarded at the call site: the audit row for a
  // shared mailbox and for a malformed From were byte-identical, so the one
  // question an operator asks ("why is this ticket attributed to nobody?") had
  // no answer anywhere in the system.

  it('records the shared-mailbox reason (with the address) on the created audit row', async () => {
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: true });
    resolveRequesterMock.mockResolvedValue({ kind: 'none', reason: 'shared-mailbox' });
    createTicketMock.mockResolvedValue({ id: 't-amb', internalNumber: 'T-2026-0098' });

    await processInboundEmail(email());

    const row = inboundOf()[0]!;
    expect(row.parseStatus).toBe('created');
    // The ADDRESS is what makes the note actionable — it is the thing the
    // operator has to go and de-duplicate in the contacts list.
    expect(row.error).toMatch(/requester not linked/i);
    expect(row.error).toContain('jane@customer.com');
    expect(row.error).toMatch(/share/i);
  });

  it('records the vanished reason distinctly from the shared-mailbox one', async () => {
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: true });
    resolveRequesterMock.mockResolvedValue({ kind: 'none', reason: 'vanished' });
    createTicketMock.mockResolvedValue({ id: 't-v', internalNumber: 'T-2026-0097' });

    await processInboundEmail(email());

    const row = inboundOf()[0]!;
    expect(row.parseStatus).toBe('created');
    expect(row.error).toMatch(/requester not linked/i);
    expect(row.error).not.toMatch(/share/i);
  });

  it('leaves the audit note empty when the requester DID resolve', async () => {
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: true });
    resolveRequesterMock.mockResolvedValue({ kind: 'contact', contactId: 'ct-ok' });
    createTicketMock.mockResolvedValue({ id: 't-ok', internalNumber: 'T-2026-0096' });

    await processInboundEmail(email());

    expect(inboundOf()[0]!.error ?? null).toBeNull();
  });

  it('routes a mapped domain (autoCreateContact false) -> creates ticket, NO contact onboarding', async () => {
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: false });
    createTicketMock.mockResolvedValue({ id: 't-d', internalNumber: 'T-2026-0099' });

    await processInboundEmail(email());

    expect(resolveRequesterMock).not.toHaveBeenCalled();
    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.orgId).toBe('o-9');
    expect(input.submittedBy ?? null).toBeNull();
    expect(inboundOf()[0]!.parseStatus).toBe('created');
  });

  it('falls back to the triage org when enabled and no domain matches (no contact onboarding)', async () => {
    state.selectRows['organizations'] = [{ id: 'o-triage' }];
    resolveOrgMock.mockResolvedValue(null);
    loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'triage', defaultTriageOrgId: 'o-triage', dropUnverifiedSenders: false });
    createTicketMock.mockResolvedValue({ id: 't-t', internalNumber: 'T-2026-0100' });

    await processInboundEmail(email());

    expect(resolveRequesterMock).not.toHaveBeenCalled();
    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.orgId).toBe('o-triage');
    expect(inboundOf()[0]!.parseStatus).toBe('created');
  });

  // ---- #3258 W03: the autoresponse truth table, now an EXPLICIT flag ----
  //
  // The one-time acknowledgement used to be gated on `submittedBy && !priorNumber`
  // — i.e. it read the REQUESTER as a proxy for "we accepted a known sender".
  // Repointing attribution at contacts breaks that proxy (a shared mailbox is an
  // accepted known sender with NO resolvable person), so the decision is now a
  // parameter computed at each call site. These cases pin the table that the old
  // proxy produced, so the repoint cannot silently start or stop acknowledging.

  it('fires the autoresponder for a mapped domain with autoCreateContact true', async () => {
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: true });
    resolveRequesterMock.mockResolvedValue({ kind: 'contact', contactId: 'ct-1' });
    createTicketMock.mockResolvedValue({ id: 't-d', internalNumber: 'T-2026-0099' });

    await processInboundEmail(email());

    expect(maybeSendAutoresponseMock).toHaveBeenCalledTimes(1);
  });

  it('STILL fires the autoresponder when the sender is a shared mailbox', async () => {
    // An unresolvable person is not an unaccepted sender: the domain is mapped
    // and the mail was accepted, so the customer gets their acknowledgement.
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: true });
    resolveRequesterMock.mockResolvedValue({ kind: 'none', reason: 'shared-mailbox' });
    createTicketMock.mockResolvedValue({ id: 't-amb', internalNumber: 'T-2026-0098' });

    await processInboundEmail(email());

    expect(maybeSendAutoresponseMock).toHaveBeenCalledTimes(1);
  });

  it('does NOT fire the autoresponder for a mapped domain with autoCreateContact false', async () => {
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: false });
    createTicketMock.mockResolvedValue({ id: 't-d', internalNumber: 'T-2026-0099' });

    await processInboundEmail(email());

    expect(resolveRequesterMock).not.toHaveBeenCalled();
    expect(maybeSendAutoresponseMock).not.toHaveBeenCalled();
  });

  it('does NOT fire the autoresponder on the triage-org path (the sender is unknown)', async () => {
    state.selectRows['organizations'] = [{ id: 'o-triage' }];
    resolveOrgMock.mockResolvedValue(null);
    loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'triage', defaultTriageOrgId: 'o-triage', dropUnverifiedSenders: false });
    createTicketMock.mockResolvedValue({ id: 't-t', internalNumber: 'T-2026-0100' });

    await processInboundEmail(email());

    expect(maybeSendAutoresponseMock).not.toHaveBeenCalled();
  });

  it('quarantines when nothing matches and mode is quarantine (default)', async () => {
    resolveOrgMock.mockResolvedValue(null);
    loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null, dropUnverifiedSenders: false });

    await processInboundEmail(email());

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('triage mode with NO triage org configured falls through to quarantine (never a no-org create)', async () => {
    resolveOrgMock.mockResolvedValue(null);
    loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'triage', defaultTriageOrgId: null, dropUnverifiedSenders: false });

    await processInboundEmail(email());

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it("'drop' mode silently ignores an unknown sender — no ticket, no quarantine (audit row only)", async () => {
    resolveOrgMock.mockResolvedValue(null);
    loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'drop', defaultTriageOrgId: null, dropUnverifiedSenders: false });

    await processInboundEmail(email());

    expect(createTicketMock).not.toHaveBeenCalled();
    const rows = inboundOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.parseStatus).toBe('ignored');
    expect(rows[0]!.ticketId).toBeNull();
  });

  it('does NOT reach domain routing for an unverified sender (existing DMARC gate wins)', async () => {
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: true });

    await processInboundEmail(email({ senderAuth: { spf: 'fail', dkim: 'fail', dmarc: 'fail', verified: false } }));

    expect(resolveOrgMock).not.toHaveBeenCalled();
    expect(createTicketMock).not.toHaveBeenCalled();
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('a known portal user WINS over a domain mapping (precedence #5 before #6)', async () => {
    // Both signals match: the sender is a known portal user in org o-known AND
    // their domain maps to a different org o-domain. The portal-user branch is
    // most-specific and must win — the domain resolver must not even be consulted.
    state.selectRows['portal_users'] = [{ id: 'pu-known', orgId: 'o-known' }];
    state.selectRows['organizations'] = [{ id: 'o-known' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-domain', autoCreateContact: true });
    createTicketMock.mockResolvedValue({ id: 't-k', internalNumber: 'T-2026-0101' });

    await processInboundEmail(email());

    expect(resolveOrgMock).not.toHaveBeenCalled();
    expect(resolveRequesterMock).not.toHaveBeenCalled();
    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.orgId).toBe('o-known');
    expect(input.submittedBy).toBe('pu-known');
    // The contact link is DERIVED by createTicket from portal_users.contact_id
    // — the inbound path must not guess a second person for a known login.
    expect(input.requesterContactId ?? null).toBeNull();
  });
});


// #3597 — the 'Enable email-to-ticket' switch was persisted and rendered but never
// read by this pipeline, so turning the feature OFF did nothing. These assert the
// gate is real, that it beats every downstream branch, and that it does not fire on
// its own default (which must stay permissive so an upgrade can't stop ingestion).
describe('processInboundEmail — inbound enabled master switch (#3597)', () => {
  const disabled = {
    enabled: false,
    unknownSenderMode: 'quarantine' as const,
    defaultTriageOrgId: null,
    dropUnverifiedSenders: false,
  };

  beforeEach(() => {
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [];
    resolveMock.mockResolvedValue('p-1');
    resolveOrgMock.mockResolvedValue(null);
  });

  it('ignores mail for a partner with inbound disabled — no ticket, no quarantine row', async () => {
    loadPolicyMock.mockResolvedValue(disabled);

    await processInboundEmail(email());

    expect(createTicketMock).not.toHaveBeenCalled();
    const rows = inboundOf();
    expect(rows).toHaveLength(1);
    // 'ignored', not 'quarantined'/'failed' — those two are REVIEW_STATUSES, and a
    // partner who switched the feature off must not accumulate a review queue.
    expect(rows[0]!.parseStatus).toBe('ignored');
    expect(rows[0]!.partnerId).toBe('p-1');
    expect(rows[0]!.ticketId).toBeNull();
    expect(rows[0]!.error).toBe('inbound disabled for partner');
  });

  it('beats a live thread match — a disabled partner gets no comment append or reopen', async () => {
    loadPolicyMock.mockResolvedValue(disabled);
    // A ticket the message would otherwise match (and reopen, since it's resolved).
    state.selectRows['tickets'] = [{
      id: 't-live', partnerId: 'p-1', orgId: 'o-1', status: 'resolved',
      emailThreadKey: 'k', internalNumber: 'T-2026-0001',
    }];

    await processInboundEmail(email());

    expect(state.updates).toHaveLength(0);
    expect(inboundOf()[0]!.parseStatus).toBe('ignored');
  });

  it('suppresses the autoresponder — nothing downstream of the gate runs', async () => {
    loadPolicyMock.mockResolvedValue(disabled);
    state.selectRows['organizations'] = [{ id: 'o-9' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-9', autoCreateContact: true });

    await processInboundEmail(email());

    expect(maybeSendAutoresponseMock).not.toHaveBeenCalled();
    expect(resolveRequesterMock).not.toHaveBeenCalled();
    expect(resolveOrgMock).not.toHaveBeenCalled();
  });

  it('gates the M365 poll path too (the flag is per-partner, not per-transport)', async () => {
    const mailboxGeneration = {
      provider: 'm365' as const,
      connectionId: '44444444-4444-4444-8444-444444444444',
      partnerId: '22222222-2222-4222-8222-222222222222',
      tenantId: '11111111-1111-4111-8111-111111111111',
      consentAttemptId: '66666666-6666-4666-8666-666666666666',
    };
    state.selectRows['ticket_mailbox_connections'] = [{ id: mailboxGeneration.connectionId }];
    loadPolicyMock.mockResolvedValue(disabled);

    await processInboundEmail(
      email({ provider: 'm365' as const, resolvedPartnerId: mailboxGeneration.partnerId }),
      mailboxGeneration,
    );

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(inboundOf()).toEqual([expect.objectContaining({
      partnerId: mailboxGeneration.partnerId,
      parseStatus: 'ignored',
    })]);
  });

  it('does not fire for an enabled partner (the gate is not the whole pipeline)', async () => {
    loadPolicyMock.mockResolvedValue({ ...disabled, enabled: true });

    await processInboundEmail(email());

    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });
});

// ---------------------------------------------------------------------------
// Security review 2026-08-16 §1.3 — cross-org ticket comment injection via the
// enumerable subject token.
//
// The subject-token path used to key on partnerId + status + internalNumber ONLY.
// Ticket numbers are sequential, so anyone whose mail passes SPF/DKIM/DMARC (which
// only proves they own THEIR OWN domain) could email the MSP's support address with
// `Re: [T-2026-0123]` and get a PUBLIC comment appended to another customer org's
// ticket — reopening it if it was resolved. The thread-key path is unguessable and
// is deliberately left unbound.
// ---------------------------------------------------------------------------
describe('subject-token matches are bound to the sender (§1.3)', () => {
  const VICTIM_TOKEN = 'T-2026-0123';

  function victimTicket(overrides: Record<string, unknown> = {}) {
    return {
      id: 't-victim',
      partnerId: 'p-1',
      orgId: 'org-b',
      status: 'resolved',
      emailThreadKey: '<anchor-b@tickets.example.com>',
      internalNumber: VICTIM_TOKEN,
      submittedBy: 'pu-victim',
      requesterContactId: 'ct-victim',
      submitterEmail: 'victim@customer-b.example',
      ...overrides,
    };
  }

  function comments() {
    return state.inserts.filter((i) => i.table === 'ticket_comments').map((i) => i.values);
  }

  function reopened() {
    // #6689: the reopen goes through changeTicketStatus, never a raw UPDATE.
    return changeStatusMock.mock.calls.filter((c) => (c[1] as { status?: string } | undefined)?.status === 'open');
  }

  beforeEach(() => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = []; // no duplicate suppression
    state.selectRows['tickets'] = [victimTicket()];
    state.selectRows['portal_users'] = [];
    state.selectRows['organizations'] = [{ id: 'org-a' }, { id: 'org-b' }];
  });

  it('EXPLOIT: an unaffiliated sender guessing the token gets NO comment and NO reopen', async () => {
    // Attacker owns evil.example, so SPF/DKIM/DMARC pass. They know only the number.
    await processInboundEmail(email({
      from: 'attacker@evil.example',
      fromName: 'Totally Legit',
      subject: `Re: [${VICTIM_TOKEN}] please wire the funds`,
    }));

    expect(comments()).toHaveLength(0);
    expect(reopened()).toHaveLength(0);
    expect(emitMock).not.toHaveBeenCalled();
    expect(announceCustomerCommentMock).not.toHaveBeenCalled();
    // No new ticket carrying the victim's org either.
    expect(createTicketMock).not.toHaveBeenCalled();

    // The fallthrough is indistinguishable from a message that carried no token:
    // quarantined, with no ticket id that would confirm T-2026-0123 exists.
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('quarantined');
    expect(log[0]!.ticketId ?? null).toBeNull();
  });

  it('EXPLOIT: a portal user of a DIFFERENT org under the same partner cannot reach the ticket', async () => {
    // The sharpest case: a genuine customer of the same MSP, just not of org-b.
    state.selectRows['portal_users'] = [{ id: 'pu-a', orgId: 'org-a' }];
    createTicketMock.mockResolvedValue({ id: 't-own-org', internalNumber: 'T-2026-0500' });

    await processInboundEmail(email({
      from: 'neighbour@customer-a.example',
      subject: `Re: [${VICTIM_TOKEN}] status?`,
    }));

    expect(comments()).toHaveLength(0);
    expect(reopened()).toHaveLength(0);
    // Falls through to the normal known-sender path: a fresh ticket in THEIR OWN org.
    expect(createTicketMock).toHaveBeenCalledTimes(1);
    expect((createTicketMock.mock.calls[0]![0] as Record<string, unknown>).orgId).toBe('org-a');
    expect(inboundOf()[0]!.ticketId).toBe('t-own-org');
  });

  it('EXPLOIT: the CLOSED-ticket token path is bound too (no linked ticket in the victim org)', async () => {
    state.selectRows['tickets'] = [victimTicket({ id: 't-closed-victim', status: 'closed' })];

    await processInboundEmail(email({
      from: 'attacker@evil.example',
      subject: `Re: [${VICTIM_TOKEN}] reopening this`,
    }));

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(comments()).toHaveLength(0);
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('ALLOWED: the ticket requester replying by token still matches (comment + reopen)', async () => {
    state.selectRows['portal_users'] = [{ id: 'pu-b', orgId: 'org-b', contactId: null }];
    await processInboundEmail(email({
      from: 'Victim@Customer-B.example', // case-insensitive match on submitter_email
      subject: `Re: [${VICTIM_TOKEN}] any update?`,
    }));

    expect(comments()).toHaveLength(1);
    expect(comments()[0]!.isPublic).toBe(true);
    expect(reopened()).toHaveLength(1);
    expect(inboundOf()[0]!.parseStatus).toBe('matched');
    expect(inboundOf()[0]!.ticketId).toBe('t-victim');
    expect(state.locks).toContainEqual({ table: 'tickets', mode: 'update' });
  });

  it('DENIED: a preserved submitter-email snapshot is not authority after the ticket moves orgs', async () => {
    state.selectRows['portal_users'] = [{ id: 'pu-source', orgId: 'org-a', contactId: null }];
    createTicketMock.mockResolvedValue({ id: 't-source-fallback', internalNumber: 'T-2026-0503' });

    await processInboundEmail(email({
      from: 'Victim@Customer-B.example',
      subject: `Re: [${VICTIM_TOKEN}] stale moved-ticket identity`,
    }));

    expect(comments()).toHaveLength(0);
    expect(reopened()).toHaveLength(0);
    expect(createTicketMock).toHaveBeenCalledTimes(1);
    expect((createTicketMock.mock.calls[0]![0] as Record<string, unknown>).orgId).toBe('org-a');
  });

  // #11541: the sender lookup is case-insensitive, so an address can match two
  // logins. Neither is chosen: the requester's own login is not used to bind
  // the reply when a case-only twin also matches.
  it('DENIED: a sender matching several portal logins binds no ticket (#11541)', async () => {
    state.selectRows['tickets'] = [victimTicket({
      submitterEmail: null,
      submittedBy: null,
      requesterContactId: 'ct-requester',
    })];
    state.selectRows['portal_users'] = [
      { id: 'pu-requester-login', orgId: 'org-b', contactId: 'ct-requester' },
      { id: 'pu-case-twin', orgId: 'org-b', contactId: null },
    ];

    await processInboundEmail(email({
      from: 'requester@customer-b.example',
      subject: `Re: [${VICTIM_TOKEN}] still waiting`,
    }));

    expect(comments()).toHaveLength(0);
    expect(reopened()).toHaveLength(0);
    expect(inboundOf()[0]!.ticketId ?? null).toBeNull();
  });

  it('DENIED: a legacy contact-only ticket cannot be claimed without a current portal identity', async () => {
    state.selectRows['tickets'] = [victimTicket({ submitterEmail: null, submittedBy: null, requesterContactId: 'legacy-contact' })];

    await processInboundEmail(email({
      from: 'legacy-contact@customer-b.example',
      subject: `Re: [${VICTIM_TOKEN}] legacy contact`,
    }));

    expect(comments()).toHaveLength(0);
    expect(reopened()).toHaveLength(0);
  });

  it('DENIED: a different portal user in the ticket org cannot claim an enumerable token', async () => {
    state.selectRows['tickets'] = [victimTicket({ submitterEmail: null })];
    state.selectRows['portal_users'] = [{ id: 'pu-b2', orgId: 'org-b', contactId: 'ct-colleague' }];
    createTicketMock.mockResolvedValue({ id: 't-colleague', internalNumber: 'T-2026-0501' });

    await processInboundEmail(email({
      from: 'colleague@customer-b.example',
      subject: `Re: [${VICTIM_TOKEN}] adding myself`,
    }));

    expect(comments()).toHaveLength(0);
    expect(reopened()).toHaveLength(0);
    expect(createTicketMock).toHaveBeenCalledTimes(1);
    expect((createTicketMock.mock.calls[0]![0] as Record<string, unknown>).orgId).toBe('org-b');
    expect(inboundOf()[0]!.ticketId).toBe('t-colleague');
  });

  it('DENIED: a mapped-domain sender in the ticket org cannot claim an enumerable token', async () => {
    state.selectRows['tickets'] = [victimTicket({ submitterEmail: null, submittedBy: null })];
    resolveOrgMock.mockResolvedValue({ orgId: 'org-b', autoCreateContact: false });
    createTicketMock.mockResolvedValue({ id: 't-domain-sender', internalNumber: 'T-2026-0502' });

    await processInboundEmail(email({
      from: 'newperson@customer-b.example',
      subject: `Re: [${VICTIM_TOKEN}] hello`,
    }));

    expect(comments()).toHaveLength(0);
    expect(reopened()).toHaveLength(0);
    expect(createTicketMock).toHaveBeenCalledTimes(1);
    expect((createTicketMock.mock.calls[0]![0] as Record<string, unknown>).orgId).toBe('org-b');
    expect(inboundOf()[0]!.ticketId).toBe('t-domain-sender');
  });

  it('ALLOWED: the exact requester contact may match by enumerable token through its portal login', async () => {
    state.selectRows['tickets'] = [victimTicket({
      submitterEmail: null,
      submittedBy: null,
      requesterContactId: 'ct-requester',
    })];
    state.selectRows['portal_users'] = [{
      id: 'pu-requester-login',
      orgId: 'org-b',
      contactId: 'ct-requester',
    }];

    await processInboundEmail(email({
      from: 'requester-new-address@customer-b.example',
      subject: `Re: [${VICTIM_TOKEN}] still waiting`,
    }));

    expect(comments()).toHaveLength(1);
    expect(comments()[0]!.portalUserId).toBe('pu-requester-login');
    expect(reopened()).toHaveLength(1);
    expect(inboundOf()[0]!.parseStatus).toBe('matched');
  });

  it.each([
    { fromAddress: 'colleague@somewhere.example', raw: {} },
    { fromAddress: 'victim@customer-b.example', raw: { Cc: 'Colleague <colleague@somewhere.example>' } },
  ])('ALLOWED: a known participant can reply-all using the unguessable thread key (%j)', async (prior) => {
    state.selectRows['ticket_email_inbound_participants'] = [prior];
    await processInboundEmail(email({
      from: 'colleague@somewhere.example',
      subject: 'no token here at all',
      inReplyTo: '<anchor-b@tickets.example.com>',
    }));

    expect(comments()).toHaveLength(1);
    expect(reopened()).toHaveLength(1);
    expect(inboundOf()[0]!.parseStatus).toBe('matched');
    expect(inboundOf()[0]!.ticketId).toBe('t-victim');
  });

  // Rows written before inbound mail was attributed to the From address
  // recorded the envelope sender as fromAddress; raw.from is the From header.
  // Such a row (recorded address != its From header) only admits senders whose
  // domain maps to the ticket's organization.
  const envelopeRow = (raw: Record<string, unknown>) => ({ fromAddress: 'bounces+7@esp.example', raw: { sender: 'bounces+7@esp.example', ...raw } });

  it('accepts a same-organization participant named by the From header of an earlier Mailgun row', async () => {
    state.selectRows['ticket_email_inbound_participants'] = [envelopeRow({ from: 'Colleague <colleague@customer-b.example>' })];
    resolveOrgMock.mockResolvedValue({ orgId: 'org-b', autoCreateContact: false });
    await processInboundEmail(email({
      from: 'colleague@customer-b.example',
      subject: 'no token here at all',
      inReplyTo: '<anchor-b@tickets.example.com>',
    }));

    expect(comments()).toHaveLength(1);
    expect(inboundOf()[0]!.parseStatus).toBe('matched');
  });

  it('refuses an outside-domain participant named by the From header of an earlier Mailgun row', async () => {
    state.selectRows['ticket_email_inbound_participants'] = [envelopeRow({ from: 'Outside <someone@outside.example>' })];
    await processInboundEmail(email({
      from: 'someone@outside.example',
      subject: 'no token here at all',
      inReplyTo: '<anchor-b@tickets.example.com>',
    }));

    expect(comments()).toHaveLength(0);
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('refuses an outside-domain Cc participant of an earlier envelope-attributed Mailgun row', async () => {
    state.selectRows['ticket_email_inbound_participants'] = [
      { fromAddress: 'victim@customer-b.example', raw: { sender: 'victim@customer-b.example', from: 'someone@outside.example', Cc: 'helper@outside.example' } },
    ];
    await processInboundEmail(email({
      from: 'helper@outside.example',
      subject: 'no token here at all',
      inReplyTo: '<anchor-b@tickets.example.com>',
    }));

    expect(comments()).toHaveLength(0);
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('still accepts a Cc participant of a Mailgun row attributed to its From header', async () => {
    state.selectRows['ticket_email_inbound_participants'] = [
      { fromAddress: 'victim@customer-b.example', raw: { sender: 'victim@customer-b.example', from: 'Victim <victim@customer-b.example>', Cc: 'helper@outside.example' } },
    ];
    await processInboundEmail(email({
      from: 'helper@outside.example',
      subject: 'no token here at all',
      inReplyTo: '<anchor-b@tickets.example.com>',
    }));

    expect(comments()).toHaveLength(1);
    expect(inboundOf()[0]!.parseStatus).toBe('matched');
  });

  it('does not accept a participant from an earlier row whose From header holds several addresses', async () => {
    state.selectRows['ticket_email_inbound_participants'] = [
      { fromAddress: 'bounces+7@esp.example', raw: { from: 'a@else.example, colleague@somewhere.example' } },
    ];
    await processInboundEmail(email({
      from: 'colleague@somewhere.example',
      subject: 'no token here at all',
      inReplyTo: '<anchor-b@tickets.example.com>',
    }));

    expect(comments()).toHaveLength(0);
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('rejects an unbound sender even when they possess the thread key', async () => {
    state.selectRows['ticket_email_inbound_participants'] = [{ fromAddress: 'known@somewhere.example', raw: {} }];
    await processInboundEmail(email({
      from: 'stranger@somewhere.example',
      subject: 'no token here at all',
      inReplyTo: '<anchor-b@tickets.example.com>',
    }));

    expect(comments()).toHaveLength(0);
    expect(reopened()).toHaveLength(0);
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
    expect(inboundOf()[0]!.ticketId).toBeNull();
  });
});


describe('processInboundEmail — cross-channel claim ledger (spec §4)', () => {
  beforeEach(() => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['organizations'] = [{ id: 'o-dom' }];
  });

  it('short-circuits a message the add-in already claimed: no ticket, no comment, matched audit row', async () => {
    findLinkByMessageIdMock.mockResolvedValue({
      id: 'link-1',
      ticketId: 't-addin',
      orgId: 'o-1',
      partnerId: 'p-1',
      messageId: '<msg-1@customer.com>',
      commentId: null,
      origin: 'addin_create',
      visibility: 'public',
      linkedBy: 'u-tech'
    });

    await processInboundEmail(email());

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(claimMessageLinkMock).not.toHaveBeenCalled();
    expect(inboundOf('ticket_comments')).toHaveLength(0);
    const rows = inboundOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.parseStatus).toBe('matched');
    expect(rows[0]!.ticketId).toBe('t-addin');
    expect(String(rows[0]!.error)).toContain('addin_create');
  });

  // Strix r4810246399: the fast path runs before the sender gate, so its row
  // records the verdict the gate would have reached. The AI reply release gate
  // trusts a row only when it says the sender authenticated.
  it('the claimed-message fast path records an unauthenticated sender as not verified', async () => {
    findLinkByMessageIdMock.mockResolvedValue({
      id: 'link-1', ticketId: 't-addin', orgId: 'o-1', partnerId: 'p-1', messageId: '<msg-1@customer.com>',
      commentId: null, origin: 'addin_create', visibility: 'public', linkedBy: 'u-tech'
    });
    await processInboundEmail(email({ senderAuth: { spf: 'fail', dkim: 'fail', dmarc: 'fail', verified: false } }));
    const rows = inboundOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.parseStatus).toBe('matched');
    expect(rows[0]!.senderVerified).toBe(false);
  });

  it('the claimed-message fast path records an authenticated sender as verified, and a verdict for another domain as not', async () => {
    findLinkByMessageIdMock.mockResolvedValue({
      id: 'link-1', ticketId: 't-addin', orgId: 'o-1', partnerId: 'p-1', messageId: '<msg-1@customer.com>',
      commentId: null, origin: 'addin_create', visibility: 'public', linkedBy: 'u-tech'
    });
    await processInboundEmail(email());
    await processInboundEmail(email({
      providerMessageId: 'other-domain-1',
      senderAuth: { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, authenticatedDomain: 'elsewhere.example' }
    }));
    expect(inboundOf().map((r) => r.senderVerified)).toEqual([true, false]);
  });

  // #4176 W07 + W05 (#12388): `sender_verified` is the AI reply release gate's
  // "the newest inbound came from the requester" evidence, so it records W05's
  // `verdictNamesSender`, not the bare R4 verdict. A verified verdict whose
  // provenance does not name the sender (it proves where the mail came from,
  // not who sent it) records false, so the AI reply holds.
  const NOT_NAMING_VERDICTS = [
    ['exchange-internal', { spf: 'none', dkim: 'none', dmarc: 'none', source: 'exchange-internal' as const }],
    ['mailbox-domain-stamp', { spf: 'pass', dkim: 'pass', dmarc: 'pass', source: 'mailbox-domain-stamp' as const }],
    ['no provenance', { spf: 'pass', dkim: 'pass', dmarc: 'pass' }],
  ] as const;
  const NAMING_SOURCES = ['provider-stamp', 'exchange-online', 'trusted-arc-sealer'] as const;
  const claimedLink = {
    id: 'link-1', ticketId: 't-addin', orgId: 'o-1', partnerId: 'p-1', messageId: '<msg-1@customer.com>',
    commentId: null, origin: 'addin_create', visibility: 'public', linkedBy: 'u-tech'
  };

  it.each(NOT_NAMING_VERDICTS)('logInbound records a verified %s verdict as not verified', async (_label, verdict) => {
    findLinkByMessageIdMock.mockResolvedValue(claimedLink);
    await processInboundEmail(email({ senderAuth: { ...verdict, verified: true, authenticatedDomain: 'customer.com' } }));
    const rows = inboundOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.parseStatus).toBe('matched');
    expect(rows[0]!.senderVerified).toBe(false);
  });

  it.each(NAMING_SOURCES)('logInbound records a verified %s verdict as verified', async (source) => {
    findLinkByMessageIdMock.mockResolvedValue(claimedLink);
    await processInboundEmail(email({
      senderAuth: { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, authenticatedDomain: 'customer.com', source }
    }));
    const rows = inboundOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.senderVerified).toBe(true);
  });

  it.each(NOT_NAMING_VERDICTS)('the durable failed row records a verified %s verdict as not verified', async (_label, verdict) => {
    resolveMock.mockResolvedValue('p-1');
    findLinkByMessageIdMock.mockRejectedValue(new Error('ledger read failed'));
    await expect(processInboundEmail(email({ senderAuth: { ...verdict, verified: true, authenticatedDomain: 'customer.com' } })))
      .rejects.toBeInstanceOf(InboundEmailProcessingRecorded);
    const failedRows = inboundOf().filter((r) => r.parseStatus === 'failed');
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]!.senderVerified).toBe(false);
  });

  it.each(NAMING_SOURCES)('the durable failed row records a verified %s verdict as verified', async (source) => {
    resolveMock.mockResolvedValue('p-1');
    findLinkByMessageIdMock.mockRejectedValue(new Error('ledger read failed'));
    await expect(processInboundEmail(email({
      senderAuth: { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, authenticatedDomain: 'customer.com', source }
    }))).rejects.toBeInstanceOf(InboundEmailProcessingRecorded);
    const failedRows = inboundOf().filter((r) => r.parseStatus === 'failed');
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]!.senderVerified).toBe(true);
  });

  it('does not consult the ledger when the message carries no Message-ID', async () => {
    await processInboundEmail(email({ messageId: undefined }));
    expect(findLinkByMessageIdMock).not.toHaveBeenCalled();
  });

  it('reports (never swallows) a lost claim on the create path', async () => {
    resolveOrgMock.mockResolvedValue({ orgId: 'o-dom', autoCreateContact: false });
    claimMessageLinkMock.mockResolvedValue({
      created: false,
      existing: { id: 'link-9', ticketId: 't-winner', orgId: 'o-dom', partnerId: 'p-1' }
    });

    await processInboundEmail(email());

    expect(captureMessageMock).toHaveBeenCalledWith(
      expect.stringContaining('lost the message-id claim race'),
      expect.objectContaining({ eventCode: 'inbound_email_claim_race_lost' })
    );
    // Both ticket ids are asserted on the audit row below (rows[0].error), which
    // is the record that actually persists; the `extra` bag they used to be
    // checked in never left the process.
    const rows = inboundOf();
    expect(rows[0]!.parseStatus).toBe('created');
    expect(String(rows[0]!.error)).toContain('t-winner');
  });
});

// ---------------------------------------------------------------------------
// #6688 — M365 attachments prepared by the worker (bytes already in storage)
// land as ATTACHED ticket_attachments rows; skipped ones become a one-line note.
// ---------------------------------------------------------------------------
describe('processInboundEmail — inbound attachments (#6688)', () => {
  const storedPdf = {
    filename: 'report.pdf',
    contentType: 'application/pdf',
    size: 12,
    stored: {
      attachmentId: 'att-1', contentType: 'application/pdf', byteSize: 12, sha256: 'c'.repeat(64),
      storageBackend: 's3' as const, storageKey: 'ticket-attachments/att-1', data: null,
    },
  };
  const skippedEml = { filename: 'orig.eml', contentType: 'message/rfc822', size: 99, skipReason: 'unsupported_type' as const };

  function knownSenderCreate() {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1', name: 'Jane Stored' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-created', internalNumber: 'T-2026-0010' });
  }

  it('create path: persists the stored file on an email-authored comment of the NEW ticket, without a second event', async () => {
    knownSenderCreate();
    const n = email({ attachments: [{ ...storedPdf }] });

    await processInboundEmail(n);

    const comments = state.inserts.filter((i) => i.table === 'ticket_comments').map((i) => i.values);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ ticketId: 't-created', authorType: 'email', channel: 'email', authorRole: 'requester', isPublic: true, portalUserId: 'pu-1' });

    const rows = state.inserts.filter((i) => i.table === 'ticket_attachments').map((i) => i.values as unknown);
    expect(rows).toEqual([[expect.objectContaining({
      id: 'att-1', ticketId: 't-created', orgId: 'o-1', commentId: 'c-1', originalFilename: 'report.pdf',
    })]]);
    expect(n.attachments[0]!.persisted).toBe(true);
    expect(replyMock).not.toHaveBeenCalled();
    // ticket.created already notifies; the attachment carrier comment must not add a ticket.commented.
    expect(emitMock).not.toHaveBeenCalled();
    expect(announceCustomerCommentMock).not.toHaveBeenCalled();
  });

  it('create path: a skipped attachment is recorded as a one-line note on the description, no carrier comment', async () => {
    knownSenderCreate();

    await processInboundEmail(email({ attachments: [skippedEml] }));

    const input = createTicketMock.mock.calls[0]![0] as { description: string };
    expect(input.description.startsWith('It is broken.')).toBe(true);
    expect(input.description).toContain('orig.eml (file type not supported)');
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);
    expect(state.inserts.filter((i) => i.table === 'ticket_attachments')).toHaveLength(0);
  });

  it('reply path: attaches stored files to the inbound comment and appends the skip note to it', async () => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [{
      id: 't-1', partnerId: 'p-1', orgId: 'o-1', status: 'open',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001'
    }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];

    await processInboundEmail(email({
      inReplyTo: '<msg-1@tickets.example.com>',
      attachments: [{ ...storedPdf }, skippedEml],
    }));

    const comments = state.inserts.filter((i) => i.table === 'ticket_comments').map((i) => i.values);
    expect(comments).toHaveLength(1);
    expect(String(comments[0]!.content).startsWith('It is broken.')).toBe(true);
    expect(comments[0]!.content).toContain('orig.eml (file type not supported)');

    const rows = state.inserts.filter((i) => i.table === 'ticket_attachments').map((i) => i.values as unknown);
    expect(rows).toEqual([[expect.objectContaining({ id: 'att-1', ticketId: 't-1', orgId: 'o-1', commentId: 'c-1' })]]);
    expect(inboundOf()[0]!.parseStatus).toBe('matched');
  });

  it('an email with no attachments writes no attachment rows and leaves the description untouched', async () => {
    knownSenderCreate();
    await processInboundEmail(email());
    expect((createTicketMock.mock.calls[0]![0] as { description: string }).description).toBe('It is broken.');
    expect(state.inserts.filter((i) => i.table === 'ticket_attachments')).toHaveLength(0);
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(0);
  });
});

describe('staff-forward intake', () => {
  // Staff-forward routing runs only for connected Gmail mailboxes.
  const gmail = (o: Partial<NormalizedInboundEmail> = {}) => email({ provider: 'gmail', resolvedPartnerId: 'p-1', ...o });
  // Mailbox providers (gmail, m365) are processed only under their mailbox
  // generation; the native Mailgun address takes none.
  const ingest = (n: NormalizedInboundEmail) => processInboundEmail(n, n.provider === 'gmail' || n.provider === 'm365'
    ? {
      provider: n.provider,
      connectionId: '44444444-4444-4444-8444-444444444444',
      partnerId: 'p-1',
      tenantId: n.provider === 'm365' ? '11111111-1111-4111-8111-111111111111' : null,
      consentAttemptId: '66666666-6666-4666-8666-666666666666',
    }
    : undefined);
  const forwardBody = [
    'Can you look at this?',
    '',
    '---------- Forwarded message ---------',
    'From: Jane Client <jane@client.example>',
    'Date: Sun, Sep 20, 2026 at 1:00 PM',
    'Subject: Printer down',
    '',
    'Our printer stopped working.',
  ].join('\n');

  beforeEach(() => {
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [];
    state.selectRows['ticket_mailbox_connections'] = [{ id: '44444444-4444-4444-8444-444444444444' }];
    // The outer sender is partner-level staff of this partner with access to
    // every org. The users/partner_users join is served from the 'users' key.
    state.selectRows['users'] = [{ orgAccess: 'all', orgIds: null }];
    resolveMock.mockResolvedValue('p-1');
    resolveRequesterMock.mockReset();
    loadPolicyMock.mockResolvedValue({
      enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null,
      dropUnverifiedSenders: false, staffForwardRouting: true,
    });
  });

  it('routes a staff forward by the ORIGINAL sender domain, with no autoresponse and no contact', async () => {
    state.selectRows['organizations'] = [{ id: 'o-client' }];
    resolveOrgMock.mockImplementation(async (addr: string) =>
      addr.endsWith('@client.example') ? { orgId: 'o-client', autoCreateContact: true } : { orgId: 'o-msp', autoCreateContact: true });

    await ingest(gmail({ from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody }));

    expect(createTicketMock).toHaveBeenCalledTimes(1);
    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.orgId).toBe('o-client');
    expect(input.requesterContactId ?? null).toBeNull();
    expect(resolveRequesterMock).not.toHaveBeenCalled();
    expect(maybeSendAutoresponseMock).not.toHaveBeenCalled();
    expect(String(inboundOf()[0]!.error ?? inboundOf()[0]!.note ?? JSON.stringify(inboundOf()[0]))).toContain('staff-forward');
  });

  it('does not scan HTML-only mail: an HTML-only staff forward routes normally by sender', async () => {
    state.selectRows['organizations'] = [{ id: 'o-msp' }];
    resolveOrgMock.mockImplementation(async (addr: string) =>
      addr.endsWith('@client.example') ? { orgId: 'o-client', autoCreateContact: false } : { orgId: 'o-msp', autoCreateContact: false });
    const html = forwardBody.split('\n').map((l) => `<div>${l.replace(/</g, '&lt;').replace(/>/g, '&gt;') || '<br>'}</div>`).join('');

    // A normalized message with no text and no forwardScanText (the provider
    // normalizers' HTML-only shapes are covered in their own suites).
    await ingest(gmail({ from: 'tech@msp.example', text: '', html }));
    // Gmail/Graph shape, or an older producer: text present, no forwardScanText.
    await ingest(gmail({ from: 'tech@msp.example', text: forwardBody, html, providerMessageId: 'pm-2', messageId: '<pm-2@msp.example>' }));

    expect(createTicketMock).toHaveBeenCalledTimes(2);
    for (const call of createTicketMock.mock.calls) {
      expect((call[0] as Record<string, unknown>).orgId).toBe('o-msp');
    }
    expect(resolveOrgMock).not.toHaveBeenCalledWith('jane@client.example', expect.anything());
  });

  it('routes by the original sender even when the staff forwarder has a portal login', async () => {
    state.selectRows['portal_users'] = [{ id: 'pu-staff', orgId: 'o-msp' }];
    state.selectRows['organizations'] = [{ id: 'o-client' }];
    resolveOrgMock.mockImplementation(async (addr: string) =>
      addr.endsWith('@client.example') ? { orgId: 'o-client', autoCreateContact: true } : null);

    await ingest(gmail({ from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody }));

    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.orgId).toBe('o-client');
    expect(input.submittedBy ?? null).toBeNull();
    expect(maybeSendAutoresponseMock).not.toHaveBeenCalled();
  });

  it('ignores a forwarded block when the outer sender is not partner staff (ordinary routing)', async () => {
    state.selectRows['users'] = [];
    state.selectRows['organizations'] = [{ id: 'o-other' }];
    resolveOrgMock.mockImplementation(async (addr: string) =>
      addr.endsWith('@client.example') ? { orgId: 'o-client', autoCreateContact: false } : { orgId: 'o-other', autoCreateContact: false });

    await ingest(gmail({ from: 'someone@other.example', text: forwardBody, forwardScanText: forwardBody }));

    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.orgId).toBe('o-other');
  });

  it('is disabled when the partner has not turned staffForwardRouting on (default)', async () => {
    loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null, dropUnverifiedSenders: false, staffForwardRouting: false });
    state.selectRows['organizations'] = [{ id: 'o-msp' }];
    resolveOrgMock.mockImplementation(async (addr: string) =>
      addr.endsWith('@client.example') ? { orgId: 'o-client', autoCreateContact: false } : { orgId: 'o-msp', autoCreateContact: false });

    await ingest(gmail({ from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody }));

    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.orgId).toBe('o-msp');
  });

  it('does not reroute a forward whose original sender is on the forwarder\'s own domain', async () => {
    state.selectRows['organizations'] = [{ id: 'o-msp' }];
    resolveOrgMock.mockResolvedValue({ orgId: 'o-msp', autoCreateContact: false });
    const internal = forwardBody.replace('jane@client.example', 'colleague@msp.example');

    await ingest(gmail({ from: 'tech@msp.example', text: internal, forwardScanText: internal }));

    expect(resolveOrgMock).not.toHaveBeenCalledWith('colleague@msp.example', expect.anything());
    expect(String(inboundOf()[0]!.error ?? '')).not.toContain('staff-forward');
  });

  it('gives no forward routing to a sender who is not active partner-level staff of THIS partner', async () => {
    // A customer-org user, a disabled user, or a user of another partner: the
    // staff query returns nothing (its predicates are proven in the integration suite).
    state.selectRows['users'] = [];
    state.selectRows['organizations'] = [{ id: 'o-msp' }];
    resolveOrgMock.mockImplementation(async (addr: string) =>
      addr.endsWith('@client.example') ? { orgId: 'o-client', autoCreateContact: false } : { orgId: 'o-msp', autoCreateContact: false });

    await ingest(gmail({ from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody }));

    expect((createTicketMock.mock.calls[0]![0] as Record<string, unknown>).orgId).toBe('o-msp');
    expect(resolveOrgMock).not.toHaveBeenCalledWith('jane@client.example', expect.anything());
  });

  it('never applies to a staff forward that fails sender authentication (quarantined first)', async () => {
    resolveOrgMock.mockResolvedValue({ orgId: 'o-client', autoCreateContact: false });

    await ingest(gmail({
      from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody,
      senderAuth: { spf: 'fail', dkim: 'fail', dmarc: 'fail', verified: false },
    }));

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('threads a staff forward that replies on an existing ticket instead of creating one', async () => {
    resolveOrgMock.mockResolvedValue({ orgId: 'o-client', autoCreateContact: false });
    state.selectRows['tickets'] = [{
      id: 't-1', partnerId: 'p-1', orgId: 'o-1', status: 'open',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001'
    }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];

    await ingest(gmail({
      from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody,
      inReplyTo: '<msg-1@tickets.example.com>',
    }));

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(state.inserts.filter((i) => i.table === 'ticket_comments')).toHaveLength(1);
  });

  it('falls through to ordinary routing when the original domain is unmapped', async () => {
    state.selectRows['organizations'] = [{ id: 'o-msp' }];
    resolveOrgMock.mockImplementation(async (addr: string) =>
      addr.endsWith('@msp.example') ? { orgId: 'o-msp', autoCreateContact: false } : null);

    await ingest(gmail({ from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody }));

    const input = createTicketMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.orgId).toBe('o-msp');
  });

  it('requires the staff member\'s org access to cover the target org', async () => {
    state.selectRows['organizations'] = [{ id: 'o-msp' }];
    resolveOrgMock.mockImplementation(async (addr: string) =>
      addr.endsWith('@client.example') ? { orgId: 'o-client', autoCreateContact: false } : { orgId: 'o-msp', autoCreateContact: false });

    // Limited to other orgs: routes normally by the forwarder.
    state.selectRows['users'] = [{ orgAccess: 'selected', orgIds: ['o-other'] }];
    await ingest(gmail({ from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody }));
    // No org access at all: routes normally.
    state.selectRows['users'] = [{ orgAccess: 'none', orgIds: null }];
    await ingest(gmail({
      from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody,
      providerMessageId: 'pm-none', messageId: '<pm-none@msp.example>',
    }));
    // Selected orgs that include the target org: re-routed.
    state.selectRows['users'] = [{ orgAccess: 'selected', orgIds: ['o-client'] }];
    await ingest(gmail({
      from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody,
      providerMessageId: 'pm-sel', messageId: '<pm-sel@msp.example>',
    }));

    expect(createTicketMock.mock.calls.map((c) => (c[0] as Record<string, unknown>).orgId)).toEqual(['o-msp', 'o-msp', 'o-client']);
  });

  it('never applies to Mailgun or Microsoft 365 mail, even with a forward marker in a plain body', async () => {
    state.selectRows['organizations'] = [{ id: 'o-msp' }];
    resolveOrgMock.mockImplementation(async (addr: string) =>
      addr.endsWith('@client.example') ? { orgId: 'o-client', autoCreateContact: false } : { orgId: 'o-msp', autoCreateContact: false });

    await ingest(email({ provider: 'mailgun', from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody }));
    await ingest(email({
      provider: 'm365', resolvedPartnerId: 'p-1', from: 'tech@msp.example', text: forwardBody, forwardScanText: forwardBody,
      providerMessageId: 'pm-m365', messageId: '<pm-m365@msp.example>',
    }));

    expect(createTicketMock.mock.calls.map((c) => (c[0] as Record<string, unknown>).orgId)).toEqual(['o-msp', 'o-msp']);
    expect(resolveOrgMock).not.toHaveBeenCalledWith('jane@client.example', expect.anything());
  });
});

// Partner default assignee (settings.ticketing.inbound.defaultAssigneeUserId).
// The real applyDefaultInboundAssignee runs; only ticketService is mocked.
describe('default inbound assignee', () => {
  const DEFAULT_USER = '77777777-7777-4777-8777-777777777777';

  beforeEach(() => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    createTicketMock.mockResolvedValue({ id: 't-new', internalNumber: 'T-2026-0009', assignedTo: null });
    loadPolicyMock.mockResolvedValue({
      enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null,
      dropUnverifiedSenders: false, staffForwardRouting: false, defaultAssigneeUserId: DEFAULT_USER,
    });
  });

  it('assigns a newly created ticket to the default assignee as the system actor', async () => {
    await processInboundEmail(email({ subject: 'brand new issue' }));

    expect(createTicketMock).toHaveBeenCalledTimes(1);
    // The ticket is created unassigned and then assigned through assignTicket,
    // so the ticket.assigned notification rides the committed outbox row.
    expect((createTicketMock.mock.calls[0]![0] as Record<string, unknown>).assigneeId).toBeUndefined();
    expect(assignTicketMock).toHaveBeenCalledTimes(1);
    const [ticketId, assigneeId, actor] = assignTicketMock.mock.calls[0]!;
    expect(ticketId).toBe('t-new');
    expect(assigneeId).toBe(DEFAULT_USER);
    expect((actor as { kind: string }).kind).toBe('system');
    const log = inboundOf();
    expect(log[0]!.parseStatus).toBe('created');
    expect(String(log[0]!.error ?? '')).not.toContain('default assignee');
  });

  it('assigns tickets from every create path, including the triage org for an unknown sender', async () => {
    state.selectRows['portal_users'] = [];
    loadPolicyMock.mockResolvedValue({
      enabled: true, unknownSenderMode: 'triage', defaultTriageOrgId: 'o-1',
      dropUnverifiedSenders: false, staffForwardRouting: false, defaultAssigneeUserId: DEFAULT_USER,
    });

    await processInboundEmail(email({ from: 'stranger@nowhere.example' }));

    expect(assignTicketMock).toHaveBeenCalledWith('t-new', DEFAULT_USER, expect.objectContaining({ kind: 'system' }));
  });

  it('does nothing when the partner has no default assignee', async () => {
    loadPolicyMock.mockResolvedValue({
      enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null,
      dropUnverifiedSenders: false, staffForwardRouting: false, defaultAssigneeUserId: null,
    });

    await processInboundEmail(email());

    expect(createTicketMock).toHaveBeenCalledTimes(1);
    expect(assignTicketMock).not.toHaveBeenCalled();
  });

  it('does not override an assignment the ticket already has', async () => {
    // Positive control first: an unassigned new ticket does get the default.
    createTicketMock.mockResolvedValueOnce({ id: 't-unassigned', internalNumber: 'T-2026-0009', assignedTo: null });
    await processInboundEmail(email({ providerMessageId: '<a@customer.com>', messageId: '<a@customer.com>' }));
    // A ticket that already carries an assignee keeps it.
    createTicketMock.mockResolvedValueOnce({ id: 't-owned', internalNumber: 'T-2026-0010', assignedTo: 'someone-else' });
    await processInboundEmail(email({ providerMessageId: '<b@customer.com>', messageId: '<b@customer.com>' }));

    expect(createTicketMock).toHaveBeenCalledTimes(2);
    expect(assignTicketMock).toHaveBeenCalledTimes(1);
    expect(assignTicketMock.mock.calls[0]![0]).toBe('t-unassigned');
  });

  it('never touches the assignee of an existing ticket a reply threads onto', async () => {
    // Positive control: a new ticket from the same sender gets the default.
    await processInboundEmail(email({ providerMessageId: '<new@customer.com>', messageId: '<new@customer.com>' }));
    expect(assignTicketMock).toHaveBeenCalledTimes(1);

    state.selectRows['tickets'] = [{
      id: 't-live', partnerId: 'p-1', orgId: 'o-1', status: 'open', assignedTo: null,
      emailThreadKey: '<thread-live>', internalNumber: 'T-2026-0002',
    }];
    await processInboundEmail(email({ inReplyTo: '<thread-live>', providerMessageId: '<r@customer.com>', messageId: '<r@customer.com>' }));

    expect(createTicketMock).toHaveBeenCalledTimes(1);
    expect(assignTicketMock).toHaveBeenCalledTimes(1);
    expect(inboundOf().map((r) => r.parseStatus)).toEqual(['created', 'matched']);
  });

  it.each(['ASSIGNEE_NOT_FOUND', 'ASSIGNEE_WRONG_PARTNER', 'ASSIGNEE_NOT_ELIGIBLE'])(
    'keeps the ticket, unassigned, and records why when the default assignee is refused (%s)',
    async (code) => {
      assignTicketMock.mockRejectedValue(new TicketServiceErrorMock('refused', 400, code));

      await processInboundEmail(email());

      const log = inboundOf();
      expect(log).toHaveLength(1);
      expect(log[0]!.parseStatus).toBe('created');
      expect(log[0]!.ticketId).toBe('t-new');
      expect(String(log[0]!.error)).toContain(`default assignee not applied (${code})`);
    },
  );

  it('treats any other assignment error as a processing failure, not a silent skip', async () => {
    assignTicketMock.mockRejectedValue(new Error('db down'));

    await expect(processInboundEmail(email())).rejects.toBeInstanceOf(InboundEmailProcessingRecorded);

    expect(captureExceptionMock).toHaveBeenCalled();
  });
});

// Sender identity is the From address the authentication verdict covers. A
// verdict for any other domain, or one that names no domain, authorizes nothing:
// no portal-login attribution, no thread/token append, no domain routing.
describe('sender identity is bound to the authenticated From domain', () => {
  const PORTAL_ROW = { id: 'pu-1', orgId: 'o-1', name: 'Jane Stored', contactId: 'ct-1' };
  const VERDICT_FOR_OTHER_DOMAIN = { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, authenticatedDomain: 'sender.example' } as const;
  const tokenTicket = {
    id: 't-1', partnerId: 'p-1', orgId: 'o-1', status: 'open',
    emailThreadKey: '<anchor@tickets.example.com>', internalNumber: 'T-2026-0001',
    submittedBy: 'pu-1', requesterContactId: 'ct-1', submitterEmail: 'jane@customer.com',
  };
  const comments = () => state.inserts.filter((i) => i.table === 'ticket_comments');

  beforeEach(() => {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [];
    state.selectRows['organizations'] = [{ id: 'o-1' }];
    state.portalUsersByEmail = { 'jane@customer.com': [PORTAL_ROW] };
  });

  it('quarantines a portal-login From address when the verdict is for another domain', async () => {
    await processInboundEmail(email({ senderAuth: VERDICT_FOR_OTHER_DOMAIN }));

    expect(createTicketMock).not.toHaveBeenCalled();
    const log = inboundOf();
    expect(log).toHaveLength(1);
    expect(log[0]!.parseStatus).toBe('quarantined');
    expect(log[0]!.error).toBe('unverified sender (SPF/DKIM/DMARC): verdict is not for the From domain');
  });

  it('does not append to a subject-token ticket when the verdict is for another domain', async () => {
    state.selectRows['tickets'] = [tokenTicket];

    await processInboundEmail(email({ subject: 'Re: [T-2026-0001] printer', senderAuth: VERDICT_FOR_OTHER_DOMAIN }));

    expect(comments()).toHaveLength(0);
    expect(changeStatusMock).not.toHaveBeenCalled();
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('does not route by a mapped domain when the verdict is for another domain', async () => {
    state.portalUsersByEmail = {};
    resolveOrgMock.mockResolvedValue({ orgId: 'o-1', autoCreateContact: true });

    await processInboundEmail(email({ senderAuth: VERDICT_FOR_OTHER_DOMAIN }));

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(resolveOrgMock).not.toHaveBeenCalled();
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('quarantines a verified verdict that names no authenticated domain', async () => {
    await processInboundEmail(email({ senderAuth: { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, authenticatedDomain: null } }));

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
  });

  it('honours the drop-unverified policy for a verdict that is not for the From domain', async () => {
    loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null, dropUnverifiedSenders: true });

    await processInboundEmail(email({ senderAuth: VERDICT_FOR_OTHER_DOMAIN }));

    expect(createTicketMock).not.toHaveBeenCalled();
    expect(inboundOf()[0]!.parseStatus).toBe('ignored');
  });

  it('accepts a verdict whose domain matches the From address case-insensitively', async () => {
    await processInboundEmail(email({
      from: 'jane@customer.com',
      senderAuth: { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, authenticatedDomain: 'Customer.COM' },
    }));

    expect(createTicketMock).toHaveBeenCalledTimes(1);
    expect(createTicketMock.mock.calls[0]![0]).toMatchObject({ orgId: 'o-1', submittedBy: 'pu-1' });
  });

  it('drops mail whose envelope sender is on the inbound domain as a self-loop', async () => {
    await processInboundEmail(email({ envelopeFrom: 'bounce@tickets.example.com' }));

    expect(createTicketMock).not.toHaveBeenCalled();
    const log = inboundOf();
    expect(log[0]!.parseStatus).toBe('ignored');
    expect(log[0]!.error).toContain('self-loop');
  });

  // A job queued by a release whose normalizers did not record the authenticated
  // domain carries a verified verdict with no authenticatedDomain key at all.
  describe('jobs queued before the domain was recorded', () => {
    const legacyVerdict = { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true } as const;
    const form = (fields: Record<string, string>) => ({
      recipient: 'acme@tickets.example.com', 'stripped-text': 'body', 'Message-Id': '<m-1@x>', ...fields,
    });

    it('rebuilds a Mailgun job from its webhook form and identifies the sender by From', async () => {
      await processInboundEmail(email({
        from: 'jane@customer.com', // the envelope sender, as the old parser recorded it
        senderAuth: legacyVerdict,
        raw: form({
          sender: 'jane@customer.com', from: 'mallory@sender.example', subject: 'new request',
          'message-headers': JSON.stringify([['Authentication-Results', 'mxa.mailgun.org; dmarc=pass header.from=sender.example']]),
        }),
      }));

      expect(createTicketMock).not.toHaveBeenCalled();
      const log = inboundOf();
      expect(log[0]!.parseStatus).toBe('quarantined');
      expect(log[0]!.fromAddress).toBe('mallory@sender.example');
    });

    it('still files a legitimate Mailgun job after rebuilding it', async () => {
      await processInboundEmail(email({
        from: 'bounces+1@esp.example',
        senderAuth: legacyVerdict,
        raw: form({
          sender: 'bounces+1@esp.example', from: 'Jane <jane@customer.com>', subject: 'new request',
          'message-headers': JSON.stringify([['Authentication-Results', 'mxa.mailgun.org; dmarc=pass header.from=customer.com']]),
        }),
      }));

      expect(createTicketMock).toHaveBeenCalledTimes(1);
      expect(createTicketMock.mock.calls[0]![0]).toMatchObject({ orgId: 'o-1', submittedBy: 'pu-1', submitterEmail: 'jane@customer.com' });
    });

    it('records a durable failed row when rebuilding a Mailgun job fails', async () => {
      normalizeMailgunFormSpy.mockImplementationOnce(() => { throw new Error('rebuild failed'); });

      await expect(processInboundEmail(email({
        senderAuth: legacyVerdict,
        raw: form({ sender: 'jane@customer.com', from: 'jane@customer.com', subject: 's' }),
      }))).rejects.toBeInstanceOf(InboundEmailProcessingRecorded);

      expect(createTicketMock).not.toHaveBeenCalled();
      const log = inboundOf();
      expect(log).toHaveLength(1);
      expect(log[0]!.parseStatus).toBe('failed');
      expect(log[0]!.partnerId).toBe('p-1');
    });

    it('quarantines a polled-mailbox job for review even when unverified mail is dropped', async () => {
      loadPolicyMock.mockResolvedValue({ enabled: true, unknownSenderMode: 'quarantine', defaultTriageOrgId: null, dropUnverifiedSenders: true });
      state.selectRows['ticket_mailbox_connections'] = [{ id: 'c-1' }];

      await processInboundEmail(email({ provider: 'gmail', resolvedPartnerId: 'p-1', senderAuth: legacyVerdict }), {
        provider: 'gmail', connectionId: 'c-1', partnerId: 'p-1', tenantId: null, consentAttemptId: 'g-1',
      } as never);

      expect(createTicketMock).not.toHaveBeenCalled();
      const log = inboundOf();
      expect(log[0]!.parseStatus).toBe('quarantined');
      expect(log[0]!.error).toBe('unverified sender (SPF/DKIM/DMARC): queued before the From-domain check');
    });
  });

  // End to end through the real Mailgun parser: the envelope sender names a
  // portal login while the From header (the address DMARC covers) does not.
  describe('Mailgun webhook form', () => {
    const provider = new MailgunInboundProvider();
    const form = (fields: Record<string, string>) => ({
      recipient: 'acme@tickets.example.com',
      'stripped-text': 'body',
      'Message-Id': '<m-1@sender.example>',
      ...fields,
    });
    const parse = (fields: Record<string, string>) =>
      provider.parse({ parseBody: async () => form(fields) } as unknown as import('hono').HonoRequest);
    const ar = (value: string) => JSON.stringify([['Authentication-Results', value]]);

    it('does not file a ticket as the envelope sender\'s portal login', async () => {
      const n = await parse({
        sender: 'jane@customer.com',
        from: 'Mallory <mallory@sender.example>',
        subject: 'new request',
        'message-headers': ar('mxa.mailgun.org; dmarc=pass (p=REJECT) header.from=sender.example'),
      });

      await processInboundEmail(n);

      expect(createTicketMock).not.toHaveBeenCalled();
      const log = inboundOf();
      expect(log[0]!.parseStatus).toBe('quarantined');
      expect(log[0]!.fromAddress).toBe('mallory@sender.example');
    });

    it('does not append to the envelope sender\'s ticket by subject token', async () => {
      state.selectRows['tickets'] = [tokenTicket];
      const n = await parse({
        sender: 'jane@customer.com',
        from: 'mallory@sender.example',
        subject: 'Re: [T-2026-0001] printer',
        'message-headers': ar('mxa.mailgun.org; dmarc=pass header.from=sender.example'),
      });

      await processInboundEmail(n);

      expect(comments()).toHaveLength(0);
      expect(changeStatusMock).not.toHaveBeenCalled();
      expect(inboundOf()[0]!.parseStatus).toBe('quarantined');
    });

    it('attributes mail sent through a bulk-mail bounce address to the From login', async () => {
      const n = await parse({
        sender: 'bounces+123@esp.example',
        from: 'Jane <jane@customer.com>',
        subject: 'new request',
        'message-headers': ar('mxa.mailgun.org; dkim=pass header.d=customer.com; dmarc=pass header.from=customer.com'),
      });

      await processInboundEmail(n);

      expect(createTicketMock).toHaveBeenCalledTimes(1);
      expect(createTicketMock.mock.calls[0]![0]).toMatchObject({ orgId: 'o-1', submittedBy: 'pu-1', submitterEmail: 'jane@customer.com' });
    });

    it('appends a From-login reply to that login\'s ticket by subject token', async () => {
      state.selectRows['tickets'] = [tokenTicket];
      const n = await parse({
        sender: 'jane@customer.com',
        from: 'jane@customer.com',
        subject: 'Re: [T-2026-0001] printer',
        'message-headers': ar('mxa.mailgun.org; dmarc=pass header.from=customer.com'),
      });

      await processInboundEmail(n);

      expect(comments()).toHaveLength(1);
      expect(comments()[0]!.values).toMatchObject({ portalUserId: 'pu-1' });
      expect(inboundOf()[0]!.parseStatus).toBe('matched');
    });
  });
});

// #4176 W05 (sub-issue #12388): a verified reply stamps the contact its
// authenticated sender matched (ticket_comments.sender_contact_id), through a
// read-only match that never creates a contact. ticketWorkRequester.ts reads
// the stamp to decide whether a reply is the verified requester's.
describe('reply sender contact stamp (#4176 W05)', () => {
  const C1 = 'c0000000-0000-4000-8000-000000000001';

  function replyFixture() {
    resolveMock.mockResolvedValue('p-1');
    state.selectRows['ticket_email_inbound'] = [];
    state.selectRows['tickets'] = [{
      id: 't-1', partnerId: 'p-1', orgId: 'o-1', status: 'open',
      emailThreadKey: '<msg-1@tickets.example.com>', internalNumber: 'T-2026-0001',
    }];
    // A thread match is bound to the sender: the From address is the ticket's portal user.
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1' }];
  }
  const commentRows = () => state.inserts.filter((i) => i.table === 'ticket_comments').map((i) => i.values);

  beforeEach(() => {
    matchContactByEmailMock.mockReset();
    createContactMock.mockReset();
  });

  it.each([
    ['pu-1', null, 'requester'],
    [null, C1, 'requester'],
    ['pu-other', null, 'participant'],
  ] as const)('attributes the sender for submitter %s and requester contact %s as %s', async (submittedBy, requesterContactId, authorRole) => {
    replyFixture();
    // The email snapshot admits the reply independently of the two IDs used for attribution.
    state.selectRows['tickets'] = [{
      ...state.selectRows['tickets']![0]!, submitterEmail: 'jane@customer.com', submittedBy, requesterContactId,
    }];
    matchContactByEmailMock.mockResolvedValue({ kind: 'contact', contactId: C1 });

    await processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' }));

    expect(commentRows()).toEqual([expect.objectContaining({ channel: 'email', authorRole })]);
    expect(replyMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ticketId: 't-1', orgId: 'o-1', channel: 'email', liveUserId: null,
    }));
  });

  it('stores a reply from active partner staff as technician without a requester notification', async () => {
    replyFixture();
    state.selectRows['users'] = [{ orgAccess: 'all', orgIds: null }];
    await processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' }));

    expect(commentRows()).toEqual([expect.objectContaining({ channel: 'email', authorRole: 'technician' })]);
    expect(announceCustomerCommentMock).toHaveBeenCalledOnce();
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('a verified reply from a known contact stamps sender_contact_id from the ticket\'s org', async () => {
    replyFixture();
    matchContactByEmailMock.mockResolvedValue({ kind: 'contact', contactId: C1 });

    await processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' }));

    expect(matchContactByEmailMock).toHaveBeenCalledWith(expect.anything(), 'o-1', 'jane@customer.com');
    expect(commentRows()).toEqual([expect.objectContaining({ senderContactId: C1 })]);
  });

  it.each([
    ['no-match', { kind: 'no-match' }],
    ['a shared mailbox', { kind: 'none', reason: 'shared-mailbox' }],
    ['an unusable address', { kind: 'none', reason: 'unusable-address' }],
  ])('%s stamps null', async (_n, match) => {
    replyFixture();
    matchContactByEmailMock.mockResolvedValue(match);

    await processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' }));

    expect(commentRows()).toEqual([expect.objectContaining({ senderContactId: null })]);
  });

  it('a reply whose From names the requester but fails authentication stamps nothing', async () => {
    replyFixture();
    matchContactByEmailMock.mockResolvedValue({ kind: 'contact', contactId: C1 });

    await processInboundEmail(email({
      inReplyTo: '<msg-1@tickets.example.com>',
      senderAuth: { spf: 'fail', dkim: 'none', dmarc: 'fail', verified: false },
    }));

    expect(matchContactByEmailMock).not.toHaveBeenCalled();
    expect(commentRows()).toHaveLength(0);
  });

  // An `exchange-internal` verdict only proves the mail came from inside the
  // mailbox's Microsoft 365 tenant; its authenticatedDomain is the From
  // address's own domain, so it can never name the sender. The stamp must rest
  // on the same evidence the requester rule (requesterVerification rule 3) does.
  it('a verified exchange-internal reply whose From names a known contact stamps nothing', async () => {
    replyFixture();
    matchContactByEmailMock.mockResolvedValue({ kind: 'contact', contactId: C1 });

    await processInboundEmail(email({
      inReplyTo: '<msg-1@tickets.example.com>',
      senderAuth: { spf: 'none', dkim: 'none', dmarc: 'none', verified: true, authenticatedDomain: 'customer.com', source: 'exchange-internal' },
    }));

    expect(matchContactByEmailMock).not.toHaveBeenCalled();
    expect(commentRows()).toEqual([expect.objectContaining({ senderContactId: null })]);
  });

  // #12388 round 2: the stamp rests only on a verdict whose provenance shows
  // the receiving system authenticated the From domain. A Microsoft 365
  // mailbox-domain Authentication-Results line (which the sender can write) and
  // a verdict with no provenance at all both pass the R4 gate, and stamp nothing.
  it.each([
    ['mailbox-domain-stamp', { source: 'mailbox-domain-stamp' as const }],
    ['no provenance', {}],
  ])('a verified reply with %s whose From names a known contact stamps nothing', async (_label, provenance) => {
    replyFixture();
    matchContactByEmailMock.mockResolvedValue({ kind: 'contact', contactId: C1 });

    await processInboundEmail(email({
      inReplyTo: '<msg-1@tickets.example.com>',
      senderAuth: { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, authenticatedDomain: 'customer.com', ...provenance },
    }));

    expect(matchContactByEmailMock).not.toHaveBeenCalled();
    expect(commentRows()).toEqual([expect.objectContaining({ senderContactId: null })]);
  });

  it.each(['provider-stamp', 'exchange-online', 'trusted-arc-sealer'] as const)(
    'a verified %s reply (a verdict for the From domain itself) still stamps the contact',
    async (source) => {
      replyFixture();
      matchContactByEmailMock.mockResolvedValue({ kind: 'contact', contactId: C1 });

      await processInboundEmail(email({
        inReplyTo: '<msg-1@tickets.example.com>',
        senderAuth: { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, authenticatedDomain: 'customer.com', source },
      }));

      expect(commentRows()).toEqual([expect.objectContaining({ senderContactId: C1 })]);
    },
  );

  // The From address is the ticket's submitting portal login, linked to the
  // requester contact C1, with a stored name that differs from the header's.
  function loginFixture() {
    state.selectRows['tickets'] = [{ ...state.selectRows['tickets']![0]!, submittedBy: 'pu-1', requesterContactId: C1 }];
    state.selectRows['portal_users'] = [{ id: 'pu-1', orgId: 'o-1', name: 'Stored Login Name', contactId: C1 }];
  }

  // #12388 round 3: the portal-login attribution of a reply (the comment's
  // portal_user_id and the login's stored name) rests on the SAME predicate as
  // the contact stamp, so the two cannot drift. A verdict that passes the R4
  // gate but does not name the sender attributes the reply to no login: the
  // comment shows the header's display name, like any unknown sender's.
  it.each([
    ['exchange-internal', { spf: 'none', dkim: 'none', dmarc: 'none', source: 'exchange-internal' as const }],
    ['mailbox-domain-stamp', { spf: 'pass', dkim: 'pass', dmarc: 'pass', source: 'mailbox-domain-stamp' as const }],
    ['no provenance', { spf: 'pass', dkim: 'pass', dmarc: 'pass' }],
  ] as const)('a verified %s reply from a portal login\'s address is not attributed to that login', async (_label, verdict) => {
    replyFixture();
    loginFixture();
    matchContactByEmailMock.mockResolvedValue({ kind: 'contact', contactId: C1 });

    await processInboundEmail(email({
      inReplyTo: '<msg-1@tickets.example.com>',
      senderAuth: { ...verdict, verified: true, authenticatedDomain: 'customer.com' },
    }));

    expect(commentRows()).toEqual([expect.objectContaining({
      channel: 'email', authorRole: 'participant',
      portalUserId: null,
      senderContactId: null,
      authorName: 'Jane Doe',
    })]);
  });

  it.each(['provider-stamp', 'exchange-online', 'trusted-arc-sealer'] as const)(
    'a verified %s reply from a portal login\'s address is still attributed to that login',
    async (source) => {
      replyFixture();
      loginFixture();
      matchContactByEmailMock.mockResolvedValue({ kind: 'contact', contactId: C1 });

      await processInboundEmail(email({
        inReplyTo: '<msg-1@tickets.example.com>',
        senderAuth: { spf: 'pass', dkim: 'pass', dmarc: 'pass', verified: true, authenticatedDomain: 'customer.com', source },
      }));

      expect(commentRows()).toEqual([expect.objectContaining({
        portalUserId: 'pu-1',
        senderContactId: C1,
        authorName: 'Stored Login Name',
      })]);
    },
  );

  it('never creates a contact on the reply path', async () => {
    replyFixture();
    matchContactByEmailMock.mockResolvedValue({ kind: 'no-match' });

    await processInboundEmail(email({ inReplyTo: '<msg-1@tickets.example.com>' }));

    expect(createContactMock).not.toHaveBeenCalled();
    expect(resolveRequesterMock).not.toHaveBeenCalled();
  });
});
