import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';

const { checklistCountsMock, serviceMocks, ticketTriageMocks, dbSelectMock, dbGroupByMock, authRef, lastWhereArgs, lastOrderByArgs, writeRouteAuditMock, lastSelectColumns } = vi.hoisted(() => {
  const lastSelectColumns: unknown[] = [];
  const lastWhereArgs: { conditions: unknown[] }[] = [];
  const lastOrderByArgs: unknown[][] = [];
  return {
    checklistCountsMock: vi.fn(async () => new Map()),
    serviceMocks: {
      createTicket: vi.fn(),
      changeTicketStatus: vi.fn(),
      assignTicket: vi.fn(),
      addTicketComment: vi.fn(),
      linkAlertToTicket: vi.fn(),
      unlinkAlertFromTicket: vi.fn(),
      updateTicketFields: vi.fn(),
      getAssigneeForValidation: vi.fn(),
      assertCategoryInPartner: vi.fn(),
      editTicketComment: vi.fn(),
      deleteTicketComment: vi.fn(),
      softDeleteTicket: vi.fn(),
      restoreTicket: vi.fn(),
      listRequestersForOrg: vi.fn(),
    },
    ticketTriageMocks: {
      getTicketTriageSuggestion: vi.fn(),
      evaluateTicketTriage: vi.fn(),
    },
    dbSelectMock: vi.fn(),
    dbGroupByMock: vi.fn(),
    writeRouteAuditMock: vi.fn(),
    lastWhereArgs,
    lastOrderByArgs,
    lastSelectColumns,
    /** Mutable ref so individual tests can override the injected auth context. */
    authRef: {
      current: {
        scope: 'partner' as string,
        user: { id: 'u-1', name: 'Tess Tech', email: 'tess@msp.example', isPlatformAdmin: false },
        partnerId: 'p-1' as string | null,
        orgId: null as string | null,
        accessibleOrgIds: ['org-1', '3f2f1d8e-1111-4222-8333-444455556666'] as string[] | null,
        orgCondition: () => undefined,
        canAccessOrg: (_id: string) => true as boolean
      }
    }
  };
});

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: writeRouteAuditMock
}));

vi.mock('../../services/ticketService', async () => {
  const actual = await vi.importActual<typeof import('../../services/ticketService')>('../../services/ticketService');
  return { ...actual, ...serviceMocks };
});

vi.mock('../../services/ticketTriage', () => ticketTriageMocks);

const { contactLinkMock, contactScopeMock, requesterTicketLockMock, requesterTransactionMock, transactionEvents } = vi.hoisted(() => {
  const transactionEvents: string[] = [];
  return {
    contactLinkMock: vi.fn(),
    contactScopeMock: vi.fn(),
    requesterTicketLockMock: vi.fn(),
    transactionEvents,
    requesterTransactionMock: vi.fn(async (fn: () => Promise<unknown>) => {
      transactionEvents.push('begin');
      try {
        const result = await fn();
        transactionEvents.push('commit');
        return result;
      } catch (error) {
        transactionEvents.push('rollback');
        throw error;
      }
    }),
  };
});
vi.mock('../../services/contacts/loginLink', () => ({ linkLoginToContact: contactLinkMock }));
vi.mock('../../services/contacts/crud', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/contacts/crud')>();
  return { ...actual, findContactScope: contactScopeMock };
});
vi.mock('../../services/ticketRowLock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/ticketRowLock')>();
  return { ...actual, lockTicketForWrite: requesterTicketLockMock };
});

// #13240 W05: the Assist projection is one batched lookup per page; its SQL is
// pinned in assistProjection.test.ts. Here: how the routes call it.
const { assistMocks } = vi.hoisted(() => ({
  assistMocks: {
    loadAssistBlocks: vi.fn(async (): Promise<Map<string, unknown>> => new Map()),
    loadContinuedAs: vi.fn(async (_ticket: unknown, _canSee: (id: string) => Promise<unknown>): Promise<unknown> => null),
    // A recognisable stand-in; the real SQL is pinned in assistProjection.test.ts.
    wantsPersonCondition: vi.fn((wants: boolean) => sql.raw(`WANTS_PERSON:${wants}`)),
  },
}));
vi.mock('./assistProjection', async () => {
  const { loadAssistLive } = await vi.importActual<typeof import('./assistProjection')>('./assistProjection');
  return { ...assistMocks, loadAssistLive };
});

const readAssistPresenceHolder = vi.hoisted(() =>
  vi.fn<typeof import('../../services/assistRequests/presence').readAssistPresenceHolder>().mockResolvedValue(null)
);
vi.mock('../../services/assistRequests/presence', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/assistRequests/presence')>(),
  readAssistPresenceHolder,
}));

const replies = vi.hoisted(() => ({
  unreadRepliesCondition: vi.fn((_user: string, value: boolean) => sql.raw(`UNREAD:${value}`)),
  waitingForTechnicianCondition: vi.fn((_open: unknown, value: boolean) => sql.raw(`WAITING:${value}`)),
  unreadReplyCounts: vi.fn(async () => new Map<string, number>()),
}));
vi.mock('./replyFilters', () => replies);

// #9180 — the queue's checklist progress comes from ONE grouped count.
vi.mock('../../services/ticketChecklistService', async () => {
  const actual = await vi.importActual<typeof import('../../services/ticketChecklistService')>('../../services/ticketChecklistService');
  return { ...actual, checklistCountsForTickets: checklistCountsMock };
});

// #4211 (W01) — aiDrafts.ts (mounted under ticketsRoutes) now imports
// getLatestTicketProposal, which pulls in runTrace.ts's real dependency
// chain (alertVerdicts/sweepFindings -> actionIntents/intentService ->
// aiTools.ts) — a much heavier module graph than this file's own minimal
// `../../db/schema` mock below supports. This suite never exercises the
// ai-proposal routes (that's aiDrafts.test.ts), so stub the module out
// entirely rather than widen the schema mock for an unrelated endpoint.
vi.mock('../../services/aiTicketProposal', () => ({
  getLatestTicketProposal: vi.fn(),
}));

vi.mock('../../services/mlFeedbackEmitters', () => ({
  emitTicketTriageFeedback: vi.fn(),
}));

// Mirror the REAL middleware contract: authMiddleware is the ONLY thing that
// populates c.get('auth'); requireScope 401s when it is missing (exactly the
// production failure mode when authMiddleware isn't wired into the router —
// regression for the Phase 1a routes shipping without it).
vi.mock('../../middleware/auth', async () => ({
  authMiddleware: vi.fn(async (c: any, next: any) => {
    if (!authRef.current) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    c.set('auth', authRef.current);
    // Mirror the real permission middleware for the handful of handlers that
    // read c.get('permissions') directly (archived-view + bulk-delete gates).
    const perms = (authRef.current as any).permissions;
    if (perms) c.set('permissions', perms);
    await next();
  }),
  requireScope: () => async (c: any, next: any) => {
    if (!c.get('auth')) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    await next();
  },
  requirePermission: () => async (_c: any, next: any) => next(),
  requireMfa: () => async (_c: any, next: any) => next(),
  requireInteractiveSession: () => async (_c: any, next: any) => next(),
  // Real implementation, not a re-implementation: siteAccessCheck is a pure
  // function and the single source of truth for site-allowlist semantics —
  // re-exporting it keeps these route tests honest if those semantics change.
  siteAccessCheck: (await vi.importActual<typeof import('../../middleware/auth')>('../../middleware/auth')).siteAccessCheck,
}));

vi.mock('../../db', () => ({
  withDbTransaction: requesterTransactionMock,
  withDbTransactionAndItsCommitWork: (fn: () => unknown) => fn(),
  // Passthroughs for the service's system-scope validation reads (RLS concern,
  // invisible to these mocked-db tests).
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  db: {
    select: vi.fn((cols?: unknown) => ({
      // Recorded so a test can prove the attachment feed query never selects
      // the bytea `data` column (spec D10).
      ...(lastSelectColumns.push(cols) ? {} : {}),
      from: vi.fn(() => ({
        innerJoin: vi.fn().mockReturnThis(),
        leftJoin: vi.fn(() => ({
          leftJoin: vi.fn(() => ({
            leftJoin: vi.fn(() => ({
              leftJoin: vi.fn(() => ({
                // 4 leftJoins: list/detail endpoints (tickets + orgs + devices + users + ticketStatuses)
                where: vi.fn((...args: unknown[]) => {
                  lastWhereArgs.push({ conditions: args });
                  return {
                    orderBy: vi.fn((...orderArgs: unknown[]) => {
                      lastOrderByArgs.push(orderArgs);
                      return {
                        limit: vi.fn(() => ({ offset: vi.fn(() => dbSelectMock()) }))
                      };
                    }),
                    limit: vi.fn(() => dbSelectMock())
                  };
                })
              })),
              // 3 leftJoins: fallback
              where: vi.fn((...args: unknown[]) => {
                lastWhereArgs.push({ conditions: args });
                return {
                  orderBy: vi.fn((...orderArgs: unknown[]) => {
                    lastOrderByArgs.push(orderArgs);
                    return {
                    limit: vi.fn(() => ({ offset: vi.fn(() => dbSelectMock()) }))
                    };
                  }),
                  limit: vi.fn(() => dbSelectMock())
                };
              })
            })),
            where: vi.fn(() => ({
              orderBy: vi.fn(() => ({
                limit: vi.fn(() => ({ offset: vi.fn(() => dbSelectMock()) }))
              }))
            }))
          })),
          // single leftJoin → where (e.g. ticketAlertLinks joined with alerts)
          where: vi.fn(() => Promise.resolve(dbSelectMock() ?? []))
        })),
        where: vi.fn((...args: unknown[]) => {
          lastWhereArgs.push({ conditions: args });
          const result = {
          orderBy: vi.fn(() => Promise.resolve(dbSelectMock())),
          groupBy: vi.fn(() => dbGroupByMock()),
          // getScopedTicketOr404 and GET /:id single-row lookups both use .limit(1)
          limit: vi.fn(() => dbSelectMock()),
          then: (resolve: (value: unknown) => unknown, reject: (reason?: unknown) => unknown) =>
            Promise.resolve(dbSelectMock()).then(resolve, reject)
          };
          return result;
        })
      }))
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([])) }))
      }))
    }))
  }
}));
vi.mock('../../db/schema', () => ({
  actionIntents: { id: 'action_intents.id', orgId: 'action_intents.org_id', decidedByUserId: 'action_intents.decided_by_user_id' },
  tickets: {
    id: 'id', orgId: 'orgId', partnerId: 'partnerId', status: 'status',
    priority: 'priority', assignedTo: 'assignedTo', categoryId: 'categoryId',
    internalNumber: 'internalNumber', subject: 'subject', createdAt: 'createdAt',
    updatedAt: 'updatedAt', dueDate: 'dueDate', deviceId: 'deviceId',
    source: 'source', slaBreachedAt: 'sla_breached_at', firstResponseAt: 'first_response_at',
    responseSlaMinutes: 'response_sla_minutes', resolutionSlaMinutes: 'resolution_sla_minutes',
    slaPausedAt: 'sla_paused_at', slaPausedMinutes: 'sla_paused_minutes',
    slaBreachReason: 'sla_breach_reason', statusId: 'statusId',
    deletedAt: 'deletedAt', deletedBy: 'deletedBy', ticketType: 'ticket_type',
    mergedIntoTicketId: 'mergedIntoTicketId', mergedAt: 'merged_at',
    migrationWindowId: 'migrationWindowId',
    submitterName: 'submitter_name',
    // #8973 W3 stored deadlines.
    responseDueAt: 'response_due_at', resolutionDueAt: 'resolution_due_at',
    responseWarnAt: 'response_warn_at', resolutionWarnAt: 'resolution_warn_at',
    // #8973 W4 calendar snapshot.
    slaCalendarRevisionId: 'sla_calendar_revision_id'
  },
  ticketStatuses: { id: 'id', name: 'name', color: 'color' },
  ticketComments: { ticketId: 'ticketId', deletedAt: 'deletedAt', createdAt: 'createdAt' },
  ticketCategories: {},
  ticketAlertLinks: { ticketId: 'ticketId', alertId: 'alertId', id: 'id', linkType: 'linkType' },
  alerts: { id: 'id', title: 'title', severity: 'severity', status: 'status', deviceId: 'deviceId' },
  devices: { id: 'id', hostname: 'hostname', orgId: 'orgId', siteId: 'siteId' },
  organizations: { id: 'id', name: 'name' },
  // #14528: the siteId filter resolves the site (and its organization) first.
  sites: { id: 'sites.id', orgId: 'sites.org_id' },
  users: { id: 'id', name: 'name' },
  // Required by timeEntryService module-scope const entrySelection (imported via export.ts)
  timeEntries: {
    id: 'id', ticketId: 'ticketId', orgId: 'orgId', userId: 'userId', partnerId: 'partnerId',
    startedAt: 'startedAt', endedAt: 'endedAt', durationMinutes: 'durationMinutes',
    description: 'description', isBillable: 'isBillable', billingStatus: 'billingStatus',
    hourlyRate: 'hourlyRate', isApproved: 'isApproved', addedBy: 'addedBy', runningTimerId: 'runningTimerId'
  },
  // #5783 W01: ticketChecklistService is reachable from routes/tickets/index.ts,
  // and its module-scope CHECKLIST_ORDER reads these columns at import time.
  ticketChecklistItems: {
    id: 'id', orgId: 'orgId', ticketId: 'ticketId', label: 'label', detail: 'detail',
    position: 'position', doneAt: 'doneAt', doneByUserId: 'doneByUserId', source: 'source',
    sourceTemplateItemId: 'sourceTemplateItemId', createdBy: 'createdBy',
    createdAt: 'createdAt', updatedAt: 'updatedAt',
  },
  ticketParts: {
    id: 'id', ticketId: 'ticketId', orgId: 'orgId', addedBy: 'addedBy',
    description: 'description', quantity: 'quantity', unitPrice: 'unitPrice',
    costBasis: 'costBasis', isBillable: 'isBillable', billingStatus: 'billingStatus',
    createdAt: 'createdAt', updatedAt: 'updatedAt'
  }
}));

// Import the hub router (./index), not ./tickets directly — the hub is what
// apps/api/src/index.ts mounts and is where authMiddleware is applied.
import { ticketsRoutes } from './index';
// Real class (the service mock spreads importActual), so handleServiceError's
// instanceof check in the route works against errors thrown by the mocks.
import { TicketServiceError } from '../../services/ticketService';
import { TicketMergedError } from '../../services/ticketMerge/errors';
import { evaluateTicketTriage, getTicketTriageSuggestion } from '../../services/ticketTriage';
import { emitTicketTriageFeedback } from '../../services/mlFeedbackEmitters';

const TICKET_ID = '3f2f1d8e-1111-4222-8333-444455556666';
const ORG_ID    = '3f2f1d8e-1111-4222-8333-444455556666';
const CONTACT_ID = '9c8d7e6f-2222-4333-8444-555566667777';
const STUB_TICKET = { id: TICKET_ID, orgId: 'org-1', partnerId: 'p-1', subject: 'Printer' };

const DEFAULT_AUTH = {
  scope: 'partner' as string,
  user: { id: 'u-1', name: 'Tess Tech', email: 'tess@msp.example', isPlatformAdmin: false },
  partnerId: 'p-1' as string | null,
  orgId: null as string | null,
  accessibleOrgIds: ['org-1', ORG_ID] as string[] | null,
  orgCondition: () => undefined,
  canAccessOrg: (_id: string) => true as boolean
};

function makeApp() {
  const app = new Hono();
  app.route('/tickets', ticketsRoutes);
  return app;
}

function resetAuth() {
  authRef.current = { ...DEFAULT_AUTH, canAccessOrg: () => true };
  lastWhereArgs.length = 0;
  lastOrderByArgs.length = 0;
}

describe('GET /tickets', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('returns paginated data', async () => {
    dbSelectMock.mockResolvedValue([{ id: 't-1', internalNumber: 'T-2026-0001', subject: 'Printer' }]);
    const res = await makeApp().request('/tickets?statusGroup=open');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveProperty('data');
    expect(body).toHaveProperty('pagination');
  });

  describe('checklist progress on queue rows (#9180)', () => {
    beforeEach(() => { checklistCountsMock.mockReset(); });

    it('adds checklist {done,total} per row from ONE batched count (null when no steps)', async () => {
      dbSelectMock.mockResolvedValue([{ id: 't-1' }, { id: 't-2' }]);
      checklistCountsMock.mockResolvedValue(new Map([['t-1', { done: 2, total: 5 }]]));
      const res = await makeApp().request('/tickets');
      const body = await res.json();
      expect(body.data[0].checklist).toEqual({ done: 2, total: 5 });
      expect(body.data[1].checklist).toBeNull();
      expect(checklistCountsMock).toHaveBeenCalledTimes(1);
      expect(checklistCountsMock).toHaveBeenCalledWith(['t-1', 't-2']);
    });

    it('never exposes checklist data to an ORG-scoped caller (checklists are internal MSP procedure)', async () => {
      authRef.current = { ...DEFAULT_AUTH, scope: 'organization', partnerId: null, orgId: 'org-1', canAccessOrg: () => true };
      dbSelectMock.mockResolvedValue([{ id: 't-1' }]);
      checklistCountsMock.mockResolvedValue(new Map([['t-1', { done: 1, total: 1 }]]));
      const res = await makeApp().request('/tickets');
      const body = await res.json();
      expect(body.data[0]).not.toHaveProperty('checklist');
      expect(checklistCountsMock).not.toHaveBeenCalled();
    });

    it('does not query counts for an empty page', async () => {
      dbSelectMock.mockResolvedValue([]);
      await makeApp().request('/tickets');
      expect(checklistCountsMock).not.toHaveBeenCalled();
    });
  });

  it('selects the requester name for queue rows (triage row line 2)', async () => {
    dbSelectMock.mockResolvedValue([{ id: 't-1', internalNumber: 'T-2026-0001', subject: 'Printer', submitterName: 'Dana Whitfield' }]);
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].submitterName).toBe('Dana Whitfield');

    const { db } = await import('../../db');
    const listSelection = (db.select as any).mock.calls
      .map((args: unknown[]) => args[0])
      .find((cols: any) => cols && typeof cols === 'object' && 'internalNumber' in cols && 'subject' in cols);
    expect(listSelection).toHaveProperty('submitterName', 'submitter_name');
  });

  it('selects SLA fields and returns them in list rows (SLA chips)', async () => {
    dbSelectMock.mockResolvedValue([
      {
        id: 't-1',
        internalNumber: 'T-2026-0001',
        subject: 'Printer',
        responseSlaMinutes: 60,
        resolutionSlaMinutes: 240,
        slaPausedAt: null,
        slaPausedMinutes: 15,
        slaBreachReason: null
      }
    ]);
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      responseSlaMinutes: 60,
      resolutionSlaMinutes: 240,
      slaPausedAt: null,
      slaPausedMinutes: 15,
      slaBreachReason: null
    });

    // The selection object passed to db.select must include the column —
    // the mock returns rows verbatim, so assert the query shape too.
    const { db } = await import('../../db');
    const selectionCalls = (db.select as any).mock.calls.filter(
      (args: unknown[]) => args[0] && typeof args[0] === 'object'
    );
    const listSelection = selectionCalls.find(
      (args: any[]) => args[0] && 'internalNumber' in args[0] && 'subject' in args[0]
    )?.[0];
    expect(listSelection).toMatchObject({
      responseSlaMinutes: 'response_sla_minutes',
      resolutionSlaMinutes: 'resolution_sla_minutes',
      slaPausedAt: 'sla_paused_at',
      slaPausedMinutes: 'sla_paused_minutes',
      slaBreachReason: 'sla_breach_reason'
    });
  });

  it('selects the merged marker for list rows (#8972 W2: "Merged" chip under showMerged)', async () => {
    dbSelectMock.mockResolvedValue([
      { id: 't-1', internalNumber: 'T-2026-0001', subject: 'Printer', mergedIntoTicketId: 't-9', mergedAt: '2026-10-20T12:00:00.000Z' },
    ]);
    const res = await makeApp().request('/tickets?showMerged=true');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({ mergedIntoTicketId: 't-9', mergedAt: '2026-10-20T12:00:00.000Z' });

    const { db } = await import('../../db');
    const listSelection = (db.select as any).mock.calls.find(
      (args: any[]) => args[0] && typeof args[0] === 'object' && 'internalNumber' in args[0] && 'subject' in args[0]
    )?.[0];
    expect(listSelection).toMatchObject({ mergedIntoTicketId: 'mergedIntoTicketId', mergedAt: 'merged_at' });
  });

  it('GET /tickets?slaState=breached filters on sla_breached_at IS NOT NULL', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets?slaState=breached');
    expect(res.status).toBe(200);

    expect(lastWhereArgs.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
    expect(serialized).toContain('sla_breached_at');
    expect(serialized).toContain('IS NOT NULL');
  });

  it('GET /tickets?slaState=breaching ORs breached with the at-risk expression', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets?slaState=breaching');
    expect(res.status).toBe(200);

    expect(lastWhereArgs.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
    expect(serialized).toContain('sla_breached_at');
    expect(serialized).toContain('OR');
    expect(serialized).toContain('sla_paused_at');
    // #8973 W3: at-risk reads the stored warn points, not the targets.
    expect(serialized).toContain('response_warn_at');
    expect(serialized).toContain('resolution_warn_at');
  });

  it('default (non-archived) list excludes soft-deleted tickets (deleted_at IS NULL)', async () => {
    // Phase 6: the default GET /tickets branch appends isNull(tickets.deletedAt)
    // so soft-deleted tickets never appear in the staff queue. The `deleted=only`
    // archived view is gated + tested separately; this guards the DEFAULT branch.
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(200);

    expect(lastWhereArgs.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
    expect(serialized).toContain('deletedAt');
    expect(serialized).toContain('is null');
  });

  it('triage sort orders breached first, then at-risk, then priority', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets?sort=triage');
    expect(res.status).toBe(200);

    expect(lastOrderByArgs.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(lastOrderByArgs[0]);
    const breachedIndex = serialized.indexOf('sla_breached_at');
    const atRiskIndex = serialized.indexOf('sla_paused_at');
    const priorityIndex = serialized.indexOf('urgent');
    expect(breachedIndex).toBeGreaterThanOrEqual(0);
    expect(atRiskIndex).toBeGreaterThan(breachedIndex);
    expect(priorityIndex).toBeGreaterThan(atRiskIndex);
  });

  it('rejects an invalid statusGroup', async () => {
    const res = await makeApp().request('/tickets?statusGroup=weird');
    expect(res.status).toBe(400);
  });

  it('403 when partner scope has null partnerId (broken context)', async () => {
    authRef.current = { ...DEFAULT_AUTH, scope: 'partner', partnerId: null };
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toHaveProperty('error', 'Partner context required');
  });

  it('rejects an explicit orgId outside the partner user org allowlist', async () => {
    authRef.current = { ...DEFAULT_AUTH, canAccessOrg: () => false };

    const res = await makeApp().request(`/tickets?orgId=${ORG_ID}`);

    expect(res.status).toBe(403);
    expect(dbSelectMock).not.toHaveBeenCalled();
  });

  it('scoped org query includes a WHERE arg (org scope adds condition)', async () => {
    authRef.current = {
      ...DEFAULT_AUTH,
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      canAccessOrg: () => true
    };
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(200);
    // At least one where call was recorded with a defined condition arg
    expect(lastWhereArgs.length).toBeGreaterThan(0);
    expect(lastWhereArgs[0]!.conditions.length).toBeGreaterThan(0);
  });

  it('403 when organization scope has no orgId', async () => {
    authRef.current = { ...DEFAULT_AUTH, scope: 'organization', orgId: null, partnerId: null };
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toHaveProperty('error', 'Organization context required');
  });

  it('applies a deviceId filter condition when ?deviceId= is provided', async () => {
    const DEVICE_ID = '9a8b7c6d-1111-4222-8333-444455556666';
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request(`/tickets?deviceId=${DEVICE_ID}`);
    expect(res.status).toBe(200);
    // The where condition is and(partnerCond, eq(tickets.deviceId, DEVICE_ID));
    // the mocked schema column is the string 'deviceId', so the serialized SQL
    // must mention both the column and the bound uuid value.
    expect(lastWhereArgs.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
    expect(serialized).toContain('deviceId');
    expect(serialized).toContain(DEVICE_ID);
  });

  it('hides merged tombstones by default (merged_into_ticket_id IS NULL) (#8972)', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(200);
    expect(JSON.stringify(lastWhereArgs[0]!.conditions)).toContain('mergedIntoTicketId');
  });

  it('showMerged=true includes tombstones (no merged_into_ticket_id predicate) (#8972)', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets?showMerged=true');
    expect(res.status).toBe(200);
    expect(JSON.stringify(lastWhereArgs[0]!.conditions)).not.toContain('mergedIntoTicketId');
  });

  it('imported=true lists only window-imported tickets; absent or false adds no predicate (#8313)', async () => {
    dbSelectMock.mockResolvedValue([]);
    let res = await makeApp().request('/tickets?imported=true');
    expect(res.status).toBe(200);
    let serialized = JSON.stringify(lastWhereArgs.at(-1)!.conditions);
    expect(serialized).toContain('"migrationWindowId",{"value":[" is not null"]}');

    for (const query of ['', '?imported=false']) {
      lastWhereArgs.length = 0;
      res = await makeApp().request(`/tickets${query}`);
      expect(res.status).toBe(200);
      serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
      expect(serialized).not.toContain('migrationWindowId');
    }
  });

  it.each([true, false])('applies both reply filters (%s) to the page and total', async value => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request(`/tickets?unreadReplies=${value}&waitingForTechnician=${value}`);
    expect(res.status).toBe(200);
    expect(replies.unreadRepliesCondition).toHaveBeenCalledWith('u-1', value);
    expect(replies.waitingForTechnicianCondition).toHaveBeenCalledWith(['new', 'open', 'pending', 'on_hold'], value);
    expect(lastWhereArgs).toHaveLength(2);
    for (const where of lastWhereArgs) {
      expect(JSON.stringify(where.conditions)).toContain(`UNREAD:${value}`);
      expect(JSON.stringify(where.conditions)).toContain(`WAITING:${value}`);
    }
  });

  it.each(['unreadReplies', 'waitingForTechnician'])('rejects invalid %s', async key => {
    expect((await makeApp().request(`/tickets?${key}=1`)).status).toBe(400);
  });

  it('loads unread replies once for the page and defaults missing counts to zero', async () => {
    dbSelectMock.mockResolvedValueOnce([{ id: TICKET_ID }, { id: CONTACT_ID }]).mockResolvedValueOnce([{ count: 2 }]);
    replies.unreadReplyCounts.mockResolvedValueOnce(new Map([[TICKET_ID, 2]]));
    const res = await makeApp().request('/tickets');
    expect(await res.json()).toMatchObject({ data: [
      { id: TICKET_ID, unreadReplies: 2 }, { id: CONTACT_ID, unreadReplies: 0 },
    ] });
    expect(replies.unreadReplyCounts).toHaveBeenCalledExactlyOnceWith('u-1', [TICKET_ID, CONTACT_ID]);
  });

  it('wantsPerson=true lists only tickets whose request wants a person', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets?wantsPerson=true&statusGroup=open&assignee=me&page=2&limit=10');
    expect(res.status).toBe(200);
    expect(assistMocks.wantsPersonCondition).toHaveBeenCalledWith(true);
    // The page query and the total count share one WHERE: both carry the
    // predicate beside the other filters.
    expect(lastWhereArgs.length).toBeGreaterThanOrEqual(2);
    for (const where of lastWhereArgs.slice(0, 2)) {
      const serialized = JSON.stringify(where.conditions);
      expect(serialized).toContain('WANTS_PERSON:true');
      expect(serialized).toContain('assignedTo');
      expect(serialized).toContain('status');
    }
    expect((await res.json()).pagination).toMatchObject({ page: 2, limit: 10 });
  });

  it('wantsPerson=false lists the rest; absent adds no predicate (#13240 W07)', async () => {
    dbSelectMock.mockResolvedValue([]);
    let res = await makeApp().request('/tickets?wantsPerson=false');
    expect(res.status).toBe(200);
    expect(assistMocks.wantsPersonCondition).toHaveBeenCalledWith(false);
    expect(JSON.stringify(lastWhereArgs[0]!.conditions)).toContain('WANTS_PERSON:false');

    lastWhereArgs.length = 0;
    assistMocks.wantsPersonCondition.mockClear();
    res = await makeApp().request('/tickets');
    expect(res.status).toBe(200);
    expect(assistMocks.wantsPersonCondition).not.toHaveBeenCalled();
    expect(JSON.stringify(lastWhereArgs[0]!.conditions)).not.toContain('WANTS_PERSON');
  });

  it('rejects a wantsPerson value other than true or false (#13240 W07)', async () => {
    const res = await makeApp().request('/tickets?wantsPerson=yes');
    expect(res.status).toBe(400);
  });

  it('rejects an imported value other than true or false (#8313)', async () => {
    const res = await makeApp().request('/tickets?imported=1');
    expect(res.status).toBe(400);
  });

  it('the breached / at-risk queue filters exclude tombstones even with showMerged=true (#8972)', async () => {
    dbSelectMock.mockResolvedValue([]);
    for (const slaState of ['breached', 'at_risk']) {
      lastWhereArgs.length = 0;
      const res = await makeApp().request(`/tickets?showMerged=true&slaState=${slaState}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(lastWhereArgs[0]!.conditions)).toContain('mergedIntoTicketId');
    }
  });

  it('rejects a non-uuid deviceId', async () => {
    const res = await makeApp().request('/tickets?deviceId=not-a-uuid');
    expect(res.status).toBe(400);
  });

  it('constrains the unfiltered partner list to the user accessible org ids (org_access=selected)', async () => {
    // org_access='selected' partner with a concrete accessible-org set hitting
    // GET /tickets without an explicit ?orgId=. The base partner branch must
    // narrow to inArray(orgId, accessibleOrgIds) — parity with detail/stats —
    // not rely on RLS alone.
    authRef.current = { ...DEFAULT_AUTH, accessibleOrgIds: ['org-selected-a', 'org-selected-b'] };
    dbSelectMock.mockResolvedValue([]);

    const res = await makeApp().request('/tickets');

    expect(res.status).toBe(200);
    expect(lastWhereArgs.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
    expect(serialized).toContain('org-selected-a');
    expect(serialized).toContain('org-selected-b');
  });
});

describe('POST /tickets', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('W03: a create stamps technician for an interactive session and api for an API key', async () => {
    serviceMocks.createTicket.mockResolvedValue({ id: 't-1', internalNumber: 'T-2026-0001' });
    const post = () => makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'Printer offline', deviceLinkSource: 'alert', requesterVerification: 'matched_contact' })
    });
    authRef.current = { ...authRef.current, principal: { kind: 'user_session' } } as typeof authRef.current;
    expect((await post()).status).toBe(201);
    const sessionInput = serviceMocks.createTicket.mock.calls.at(-1)![0];
    expect(sessionInput.deviceLinkSource).toBe('technician');
    // The HTTP schema drops a client-sent verification; the service derives it.
    expect(sessionInput).not.toHaveProperty('requesterVerification');

    authRef.current = { ...authRef.current, principal: { kind: 'api_key' } } as typeof authRef.current;
    expect((await post()).status).toBe(201);
    expect(serviceMocks.createTicket.mock.calls.at(-1)![0].deviceLinkSource).toBe('api');
  });

  it('creates via ticketService and returns 201', async () => {
    serviceMocks.createTicket.mockResolvedValue({ id: 't-1', internalNumber: 'T-2026-0001' });
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'Printer offline' })
    });
    expect(res.status).toBe(201);
    expect(serviceMocks.createTicket).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'Printer offline', source: 'manual' }),
      expect.objectContaining({ userId: 'u-1' })
    );
  });

  it('passes formId and formResponses through to createTicket', async () => {
    serviceMocks.createTicket.mockResolvedValue({ id: 't-9', internalNumber: 'T-2026-0009' });
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orgId: ORG_ID,
        formId: '9a8b7c6d-1111-4222-8333-444455556666',
        formResponses: { affected_user: 'jdoe@client.example' }
      })
    });
    expect(res.status).toBe(201);
    expect(serviceMocks.createTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        formId: '9a8b7c6d-1111-4222-8333-444455556666',
        formResponses: { affected_user: 'jdoe@client.example' }
      }),
      expect.anything()
    );
  });

  it('400s on a missing subject', async () => {
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID })
    });
    expect(res.status).toBe(400);
  });

  // #5367: the mobile New-ticket form names the requester CONTACT. The route
  // spreads the parsed body, so this asserts the SCHEMA carries the field —
  // an omitted key is stripped silently and the ticket lands with no requester.
  it('passes requesterContactId through to createTicket', async () => {
    serviceMocks.createTicket.mockResolvedValue({ id: 't-5', internalNumber: 'T-2026-0005' });
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'Printer offline', requesterContactId: CONTACT_ID })
    });
    expect(res.status).toBe(201);
    expect(serviceMocks.createTicket).toHaveBeenCalledWith(
      expect.objectContaining({ requesterContactId: CONTACT_ID, source: 'manual' }),
      expect.anything()
    );
  });

  it('400s on a non-uuid requesterContactId before reaching the service', async () => {
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'x', requesterContactId: 'not-a-uuid' })
    });
    expect(res.status).toBe(400);
    expect(serviceMocks.createTicket).not.toHaveBeenCalled();
  });

  // The same-org rule stays where it already is — `assertRequesterContactInOrg`
  // in the service, which runs before the ticket number is allocated. The route
  // only has to surface it; this pins the status/code the client sees.
  it('surfaces the service cross-org contact rejection as 400 with its code', async () => {
    const { TicketServiceError } = await vi.importActual<typeof import('../../services/ticketService')>('../../services/ticketService');
    serviceMocks.createTicket.mockRejectedValue(
      new TicketServiceError('Requester contact must belong to the ticket organization', 400, 'REQUESTER_CONTACT_WRONG_ORG')
    );
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'x', requesterContactId: CONTACT_ID })
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'REQUESTER_CONTACT_WRONG_ORG' });
  });

  it('maps TicketServiceError status through (404 org)', async () => {
    const { TicketServiceError } = await vi.importActual<typeof import('../../services/ticketService')>('../../services/ticketService');
    serviceMocks.createTicket.mockRejectedValue(new TicketServiceError('Organization not found', 404));
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'x' })
    });
    expect(res.status).toBe(404);
  });

  it('403 when canAccessOrg returns false for the body orgId', async () => {
    authRef.current = { ...DEFAULT_AUTH, canAccessOrg: () => false };
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'Unauthorized ticket' })
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toHaveProperty('error', 'Access to this organization denied');
    expect(serviceMocks.createTicket).not.toHaveBeenCalled();
  });
});

describe('staff requester contact saves', () => {
  const post = (body: Record<string, unknown> = {}) => makeApp().request('/tickets', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orgId: ORG_ID, subject: 'New request', ...body }),
  });
  const manual = { submitterName: 'New Person', submitterEmail: 'new@example.com', saveRequesterContact: true };

  beforeEach(() => {
    vi.clearAllMocks();
    resetAuth();
    authRef.current = { ...authRef.current, principal: { kind: 'user_session' } } as typeof authRef.current;
    transactionEvents.length = 0;
    contactLinkMock.mockResolvedValue({ contactId: CONTACT_ID, outcome: 'created' });
    serviceMocks.createTicket.mockResolvedValue({ id: 'ticket-created', requesterContactId: CONTACT_ID });
    serviceMocks.updateTicketFields.mockResolvedValue({ id: TICKET_ID, requesterContactId: CONTACT_ID });
    requesterTicketLockMock.mockResolvedValue({ id: TICKET_ID, orgId: ORG_ID, deletedAt: null, mergedIntoTicketId: null });
  });

  it('creates a zero-role contact with the staff actor inside the ticket savepoint and audits it', async () => {
    const response = await post(manual);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ requesterContactLinked: true });
    expect(contactLinkMock).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG_ID, email: 'new@example.com', name: 'New Person',
      actor: { userId: 'u-1' }, createdVia: 'staff', roles: [], unionRoles: [],
    });
    expect(serviceMocks.createTicket).toHaveBeenCalledWith(
      expect.objectContaining({ requesterContactId: CONTACT_ID }), expect.anything(),
    );
    expect(serviceMocks.createTicket.mock.calls[0]![0]).not.toHaveProperty('saveRequesterContact');
    expect(transactionEvents).toEqual(['begin', 'commit']);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'contact.create', resourceId: CONTACT_ID, orgId: ORG_ID,
    }));
  });

  it('reuses a unique contact without auditing an existing person as newly created', async () => {
    contactLinkMock.mockResolvedValue({ contactId: CONTACT_ID, outcome: 'linked' });
    expect((await post(manual)).status).toBe(201);
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('leaves shared-address attribution unlinked and reports it explicitly', async () => {
    contactLinkMock.mockResolvedValue({ contactId: null, outcome: 'ambiguous' });
    const response = await post(manual);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ requesterContactLinked: false });
    expect(serviceMocks.createTicket.mock.calls[0]![0]).not.toHaveProperty('requesterContactId');
  });

  it('rolls back contact creation before translating a refused ticket save to a 4xx', async () => {
    const { TicketServiceError } = await import('../../services/ticketService');
    serviceMocks.createTicket.mockRejectedValueOnce(new TicketServiceError('Invalid category', 400));
    const response = await post(manual);
    expect(response.status).toBe(400);
    expect(transactionEvents).toEqual(['begin', 'rollback']);
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it.each([
    { submitterName: 'Name only' },
    { submitterEmail: 'not-an-email' },
    { submitterEmail: 'new@example.com', submittedBy: CONTACT_ID },
    { submitterEmail: 'new@example.com', requesterContactId: CONTACT_ID },
  ])('refuses invalid or conflicting contact-save input before any contact write: %o', async (fields) => {
    expect((await post({ ...fields, saveRequesterContact: true })).status).toBe(400);
    expect(contactLinkMock).not.toHaveBeenCalled();
  });

  it('does not change legacy free-text saves without the opt-in', async () => {
    expect((await post({ submitterEmail: 'old@example.com' })).status).toBe(201);
    expect(contactLinkMock).not.toHaveBeenCalled();
    expect(requesterTransactionMock).not.toHaveBeenCalled();
  });

  it('refuses machine principals and inaccessible organizations without creating a contact', async () => {
    authRef.current = { ...authRef.current, principal: { kind: 'api_key' } } as typeof authRef.current;
    expect((await post(manual)).status).toBe(403);
    expect(contactLinkMock).not.toHaveBeenCalled();
    authRef.current = { ...authRef.current, canAccessOrg: () => false };
    expect((await post(manual)).status).toBe(403);
    expect(contactLinkMock).not.toHaveBeenCalled();
  });

  it('does not link a matched contact outside the caller site reach', async () => {
    authRef.current = { ...authRef.current, allowedSiteIds: [] } as typeof authRef.current;
    contactLinkMock.mockResolvedValue({ contactId: CONTACT_ID, outcome: 'linked' });
    contactScopeMock.mockResolvedValue({ orgId: ORG_ID, siteId: 'barred-site' });
    const response = await post(manual);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ requesterContactLinked: false });
    expect(serviceMocks.createTicket.mock.calls[0]![0]).not.toHaveProperty('requesterContactId');
  });

  it('refuses a directly selected contact from a barred site', async () => {
    authRef.current = { ...authRef.current, allowedSiteIds: [] } as typeof authRef.current;
    contactScopeMock.mockResolvedValue({ orgId: ORG_ID, siteId: 'barred-site' });
    expect((await post({ requesterContactId: CONTACT_ID })).status).toBe(404);
    expect(serviceMocks.createTicket).not.toHaveBeenCalled();
  });

  describe('editing the requester', () => {
    const patch = (body: Record<string, unknown> = manual) => makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    beforeEach(() => {
      dbSelectMock.mockReset();
      dbSelectMock.mockResolvedValue([{ ...STUB_TICKET, orgId: ORG_ID }]);
    });
    afterEach(() => dbSelectMock.mockReset());

    it('pins the contact before locking and rechecking the ticket, clears the previous login, and saves atomically', async () => {
      const response = await patch();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ requesterContactLinked: true, data: { requesterContactId: CONTACT_ID } });
      expect(contactLinkMock.mock.invocationCallOrder[0]).toBeLessThan(requesterTicketLockMock.mock.invocationCallOrder[0]!);
      expect(dbSelectMock).toHaveBeenCalledTimes(2);
      expect(serviceMocks.updateTicketFields).toHaveBeenCalledWith(
        TICKET_ID,
        { submittedBy: null, submitterName: manual.submitterName, submitterEmail: manual.submitterEmail, requesterContactId: CONTACT_ID },
        expect.objectContaining({ userId: 'u-1' }), undefined, { deviceLinkSource: 'technician' },
      );
      expect(transactionEvents).toEqual(['begin', 'commit']);
      expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'contact.create', resourceId: CONTACT_ID,
      }));
    });

    it.each([
      { locked: null, status: 404 },
      { locked: { orgId: ORG_ID, deletedAt: new Date() }, status: 404 },
      { locked: { orgId: CONTACT_ID }, status: 404 },
      { locked: { orgId: ORG_ID, mergedIntoTicketId: CONTACT_ID }, status: 409 },
    ])('rolls back contact resolution for missing, deleted, moved or merged tickets: %o', async ({ locked, status }) => {
      requesterTicketLockMock.mockResolvedValueOnce(locked);
      expect((await patch()).status).toBe(status);
      expect(contactLinkMock).toHaveBeenCalledOnce();
      expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
      expect(transactionEvents).toEqual(['begin', 'rollback']);
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('rechecks scoped access under the ticket lock', async () => {
      dbSelectMock.mockResolvedValueOnce([{ ...STUB_TICKET, orgId: ORG_ID }]).mockResolvedValueOnce([]);
      expect((await patch()).status).toBe(404);
      expect(contactLinkMock).toHaveBeenCalledOnce();
      expect(transactionEvents).toEqual(['begin', 'rollback']);
    });

    it('does not resolve a contact when the initial ticket access check fails', async () => {
      dbSelectMock.mockResolvedValueOnce([]);
      expect((await patch()).status).toBe(404);
      expect(contactLinkMock).not.toHaveBeenCalled();
      expect(requesterTransactionMock).not.toHaveBeenCalled();
    });

    it('rolls back contact creation when the ticket edit is refused', async () => {
      serviceMocks.updateTicketFields.mockRejectedValueOnce(new TicketServiceError('Edit refused', 400));
      expect((await patch()).status).toBe(400);
      expect(transactionEvents).toEqual(['begin', 'rollback']);
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('explicitly clears the old contact when the new email has ambiguous ownership', async () => {
      contactLinkMock.mockResolvedValueOnce({ contactId: null, outcome: 'ambiguous' });
      const response = await patch();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ requesterContactLinked: false });
      expect(serviceMocks.updateTicketFields.mock.calls[0]![1]).toHaveProperty('requesterContactId', null);
    });

    it.each([
      { subject: 'Regular field edit' },
      { submittedBy: null, requesterContactId: CONTACT_ID },
      { submittedBy: CONTACT_ID },
      { submittedBy: null, requesterContactId: null, submitterEmail: null },
    ])('does not auto-create contacts for other edits: %o', async (body) => {
      expect((await patch(body)).status).toBe(200);
      expect(contactLinkMock).not.toHaveBeenCalled();
      expect(requesterTransactionMock).not.toHaveBeenCalled();
    });

    it('requires requester saves to be separate from budget and other field edits', async () => {
      expect((await patch({ ...manual, budgetMinutes: 60 })).status).toBe(400);
      expect(contactLinkMock).not.toHaveBeenCalled();
      expect(requesterTicketLockMock).not.toHaveBeenCalled();
    });
  });
});

describe('GET /tickets/requesters', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('returns the org requesters for an accessible org', async () => {
    serviceMocks.listRequestersForOrg.mockResolvedValue([
      { id: 'pu-1', name: 'Jane Doe', email: 'jane@example.com' }
    ]);
    const res = await makeApp().request(`/tickets/requesters?orgId=${ORG_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual([{ id: 'pu-1', name: 'Jane Doe', email: 'jane@example.com' }]);
    expect(serviceMocks.listRequestersForOrg).toHaveBeenCalledWith(ORG_ID);
  });

  it('403s when the caller cannot access the org (cross-tenant)', async () => {
    authRef.current = { ...DEFAULT_AUTH, canAccessOrg: () => false };
    const res = await makeApp().request(`/tickets/requesters?orgId=${ORG_ID}`);
    expect(res.status).toBe(403);
    expect(serviceMocks.listRequestersForOrg).not.toHaveBeenCalled();
  });

  it('400s on a missing or malformed orgId', async () => {
    expect((await makeApp().request('/tickets/requesters')).status).toBe(400);
    expect((await makeApp().request('/tickets/requesters?orgId=not-a-uuid')).status).toBe(400);
    expect(serviceMocks.listRequestersForOrg).not.toHaveBeenCalled();
  });

  it('is not captured by the /:id param route', async () => {
    serviceMocks.listRequestersForOrg.mockResolvedValue([]);
    const res = await makeApp().request(`/tickets/requesters?orgId=${ORG_ID}`);
    // A 200 (not the 400 that an :id uuid-param would produce for "requesters") proves ordering.
    expect(res.status).toBe(200);
  });
});

describe('GET /tickets/stats', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('aggregates open / unassigned / mine / breached counts via groupBy and returns atRisk', async () => {
    // auth user id is 'u-1' (set in requireScope mock above)
    // Rows: open+assigned-to-u1+not-breached(3), new+unassigned+breached(2)
    const mockRows = [
      { status: 'open', assignedTo: 'u-1', breached: false, count: 3 },
      { status: 'new',  assignedTo: null,   breached: true,  count: 2 }
    ];
    dbGroupByMock.mockResolvedValue(mockRows);
    dbSelectMock.mockResolvedValue([{ atRisk: 4 }]);

    const res = await makeApp().request('/tickets/stats');
    expect(res.status).toBe(200);

    const body = await res.json();
    // open: both rows have open-statuses ('open','new') → 3+2 = 5
    // unassigned: row 2 has no assignedTo → 2
    // mine: row 1 has assignedTo === 'u-1' → 3
    // breached: row 2 has breached=true → 2
    expect(body.data).toEqual({ open: 5, unassigned: 2, mine: 3, breached: 2, atRisk: 4 });

    // Ensure groupBy was used (not orderBy) — the mock resolves via dbGroupByMock
    expect(dbGroupByMock).toHaveBeenCalledTimes(1);
  });

  it('excludes soft-deleted tickets from queue counts (deleted_at IS NULL)', async () => {
    // Phase 6: /stats appends isNull(tickets.deletedAt) so soft-deleted tickets
    // never inflate the queue tab / dashboard-widget counts.
    dbGroupByMock.mockResolvedValue([]);
    dbSelectMock.mockResolvedValue([{ atRisk: 0 }]);
    const res = await makeApp().request('/tickets/stats');
    expect(res.status).toBe(200);

    expect(lastWhereArgs.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
    expect(serialized).toContain('deletedAt');
    expect(serialized).toContain('is null');
  });

  it('excludes merged tombstones from queue counts (#8972)', async () => {
    dbGroupByMock.mockResolvedValue([]);
    dbSelectMock.mockResolvedValue([{ atRisk: 0 }]);
    const res = await makeApp().request('/tickets/stats');
    expect(res.status).toBe(200);
    expect(JSON.stringify(lastWhereArgs[0]!.conditions)).toContain('mergedIntoTicketId');
  });

  it('403 when partner scope has null partnerId (broken context)', async () => {
    authRef.current = { ...DEFAULT_AUTH, scope: 'partner', partnerId: null };
    const res = await makeApp().request('/tickets/stats');
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toHaveProperty('error', 'Partner context required');
  });

  it('narrows counts to the requested orgId, matching GET /tickets', async () => {
    // A partner-scoped caller viewing one org's ticket queue must get that
    // org's counts, not partner-wide counts — same bug shape as the /tickets
    // list, which already applies q.orgId (line ~302 above). accessibleOrgIds
    // deliberately does NOT include ORG_ID, so a pass here can only come from
    // an explicit orgId condition the handler adds — not from the ambient
    // partner-wide inArray(accessibleOrgIds) scope condition.
    authRef.current = {
      ...DEFAULT_AUTH,
      scope: 'partner',
      partnerId: 'p-1',
      accessibleOrgIds: ['some-other-org'],
      canAccessOrg: () => true,
    };
    dbGroupByMock.mockResolvedValue([]);
    dbSelectMock.mockResolvedValue([{ atRisk: 0 }]);

    const res = await makeApp().request(`/tickets/stats?orgId=${ORG_ID}`);

    expect(res.status).toBe(200);
    expect(lastWhereArgs.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
    expect(serialized).toContain(ORG_ID);
  });

  it('403s when the requested orgId is outside the caller access', async () => {
    authRef.current = { ...DEFAULT_AUTH, scope: 'partner', partnerId: 'p-1', canAccessOrg: () => false };

    const res = await makeApp().request(`/tickets/stats?orgId=${ORG_ID}`);

    expect(res.status).toBe(403);
    expect(dbGroupByMock).not.toHaveBeenCalled();
    expect(dbSelectMock).not.toHaveBeenCalled();
  });
});

describe('GET /tickets/:id — scoped pre-check', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('constrains partner ticket lookup to the user accessible org ids', async () => {
    authRef.current = { ...DEFAULT_AUTH, accessibleOrgIds: ['org-visible'] };
    dbSelectMock.mockResolvedValue([]);

    const res = await makeApp().request(`/tickets/${TICKET_ID}`);

    expect(res.status).toBe(404);
    expect(lastWhereArgs.length).toBeGreaterThan(0);
    expect(JSON.stringify(lastWhereArgs[0]!.conditions)).toContain('org-visible');
  });

  it('returns 404 when getScopedTicketOr404 finds no row even if service would succeed', async () => {
    // The scoped SELECT returns nothing (out-of-scope or missing ticket)
    dbSelectMock.mockResolvedValue([]);

    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toHaveProperty('error', 'Ticket not found');
  });

  it('returns the ticket when the scoped lookup resolves a row', async () => {
    // First call: getScopedTicketOr404 (the .limit(1) select)
    // Second call onwards: decoration + child queries (alertLinks) — return empty arrays
    dbSelectMock
      .mockResolvedValueOnce([STUB_TICKET]) // scoped ticket lookup
      .mockResolvedValue([]);               // decoration + alert links child queries

    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ id: TICKET_ID, subject: 'Printer' });
  });

  it('decorates the detail response with orgName, deviceHostname, assigneeName', async () => {
    dbSelectMock
      .mockResolvedValueOnce([STUB_TICKET]) // scoped ticket lookup
      .mockResolvedValueOnce([{ orgName: 'Acme Corp', deviceHostname: 'WS-042', assigneeName: 'Tess Tech' }]) // decoration query
      .mockResolvedValue([]);               // alert links child query

    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    // Strictly additive: raw row fields still present alongside the decoration.
    expect(body.data).toMatchObject({
      id: TICKET_ID,
      subject: 'Printer',
      orgName: 'Acme Corp',
      deviceHostname: 'WS-042',
      assigneeName: 'Tess Tech'
    });
    expect(body.data).toHaveProperty('comments');
    expect(body.data).toHaveProperty('alertLinks');
  });

  it('decoration is null-safe for tickets with no device or assignee', async () => {
    dbSelectMock
      .mockResolvedValueOnce([STUB_TICKET]) // scoped ticket lookup
      .mockResolvedValueOnce([{ orgName: 'Acme Corp', deviceHostname: null, assigneeName: null }]) // left joins miss
      .mockResolvedValue([]);               // alert links child query

    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.orgName).toBe('Acme Corp');
    expect(body.data.deviceHostname).toBeNull();
    expect(body.data.assigneeName).toBeNull();
  });

  it('decoration falls back to nulls when the decoration query returns no row', async () => {
    dbSelectMock
      .mockResolvedValueOnce([STUB_TICKET]) // scoped ticket lookup
      .mockResolvedValue([]);               // decoration returns nothing + alert links

    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.orgName).toBeNull();
    expect(body.data.deviceHostname).toBeNull();
    expect(body.data.assigneeName).toBeNull();
  });

  it('detail comments carry replyApprovedByName for an AI reply and null otherwise', async () => {
    const now = new Date().toISOString();
    dbSelectMock
      .mockResolvedValueOnce([STUB_TICKET])  // scoped ticket lookup
      .mockResolvedValueOnce([])             // decoration query
      .mockResolvedValueOnce([               // comments query
        { id: 'c-ai', ticketId: TICKET_ID, content: 'hello', deletedAt: null, editedAt: null, createdAt: now, isPublic: true, originPrincipalKind: 'ai_agent', replyIntentId: 'intent-1' },
        { id: 'c-tech', ticketId: TICKET_ID, content: 'hi', deletedAt: null, editedAt: null, createdAt: now, isPublic: true, originPrincipalKind: 'user', replyIntentId: null }
      ])
      .mockResolvedValueOnce([])             // attachments
      .mockResolvedValueOnce([{ id: 'intent-1', name: 'Tess Tech' }]) // reply approver lookup
      .mockResolvedValue([]);

    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(200);
    const byId = Object.fromEntries((await res.json()).data.comments.map((c: { id: string }) => [c.id, c]));
    expect(byId['c-ai'].replyApprovedByName).toBe('Tess Tech');
    expect(byId['c-tech'].replyApprovedByName).toBeNull();
  });

  it('returns soft-deleted comments to staff as tombstones with empty content', async () => {
    const deletedAt = new Date('2026-06-20T10:00:00Z').toISOString();
    dbSelectMock
      .mockResolvedValueOnce([STUB_TICKET])  // scoped ticket lookup
      .mockResolvedValueOnce([])             // decoration query
      .mockResolvedValueOnce([              // comments query
        { id: 'c-1', ticketId: TICKET_ID, content: 'visible', deletedAt: null,  editedAt: null, createdAt: new Date().toISOString() },
        { id: 'c-2', ticketId: TICKET_ID, content: 'secret',  deletedAt: deletedAt, editedAt: null, createdAt: new Date().toISOString() }
      ])
      .mockResolvedValue([]);               // alert links

    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const comments = body.data.comments;

    // Non-deleted comment: real content, deleted:false
    const live = comments.find((c: any) => c.id === 'c-1');
    expect(live).toBeTruthy();
    expect(live.content).toBe('visible');
    expect(live.deleted).toBe(false);

    // Deleted comment: tombstone with empty content — prior text must not reach client
    const tomb = comments.find((c: any) => c.id === 'c-2');
    expect(tomb).toBeTruthy();
    expect(tomb.deleted).toBe(true);
    expect(tomb.content).toBe('');  // prior text must not leak to the client
  });
});

describe('ticket triage suggestion routes', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('GET /tickets/triage-evaluation returns scoped evaluation summary', async () => {
    vi.mocked(evaluateTicketTriage).mockResolvedValue({
      labelWindowDays: 90,
      totalLabels: 3,
      acceptedSuggestionLabels: 1,
      manualOverrideLabels: 2,
      rejectedSuggestionLabels: 0,
      categoryLabels: 1,
      priorityLabels: 1,
      assigneeLabels: 1,
      overrideRate: 0.67,
    });

    const res = await makeApp().request('/tickets/triage-evaluation?labelWindowDays=90');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary.overrideRate).toBe(0.67);
    expect(vi.mocked(evaluateTicketTriage)).toHaveBeenCalledWith(expect.objectContaining({
      labelWindowDays: 90,
    }));
  });

  it('GET /tickets/triage-evaluation can scope evaluation to one accessible org', async () => {
    vi.mocked(evaluateTicketTriage).mockResolvedValue({
      labelWindowDays: 30,
      totalLabels: 1,
      acceptedSuggestionLabels: 1,
      manualOverrideLabels: 0,
      rejectedSuggestionLabels: 0,
      categoryLabels: 0,
      priorityLabels: 1,
      assigneeLabels: 0,
      overrideRate: 0,
    });

    const res = await makeApp().request(`/tickets/triage-evaluation?labelWindowDays=30&orgId=${ORG_ID}`);

    expect(res.status).toBe(200);
    expect(vi.mocked(evaluateTicketTriage)).toHaveBeenCalledWith({
      orgIds: [ORG_ID],
      labelWindowDays: 30,
    });
  });

  it('GET /tickets/triage-evaluation propagates the caller site ceiling', async () => {
    authRef.current = {
      ...DEFAULT_AUTH,
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      allowedSiteIds: ['site-visible'],
    } as typeof authRef.current;
    vi.mocked(evaluateTicketTriage).mockResolvedValue({
      labelWindowDays: 90,
      totalLabels: 0,
      acceptedSuggestionLabels: 0,
      manualOverrideLabels: 0,
      rejectedSuggestionLabels: 0,
      categoryLabels: 0,
      priorityLabels: 0,
      assigneeLabels: 0,
      overrideRate: null,
    });

    const res = await makeApp().request('/tickets/triage-evaluation');

    expect(res.status).toBe(200);
    expect(vi.mocked(evaluateTicketTriage)).toHaveBeenCalledWith({
      orgIds: [ORG_ID],
      labelWindowDays: 90,
      allowedSiteIds: ['site-visible'],
    });

    authRef.current = { ...authRef.current, allowedSiteIds: [] } as typeof authRef.current;
    const zeroSiteRes = await makeApp().request('/tickets/triage-evaluation');
    expect(zeroSiteRes.status).toBe(200);
    expect(vi.mocked(evaluateTicketTriage)).toHaveBeenLastCalledWith({
      orgIds: [ORG_ID],
      labelWindowDays: 90,
      allowedSiteIds: [],
    });
  });

  it('GET /tickets/triage-evaluation rejects inaccessible explicit org scope', async () => {
    authRef.current = {
      ...DEFAULT_AUTH,
      canAccessOrg: () => false,
    };

    const res = await makeApp().request(`/tickets/triage-evaluation?orgId=${ORG_ID}`);

    expect(res.status).toBe(403);
    expect(vi.mocked(evaluateTicketTriage)).not.toHaveBeenCalled();
  });

  it('GET /tickets/:id/triage-suggestion returns a scoped suggestion', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    vi.mocked(getTicketTriageSuggestion).mockResolvedValue({
      enabled: true,
      flagSource: 'org_settings',
      suggestion: {
        modelVersion: 'ticket-triage-rules-v0',
        confidence: 0.72,
        priority: 'high',
        categoryId: null,
        categoryName: null,
        reasons: ['high-impact keywords'],
      },
    });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/triage-suggestion`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.suggestion.priority).toBe('high');
    expect(vi.mocked(getTicketTriageSuggestion)).toHaveBeenCalledWith(expect.objectContaining({ id: TICKET_ID }));
  });

  it('POST /tickets/:id/triage-suggestion/apply tags update as suggestion feedback', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    vi.mocked(getTicketTriageSuggestion).mockResolvedValue({
      enabled: true,
      flagSource: 'org_settings',
      suggestion: {
        modelVersion: 'ticket-triage-rules-v0',
        confidence: 0.72,
        priority: 'high',
        categoryId: null,
        categoryName: null,
        reasons: ['high-impact keywords'],
      },
    });
    serviceMocks.updateTicketFields.mockResolvedValue({ ...STUB_TICKET, priority: 'high' });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/triage-suggestion/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ priority: 'high' }),
    });

    expect(res.status).toBe(200);
    expect(serviceMocks.updateTicketFields).toHaveBeenCalledWith(
      TICKET_ID,
      { priority: 'high' },
      expect.objectContaining({
        userId: 'u-1',
        triageFeedbackSource: 'suggestion',
        triageFeedbackMetadata: {
          modelVersion: 'ticket-triage-rules-v0',
          suggestedPriority: 'high',
          suggestedCategoryId: null,
          suggestedCategoryName: null,
          confidence: 0.72,
          reasons: ['high-impact keywords'],
        },
      }),
    );
  });

  it('POST /tickets/:id/triage-suggestion/apply rejects stale suggested values', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    vi.mocked(getTicketTriageSuggestion).mockResolvedValue({
      enabled: true,
      flagSource: 'org_settings',
      suggestion: {
        modelVersion: 'ticket-triage-rules-v0',
        confidence: 0.72,
        priority: 'high',
        categoryId: null,
        categoryName: null,
        reasons: ['high-impact keywords'],
      },
    });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/triage-suggestion/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ priority: 'urgent' }),
    });

    expect(res.status).toBe(409);
    expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
  });

  it('POST /tickets/:id/triage-suggestion/reject records explicit rejection feedback', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    vi.mocked(getTicketTriageSuggestion).mockResolvedValue({
      enabled: true,
      flagSource: 'org_settings',
      suggestion: {
        modelVersion: 'ticket-triage-rules-v0',
        confidence: 0.72,
        priority: 'high',
        categoryId: '00000000-0000-4000-8000-000000000123',
        categoryName: 'Hardware',
        reasons: ['matched Hardware'],
      },
    });
    vi.mocked(emitTicketTriageFeedback).mockResolvedValue(undefined);

    const res = await makeApp().request(`/tickets/${TICKET_ID}/triage-suggestion/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Wrong queue' }),
    });

    expect(res.status).toBe(200);
    expect(emitTicketTriageFeedback).toHaveBeenCalledWith(expect.objectContaining({
      orgId: STUB_TICKET.orgId,
      ticketId: TICKET_ID,
      eventType: 'ticket.triage_rejected',
      dedupeKey: 'reject:ticket-triage-rules-v0:high:00000000-0000-4000-8000-000000000123',
      outcome: 'rejected',
      actorUserId: 'u-1',
      metadata: expect.objectContaining({
        acceptedSuggestion: false,
        rejectedSuggestion: true,
        modelVersion: 'ticket-triage-rules-v0',
        suggestedPriority: 'high',
        suggestedCategoryId: '00000000-0000-4000-8000-000000000123',
        note: 'Wrong queue',
      }),
    }));
    expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
  });
});

describe('POST /tickets/:id/status', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('calls changeTicketStatus with id, status, opts, actor and returns 200', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]); // getScopedTicketOr404
    serviceMocks.changeTicketStatus.mockResolvedValue({ ...STUB_TICKET, status: 'closed' });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', resolutionNote: 'Fixed it' })
    });
    expect(res.status).toBe(200);
    expect(serviceMocks.changeTicketStatus).toHaveBeenCalledWith(
      TICKET_ID,
      expect.objectContaining({ status: 'resolved' }),
      expect.objectContaining({ resolutionNote: 'Fixed it' }),
      expect.objectContaining({ userId: 'u-1' })
    );
  });

  it('returns 404 when scoped pre-check finds no ticket', async () => {
    dbSelectMock.mockResolvedValueOnce([]); // getScopedTicketOr404 → not found
    const res = await makeApp().request(`/tickets/${TICKET_ID}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'open' })
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.changeTicketStatus).not.toHaveBeenCalled();
  });

  it('maps 409 TicketServiceError through from service', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    const { TicketServiceError } = await vi.importActual<typeof import('../../services/ticketService')>('../../services/ticketService');
    serviceMocks.changeTicketStatus.mockRejectedValue(new TicketServiceError('Cannot transition', 409));

    const res = await makeApp().request(`/tickets/${TICKET_ID}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'pending' })
    });
    expect(res.status).toBe(409);
  });
});

describe('POST /tickets/:id/status — merged tombstone (#8972 W1)', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('handleServiceError maps TicketMergedError to 409 { error, code: TICKET_MERGED, details: { mergedIntoTicketId } }', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    const { TicketMergedError } = await import('../../services/ticketMerge/errors');
    serviceMocks.changeTicketStatus.mockRejectedValue(new TicketMergedError(TICKET_ID, 'surv-1'));
    // The production app.onError rebuilds an HTTPException's body WITHOUT
    // `details`, so the route itself must map it: an app whose onError answers
    // 500 proves the 409 + survivor id come from handleServiceError.
    const app = makeApp();
    app.onError((_err, c) => c.json({ error: 'unmapped' }, 500));

    const res = await app.request(`/tickets/${TICKET_ID}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'pending' })
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: expect.any(String), code: 'TICKET_MERGED', details: { mergedIntoTicketId: 'surv-1' },
    });
  });
});

describe('POST /tickets/:id/assign', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  const ASSIGNEE_ID = '5a6b7c8d-1234-4321-abcd-000011112222';

  it('calls assignTicket with id, assigneeId, actor and returns 200', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    serviceMocks.assignTicket.mockResolvedValue({ ...STUB_TICKET, assignedTo: ASSIGNEE_ID });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assigneeId: ASSIGNEE_ID })
    });
    expect(res.status).toBe(200);
    expect(serviceMocks.assignTicket).toHaveBeenCalledWith(
      TICKET_ID,
      ASSIGNEE_ID,
      expect.objectContaining({ userId: 'u-1' })
    );
  });

  it('returns 404 when scoped pre-check finds no ticket', async () => {
    dbSelectMock.mockResolvedValueOnce([]);
    const res = await makeApp().request(`/tickets/${TICKET_ID}/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assigneeId: ASSIGNEE_ID })
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.assignTicket).not.toHaveBeenCalled();
  });
});

describe('DELETE /tickets/:id — soft-delete', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('calls softDeleteTicket and returns 200', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]); // getScopedTicketOr404
    serviceMocks.softDeleteTicket.mockResolvedValue({ id: TICKET_ID });

    const res = await makeApp().request(`/tickets/${TICKET_ID}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(serviceMocks.softDeleteTicket).toHaveBeenCalledWith(
      TICKET_ID,
      expect.objectContaining({ userId: 'u-1' })
    );
  });

  it('returns 404 when the ticket is out of scope / already deleted (scoped pre-check empty)', async () => {
    dbSelectMock.mockResolvedValueOnce([]); // getScopedTicketOr404 excludes deleted rows
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(serviceMocks.softDeleteTicket).not.toHaveBeenCalled();
  });

  it('maps a 409 TicketServiceError (already deleted) through from the service', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    serviceMocks.softDeleteTicket.mockRejectedValue(new TicketServiceError('Ticket already deleted', 409));
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, { method: 'DELETE' });
    expect(res.status).toBe(409);
  });
});

describe('POST /tickets/:id/restore', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('calls restoreTicket (finding the deleted row) and returns 200', async () => {
    dbSelectMock.mockResolvedValueOnce([{ ...STUB_TICKET, deletedAt: new Date().toISOString() }]); // getScopedTicketOr404 includeDeleted
    serviceMocks.restoreTicket.mockResolvedValue({ ...STUB_TICKET, deletedAt: null });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/restore`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(serviceMocks.restoreTicket).toHaveBeenCalledWith(
      TICKET_ID,
      expect.objectContaining({ userId: 'u-1' })
    );
  });

  it('returns 404 when the id is out of scope', async () => {
    dbSelectMock.mockResolvedValueOnce([]);
    const res = await makeApp().request(`/tickets/${TICKET_ID}/restore`, { method: 'POST' });
    expect(res.status).toBe(404);
    expect(serviceMocks.restoreTicket).not.toHaveBeenCalled();
  });
});

const MANAGE_PERMS = { permissions: [{ resource: 'tickets', action: 'manage' }] };

describe('GET /tickets?deleted=only — archived queue gate', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('403s without ticket-management permission (no permissions on context)', async () => {
    const res = await makeApp().request('/tickets?deleted=only');
    expect(res.status).toBe(403);
  });

  it('returns the archived queue for a ticket-manager', async () => {
    (authRef.current as any).permissions = MANAGE_PERMS;
    dbSelectMock.mockResolvedValue([{ id: 't-1', subject: 'Spam', deletedAt: new Date().toISOString() }]);
    const res = await makeApp().request('/tickets?deleted=only');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({ deletedAt: expect.any(String) });
  });
});

describe('POST /tickets/bulk — delete action', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('403s when the caller lacks tickets:manage', async () => {
    const res = await makeApp().request('/tickets/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticketIds: [TICKET_ID], action: 'delete' })
    });
    expect(res.status).toBe(403);
    expect(serviceMocks.softDeleteTicket).not.toHaveBeenCalled();
  });

  it('soft-deletes each in-scope ticket for a manager', async () => {
    (authRef.current as any).permissions = MANAGE_PERMS;
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]); // getScopedTicketOr404 for the one id
    serviceMocks.softDeleteTicket.mockResolvedValue({ id: TICKET_ID });

    const res = await makeApp().request('/tickets/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticketIds: [TICKET_ID], action: 'delete' })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ updated: 1, total: 1 });
    expect(serviceMocks.softDeleteTicket).toHaveBeenCalledWith(TICKET_ID, expect.objectContaining({ userId: 'u-1' }));
  });
});

describe('POST /tickets/:id/comments', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('calls addTicketComment and returns 201', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    serviceMocks.addTicketComment.mockResolvedValue({
      comment: { id: 'c-1', content: 'On it', isPublic: true },
      firstResponseStamped: true
    });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'On it', isPublic: true })
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data).toMatchObject({ id: 'c-1', content: 'On it' });
  });

  it('returns 404 when scoped pre-check finds no ticket', async () => {
    dbSelectMock.mockResolvedValueOnce([]);
    const res = await makeApp().request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'hi', isPublic: false })
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.addTicketComment).not.toHaveBeenCalled();
  });
});

describe('POST /tickets/:id/alerts', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('calls linkAlertToTicket and returns 201', async () => {
    const ALERT_ID = '4f3f2e9f-2222-4333-9444-555566667777';
    dbSelectMock
      .mockResolvedValueOnce([STUB_TICKET])          // ticket fetch
      .mockResolvedValueOnce([{ deviceId: null }]);  // alert row (site gate)
    serviceMocks.linkAlertToTicket.mockResolvedValue({ id: 'link-1', ticketId: TICKET_ID, alertId: ALERT_ID });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alertId: ALERT_ID })
    });
    expect(res.status).toBe(201);
    expect(serviceMocks.linkAlertToTicket).toHaveBeenCalledWith(
      TICKET_ID,
      ALERT_ID,
      expect.objectContaining({ userId: 'u-1' })
    );
  });

  it('returns 404 when scoped pre-check finds no ticket', async () => {
    const ALERT_ID = '4f3f2e9f-2222-4333-9444-555566667777';
    dbSelectMock.mockResolvedValueOnce([]);
    const res = await makeApp().request(`/tickets/${TICKET_ID}/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alertId: ALERT_ID })
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.linkAlertToTicket).not.toHaveBeenCalled();
  });
});

describe('DELETE /tickets/:id/alerts/:alertId', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  const ALERT_ID = '4f3f2e9f-2222-4333-9444-555566667777';

  it('calls unlinkAlertFromTicket and returns 200', async () => {
    dbSelectMock
      .mockResolvedValueOnce([STUB_TICKET])          // ticket fetch
      .mockResolvedValueOnce([{ deviceId: null }]);  // alert row (site gate)
    serviceMocks.unlinkAlertFromTicket.mockResolvedValue({ ticketId: TICKET_ID, alertId: ALERT_ID });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/alerts/${ALERT_ID}`, {
      method: 'DELETE'
    });
    expect(res.status).toBe(200);
    expect(serviceMocks.unlinkAlertFromTicket).toHaveBeenCalledWith(
      TICKET_ID,
      ALERT_ID,
      expect.objectContaining({ userId: 'u-1' })
    );
  });

  it('returns 404 when scoped pre-check finds no ticket', async () => {
    dbSelectMock.mockResolvedValueOnce([]);
    const res = await makeApp().request(`/tickets/${TICKET_ID}/alerts/${ALERT_ID}`, {
      method: 'DELETE'
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.unlinkAlertFromTicket).not.toHaveBeenCalled();
  });
});

describe('PATCH /tickets/:id — delegates to updateTicketFields', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('returns 404 when the scoped pre-check finds no ticket (out of scope) and never calls the service', async () => {
    dbSelectMock.mockResolvedValueOnce([]); // getScopedTicketOr404: no row

    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Updated subject' })
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toHaveProperty('error', 'Ticket not found');
    expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
  });

  it('returns the updated ticket from the service when it is in scope', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]); // scoped pre-check
    serviceMocks.updateTicketFields.mockResolvedValue({ ...STUB_TICKET, subject: 'Updated subject' });

    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Updated subject' })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ subject: 'Updated subject' });

    expect(serviceMocks.updateTicketFields).toHaveBeenCalledWith(
      TICKET_ID,
      expect.objectContaining({ subject: 'Updated subject' }),
      expect.objectContaining({ userId: 'u-1' }), undefined, { deviceLinkSource: 'api' },
    );
  });

  // #4617 W03: the budget is the customer's spend ceiling under the approval
  // gate. It is a partner-staff decision; time entries (what the budget is
  // measured against) are not visible to organization scope at all.
  it.each([{ budgetMinutes: 60 }, { budgetAmount: '100.00' }, { budgetAmount: null }])(
    'refuses budget field %o from an organization-scope caller with 403',
    async (body) => {
      authRef.current = { ...DEFAULT_AUTH, scope: 'organization', orgId: ORG_ID, partnerId: null, canAccessOrg: () => true };
      const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
    },
  );

  it('passes budget fields through for a partner-scope caller', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    serviceMocks.updateTicketFields.mockResolvedValue({ ...STUB_TICKET, budgetMinutes: 60 });
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ budgetMinutes: 60, budgetAmount: '250.00' }),
    });
    expect(res.status).toBe(200);
    expect(serviceMocks.updateTicketFields).toHaveBeenCalledWith(
      TICKET_ID, { budgetMinutes: 60, budgetAmount: '250.00' }, expect.objectContaining({ userId: 'u-1' }), undefined, { deviceLinkSource: 'api' },
    );
  });

  it('400s on an empty body without calling the service', async () => {
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toHaveProperty('error', 'No fields to update');
    expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
  });

  // No dbSelectMock setup needed for the hint tests: the 400 fires before the scoped DB lookup.
  it('400 with a status-route hint when only status is sent', async () => {
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'open' })
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/POST \/tickets\/:id\/status/);
  });

  it('400 with the status hint when status is mixed into an otherwise-valid body (no silent drop)', async () => {
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ priority: 'high', status: 'closed' })
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/POST \/tickets\/:id\/status/);
    // priority must NOT be applied while status is silently dropped
    expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
  });

  it('400 with an assign-route hint when only assigneeId is sent', async () => {
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assigneeId: '22222222-2222-4222-8222-222222222222' })
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/POST \/tickets\/:id\/assign/);
  });

  describe('deviceId reassignment cross-org guard (enforced by the service)', () => {
    const DEVICE_ID = '9a8b7c6d-1111-4222-8333-444455556666';

    it('400s when the new deviceId belongs to a different org', async () => {
      dbSelectMock.mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1' }]); // scoped pre-check
      serviceMocks.updateTicketFields.mockRejectedValue(
        new TicketServiceError('Device must belong to the same organization as the ticket', 400)
      );

      const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: DEVICE_ID })
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/same organization/i);
    });

    it('404s when the new deviceId does not exist', async () => {
      dbSelectMock.mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1' }]);
      serviceMocks.updateTicketFields.mockRejectedValue(new TicketServiceError('Device not found', 404));

      const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: DEVICE_ID })
      });
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body).toHaveProperty('error', 'Device not found');
    });

    it('404s when the scoped ticket lookup finds no row (out of scope)', async () => {
      dbSelectMock.mockResolvedValueOnce([]);

      const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: DEVICE_ID })
      });
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body).toHaveProperty('error', 'Ticket not found');
      expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
    });

    it('updates when the new deviceId belongs to the ticket org', async () => {
      dbSelectMock.mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1' }]);
      serviceMocks.updateTicketFields.mockResolvedValue({ ...STUB_TICKET, deviceId: DEVICE_ID });

      const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: DEVICE_ID })
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toMatchObject({ deviceId: DEVICE_ID });
      expect(serviceMocks.updateTicketFields).toHaveBeenCalledWith(
        TICKET_ID,
        expect.objectContaining({ deviceId: DEVICE_ID }),
        expect.objectContaining({ userId: 'u-1' }), undefined, { deviceLinkSource: 'api' },
    );
    });

    it('W03: an interactive session stamps technician; an API key stamps api', async () => {
      dbSelectMock.mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1' }]);
      serviceMocks.updateTicketFields.mockResolvedValue({ ...STUB_TICKET, deviceId: DEVICE_ID });
      authRef.current = { ...authRef.current, principal: { kind: 'user_session' } } as typeof authRef.current;
      const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: DEVICE_ID })
      });
      expect(res.status).toBe(200);
      expect(serviceMocks.updateTicketFields).toHaveBeenLastCalledWith(
        TICKET_ID, expect.objectContaining({ deviceId: DEVICE_ID }), expect.objectContaining({ userId: 'u-1' }),
        undefined, { deviceLinkSource: 'technician' },
      );

      dbSelectMock.mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1' }]);
      authRef.current = { ...authRef.current, principal: { kind: 'api_key' } } as typeof authRef.current;
      await makeApp().request(`/tickets/${TICKET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: DEVICE_ID })
      });
      expect(serviceMocks.updateTicketFields).toHaveBeenLastCalledWith(
        TICKET_ID, expect.objectContaining({ deviceId: DEVICE_ID }), expect.objectContaining({ userId: 'u-1' }),
        undefined, { deviceLinkSource: 'api' },
      );
    });

    it('clearing deviceId (null) passes the null through to the service', async () => {
      dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
      serviceMocks.updateTicketFields.mockResolvedValue({ ...STUB_TICKET, deviceId: null });

      const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: null })
      });
      expect(res.status).toBe(200);
      expect(serviceMocks.updateTicketFields).toHaveBeenCalledWith(
        TICKET_ID,
        expect.objectContaining({ deviceId: null }),
        expect.objectContaining({ userId: 'u-1' }), undefined, { deviceLinkSource: 'api' },
    );
    });
  });
});

describe('POST /tickets/bulk', () => {
  const T1 = 'aaaaaaaa-1111-4222-8333-444455556666';
  const T2 = 'bbbbbbbb-1111-4222-8333-444455556666';
  const ASSIGNEE_ID = '5a6b7c8d-1234-4321-abcd-000011112222';

  beforeEach(() => {
    vi.clearAllMocks();
    resetAuth();
    // Request-level pre-validation resolves the assignee once before the loop;
    // default to a same-partner user so per-test mocks stay focused.
    serviceMocks.getAssigneeForValidation.mockResolvedValue({ id: ASSIGNEE_ID, partnerId: 'p-1' });
  });

  const post = (body: unknown) =>
    makeApp().request('/tickets/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

  it('bulk assign: scope-checks each id, calls assignTicket per ticket, aggregates and audits', async () => {
    dbSelectMock.mockResolvedValue([STUB_TICKET]); // every scoped lookup resolves
    serviceMocks.assignTicket.mockResolvedValue({ ...STUB_TICKET, assignedTo: ASSIGNEE_ID });

    const res = await post({ ticketIds: [T1, T2], action: 'assign', assigneeId: ASSIGNEE_ID });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ updated: 2, skipped: 0, failed: 0, skippedReasons: {}, total: 2 });

    expect(serviceMocks.assignTicket).toHaveBeenCalledTimes(2);
    expect(serviceMocks.assignTicket).toHaveBeenCalledWith(T1, ASSIGNEE_ID, expect.objectContaining({ userId: 'u-1' }));
    expect(serviceMocks.assignTicket).toHaveBeenCalledWith(T2, ASSIGNEE_ID, expect.objectContaining({ userId: 'u-1' }));

    // One bulk-level audit entry (mirrors alerts bulk), on top of per-ticket service audits.
    expect(writeRouteAuditMock).toHaveBeenCalledTimes(1);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'ticket.bulk_assign',
        resourceType: 'ticket',
        details: expect.objectContaining({ ticketIds: [T1, T2], updated: 2, skipped: 0 })
      })
    );
  });

  it('a mixed-org bulk action writes one audit row per org, each with only that org\'s ids and counts', async () => {
    const T3 = 'cccccccc-1111-4222-8333-444455556666';
    const T4 = 'dddddddd-1111-4222-8333-444455556666';
    // The route reads them by id, not in the order sent.
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, id: T1, orgId: 'org-a' }])
      .mockResolvedValueOnce([{ ...STUB_TICKET, id: T2, orgId: 'org-b' }])
      .mockResolvedValueOnce([]) // T3: out of scope or missing
      .mockResolvedValueOnce([{ ...STUB_TICKET, id: T4, orgId: 'org-a' }]);
    serviceMocks.changeTicketStatus
      .mockResolvedValueOnce({ ...STUB_TICKET, status: 'pending' })
      .mockResolvedValueOnce({ ...STUB_TICKET, status: 'pending' })
      .mockRejectedValueOnce(new TicketServiceError('Cannot transition ticket from closed to pending', 409, 'INVALID_TRANSITION'));

    const res = await post({ ticketIds: [T1, T3, T2, T4], action: 'status', status: 'pending' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ updated: 2, skipped: 2, failed: 0, skippedReasons: { OUT_OF_SCOPE: 1, INVALID_TRANSITION: 1 }, total: 4 });

    expect(writeRouteAuditMock).toHaveBeenCalledTimes(2);
    const rows = writeRouteAuditMock.mock.calls.map(([, row]) => row);
    const byOrg = new Map(rows.map((r: any) => [r.orgId, r]));
    expect(byOrg.get('org-a')).toMatchObject({
      action: 'ticket.bulk_status',
      resourceType: 'ticket',
      resourceId: T1,
      details: { ticketIds: [T1, T4], updated: 1, skipped: 1, failed: 0, skippedReasons: { INVALID_TRANSITION: 1 } },
    });
    expect(byOrg.get('org-b')).toMatchObject({
      action: 'ticket.bulk_status',
      resourceId: T2,
      details: { ticketIds: [T2], updated: 1, skipped: 0, failed: 0, skippedReasons: {} },
    });
    // An id no org could account for (out of scope or missing) is in no row.
    for (const r of rows as any[]) expect(r.details.ticketIds).not.toContain(T3);
  });

  it('bulk assign with null assigneeId (unassign) passes null to the service', async () => {
    dbSelectMock.mockResolvedValue([STUB_TICKET]);
    serviceMocks.assignTicket.mockResolvedValue({ ...STUB_TICKET, assignedTo: null });

    const res = await post({ ticketIds: [T1], action: 'assign', assigneeId: null });
    expect(res.status).toBe(200);
    expect(serviceMocks.assignTicket).toHaveBeenCalledWith(T1, null, expect.objectContaining({ userId: 'u-1' }));
  });

  it('bulk status: an FSM-invalid transition counts as skipped, not failed, and does not abort the loop', async () => {
    dbSelectMock.mockResolvedValue([STUB_TICKET]);
    serviceMocks.changeTicketStatus
      .mockResolvedValueOnce({ ...STUB_TICKET, status: 'pending' })
      .mockRejectedValueOnce(new TicketServiceError('Cannot transition ticket from closed to pending', 409, 'INVALID_TRANSITION'));

    const res = await post({ ticketIds: [T1, T2], action: 'status', status: 'pending' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ updated: 1, skipped: 1, failed: 0, skippedReasons: { INVALID_TRANSITION: 1 }, total: 2 });
    expect(serviceMocks.changeTicketStatus).toHaveBeenCalledTimes(2);
  });

  it('unexpected per-id errors count as failed without aborting the loop', async () => {
    dbSelectMock.mockResolvedValue([STUB_TICKET]);
    serviceMocks.changeTicketStatus
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce({ ...STUB_TICKET, status: 'closed' });

    const res = await post({ ticketIds: [T1, T2], action: 'status', status: 'closed' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ updated: 1, skipped: 0, failed: 1, skippedReasons: {}, total: 2 });
  });

  it('rejects status=resolved with 400 (resolution note is per-ticket) without calling the service', async () => {
    const res = await post({ ticketIds: [T1], action: 'status', status: 'resolved' });
    expect(res.status).toBe(400);
    expect(serviceMocks.changeTicketStatus).not.toHaveBeenCalled();
  });

  it('out-of-scope ids count as skipped and never reach the service or the audit log', async () => {
    dbSelectMock.mockResolvedValue([]); // scoped lookup finds nothing
    const res = await post({ ticketIds: [T1], action: 'assign', assigneeId: ASSIGNEE_ID });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ updated: 0, skipped: 1, failed: 0, skippedReasons: { OUT_OF_SCOPE: 1 }, total: 1 });
    expect(serviceMocks.assignTicket).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown assignee with a request-level 400 before touching any ticket', async () => {
    serviceMocks.getAssigneeForValidation.mockResolvedValue(null);
    const res = await post({ ticketIds: [T1, T2], action: 'assign', assigneeId: ASSIGNEE_ID });
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty('error', 'Assignee not found');
    expect(serviceMocks.assignTicket).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('rejects a cross-partner assignee with a request-level 400 for partner-scope callers', async () => {
    serviceMocks.getAssigneeForValidation.mockResolvedValue({ id: ASSIGNEE_ID, partnerId: 'p-OTHER' });
    const res = await post({ ticketIds: [T1], action: 'assign', assigneeId: ASSIGNEE_ID });
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty('error', 'Assignee must belong to the same partner as the ticket');
    expect(serviceMocks.assignTicket).not.toHaveBeenCalled();
  });

  it('skips assignee pre-validation when unassigning (null assigneeId)', async () => {
    dbSelectMock.mockResolvedValue([STUB_TICKET]);
    serviceMocks.assignTicket.mockResolvedValue({ ...STUB_TICKET, assignedTo: null });
    const res = await post({ ticketIds: [T1], action: 'assign', assigneeId: null });
    expect(res.status).toBe(200);
    expect(serviceMocks.getAssigneeForValidation).not.toHaveBeenCalled();
  });

  it('400s on an empty ticketIds array', async () => {
    const res = await post({ ticketIds: [], action: 'assign', assigneeId: ASSIGNEE_ID });
    expect(res.status).toBe(400);
    expect(serviceMocks.assignTicket).not.toHaveBeenCalled();
  });

  it('400s when action=assign omits assigneeId (refine)', async () => {
    const res = await post({ ticketIds: [T1], action: 'assign' });
    expect(res.status).toBe(400);
    expect(serviceMocks.assignTicket).not.toHaveBeenCalled();
  });

  describe('priority, category and type', () => {
    const CATEGORY = 'cccccccc-9999-4222-8333-444455556666';
    const TICKET = { ...STUB_TICKET, priority: 'normal', categoryId: null, ticketType: 'incident' };
    const FIELDS = [
      ['priority', { priority: 'urgent' }],
      ['category', { categoryId: CATEGORY }],
      ['type', { ticketType: 'problem' }],
    ] as const;

    beforeEach(() => {
      dbSelectMock.mockReset();
      dbSelectMock.mockResolvedValue([TICKET]);
      serviceMocks.updateTicketFields.mockReset();
      serviceMocks.updateTicketFields.mockResolvedValue(TICKET);
      serviceMocks.assertCategoryInPartner.mockReset();
      serviceMocks.assertCategoryInPartner.mockResolvedValue({ id: CATEGORY, partnerId: 'p-1' });
    });

    it.each(FIELDS)('%s: changes the one field of each ticket as PATCH does, and writes one audit row', async (action, field) => {
      const res = await post({ ticketIds: [T1, T2], action, ...field });
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual({ updated: 2, skipped: 0, failed: 0, skippedReasons: {}, total: 2 });
      expect(serviceMocks.updateTicketFields.mock.calls).toEqual([T1, T2].map((id) => [
        id, field, { kind: 'user', userId: 'u-1', name: 'Tess Tech', email: 'tess@msp.example' },
      ]));
      expect(writeRouteAuditMock).toHaveBeenCalledTimes(1);
      expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: `ticket.bulk_${action}`,
        resourceId: T1,
        details: { ticketIds: [T1, T2], updated: 2, skipped: 0, failed: 0, skippedReasons: {} },
      }));
    });

    it.each(FIELDS)('%s: a ticket that has the value already is skipped as UNCHANGED and not written', async (action, field) => {
      dbSelectMock.mockResolvedValueOnce([{ ...TICKET, ...field }]);
      const res = await post({ ticketIds: [T1, T2], action, ...field });
      expect((await res.json()).data).toEqual({ updated: 1, skipped: 1, failed: 0, skippedReasons: { UNCHANGED: 1 }, total: 2 });
      expect(serviceMocks.updateTicketFields.mock.calls.map(([id]) => id)).toEqual([T2]);
      expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        resourceId: T2,
        details: expect.objectContaining({ ticketIds: [T1, T2], updated: 1, skipped: 1, skippedReasons: { UNCHANGED: 1 } }),
      }));
    });

    it('no category: takes the category away, and a ticket without one is UNCHANGED', async () => {
      dbSelectMock.mockResolvedValueOnce([{ ...TICKET, categoryId: CATEGORY }]);
      const res = await post({ ticketIds: [T1, T2], action: 'category', categoryId: null });
      expect((await res.json()).data).toMatchObject({ updated: 1, skipped: 1, skippedReasons: { UNCHANGED: 1 } });
      expect(serviceMocks.updateTicketFields.mock.calls.map(([id, fields]) => [id, fields])).toEqual([[T1, { categoryId: null }]]);
      expect(serviceMocks.assertCategoryInPartner).not.toHaveBeenCalled();
    });

    it('assigning a person a ticket has already is still sent: UNCHANGED is for the field actions only', async () => {
      dbSelectMock.mockResolvedValue([{ ...TICKET, assignedTo: ASSIGNEE_ID }]);
      const res = await post({ ticketIds: [T1], action: 'assign', assigneeId: ASSIGNEE_ID });
      expect((await res.json()).data).toMatchObject({ updated: 1, skipped: 0 });
    });

    it('counts a refusal of the service as skipped with its code, a merged ticket too, and anything else as failed', async () => {
      const T3 = 'cccccccc-1111-4222-8333-444455556666';
      const T4 = 'dddddddd-1111-4222-8333-444455556666';
      serviceMocks.updateTicketFields
        .mockRejectedValueOnce(new TicketServiceError('Category must belong to the same partner as the ticket', 400, 'CATEGORY_WRONG_PARTNER'))
        .mockRejectedValueOnce(new TicketMergedError(T2, 'survivor-1'))
        .mockRejectedValueOnce(new Error('connection reset'));
      const res = await post({ ticketIds: [T1, T2, T3, T4], action: 'category', categoryId: CATEGORY });
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual({
        updated: 1, skipped: 2, failed: 1, skippedReasons: { CATEGORY_WRONG_PARTNER: 1, TICKET_MERGED: 1 }, total: 4,
      });
    });

    it('an id out of scope is skipped and never written', async () => {
      dbSelectMock.mockResolvedValue([]);
      const res = await post({ ticketIds: [T1], action: 'priority', priority: 'low' });
      expect((await res.json()).data).toMatchObject({ updated: 0, skippedReasons: { OUT_OF_SCOPE: 1 } });
      expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
    });

    const notFound = () => new TicketServiceError('Category not found', 404, 'CATEGORY_NOT_FOUND');
    const wrongPartner = () => new TicketServiceError('Category must belong to the same partner as the ticket', 400, 'CATEGORY_WRONG_PARTNER');

    it.each([
      ['does not exist', notFound, 'CATEGORY_NOT_FOUND'],
      ["is another partner's", wrongPartner, 'CATEGORY_WRONG_PARTNER'],
    ])('a category that %s is a 400 before any ticket is read', async (_case, error, code) => {
      serviceMocks.assertCategoryInPartner.mockRejectedValue(error());
      const res = await post({ ticketIds: [T1, T2], action: 'category', categoryId: CATEGORY });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code });
      expect(serviceMocks.assertCategoryInPartner).toHaveBeenCalledWith(CATEGORY, 'p-1');
      expect(dbSelectMock).not.toHaveBeenCalled();
      expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it.each(['organization', 'system'])('%s scope: an unknown category is a 400, one of another partner is refused ticket by ticket', async (scope) => {
      Object.assign(authRef.current, { scope, partnerId: null, orgId: scope === 'organization' ? 'org-1' : null });
      serviceMocks.assertCategoryInPartner.mockRejectedValueOnce(notFound());
      expect((await post({ ticketIds: [T1], action: 'category', categoryId: CATEGORY })).status).toBe(400);
      expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();

      // No partner to compare with: the category exists, so each ticket decides.
      serviceMocks.assertCategoryInPartner.mockRejectedValueOnce(new TicketServiceError('Ticket partner could not be resolved', 500, 'TICKET_PARTNER_UNRESOLVABLE'));
      serviceMocks.updateTicketFields.mockRejectedValueOnce(wrongPartner());
      const res = await post({ ticketIds: [T1, T2], action: 'category', categoryId: CATEGORY });
      expect(res.status).toBe(200);
      expect((await res.json()).data).toMatchObject({ updated: 1, skipped: 1, skippedReasons: { CATEGORY_WRONG_PARTNER: 1 } });
    });

    it('a category that could not be read is an error, not a refusal', async () => {
      serviceMocks.assertCategoryInPartner.mockRejectedValue(new Error('connection reset'));
      const res = await post({ ticketIds: [T1], action: 'category', categoryId: CATEGORY });
      expect(res.status).toBe(500);
      expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
    });

    it.each(['priority', 'category', 'type'])('400s when action=%s comes without its field', async (action) => {
      const res = await post({ ticketIds: [T1], action });
      expect(res.status).toBe(400);
      expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
    });
  });
});

describe('site-axis scoping — per-ticket routes', () => {
  const SITE_AUTH = {
    ...DEFAULT_AUTH,
    scope: 'organization' as string,
    orgId: 'org-1' as string | null,
    partnerId: null as string | null,
    allowedSiteIds: ['site-1']
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = SITE_AUTH as typeof authRef.current;
  });

  it('GET /tickets/:id returns 404 for a ticket whose device is outside the caller sites', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: 'd-1' }]) // ticket fetch
      .mockResolvedValueOnce([{ siteId: 'site-OTHER' }]);                            // device fetch
    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(404);
  });

  it('GET /tickets/:id returns 404 when the ticket device has no site (restricted caller)', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: 'd-1' }]) // ticket fetch
      .mockResolvedValueOnce([{ siteId: null }]);                                    // device fetch
    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(404);
  });

  it('GET /tickets/:id keeps deviceless tickets visible to site-restricted callers', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: null }]) // ticket fetch
      .mockResolvedValueOnce([{ orgName: 'Org', deviceHostname: null, assigneeName: null }]) // decoration
      .mockResolvedValueOnce([]); // alert links
    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(200);
  });

  it('POST /tickets/:id/assign is blocked (404) for an out-of-site ticket', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: 'd-1' }]) // ticket fetch
      .mockResolvedValueOnce([{ siteId: 'site-OTHER' }]);                            // device fetch
    const res = await makeApp().request(`/tickets/${TICKET_ID}/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assigneeId: null })
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.assignTicket).not.toHaveBeenCalled();
  });

  it('GET /tickets/:id returns 404 for a device-bound ticket when the allowlist is empty', async () => {
    authRef.current = { ...SITE_AUTH, allowedSiteIds: [] } as typeof authRef.current;
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: 'd-1' }]) // ticket fetch
      .mockResolvedValueOnce([{ siteId: 'site-1' }]);                                // device fetch
    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(404);
  });

  it('unrestricted callers (no allowedSiteIds) skip the device lookup entirely', async () => {
    authRef.current = { ...DEFAULT_AUTH } as typeof authRef.current; // partner scope, unrestricted
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, deviceId: 'd-1' }])                                  // ticket fetch
      .mockResolvedValueOnce([{ orgName: 'Org', deviceHostname: 'host', assigneeName: null }])       // decoration
      .mockResolvedValueOnce([]);                                                                     // alert links
    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(200);
  });

  // The remaining per-ticket routes all resolve through getScopedTicketOr404 —
  // these pin the BINDING (a refactor inlining any route's ticket fetch would
  // silently drop the site gate; nothing else in the tree fails when that
  // happens because these handlers don't query device tables directly).
  it('POST /tickets/:id/status is blocked (404) for an out-of-site ticket', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: 'd-1' }]) // ticket fetch
      .mockResolvedValueOnce([{ siteId: 'site-OTHER' }]);                            // device fetch
    const res = await makeApp().request(`/tickets/${TICKET_ID}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'open' })
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.changeTicketStatus).not.toHaveBeenCalled();
  });

  it('POST /tickets/:id/comments is blocked (404) for an out-of-site ticket', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: 'd-1' }]) // ticket fetch
      .mockResolvedValueOnce([{ siteId: 'site-OTHER' }]);                            // device fetch
    const res = await makeApp().request(`/tickets/${TICKET_ID}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'should not land', isPublic: false })
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.addTicketComment).not.toHaveBeenCalled();
  });

  it('DELETE /tickets/:id/alerts/:alertId is blocked (404) for an out-of-site ticket', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: 'd-1' }]) // ticket fetch
      .mockResolvedValueOnce([{ siteId: 'site-OTHER' }]);                            // device fetch
    const res = await makeApp().request(
      `/tickets/${TICKET_ID}/alerts/9a8b7c6d-2222-4333-8444-555566667777`,
      { method: 'DELETE' }
    );
    expect(res.status).toBe(404);
    expect(serviceMocks.unlinkAlertFromTicket).not.toHaveBeenCalled();
  });

  it('POST /tickets/bulk counts an out-of-site ticket as skipped (OUT_OF_SCOPE)', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: 'd-1' }]) // ticket fetch
      .mockResolvedValueOnce([{ siteId: 'site-OTHER' }]);                            // device fetch
    const res = await makeApp().request('/tickets/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticketIds: [TICKET_ID], action: 'status', status: 'open' })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ updated: 0, skipped: 1, failed: 0, skippedReasons: { OUT_OF_SCOPE: 1 }, total: 1 });
    expect(serviceMocks.changeTicketStatus).not.toHaveBeenCalled();
  });
});

describe('site-axis scoping — alert-link routes gate on the ALERT device', () => {
  const SITE_AUTH = {
    ...DEFAULT_AUTH,
    scope: 'organization' as string,
    orgId: 'org-1' as string | null,
    partnerId: null as string | null,
    allowedSiteIds: ['site-1']
  };
  const ALERT_ID = '4f3f2e9f-2222-4333-9444-555566667777';

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = SITE_AUTH as typeof authRef.current;
  });

  it('POST /tickets/:id/alerts returns 404 when the alert device is outside the caller site scope', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: null }]) // ticket fetch (deviceless, in scope)
      .mockResolvedValueOnce([{ deviceId: 'd-2' }])                                // alert row
      .mockResolvedValueOnce([{ siteId: 'site-OTHER' }]);                          // alert device fetch
    const res = await makeApp().request(`/tickets/${TICKET_ID}/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alertId: ALERT_ID })
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toHaveProperty('error', 'Alert not found');
    expect(serviceMocks.linkAlertToTicket).not.toHaveBeenCalled();
  });

  it('DELETE /tickets/:id/alerts/:alertId applies the same gate', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: null }]) // ticket fetch (deviceless, in scope)
      .mockResolvedValueOnce([{ deviceId: 'd-2' }])                                // alert row
      .mockResolvedValueOnce([{ siteId: 'site-OTHER' }]);                          // alert device fetch
    const res = await makeApp().request(`/tickets/${TICKET_ID}/alerts/${ALERT_ID}`, {
      method: 'DELETE'
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toHaveProperty('error', 'Alert not found');
    expect(serviceMocks.unlinkAlertFromTicket).not.toHaveBeenCalled();
  });

  it('alert links for in-site devices still work for restricted users', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: null }]) // ticket fetch (deviceless, in scope)
      .mockResolvedValueOnce([{ deviceId: 'd-2' }])                                // alert row
      .mockResolvedValueOnce([{ siteId: 'site-1' }]);                              // alert device fetch (allowed)
    serviceMocks.linkAlertToTicket.mockResolvedValue({ id: 'link-1', ticketId: TICKET_ID, alertId: ALERT_ID });
    const res = await makeApp().request(`/tickets/${TICKET_ID}/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alertId: ALERT_ID })
    });
    expect(res.status).toBe(201);
    expect(serviceMocks.linkAlertToTicket).toHaveBeenCalledWith(
      TICKET_ID, ALERT_ID, expect.objectContaining({ userId: 'u-1' })
    );
  });

  it('deviceless alerts are not linkable for restricted users (no device lookup)', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: null }]) // ticket fetch
      .mockResolvedValueOnce([{ deviceId: null }]);                                // alert row (deviceless)
    serviceMocks.linkAlertToTicket.mockResolvedValue({ id: 'link-1', ticketId: TICKET_ID, alertId: ALERT_ID });
    const res = await makeApp().request(`/tickets/${TICKET_ID}/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alertId: ALERT_ID })
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.linkAlertToTicket).not.toHaveBeenCalled();
  });

  it('a nonexistent alert row 404s before the service call', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: null }]) // ticket fetch
      .mockResolvedValueOnce([]);                                                  // alert row: missing
    const res = await makeApp().request(`/tickets/${TICKET_ID}/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alertId: ALERT_ID })
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toHaveProperty('error', 'Alert not found');
    expect(serviceMocks.linkAlertToTicket).not.toHaveBeenCalled();
  });
});

describe('ticketSiteScopeCondition — tri-state contract', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  const authWith = (allowedSiteIds?: string[]) =>
    ({ ...DEFAULT_AUTH, scope: 'organization', orgId: 'org-1', allowedSiteIds }) as never;

  it('returns undefined for unrestricted callers and builds no subquery', async () => {
    const { ticketSiteScopeCondition } = await import('./tickets');
    const { db } = await import('../../db');
    expect(ticketSiteScopeCondition(authWith(undefined))).toBeUndefined();
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });

  it('returns a deviceless-only condition (no devices subquery) for an empty allowlist', async () => {
    const { ticketSiteScopeCondition } = await import('./tickets');
    const { db } = await import('../../db');
    const cond = ticketSiteScopeCondition(authWith([]));
    // A falsy-check regression (treating [] like undefined = unrestricted)
    // would return undefined here and let a zero-site user list everything.
    expect(cond).toBeDefined();
    // ...and the deviceless-only branch never consults devices.
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });

  it('builds the devices IN-subquery for a populated allowlist', async () => {
    const { ticketSiteScopeCondition } = await import('./tickets');
    const { db } = await import('../../db');
    const cond = ticketSiteScopeCondition(authWith(['site-1', 'site-2']));
    expect(cond).toBeDefined();
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1); // the subquery
  });
});

describe('site-axis scoping — list and stats', () => {
  const SITE_AUTH = {
    ...DEFAULT_AUTH,
    scope: 'organization' as string,
    orgId: 'org-1' as string | null,
    partnerId: null as string | null,
    allowedSiteIds: ['site-1']
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = SITE_AUTH as typeof authRef.current;
  });

  it('GET /tickets returns 403 when filtering by an out-of-site deviceId', async () => {
    dbSelectMock.mockResolvedValueOnce([{ siteId: 'site-OTHER' }]); // device lookup
    const res = await makeApp().request('/tickets?deviceId=9a8b7c6d-2222-4333-8444-555566667777');
    expect(res.status).toBe(403);
    expect(await res.json()).toHaveProperty('error', 'Device not found or access denied');
  });

  it('GET /tickets returns 403 when filtering by a nonexistent deviceId', async () => {
    dbSelectMock.mockResolvedValueOnce([]); // device lookup
    const res = await makeApp().request('/tickets?deviceId=9a8b7c6d-2222-4333-8444-555566667777');
    expect(res.status).toBe(403);
  });

  it('GET /tickets succeeds for a site-restricted caller (condition applied, no crash)', async () => {
    dbSelectMock.mockResolvedValue([]); // list rows (subquery is built, never executed)
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual([]);
  });

  it('GET /tickets/stats succeeds for a site-restricted caller', async () => {
    dbGroupByMock.mockResolvedValue([
      { status: 'open', assignedTo: 'u-1', breached: false, count: 2 }
    ]);
    const res = await makeApp().request('/tickets/stats');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ open: 2, mine: 2 });
  });
});

describe('GET /tickets?siteId — tickets on this site\'s devices (#14528)', () => {
  const SITE_ID = '7a6b5c4d-3333-4444-8555-666677778888';
  const OTHER_SITE_ID = '7a6b5c4d-9999-4444-8555-666677778888';
  const SITE_ORG_ID = '5e4d3c2b-1111-4222-8333-444455556666';
  const RESTRICTED_AUTH = {
    ...DEFAULT_AUTH,
    scope: 'organization' as string,
    orgId: SITE_ORG_ID as string | null,
    partnerId: null as string | null,
    accessibleOrgIds: [SITE_ORG_ID] as string[] | null,
    canAccessOrg: (id: string) => id === SITE_ORG_ID,
    allowedSiteIds: [SITE_ID] as string[],
  };
  const siteLookups = () => lastSelectColumns.filter(
    (cols) => JSON.stringify(cols ?? null).includes('sites.org_id'),
  );
  /** The devices subquery's own WHERE: names the site id, and is not the site lookup. */
  const membershipWhere = () => lastWhereArgs
    .map((w) => JSON.stringify(w.conditions))
    .find((text) => text.includes(SITE_ID) && !text.includes('sites.id'));

  beforeEach(() => {
    vi.clearAllMocks();
    resetAuth();
    lastSelectColumns.length = 0;
    dbSelectMock.mockReset();
  });

  it('rejects a non-uuid siteId with 400 and reads nothing', async () => {
    const res = await makeApp().request('/tickets?siteId=not-a-uuid');
    expect(res.status).toBe(400);
    expect(dbSelectMock).not.toHaveBeenCalled();
  });

  it('403 for a site outside allowedSiteIds, before any read', async () => {
    authRef.current = RESTRICTED_AUTH as typeof authRef.current;
    const res = await makeApp().request(`/tickets?siteId=${OTHER_SITE_ID}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toHaveProperty('error', 'Access to this site denied');
    expect(siteLookups()).toHaveLength(0);
    expect(dbSelectMock).not.toHaveBeenCalled();
  });

  it('403 for any siteId under an empty allowlist', async () => {
    authRef.current = { ...RESTRICTED_AUTH, allowedSiteIds: [] } as typeof authRef.current;
    const res = await makeApp().request(`/tickets?siteId=${SITE_ID}`);
    expect(res.status).toBe(403);
    expect(dbSelectMock).not.toHaveBeenCalled();
  });

  it('404 when the site is not visible under the request context', async () => {
    dbSelectMock.mockResolvedValueOnce([]); // site lookup: no row under RLS
    const res = await makeApp().request(`/tickets?siteId=${SITE_ID}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toHaveProperty('error', 'Site not found');
    expect(siteLookups()).toHaveLength(1);
    expect(dbSelectMock).toHaveBeenCalledTimes(1); // no ticket read
  });

  it('404 when the site belongs to an organization the caller cannot access', async () => {
    authRef.current = { ...DEFAULT_AUTH, canAccessOrg: (id: string) => id !== SITE_ORG_ID } as typeof authRef.current;
    dbSelectMock.mockResolvedValueOnce([{ id: SITE_ID, orgId: SITE_ORG_ID }]);
    const res = await makeApp().request(`/tickets?siteId=${SITE_ID}`);
    expect(res.status).toBe(404);
    expect(dbSelectMock).toHaveBeenCalledTimes(1);
  });

  it('filters by devices at the site AND in the site\'s organization', async () => {
    dbSelectMock.mockResolvedValueOnce([{ id: SITE_ID, orgId: SITE_ORG_ID }]).mockResolvedValue([]);
    const res = await makeApp().request(`/tickets?siteId=${SITE_ID}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [], pagination: { page: 1, limit: 50, total: 0 } });
    expect(siteLookups()).toHaveLength(1);
    // The devices subquery names the site and the site's organization.
    const membership = membershipWhere();
    expect(membership).toBeDefined();
    expect(membership).toContain('"siteId"');
    expect(membership).toContain(SITE_ORG_ID);
    // The list and its total both carry the ticket organization constraint.
    const ticketWheres = lastWhereArgs
      .map((w) => JSON.stringify(w.conditions))
      .filter((text) => text.includes('deletedAt'));
    expect(ticketWheres).toHaveLength(2);
    for (const text of ticketWheres) expect(text).toContain(SITE_ORG_ID);
  });

  it('a restricted caller naming an allowed site gets the filtered list', async () => {
    authRef.current = RESTRICTED_AUTH as typeof authRef.current;
    dbSelectMock.mockResolvedValueOnce([{ id: SITE_ID, orgId: SITE_ORG_ID }]).mockResolvedValue([]);
    const res = await makeApp().request(`/tickets?siteId=${SITE_ID}`);
    expect(res.status).toBe(200);
    expect(membershipWhere()).toContain(SITE_ORG_ID);
  });

  it('without siteId there is no site lookup and no site-membership filter', async () => {
    authRef.current = RESTRICTED_AUTH as typeof authRef.current;
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(200);
    expect(siteLookups()).toHaveLength(0);
    expect(lastWhereArgs.map((w) => JSON.stringify(w.conditions)).some((t) => t.includes(SITE_ORG_ID) && t.includes('"siteId"') && !t.includes('deletedAt'))).toBe(false);
  });
});

describe('site-axis scoping — write guards', () => {
  const SITE_AUTH = {
    ...DEFAULT_AUTH,
    scope: 'organization' as string,
    orgId: 'org-1' as string | null,
    partnerId: null as string | null,
    allowedSiteIds: ['site-1']
  };
  const DEVICE_ID = '9a8b7c6d-2222-4333-8444-555566667777';

  beforeEach(() => {
    vi.clearAllMocks();
    authRef.current = SITE_AUTH as typeof authRef.current;
  });

  it('POST /tickets returns 403 for a deviceId outside the caller sites', async () => {
    dbSelectMock.mockResolvedValueOnce([{ siteId: 'site-OTHER' }]); // device lookup
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'x', deviceId: DEVICE_ID })
    });
    expect(res.status).toBe(403);
    expect(serviceMocks.createTicket).not.toHaveBeenCalled();
  });

  it('POST /tickets allows a deviceless create for a site-restricted caller', async () => {
    serviceMocks.createTicket.mockResolvedValue({ id: 't-1', orgId: ORG_ID, internalNumber: 'T-2026-0042' });
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'x' })
    });
    expect(res.status).toBe(201);
  });

  it('PATCH /tickets/:id returns 403 when moving a ticket onto an out-of-site device', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: null }]) // ticket fetch (in scope: deviceless)
      .mockResolvedValueOnce([{ siteId: 'site-OTHER' }]);                           // new device lookup
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: DEVICE_ID })
    });
    expect(res.status).toBe(403);
    expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
  });

  it('PATCH /tickets/:id allows clearing the device (null) without a new-device lookup', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, orgId: 'org-1', deviceId: 'd-1' }]) // ticket fetch
      .mockResolvedValueOnce([{ siteId: 'site-1' }]);                                // existing device gate (Task 5)
    serviceMocks.updateTicketFields.mockResolvedValue({ ...STUB_TICKET, deviceId: null });
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: null })
    });
    expect(res.status).toBe(200);
  });
});

// Regression: Phase 1a shipped these routes WITHOUT authMiddleware in the chain,
// so over real HTTP every request 401'd ("Not authenticated") — requireScope
// found no c.get('auth'). The old test mock had requireScope inject the auth
// context itself, masking the missing middleware. This block proves the
// middleware is actually wired: it must run (call count) and must be the thing
// that rejects unauthenticated requests.
describe('authMiddleware wiring', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('GET /tickets returns 401 Not authenticated when unauthenticated, via authMiddleware', async () => {
    authRef.current = null as unknown as typeof authRef.current;
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body).toHaveProperty('error', 'Not authenticated');

    // The middleware itself must be in the chain (not some other 401 source)
    const { authMiddleware } = await import('../../middleware/auth');
    expect(authMiddleware).toHaveBeenCalledTimes(1);
  });

  it('authMiddleware runs on authenticated requests too', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(200);
    const { authMiddleware } = await import('../../middleware/auth');
    expect(authMiddleware).toHaveBeenCalledTimes(1);
  });
});

const COMMENT_ID = 'cccccccc-1111-4222-8333-444455556666';
const jsonHeaders = { 'Content-Type': 'application/json' };

describe('PATCH /tickets/:id/comments/:commentId', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('edits a comment via the service and returns 200', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]); // getScopedTicketOr404
    serviceMocks.editTicketComment.mockResolvedValue({
      id: COMMENT_ID, content: 'new content', editedAt: new Date()
    });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ content: 'new content' })
    });
    expect(res.status).toBe(200);
    expect(serviceMocks.editTicketComment).toHaveBeenCalledWith(
      COMMENT_ID,
      expect.objectContaining({ content: 'new content' }),
      expect.objectContaining({ userId: 'u-1' }),
      expect.objectContaining({ canManageAny: expect.any(Boolean) })
    );
  });

  it('404s when the ticket is out of scope', async () => {
    dbSelectMock.mockResolvedValueOnce([]); // getScopedTicketOr404 → not found

    const res = await makeApp().request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ content: 'x' })
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.editTicketComment).not.toHaveBeenCalled();
  });

  it('maps TicketServiceError status through from service (403 forbidden)', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    serviceMocks.editTicketComment.mockRejectedValue(
      new TicketServiceError('Not allowed to edit this comment', 403)
    );

    const res = await makeApp().request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ content: 'x' })
    });
    expect(res.status).toBe(403);
  });
});

describe('DELETE /tickets/:id/comments/:commentId', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('soft-deletes and returns 200', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]); // getScopedTicketOr404
    serviceMocks.deleteTicketComment.mockResolvedValue({ id: COMMENT_ID, deletedAt: new Date() });

    const res = await makeApp().request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: jsonHeaders
    });
    expect(res.status).toBe(200);
    expect(serviceMocks.deleteTicketComment).toHaveBeenCalledWith(
      COMMENT_ID,
      expect.objectContaining({ userId: 'u-1' }),
      expect.objectContaining({ canManageAny: expect.any(Boolean) })
    );
  });

  it('404s when the ticket is out of scope', async () => {
    dbSelectMock.mockResolvedValueOnce([]); // getScopedTicketOr404 → not found

    const res = await makeApp().request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: jsonHeaders
    });
    expect(res.status).toBe(404);
    expect(serviceMocks.deleteTicketComment).not.toHaveBeenCalled();
  });

  it('maps TicketServiceError status through from service (403 forbidden)', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    serviceMocks.deleteTicketComment.mockRejectedValue(
      new TicketServiceError('Not allowed to delete this comment', 403)
    );

    const res = await makeApp().request(`/tickets/${TICKET_ID}/comments/${COMMENT_ID}`, {
      method: 'DELETE',
      headers: jsonHeaders
    });
    expect(res.status).toBe(403);
  });
});

describe('POST /tickets/:id/comments attachmentIds (W08 #3902)', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('accepts an empty body when attachmentIds are present and passes them to the service', async () => {
    const attId = 'aaaaaaaa-1111-4222-8333-444455556666';
    dbSelectMock.mockReturnValue([{ id: '3f2f1d8e-1111-4222-8333-444455556666', orgId: 'org-1', deviceId: null }]);
    serviceMocks.addTicketComment.mockResolvedValue({ comment: { id: 'c-1' }, firstResponseStamped: false, attachments: [] });
    const res = await makeApp().request('/tickets/3f2f1d8e-1111-4222-8333-444455556666/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '', attachmentIds: [attId] }),
    });
    expect(res.status).toBe(201);
    expect(serviceMocks.addTicketComment).toHaveBeenCalledWith(
      '3f2f1d8e-1111-4222-8333-444455556666',
      expect.objectContaining({ attachmentIds: [attId] }),
      expect.anything(),
    );
  });

  it('still 400s an empty comment with no attachments', async () => {
    dbSelectMock.mockReturnValue([{ id: '3f2f1d8e-1111-4222-8333-444455556666', orgId: 'org-1', deviceId: null }]);
    const res = await makeApp().request('/tickets/3f2f1d8e-1111-4222-8333-444455556666/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('GET /tickets/:id comment attachments (W08 #3902)', () => {
  const T = '3f2f1d8e-1111-4222-8333-444455556666';
  const meta = (over: Record<string, unknown> = {}) => ({
    id: 'att-1', commentId: 'c-1', contentType: 'image/png',
    byteSize: 12, originalFilename: 'a.png', createdAt: new Date('2026-08-30T00:00:00Z'), ...over,
  });

  function rigDetail(commentRows: unknown[], attachmentRows: unknown[]) {
    dbSelectMock
      .mockReturnValueOnce([{ id: T, orgId: 'org-1', deviceId: null, deletedAt: null }]) // scoped ticket
      .mockReturnValueOnce([{ orgName: 'O', deviceHostname: null, assigneeName: null, statusName: null, statusColor: null }])
      .mockReturnValueOnce(commentRows)
      .mockReturnValueOnce(attachmentRows)
      .mockReturnValueOnce([]); // alert links
  }

  beforeEach(() => { vi.clearAllMocks(); resetAuth(); lastSelectColumns.length = 0; });

  it.each(['technician', 'form'])('projects comment provenance and the %s starter', async entryPoint => {
    const startedBy = entryPoint === 'technician' ? { name: 'Sam' } : null;
    assistMocks.loadAssistBlocks.mockResolvedValueOnce(new Map([[T, { block: { entryPoint, startedBy }, folded: false }]]));
    const comment = { id: 'c-1', ticketId: T, channel: 'email', authorRole: 'requester' };
    rigDetail([comment], []);
    const res = await makeApp().request(`/tickets/${T}`);
    expect((await res.json()).data).toMatchObject({ assist: { entryPoint, startedBy }, comments: [comment] });
    expect(lastSelectColumns).toContainEqual(expect.objectContaining({
      channel: expect.anything(), authorRole: expect.anything(),
    }));
  });

  it('groups attachments onto their parent comment', async () => {
    rigDetail(
      [{ id: 'c-1', ticketId: T, content: 'see photo', deletedAt: null, createdAt: new Date() },
       { id: 'c-2', ticketId: T, content: 'no photo', deletedAt: null, createdAt: new Date() }],
      [meta(), meta({ id: 'att-2' })],
    );
    const res = await makeApp().request(`/tickets/${T}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.comments[0].attachments).toHaveLength(2);
    expect(body.data.comments[1].attachments).toEqual([]);
  });

  it('blanks attachments on a soft-deleted comment (or a deleted comment still leaks its photos)', async () => {
    rigDetail(
      [{ id: 'c-1', ticketId: T, content: 'secret', deletedAt: new Date(), createdAt: new Date() }],
      [meta()],
    );
    const body = await (await makeApp().request(`/tickets/${T}`)).json();
    expect(body.data.comments[0].deleted).toBe(true);
    expect(body.data.comments[0].content).toBe('');
    expect(body.data.comments[0].attachments).toEqual([]);
  });

  it('never surfaces a pending (comment_id NULL) row in the feed', async () => {
    rigDetail(
      [{ id: 'c-1', ticketId: T, content: 'hi', deletedAt: null, createdAt: new Date() }],
      [meta({ id: 'pending-1', commentId: null })],
    );
    const body = await (await makeApp().request(`/tickets/${T}`)).json();
    expect(body.data.comments[0].attachments).toEqual([]);
  });

  it('selects the META columns only — `data` must never reach a ticket-detail response (D10)', async () => {
    rigDetail([{ id: 'c-1', ticketId: T, content: 'hi', deletedAt: null, createdAt: new Date() }], [meta()]);
    await makeApp().request(`/tickets/${T}`);
    const withCols = lastSelectColumns.filter((c): c is Record<string, unknown> => !!c && typeof c === 'object');
    const attachmentSelect = withCols.find((c) => 'originalFilename' in c && 'byteSize' in c);
    expect(attachmentSelect, 'the attachment feed query must pass an explicit column map').toBeDefined();
    expect(Object.keys(attachmentSelect!).sort()).toEqual(
      ['byteSize', 'commentId', 'contentType', 'createdAt', 'id', 'originalFilename'],
    );
    expect(Object.keys(attachmentSelect!)).not.toContain('data');
    expect(Object.keys(attachmentSelect!)).not.toContain('storageKey');
  });
});

// ─── #7900 / #8592 W01: ticket_type on the staff routes ──────────────────────

describe('ticket_type — staff routes', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  const listSelection = async () => {
    const { db } = await import('../../db');
    return (db.select as any).mock.calls
      .map((args: unknown[]) => args[0])
      .find((sel: any) => sel && typeof sel === 'object' && 'internalNumber' in sel && 'subject' in sel);
  };

  it('GET /tickets selects ticketType in list rows', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets');
    expect(res.status).toBe(200);
    expect(await listSelection()).toMatchObject({ ticketType: 'ticket_type' });
  });

  it('GET /tickets?ticketType=problem filters on ticket_type', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets?ticketType=problem');
    expect(res.status).toBe(200);
    const serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
    expect(serialized).toContain('ticket_type');
    expect(serialized).toContain('problem');
  });

  it('GET /tickets?ticketType=incident,change accepts a comma list and composes with status/category/assignee and soft-delete', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request(
      `/tickets?ticketType=incident,change&status=open&categoryId=${ORG_ID}&assignee=unassigned`
    );
    expect(res.status).toBe(200);
    const serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
    expect(serialized).toContain('ticket_type');
    expect(serialized).toContain('incident');
    expect(serialized).toContain('change');
    expect(serialized).toContain('categoryId');
    expect(serialized).toContain('assignedTo');
    expect(serialized).toContain('deletedAt');
  });

  it('GET /tickets with no ticketType adds no type condition (existing clients unchanged)', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets?status=open');
    expect(res.status).toBe(200);
    expect(JSON.stringify(lastWhereArgs[0]!.conditions)).not.toContain('ticket_type');
  });

  it.each(['outage', 'incident,outage', '', ','])('GET /tickets?ticketType=%s is a 400', async (value) => {
    const res = await makeApp().request(`/tickets?ticketType=${encodeURIComponent(value)}`);
    expect(res.status).toBe(400);
  });

  it('GET /tickets?ticketType= still applies the site-scope condition for a site-restricted caller', async () => {
    authRef.current = { ...DEFAULT_AUTH, scope: 'organization', orgId: 'org-1', partnerId: null, allowedSiteIds: ['site-1'] } as typeof authRef.current;
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets?ticketType=problem');
    expect(res.status).toBe(200);
    // The type filter is ADDED to the scoped predicate, never a replacement for
    // it: the list WHERE carries both the type condition and the site-scope
    // condition (deviceless OR device in an allowed site).
    const listWhere = lastWhereArgs
      .map((w) => JSON.stringify(w.conditions))
      .find((serialized) => serialized.includes('ticket_type'));
    expect(listWhere).toBeDefined();
    // ticketSiteScopeCondition: (device_id IS NULL OR device_id IN (<allowed-site devices>)).
    expect(listWhere).toContain('"deviceId",{"value":[" is null"]}');
    expect(listWhere).toContain('"deviceId",{"value":[" in "]}');
    expect(listWhere).toContain('{"value":[" or "]}');
  });

  it('POST /tickets passes an explicit ticketType through to createTicket', async () => {
    serviceMocks.createTicket.mockResolvedValue({ id: 't-1', internalNumber: 'T-2026-0001', ticketType: 'service_request' });
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'New laptop', ticketType: 'service_request' })
    });
    expect(res.status).toBe(201);
    expect(serviceMocks.createTicket).toHaveBeenCalledWith(
      expect.objectContaining({ ticketType: 'service_request', source: 'manual' }),
      expect.anything()
    );
  });

  it('POST /tickets without ticketType sends none (the service defaults it)', async () => {
    serviceMocks.createTicket.mockResolvedValue({ id: 't-1', internalNumber: 'T-2026-0001' });
    await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'Printer offline' })
    });
    expect(serviceMocks.createTicket.mock.calls[0]![0]).not.toHaveProperty('ticketType');
  });

  it('POST /tickets with an unknown ticketType is a 400', async () => {
    const res = await makeApp().request('/tickets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orgId: ORG_ID, subject: 'X', ticketType: 'outage' })
    });
    expect(res.status).toBe(400);
    expect(serviceMocks.createTicket).not.toHaveBeenCalled();
  });

  it('PATCH /tickets/:id { ticketType } delegates to updateTicketFields', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]);
    serviceMocks.updateTicketFields.mockResolvedValue({ ...STUB_TICKET, ticketType: 'problem' });
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticketType: 'problem' })
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ ticketType: 'problem' });
    expect(serviceMocks.updateTicketFields).toHaveBeenCalledWith(
      TICKET_ID,
      { ticketType: 'problem' },
      expect.objectContaining({ userId: 'u-1' }), undefined, { deviceLinkSource: 'api' },
    );
  });

  it('PATCH /tickets/:id with an unknown ticketType is a 400 and never reaches the service', async () => {
    const res = await makeApp().request(`/tickets/${TICKET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticketType: 'outage' })
    });
    expect(res.status).toBe(400);
    expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
  });

  it('POST /tickets/bulk strips a ticketType key: it is never forwarded to any service call', async () => {
    const T1 = 'aaaaaaaa-1111-4222-8333-444455556666';
    dbSelectMock.mockResolvedValue([STUB_TICKET]);
    serviceMocks.changeTicketStatus.mockResolvedValue({ ...STUB_TICKET, status: 'closed' });
    const res = await makeApp().request('/tickets/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticketIds: [T1], action: 'status', status: 'closed', ticketType: 'problem' })
    });
    expect(res.status).toBe(200);
    expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
    for (const fn of Object.values(serviceMocks) as Array<{ mock?: { calls: unknown[][] } }>) {
      for (const call of fn.mock?.calls ?? []) {
        expect(JSON.stringify(call)).not.toContain('ticketType');
      }
    }
  });
});

// #8973 W3 (spec §4.3 readers 2, 5, 6): the staff queue's at-risk filter and
// the list/detail payloads read the STORED deadlines.
describe('stored SLA deadlines in the staff queue (#8973)', () => {
  beforeEach(() => { vi.clearAllMocks(); resetAuth(); });

  it('at-risk is now() >= *_warn_at per unfrozen arm, with no target arithmetic', async () => {
    dbSelectMock.mockResolvedValue([]);
    const res = await makeApp().request('/tickets?slaState=at_risk');
    expect(res.status).toBe(200);
    const serialized = JSON.stringify(lastWhereArgs[0]!.conditions);
    expect(serialized).toContain('response_warn_at');
    expect(serialized).toContain('resolution_warn_at');
    expect(serialized).toContain('first_response_at');
    expect(serialized).not.toContain('response_sla_minutes');
    expect(serialized).not.toContain('sla_paused_minutes');
    expect(serialized).not.toContain('0.8');
    expect(serialized).not.toContain('interval');
  });

  it('the list selects the four stored deadlines and adds slaBusinessMinutesRemaining: null', async () => {
    const due = '2026-06-11T11:00:00.000Z';
    dbSelectMock.mockResolvedValue([{
      id: 't-1', internalNumber: 'T-2026-0001', subject: 'Printer',
      responseDueAt: due, resolutionDueAt: null, responseWarnAt: due, resolutionWarnAt: null,
    }]);
    const res = await makeApp().request('/tickets');
    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      responseDueAt: due, resolutionDueAt: null, responseWarnAt: due, resolutionWarnAt: null,
      slaBusinessMinutesRemaining: null,
    });

    const { db } = await import('../../db');
    const listSelection = (db.select as any).mock.calls
      .map((args: unknown[]) => args[0])
      .find((sel: any) => sel && 'internalNumber' in sel && 'subject' in sel);
    expect(listSelection).toMatchObject({
      responseDueAt: 'response_due_at',
      resolutionDueAt: 'resolution_due_at',
      responseWarnAt: 'response_warn_at',
      resolutionWarnAt: 'resolution_warn_at',
    });
  });

  it('the detail payload adds slaBusinessMinutesRemaining: null (W4 fills it on a calendar)', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, responseDueAt: '2026-06-11T11:00:00.000Z' }])
      .mockResolvedValue([]);
    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ responseDueAt: '2026-06-11T11:00:00.000Z', slaBusinessMinutesRemaining: null });
  });
});

// #8973 W4 (spec §4.3 readers 5–6): business minutes remaining, computed
// server-side only when the ticket has a calendar revision; the page's
// revisions are loaded ONCE per distinct revision id (no per-row query).
const { loadTicketCalendarsMock } = vi.hoisted(() => ({ loadTicketCalendarsMock: vi.fn() }));
vi.mock('../../services/ticketSlaDeadlines', async () => {
  const actual = await vi.importActual<typeof import('../../services/ticketSlaDeadlines')>('../../services/ticketSlaDeadlines');
  return { ...actual, loadTicketCalendars: loadTicketCalendarsMock };
});

describe('slaBusinessMinutesRemaining (#8973 W4)', () => {
  const NY = {
    revision: { timezone: 'America/New_York', intervals: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) },
    holidays: [],
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Monday 10:00 New York.
    vi.setSystemTime(new Date('2030-06-03T14:00:00Z'));
    loadTicketCalendarsMock.mockReset().mockImplementation(async (_db: unknown, ids: Array<string | null>) =>
      new Map(ids.filter((id): id is string => id === 'rev-ny').map((id) => [id, NY])));
  });
  afterEach(() => vi.useRealTimers());

  const row = (id: string, rev: string | null) => ({
    id, internalNumber: id, subject: 'Printer', slaCalendarRevisionId: rev,
    firstResponseAt: null, resolvedAt: null, slaBreachReason: null,
    responseDueAt: '2030-06-03T15:00:00.000Z', resolutionDueAt: '2030-06-04T17:00:00.000Z',
    responseWarnAt: null, resolutionWarnAt: null,
  });

  it('the list fills it only for rows with a revision, from one batch load', async () => {
    dbSelectMock.mockResolvedValue([row('t-1', 'rev-ny'), row('t-2', null), row('t-3', 'rev-ny')]);
    const res = await makeApp().request('/tickets');
    const body = await res.json();
    expect(loadTicketCalendarsMock).toHaveBeenCalledTimes(1);
    expect(loadTicketCalendarsMock.mock.calls[0]![1]).toEqual(['rev-ny', null, 'rev-ny']);
    // Mon 10:00 → response Mon 11:00 = 60; resolution Tue 13:00 = 420 + 240.
    expect(body.data[0].slaBusinessMinutesRemaining).toEqual({ response: 60, resolution: 660 });
    expect(body.data[1].slaBusinessMinutesRemaining).toBeNull();
    expect(body.data[2].slaBusinessMinutesRemaining).toEqual({ response: 60, resolution: 660 });
  });

  it('the detail payload fills it when the ticket has a revision', async () => {
    dbSelectMock
      .mockResolvedValueOnce([{ ...STUB_TICKET, ...row(TICKET_ID, 'rev-ny') }])
      .mockResolvedValue([]);
    const res = await makeApp().request(`/tickets/${TICKET_ID}`);
    const body = await res.json();
    expect(body.data.slaBusinessMinutesRemaining).toEqual({ response: 60, resolution: 660 });
  });

  it('a revision the reader cannot load reads null, never a wall-clock guess', async () => {
    dbSelectMock.mockResolvedValue([row('t-1', 'rev-gone')]);
    const res = await makeApp().request('/tickets');
    expect((await res.json()).data[0].slaBusinessMinutesRemaining).toBeNull();
  });
});

const ASSIST_BLOCK = {
  entryPoint: 'form', wantsPerson: true, blocking: true, ownerDisplayName: 'dlopez',
  deviceHostname: 'DANA-LT-042', contactHint: 'Teams, after 2pm', hasConversation: false,
};

describe('Assist requests in the technician view (#13240 W05)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAuth();
    assistMocks.loadAssistBlocks.mockResolvedValue(new Map());
    assistMocks.loadContinuedAs.mockResolvedValue(null);
  });

  it('ticket detail returns the assist block only for a ticket with a request row', async () => {
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]).mockResolvedValue([]);
    assistMocks.loadAssistBlocks.mockResolvedValueOnce(new Map([[TICKET_ID, { block: ASSIST_BLOCK, folded: false }]]));
    const withRow = await (await makeApp().request(`/tickets/${TICKET_ID}`)).json();
    expect(withRow.data.assist).toEqual({ ...ASSIST_BLOCK, live: null });
    expect(withRow.data.continuedAs).toBeNull();
    expect(assistMocks.loadAssistBlocks).toHaveBeenCalledWith([expect.objectContaining({ id: TICKET_ID, orgId: 'org-1' })], expect.objectContaining({ scope: 'partner' }));
    expect(assistMocks.loadContinuedAs).not.toHaveBeenCalled();

    dbSelectMock.mockReset();
    dbSelectMock.mockResolvedValueOnce([STUB_TICKET]).mockResolvedValue([]);
    const without = await (await makeApp().request(`/tickets/${TICKET_ID}`)).json();
    expect(without.data.assist).toBeNull();
    expect(without.data.continuedAs).toBeNull();
    expect(JSON.stringify(without.data)).not.toContain('ownerKey');
  });

  it('a folded request names the ticket it continues on, through the scoped ticket lookup', async () => {
    const HEAD_ID = '3f2f1d8e-9999-4222-8333-444455556666';
    dbSelectMock
      .mockResolvedValueOnce([STUB_TICKET]) // scoped lookup of this ticket
      .mockResolvedValue([]);
    assistMocks.loadAssistBlocks.mockResolvedValueOnce(new Map([[TICKET_ID, { block: ASSIST_BLOCK, folded: true }]]));
    assistMocks.loadContinuedAs.mockImplementationOnce(async (_ticket: unknown, canSee: (id: string) => Promise<unknown>) => {
      dbSelectMock.mockResolvedValueOnce([{ id: HEAD_ID, orgId: 'org-1', internalNumber: 'T-2026-0042', ticketNumber: 'ABCDEFGHJK' }]);
      const head = (await canSee(HEAD_ID)) as { id: string; internalNumber: string } | null;
      return head ? { ticketId: head.id, ticketNumber: head.internalNumber } : null;
    });

    const body = await (await makeApp().request(`/tickets/${TICKET_ID}`)).json();
    expect(body.data.continuedAs).toEqual({ ticketId: HEAD_ID, ticketNumber: 'T-2026-0042' });
    // canSee went through getScopedTicketOr404: the head lookup carries the partner's org list.
    const headLookup = lastWhereArgs.map((w) => { try { return JSON.stringify(w.conditions); } catch { return ''; } })
      .find((text) => text.includes(HEAD_ID));
    expect(headLookup).toBeDefined();
    expect(headLookup).toContain('org-1');
  });

  it('the list attaches assist from ONE batched lookup for the whole page', async () => {
    dbSelectMock.mockResolvedValue([{ id: 't-1', orgId: 'org-1' }, { id: 't-2', orgId: 'org-1' }, { id: 't-3', orgId: 'org-2' }]);
    assistMocks.loadAssistBlocks.mockResolvedValueOnce(new Map([['t-2', { block: ASSIST_BLOCK, folded: true }]]));

    const body = await (await makeApp().request('/tickets')).json();
    expect(assistMocks.loadAssistBlocks).toHaveBeenCalledTimes(1);
    expect(assistMocks.loadAssistBlocks).toHaveBeenCalledWith([
      expect.objectContaining({ id: 't-1', orgId: 'org-1' }),
      expect.objectContaining({ id: 't-2', orgId: 'org-1' }),
      expect.objectContaining({ id: 't-3', orgId: 'org-2' }),
    ], expect.objectContaining({ scope: 'partner' }));
    expect(body.data.map((r: { assist: unknown }) => r.assist)).toEqual([null, ASSIST_BLOCK, null]);
    expect(body.data[1]).not.toHaveProperty('folded');
    expect(assistMocks.loadContinuedAs).not.toHaveBeenCalled();
  });

  it('an organization-scoped list also carries assist', async () => {
    authRef.current = { ...DEFAULT_AUTH, scope: 'organization', partnerId: null, orgId: 'org-1', canAccessOrg: () => true };
    dbSelectMock.mockResolvedValue([{ id: 't-1', orgId: 'org-1' }]);
    assistMocks.loadAssistBlocks.mockResolvedValueOnce(new Map([['t-1', { block: ASSIST_BLOCK, folded: false }]]));
    const body = await (await makeApp().request('/tickets')).json();
    expect(body.data[0].assist).toEqual(ASSIST_BLOCK);
  });
});

describe('who is live on the ticket detail (#13986)', () => {
  const sam = { userId: 'u-sam', name: 'Sam' };
  const detail = () => makeApp().request(`/tickets/${TICKET_ID}`);

  beforeEach(() => {
    vi.clearAllMocks();
    resetAuth();
    authRef.current.user = { ...DEFAULT_AUTH.user, id: 'u-alex' };
    readAssistPresenceHolder.mockReset().mockResolvedValue(null);
    dbSelectMock.mockReset().mockResolvedValueOnce([STUB_TICKET]).mockResolvedValue([]);
    assistMocks.loadAssistBlocks.mockResolvedValue(new Map([[TICKET_ID, { block: ASSIST_BLOCK, folded: false }]]));
  });

  afterEach(() => {
    assistMocks.loadAssistBlocks.mockResolvedValue(new Map());
    readAssistPresenceHolder.mockReset().mockResolvedValue(null);
    resetAuth();
  });

  it('keeps the assist block with null live when nobody is live', async () => {
    const body = await (await detail()).json();
    expect(body.data.assist).toEqual({ ...ASSIST_BLOCK, live: null });
  });

  it('shows Alex the name of the holder without the user id', async () => {
    readAssistPresenceHolder.mockResolvedValueOnce(sam);
    const body = await (await detail()).json();
    expect(body.data.assist.live).toEqual({ name: 'Sam', self: false });
    expect(readAssistPresenceHolder).toHaveBeenCalledWith(TICKET_ID, expect.any(Function));
    expect(JSON.stringify(body)).not.toContain('u-sam');
  });

  it('identifies Sam as the holder when Sam opens the ticket', async () => {
    authRef.current.user.id = 'u-sam';
    readAssistPresenceHolder.mockResolvedValueOnce(sam);
    const body = await (await detail()).json();
    expect(body.data.assist.live).toEqual({ name: 'Sam', self: true });
  });

  it('preserves an empty stored name', async () => {
    readAssistPresenceHolder.mockResolvedValueOnce({ ...sam, name: '' });
    const body = await (await detail()).json();
    expect(body.data.assist.live).toEqual({ name: '', self: false });
  });

  it('returns the ticket and warns once without the subject when the presence store fails', async () => {
    readAssistPresenceHolder.mockImplementationOnce(async (_ticketId, onStoreError) => {
      onStoreError?.(new Error('Redis unavailable'));
      return null;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await detail();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.id).toBe(TICKET_ID);
      expect(body.data.assist.live).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('[tickets] live presence read failed', { ticketId: TICKET_ID, kind: 'Error', error: 'Redis unavailable' });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(STUB_TICKET.subject);
    } finally {
      warn.mockRestore();
    }
  });

  it('skips presence when there is no assist block', async () => {
    assistMocks.loadAssistBlocks.mockResolvedValueOnce(new Map());
    const body = await (await detail()).json();
    expect(body.data.assist).toBeNull();
    expect(readAssistPresenceHolder).not.toHaveBeenCalled();
  });

  it('returns the scoped 404 without reading presence for an unreadable ticket', async () => {
    dbSelectMock.mockReset().mockResolvedValue([]);
    readAssistPresenceHolder.mockResolvedValue(sam);
    const res = await detail();
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toEqual({ error: 'Ticket not found', code: 'NOT_FOUND' });
    expect(JSON.stringify(body)).not.toContain('live');
    expect(readAssistPresenceHolder).not.toHaveBeenCalled();
  });

  it('keeps live off list rows and skips presence even for an assist ticket', async () => {
    dbSelectMock.mockReset().mockResolvedValue([STUB_TICKET]);
    readAssistPresenceHolder.mockResolvedValue(sam);
    const body = await (await makeApp().request('/tickets')).json();
    expect(body.data[0].assist).toEqual(ASSIST_BLOCK);
    expect(body.data[0].assist).not.toHaveProperty('live');
    expect(readAssistPresenceHolder).not.toHaveBeenCalled();
  });
});
