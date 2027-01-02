/**
 * Portal tickets route — regression tests.
 *
 * Task 15: internal-note leak guard.
 *
 * The GET /tickets/:id route MUST:
 *   1. Only select comments where isPublic = TRUE (SQL filter).
 *   2. Only select comments where deletedAt IS NULL (SQL filter — added in Task 15).
 *
 * These tests verify the invariants by:
 *   - Providing a mock DB that captures the WHERE conditions passed to it.
 *   - Asserting the conditions include both an isPublic filter and a deletedAt IS NULL filter.
 *   - Also asserting the response only contains the public, non-deleted comments
 *     that the mock is set up to return (black-box contract test).
 *
 * B1 fix: POST /tickets delegates to createTicket (mock) with source: 'portal',
 *   submitter fields mapped, and the response shape preserved.
 *
 * Task 7: portal comment edit/delete within until-staff-reply window.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

// ── service mocks ─────────────────────────────────────────────────────────────

// #8972 W0: every ticket-child writer now locks the ticket row first; the lock is
// mocked here (real SQL is covered by ticketChildLockOrder.integration.test.ts).
const { lockTicketForWriteMock } = vi.hoisted(() => ({
  lockTicketForWriteMock: vi.fn(async (_tx: unknown, id: string) => ({ id, orgId: 'o-1', partnerId: 'p-1', status: 'open', deletedAt: null as Date | null, workKind: 'support' })),
}));
vi.mock('../../services/ticketRowLock', () => ({ lockTicketForWrite: lockTicketForWriteMock, lockTicketsForWrite: vi.fn(async () => []) }));

const touchMock = vi.hoisted(() => vi.fn());
vi.mock('../../services/ticketReplyActivity', () => ({ touchTicketForPublicReply: touchMock }));

const replyMock = vi.hoisted(() => vi.fn());
const { createTicketMock, portalCommentMutableMock, editTicketCommentMock, deleteTicketCommentMock, announceCustomerCommentMock } = vi.hoisted(() => ({
  createTicketMock: vi.fn(),
  portalCommentMutableMock: vi.fn(),
  editTicketCommentMock: vi.fn(),
  deleteTicketCommentMock: vi.fn(),
  announceCustomerCommentMock: vi.fn(),
}));

vi.mock('../../services/ticketService', () => ({
  createTicket: createTicketMock,
  portalCommentMutable: portalCommentMutableMock,
  editTicketComment: editTicketCommentMock,
  deleteTicketComment: deleteTicketCommentMock,
  announceCustomerComment: announceCustomerCommentMock,
  writeRequesterRepliedOutbox: replyMock,
  TicketServiceError: class TicketServiceError extends Error {
    status: number;
    code?: string;
    constructor(message: string, status = 400, code?: string) {
      super(message);
      this.name = 'TicketServiceError';
      this.status = status;
      this.code = code;
    }
  }
}));

const { supportUsageForOrgMock } = vi.hoisted(() => ({
  supportUsageForOrgMock: vi.fn(),
}));

vi.mock('../../services/portal/supportUsage', () => ({
  supportUsageForOrg: supportUsageForOrgMock,
}));

// ── DB mock ───────────────────────────────────────────────────────────────────

const { dbSelectMock, withDbAccessContextMock, dbContextState } = vi.hoisted(() => ({
  dbSelectMock: vi.fn(),
  withDbAccessContextMock: vi.fn(),
  dbContextState: { open: null as null | Record<string, unknown> },
}));

vi.mock('../../db', () => ({
  db: {
    select: dbSelectMock,
    insert: vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([])) })) }))
  },
  // #8973 W4: the enable_tickets gate opens its own org context on a
  // self-managed route (POST /api/v1/portal/tickets).
  withDbAccessContext: withDbAccessContextMock,
  // GET /tickets/forms resolves the session org's partnerId under a system
  // context (mirrors routes/portal/quotes.ts:70) — pass-through no-ops here,
  // same convention as routes/portal/quotes.test.ts.
  runOutsideDbContext: <T,>(fn: () => T): T => fn(),
  withSystemDbAccessContext: <T,>(fn: () => Promise<T>): Promise<T> => fn()
}));

// `tickets` is the REAL Drizzle table, everything else a plain-string stub.
// Portal ticket ownership (#3258 W03) is expressed ENTIRELY as SQL — the route
// has no JS branch to exercise — so the only discriminating assertion is the
// compiled predicate, and a string-stub column compiles to a bound value
// instead of a column reference (`$1 = $2`), which asserts nothing about which
// column was filtered on.
vi.mock('../../db/schema', async () => ({
  // services/patchSeverityOverlay.ts builds module-level SQL fragments from these at import time.
  patches: { severity: 'patches.severity', category: 'patches.category' },
  devicePatches: { reportedSeverity: 'device_patches.reported_severity', reportedCategory: 'device_patches.reported_category' },
  tickets: (await vi.importActual<typeof import('../../db/schema/portal')>('../../db/schema/portal')).tickets,
  ticketComments: {
    id: 'id', ticketId: 'ticketId', authorName: 'authorName',
    content: 'content', isPublic: 'isPublic', deletedAt: 'deletedAt',
    createdAt: 'createdAt',
    // Use actual columns for the requester identity comparison.
    portalUserId: (await vi.importActual<typeof import('../../db/schema/portal')>('../../db/schema/portal')).ticketComments.portalUserId,
    authorRole: (await vi.importActual<typeof import('../../db/schema/portal')>('../../db/schema/portal')).ticketComments.authorRole,
    // Real columns so the isAiReply SQL expression compiles to inspectable text.
    originPrincipalKind: (await vi.importActual<typeof import('../../db/schema/portal')>('../../db/schema/portal')).ticketComments.originPrincipalKind,
    replyIntentId: (await vi.importActual<typeof import('../../db/schema/portal')>('../../db/schema/portal')).ticketComments.replyIntentId,
  },
  ticketStatuses: {
    id: 'id', name: 'name', color: 'color'
  },
  organizations: {
    id: 'id', partnerId: 'partnerId'
  },
  portalBranding: {
    id: 'id', orgId: 'orgId', enableTickets: 'enableTickets'
  }
}));

// ── ticketFormService mock ────────────────────────────────────────────────────

const { listTicketFormsForOrgMock } = vi.hoisted(() => ({
  listTicketFormsForOrgMock: vi.fn()
}));

vi.mock('../../services/ticketFormService', () => ({
  listTicketFormsForOrg: listTicketFormsForOrgMock
}));

const { openBytesMock } = vi.hoisted(() => ({ openBytesMock: vi.fn() }));
vi.mock('../../services/ticketAttachmentStorage', async () => {
  const actual = await vi.importActual<typeof import('../../services/ticketAttachmentStorage')>(
    '../../services/ticketAttachmentStorage',
  );
  return { ...actual, openBytes: openBytesMock };
});

vi.mock('./helpers', () => ({
  applyPortalCacheHeaders: vi.fn(),
  buildWeakEtag: vi.fn(() => '"etag-1"'),
  getPagination: vi.fn(() => ({ page: 1, limit: 20, offset: 0 })),
  isEtagFresh: vi.fn(() => false),
  validatePortalCookieCsrfRequest: vi.fn(() => null),
  writePortalAudit: vi.fn()
}));

import { ticketRoutes, portalTicketsEnabledMiddleware } from './tickets';
import { validatePortalCookieCsrfRequest, writePortalAudit } from './helpers';
import { db } from '../../db';

// ── Test app ──────────────────────────────────────────────────────────────────

const PORTAL_USER = { id: 'pu-1', orgId: 'o-1', email: 'user@example.com', name: 'Test User', contactId: null };
// #3258 W03: the same login WITH a contact behind it. Every emailed ticket is
// attributed to the contact and carries no submitted_by at all, so this is the
// fixture that distinguishes "sees their own tickets" from "sees nothing".
const CONTACT_ID = 'ct-11111111-2222-4333-8444-555566667777';
const PORTAL_USER_WITH_CONTACT = { ...PORTAL_USER, contactId: CONTACT_ID };

/**
 * Compile a captured `.where(...)` argument list to real SQL + params.
 * A predicate assertion that reads the drizzle builder tree (JSON.stringify,
 * property probing) cannot tell `requester_contact_id = $2` from
 * `requester_contact_id = NULL`, and cannot see which column was filtered at
 * all once a column stub is involved. The compiled text can.
 */
const portalDialect = new PgDialect();
function compileWhere(args: unknown[]): { sql: string; params: unknown[] } {
  return portalDialect.sqlToQuery(args[0] as never);
}

function buildApp(user: Record<string, unknown> = PORTAL_USER, timezone = 'UTC') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('portalAuth' as never, { user, token: 'tok-1', authMethod: 'bearer', timezone });
    await next();
  });
  app.route('/', ticketRoutes);
  return app;
}

const TICKET_ID = '3f2f1d8e-1111-4222-8333-444455556666';
const COMMENT_ID = 'aaaabbbb-1111-2222-3333-ccccdddd0000';

const TICKET_ROW = {
  id: TICKET_ID,
  ticketNumber: 'ABCDE12345',
  subject: 'Test ticket',
  description: null,
  status: 'new',
  priority: 'normal',
  createdAt: new Date(),
  updatedAt: new Date()
};

// Valid UUID for route params (zValidator uses .guid())
const portalJsonHeaders = {
  'Content-Type': 'application/json',
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('GET /tickets/:id — portal internal-note isolation', () => {
  let app: ReturnType<typeof buildApp>;
  // Capture all WHERE conditions passed to the comments select
  let capturedWhereArgs: unknown[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    capturedWhereArgs = [];
    app = buildApp();
  });

  /**
   * Sets up the DB mock so:
   *   - Call 1 (ticket lookup) returns the ticket row.
   *   - Call 2 (comments) captures the where() arguments and returns commentsRows.
   */
  function setupMocks(commentsRows: object[], starterName: string | null = null) {
    let callCount = 0;
    dbSelectMock.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // Ticket lookup — route does .from().leftJoin().where().limit()
        const whereLimit = vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([{ ...TICKET_ROW, starterName }]))
        }));
        const leftJoin = vi.fn(() => ({ where: whereLimit }));
        return {
          from: vi.fn(() => ({ leftJoin }))
        };
      }
      if (callCount === 2) {
        // Comments lookup — route does .from().innerJoin().where().orderBy(); capture the where args
        return {
          from: vi.fn(() => ({
            innerJoin: vi.fn().mockReturnThis(),
            where: vi.fn((...args: unknown[]) => {
              capturedWhereArgs = args;
              return {
                orderBy: vi.fn(() => Promise.resolve(commentsRows))
              };
            })
          }))
        };
      }
      // W08 #3902 — attachment metadata lookup, awaited directly off .where().
      return {
        from: vi.fn(() => ({
          where: vi.fn(() => Promise.resolve([]))
        }))
      };
    });
  }

  it('shows the starter and identifies a second portal user as a participant', async () => {
    const comment = { id: 'c-1', authorType: 'portal', senderPortalUserId: 'second', authorRole: 'participant' };
    setupMocks([comment], 'S\u202eam');
    const res = await app.request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer portal-token' } });
    const { ticket } = await res.json();
    expect(ticket).toMatchObject({ startedBy: { name: 'Sam' }, comments: [comment] });
    expect(ticket).not.toHaveProperty('starterName');
    const starter = portalDialect.sqlToQuery(dbSelectMock.mock.calls[0]![0].starterName).sql;
    expect(starter).toContain('c.client_nonce = r.client_nonce');
    expect(starter).toContain('c.is_public AND c.deleted_at IS NULL');
    const role = portalDialect.sqlToQuery(dbSelectMock.mock.calls[1]![0].authorRole).sql;
    expect(role).toContain('"ticket_comments"."portal_user_id" = "tickets"."submitted_by"');
    expect(role).toContain("else 'participant'");
  });

  it('excludes internal comments: SQL WHERE includes isPublic filter', async () => {
    // The route should pass the isPublic condition to .where().
    // We verify by checking the where args include the isPublic column reference.
    setupMocks([
      { id: 'c-1', content: 'public reply', isPublic: true, deletedAt: null, authorName: 'Tech', createdAt: new Date() }
    ]);

    const res = await app.request(`/tickets/${TICKET_ID}`, {
      headers: { Authorization: 'Bearer portal-token' }
    });

    expect(res.status).toBe(200);

    // The WHERE clause arguments must reference the isPublic column (value 'isPublic' per schema mock)
    const whereStr = JSON.stringify(capturedWhereArgs);
    expect(whereStr).toContain('isPublic');
  });

  it('excludes soft-deleted comments: SQL WHERE includes deletedAt IS NULL filter', async () => {
    // The route must include isNull(ticketComments.deletedAt) in the WHERE clause.
    // We verify by checking the where args include the deletedAt column reference.
    setupMocks([
      { id: 'c-2', content: 'active public reply', isPublic: true, deletedAt: null, authorName: 'Tech', createdAt: new Date() }
    ]);

    const res = await app.request(`/tickets/${TICKET_ID}`, {
      headers: { Authorization: 'Bearer portal-token' }
    });

    expect(res.status).toBe(200);

    // The WHERE clause arguments must reference the deletedAt column (value 'deletedAt' per schema mock)
    const whereStr = JSON.stringify(capturedWhereArgs);
    expect(whereStr).toContain('deletedAt');
  });

  it('portal comments carry isAiReply for an AI reply', async () => {
    let selectedFields: Record<string, unknown> | undefined;
    setupMocks([{ id: 'c-ai', content: 'hi', authorName: 'AI', createdAt: new Date(), isAiReply: true }]);
    const base = dbSelectMock.getMockImplementation()!;
    let n = 0;
    dbSelectMock.mockImplementation((...args: unknown[]) => {
      n++;
      if (n === 2) selectedFields = args[0] as Record<string, unknown>;
      return (base as (...a: unknown[]) => unknown)(...args);
    });
    // base counts its own calls from 1; wrapper forwards so both stay aligned.
    const res = await app.request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer portal-token' } });
    expect(res.status).toBe(200);
    expect(selectedFields).toBeDefined();
    expect(selectedFields!.isAiReply).toBeDefined();
    const compiled = portalDialect.sqlToQuery(selectedFields!.isAiReply as never);
    expect(compiled.sql).toMatch(/"origin_principal_kind" = 'ai_agent' AND .*"reply_intent_id" IS NOT NULL/i);
    const body = await res.json();
    expect(body.ticket.comments[0].isAiReply).toBe(true);
  });

  it('response body only contains the comments the DB returned (no phantom injection)', async () => {
    setupMocks([
      { id: 'c-3', content: 'legitimate public reply', isPublic: true, deletedAt: null, authorName: 'Tech', createdAt: new Date() }
    ]);

    const res = await app.request(`/tickets/${TICKET_ID}`, {
      headers: { Authorization: 'Bearer portal-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    const bodyStr = JSON.stringify(body);
    expect(bodyStr).toContain('legitimate public reply');
  });

  it('portal cannot see internal content: black-box regression', async () => {
    // Black-box contract: even if the mock returns an already-filtered set
    // (what real SQL would return with isPublic=true AND deletedAt IS NULL),
    // the response must never contain internal or deleted content markers.
    // This guards against any future regression that would bypass the SQL filter.
    setupMocks([
      { id: 'c-4', content: 'SAFE_PUBLIC_CONTENT', isPublic: true, deletedAt: null, authorName: 'Tech', createdAt: new Date() }
    ]);

    const res = await app.request(`/tickets/${TICKET_ID}`, {
      headers: { Authorization: 'Bearer portal-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    const bodyStr = JSON.stringify(body);
    expect(bodyStr).toContain('SAFE_PUBLIC_CONTENT');
    // If internal comments leaked, these patterns would appear
    expect(bodyStr).not.toContain('INTERNAL:');
    expect(bodyStr).not.toContain('"isPublic":false');
  });

  it('returns 404 when the ticket does not belong to the portal user', async () => {
    dbSelectMock.mockImplementation(() => ({
      from: vi.fn(() => ({
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(() => Promise.resolve([]))
          }))
        }))
      }))
    }));

    const res = await app.request(`/tickets/${TICKET_ID}`, {
      headers: { Authorization: 'Bearer portal-token' }
    });

    expect(res.status).toBe(404);
  });
});

// ── Soft-delete exclusion: customer list + detail (Phase 6) ──────────────────

describe('portal ticket soft-delete exclusion', () => {
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildApp();
  });

  it('GET /tickets: customer list WHERE includes isNull(tickets.deletedAt)', async () => {
    // The list query builds `conditions` (org + submittedBy + isNull(deletedAt))
    // once and reuses it for both the count and the data select. Capturing either
    // proves a soft-deleted ticket can never appear in the customer's own list.
    let capturedListWhere: unknown[] = [];
    dbSelectMock.mockImplementation(() => ({
      from: vi.fn(() => ({
        // count query: `.from(tickets).where(conditions)` awaited directly
        where: vi.fn((...args: unknown[]) => {
          capturedListWhere = args;
          return Promise.resolve([{ count: 0 }]);
        }),
        // data query: `.from(tickets).leftJoin().where(conditions).orderBy().limit().offset()`
        leftJoin: vi.fn(() => ({
          where: vi.fn((...args: unknown[]) => {
            capturedListWhere = args;
            return {
              orderBy: vi.fn(() => ({
                limit: vi.fn(() => ({ offset: vi.fn(() => Promise.resolve([])) }))
              }))
            };
          })
        }))
      }))
    }));

    const res = await app.request('/tickets', {
      headers: { Authorization: 'Bearer portal-token' }
    });
    expect(res.status).toBe(200);

    const { sql: whereSql } = compileWhere(capturedListWhere);
    expect(whereSql).toMatch(/"tickets"\."deleted_at" is null/i);
  });

  it('GET /tickets/:id: detail lookup WHERE includes isNull(tickets.deletedAt)', async () => {
    // A customer must never resolve their OWN soft-deleted ticket by id — the
    // by-id lookup gates on isNull(tickets.deletedAt) alongside the org/submitter
    // predicates.
    let capturedDetailWhere: unknown[] = [];
    let callCount = 0;
    dbSelectMock.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // ticket lookup — .from().leftJoin().where().limit()
        return {
          from: vi.fn(() => ({
            leftJoin: vi.fn(() => ({
              where: vi.fn((...args: unknown[]) => {
                capturedDetailWhere = args;
                return { limit: vi.fn(() => Promise.resolve([TICKET_ROW])) };
              })
            }))
          }))
        };
      }
      // comments lookup — .from().innerJoin().where().orderBy()
      return {
        from: vi.fn(() => ({
          innerJoin: vi.fn().mockReturnThis(),
          where: vi.fn(() => ({ orderBy: vi.fn(() => Promise.resolve([])) }))
        }))
      };
    });

    const res = await app.request(`/tickets/${TICKET_ID}`, {
      headers: { Authorization: 'Bearer portal-token' }
    });
    expect(res.status).toBe(200);

    const { sql: whereSql } = compileWhere(capturedDetailWhere);
    expect(whereSql).toMatch(/"tickets"\."deleted_at" is null/i);
  });
});

// ── GET /tickets/forms — Task 4: portal forms read ───────────────────────────

const FORM_ROW = {
  id: 'f-1',
  name: 'Printer Issue',
  description: 'Report a printer problem',
  categoryId: 'cat-1',
  fields: [{ key: 'model', label: 'Printer model', type: 'text', required: true }],
  defaultPriority: 'high',
  // Fields that must NOT leak into the slim portal payload:
  titleTemplate: '{{model}} is broken',
  orgId: null,
  partnerId: 'p-1',
  isActive: true,
  showInPortal: true,
  sortOrder: 1,
  version: 1,
  createdAt: new Date(),
  updatedAt: new Date()
};

describe('GET /tickets/forms', () => {
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildApp();
    // Org partnerId lookup: db.select({partnerId}).from(organizations).where(...).limit(1)
    dbSelectMock.mockImplementation(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([{ partnerId: 'p-1' }]))
        }))
      }))
    }));
  });

  it('resolves the session org + partnerId and calls listTicketFormsForOrg with portalOnly: true', async () => {
    listTicketFormsForOrgMock.mockResolvedValue([FORM_ROW]);

    const res = await app.request('/tickets/forms', {
      headers: { Authorization: 'Bearer portal-token' }
    });

    expect(res.status).toBe(200);
    expect(listTicketFormsForOrgMock).toHaveBeenCalledWith(
      { id: PORTAL_USER.orgId, partnerId: 'p-1' },
      { portalOnly: true }
    );
  });

  it('returns ONLY the slim keys (id, name, description, categoryId, fields, defaultPriority) — no titleTemplate or other columns', async () => {
    listTicketFormsForOrgMock.mockResolvedValue([FORM_ROW]);

    const res = await app.request('/tickets/forms', {
      headers: { Authorization: 'Bearer portal-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { data: Record<string, unknown>[] };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toEqual({
      id: FORM_ROW.id,
      name: FORM_ROW.name,
      description: FORM_ROW.description,
      categoryId: FORM_ROW.categoryId,
      fields: FORM_ROW.fields,
      defaultPriority: FORM_ROW.defaultPriority
    });
    expect(body.data[0]).not.toHaveProperty('titleTemplate');
    expect(body.data[0]).not.toHaveProperty('orgId');
    expect(body.data[0]).not.toHaveProperty('partnerId');
    expect(body.data[0]).not.toHaveProperty('showInPortal');
  });

  it('returns { data: [] } when the service returns no forms', async () => {
    listTicketFormsForOrgMock.mockResolvedValue([]);

    const res = await app.request('/tickets/forms', {
      headers: { Authorization: 'Bearer portal-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ data: [] });
  });
});

describe('GET /tickets/usage', () => {
  beforeEach(() => vi.clearAllMocks());

  afterEach(() => vi.useRealTimers());

  const noDataUsage = {
    asOf: '2026-09-02T12:00:00.000Z',
    month: '2026-09',
    timezone: 'America/Denver',
    dataStatus: 'no_data',
    totals: {
      billed: { minutes: 0, hours: 0 },
      toBeBilled: { minutes: 0, hours: 0 },
      coveredByContract: { minutes: 0, hours: 0 },
      pendingReview: { minutes: 0, hours: 0 },
    },
    tickets: [],
  };

  it('passes only the session org and portal user to the aggregator', async () => {
    supportUsageForOrgMock.mockResolvedValue(noDataUsage);

    const response = await buildApp(PORTAL_USER, 'America/Denver').request(
      '/tickets/usage?month=2026-09',
    );

    expect(response.status).toBe(200);
    expect(supportUsageForOrgMock).toHaveBeenCalledWith({
      orgId: 'o-1',
      month: '2026-09',
      timezone: 'America/Denver',
      portalUserId: 'pu-1',
    });
  });

  it('rejects an invalid month before calling the service', async () => {
    const response = await buildApp(PORTAL_USER, 'America/Denver').request(
      '/tickets/usage?month=2026-13',
    );

    expect(response.status).toBe(400);
    expect(supportUsageForOrgMock).not.toHaveBeenCalled();
  });

  it('registers the literal route before /tickets/:id and defaults the month in the org timezone', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T05:30:00.000Z'));
    supportUsageForOrgMock.mockResolvedValue(noDataUsage);

    const response = await buildApp(PORTAL_USER, 'America/Denver').request('/tickets/usage');

    expect(response.status).toBe(200);
    expect(supportUsageForOrgMock).toHaveBeenCalledWith({
      orgId: 'o-1',
      month: '2026-09',
      timezone: 'America/Denver',
      portalUserId: 'pu-1',
    });
    expect(supportUsageForOrgMock).toHaveBeenCalledTimes(1);
  });
});

// ── GET /tickets/forms — mount-wiring regression (auth-prefix coverage) ───────
//
// routes/portal/index.ts protects the ticket router with
// `portalRoutes.use('/tickets/*', portalAuthMiddleware)` — a `/tickets/*`
// prefix, NOT a blanket `use('*')` like buildApp() above. A forms route
// registered outside that prefix (the original `/ticket-forms` path) ships
// with NO auth in production and 500s on the missing portalAuth context.
// This suite wires the app the way index.ts ACTUALLY mounts it (same
// use-prefix + route('/') calls, with a portalAuthMiddleware stand-in that
// 401s without a session) so the auth-prefix coverage of the forms route is
// asserted structurally, not assumed.
describe('GET /tickets/forms — index.ts mount wiring', () => {
  function buildMountedApp() {
    const app = new Hono();
    // Verbatim shape of routes/portal/index.ts: prefix-scoped auth middleware,
    // then the router mounted at '/'. The stub mirrors portalAuthMiddleware's
    // contract: 401 without a session credential, portalAuth set otherwise.
    app.use('/tickets/*', async (c, next) => {
      if (!c.req.header('Authorization')) {
        return c.json({ error: 'Authentication required' }, 401);
      }
      c.set('portalAuth' as never, { user: PORTAL_USER, token: 'tok-1', authMethod: 'bearer', timezone: 'UTC' });
      await next();
    });
    app.route('/', ticketRoutes);
    return app;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    dbSelectMock.mockImplementation(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([{ partnerId: 'p-1' }]))
        }))
      }))
    }));
  });

  it('WITHOUT a session: 401 — proves the /tickets/* auth prefix covers the forms route', async () => {
    const app = buildMountedApp();
    const res = await app.request('/tickets/forms');
    expect(res.status).toBe(401);
    expect(listTicketFormsForOrgMock).not.toHaveBeenCalled();
  });

  it('WITH a session: 200 slim payload — proves /tickets/forms is not swallowed by the /tickets/:id matcher', async () => {
    listTicketFormsForOrgMock.mockResolvedValue([FORM_ROW]);
    const app = buildMountedApp();
    const res = await app.request('/tickets/forms', {
      headers: { Authorization: 'Bearer portal-token' }
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { data: Record<string, unknown>[] };
    expect(body.data[0]).toEqual({
      id: FORM_ROW.id,
      name: FORM_ROW.name,
      description: FORM_ROW.description,
      categoryId: FORM_ROW.categoryId,
      fields: FORM_ROW.fields,
      defaultPriority: FORM_ROW.defaultPriority
    });
  });
});

// ── POST /tickets — B1 fix: delegates to createTicket ────────────────────────

const CREATED_AT = new Date('2026-01-15T10:00:00Z');
const UPDATED_AT = new Date('2026-01-15T10:00:00Z');

const CREATED_TICKET = {
  id: 'tk-new-1',
  ticketNumber: 'ABCDE12345',
  subject: 'Printer not working',
  description: 'It makes a clicking noise',
  status: 'new' as const,
  priority: 'normal' as const,
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
  orgId: 'o-1',
  partnerId: 'p-1',
  internalNumber: 'T-2026-0001',
};

function buildPostApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('portalAuth' as never, { user: PORTAL_USER, token: 'tok-1', authMethod: 'bearer', timezone: 'UTC' });
    await next();
  });
  app.route('/', ticketRoutes);
  return app;
}

describe('POST /tickets — delegates to createTicket', () => {
  let app: ReturnType<typeof buildPostApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildPostApp();
    createTicketMock.mockResolvedValue(CREATED_TICKET);
  });

  it('calls createTicket with source: portal and mapped submitter fields', async () => {
    const res = await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Printer not working', description: 'It makes a clicking noise' })
    });

    expect(res.status).toBe(201);
    expect(createTicketMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: PORTAL_USER.orgId,
        subject: 'Printer not working',
        description: 'It makes a clicking noise',
        source: 'portal',
        submittedBy: PORTAL_USER.id,
        submitterEmail: PORTAL_USER.email,
        submitterName: PORTAL_USER.name,
        // W03: a portal login is a verified requester.
        requesterVerification: 'portal_user',
      }),
      expect.objectContaining({ kind: 'portal_user', portalUserId: PORTAL_USER.id })
    );
  });

  // #8883 W5 T5.4: an untouched portal priority is not an explicit choice, so
  // a routing rule may set it; the service still defaults to 'normal'.
  it('passes priority through only when the customer chose one (no schema default)', async () => {
    await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'No priority', description: 'untouched' })
    });
    expect(createTicketMock.mock.calls.at(-1)![0].priority).toBeUndefined();

    await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Chosen', description: 'touched', priority: 'high' })
    });
    expect(createTicketMock.mock.calls.at(-1)![0].priority).toBe('high');
  });

  it('returns the same response shape as before (id, ticketNumber, subject, description, status, priority, createdAt, updatedAt)', async () => {
    const res = await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Printer not working', description: 'It clicks' })
    });

    expect(res.status).toBe(201);
    const body = await res.json() as { ticket: Record<string, unknown> };
    expect(body).toHaveProperty('ticket');
    expect(body.ticket).toMatchObject({
      id: CREATED_TICKET.id,
      // #12865: the customer-facing number is the T-number.
      ticketNumber: CREATED_TICKET.internalNumber,
      subject: CREATED_TICKET.subject,
      description: CREATED_TICKET.description,
      status: CREATED_TICKET.status,
      priority: CREATED_TICKET.priority,
    });
    // Ensure no extra fields from the service row bleed into the portal response
    expect(body.ticket).not.toHaveProperty('partnerId');
    expect(body.ticket).not.toHaveProperty('orgId');
  });

  it('forwards TicketServiceError status and message to the client', async () => {
    const { TicketServiceError } = await import('../../services/ticketService');
    createTicketMock.mockRejectedValue(new TicketServiceError('Organization not found', 404));

    const res = await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Test', description: 'Something broke' })
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(/organization not found/i);
  });

  it('answers 409 with the code when the service desk is off', async () => {
    const { TicketServiceError } = await import('../../services/ticketService');
    createTicketMock.mockRejectedValue(new (TicketServiceError as any)('Service Management is turned off for this partner', 409, 'service_management_off'));

    const res = await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Test', description: 'Something broke' })
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Service Management is turned off for this partner', code: 'service_management_off' });
  });

  // ── Task 4: form-aware create ──────────────────────────────────────────────

  it('passes formId and formResponses through to createTicket', async () => {
    const FORM_ID = '3f2f1d8e-1111-4222-8333-444455556677';
    const res = await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ formId: FORM_ID, formResponses: { model: 'HP LaserJet' } })
    });

    expect(res.status).toBe(201);
    expect(createTicketMock).toHaveBeenCalledWith(
      expect.objectContaining({
        formId: FORM_ID,
        formResponses: { model: 'HP LaserJet' },
        source: 'portal'
      }),
      expect.objectContaining({ kind: 'portal_user', portalUserId: PORTAL_USER.id })
    );
  });

  it('rejects formResponses without formId with a 400 (schema-level, before createTicket is called)', async () => {
    const res = await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ formResponses: { model: 'HP LaserJet' } })
    });

    expect(res.status).toBe(400);
    expect(createTicketMock).not.toHaveBeenCalled();
  });

  it('accepts a form-only submission with no subject/description', async () => {
    const FORM_ID = '3f2f1d8e-1111-4222-8333-444455556677';
    const res = await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ formId: FORM_ID, formResponses: { model: 'HP LaserJet' } })
    });

    expect(res.status).toBe(201);
    expect(createTicketMock).toHaveBeenCalledWith(
      expect.objectContaining({ formId: FORM_ID, subject: undefined, description: undefined }),
      expect.anything()
    );
  });

  it('accepts a legacy submission (subject + description, no form) unchanged', async () => {
    const res = await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Printer not working', description: 'It clicks' })
    });

    expect(res.status).toBe(201);
    expect(createTicketMock).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: 'Printer not working',
        description: 'It clicks',
        formId: undefined,
        formResponses: undefined
      }),
      expect.anything()
    );
  });

  it('rejects a blank subject with no formId with a 400', async () => {
    const res = await app.request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: '   ', description: 'It clicks' })
    });

    expect(res.status).toBe(400);
    expect(createTicketMock).not.toHaveBeenCalled();
  });
});

// ── POST /tickets/:id/comments — sweep 2026-09-08 G5-5 ───────────────────────

describe('POST /tickets/:id/comments', () => {
  let app: ReturnType<typeof buildApp>;

  // What GET /tickets/:id selects per comment (see the comments query above):
  // id, authorName, authorType, content, createdAt. The immediate POST
  // response must carry the same shape so the reply's "Your IT team" badge
  // (apps/portal — c.authorType !== 'portal') is correct without a reload.
  const COMMENT_FIXTURE = {
    id: 'cccccccc-1111-2222-3333-444455556666',
    authorName: PORTAL_USER.name,
    authorType: 'portal',
    senderPortalUserId: PORTAL_USER.id,
    content: 'Still happening',
    createdAt: new Date('2026-09-08T00:00:00.000Z'),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildApp();

    // Ticket ownership lookup: .select({id}).from(tickets).where().limit(1)
    dbSelectMock.mockImplementation(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([{ id: TICKET_ID }]))
        }))
      }))
    }));

    // Projects the REAL `.returning({...})` argument against the fixture —
    // exactly like Postgres would: a projection key the route forgot to ask
    // for is simply ABSENT from the row, not present-with-undefined. A mock
    // that instead always returned the full fixture object would stay green
    // even if the route's `.returning()` selection regressed.
    vi.mocked(db.insert).mockImplementation(() => ({
      values: vi.fn(() => ({
        returning: vi.fn((columns: Record<string, unknown>) => {
          const row: Record<string, unknown> = {};
          for (const key of Object.keys(columns)) {
            row[key] = (COMMENT_FIXTURE as Record<string, unknown>)[key];
          }
          return Promise.resolve([row]);
        })
      }))
    }) as never);
  });

  it('includes authorType in the immediate response', async () => {
    // Without this, the portal UI defaulted a customer's own just-posted
    // reply to the "Your IT team" badge until the next full reload re-fetched
    // it from GET /tickets/:id, whose comments query DOES select authorType.
    const res = await app.request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'Still happening' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as { comment: Record<string, unknown> };
    expect(body.comment).toHaveProperty('authorType', 'portal');
  });

  // #8972 W0: the ticket row is locked first, and a ticket soft-deleted under
  // the lock answers 404 without inserting.
  it('locks the ticket row before inserting the comment', async () => {
    const res = await app.request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'Still happening' }),
    });
    expect(res.status).toBe(201);
    expect(lockTicketForWriteMock).toHaveBeenCalledWith(expect.anything(), TICKET_ID);
  });

  it('404s without inserting when the locked ticket is soft-deleted', async () => {
    lockTicketForWriteMock.mockResolvedValueOnce({
      id: TICKET_ID, orgId: 'o-1', partnerId: 'p-1', status: 'open', deletedAt: new Date(), workKind: 'support',
    });
    const res = await app.request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'x' }),
    });
    expect(res.status).toBe(404);
    expect(db.insert).not.toHaveBeenCalled();
  });

  /**
   * author_type alone cannot tell a customer's emailed reply from a
   * technician's own reply linked through the Outlook add-in — both are stored
   * as 'email' (services/inboundEmail/emailComments.ts hardcodes it). Only the
   * resolved portal sender separates them, so the portal's "Customer email"
   * badge keys on this column. Dropping it from the projection would silently
   * relabel the IT team's reply as the customer's.
   */
  it('includes senderPortalUserId in the immediate response', async () => {
    const res = await app.request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'Still happening' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as { comment: Record<string, unknown> };
    expect(body.comment).toHaveProperty('senderPortalUserId', PORTAL_USER.id);
  });

  it('still returns id, authorName, content, createdAt (no regression)', async () => {
    const res = await app.request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'Still happening' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json() as { comment: Record<string, unknown> };
    expect(body.comment).toMatchObject({
      id: COMMENT_FIXTURE.id,
      authorName: COMMENT_FIXTURE.authorName,
      content: COMMENT_FIXTURE.content,
    });
    expect(body.comment).toHaveProperty('createdAt');
  });

  it('404s when the ticket does not belong to the portal user', async () => {
    dbSelectMock.mockImplementation(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([])) }))
      }))
    }));

    const res = await app.request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'x' }),
    });

    expect(res.status).toBe(404);
    expect(announceCustomerCommentMock).not.toHaveBeenCalled();
  });

  // #4176 W02: a customer's portal reply raises the same inbound event and
  // ticket.commented outbox row as an emailed reply (AI triage, webhooks,
  // automations and flows see it; the requester is never mailed their own text).
  describe('announces the reply as an inbound customer comment (#4176 W02)', () => {
    const post = (content = 'Still happening') => app.request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content }),
    });

    it('#14083: touches the locked ticket after a portal reply', async () => {
      expect((await post()).status).toBe(201);
      expect(touchMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), TICKET_ID);
    });

    it.each([
      { status: 404, deletedAt: new Date(), mergedIntoTicketId: null },
      { status: 409, deletedAt: null, mergedIntoTicketId: 'dddddddd-1111-4222-8333-444455556666' },
    ])('#14083: leaves the ticket untouched on $status', async ({ status, deletedAt, mergedIntoTicketId }) => {
      const locked = {
        id: TICKET_ID, orgId: 'o-1', partnerId: 'p-1', status: 'open', workKind: 'support',
        deletedAt, mergedIntoTicketId,
      };
      lockTicketForWriteMock.mockResolvedValueOnce(locked);
      const res = await post();
      expect(res.status).toBe(status);
      if (status === 409) expect(await res.json()).toMatchObject({ code: 'TICKET_MERGED' });
      expect(touchMock).not.toHaveBeenCalled();
    });

    it('announces the new comment once, on the locked ticket', async () => {
      const res = await post();
      expect(res.status).toBe(201);
      expect(replyMock).toHaveBeenCalledExactlyOnceWith({
        ticketId: TICKET_ID, orgId: 'o-1', commentId: COMMENT_FIXTURE.id,
        previousTicketId: null, channel: 'portal', liveUserId: null,
      });
      expect(announceCustomerCommentMock).toHaveBeenCalledBefore(replyMock);
      expect(announceCustomerCommentMock).toHaveBeenCalledTimes(1);
      expect(announceCustomerCommentMock).toHaveBeenCalledWith({
        ticketId: TICKET_ID,
        orgId: 'o-1',
        partnerId: 'p-1',
        commentId: COMMENT_FIXTURE.id,
        originPrincipalKind: 'user',
        originPrincipalId: null,
      });
    });

    it('takes the org and partner from the locked row', async () => {
      lockTicketForWriteMock.mockResolvedValueOnce({
        id: TICKET_ID, orgId: 'o-1', partnerId: null, status: 'open', deletedAt: null, workKind: 'support',
      } as never);
      const res = await post();
      expect(res.status).toBe(201);
      expect(announceCustomerCommentMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'o-1', partnerId: null }));
    });

    it('announces nothing when the locked ticket is soft-deleted (404)', async () => {
      lockTicketForWriteMock.mockResolvedValueOnce({
        id: TICKET_ID, orgId: 'o-1', partnerId: 'p-1', status: 'open', deletedAt: new Date(), workKind: 'support',
      });
      const res = await post('x');
      expect(res.status).toBe(404);
      expect(announceCustomerCommentMock).not.toHaveBeenCalled();
    });

    it('announces nothing when the locked ticket left the portal user\'s org (404)', async () => {
      lockTicketForWriteMock.mockResolvedValueOnce({
        id: TICKET_ID, orgId: 'o-2', partnerId: 'p-1', status: 'open', deletedAt: null, workKind: 'support',
      });
      const res = await post('x');
      expect(res.status).toBe(404);
      expect(announceCustomerCommentMock).not.toHaveBeenCalled();
    });

    it('announces nothing on a merged tombstone (409 TICKET_MERGED)', async () => {
      lockTicketForWriteMock.mockResolvedValueOnce({
        id: TICKET_ID, orgId: 'o-1', partnerId: 'p-1', status: 'open', deletedAt: null, workKind: 'support',
        mergedIntoTicketId: 'dddddddd-1111-4222-8333-444455556666',
      } as never);
      const res = await post('x');
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TICKET_MERGED' });
      expect(db.insert).not.toHaveBeenCalled();
      expect(announceCustomerCommentMock).not.toHaveBeenCalled();
    });

    it('announces nothing when the CSRF check refuses the post (403)', async () => {
      vi.mocked(validatePortalCookieCsrfRequest).mockReturnValueOnce('CSRF validation failed');
      const res = await post('x');
      expect(res.status).toBe(403);
      expect(announceCustomerCommentMock).not.toHaveBeenCalled();
    });

    it('announces nothing when the insert returns no row (500)', async () => {
      vi.mocked(db.insert).mockImplementationOnce(() => ({
        values: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([])) })),
      }) as never);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await post('x');
        expect(res.status).toBe(500);
      } finally {
        errorSpy.mockRestore();
      }
      expect(announceCustomerCommentMock).not.toHaveBeenCalled();
    });

    // The announce runs inside the portal request transaction: a failed outbox
    // insert must fail the request (and so roll the comment back), never answer
    // 201 for a reply nobody downstream will see.
    it('a failed announce fails the request instead of answering 201', async () => {
      announceCustomerCommentMock.mockRejectedValueOnce(new Error('outbox insert failed'));
      const res = await post();
      expect(res.status).toBe(500);
      expect(writePortalAudit).not.toHaveBeenCalled();
    });
  });
});

// ── PATCH /tickets/:id/comments/:commentId — Task 7 ──────────────────────────

describe('portal PATCH /tickets/:id/comments/:commentId', () => {
  let app: ReturnType<typeof buildApp>;

  const UPDATED_COMMENT = {
    id: COMMENT_ID,
    content: 'fixed typo',
    editedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildApp();
    // Default: window open
    portalCommentMutableMock.mockResolvedValue({ ok: true });
    editTicketCommentMock.mockResolvedValue(UPDATED_COMMENT);
  });

  it('edits own reply when window is open — 200', async () => {
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'fixed typo' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { comment: Record<string, unknown> };
    expect(body.comment).toMatchObject({ id: COMMENT_ID, content: 'fixed typo' });
  });

  it('calls portalCommentMutable with (commentId, portalUserId)', async () => {
    await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'fixed typo' }),
    });
    expect(portalCommentMutableMock).toHaveBeenCalledWith(COMMENT_ID, PORTAL_USER.id);
  });

  it('calls editTicketComment with canManageAny: true after ownership is proven', async () => {
    await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'fixed typo' }),
    });
    expect(editTicketCommentMock).toHaveBeenCalledWith(
      COMMENT_ID,
      { content: 'fixed typo' },
      expect.objectContaining({ kind: 'portal_user', portalUserId: PORTAL_USER.id }),
      { canManageAny: true, expectedTicketId: TICKET_ID }
    );
  });

  it('writes portal audit on success', async () => {
    await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'fixed typo' }),
    });
    expect(writePortalAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'portal.ticket.comment.edit',
        resourceType: 'ticket_comment',
        resourceId: COMMENT_ID,
      })
    );
  });

  it('409s once staff has replied (staff_replied)', async () => {
    portalCommentMutableMock.mockResolvedValue({ ok: false, reason: 'staff_replied' });
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'too late' }),
    });
    expect(res.status).toBe(409);
  });

  it('409s with the same answer when a support reply lands before the edit takes the ticket', async () => {
    const { TicketServiceError } = await import('../../services/ticketService');
    editTicketCommentMock.mockRejectedValueOnce(new (TicketServiceError as any)('Support has already responded', 409, 'STAFF_REPLIED'));
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'too late' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This reply can no longer be edited — support has already responded.' });
    expect(writePortalAudit).not.toHaveBeenCalled();
  });

  it('404s on another user\'s comment (not_author)', async () => {
    portalCommentMutableMock.mockResolvedValue({ ok: false, reason: 'not_author' });
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'x' }),
    });
    expect(res.status).toBe(404);
  });

  it('404s when comment not found (not_found)', async () => {
    portalCommentMutableMock.mockResolvedValue({ ok: false, reason: 'not_found' });
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'x' }),
    });
    expect(res.status).toBe(404);
  });

  it('403s on CSRF failure', async () => {
    vi.mocked(validatePortalCookieCsrfRequest).mockReturnValueOnce('csrf token mismatch');
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'x' }),
    });
    expect(res.status).toBe(403);
  });

  it('rejects content exceeding 5000 chars with 400 (portal cap)', async () => {
    // Portal create caps content at 5000; portal edit must enforce the same cap
    // even though the shared editCommentSchema allows 50k. Staff edit stays at 50k.
    const overLimit = 'a'.repeat(5001);
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: overLimit }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(/5000/);
    // editTicketComment must NOT have been called — rejection happens before service
    expect(editTicketCommentMock).not.toHaveBeenCalled();
  });

  it('accepts content of exactly 5000 chars (at boundary)', async () => {
    const atLimit = 'b'.repeat(5000);
    editTicketCommentMock.mockResolvedValueOnce({ id: COMMENT_ID, content: atLimit, editedAt: new Date() });
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: atLimit }),
    });
    expect(res.status).toBe(200);
  });
});

// ── DELETE /tickets/:id/comments/:commentId — Task 7 ─────────────────────────

describe('portal DELETE /tickets/:id/comments/:commentId', () => {
  let app: ReturnType<typeof buildApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildApp();
    // Default: window open
    portalCommentMutableMock.mockResolvedValue({ ok: true });
    deleteTicketCommentMock.mockResolvedValue({ id: COMMENT_ID });
  });

  it('deletes own reply when window is open — 200', async () => {
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: portalJsonHeaders,
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean };
    expect(body.success).toBe(true);
  });

  it('calls portalCommentMutable with (commentId, portalUserId)', async () => {
    await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: portalJsonHeaders,
    });
    expect(portalCommentMutableMock).toHaveBeenCalledWith(COMMENT_ID, PORTAL_USER.id);
  });

  it('calls deleteTicketComment with canManageAny: true after ownership is proven', async () => {
    await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: portalJsonHeaders,
    });
    expect(deleteTicketCommentMock).toHaveBeenCalledWith(
      COMMENT_ID,
      expect.objectContaining({ kind: 'portal_user', portalUserId: PORTAL_USER.id }),
      { canManageAny: true, expectedTicketId: TICKET_ID }
    );
  });

  it('writes portal audit on success', async () => {
    await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: portalJsonHeaders,
    });
    expect(writePortalAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'portal.ticket.comment.delete',
        resourceType: 'ticket_comment',
        resourceId: COMMENT_ID,
      })
    );
  });

  it('409s once staff has replied (staff_replied)', async () => {
    portalCommentMutableMock.mockResolvedValue({ ok: false, reason: 'staff_replied' });
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: portalJsonHeaders,
    });
    expect(res.status).toBe(409);
  });

  it('409s with the same answer when a support reply lands before the delete takes the ticket', async () => {
    const { TicketServiceError } = await import('../../services/ticketService');
    deleteTicketCommentMock.mockRejectedValueOnce(new (TicketServiceError as any)('Support has already responded', 409, 'STAFF_REPLIED'));
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: portalJsonHeaders,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This reply can no longer be deleted — support has already responded.' });
    expect(writePortalAudit).not.toHaveBeenCalled();
  });

  it('404s on another user\'s comment (not_author)', async () => {
    portalCommentMutableMock.mockResolvedValue({ ok: false, reason: 'not_author' });
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: portalJsonHeaders,
    });
    expect(res.status).toBe(404);
  });

  it('404s when comment not found (not_found)', async () => {
    portalCommentMutableMock.mockResolvedValue({ ok: false, reason: 'not_found' });
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: portalJsonHeaders,
    });
    expect(res.status).toBe(404);
  });

  it('403s on CSRF failure', async () => {
    vi.mocked(validatePortalCookieCsrfRequest).mockReturnValueOnce('csrf token mismatch');
    const res = await app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: portalJsonHeaders,
    });
    expect(res.status).toBe(403);
  });
});

// ── portalTicketsEnabledMiddleware — #2345 enable_tickets enforcement ─────────
//
// The per-org `portal_branding.enable_tickets` toggle must gate EVERY portal
// ticket surface. The middleware is registered in routes/portal/index.ts on the
// same `/tickets/*` prefix as portalAuthMiddleware; this suite wires the app the
// way index.ts actually mounts it (prefix-scoped middleware + route('/')) so the
// prefix coverage — including GET /tickets/forms — is asserted structurally.
describe('portalTicketsEnabledMiddleware — enable_tickets gate (#2345)', () => {
  function buildGatedApp() {
    const app = new Hono();
    app.use('/tickets/*', async (c, next) => {
      c.set('portalAuth' as never, { user: PORTAL_USER, token: 'tok-1', authMethod: 'bearer', timezone: 'UTC' });
      await next();
    });
    app.use('/tickets/*', portalTicketsEnabledMiddleware);
    app.route('/', ticketRoutes);
    return app;
  }

  /**
   * First db.select call is the middleware's branding lookup
   * (.from(portalBranding).where(orgId).limit(1)) → returns brandingRows.
   * Subsequent calls resolve generically so a passing request can complete
   * (list count/data, forms partnerId lookup, ...).
   */
  function setupBrandingMock(brandingRows: object[]) {
    let callCount = 0;
    dbSelectMock.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              limit: vi.fn(() => Promise.resolve(brandingRows))
            }))
          }))
        };
      }
      // Generic chain: supports .from().where().limit() and the GET /tickets
      // list shape .from().leftJoin().where().orderBy().limit().offset().
      const terminal = Promise.resolve([]);
      const chain: Record<string, unknown> = {};
      for (const m of ['from', 'leftJoin', 'where', 'orderBy', 'limit']) {
        chain[m] = vi.fn(() => chain);
      }
      chain.offset = vi.fn(() => terminal);
      (chain as { then: unknown }).then = terminal.then.bind(terminal);
      return chain;
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('enableTickets=false → 403 with a clear message on GET /tickets', async () => {
    setupBrandingMock([{ enableTickets: false }]);
    const app = buildGatedApp();
    const res = await app.request('/tickets', {
      headers: { Authorization: 'Bearer portal-token' }
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe('Ticketing is not enabled for this portal');
    // Machine-readable code — the portal pages key their redirect on this so
    // other 403s (e.g. "Account is not active") are not misread as "disabled".
    expect(body.code).toBe('PORTAL_TICKETS_DISABLED');
  });

  it('enableTickets=false → 403 on POST /tickets (mutations gated, createTicket never called)', async () => {
    setupBrandingMock([{ enableTickets: false }]);
    const app = buildGatedApp();
    const res = await app.request('/tickets', {
      method: 'POST',
      headers: portalJsonHeaders,
      body: JSON.stringify({ subject: 'Printer broken', description: 'It makes a loud clicking noise now', priority: 'normal' })
    });
    expect(res.status).toBe(403);
    expect(createTicketMock).not.toHaveBeenCalled();
  });

  it('enableTickets=false → 403 on GET /tickets/forms (Phase 2 intake endpoint is covered by the prefix)', async () => {
    setupBrandingMock([{ enableTickets: false }]);
    const app = buildGatedApp();
    const res = await app.request('/tickets/forms', {
      headers: { Authorization: 'Bearer portal-token' }
    });
    expect(res.status).toBe(403);
    expect(listTicketFormsForOrgMock).not.toHaveBeenCalled();
  });

  it('enableTickets=false → 403 on GET /tickets/:id and comment mutations', async () => {
    setupBrandingMock([{ enableTickets: false }]);
    let app = buildGatedApp();
    const detail = await app.request(`/tickets/${TICKET_ID}`, {
      headers: { Authorization: 'Bearer portal-token' }
    });
    expect(detail.status).toBe(403);

    setupBrandingMock([{ enableTickets: false }]);
    app = buildGatedApp();
    const comment = await app.request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: portalJsonHeaders,
      body: JSON.stringify({ content: 'hello' })
    });
    expect(comment.status).toBe(403);
  });

  it('enableTickets=true → passes through (200 on GET /tickets)', async () => {
    setupBrandingMock([{ enableTickets: true }]);
    const app = buildGatedApp();
    const res = await app.request('/tickets', {
      headers: { Authorization: 'Bearer portal-token' }
    });
    expect(res.status).toBe(200);
  });

  it('NO branding row → fail-open, ticketing stays enabled (200 on GET /tickets)', async () => {
    setupBrandingMock([]);
    const app = buildGatedApp();
    const res = await app.request('/tickets', {
      headers: { Authorization: 'Bearer portal-token' }
    });
    expect(res.status).toBe(200);
  });

  // #8973 W4 Gate B1: POST /tickets is a self-managed DB-context route — portal
  // auth opens no request transaction for it — so the gate itself must open the
  // org context (with currentPartnerId, for the partner-wide SELECT branch the
  // calendar resolver reads through) BEFORE its branding read. A contextless
  // read sees no portal_branding row and would fail OPEN.
  describe('self-managed portal create (no ambient DB context)', () => {
    // Mounted at the real prefix: the gate keys on the registry's full path.
    function buildSelfManagedApp(partnerId: string | null = 'p-1') {
      const portal = new Hono();
      portal.use('/tickets/*', async (c, next) => {
        c.set('portalAuth' as never, { user: PORTAL_USER, partnerId, token: 'tok-1', authMethod: 'bearer', timezone: 'UTC' });
        await next();
      });
      portal.use('/tickets/*', portalTicketsEnabledMiddleware);
      portal.route('/', ticketRoutes);
      return new Hono().route('/api/v1/portal', portal);
    }

    beforeEach(() => {
      dbContextState.open = null;
      withDbAccessContextMock.mockImplementation(async (ctx: Record<string, unknown>, fn: () => Promise<unknown>) => {
        dbContextState.open = ctx;
        try {
          return await fn();
        } finally {
          dbContextState.open = null;
        }
      });
    });
    const createBody = JSON.stringify({ subject: 'Printer broken', description: 'It makes a loud clicking noise now', priority: 'normal' });

    it('opens the org context with currentPartnerId before the branding read, and creates inside it', async () => {
      const seenAtBrandingRead: Array<Record<string, unknown> | null> = [];
      let seenAtCreate: Record<string, unknown> | null = null;
      dbSelectMock.mockImplementation(() => {
        seenAtBrandingRead.push(dbContextState.open);
        return { from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([])) })) })) };
      });
      createTicketMock.mockImplementation(async () => {
        seenAtCreate = dbContextState.open;
        return { id: 't-1', ticketNumber: 'T-1', subject: 'Printer broken', description: null, status: 'new', priority: 'normal', ticketType: 'incident', createdAt: new Date(), updatedAt: new Date() };
      });
      const res = await buildSelfManagedApp().request('/api/v1/portal/tickets', { method: 'POST', headers: portalJsonHeaders, body: createBody });
      expect(res.status).toBe(201);
      const expected = { scope: 'organization', orgId: 'o-1', accessibleOrgIds: ['o-1'], accessiblePartnerIds: [], userId: null, currentPartnerId: 'p-1' };
      expect(seenAtBrandingRead[0]).toEqual(expected);
      expect(seenAtCreate).toEqual(expected);
      expect(withDbAccessContextMock).toHaveBeenCalledTimes(1);
    });

    it('ticketing disabled still refuses a self-managed portal create', async () => {
      setupBrandingMock([{ enableTickets: false }]);
      const res = await buildSelfManagedApp().request('/api/v1/portal/tickets', { method: 'POST', headers: portalJsonHeaders, body: createBody });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('PORTAL_TICKETS_DISABLED');
      expect(createTicketMock).not.toHaveBeenCalled();
    });

    it('a portal session with no owning partner is refused (never a context without the partner)', async () => {
      setupBrandingMock([]);
      const res = await buildSelfManagedApp(null).request('/api/v1/portal/tickets', { method: 'POST', headers: portalJsonHeaders, body: createBody });
      expect(res.status).toBe(403);
      expect(withDbAccessContextMock).not.toHaveBeenCalled();
      expect(createTicketMock).not.toHaveBeenCalled();
    });
  });

  it('mounted without portalAuth (misordered use()) → explicit 401, not a TypeError 500', async () => {
    setupBrandingMock([{ enableTickets: false }]);
    const app = new Hono();
    // Deliberately NO auth middleware before the gate — simulates a future
    // index.ts refactor reordering the use() calls.
    app.use('/tickets/*', portalTicketsEnabledMiddleware);
    app.route('/', ticketRoutes);
    const res = await app.request('/tickets');
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// W08 #3902 — portal attachment read path. The leak cases come first because
// they are the point of the task.
// ---------------------------------------------------------------------------
describe('portal ticket attachments (W08 #3902)', () => {
  const ATT_ID = 'aaaabbbb-cccc-4ddd-8eee-ffff00001111';
  const SHA = 'e'.repeat(64);
  let app: ReturnType<typeof buildApp>;
  let attachmentWhereArgs: unknown[] = [];
  let ticketWhereArgs: unknown[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    attachmentWhereArgs = [];
    ticketWhereArgs = [];
    app = buildApp();
    openBytesMock.mockResolvedValue({ body: Buffer.from('bytes'), contentLength: 5 });
  });

  /** Detail: ticket lookup (leftJoin) -> comments -> attachments. */
  function rigDetail(commentsRows: object[], attachmentRows: object[]) {
    let n = 0;
    dbSelectMock.mockImplementation(() => {
      n++;
      if (n === 1) {
        return { from: vi.fn(() => ({ leftJoin: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([TICKET_ROW])) })) })) })) };
      }
      if (n === 2) {
        return { from: vi.fn(() => ({ innerJoin: vi.fn().mockReturnThis(), where: vi.fn(() => ({ orderBy: vi.fn(() => Promise.resolve(commentsRows)) })) })) };
      }
      return {
        from: vi.fn(() => ({
          where: vi.fn((...args: unknown[]) => {
            attachmentWhereArgs = args;
            return Promise.resolve(attachmentRows);
          }),
        })),
      };
    });
  }

  /** Content: ticket lookup -> attachment+comment innerJoin lookup. */
  function rigContent(ticketRows: object[], joinRows: object[]) {
    let n = 0;
    dbSelectMock.mockImplementation(() => {
      n++;
      if (n === 1) {
        return {
          from: vi.fn(() => ({
            where: vi.fn((...args: unknown[]) => {
              ticketWhereArgs = args;
              return { limit: vi.fn(() => Promise.resolve(ticketRows)) };
            }),
          })),
        };
      }
      return {
        from: vi.fn(() => ({
          innerJoin: vi.fn(() => ({
            where: vi.fn((...args: unknown[]) => {
              attachmentWhereArgs = args;
              return { limit: vi.fn(() => Promise.resolve(joinRows)) };
            }),
          })),
        })),
      };
    });
  }

  /** Pull the bound parameter values out of a drizzle SQL tree (no JSON.stringify:
   *  drizzle column objects are circular). */
  function collectSqlParamValues(node: unknown, out: unknown[] = []): unknown[] {
    if (node === null || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const item of node) collectSqlParamValues(item, out);
      return out;
    }
    const rec = node as Record<string, unknown>;
    if ('value' in rec && !('table' in rec)) out.push(rec.value);
    if (Array.isArray(rec.queryChunks)) collectSqlParamValues(rec.queryChunks, out);
    return out;
  }

  /**
   * Render a drizzle predicate back to text so the authz ladder itself can be
   * asserted.
   *
   * The rig resolves its fixture rows unconditionally — no mocked WHERE can
   * change what comes back — so a 404 test proves only that the fixture was
   * empty. This route has no JS branch to exercise either: every rung of the
   * ladder is a SQL condition. Asserting the predicate is therefore the only
   * thing that discriminates; without it, deleting `isPublic` from the route
   * leaves the whole suite green.
   *
   * The schema mock above gives each column a plain string ('orgId'), so a
   * mocked column lands in the tree as a BOUND VALUE rather than a column
   * reference — hence the column-name checks below go through
   * collectSqlParamValues, and only structural text (' is null') is matched
   * here.
   */
  function renderPredicate(node: unknown): string {
    if (node === null || node === undefined || typeof node !== 'object') return '';
    if (Array.isArray(node)) return node.map(renderPredicate).join('');
    const rec = node as Record<string, unknown>;
    if (Array.isArray(rec.queryChunks)) return renderPredicate(rec.queryChunks);
    // StringChunk: the literal SQL fragments (' = ', ' is null', ' and ').
    if (Array.isArray(rec.value) && rec.value.every((v) => typeof v === 'string')) {
      return (rec.value as string[]).join('');
    }
    // Column: has a name and belongs to a table.
    if (typeof rec.name === 'string' && 'table' in rec) return String(rec.name);
    if ('value' in rec) return `<${String(rec.value)}>`; // bound parameter
    return '';
  }

  const attRow = (over: Record<string, unknown> = {}) => ({
    id: ATT_ID, ticketId: TICKET_ID, commentId: 'c-1', contentType: 'image/png',
    byteSize: 5, originalFilename: 'photo.png', sha256: SHA, storageBackend: 'db',
    storageKey: null, data: Buffer.from('bytes'), createdAt: new Date(), ...over,
  });

  it('never lists an attachment whose parent comment is internal', async () => {
    // The comments query already filters isPublic/deletedAt; the attachment
    // query is keyed on THOSE ids, so an internal comment's attachment has no
    // comment id to hang off.
    rigDetail(
      [{ id: 'c-1', authorName: 'Tech', authorType: 'internal', content: 'public', createdAt: new Date() }],
      [{ id: ATT_ID, commentId: 'c-1', contentType: 'image/png', byteSize: 5, originalFilename: 'p.png', createdAt: new Date() }],
    );
    const res = await app.request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer t' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ticket.comments[0].attachments).toHaveLength(1);
    // The id set handed to the attachment query is exactly the public comments'
    // ids — nothing internal or soft-deleted can appear there.
    expect(collectSqlParamValues(attachmentWhereArgs)).toContain('c-1');
  });

  it('skips the attachment query entirely when there are no public comments', async () => {
    rigDetail([], []);
    const res = await app.request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer t' } });
    expect(res.status).toBe(200);
    expect((await res.json()).ticket.comments).toEqual([]);
    expect(attachmentWhereArgs).toEqual([]);
  });

  // NOTE: the three 404 cases below prove the ROUTE returns 404 for an empty
  // result set, not that the WHERE clause produces one — this rig resolves its
  // fixture rows unconditionally, and the schema mock above renders mocked
  // columns as plain strings that vanish from the SQL tree, so the org /
  // submitter / is_public / deleted_at rungs are NOT assertable here. They are
  // proven end-to-end against real Postgres in
  // src/__tests__/integration/ticketAttachmentsRls.integration.test.ts
  // ("portal attachment read path (REAL route, real Postgres)"), which drives
  // this handler itself (W08A review).
  it('404s the content route for a ticket the session did not submit', async () => {
    rigContent([], []);
    const res = await app.request(`/tickets/${TICKET_ID}/attachments/${ATT_ID}/content`, {
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(404);
    expect(openBytesMock).not.toHaveBeenCalled();
  });

  it('404s the content route when the attachment is on an internal or deleted comment', async () => {
    // The inner join + is_public/deleted_at filters yield no row.
    rigContent([TICKET_ROW], []);
    const res = await app.request(`/tickets/${TICKET_ID}/attachments/${ATT_ID}/content`, {
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(404);
    expect(openBytesMock).not.toHaveBeenCalled();
  });

  it('serves a public-comment attachment with the D7 headers and nosniff', async () => {
    rigContent([TICKET_ROW], [{ attachment: attRow() }]);
    const res = await app.request(`/tickets/${TICKET_ID}/attachments/${ATT_ID}/content`, {
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('ETag')).toBe(`"${SHA}"`);
    expect(res.headers.get('Content-Disposition')).toBe(`inline; filename="photo.png"; filename*=UTF-8''photo.png`);
  });

  // Execution plane W05 (#5716, spec §6.3) — an artifact-backed attachment is
  // the whole point of the attach-to-ticket flow: a technician puts a finding in
  // front of a CUSTOMER. This route serves that customer.
  it('serves an artifact-backed attachment, passing the attachment org to openBytes', async () => {
    // Without `artifactId` and `orgId` in the projection, openBytes reads both
    // as undefined and raises AttachmentExpiredError unconditionally — so every
    // artifact download 503s at the customer while the file is perfectly alive.
    rigContent([TICKET_ROW], [{
      attachment: attRow({
        storageBackend: 'artifact',
        storageKey: null,
        data: null,
        artifactId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        orgId: 'o-1',
      }),
    }]);
    const res = await app.request(`/tickets/${TICKET_ID}/attachments/${ATT_ID}/content`, {
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(200);
    expect(openBytesMock).toHaveBeenCalledWith(
      expect.objectContaining({ storageBackend: 'artifact', artifactId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
      { orgId: 'o-1' },
    );
  });

  it('answers 410, not 503, when the attachment artifact has expired', async () => {
    // A 503 tells the customer to retry something that will never work, and
    // fires a Sentry exception on every attempt. An expired file is a 410.
    const { AttachmentExpiredError } = await import('../../services/ticketAttachmentStorage');
    openBytesMock.mockRejectedValue(new AttachmentExpiredError());
    rigContent([TICKET_ROW], [{
      attachment: attRow({
        storageBackend: 'artifact', storageKey: null, data: null, artifactId: null, orgId: 'o-1',
      }),
    }]);
    const res = await app.request(`/tickets/${TICKET_ID}/attachments/${ATT_ID}/content`, {
      headers: { Authorization: 'Bearer t' },
    });
    expect(res.status).toBe(410);
    expect((await res.json()).error).toMatch(/expired/i);
  });

  it('304s on a matching If-None-Match without fetching the bytes', async () => {
    rigContent([TICKET_ROW], [{ attachment: attRow() }]);
    const res = await app.request(`/tickets/${TICKET_ID}/attachments/${ATT_ID}/content`, {
      headers: { Authorization: 'Bearer t', 'If-None-Match': `"${SHA}"` },
    });
    expect(res.status).toBe(304);
    expect(openBytesMock).not.toHaveBeenCalled();
  });

  it('keys the content route attachment lookup on THIS ticket, not the id alone', async () => {
    rigContent([TICKET_ROW], [{ attachment: attRow() }]);
    await app.request(`/tickets/${TICKET_ID}/attachments/${ATT_ID}/content`, {
      headers: { Authorization: 'Bearer t' },
    });
    // Without the ticket_id rung the route is an IDOR across every ticket in
    // the org: any attachment id reachable through any ticket the session did
    // submit. Both operands here are REAL ticketAttachments columns, so they
    // survive into the SQL tree and this assertion actually discriminates.
    const values = collectSqlParamValues(attachmentWhereArgs);
    expect(values).toContain(ATT_ID);
    expect(values).toContain(TICKET_ID);
    // A structural sanity check on the comment join's non-deleted rung.
    expect(renderPredicate(attachmentWhereArgs)).toMatch(/is null/);
  });

  it('503s (not 500s) when the object store faults, matching the technician route', async () => {
    rigContent([TICKET_ROW], [{ attachment: attRow({ storageBackend: 's3', storageKey: 'k', data: null }) }]);
    openBytesMock.mockRejectedValueOnce(new Error('s3 unreachable'));
    const res = await app.request(`/tickets/${TICKET_ID}/attachments/${ATT_ID}/content`, {
      headers: { Authorization: 'Bearer t' },
    });
    // A transport fault is retryable; an unhandled throw would surface to the
    // customer as a generic 500 and never reach Sentry from this route.
    expect(res.status).toBe(503);
  });

  it('the portal has no tickets:manage escape hatch — there is no override branch', async () => {
    rigContent([TICKET_ROW], []);
    const res = await app.request(`/tickets/${TICKET_ID}/attachments/${ATT_ID}/content`, {
      headers: { Authorization: 'Bearer t', 'X-Breeze-Permissions': 'tickets:manage' },
    });
    expect(res.status).toBe(404);
  });
});

// ── #3258 W03: portal ticket ownership is `login OR linked contact` ──────────
//
// Inbound email no longer mints a password-less portal_users row per sender —
// an emailed ticket carries `requester_contact_id` and NO `submitted_by` at
// all. Every read a portal customer performs therefore has to match on both,
// and it has to do so at ALL FOUR sites: miss one and the customer can list a
// ticket they cannot open, or open one they cannot comment on.
//
// Asserted on the COMPILED predicate. There is no JS branch here to exercise —
// each rung of the ladder is a SQL condition against a mock that resolves its
// fixture unconditionally — so a status-code test proves nothing, and a
// builder-tree probe cannot tell `requester_contact_id = $3` from
// `requester_contact_id = NULL` (which matches no row and reads like a working
// filter).
describe('portal ticket ownership — compiled WHERE at every read site', () => {
  let wheres: unknown[][] = [];

  /** One chain shape for every query in this file: each method returns the
   *  node, `.where()` records its arguments, and awaiting resolves the row. */
  function rigCapture() {
    wheres = [];
    dbSelectMock.mockImplementation(() => {
      const node: Record<string, unknown> = {};
      const passthrough = () => node;
      Object.assign(node, {
        from: passthrough,
        leftJoin: passthrough,
        innerJoin: passthrough,
        orderBy: passthrough,
        limit: passthrough,
        offset: passthrough,
        where: (...args: unknown[]) => {
          wheres.push(args);
          return node;
        },
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve([TICKET_ROW]).then(resolve, reject),
      });
      return node;
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    rigCapture();
  });

  const AUTH = { headers: { Authorization: 'Bearer portal-token' } };

  const sites: Array<[string, (app: ReturnType<typeof buildApp>) => unknown]> = [
    ['list', (app) => app.request('/tickets', AUTH)],
    ['detail', (app) => app.request(`/tickets/${TICKET_ID}`, AUTH)],
    [
      'comment POST',
      (app) =>
        app.request(`/tickets/${TICKET_ID}/comments`, {
          method: 'POST',
          headers: { ...AUTH.headers, ...portalJsonHeaders },
          body: JSON.stringify({ content: 'thanks' }),
        }),
    ],
    [
      'attachment content',
      (app) => app.request(`/tickets/${TICKET_ID}/attachments/${'aaaabbbb-cccc-4ddd-8eee-ffff00001111'}/content`, AUTH),
    ],
  ];

  it.each(sites)('%s: matches the linked contact as well as the login', async (_name, run) => {
    await run(buildApp(PORTAL_USER_WITH_CONTACT));

    expect(wheres.length).toBeGreaterThan(0);
    const { sql: predicate, params } = compileWhere(wheres[0]!);
    expect(predicate).toMatch(/"tickets"\."submitted_by" = \$\d/);
    expect(predicate).toMatch(/"tickets"\."requester_contact_id" = \$\d/);
    expect(predicate).toMatch(/\bor\b/i);
    // Bound to the SESSION's contact id — not to the ticket id, and not to a
    // literal that would silently match nothing.
    expect(params).toEqual(expect.arrayContaining([PORTAL_USER.id, CONTACT_ID]));
  });

  it.each(sites)('%s: omits the contact arm entirely for a contact-less login', async (_name, run) => {
    await run(buildApp(PORTAL_USER));

    expect(wheres.length).toBeGreaterThan(0);
    const { sql: predicate, params } = compileWhere(wheres[0]!);
    expect(predicate).toMatch(/"tickets"\."submitted_by" = \$\d/);
    // `eq(col, null)` compiles to `= NULL`, which is never true: a dead OR arm
    // that reads like a working filter to anyone auditing the query later.
    expect(predicate).not.toMatch(/requester_contact_id/);
    expect(params).not.toContain(null);
  });
});

// ── ticketType: read-only on the portal (#8596, #7900 W04) ───────────────────
// The portal SHOWS the type (badge) but never lets the customer choose it:
// create strips the key (plain z.object, never .strict()) and forwards explicit
// fields only, so a portal ticket always gets the service default. `tickets` in
// the schema mock is the real table, so the select projection is the real one.

describe('portal ticketType is read-only (#8596)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('POST /tickets: body ticketType is not a 400 and is not forwarded to createTicket', async () => {
    createTicketMock.mockResolvedValue({ ...CREATED_TICKET, ticketType: 'incident' });
    const res = await buildPostApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Printer', description: 'Broken', ticketType: 'problem' })
    });

    expect(res.status).toBe(201);
    expect(createTicketMock).toHaveBeenCalledTimes(1);
    expect(createTicketMock.mock.calls[0]![0]).not.toHaveProperty('ticketType');
    const body = await res.json();
    // The response reports what was stored (the service default), never the
    // value the customer sent.
    expect(body.ticket.ticketType).toBe('incident');
  });

  it('GET /tickets: selects ticketType and returns it on each row', async () => {
    dbSelectMock.mockImplementation(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve([{ count: 1 }])),
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({
              limit: vi.fn(() => ({
                offset: vi.fn(() => Promise.resolve([{ ...TICKET_ROW, ticketType: 'problem', statusName: 'New' }]))
              }))
            }))
          }))
        }))
      }))
    }));

    const res = await buildApp().request('/tickets', { headers: { Authorization: 'Bearer portal-token' } });

    expect(res.status).toBe(200);
    const listSelect = dbSelectMock.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .find((cols) => cols && 'subject' in cols);
    expect(listSelect).toHaveProperty('ticketType');
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].ticketType).toBe('problem');
  });

  it('GET /tickets/:id: selects ticketType and returns it on the ticket', async () => {
    let callCount = 0;
    dbSelectMock.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return {
          from: vi.fn(() => ({
            leftJoin: vi.fn(() => ({
              where: vi.fn(() => ({
                limit: vi.fn(() => Promise.resolve([{ ...TICKET_ROW, ticketType: 'service_request', statusName: 'New' }]))
              }))
            }))
          }))
        };
      }
      return {
        from: vi.fn(() => ({
          innerJoin: vi.fn().mockReturnThis(),
          where: vi.fn(() => ({ orderBy: vi.fn(() => Promise.resolve([])) }))
        }))
      };
    });

    const res = await buildApp().request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer portal-token' } });

    expect(res.status).toBe(200);
    expect(dbSelectMock.mock.calls[0]![0]).toHaveProperty('ticketType');
    const body = await res.json();
    expect(body.ticket.ticketType).toBe('service_request');
  });
});

// ── The resolution note of a resolved request ────────────────────────────────
describe('GET /tickets/:id — resolution note', () => {
  const NOTE = 'Replaced the fuser.\n<script>alert(1)</script>';
  const ROW = {
    ...TICKET_ROW, ticketType: 'incident', statusName: 'Resolved', status: 'resolved',
    resolutionNote: NOTE, resolutionNotePortalVisible: true,
  };

  beforeEach(() => { vi.clearAllMocks(); });

  async function detail(row: Record<string, unknown>) {
    let call = 0;
    dbSelectMock.mockImplementation((projection: Record<string, unknown>) => {
      call++;
      const projected = Object.fromEntries(Object.keys(projection).map((k) => [k, row[k]]));
      if (call === 1) {
        return { from: vi.fn(() => ({ leftJoin: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([projected])) })) })) })) };
      }
      return { from: vi.fn(() => ({ innerJoin: vi.fn().mockReturnThis(), where: vi.fn(() => ({ orderBy: vi.fn(() => Promise.resolve([])) })) })) };
    });
    const res = await buildApp().request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer portal-token' } });
    expect(res.status).toBe(200);
    return await res.json() as { ticket: Record<string, unknown> };
  }

  it.each(['resolved', 'closed'])('returns a visible note, unchanged, on a %s ticket', async (status) => {
    expect((await detail({ ...ROW, status })).ticket.resolutionNote).toBe(NOTE);
  });

  it.each([
    ['a note not marked for the portal', { resolutionNotePortalVisible: false }],
    ['a blank note', { resolutionNote: ' \n ' }],
    ['no note', { resolutionNote: null }],
    ['a new ticket', { status: 'new' }],
    ['a reopened ticket', { status: 'open' }],
    ['a pending ticket', { status: 'pending' }],
    ['a ticket on hold', { status: 'on_hold' }],
  ])('returns no note for %s', async (_label, over) => {
    const body = await detail({ ...ROW, ...over });
    expect(body.ticket.resolutionNote).toBeNull();
    expect(JSON.stringify(body)).not.toContain('fuser');
  });

  it('answers with exactly these keys', async () => {
    const body = await detail(ROW);
    expect(Object.keys(body)).toEqual(['ticket']);
    expect(Object.keys(body.ticket).sort()).toEqual([
      'comments', 'createdAt', 'description', 'id', 'priority', 'resolutionNote', 'sla', 'startedBy',
      'status', 'statusName', 'subject', 'ticketNumber', 'ticketType', 'updatedAt',
    ]);
  });

  it('GET /tickets neither selects nor returns the note', async () => {
    dbSelectMock.mockImplementation(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve([{ count: 1 }])),
        leftJoin: vi.fn(() => ({ where: vi.fn(() => ({ orderBy: vi.fn(() => ({ limit: vi.fn(() => ({ offset: vi.fn(() => Promise.resolve([ROW])) })) })) })) })),
      })),
    }));
    const res = await buildApp().request('/tickets', { headers: { Authorization: 'Bearer portal-token' } });
    expect(res.status).toBe(200);
    for (const [projection] of dbSelectMock.mock.calls) {
      expect(Object.keys(projection as object).filter((k) => /resolutionNote/i.test(k))).toEqual([]);
    }
    const body = await res.json() as { data: Array<Record<string, unknown>> };
    expect(Object.keys(body.data[0]!).sort()).toEqual([
      'createdAt', 'id', 'priority', 'sla', 'status', 'statusName', 'subject', 'ticketNumber', 'ticketType', 'updatedAt',
    ]);
  });
});

// ── Merged tombstone names the survivor by its customer number (#10072, #12865)
// The survivor is named by the same number every other portal surface shows:
// the T-number (`customerTicketNumber`). The survivor select's mock returns
// exactly the projection's own keys (as Postgres would), so a projection that
// forgot internalNumber would ship the 10-character code instead.
describe('GET /tickets/:id — merged tombstone (#10072)', () => {
  const SURVIVOR_ID = '9a9a9a9a-1111-4222-8333-444455556666';
  const SURVIVOR_DB_ROW: Record<string, unknown> = {
    id: SURVIVOR_ID,
    ticketNumber: 'HD0XTUGGVV',
    internalNumber: 'T-2026-0009',
    subject: 'Printer offline',
    deletedAt: null,
  };

  function mockMergedDetail(survivorRow: Record<string, unknown>) {
    let callCount = 0;
    dbSelectMock.mockImplementation((projection: Record<string, unknown>) => {
      callCount++;
      if (callCount === 1) {
        return {
          from: vi.fn(() => ({
            leftJoin: vi.fn(() => ({
              where: vi.fn(() => ({
                limit: vi.fn(() => Promise.resolve([{
                  ...TICKET_ROW,
                  statusName: 'Closed',
                  mergedIntoTicketId: SURVIVOR_ID,
                  mergedAt: new Date('2026-10-20T12:00:00Z'),
                }])),
              })),
            })),
          })),
        };
      }
      const row = Object.fromEntries(Object.keys(projection).map((k) => [k, survivorRow[k]]));
      return { from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([row])) })) })) };
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the survivor\'s customer number (its T-number), one number only', async () => {
    mockMergedDetail(SURVIVOR_DB_ROW);
    const res = await buildApp().request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer portal-token' } });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      merged: true,
      mergedInto: { id: SURVIVOR_ID, ticketNumber: 'T-2026-0009' },
      mergedAt: '2026-10-20T12:00:00.000Z',
    });
    expect(JSON.stringify(body)).not.toContain('HD0XTUGGVV');
  });

  it('sends nothing of a soft-deleted survivor, its numbers included', async () => {
    mockMergedDetail({ ...SURVIVOR_DB_ROW, deletedAt: new Date() });
    const res = await buildApp().request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer portal-token' } });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ merged: true, mergedInto: null, survivorDeleted: true });
    expect(JSON.stringify(body)).not.toContain('HD0XTUGGVV');
    expect(JSON.stringify(body)).not.toContain('T-2026-0009');
  });
});

// ── Ticket links never reach the portal (#8596, plan Open Decision 7) ────────
// A link names ANOTHER ticket (number, subject) that may be internal or owned
// by a different requester. Until a counterpart-visibility predicate exists,
// no portal ticket route may carry link data. Two independent pins:
//   1. structural: a deep walk of every portal ticket route's JSON response
//      finds no link-shaped key at any depth, and no select projection asks
//      for one (the mock returns what the route projects PLUS a decoy `links`
//      value on every row and service result, so a DTO that spreads a row or
//      a service result leaks it);
//   2. static: no portal route/read-model module references the links table
//      or service, so a "helpful" join cannot be added without failing here.

const LINK_KEY = /^(links?|ticketLinks?|ticket_links?|relatedTickets?|linkedTickets?)$/i;

function linkKeyPaths(value: unknown, path = '$'): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => linkKeyPaths(v, `${path}[${i}]`));
  // Plain objects only: a select projection's leaves are Drizzle columns
  // (cyclic class instances), and a JSON body has no other kind of object.
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => [
      ...(LINK_KEY.test(k) ? [`${path}.${k}`] : []),
      ...linkKeyPaths(v, `${path}.${k}`),
    ]);
  }
  return [];
}

describe('portal ticket routes never carry ticket-link data (#8596)', () => {
  const DECOY_LINKS = [{ id: 'l-1', other: { ticketNumber: 'T-SECRET', subject: 'Internal problem' } }];

  /** Every chain method returns the node; awaiting yields one row carrying
   *  exactly the select's own keys, as Postgres would. A projection that asked
   *  for link data is caught by the projection test; the decoys below sit on
   *  the SERVICE results, which the routes could pass through wholesale. */
  function rigProjectingDb() {
    const source: Record<string, unknown> = {
      ...TICKET_ROW, statusName: 'New', ticketType: 'incident', count: 1, partnerId: 'p-1',
      authorName: 'Tech', authorType: 'technician', senderPortalUserId: null, content: 'reply',
    };
    dbSelectMock.mockImplementation((columns?: Record<string, unknown>) => {
      const row: Record<string, unknown> = {};
      for (const key of Object.keys(columns ?? source)) row[key] = key in source ? source[key] : null;
      const node: Record<string, unknown> = {};
      const passthrough = () => node;
      Object.assign(node, {
        from: passthrough, leftJoin: passthrough, innerJoin: passthrough,
        where: passthrough, orderBy: passthrough, limit: passthrough, offset: passthrough,
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve([row]).then(resolve, reject),
      });
      return node;
    });
    vi.mocked(db.insert).mockImplementation(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([{
          id: COMMENT_ID, authorName: 'Test User', authorType: 'portal', senderPortalUserId: PORTAL_USER.id,
          content: 'thanks', createdAt: new Date(),
        }])),
      })),
    }) as never);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    rigProjectingDb();
    createTicketMock.mockResolvedValue({ ...CREATED_TICKET, ticketType: 'incident', links: DECOY_LINKS });
    // The forms route maps each form to a slim shape: the decoy proves it does
    // not pass a service row through wholesale.
    listTicketFormsForOrgMock.mockResolvedValue([{
      id: 'f-1', name: 'Hardware', description: null, categoryId: null, fields: [], defaultPriority: null,
      titleTemplate: 'x', links: DECOY_LINKS,
    }]);
    // GET /tickets/usage returns the aggregator payload as-is, so a decoy here
    // would only test the mock; that module (services/portal/supportUsage.ts)
    // is held by the static scan below. The walk still covers what the route
    // itself adds around it.
    supportUsageForOrgMock.mockResolvedValue({
      month: '2026-10', timezone: 'UTC', totals: { minutes: 30, hours: 0.5 },
      tickets: [{ id: TICKET_ID, ticketNumber: 'T-1', subject: 'Printer', minutes: 30 }],
    });
    portalCommentMutableMock.mockResolvedValue({ ok: true });
    editTicketCommentMock.mockResolvedValue({ id: COMMENT_ID, content: 'edited', links: DECOY_LINKS });
    deleteTicketCommentMock.mockResolvedValue({ id: COMMENT_ID, links: DECOY_LINKS });
  });

  const AUTH = { Authorization: 'Bearer portal-token' };
  const JSON_AUTH = { ...AUTH, ...portalJsonHeaders };
  const routes: Array<[string, (app: ReturnType<typeof buildApp>) => Promise<Response> | Response]> = [
    ['GET /tickets', (app) => app.request('/tickets', { headers: AUTH })],
    ['GET /tickets/:id', (app) => app.request(`/tickets/${TICKET_ID}`, { headers: AUTH })],
    ['POST /tickets', (app) => app.request('/tickets', { method: 'POST', headers: JSON_AUTH, body: JSON.stringify({ subject: 's', description: 'd' }) })],
    ['POST /tickets/:id/comments', (app) => app.request(`/tickets/${TICKET_ID}/comments`, { method: 'POST', headers: JSON_AUTH, body: JSON.stringify({ content: 'thanks' }) })],
    ['PATCH /tickets/:id/comments/:commentId', (app) => app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, { method: 'PATCH', headers: JSON_AUTH, body: JSON.stringify({ content: 'edited' }) })],
    ['DELETE /tickets/:id/comments/:commentId', (app) => app.request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, { method: 'DELETE', headers: AUTH })],
    ['GET /tickets/forms', (app) => app.request('/tickets/forms', { headers: AUTH })],
    ['GET /tickets/usage', (app) => app.request('/tickets/usage?month=2026-10', { headers: AUTH })],
  ];

  it.each(routes)('%s: no link-shaped key anywhere in the response', async (_name, run) => {
    const res = await run(buildApp());
    expect(res.status).toBeLessThan(500);
    const text = await res.text();
    const body = text ? JSON.parse(text) : null;
    expect(linkKeyPaths(body)).toEqual([]);
    expect(text).not.toContain('T-SECRET');
  });

  it.each(routes)('%s: no select projection asks for link data', async (_name, run) => {
    await run(buildApp());
    for (const call of dbSelectMock.mock.calls) {
      expect(linkKeyPaths(call[0] ?? {})).toEqual([]);
    }
  });

  it('the walker is not vacuous: it finds a nested link key', () => {
    expect(linkKeyPaths({ ticket: { comments: [{ id: 'c', links: [] }] } })).toEqual(['$.ticket.comments[0].links']);
  });

  it('no portal route or read-model module references the ticket-links table or service', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join, dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const here = dirname(fileURLToPath(import.meta.url));
    const dirs = [here, join(here, '../../services/portal')];
    const offenders: string[] = [];
    let scanned = 0;
    for (const dir of dirs) {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
        scanned++;
        const src = readFileSync(join(dir, name), 'utf8');
        if (/\bticketLinks\b|ticket_links|ticketLinkService|listTicketLinks/.test(src)) offenders.push(name);
      }
    }
    expect(scanned).toBeGreaterThan(10);
    expect(offenders).toEqual([]);
  });
});

// #8973 W3 (spec §4.3 reader 4, D11): the portal list derives SLA status from
// the STORED deadlines and never ships a due time to the customer.
describe('GET /tickets — SLA status from stored deadlines, status only (#8973)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('selects the four stored deadlines and returns a status without any due time', async () => {
    const selections: Array<Record<string, unknown>> = [];
    const created = new Date(Date.now() - 50 * 60_000);
    const row = {
      ...TICKET_ROW, status: 'open', createdAt: created, statusName: null, ticketType: 'incident',
      responseSlaMinutes: 60, resolutionSlaMinutes: 480, slaBreachedAt: null, slaPausedAt: null, slaPausedMinutes: 0,
      firstResponseAt: null, resolvedAt: null,
      responseDueAt: new Date(created.getTime() + 60 * 60_000),
      responseWarnAt: new Date(created.getTime() + 48 * 60_000),
      resolutionDueAt: new Date(created.getTime() + 480 * 60_000),
      resolutionWarnAt: new Date(created.getTime() + 384 * 60_000),
    };
    dbSelectMock.mockImplementation((selection: Record<string, unknown>) => {
      selections.push(selection);
      return {
        from: vi.fn(() => ({
          where: vi.fn(() => Promise.resolve([{ count: 1 }])),
          leftJoin: vi.fn(() => ({
            where: vi.fn(() => ({
              orderBy: vi.fn(() => ({ limit: vi.fn(() => ({ offset: vi.fn(() => Promise.resolve([row])) })) })),
            })),
          })),
        })),
      };
    });

    const res = await buildApp().request('/tickets', { headers: { Authorization: 'Bearer portal-token' } });
    expect(res.status).toBe(200);
    const body = await res.json();

    const listSelection = selections.find((s) => s && 'ticketNumber' in s)!;
    for (const key of ['responseDueAt', 'resolutionDueAt', 'responseWarnAt', 'resolutionWarnAt']) {
      expect(listSelection).toHaveProperty(key);
    }
    // 50 min into a 60 min response target: past the stored 48 min warn point.
    expect(body.data[0].sla.status).toBe('at_risk');
    const shipped = JSON.stringify(body.data[0]);
    for (const key of ['responseDueAt', 'resolutionDueAt', 'responseWarnAt', 'resolutionWarnAt']) {
      expect(shipped).not.toContain(key);
    }
  });
});

// ── Customers see the T-number (#12865) ──────────────────────────────────────
// Every portal ticket surface shows `customerTicketNumber`: internal_number
// (T-2026-0003), falling back to ticket_number when it is null. Each mock row
// carries exactly the projection's own keys (as Postgres would), so a route
// that forgot to SELECT internal_number would still ship the 10-character code.
describe('portal ticket number is the T-number (#12865)', () => {
  const projected = (projection: Record<string, unknown>, row: Record<string, unknown>) =>
    Object.fromEntries(Object.keys(projection).map((k) => [k, row[k]]));
  const WITH_T = { ...TICKET_ROW, ticketNumber: 'KQ04YOHZ-N', internalNumber: 'T-2026-0003', statusName: 'New', ticketType: 'incident' };
  const LEGACY = { ...WITH_T, id: '3f2f1d8e-1111-4222-8333-444455550000', ticketNumber: 'LEGACY0001', internalNumber: null };

  beforeEach(() => { vi.clearAllMocks(); });

  function mockList(rows: Array<Record<string, unknown>>) {
    dbSelectMock.mockImplementation((projection: Record<string, unknown>) => ({
      from: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve([{ count: rows.length }])),
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({ limit: vi.fn(() => ({ offset: vi.fn(() => Promise.resolve(rows.map((r) => projected(projection, r)))) })) })),
          })),
        })),
      })),
    }));
  }

  it('GET /tickets lists the T-number, and the 10-character code only for a ticket without one', async () => {
    mockList([WITH_T, LEGACY]);
    const res = await buildApp().request('/tickets', { headers: { Authorization: 'Bearer portal-token' } });
    expect(res.status).toBe(200);
    const body = await res.json() as { data: Array<Record<string, unknown>> };
    expect(body.data.map((t) => t.ticketNumber)).toEqual(['T-2026-0003', 'LEGACY0001']);
    // One number per ticket: the code is not shipped beside the T-number.
    expect(JSON.stringify(body)).not.toContain('KQ04YOHZ-N');
    expect(body.data[0]).not.toHaveProperty('internalNumber');
  });

  function mockDetail(row: Record<string, unknown>) {
    let call = 0;
    dbSelectMock.mockImplementation((projection: Record<string, unknown>) => {
      call++;
      if (call === 1) {
        return { from: vi.fn(() => ({ leftJoin: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([projected(projection, row)])) })) })) })) };
      }
      if (call === 2) {
        return { from: vi.fn(() => ({ innerJoin: vi.fn().mockReturnThis(), where: vi.fn(() => ({ orderBy: vi.fn(() => Promise.resolve([])) })) })) };
      }
      return { from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) };
    });
  }

  it('GET /tickets/:id shows the T-number on the ticket page', async () => {
    mockDetail(WITH_T);
    const res = await buildApp().request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer portal-token' } });
    expect(res.status).toBe(200);
    const body = await res.json() as { ticket: Record<string, unknown> };
    expect(body.ticket.ticketNumber).toBe('T-2026-0003');
    expect(body.ticket).not.toHaveProperty('internalNumber');
    expect(JSON.stringify(body)).not.toContain('KQ04YOHZ-N');
  });

  it('GET /tickets/:id falls back to the 10-character code when internal_number is null', async () => {
    mockDetail(LEGACY);
    const res = await buildApp().request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer portal-token' } });
    const body = await res.json() as { ticket: Record<string, unknown> };
    expect(body.ticket.ticketNumber).toBe('LEGACY0001');
  });

  it('POST /tickets answers with the T-number the acknowledgement will carry', async () => {
    createTicketMock.mockResolvedValue(CREATED_TICKET);
    const res = await buildPostApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Printer not working', description: 'It clicks' }),
    });
    expect(res.status).toBe(201);
    const body = await res.json() as { ticket: Record<string, unknown> };
    expect(body.ticket.ticketNumber).toBe('T-2026-0001');
    expect(body.ticket).not.toHaveProperty('internalNumber');
    expect(vi.mocked(writePortalAudit).mock.calls.at(-1)![1]).toMatchObject({ details: { ticketNumber: 'T-2026-0001' } });
  });

  it('a merged tombstone names its survivor by the survivor\'s T-number', async () => {
    const SURVIVOR_ID = '9a9a9a9a-1111-4222-8333-444455556666';
    let call = 0;
    dbSelectMock.mockImplementation((projection: Record<string, unknown>) => {
      call++;
      if (call === 1) {
        const row = { ...WITH_T, mergedIntoTicketId: SURVIVOR_ID, mergedAt: new Date('2026-10-20T12:00:00Z') };
        return { from: vi.fn(() => ({ leftJoin: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([projected(projection, row)])) })) })) })) };
      }
      const survivor = { id: SURVIVOR_ID, ticketNumber: 'HD0XTUGGVV', internalNumber: 'T-2026-0009', deletedAt: null };
      return { from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([projected(projection, survivor)])) })) })) };
    });
    const res = await buildApp().request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer portal-token' } });
    const body = await res.json() as { mergedInto: Record<string, unknown> };
    expect(body.mergedInto).toEqual({ id: SURVIVOR_ID, ticketNumber: 'T-2026-0009' });
  });

  // T-numbers are a per-partner sequence: T-2026-0004 may be another customer
  // organization's ticket. The portal has no lookup by number at all; every
  // ticket route takes the ticket UUID and scopes it to the session org.
  it('a ticket number in the path is refused before any query runs', async () => {
    for (const ref of ['T-2026-0004', 'KQ04YOHZ-N']) {
      const res = await buildApp().request(`/tickets/${ref}`, { headers: { Authorization: 'Bearer portal-token' } });
      expect(res.status).toBe(400);
    }
    expect(dbSelectMock).not.toHaveBeenCalled();
  });

  it('another organization\'s ticket id answers 404: the lookup binds the session org', async () => {
    let where: unknown[] = [];
    dbSelectMock.mockImplementation(() => ({
      from: vi.fn(() => ({ leftJoin: vi.fn(() => ({ where: vi.fn((...args: unknown[]) => { where = args; return { limit: vi.fn(() => Promise.resolve([])) }; }) })) })),
    }));
    const res = await buildApp().request(`/tickets/${TICKET_ID}`, { headers: { Authorization: 'Bearer portal-token' } });
    expect(res.status).toBe(404);
    const compiled = compileWhere(where);
    expect(compiled.sql).toContain('"tickets"."org_id" = $');
    expect(compiled.params).toContain(PORTAL_USER.orgId);
    expect(compiled.params).toContain(TICKET_ID);
  });
});
