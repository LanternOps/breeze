import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { OpenWindow } from './ticketWriteMode';

const touchMock = vi.hoisted(() => vi.fn());
vi.mock('./ticketReplyActivity', () => ({ touchTicketForPublicReply: touchMock }));

// Recorders for insert().values(v), update().set(v), and update().set().where(w) arguments
const valuesMock = vi.fn();
const setMock = vi.fn();
const whereMock = vi.fn();
const selectWhereMock = vi.fn();
const orderByMock = vi.fn();
const selectLimitMock = vi.fn();
// C1 (final review #4191): recorder for tx.delete(ticketDrafts).where(w).
const txDeleteWhereMock = vi.fn();

const { emitMock, emitTriageFeedbackMock, auditMock, allocateMock, guardMock, assigneeEligibleMock, dbMocks, configMocks, formMocks, ctxMocks, matchContactMock, assertTicketCreationAllowedMock } = vi.hoisted(() => {
  const insertReturning = vi.fn();
  const updateReturning = vi.fn();
  const selectResult = vi.fn();
  const txExecuteMock = vi.fn().mockResolvedValue(undefined);
  const txUpdateReturning = vi.fn();
  return {
    emitMock: vi.fn().mockResolvedValue(undefined),
    emitTriageFeedbackMock: vi.fn().mockResolvedValue(undefined),
    auditMock: vi.fn().mockResolvedValue(undefined),
    allocateMock: vi.fn().mockResolvedValue('T-2026-0042'),
    guardMock: vi.fn().mockResolvedValue(null),
    assigneeEligibleMock: vi.fn().mockResolvedValue(true),
    dbMocks: { insertReturning, updateReturning, selectResult, txExecuteMock, txUpdateReturning, txPinnedOccurrences: vi.fn((): unknown[] => []) },
    // #3258 W03 review I6: SPIES, not passthrough arrows. The system-context
    // escape opens a SECOND pooled connection that cannot see the caller's
    // uncommitted rows, so "which reads take it" is a correctness property
    // worth asserting, not an implementation detail.
    ctxMocks: {
      runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
      withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
    },
    matchContactMock: vi.fn(),
    // #5075 W04 — Service Management gate. `getServiceManagementMode` (called
    // by `assertTicketCreationAllowed`) issues its OWN db.select() call, which
    // would otherwise consume a slot in the `dbMocks.selectResult` sequence
    // every other createTicket test queues up (org lookup, then
    // device/assignee/category lookups, in order) — breaking every test with
    // 2+ queued selects. Mocked at the module boundary instead, defaulting to
    // "allowed" so the gate is a no-op for every test that doesn't opt in.
    assertTicketCreationAllowedMock: vi.fn().mockResolvedValue(undefined),
    configMocks: {
      getOrgSlaOverride: vi.fn().mockResolvedValue({ responseMinutes: null, resolutionMinutes: null }),
      getPartnerPrioritySla: vi.fn().mockResolvedValue({ responseMinutes: null, resolutionMinutes: null }),
      getSystemStatusId: vi.fn().mockResolvedValue(null),
      getTicketStatusById: vi.fn().mockResolvedValue(null),
    },
    // Intake form (Task 5): getTicketFormForOrg/applyIntakeForm are mocked as a
    // unit here — their own behavior is covered by ticketFormService.test.ts.
    // This lets createTicket's orchestration (subject/category/priority/tags
    // precedence, subject truncation) be exercised without a form-schema fixture.
    formMocks: {
      getTicketFormForOrg: vi.fn(),
      applyIntakeForm: vi.fn(),
    }
  };
});

// Recipe library E3: moveTicketOrg detaches AI Operator human-work links in
// its own transaction. Mocked so the ORDER and the HANDLE can be asserted
// without pulling the aiOperator tree's db context into this suite.
const detachHumanWorkLinksMock = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => 0));
vi.mock('./aiOperator/humanWorkService', () => ({
  detachHumanWorkLinksForTicket: (...a: unknown[]) => detachHumanWorkLinksMock(...a),
}));

vi.mock('./ticketEvents', () => ({ emitTicketEvent: emitMock }));
// #8972 W1: the tombstone carrier is its own unit (ticketMergeMovers IT); the
// moveTicketOrg statement-sequence tests below pin the survivor's own statements.
vi.mock('./ticketMerge/movers', () => ({ carryMergedTombstonesInTx: vi.fn(async () => []) }));
vi.mock('./ticketPush', async () => {
  const actual = await vi.importActual<typeof import('./ticketPush')>('./ticketPush');
  return { ...actual, isEligibleTicketRecipient: assigneeEligibleMock };
});
vi.mock('./mlFeedbackEmitters', () => ({ emitTicketTriageFeedback: emitTriageFeedbackMock }));
vi.mock('./auditService', () => ({ createAuditLogAsync: auditMock }));

vi.mock('./ticketNumbers', () => ({ allocateInternalTicketNumber: allocateMock }));
// Task 13 (#3776): the locked currency guard is unit-tested on its own
// (ticketMoveCurrencyGuard.test.ts); here it is a mock so moveTicketOrg's
// orchestration (order, rewrites, feed, audit) can be asserted in isolation.
vi.mock('./ticketMoveCurrencyGuard', async () => {
  const actual = await vi.importActual<typeof import('./ticketMoveCurrencyGuard')>('./ticketMoveCurrencyGuard');
  return { ...actual, assertTicketMoveCurrencyCompatible: guardMock };
});
// #8181: the block-drawn guard runs real Postgres in hourBlockOrgMove.integration.test.ts;
// here it is a mock so its placement relative to the currency guard can be pinned.
const { hourBlockGuardMock, approvalGuardMock } = vi.hoisted(() => ({
  hourBlockGuardMock: vi.fn().mockResolvedValue(undefined),
  approvalGuardMock: vi.fn().mockResolvedValue(undefined),
}));
// #4617: the pending-approval move guard (real-DB behaviour in ticketApprovalRequests.integration.test.ts).
vi.mock('./ticketMoveApprovalGuard', async () => {
  const actual = await vi.importActual<typeof import('./ticketMoveApprovalGuard')>('./ticketMoveApprovalGuard');
  return { ...actual, assertNoPendingApprovalRequest: approvalGuardMock };
});
vi.mock('./ticketMoveHourBlockGuard', async () => {
  const actual = await vi.importActual<typeof import('./ticketMoveHourBlockGuard')>('./ticketMoveHourBlockGuard');
  return { ...actual, assertNoHourBlockDrawnTime: hourBlockGuardMock };
});
vi.mock('./ticketConfigService', () => ({
  getOrgSlaOverride: (...args: unknown[]) => configMocks.getOrgSlaOverride(...args),
  getPartnerPrioritySla: (...args: unknown[]) => configMocks.getPartnerPrioritySla(...args),
  getSystemStatusId: (...args: unknown[]) => configMocks.getSystemStatusId(...args),
  getTicketStatusById: (...args: unknown[]) => configMocks.getTicketStatusById(...args),
}));
vi.mock('./ticketFormService', async () => {
  const actual = await vi.importActual<typeof import('./ticketFormService')>('./ticketFormService');
  return {
    ...actual,
    getTicketFormForOrg: (...args: unknown[]) => formMocks.getTicketFormForOrg(...args),
    applyIntakeForm: (...args: unknown[]) => formMocks.applyIntakeForm(...args),
  };
});

vi.mock('./contacts/crud', async () => {
  const actual = await vi.importActual<typeof import('./contacts/crud')>('./contacts/crud');
  return { ...actual, matchContactByEmail: matchContactMock };
});

// #5075 W04 — mock only `assertTicketCreationAllowed`; keep every other export
// (notably `ServiceManagementOffError`, which `createTicket` checks with
// `instanceof`) real, so mocked-rejection tests can throw the ACTUAL class.
vi.mock('./serviceManagement', async () => {
  const actual = await vi.importActual<typeof import('./serviceManagement')>('./serviceManagement');
  return { ...actual, assertTicketCreationAllowed: assertTicketCreationAllowedMock };
});

vi.mock('./assistRequests/activity', () => ({ noteAssistStaffActivity: vi.fn() }));

vi.mock('../db', () => ({
  // Context helpers behave as passthroughs but ARE spies: the service routes
  // some validation reads through a system-scope DB context (RLS concern) and
  // deliberately does NOT route others (#3258 W03 I6).
  // The real one waits for the commit; with no context held it runs the work at once, as here.
  runAfterDbContextCommit: (_label: string, work: () => unknown) => { void work(); },
  runOutsideDbContext: (fn: () => unknown) => ctxMocks.runOutsideDbContext(fn),
  withSystemDbAccessContext: (fn: () => unknown) => ctxMocks.withSystemDbAccessContext(fn),
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn((w) => {
          selectWhereMock(w);
          return {
            // `.for('update')` chained onto `.limit(...)` — P2-4 (#4191) Task
            // A10's draft-lock reads (sendTicketDraft/discardTicketDraft/
            // changeTicketStatus's aiDraftId branch). The returned value is a
            // real Promise (so every EXISTING caller that just `await`s
            // `.limit(n)` directly is unaffected) with a `.for()` method
            // attached that resolves to the SAME result — mirrors the
            // tx-select stub below (`.for('share')`, #3778).
            limit: vi.fn((l) => {
              selectLimitMock(l);
              const r = dbMocks.selectResult();
              return Object.assign(Promise.resolve(r), { for: vi.fn(() => Promise.resolve(r)) });
            }),
            orderBy: vi.fn((o) => {
              orderByMock(o);
              return {
                limit: vi.fn((l) => {
                  selectLimitMock(l);
                  return dbMocks.selectResult();
                }),
                // #8972 W1: lockTicketsForWrite (`.orderBy(asc(id)).for('update')`).
                for: vi.fn(() => Promise.resolve(dbMocks.selectResult())),
              };
            })
          };
        })
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn((v) => {
        valuesMock(v);
        return {
          returning: vi.fn(() => dbMocks.insertReturning()),
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn(() => dbMocks.insertReturning())
          }))
        };
      })
    })),
    update: vi.fn(() => ({
      set: vi.fn((v) => {
        setMock(v);
        return {
          where: vi.fn((w) => {
            whereMock(w);
            return { returning: vi.fn(() => dbMocks.updateReturning()) };
          })
        };
      })
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => ({ returning: vi.fn(() => dbMocks.insertReturning()) }))
    })),
    // Transaction mock: invokes callback with a tx stub that records SET/VALUES
    // calls through the same recorders so tests can assert on child table UPDATEs.
    transaction: vi.fn(async (fn: (tx: unknown) => unknown) => {
      const tx = {
        update: vi.fn(() => ({
          set: vi.fn((v) => {
            setMock(v);
            return {
              where: vi.fn((w) => {
                whereMock(w);
                return { returning: vi.fn(() => dbMocks.txUpdateReturning()) };
              })
            };
          })
        })),
        insert: vi.fn(() => ({
          values: vi.fn((v) => {
            valuesMock(v);
            return { returning: vi.fn(() => dbMocks.insertReturning()) };
          })
        })),
        // C1 (final review #4191): moveTicketOrg's transaction deletes
        // ticket_drafts rows for the moved ticket.
        delete: vi.fn(() => ({
          where: vi.fn((w) => {
            txDeleteWhereMock(w);
            return Promise.resolve(undefined);
          })
        })),
        execute: vi.fn((...args) => dbMocks.txExecuteMock(...args)),
        // #3778: moveTicketOrg reads the org SHARE barrier and the org metadata
        // INSIDE the transaction, so the tx stub needs a select chain that also
        // terminates on `.for('share')`.
        select: vi.fn(() => ({
          from: vi.fn((table: unknown) => ({
            where: vi.fn((w: unknown) => {
              selectWhereMock(w);
              return {
                limit: vi.fn((l: unknown) => {
                  selectLimitMock(l);
                  // #5573 W02: the deliverable-pin precondition reads
                  // service_deliverable_occurrences; answer it from its own
                  // queue (default: unpinned) so it never consumes a slot of
                  // the org-lookup sequence the move tests queue up.
                  if ((table as Record<symbol, unknown> | undefined)?.[Symbol.for('drizzle:Name')] === 'service_deliverable_occurrences') {
                    return Promise.resolve(dbMocks.txPinnedOccurrences());
                  }
                  const r = dbMocks.selectResult();
                  return Object.assign(Promise.resolve(r), { for: vi.fn(() => Promise.resolve(r)) });
                }),
              };
            }),
          })),
        })),
      };
      return fn(tx);
    })
  }
}));
vi.mock('../db/schema', () => ({
  assistRequests: { ticketId: 'ticketId', entryPoint: 'entryPoint' },
  auditLogs: { id: 'auditId' },
  tickets: {
    id: 'id',
    orgId: 'orgId',
    partnerId: 'partnerId',
    status: 'status',
    assignedTo: 'assignedTo',
    statusId: 'statusId',
    internalNumber: 'internalNumber',
    subject: 'subject',
    priority: 'priority',
    updatedAt: 'updatedAt',
    createdAt: 'createdAt',
    submitterEmail: 'submitterEmail',
    requesterContactId: 'requesterContactId',
    deletedAt: 'deletedAt',
    ticketType: 'ticketType'
  },
  // #4524: moveTicketOrg nulls the reverse pointer ticket_comments.agent_run_id,
  // so these two columns must exist on the mock or the WHERE builds on undefined.
  ticketComments: { ticketId: 'ticketId', agentRunId: 'agentRunId' },
  // #4524: moveTicketOrg severs ai_agent_runs.ticket_id in the same transaction.
  aiAgentRuns: { id: 'id', orgId: 'orgId', ticketId: 'ticketId' },
  // #4645: moveTicketOrg severs device_vulnerabilities.ticket_id in the same
  // transaction (the ticket-axis twin of the ai_agent_runs detach above).
  deviceVulnerabilities: { id: 'id', orgId: 'orgId', deviceId: 'deviceId', ticketId: 'ticketId' },
  ticketDrafts: {
    id: 'id', ticketId: 'ticketId', orgId: 'orgId', runId: 'runId', intentId: 'intentId',
    kind: 'kind', content: 'content', state: 'state', supersededBy: 'supersededBy',
    consumedBy: 'consumedBy', consumedAt: 'consumedAt', createdAt: 'createdAt'
  },
  ticketAlertLinks: { ticketId: 'ticketId', alertId: 'alertId' },
  ticketParts: { ticketId: 'ticketId', orgId: 'orgId' },
  ticketOutbox: {},
  // C1 (final review #4191): moveTicketOrg's transaction now tombstones
  // scope_ticket_id on action_intents directly.
  actionIntents: { id: 'id', orgId: 'orgId', scopeTicketId: 'scopeTicketId', status: 'status' },
  organizations: { id: 'id', partnerId: 'partnerId', name: 'name', currencyCode: 'currencyCode' },
  alerts: { id: 'id', orgId: 'orgId' },
  devices: { id: 'id', orgId: 'orgId' },
  users: { id: 'id', partnerId: 'partnerId' },
  ticketCategories: { id: 'id', partnerId: 'partnerId', responseSlaMinutes: 'responseSlaMinutes', resolutionSlaMinutes: 'resolutionSlaMinutes' },
  portalUsers: { id: 'id', orgId: 'orgId', name: 'name', email: 'email', status: 'status', contactId: 'contactId' },
  contacts: { id: 'id', orgId: 'orgId', name: 'name', email: 'email' },
  ticketStatusEnum: { enumValues: ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'] },
  ticketSourceEnum: { enumValues: ['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist'] }
}));

import {
  createTicket, changeTicketStatus, assignTicket, addTicketComment,
  linkAlertToTicket, unlinkAlertFromTicket, createTicketFromAlert,
  updateTicketFields, editTicketComment, deleteTicketComment, portalCommentMutable,
  moveTicketOrg, revalidateTicketAssignee, softDeleteTicket, restoreTicket, listOrgTicketsForAddin,
  listActiveTicketDrafts, sendTicketDraft, discardTicketDraft,
  postProposalNote, addAiTriageNote, applyAiFieldUpdates, addCallerVerificationSystemComment,
  actorUserFk, actorAuditIdentity, actorAuditDetails, actorEventIdentity, actorAuthorFields, actorOwnsComment, humanUserId,
  actorProvenance, countsAsFirstResponse,
  TicketServiceError, TICKET_STATUS_TRANSITIONS, SYSTEM_COMMENT_TYPES
} from './ticketService';
import { TicketMoveCurrencyBlockedError } from './ticketMoveCurrencyGuard';
import { TicketMergedError } from './ticketMerge/errors';
import { ServiceManagementOffError } from './serviceManagement';
import { TICKET_ORG_DENORMALIZED_TABLES } from './ticketOrgMoveLockOrder';

const actor = { kind: 'user' as const, userId: 'u-1', name: 'Tess Tech' };

describe('TICKET_STATUS_TRANSITIONS', () => {
  it('makes resolved reopenable and closed reopenable but otherwise terminal', () => {
    expect(TICKET_STATUS_TRANSITIONS.resolved).toEqual(['open', 'closed']);
    expect(TICKET_STATUS_TRANSITIONS.closed).toEqual(['open']);
  });
});

describe('createTicket', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    allocateMock.mockResolvedValue('T-2026-0042');
    assertTicketCreationAllowedMock.mockReset().mockResolvedValue(undefined);
    assigneeEligibleMock.mockResolvedValue(true);
  });

  // #5075 W04 — Service Management 'off' withdraws NEW ticket creation. This is
  // the ONE gate every creation surface routes through; ticketService.ts
  // translates the thrown ServiceManagementOffError into a TicketServiceError so
  // every existing `instanceof TicketServiceError` handler picks it up unchanged.
  describe('Service Management gate (#5075 W04)', () => {
    it('translates a ServiceManagementOffError into a 409 TicketServiceError', async () => {
      dbMocks.selectResult.mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]);
      assertTicketCreationAllowedMock.mockRejectedValueOnce(new ServiceManagementOffError());

      const err = await createTicket(
        { orgId: 'o-1', subject: 'Printer offline', source: 'manual' }, actor
      ).catch(e => e);

      expect(err).toBeInstanceOf(TicketServiceError);
      expect(err.status).toBe(409);
      expect(err.code).toBe('service_management_off');
      expect(err.message).toBe('Service Management is turned off for this partner');
      // Refused before number allocation and before any insert.
      expect(allocateMock).not.toHaveBeenCalled();
      expect(valuesMock).not.toHaveBeenCalled();
    });

    it('checks the gate with the RESOLVED org partnerId, and proceeds to create when it resolves', async () => {
      dbMocks.selectResult.mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]);
      dbMocks.insertReturning.mockResolvedValue([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);
      assertTicketCreationAllowedMock.mockResolvedValueOnce(undefined);

      const t = await createTicket({ orgId: 'o-1', subject: 'Printer offline', source: 'manual' }, actor);

      expect(assertTicketCreationAllowedMock).toHaveBeenCalledWith('p-1');
      expect(t.internalNumber).toBe('T-2026-0042');
    });
  });

  it('resolves partnerId from the org, allocates a number, inserts; queues no ticket.created job itself', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    const t = await createTicket({ orgId: 'o-1', subject: 'Printer offline', source: 'manual', assigneeId: 'u-2' }, actor);

    expect(allocateMock).toHaveBeenCalledWith('p-1');
    expect(t.internalNumber).toBe('T-2026-0042');
    // #7963's rule, applied to creates: a job queued inside this transaction
    // would survive its rollback. ticketOutboxPublisher queues it from the
    // committed outbox row instead.
    expect(emitMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ticket.created' }));
    expect(auditMock).toHaveBeenCalled();
  });

  // #3828 wave-6-3 task 2: in-transaction ticket_outbox write, id-only payload.
  it('writes a ticket_outbox row after the ticket insert, id-only payload', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Printer on fire — SECRET details', source: 'manual' }, actor);

    // call 0 is the ticket insert; call 1 is the outbox row.
    expect(valuesMock).toHaveBeenCalledTimes(2);
    const outboxPayload = valuesMock.mock.calls[1]![0];
    expect(outboxPayload).toMatchObject({ orgId: 'o-1', ticketId: 't-1', eventType: 'ticket.created' });
    // id-only: no subject/description ever reaches the outbox payload. The
    // actor and partner ride the row for the publisher's assignee job.
    expect(outboxPayload.payload).toEqual({
      internalNumber: 'T-2026-0042', source: 'manual', assigneeId: null,
      actorUserId: 'u-1', actorPrincipalId: null, partnerId: 'p-1',
    });
    expect(JSON.stringify(outboxPayload)).not.toContain('SECRET');
  });


  it('throws 404 when the org does not exist', async () => {
    dbMocks.selectResult.mockResolvedValue([]);
    await expect(createTicket({ orgId: 'missing', subject: 'x', source: 'manual' }, actor))
      .rejects.toThrow(TicketServiceError);
  });

  it('inserts with status open when assigneeId is provided', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])   // org
      .mockResolvedValueOnce([{ id: 'u-99', partnerId: 'p-1' }]); // assignee
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-2', orgId: 'o-1', internalNumber: 'T-2026-0043', status: 'open' }]);

    await createTicket({ orgId: 'o-1', subject: 'Test', source: 'manual', assigneeId: 'u-99' }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({ status: 'open', assignedTo: 'u-99' });
  });

  it('rejects an ineligible assignee before number allocation or any write', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'u-99', partnerId: 'p-1' }]);
    assigneeEligibleMock.mockResolvedValueOnce(false);

    const err = await createTicket({ orgId: 'o-1', subject: 'Secret subject', source: 'manual', assigneeId: 'u-99' }, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.code).toBe('ASSIGNEE_NOT_ELIGIBLE');
    expect(assigneeEligibleMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u-99', partnerId: 'p-1' }),
      'p-1',
      'o-1',
      undefined,
    );
    expect(allocateMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('rejects a deviceId belonging to a different org with a 400 TicketServiceError', async () => {
    // selects in order: org, device (cross-org)
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'd-1', orgId: 'o-OTHER' }]);

    const err = await createTicket(
      { orgId: 'o-1', subject: 'Cross-org device', source: 'manual', deviceId: 'd-1' }, actor
    ).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/same organization/i);
    // Rejected before number allocation and before any insert
    expect(allocateMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown deviceId with a 404 TicketServiceError', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([]); // device lookup: no row

    const err = await createTicket(
      { orgId: 'o-1', subject: 'Ghost device', source: 'manual', deviceId: 'd-missing' }, actor
    ).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
    expect(err.message).toMatch(/device not found/i);
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('accepts a deviceId belonging to the same org and passes it to the insert payload', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'd-1', orgId: 'o-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-4', orgId: 'o-1', internalNumber: 'T-2026-0045', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Same-org device', source: 'manual', deviceId: 'd-1' }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({ deviceId: 'd-1' });
  });

  it('non-portal ticket defaults submitterName to the actor but NEVER stamps submitterEmail', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-5', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket(
      { orgId: 'o-1', subject: 'Printer offline', source: 'manual' },
      { kind: 'user' as const, userId: 'u-1', name: 'Tech One', email: 'tech@msp.com' }
    );

    // submitterEmail must stay null even when the actor has an email: the
    // notify worker emails submitterEmail on every public comment/resolution
    // with portal-oriented copy and no self-actor suppression.
    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({
      submitterName: 'Tech One',
      submitterEmail: null,
      submittedBy: null
    });
  });

  it('manual ticket with a picked portal-user requester stamps submittedBy + backfilled name/email', async () => {
    // selects in order: org, portal user
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@example.com' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-6', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Crash', source: 'manual', submittedBy: 'pu-1' }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({
      submittedBy: 'pu-1',
      submitterName: 'Jane Doe',
      submitterEmail: 'jane@example.com'
    });
  });

  it('manual ticket with explicit submitterName/email overrides the portal-user backfill', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@example.com' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-7', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket(
      { orgId: 'o-1', subject: 'Crash', source: 'manual', submittedBy: 'pu-1', submitterName: 'Front Desk User', submitterEmail: 'frontdesk@example.com' },
      actor
    );

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      submittedBy: 'pu-1',
      submitterName: 'Front Desk User',
      submitterEmail: 'frontdesk@example.com'
    });
  });

  it('manual ticket with a free-text requester (no portal user) stamps name/email, no submittedBy', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-8', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket(
      { orgId: 'o-1', subject: 'Crash', source: 'manual', submitterName: 'Walk-in User', submitterEmail: 'walkin@example.com' },
      actor
    );

    // Only ONE select consumed (org) — no portal-user lookup for free-text.
    expect(dbMocks.selectResult).toHaveBeenCalledTimes(1);
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      submittedBy: null,
      submitterName: 'Walk-in User',
      submitterEmail: 'walkin@example.com'
    });
  });

  it('rejects a requester portal user from a different org (cross-tenant) and writes nothing', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'pu-x', orgId: 'o-OTHER', name: 'Intruder', email: 'x@evil.com' }]);

    const err = await createTicket(
      { orgId: 'o-1', subject: 'Crash', source: 'manual', submittedBy: 'pu-x' }, actor
    ).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/organization/i);
    expect(allocateMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown requester portal user with a 404', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([]); // portal user lookup: no row

    const err = await createTicket(
      { orgId: 'o-1', subject: 'Crash', source: 'manual', submittedBy: 'pu-missing' }, actor
    ).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
    expect(valuesMock).not.toHaveBeenCalled();
  });

  // ---- #3258 W03: requester_contact_id is the canonical PERSON on a ticket ----
  // submitted_by stays the optional portal LOGIN; the contact link is what a
  // person-backed ticket always carries (inbound email now has no portal user
  // at all). Same-org enforcement mirrors assertRequesterInOrg exactly.

  it('stamps requesterContactId when the caller names a same-org contact', async () => {
    // selects in order: org, contact
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'ct-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@acme.test' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-c1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Crash', source: 'manual', requesterContactId: 'ct-1' }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ requesterContactId: 'ct-1', submittedBy: null });
  });

  it('backfills submitterName/email from the contact when no portal user is named', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'ct-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@acme.test' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-c2', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Crash', source: 'manual', requesterContactId: 'ct-1' }, actor);

    // NOT the acting staff member's name — a contact-backed ticket has a real requester.
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      requesterContactId: 'ct-1',
      submitterName: 'Jane Doe',
      submitterEmail: 'jane@acme.test',
    });
  });

  it('rejects a requesterContactId from a different org (cross-tenant) and writes nothing', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'ct-x', orgId: 'o-OTHER', name: 'Intruder', email: 'x@evil.com' }]);

    const err = await createTicket(
      { orgId: 'o-1', subject: 'Crash', source: 'manual', requesterContactId: 'ct-x' }, actor
    ).catch((e) => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.code).toBe('REQUESTER_CONTACT_WRONG_ORG');
    expect(allocateMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown requesterContactId with a 404', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([]);

    const err = await createTicket(
      { orgId: 'o-1', subject: 'Crash', source: 'manual', requesterContactId: 'ct-missing' }, actor
    ).catch((e) => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
    expect(err.code).toBe('REQUESTER_CONTACT_NOT_FOUND');
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('derives requesterContactId from the portal user contact_id when the caller names no contact', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@example.com', contactId: 'ct-77' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-c3', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Crash', source: 'manual', submittedBy: 'pu-1' }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ submittedBy: 'pu-1', requesterContactId: 'ct-77' });
  });

  it('leaves requesterContactId null when the portal user is not linked to a contact', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@example.com', contactId: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-c4', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Crash', source: 'manual', submittedBy: 'pu-1' }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ submittedBy: 'pu-1', requesterContactId: null });
  });

  it('portal-source ticket derives requesterContactId from the submitting portal login', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'pu-42', orgId: 'o-1', name: 'Alice', email: 'alice@example.com', contactId: 'ct-42' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-c5', orgId: 'o-1', internalNumber: 'T-2026-0044', status: 'new' }]);

    await createTicket({
      orgId: 'o-1',
      subject: 'Keyboard broken',
      source: 'portal',
      submittedBy: 'pu-42',
      submitterEmail: 'alice@example.com',
      submitterName: 'Alice',
    }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ submittedBy: 'pu-42', requesterContactId: 'ct-42' });
  });

  it('email-source ticket with a contact requester and no portal login stamps only the contact', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'ct-9', orgId: 'o-1', name: 'Bob', email: 'bob@acme.test' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-c6', orgId: 'o-1', internalNumber: 'T-2026-0045', status: 'new' }]);

    await createTicket({
      orgId: 'o-1',
      subject: 'Printer jam',
      source: 'email',
      submitterEmail: 'bob@acme.test',
      submitterName: 'Bob',
      requesterContactId: 'ct-9',
    }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      submittedBy: null,
      requesterContactId: 'ct-9',
      submitterEmail: 'bob@acme.test',
    });
  });

  it('non-portal ticket sets both submitter fields to null when actor has no name/email', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-6', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket(
      { orgId: 'o-1', subject: 'Headless ticket', source: 'alert' },
      { kind: 'user' as const, userId: 'u-sys' }
    );

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({
      submitterName: null,
      submitterEmail: null,
      submittedBy: null
    });
  });

  it('passes through portal submitter fields to the insert payload', async () => {
    // Per-call fixtures, not one blanket mockResolvedValue: the second read is
    // the login -> contact derivation (#3258 W03), and feeding it the ORG row
    // made it see a login with no org at all — a uniform fixture standing in
    // for a branch it does not describe.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'pu-42', orgId: 'o-1', contactId: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-3', orgId: 'o-1', internalNumber: 'T-2026-0044', status: 'new' }]);

    await createTicket({
      orgId: 'o-1',
      subject: 'Keyboard broken',
      source: 'portal',
      submittedBy: 'pu-42',
      submitterEmail: 'alice@example.com',
      submitterName: 'Alice',
    }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({
      source: 'portal',
      submittedBy: 'pu-42',
      submitterEmail: 'alice@example.com',
      submitterName: 'Alice',
      // A login with no contact behind it links nothing — it does not fall
      // back to guessing from submitterEmail.
      requesterContactId: null,
    });
  });

  it('stamps SLA targets from the category when set', async () => {
    // selects: org, category (with SLA fields set)
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'cat-1', partnerId: 'p-1', responseSlaMinutes: 30, resolutionSlaMinutes: 120 }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-sla-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'SLA test', source: 'manual', categoryId: 'cat-1', priority: 'urgent' }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({ responseSlaMinutes: 30, resolutionSlaMinutes: 120, workKind: 'support' });
  });

  it('#5573 W02: a deliverable ticket stores work_kind and NO SLA even when the category has one', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'cat-1', partnerId: 'p-1', responseSlaMinutes: 30, resolutionSlaMinutes: 120 }]);
    configMocks.getOrgSlaOverride.mockResolvedValueOnce({ responseMinutes: 120, resolutionMinutes: 480 });
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-dlv-1', orgId: 'o-1', internalNumber: 'T-2026-0043', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Sign-in log review — Oct 2026', source: 'api', workKind: 'deliverable', categoryId: 'cat-1', priority: 'urgent' }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({ workKind: 'deliverable', responseSlaMinutes: null, resolutionSlaMinutes: null });
  });

  it('falls back to priority defaults when the category has no SLA', async () => {
    // selects: org, category (with null SLA fields)
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'cat-1', partnerId: 'p-1', responseSlaMinutes: null, resolutionSlaMinutes: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-sla-2', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'SLA fallback', source: 'manual', categoryId: 'cat-1', priority: 'urgent' }, actor);

    // urgent priority defaults: response=60, resolution=240
    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({ responseSlaMinutes: 60, resolutionSlaMinutes: 240 });
  });

  it('stamps no SLA for normal priority without category targets', async () => {
    // no categoryId → no category select
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-sla-3', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'No SLA', source: 'manual', priority: 'normal' }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({ responseSlaMinutes: null, resolutionSlaMinutes: null });
  });

  it('stamps no SLA when priority is omitted entirely', async () => {
    // no priority key, no categoryId → implicit 'normal' default → null SLA targets
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-sla-4', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'No priority field', source: 'manual' }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({ responseSlaMinutes: null, resolutionSlaMinutes: null });
  });

  it('stamps org override (120) when no category and org has sla override', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]);
    configMocks.getOrgSlaOverride.mockResolvedValueOnce({ responseMinutes: 120, resolutionMinutes: 480 });
    configMocks.getPartnerPrioritySla.mockResolvedValueOnce({ responseMinutes: 90, resolutionMinutes: 360 });
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-sla-5', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Org SLA override', source: 'manual', priority: 'urgent' }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    // org beats partner: response 120 wins over partner 90
    expect(insertPayload).toMatchObject({ responseSlaMinutes: 120, resolutionSlaMinutes: 480 });
  });

  it('stamps partner setting (90) when no category and no org override', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]);
    configMocks.getOrgSlaOverride.mockResolvedValueOnce({ responseMinutes: null, resolutionMinutes: null });
    configMocks.getPartnerPrioritySla.mockResolvedValueOnce({ responseMinutes: 90, resolutionMinutes: 360 });
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-sla-6', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Partner SLA', source: 'manual', priority: 'urgent' }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    // partner beats hardcoded default (urgent is 60/240): response 90 wins
    expect(insertPayload).toMatchObject({ responseSlaMinutes: 90, resolutionSlaMinutes: 360 });
  });

  it('persists submitterEmail/submitterName for source:email', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-email-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket(
      { orgId: 'o-1', subject: 'printer', source: 'email', submitterEmail: 'jane@x.com', submitterName: 'Jane' },
      actor
    );

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({
      source: 'email',
      submitterEmail: 'jane@x.com',
      submitterName: 'Jane',
      submittedBy: null,
    });
  });

  it('email source with no submitterName sets submitterName to null (not actor name)', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-email-2', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket(
      { orgId: 'o-1', subject: 'printer', source: 'email', submitterEmail: 'jane@x.com' },
      { kind: 'user' as const, userId: 'u-sys', name: 'System' }
    );

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({
      submitterEmail: 'jane@x.com',
      submitterName: null,
      submittedBy: null,
    });
  });
});

describe('createTicket — intake form (formId)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    allocateMock.mockResolvedValue('T-2026-0042');
  });

  it('composes subject/category/priority/tags/customFields from the form and TRUNCATES a subject over 255 chars', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]); // org lookup only — form is mocked
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-form-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    const longTitle = 'X'.repeat(300);
    formMocks.getTicketFormForOrg.mockResolvedValue({ id: 'form-1', name: 'Intake', version: 1 });
    formMocks.applyIntakeForm.mockReturnValue({
      responses: { affected_user: 'jdoe' },
      subjectFromForm: longTitle,
      descriptionBlock: 'Affected user: jdoe',
      categoryId: 'cat-form-1',
      defaultPriority: 'high',
      defaultTags: ['intake'],
      intakeSnapshot: { intakeForm: { formId: 'form-1', formName: 'Intake', formVersion: 1, responses: { affected_user: 'jdoe' } } }
    });

    await createTicket(
      { orgId: 'o-1', source: 'manual', formId: 'form-1', formResponses: { affected_user: 'jdoe' } },
      actor
    );

    expect(formMocks.getTicketFormForOrg).toHaveBeenCalledWith(
      'form-1',
      { id: 'o-1', partnerId: 'p-1' },
      { requirePortalVisible: false }
    );
    expect(formMocks.applyIntakeForm).toHaveBeenCalledWith(
      { id: 'form-1', name: 'Intake', version: 1 },
      { affected_user: 'jdoe' }
    );

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload.subject).toHaveLength(255);
    expect(insertPayload.subject).toBe(longTitle.slice(0, 255));
    expect(insertPayload).toMatchObject({
      categoryId: 'cat-form-1',
      priority: 'high',
      tags: ['intake'],
      customFields: { intakeForm: { formId: 'form-1', formName: 'Intake', formVersion: 1, responses: { affected_user: 'jdoe' } } }
    });
    expect(insertPayload.description).toBe('Affected user: jdoe');
  });

  it('an explicit subject/priority/categoryId wins over the form default (precedence: explicit → form → fallback)', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-form-2', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    formMocks.getTicketFormForOrg.mockResolvedValue({ id: 'form-1', name: 'Intake', version: 1 });
    formMocks.applyIntakeForm.mockReturnValue({
      responses: {},
      subjectFromForm: 'Form-derived subject',
      descriptionBlock: 'form block',
      categoryId: 'cat-form-1',
      defaultPriority: 'high',
      defaultTags: [],
      intakeSnapshot: { intakeForm: { formId: 'form-1', formName: 'Intake', formVersion: 1, responses: {} } }
    });

    await createTicket(
      {
        orgId: 'o-1',
        source: 'manual',
        formId: 'form-1',
        formResponses: {},
        subject: 'Explicit subject',
        priority: 'low',
        categoryId: 'cat-explicit'
      },
      actor
    );

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({ subject: 'Explicit subject', priority: 'low', categoryId: 'cat-explicit' });
  });

  it('joins an explicit description and the form block with a blank line, dropping neither', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-form-3', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);
    formMocks.getTicketFormForOrg.mockResolvedValue({ id: 'form-1', name: 'Intake', version: 1 });
    formMocks.applyIntakeForm.mockReturnValue({
      responses: {},
      subjectFromForm: 'Form subject',
      descriptionBlock: 'form block',
      categoryId: null,
      defaultPriority: null,
      defaultTags: [],
      intakeSnapshot: { intakeForm: { formId: 'form-1', formName: 'Intake', formVersion: 1, responses: {} } }
    });

    await createTicket(
      { orgId: 'o-1', source: 'manual', formId: 'form-1', formResponses: {}, description: 'User note' },
      actor
    );

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload.description).toBe('User note\n\nform block');
  });

  it('maps a TicketFormError (e.g. inactive/wrong-org form) to a TicketServiceError and writes nothing', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    const { TicketFormError } = await vi.importActual<typeof import('./ticketFormService')>('./ticketFormService');
    formMocks.getTicketFormForOrg.mockRejectedValue(new TicketFormError('Ticket form is not available for this organization', 400));

    const err = await createTicket(
      { orgId: 'o-1', source: 'manual', formId: 'form-x', formResponses: {} }, actor
    ).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/not available for this organization/i);
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('portal source passes requirePortalVisible:true; a showInPortal-guard rejection maps to TicketServiceError 400 and writes nothing', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    const { TicketFormError } = await vi.importActual<typeof import('./ticketFormService')>('./ticketFormService');
    formMocks.getTicketFormForOrg.mockRejectedValue(new TicketFormError('Ticket form is not available in the portal', 400));

    const err = await createTicket(
      {
        orgId: 'o-1',
        source: 'portal',
        submittedBy: 'user-1',
        submitterEmail: 'client@client.example',
        formId: 'form-internal',
        formResponses: {}
      },
      actor
    ).catch((e) => e);

    expect(formMocks.getTicketFormForOrg).toHaveBeenCalledWith(
      'form-internal',
      { id: 'o-1', partnerId: 'p-1' },
      { requirePortalVisible: true }
    );
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/not available in the portal/i);
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('non-portal source (e.g. manual/api/alert) does not require portal visibility', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-form-4', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);
    formMocks.getTicketFormForOrg.mockResolvedValue({ id: 'form-1', name: 'Intake', version: 1 });
    formMocks.applyIntakeForm.mockReturnValue({
      responses: {},
      subjectFromForm: 'Form subject',
      descriptionBlock: 'form block',
      categoryId: null,
      defaultPriority: null,
      defaultTags: [],
      intakeSnapshot: { intakeForm: { formId: 'form-1', formName: 'Intake', formVersion: 1, responses: {} } }
    });

    await createTicket({ orgId: 'o-1', source: 'api', formId: 'form-1', formResponses: {} }, actor);

    expect(formMocks.getTicketFormForOrg).toHaveBeenCalledWith(
      'form-1',
      { id: 'o-1', partnerId: 'p-1' },
      { requirePortalVisible: false }
    );
  });
});

describe('changeTicketStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('rejects an illegal transition with 409', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'closed', resolvedAt: null }]);
    const err = await changeTicketStatus('t-1', { status: 'pending' }, {}, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(err.message).toMatch(/cannot transition/i);
  });

  it('stamps resolvedAt + resolutionNote on resolve and writes a status_change feed entry', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'resolved' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Replaced toner' }, actor);

    // Assert update payload contains the right fields
    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({
      status: 'resolved',
      resolutionNote: 'Replaced toner'
    });
    expect(updatePayload.resolvedAt).toBeInstanceOf(Date);

    // Assert comment insert payload has correct commentType and values
    const commentPayload = valuesMock.mock.calls[0]![0];
    expect(commentPayload).toMatchObject({
      commentType: 'status_change',
      oldValue: 'open',
      newValue: 'resolved'
    });

    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.status_changed',
      payload: expect.objectContaining({ from: 'open', to: 'resolved' })
    }));
    // #3828 wave-6-3 task 2: legacy queue payload drops resolutionNote entirely.
    const emittedEvent = emitMock.mock.calls[0]![0] as { payload: Record<string, unknown> };
    expect(emittedEvent.payload).not.toHaveProperty('resolutionNote');
  });

  // #3828 wave-6-3 task 2: in-transaction ticket_outbox write, id-only payload
  // (from/to are status enum labels, never the free-text resolutionNote).
  it('writes a ticket_outbox row (status_changed) after the feed comment, without resolutionNote in its payload', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'resolved' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'SECRET: replaced toner' }, actor);

    // call 0 is the status-change feed comment; call 1 is the outbox row.
    expect(valuesMock).toHaveBeenCalledTimes(2);
    const outboxPayload = valuesMock.mock.calls[1]![0];
    expect(outboxPayload).toMatchObject({ orgId: 'o-1', ticketId: 't-1', eventType: 'ticket.status_changed' });
    expect(outboxPayload.payload).toEqual({ from: 'open', to: 'resolved', statusId: null });
    expect(JSON.stringify(outboxPayload)).not.toContain('SECRET');
  });

  it('requires a resolutionNote to resolve — 400 not 409', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open' }]);
    const err = await changeTicketStatus('t-1', { status: 'resolved' }, {}, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/resolution note/i);
  });

  it('throws 409 on concurrent modification and does NOT write a feed entry or emit', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }]);
    // Simulate concurrent update: zero rows returned from update
    dbMocks.updateReturning.mockResolvedValue([]);

    const err = await changeTicketStatus('t-1', { status: 'pending' }, {}, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(err.message).toMatch(/concurrently/i);
    // No comment insert, no event
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('returns the ticket unchanged on same-status no-op', async () => {
    const ticket = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: 'statusId' };
    dbMocks.selectResult.mockResolvedValue([ticket]);
    // getSystemStatusId must return the same statusId as the ticket so the no-op check passes
    configMocks.getSystemStatusId.mockResolvedValueOnce('statusId');

    const result = await changeTicketStatus('t-1', { status: 'open' }, {}, actor);
    expect(result).toBe(ticket);
    // No update issued
    expect(setMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('fast path with custom statusId writes a feed entry when customStatusName is present', async () => {
    // same core 'open' but different statusId → fast path; custom status has a name
    const ticket = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: 'old-status-id' };
    dbMocks.selectResult.mockResolvedValue([ticket]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: 'new-status-id', partnerId: 'p-1', coreStatus: 'open', name: 'Waiting on Customer', isActive: true
    });
    dbMocks.updateReturning.mockResolvedValue([{ ...ticket, statusId: 'new-status-id' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { statusId: 'new-status-id' }, {}, actor);

    // Feed entry must be written with the custom status name as content
    const commentPayload = valuesMock.mock.calls[0]![0];
    expect(commentPayload).toMatchObject({
      commentType: 'status_change',
      content: 'Waiting on Customer',
      oldValue: 'open',
      newValue: 'open'
    });
    // Core status unchanged → no event
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('fast path legacy same-core revert skips feed entry when customStatusName is absent', async () => {
    // legacy {status} call — resolvedStatusId resolves to the system row but
    // core status is the same → fast path; no customStatusName → no feed row
    const ticket = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: 'custom-status-id' };
    dbMocks.selectResult.mockResolvedValue([ticket]);
    // getSystemStatusId returns a different id → fast path triggers
    configMocks.getSystemStatusId.mockResolvedValueOnce('system-status-id');
    dbMocks.updateReturning.mockResolvedValue([{ ...ticket, statusId: 'system-status-id' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    // statusId was updated (the update was issued)
    expect(setMock).toHaveBeenCalled();
    // But NO feed comment should be written — empty content + identical old/new values
    expect(valuesMock).not.toHaveBeenCalled();
    // No event either
    expect(emitMock).not.toHaveBeenCalled();
  });
});

// The customer portal shows a resolution note only when the write that stored it
// also set resolutionNotePortalVisible.
describe('changeTicketStatus — resolution note visibility in the portal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);
  });
  const row = (status: string) => ({ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status, statusId: null, resolvedAt: null, createdAt: new Date() });
  const patch = () => setMock.mock.calls[0]![0] as Record<string, unknown>;

  it('a resolve with a note stores the note and makes it visible in one write', async () => {
    dbMocks.selectResult.mockResolvedValue([row('open')]);
    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Replaced toner' }, actor);
    expect(patch()).toMatchObject({ resolutionNote: 'Replaced toner', resolutionNotePortalVisible: true });
  });

  it('a blank note is not visible', async () => {
    dbMocks.selectResult.mockResolvedValue([row('open')]);
    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: '  \n ' }, actor);
    expect(patch()).toMatchObject({ resolutionNotePortalVisible: false });
  });

  it('a note its author was not told the requester sees stays hidden', async () => {
    dbMocks.selectResult.mockResolvedValue([row('open')]);
    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Fixed', resolutionNoteStaffOnly: true }, actor);
    expect(patch()).toMatchObject({ resolutionNote: 'Fixed', resolutionNotePortalVisible: false });
  });

  it('a reopening hides the note, so a later direct close does not show the old one', async () => {
    dbMocks.selectResult.mockResolvedValue([row('resolved')]);
    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);
    expect(patch()).toMatchObject({ status: 'open', resolutionNotePortalVisible: false });
    expect(patch()).not.toHaveProperty('resolutionNote');
  });

  it('closing a resolved ticket leaves the note and its visibility alone', async () => {
    dbMocks.selectResult.mockResolvedValue([row('resolved')]);
    await changeTicketStatus('t-1', { status: 'closed' }, {}, actor);
    expect(patch()).not.toHaveProperty('resolutionNotePortalVisible');
  });
});

describe('changeTicketStatus — ML triage feedback on resolve/reopen (#6697)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-22T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits ticket.resolved exactly once when core status enters resolved', async () => {
    const createdAt = new Date('2026-09-22T10:00:00.000Z'); // 120 minutes before "now"
    dbMocks.selectResult.mockResolvedValue([
      { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null, createdAt }
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'resolved' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Replaced toner' }, actor);

    const resolvedCalls = emitTriageFeedbackMock.mock.calls.filter(
      (c) => (c[0] as { eventType?: string }).eventType === 'ticket.resolved'
    );
    expect(resolvedCalls).toHaveLength(1);
    expect(resolvedCalls[0]![0]).toMatchObject({
      orgId: 'o-1',
      ticketId: 't-1',
      eventType: 'ticket.resolved',
      outcome: 'resolved',
      actorUserId: 'u-1',
      metadata: expect.objectContaining({
        fromStatus: 'open',
        toStatus: 'resolved',
        minutesOpen: 120,
      }),
    });
    expect(emitTriageFeedbackMock.mock.calls.filter(
      (c) => (c[0] as { eventType?: string }).eventType === 'ticket.reopened'
    )).toHaveLength(0);
  });

  it('emits ticket.reopened exactly once when a resolved ticket returns to open', async () => {
    const createdAt = new Date('2026-09-22T09:00:00.000Z');
    dbMocks.selectResult.mockResolvedValue([
      { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'resolved', resolvedAt: new Date('2026-09-22T11:00:00.000Z'), createdAt }
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    const reopenedCalls = emitTriageFeedbackMock.mock.calls.filter(
      (c) => (c[0] as { eventType?: string }).eventType === 'ticket.reopened'
    );
    expect(reopenedCalls).toHaveLength(1);
    expect(reopenedCalls[0]![0]).toMatchObject({
      orgId: 'o-1',
      ticketId: 't-1',
      eventType: 'ticket.reopened',
      outcome: 'reopened',
      actorUserId: 'u-1',
      metadata: expect.objectContaining({
        fromStatus: 'resolved',
        toStatus: 'open',
      }),
    });
    expect(emitTriageFeedbackMock.mock.calls.filter(
      (c) => (c[0] as { eventType?: string }).eventType === 'ticket.resolved'
    )).toHaveLength(0);
  });

  it('emits neither ticket.resolved nor ticket.reopened for an open -> pending transition', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null, createdAt: new Date('2026-09-22T10:00:00.000Z') }
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'pending' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'pending' }, {}, actor);

    expect(emitTriageFeedbackMock).not.toHaveBeenCalled();
  });

  it('does NOT re-emit ticket.resolved when relabeling an already-resolved ticket to closed', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'resolved', resolvedAt: new Date('2026-09-22T11:00:00.000Z'), createdAt: new Date('2026-09-22T10:00:00.000Z') }
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'closed' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'closed' }, {}, actor);

    expect(emitTriageFeedbackMock).not.toHaveBeenCalled();
  });

  it('emits ticket.reopened exactly once when a closed ticket returns to open', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'closed', resolvedAt: new Date('2026-09-22T10:30:00.000Z'), createdAt: new Date('2026-09-22T09:00:00.000Z') }
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    const reopenedCalls = emitTriageFeedbackMock.mock.calls.filter(
      (c) => (c[0] as { eventType?: string }).eventType === 'ticket.reopened'
    );
    expect(reopenedCalls).toHaveLength(1);
    expect(reopenedCalls[0]![0]).toMatchObject({
      eventType: 'ticket.reopened',
      outcome: 'reopened',
      metadata: expect.objectContaining({ fromStatus: 'closed', toStatus: 'open' }),
    });
  });

  it('emits ticket.resolved exactly once when resolving directly from pending', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'pending', resolvedAt: null, createdAt: new Date('2026-09-22T08:00:00.000Z') }
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'resolved' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Fixed' }, actor);

    const resolvedCalls = emitTriageFeedbackMock.mock.calls.filter(
      (c) => (c[0] as { eventType?: string }).eventType === 'ticket.resolved'
    );
    expect(resolvedCalls).toHaveLength(1);
    expect(resolvedCalls[0]![0]).toMatchObject({
      eventType: 'ticket.resolved',
      outcome: 'resolved',
      metadata: expect.objectContaining({ fromStatus: 'pending', toStatus: 'resolved' }),
    });
  });

  it('gives two resolutions of the same ticket (resolve -> reopen -> resolve) distinct dedupeKeys', async () => {
    // A same-shape ticketTriageDedupeKey('status', fromStatus, toStatus) would
    // collide across both resolutions (identical from/to each time), and the
    // ON CONFLICT (orgId, sourceType, sourceId, eventType, dedupeKey) target
    // would silently drop the second, genuine resolution signal via
    // onConflictDoNothing. The fix folds `now` into the key.
    dbMocks.selectResult.mockResolvedValue([
      { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null, createdAt: new Date('2026-09-22T08:00:00.000Z') }
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'resolved' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'First fix' }, actor);
    vi.setSystemTime(new Date('2026-09-22T13:00:00.000Z'));
    dbMocks.selectResult.mockResolvedValue([
      { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null, createdAt: new Date('2026-09-22T08:00:00.000Z') }
    ]);
    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Second fix' }, actor);

    const resolvedCalls = emitTriageFeedbackMock.mock.calls.filter(
      (c) => (c[0] as { eventType?: string }).eventType === 'ticket.resolved'
    );
    expect(resolvedCalls).toHaveLength(2);
    const dedupeKeys = resolvedCalls.map((c) => (c[0] as { dedupeKey?: string }).dedupeKey);
    expect(dedupeKeys[0]).not.toEqual(dedupeKeys[1]);
  });

  // #6697 follow-up review: verifies (without changing production code) that
  // a system-actor sentinel never reaches ml_feedback_events.actor_user_id,
  // whose FK references users(id). emitTicketTriageFeedback's own
  // actorUserIdOrNull already rejects this because the nil UUID's version
  // nibble ('0') fails the RFC 4122 v1-5 check the regex requires — this
  // test documents that existing safety net against regression.
  it('nulls the inbound-email system-actor sentinel before it reaches actorUserId', async () => {
    const systemActor = { kind: 'system' as const, source: 'inbound_email' as const, name: 'Inbound Email' };
    dbMocks.selectResult.mockResolvedValue([
      { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'resolved', resolvedAt: new Date('2026-09-22T11:00:00.000Z'), createdAt: new Date('2026-09-22T10:00:00.000Z') }
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, systemActor);

    const reopenedCalls = emitTriageFeedbackMock.mock.calls.filter(
      (c) => (c[0] as { eventType?: string }).eventType === 'ticket.reopened'
    );
    expect(reopenedCalls).toHaveLength(1);
    // Since the Partner API actor work (Wave 1) the service itself nulls the
    // actor for every machine principal via `actorUserFk` — the emitter's
    // UUID-shape guard is now the second line of defence, not the only one
    // (a v4 service-principal key id would pass that guard).
    expect(reopenedCalls[0]![0]).toMatchObject({ actorUserId: null });
  });
});

describe('changeTicketStatus — aiDraftId (P2-4, #4191, Task A10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('applies the resolution_note draft content as the resolution note and consumes it', async () => {
    // Call order: getTicketOrThrow, then the draft SELECT ... FOR UPDATE.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'active', content: 'AI-drafted note' }]);
    dbMocks.updateReturning
      .mockResolvedValueOnce([{ id: 't-1', status: 'resolved' }]) // ticket CAS
      .mockResolvedValueOnce([{ id: 'draft-1' }]); // draft consume CAS
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { aiDraftId: 'draft-1' }, actor);

    const ticketUpdatePayload = setMock.mock.calls[0]![0];
    expect(ticketUpdatePayload).toMatchObject({ status: 'resolved', resolutionNote: 'AI-drafted note' });

    const draftUpdatePayload = setMock.mock.calls[1]![0];
    expect(draftUpdatePayload).toMatchObject({ state: 'consumed', consumedBy: 'u-1' });
    expect(draftUpdatePayload.consumedAt).toBeInstanceOf(Date);
  });

  // C1 (final review #4191): a technician-edited resolutionNote supplied
  // alongside aiDraftId must win over the draft's content — the draft is
  // still locked/validated/consumed either way. Non-uniform fixture: the
  // supplied text is deliberately different from the draft content so a
  // regression that silently prefers the draft would fail loudly.
  it('C1: supplied resolutionNote wins over draft content on the full-transition path; draft still consumed', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'active', content: 'AI-drafted note' }]);
    dbMocks.updateReturning
      .mockResolvedValueOnce([{ id: 't-1', status: 'resolved' }])
      .mockResolvedValueOnce([{ id: 'draft-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Technician-edited note', aiDraftId: 'draft-1' }, actor);

    const ticketUpdatePayload = setMock.mock.calls[0]![0];
    expect(ticketUpdatePayload).toMatchObject({ status: 'resolved', resolutionNote: 'Technician-edited note' });

    // Draft was still locked/validated/consumed even though its content lost.
    const draftUpdatePayload = setMock.mock.calls[1]![0];
    expect(draftUpdatePayload).toMatchObject({ state: 'consumed', consumedBy: 'u-1' });
  });

  it('C1: empty/whitespace resolutionNote + aiDraftId falls back to draft content on the full-transition path', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'active', content: 'AI-drafted note' }]);
    dbMocks.updateReturning
      .mockResolvedValueOnce([{ id: 't-1', status: 'resolved' }])
      .mockResolvedValueOnce([{ id: 'draft-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: '   ', aiDraftId: 'draft-1' }, actor);

    const ticketUpdatePayload = setMock.mock.calls[0]![0];
    expect(ticketUpdatePayload).toMatchObject({ status: 'resolved', resolutionNote: 'AI-drafted note' });
  });

  it('404s when the draft does not exist', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }])
      .mockResolvedValueOnce([]);

    const err = await changeTicketStatus('t-1', { status: 'resolved' }, { aiDraftId: 'draft-1' }, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
  });

  it('409s on a reply-kind draft — only resolution_note drafts are accepted here', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'reply', state: 'active', content: 'Hi' }]);

    const err = await changeTicketStatus('t-1', { status: 'resolved' }, { aiDraftId: 'draft-1' }, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
  });

  it('409s when the draft is no longer active', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'consumed', content: 'x' }]);

    const err = await changeTicketStatus('t-1', { status: 'resolved' }, { aiDraftId: 'draft-1' }, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
  });

  it('rejects aiDraftId on a non-resolve transition with 400', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', resolvedAt: null }]);

    const err = await changeTicketStatus('t-1', { status: 'open' }, { aiDraftId: 'draft-1' }, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
  });

  it('does not require a resolutionNote body when aiDraftId is supplied', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'active', content: 'AI note' }]);
    dbMocks.updateReturning
      .mockResolvedValueOnce([{ id: 't-1', status: 'resolved' }])
      .mockResolvedValueOnce([{ id: 'draft-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    const result = await changeTicketStatus('t-1', { status: 'resolved' }, { aiDraftId: 'draft-1' }, actor).catch(e => e);
    expect(result).not.toBeInstanceOf(TicketServiceError);
  });

  // Review fix (#4191): the same-core-status branches (no-op / statusId-only
  // relabel) used to return BEFORE aiDraftId was ever looked at, silently
  // dropping it. These two cover that class of bug directly.
  it('applies aiDraftId on the same-status resolve fast path (fromStatus=resolved, toStatus=resolved via statusId relabel)', async () => {
    const ticket = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'resolved', statusId: 'old-status-id', resolvedAt: new Date('2026-08-01') };
    // Call order: getTicketOrThrow, then the draft SELECT ... FOR UPDATE.
    dbMocks.selectResult
      .mockResolvedValueOnce([ticket])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'active', content: 'AI relabel note' }]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: 'new-status-id', partnerId: 'p-1', coreStatus: 'resolved', name: 'Resolved - Verified', isActive: true
    });
    dbMocks.updateReturning
      .mockResolvedValueOnce([{ ...ticket, statusId: 'new-status-id', resolutionNote: 'AI relabel note' }]) // ticket CAS (fast path)
      .mockResolvedValueOnce([{ id: 'draft-1' }]); // draft consume CAS
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    const result = await changeTicketStatus('t-1', { statusId: 'new-status-id' }, { aiDraftId: 'draft-1' }, actor);
    expect(result).not.toBeInstanceOf(TicketServiceError);

    // The fast-path ticket UPDATE payload carries the draft's content.
    const ticketUpdatePayload = setMock.mock.calls[0]![0];
    expect(ticketUpdatePayload).toMatchObject({
      statusId: 'new-status-id', resolutionNote: 'AI relabel note', resolutionNotePortalVisible: true,
    });

    // The draft was actually consumed — not silently dropped.
    const draftUpdatePayload = setMock.mock.calls[1]![0];
    expect(draftUpdatePayload).toMatchObject({ state: 'consumed', consumedBy: 'u-1' });
    expect(draftUpdatePayload.consumedAt).toBeInstanceOf(Date);
  });

  // C1 (final review #4191): same as the full-transition case above but for
  // the same-status/statusId-relabel fast path — supplied resolutionNote
  // still wins over the draft's content.
  it('C1: supplied resolutionNote wins over draft content on the same-status fast path; draft still consumed', async () => {
    const ticket = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'resolved', statusId: 'old-status-id', resolvedAt: new Date('2026-08-01') };
    dbMocks.selectResult
      .mockResolvedValueOnce([ticket])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'active', content: 'AI relabel note' }]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: 'new-status-id', partnerId: 'p-1', coreStatus: 'resolved', name: 'Resolved - Verified', isActive: true
    });
    dbMocks.updateReturning
      .mockResolvedValueOnce([{ ...ticket, statusId: 'new-status-id', resolutionNote: 'Technician-edited relabel note' }])
      .mockResolvedValueOnce([{ id: 'draft-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus(
      't-1',
      { statusId: 'new-status-id' },
      { resolutionNote: 'Technician-edited relabel note', aiDraftId: 'draft-1' },
      actor
    );

    const ticketUpdatePayload = setMock.mock.calls[0]![0];
    expect(ticketUpdatePayload).toMatchObject({ statusId: 'new-status-id', resolutionNote: 'Technician-edited relabel note' });

    const draftUpdatePayload = setMock.mock.calls[1]![0];
    expect(draftUpdatePayload).toMatchObject({ state: 'consumed', consumedBy: 'u-1' });
  });

  it('rejects aiDraftId on a non-resolve same-status fast-path transition (different statusId, same core status) with 400', async () => {
    const ticket = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: 'old-status-id' };
    dbMocks.selectResult.mockResolvedValue([ticket]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: 'new-status-id', partnerId: 'p-1', coreStatus: 'open', name: 'Waiting on Customer', isActive: true
    });

    const err = await changeTicketStatus('t-1', { statusId: 'new-status-id' }, { aiDraftId: 'draft-1' }, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    // Never reached the fast path's update — no ticket/draft write attempted.
    expect(setMock).not.toHaveBeenCalled();
  });
});

describe('sendTicketDraft (P2-4, #4191, Task A10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  async function sendReply(firstResponseAt: Date | null) {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'reply', state: 'active', content: 'Reply' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', originPrincipalKind: 'user' }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 'draft-1' }]);
    return sendTicketDraft('t-1', 'draft-1', undefined, actor);
  }

  it('#14083: touches the ticket when sending a follow-up draft', async () => {
    expect((await sendReply(new Date())).firstResponseStamped).toBe(false);
    expect(touchMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), 't-1');
  });

  it('#14083: skips a second touch when the draft stamps first response', async () => {
    expect((await sendReply(null)).firstResponseStamped).toBe(true);
    expect(touchMock).not.toHaveBeenCalled();
  });

  it('posts the draft as a PUBLIC comment under the calling technician and consumes the draft', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: new Date() }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'reply', state: 'active', content: 'Draft body' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 'draft-1' }]);

    const result = await sendTicketDraft('t-1', 'draft-1', undefined, actor);

    expect(result.comment).toEqual({ id: 'c-1' });
    const commentPayload = valuesMock.mock.calls[0]![0];
    expect(commentPayload).toMatchObject({
      userId: 'u-1',
      content: 'Draft body',
      isPublic: true,
      originPrincipalKind: 'user',
    });
    const draftUpdatePayload = setMock.mock.calls[0]![0];
    expect(draftUpdatePayload).toMatchObject({ state: 'consumed', consumedBy: 'u-1' });
  });

  it('uses the edited content over the draft content when provided', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: new Date() }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'reply', state: 'active', content: 'Draft body' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 'draft-1' }]);

    await sendTicketDraft('t-1', 'draft-1', 'Edited body', actor);

    const commentPayload = valuesMock.mock.calls[0]![0];
    expect(commentPayload.content).toBe('Edited body');
  });

  it('404s when the draft does not exist', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: null }])
      .mockResolvedValueOnce([]);

    const err = await sendTicketDraft('t-1', 'draft-1', undefined, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
  });

  it('409s on a resolution_note-kind draft — only reply drafts can be sent', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'active', content: 'x' }]);

    const err = await sendTicketDraft('t-1', 'draft-1', undefined, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('409s on a concurrent double-send (draft already consumed) — no duplicate comment', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'reply', state: 'consumed', content: 'x' }]);

    const err = await sendTicketDraft('t-1', 'draft-1', undefined, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(valuesMock).not.toHaveBeenCalled();
  });
});

describe('sendTicketDraft \u2014 draft outcome (W01, #12384)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  function queueTicketAndDraft(content: string) {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: new Date() }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'reply', state: 'active', content }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 'draft-1' }]);
  }

  it('an untouched draft re-posted with CRLF and trailing space records sent_unedited and the source draft', async () => {
    queueTicketAndDraft('Hi,\nwhich printer?');
    await sendTicketDraft('t-1', 'draft-1', 'Hi,\r\nwhich printer? ', actor);
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ sourceDraftId: 'draft-1' });
    const set = setMock.mock.calls[0]![0];
    expect(set).toMatchObject({ state: 'consumed', outcome: 'sent_unedited', outcomeBy: 'u-1', editSimilarity: null });
    expect(set.outcomeAt).toBeInstanceOf(Date);
    expect(set.outcomeAt).toBe(set.consumedAt);
  });

  it('an edited send records sent_edited with a similarity in 0..1', async () => {
    queueTicketAndDraft('Draft body');
    await sendTicketDraft('t-1', 'draft-1', 'Edited body', actor);
    const set = setMock.mock.calls[0]![0];
    expect(set.outcome).toBe('sent_edited');
    expect(set.editSimilarity).toBeGreaterThanOrEqual(0);
    expect(set.editSimilarity).toBeLessThan(1);
  });

  it('a send with no content override is sent_unedited', async () => {
    queueTicketAndDraft('Draft body');
    await sendTicketDraft('t-1', 'draft-1', undefined, actor);
    expect(setMock.mock.calls[0]![0]).toMatchObject({ outcome: 'sent_unedited', editSimilarity: null });
  });
});

describe('discardTicketDraft \u2014 draft outcome (W01, #12384)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMock.mockClear();
  });

  it('records discarded with the user and time', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'draft-1', state: 'active' }]);
    dbMocks.updateReturning.mockResolvedValueOnce([{ id: 'draft-1' }]);
    await discardTicketDraft('t-1', 'draft-1', actor);
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      state: 'discarded', outcome: 'discarded', outcomeBy: 'u-1', outcomeAt: expect.any(Date),
    }));
  });

  it('a non-user actor discards with outcomeBy null, not a refusal', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'draft-1', state: 'active' }]);
    dbMocks.updateReturning.mockResolvedValueOnce([{ id: 'draft-1' }]);
    await discardTicketDraft('t-1', 'draft-1', { kind: 'service_principal', principalId: 'sp-1', keyId: 'k-1', name: 'PSA sync' } as never);
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'discarded', outcomeBy: null }));
  });
});

describe('changeTicketStatus \u2014 applied resolution note outcome (W01, #12384)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  function queueFullResolve() {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'active', content: 'AI-drafted note' }]);
    dbMocks.updateReturning
      .mockResolvedValueOnce([{ id: 't-1', status: 'resolved' }])
      .mockResolvedValueOnce([{ id: 'draft-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);
  }

  it('applying the AI resolution note unchanged records sent_unedited', async () => {
    queueFullResolve();
    await changeTicketStatus('t-1', { status: 'resolved' }, { aiDraftId: 'draft-1' }, actor);
    const set = setMock.mock.calls[1]![0];
    expect(set).toMatchObject({ state: 'consumed', outcome: 'sent_unedited', outcomeBy: 'u-1', editSimilarity: null });
    expect(set.outcomeAt).toBeInstanceOf(Date);
  });

  it('an edited resolution note records sent_edited on the full transition', async () => {
    queueFullResolve();
    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Technician-edited note', aiDraftId: 'draft-1' }, actor);
    const set = setMock.mock.calls[1]![0];
    expect(set.outcome).toBe('sent_edited');
    expect(set.editSimilarity).toBeGreaterThanOrEqual(0);
    expect(set.editSimilarity).toBeLessThan(1);
  });

  // Preflight correction 1: the same-status resolve relabel path is the third
  // consumeResolutionDraft call site.
  it('the same-status resolve relabel path records the outcome too (edited and unedited)', async () => {
    for (const [note, expected] of [[undefined, 'sent_unedited'], ['Technician relabel note', 'sent_edited']] as const) {
      vi.clearAllMocks();
      setMock.mockClear();
      const ticket = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'resolved', statusId: 'old-status-id', resolvedAt: new Date('2026-08-01') };
      dbMocks.selectResult
        .mockResolvedValueOnce([ticket])
        .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'active', content: 'AI relabel note' }]);
      configMocks.getTicketStatusById.mockResolvedValueOnce({
        id: 'new-status-id', partnerId: 'p-1', coreStatus: 'resolved', name: 'Resolved - Verified', isActive: true,
      });
      dbMocks.updateReturning
        .mockResolvedValueOnce([{ ...ticket, statusId: 'new-status-id' }])
        .mockResolvedValueOnce([{ id: 'draft-1' }]);
      dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

      await changeTicketStatus('t-1', { statusId: 'new-status-id' }, { aiDraftId: 'draft-1', ...(note ? { resolutionNote: note } : {}) }, actor);
      expect(setMock.mock.calls[1]![0]).toMatchObject({ state: 'consumed', outcome: expected, outcomeBy: 'u-1' });
    }
  });
});

describe('discardTicketDraft (P2-4, #4191, Task A10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('discards an active draft', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'draft-1', state: 'active' }]);
    dbMocks.updateReturning.mockResolvedValueOnce([{ id: 'draft-1' }]);

    const result = await discardTicketDraft('t-1', 'draft-1', actor);
    expect(result).toEqual({ id: 'draft-1' });
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ state: 'discarded' }));
  });

  it('404s when the draft does not exist', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([]);

    const err = await discardTicketDraft('t-1', 'draft-1', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
  });

  it('409s when the draft is already consumed', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'draft-1', state: 'consumed' }]);

    const err = await discardTicketDraft('t-1', 'draft-1', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
  });
});

describe('listActiveTicketDrafts (P2-4, #4191, Task A10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the active drafts ordered newest-first', async () => {
    const rows = [{ id: 'draft-1', kind: 'reply', content: 'Hi', createdAt: new Date(), runId: 'run-1' }];
    dbMocks.selectResult.mockResolvedValueOnce(rows);

    const result = await listActiveTicketDrafts('t-1');
    expect(result).toEqual(rows);
    expect(orderByMock).toHaveBeenCalled();
  });

  it('projects the saved edit beside the original, so a card can show the text an offer pins (W07 #4176)', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([]);
    const { db } = await import('../db');
    await listActiveTicketDrafts('t-1');
    // The schema is mocked; the projection's keys are what this pins.
    const projection = vi.mocked(db.select).mock.lastCall?.[0] as Record<string, unknown>;
    expect(Object.keys(projection)).toEqual(expect.arrayContaining(['content', 'editedBody']));
  });
});

describe('assignTicket', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    assigneeEligibleMock.mockResolvedValue(true);
  });

  it('updates assignee and writes an assignment feed entry, without queuing ticket.assigned in-transaction (#7963)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', assignedTo: null }])  // ticket
      .mockResolvedValueOnce([{ id: 'u-2', partnerId: 'p-1' }]);                                                 // assignee
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: 'u-2', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await assignTicket('t-1', 'u-2', actor);

    // Assert comment insert has commentType 'assignment' and correct newValue
    const commentPayload = valuesMock.mock.calls[0]![0];
    expect(commentPayload).toMatchObject({
      commentType: 'assignment',
      newValue: 'u-2'
    });

    // #7963: the job is queued by ticketOutboxPublisher from the committed
    // outbox row, never from inside the request transaction.
    expect(emitMock).not.toHaveBeenCalled();
    expect(emitTriageFeedbackMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'ticket.assignee_changed',
      dedupeKey: 'assignedTo:null:"u-2"',
    }));
  });

  it('rejects an ineligible same-partner assignee before ticket mutation or event emission', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', deviceId: 'd-hidden', status: 'new', assignedTo: null }])
      .mockResolvedValueOnce([{ id: 'u-2', partnerId: 'p-1' }]);
    assigneeEligibleMock.mockResolvedValueOnce(false);

    const err = await assignTicket('t-1', 'u-2', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.code).toBe('ASSIGNEE_NOT_ELIGIBLE');
    expect(assigneeEligibleMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u-2', partnerId: 'p-1' }),
      'p-1',
      'o-1',
      'd-hidden',
    );
    expect(setMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  // #3828 wave-6-3 task 2: in-transaction ticket_outbox write, id-only payload.
  it('writes a ticket_outbox row (assigned) after the assignment feed entry', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', assignedTo: null }])
      .mockResolvedValueOnce([{ id: 'u-2', partnerId: 'p-1' }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: 'u-2', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await assignTicket('t-1', 'u-2', actor);

    // call 0 is the assignment feed comment; call 1 is the assigned outbox row;
    // call 2 is the implicit new->open ticket.status_changed row (#8367).
    expect(valuesMock).toHaveBeenCalledTimes(3);
    const outboxPayload = valuesMock.mock.calls[1]![0];
    expect(outboxPayload).toMatchObject({ orgId: 'o-1', ticketId: 't-1', eventType: 'ticket.assigned' });
    expect(outboxPayload.payload).toEqual({
      assigneeId: 'u-2', actorUserId: actor.userId, actorPrincipalId: null, partnerId: 'p-1',
    });
  });

  it('throws 409 on concurrent modification and does NOT write a feed entry or emit', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', assignedTo: null }])  // ticket
      .mockResolvedValueOnce([{ id: 'u-2', partnerId: 'p-1' }]); // assignee
    dbMocks.updateReturning.mockResolvedValue([]);

    const err = await assignTicket('t-1', 'u-2', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(err.message).toMatch(/concurrently/i);
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('unassign (assigneeId: null) succeeds', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', assignedTo: 'u-2' }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    const result = await assignTicket('t-1', null, actor);
    expect(result).toBeDefined();
    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({ assignedTo: null });
  });
});

describe('addTicketComment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  function prepareComment(firstResponseAt: Date | null, isPublic: boolean) {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic, originPrincipalKind: 'user' }]);
  }

  it('#14083: touches the ticket for a live public follow-up', async () => {
    prepareComment(new Date(), true);
    const result = await addTicketComment('t-1', { content: 'Follow-up', isPublic: true }, actor);
    expect(result.firstResponseStamped).toBe(false);
    expect(touchMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), 't-1');
  });

  it('#14083: skips a second touch when the comment stamps first response', async () => {
    prepareComment(null, true);
    const result = await addTicketComment('t-1', { content: 'On it', isPublic: true }, actor);
    expect(result.firstResponseStamped).toBe(true);
    expect(touchMock).not.toHaveBeenCalled();
  });

  it('#14083: leaves the ticket untouched for an internal note', async () => {
    prepareComment(null, false);
    await addTicketComment('t-1', { content: 'Private', isPublic: false }, actor);
    expect(touchMock).not.toHaveBeenCalled();
  });

  it('#14083: skips the live touch for an imported public reply', async () => {
    prepareComment(new Date(), true);
    const window = {
      id: 'w-1', partnerId: 'p-1', principalId: 'sp-1', principalName: 'Importer', orgIds: new Set(['o-1']),
    } as unknown as OpenWindow;
    await addTicketComment('t-1', {
      content: 'Historic reply', isPublic: true,
      imported: { sourceId: 'old-1', author: { kind: 'requester', name: 'Jane' } },
    }, {
      kind: 'service_principal', principalId: window.principalId, keyId: null, name: window.principalName,
    }, { kind: 'import', window, at: new Date('2020-01-01') });
    expect(touchMock).not.toHaveBeenCalled();
  });

  it('stamps firstResponseAt on the first public technician comment', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', firstResponseAt: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1' }]);

    const result = await addTicketComment('t-1', { content: 'On it', isPublic: true }, actor);

    expect(result.firstResponseStamped).toBe(true);

    // Assert update payload contains a firstResponseAt Date
    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.firstResponseAt).toBeInstanceOf(Date);

    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'ticket.commented' }));
  });

  // #3828 wave-6-3 task 2: in-transaction ticket_outbox write, id-only payload
  // — the comment CONTENT never reaches the outbox, only its id + visibility.
  it('writes a ticket_outbox row (commented) with commentId + isPublic, never the comment content', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', firstResponseAt: null }]);
    // The inserted row, as Postgres returns it: the outbox origin is read off it.
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true, originPrincipalKind: 'user', originPrincipalId: null }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1' }]);

    await addTicketComment('t-1', { content: 'SECRET: customer is a flight risk', isPublic: true }, actor);

    // call 0 is the comment insert; call 1 is the outbox row (the
    // firstResponseAt stamp is a db.update, not a values() call).
    expect(valuesMock).toHaveBeenCalledTimes(2);
    const outboxPayload = valuesMock.mock.calls[1]![0];
    expect(outboxPayload).toMatchObject({ orgId: 'o-1', ticketId: 't-1', eventType: 'ticket.commented' });
    expect(outboxPayload.payload).toEqual({ commentId: 'c-1', isPublic: true, originPrincipalKind: 'user', originPrincipalId: null });
    expect(JSON.stringify(outboxPayload)).not.toContain('SECRET');
  });

  it('does not stamp firstResponseAt for internal notes', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', firstResponseAt: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: false }]);

    const result = await addTicketComment('t-1', { content: 'customer is VIP', isPublic: false }, actor);
    expect(result.firstResponseStamped).toBe(false);
    // No update on tickets
    expect(setMock).not.toHaveBeenCalled();
  });
});

describe('addTicketComment attachment claim (W08 #3902)', () => {
  const ATT_1 = 'aaaaaaaa-1111-4222-8333-444455556666';
  const ATT_2 = 'bbbbbbbb-1111-4222-8333-444455556666';

  // Renders a drizzle SQL template back to text so the claim's PREDICATES can
  // be asserted. A `where`-object assertion would be vacuous here — the five
  // predicates are the whole point of the statement.
  function executedSqlTexts(): string[] {
    return dbMocks.txExecuteMock.mock.calls.map((call) => {
      const chunks = (call[0] as { queryChunks: Array<{ value?: unknown }> }).queryChunks;
      return chunks
        .map((ch) => (Array.isArray(ch.value) ? ch.value.join('') : '$'))
        .join('');
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', firstResponseAt: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1' }]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't-1' }]);
    dbMocks.txExecuteMock.mockResolvedValue([]);
  });

  it('runs NO claim statement when there are no attachmentIds', async () => {
    const result = await addTicketComment('t-1', { content: 'plain', isPublic: true }, actor);
    expect(dbMocks.txExecuteMock).not.toHaveBeenCalled();
    expect(result.attachments).toEqual([]);
  });

  it('claims with all five load-bearing predicates and never returns the bytes column', async () => {
    dbMocks.txExecuteMock.mockResolvedValue([
      { id: ATT_1, commentId: 'c-1', contentType: 'image/png', byteSize: 12, originalFilename: 'a.png', createdAt: new Date() },
    ]);
    await addTicketComment('t-1', { content: 'see photo', isPublic: true, attachmentIds: [ATT_1] }, actor);

    expect(dbMocks.txExecuteMock).toHaveBeenCalledTimes(1);
    const text = executedSqlTexts()[0]!;
    expect(text).toContain('UPDATE ticket_attachments');
    expect(text).toContain('ticket_id =');            // can't attach another ticket's file
    expect(text).toContain('org_id =');               // belt with the RLS braces
    expect(text).toContain('comment_id IS NULL');     // can't re-claim an attached file
    expect(text).toContain('uploaded_by_user_id =');  // can't claim someone else's upload
    expect(text).toContain('id IN (');                // the id set itself
    expect(text).toContain('RETURNING');
    expect(text).not.toMatch(/\bdata\b/);             // D10: bytes never selected
  });

  it('throws 409 ATTACHMENT_NOT_CLAIMABLE and emits nothing when the rowcount does not match', async () => {
    dbMocks.txExecuteMock.mockResolvedValue([
      { id: ATT_1, commentId: 'c-1', contentType: 'image/png', byteSize: 12, originalFilename: 'a.png', createdAt: new Date() },
    ]);
    await expect(
      addTicketComment('t-1', { content: 'x', isPublic: true, attachmentIds: [ATT_1, ATT_2] }, actor),
    ).rejects.toMatchObject({ status: 409, code: 'ATTACHMENT_NOT_CLAIMABLE' });
    // Post-commit side effects must not have run for a rolled-back comment.
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('returns claimed attachment META only (no storageKey, sha256 or data)', async () => {
    dbMocks.txExecuteMock.mockResolvedValue([
      { id: ATT_1, commentId: 'c-1', contentType: 'image/png', byteSize: 12, originalFilename: 'a.png', createdAt: new Date('2026-08-30T00:00:00Z') },
    ]);
    const result = await addTicketComment('t-1', { content: '', isPublic: true, attachmentIds: [ATT_1] }, actor);
    expect(result.attachments).toHaveLength(1);
    const keys = Object.keys(result.attachments[0]!);
    expect(keys.sort()).toEqual(['byteSize', 'commentId', 'contentType', 'createdAt', 'id', 'originalFilename']);
  });

  it('still stamps firstResponseAt on the first public comment, now inside the transaction', async () => {
    const result = await addTicketComment('t-1', { content: 'On it', isPublic: true }, actor);
    expect(result.firstResponseStamped).toBe(true);
    expect(setMock.mock.calls[0]![0].firstResponseAt).toBeInstanceOf(Date);
  });
});

describe('linkAlertToTicket', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('refuses to link an alert from a different org — 400', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open' }])
      .mockResolvedValueOnce([{ id: 'a-1', orgId: 'o-OTHER', title: 'CPU high' }]);
    const err = await linkAlertToTicket('t-1', 'a-1', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/same organization/i);
  });

  it('links and writes a system feed entry', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open' }])
      .mockResolvedValueOnce([{ id: 'a-1', orgId: 'o-1', title: 'CPU high' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'link-1' }]);
    const link = await linkAlertToTicket('t-1', 'a-1', actor);
    expect(link).toBeDefined();
  });

  it('throws 409 when the link already exists and inserts no feed entry', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open' }])
      .mockResolvedValueOnce([{ id: 'a-1', orgId: 'o-1', title: 'CPU high' }]);
    // onConflictDoNothing() returned empty array → already linked
    dbMocks.insertReturning.mockResolvedValue([]);

    const err = await linkAlertToTicket('t-1', 'a-1', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(err.message).toMatch(/already linked/i);
    // Only one insert call (the link insert) — no comment insert
    expect(valuesMock).toHaveBeenCalledTimes(1);
  });
});

describe('unlinkAlertFromTicket', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('throws 404 when the link does not exist and writes no feed entry', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open' }]);
    // delete returns empty array → link not found
    dbMocks.insertReturning.mockResolvedValue([]);

    const err = await unlinkAlertFromTicket('t-1', 'a-1', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
    expect(err.message).toMatch(/link not found/i);
    // No comment inserted
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('unlinks successfully and writes a system feed entry', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open' }]);
    // delete returns a row → success
    dbMocks.insertReturning.mockResolvedValueOnce([{ id: 'link-1' }]).mockResolvedValue([{ id: 'c-1' }]);

    const result = await unlinkAlertFromTicket('t-1', 'a-1', actor);
    expect(result).toMatchObject({ ticketId: 't-1', alertId: 'a-1' });
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ commentType: 'system', content: 'Unlinked alert' }));
  });
});

describe('changeTicketStatus — additional lifecycle cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('reopen: resolved ticket → open clears resolvedAt, closedAt, closedBy, and pendingReason', async () => {
    const resolvedDate = new Date('2026-01-10T12:00:00Z');
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1',
      status: 'resolved',
      resolvedAt: resolvedDate,
      closedAt: resolvedDate,
      closedBy: 'u-9',
      pendingReason: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({
      status: 'open',
      resolvedAt: null,
      closedAt: null,
      closedBy: null,
      pendingReason: null
    });
  });

  // #6689: the inbound-email pipeline reopens a resolved ticket through this
  // path with a synthetic system actor. Its userId is not a users(id) row, so
  // every FK'd column (ticket_comments.user_id, tickets.closed_by) and the
  // event's actorUserId must carry null — while the outbox event, the reopen
  // stamps, and the SLA ledger behave exactly as for a technician reopen.
  it('reopen by a system actor: nulls the users FK, still writes the outbox event, leaves the SLA ledger alone', async () => {
    const systemActor = { kind: 'system' as const, source: 'inbound_email' as const, name: 'Inbound Email' };
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1',
      status: 'resolved',
      resolvedAt: new Date('2026-01-10T12:00:00Z'),
      slaPausedAt: null,
      slaPausedMinutes: 17,
      pendingReason: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, systemActor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({ status: 'open', resolvedAt: null, closedAt: null, closedBy: null });
    // Not paused before or after: the pause ledger is not touched.
    expect(updatePayload).not.toHaveProperty('slaPausedAt');
    expect(updatePayload).not.toHaveProperty('slaPausedMinutes');

    // call 0 = status-change feed row, call 1 = outbox row.
    expect(valuesMock).toHaveBeenCalledTimes(2);
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      commentType: 'status_change', oldValue: 'resolved', newValue: 'open',
      userId: null, authorName: 'Inbound Email'
    });
    expect(valuesMock.mock.calls[1]![0]).toMatchObject({
      orgId: 'o-1', ticketId: 't-1', eventType: 'ticket.status_changed',
      payload: { from: 'resolved', to: 'open' }
    });
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.status_changed',
      actorUserId: null,
      payload: { from: 'resolved', to: 'open' }
    }));
  });

  it('close by a system actor: closedBy is null, never the synthetic id', async () => {
    const systemActor = { kind: 'system' as const, source: 'inbound_email' as const, name: 'System' };
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'resolved',
      resolvedAt: new Date('2026-01-10T12:00:00Z'), closedAt: null, closedBy: null, pendingReason: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'closed' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'closed' }, {}, systemActor);

    expect(setMock.mock.calls[0]![0].closedBy).toBeNull();
    expect(valuesMock.mock.calls[0]![0].userId).toBeNull();
  });

  it('close an already-resolved ticket: preserves resolvedAt, stamps closedAt/closedBy', async () => {
    const resolvedDate = new Date('2026-01-10T12:00:00Z');
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1',
      status: 'resolved',
      resolvedAt: resolvedDate,
      closedAt: null,
      closedBy: null,
      pendingReason: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'closed' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'closed' }, {}, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    // resolvedAt must be the original date, NOT re-stamped
    expect(updatePayload.resolvedAt).toEqual(resolvedDate);
    expect(updatePayload.closedAt).toBeInstanceOf(Date);
    expect(updatePayload.closedBy).toBe(actor.userId);
  });

  it('pending with pendingReason carries it; pending → open clears it', async () => {
    // Step 1: open → pending with reason
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'pending' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'pending' }, { pendingReason: 'waiting on customer' }, actor);

    const pendingPayload = setMock.mock.calls[0]![0];
    expect(pendingPayload).toMatchObject({ status: 'pending', pendingReason: 'waiting on customer' });

    // Step 2: pending → open clears pendingReason
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'pending', resolvedAt: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    const openPayload = setMock.mock.calls[0]![0];
    expect(openPayload).toMatchObject({ status: 'open', pendingReason: null });
  });

  it('firstResponseAt already set + public comment → no update, firstResponseStamped false', async () => {
    // Use addTicketComment directly for this case
    const existingDate = new Date('2026-01-05T08:00:00Z');
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open',
      firstResponseAt: existingDate
    }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-5', isPublic: true }]);

    const result = await (await import('./ticketService')).addTicketComment(
      't-1', { content: 'Another public reply', isPublic: true }, actor
    );

    expect(result.firstResponseStamped).toBe(false);
    // No update() call touching firstResponseAt
    expect(setMock).not.toHaveBeenCalled();
  });
});

describe('assignTicket — additional status cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('assigns on new ticket: set payload includes status open', async () => {
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', assignedTo: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: 'u-2', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await assignTicket('t-1', 'u-2', actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({ assignedTo: 'u-2', status: 'open' });
  });

  it('assigns on open ticket: set payload does NOT include status', async () => {
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', assignedTo: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: 'u-2', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await assignTicket('t-1', 'u-2', actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({ assignedTo: 'u-2' });
    expect(updatePayload).not.toHaveProperty('status');
  });

  // #8367: the implicit new -> open move must reach webhook / Partner API
  // consumers as ticket.status_changed, in the same transaction as
  // ticket.assigned.
  const outboxRows = () =>
    valuesMock.mock.calls
      .map((c) => c[0])
      .filter((v) => v && typeof v.eventType === 'string');

  it('assigns on new ticket: writes ticket.assigned AND ticket.status_changed (new->open) outbox rows (#8367)', async () => {
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', assignedTo: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: 'u-2', status: 'open', statusId: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await assignTicket('t-1', 'u-2', actor);

    const rows = outboxRows();
    expect(rows.map((r) => r.eventType)).toEqual(['ticket.assigned', 'ticket.status_changed']);
    expect(rows[1]).toMatchObject({ orgId: 'o-1', ticketId: 't-1' });
    expect(rows[1].payload).toEqual({ from: 'new', to: 'open', statusId: null });
  });

  it('stamps the open system statusId on the ticket and carries it in the status_changed row (#8367)', async () => {
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', statusId: 's-new', assignedTo: null
    }]);
    configMocks.getSystemStatusId.mockResolvedValueOnce('s-open');
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: 'u-2', status: 'open', statusId: 's-open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await assignTicket('t-1', 'u-2', actor);

    expect(configMocks.getSystemStatusId).toHaveBeenCalledWith('p-1', 'open');
    expect(setMock.mock.calls[0]![0]).toMatchObject({ status: 'open', statusId: 's-open' });
    expect(outboxRows()[1].payload).toEqual({ from: 'new', to: 'open', statusId: 's-open' });
  });

  it('assigns on open ticket: no ticket.status_changed outbox row (#8367)', async () => {
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', assignedTo: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: 'u-2', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await assignTicket('t-1', 'u-2', actor);

    expect(outboxRows().map((r) => r.eventType)).toEqual(['ticket.assigned']);
  });

  it('unassigning a new ticket: no ticket.status_changed outbox row (#8367)', async () => {
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', assignedTo: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: null, status: 'new' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await assignTicket('t-1', null, actor);

    expect(outboxRows().map((r) => r.eventType)).toEqual(['ticket.assigned']);
  });
});

describe('updateTicketFields', () => {
  const BASE_TICKET = {
    id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open',
    subject: 'Printer offline', description: null, categoryId: null,
    priority: 'normal', dueDate: null, deviceId: null, tags: [],
    createdAt: new Date('2026-06-01T09:00:00Z'), // #8973: SLA deadline anchor
  };

  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    // Default: the address resolves to nobody. Tests that care set their own.
    matchContactMock.mockResolvedValue({ kind: 'no-match' });
  });

  it('applies changed fields, writes ONE system feed entry with the humanized field list, emits ticket.updated, audits', async () => {
    dbMocks.selectResult.mockResolvedValue([BASE_TICKET]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, subject: 'New subject', priority: 'high' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    const t = await updateTicketFields('t-1', { subject: 'New subject', priority: 'high' }, actor);
    expect(t).toMatchObject({ subject: 'New subject', priority: 'high' });

    // Update payload contains the changed fields + updatedAt stamp
    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({ subject: 'New subject', priority: 'high' });
    expect(updatePayload.updatedAt).toBeInstanceOf(Date);

    // Exactly TWO values() calls: the feed comment, then the ticket_outbox row.
    expect(valuesMock).toHaveBeenCalledTimes(2);
    const commentPayload = valuesMock.mock.calls[0]![0];
    expect(commentPayload).toMatchObject({
      ticketId: 't-1',
      commentType: 'system',
      isPublic: false,
      authorName: 'Tess Tech',
      content: 'Updated subject, priority'
    });

    // #3828 wave-6-3 task 2: in-transaction ticket_outbox write, id-only payload.
    const outboxPayload = valuesMock.mock.calls[1]![0];
    expect(outboxPayload).toMatchObject({
      orgId: 'o-1',
      ticketId: 't-1',
      eventType: 'ticket.updated'
    });
    // Field NAMES only — never the new values.
    expect(outboxPayload.payload).toEqual({ changed: ['subject', 'priority'] });
    expect(JSON.stringify(outboxPayload)).not.toContain('New subject');

    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.updated',
      ticketId: 't-1',
      orgId: 'o-1',
      partnerId: 'p-1',
      actorUserId: 'u-1',
      payload: { changed: ['subject', 'priority'] }
    }));
    expect(emitTriageFeedbackMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'ticket.priority_changed',
      dedupeKey: 'priority:"normal":"high"',
    }));
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'o-1',
      actorId: 'u-1',
      action: 'ticket.update',
      resourceType: 'ticket',
      resourceId: 't-1',
      result: 'success'
    }));
  });

  it('no-op update (values identical) returns the ticket unchanged without update/feed/event/audit', async () => {
    dbMocks.selectResult.mockResolvedValue([BASE_TICKET]);

    const t = await updateTicketFields('t-1', { subject: 'Printer offline', priority: 'normal' }, actor);
    expect(t).toBe(BASE_TICKET);

    expect(setMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('updateTicketFields persists SLA overrides and labels them in the feed comment', async () => {
    dbMocks.selectResult.mockResolvedValue([BASE_TICKET]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, responseSlaMinutes: 15 }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { responseSlaMinutes: 15 }, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({ responseSlaMinutes: 15 });
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      commentType: 'system',
      content: expect.stringContaining('response SLA')
    }));
  });

  it('rejects a deviceId belonging to a different org with a 400 TicketServiceError and writes nothing', async () => {
    // selects in order: ticket, device (cross-org)
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([{ id: 'd-1', orgId: 'o-OTHER' }]);

    const err = await updateTicketFields('t-1', { deviceId: 'd-1' }, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/same organization/i);
    expect(setMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown deviceId with a 404 TicketServiceError', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([]); // device lookup: no row

    const err = await updateTicketFields('t-1', { deviceId: 'd-missing' }, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
    expect(err.message).toMatch(/device not found/i);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('clearing deviceId (null) skips the device lookup and records the change', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, deviceId: 'd-1' }])
      .mockResolvedValueOnce([{ id: 'd-1', orgId: 'o-1', hostname: 'DESK-OLD', displayName: null }])
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1' }]); // #8972 W0: lockTicketForWrite
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, deviceId: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { deviceId: null }, actor);

    // Ticket lookup + the old device's name for the feed + the row lock; no new-device lookup for null
    expect(dbMocks.selectResult).toHaveBeenCalledTimes(3);
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.updated',
      payload: { changed: ['deviceId'] }
    }));
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ content: 'Updated device (was DESK-OLD, now none)' }));
  });

  it('names the device in the feed entry when linking one to a ticket that has none (#8962)', async () => {
    // selects in order: ticket, device (same org)
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([{ id: 'd-2', orgId: 'o-1', hostname: 'DESK-NEW', displayName: null }]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, deviceId: 'd-2' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { deviceId: 'd-2' }, actor);

    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ content: 'Updated device (now DESK-NEW)' }));
  });

  it('names both devices in the feed entry when replacing a linked device (#8962)', async () => {
    // selects in order: ticket, new device (same org), old device name
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, deviceId: 'd-1' }])
      .mockResolvedValueOnce([{ id: 'd-2', orgId: 'o-1', hostname: 'DESK-NEW', displayName: null }])
      .mockResolvedValueOnce([{ id: 'd-1', orgId: 'o-1', hostname: 'DESK-OLD', displayName: 'Front desk' }]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, deviceId: 'd-2' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { deviceId: 'd-2' }, actor);

    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      content: 'Updated device (was Front desk, now DESK-NEW)',
    }));
  });

  it('throws 404 when the ticket does not exist', async () => {
    dbMocks.selectResult.mockResolvedValue([]);
    const err = await updateTicketFields('t-missing', { subject: 'x' }, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
    expect(err.message).toMatch(/ticket not found/i);
  });

  it('treats equal dueDate (different Date instances) as a no-op but a new dueDate as a change', async () => {
    const due = new Date('2026-07-01T00:00:00Z');
    dbMocks.selectResult.mockResolvedValue([{ ...BASE_TICKET, dueDate: due }]);

    // Same instant, different instance → no-op
    await updateTicketFields('t-1', { dueDate: new Date('2026-07-01T00:00:00Z') }, actor);
    expect(setMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();

    // Different instant → change, humanized as "due date"
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, dueDate: new Date('2026-08-01T00:00:00Z') }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);
    await updateTicketFields('t-1', { dueDate: new Date('2026-08-01T00:00:00Z') }, actor);
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ content: 'Updated due date' }));
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.updated',
      payload: { changed: ['dueDate'] }
    }));
  });

  it('treats deep-equal tags as a no-op', async () => {
    dbMocks.selectResult.mockResolvedValue([{ ...BASE_TICKET, tags: ['vip', 'hardware'] }]);
    await updateTicketFields('t-1', { tags: ['vip', 'hardware'] }, actor);
    expect(setMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('editing the requester to a portal user backfills name/email and records a "requester" change', async () => {
    // selects in order: ticket, portal user
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, submittedBy: null, submitterName: 'Tess Tech', submitterEmail: null }])
      .mockResolvedValueOnce([{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@example.com' }]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, submittedBy: 'pu-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { submittedBy: 'pu-1' }, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({
      submittedBy: 'pu-1',
      submitterName: 'Jane Doe',
      submitterEmail: 'jane@example.com'
    });
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ content: 'Updated requester' }));
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'ticket.updated' }));
  });

  it('editing the requester to a portal user with explicit name/email overrides the backfill', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, submittedBy: null, submitterName: 'Tess Tech', submitterEmail: null }])
      .mockResolvedValueOnce([{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@example.com' }]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, submittedBy: 'pu-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields(
      't-1',
      { submittedBy: 'pu-1', submitterName: 'Front Desk User', submitterEmail: 'frontdesk@example.com' },
      actor
    );

    expect(setMock.mock.calls[0]![0]).toMatchObject({
      submittedBy: 'pu-1',
      submitterName: 'Front Desk User',
      submitterEmail: 'frontdesk@example.com'
    });
  });

  it('records a field change AND a requester change in one update (combined feed/event)', async () => {
    dbMocks.selectResult.mockResolvedValue([{ ...BASE_TICKET, submittedBy: null, submitterName: 'Pat', submitterEmail: null }]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, priority: 'high', submitterName: 'Walk-in' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { priority: 'high', submittedBy: null, submitterName: 'Walk-in', submitterEmail: null }, actor);

    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ content: 'Updated priority, requester' }));
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.updated',
      payload: { changed: ['priority', 'requester'] }
    }));
  });

  it('editing the requester to free text clears the portal link', async () => {
    dbMocks.selectResult.mockResolvedValue([{ ...BASE_TICKET, submittedBy: 'pu-1', submitterName: 'Jane', submitterEmail: 'jane@example.com' }]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, submittedBy: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { submittedBy: null, submitterName: 'Walk-in', submitterEmail: null }, actor);

    // No portal-user lookup needed when clearing — only the ticket select
    // (+ the #8972 W0 lockTicketForWrite read, served by the same default).
    expect(dbMocks.selectResult).toHaveBeenCalledTimes(2);
    expect(setMock.mock.calls[0]![0]).toMatchObject({
      submittedBy: null,
      submitterName: 'Walk-in',
      submitterEmail: null
    });
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ content: 'Updated requester' }));
  });

  // ---- #3258 W03: requester_contact_id coherence on the requester PATCH ----

  it('re-derives requesterContactId from the new portal user on a requester edit', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, submittedBy: null, requesterContactId: 'ct-old' }])
      .mockResolvedValueOnce([{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@example.com', contactId: 'ct-new' }]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, submittedBy: 'pu-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { submittedBy: 'pu-1' }, actor);

    expect(setMock.mock.calls[0]![0]).toMatchObject({ submittedBy: 'pu-1', requesterContactId: 'ct-new' });
  });

  it('clears requesterContactId when the requester is cleared to free text', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { ...BASE_TICKET, submittedBy: 'pu-1', submitterName: 'Jane', submitterEmail: 'jane@example.com', requesterContactId: 'ct-1' },
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, submittedBy: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { submittedBy: null, submitterName: 'Walk-in', submitterEmail: null }, actor);

    expect(setMock.mock.calls[0]![0]).toMatchObject({ submittedBy: null, requesterContactId: null });
  });

  // The old rule here was "any requester edit that is not a portal-user pick
  // clears requesterContactId". That silently unlinked a customer's emailed
  // ticket — it vanished from their portal with no way back — on edits that
  // never touched who the requester IS. The rule is now:
  //
  //   submittedBy: <uuid>  -> the link is the LOGIN's contact_id
  //   submittedBy: null    -> a login that WAS there is gone; its derived link goes too
  //   submitterEmail changed, no login -> re-resolve by (org, lower(email))
  //   submitterName only   -> neither id is touched

  // #5367: naming the CONTACT directly. The three rules above derive the link
  // from a login or an address; an explicit `requesterContactId` states it, and
  // wins — the same precedence createTicket gives a named contact.
  it('sets the requester contact named explicitly and backfills the name/email snapshot', async () => {
    // selects in order: ticket, contact
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, submittedBy: null, submitterName: 'Tess Tech', submitterEmail: null, requesterContactId: null }])
      .mockResolvedValueOnce([{ id: 'ct-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@acme.test' }]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, requesterContactId: 'ct-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { requesterContactId: 'ct-1' }, actor);

    expect(setMock.mock.calls[0]![0]).toMatchObject({
      requesterContactId: 'ct-1',
      submitterName: 'Jane Doe',
      submitterEmail: 'jane@acme.test',
    });
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ content: 'Updated requester' }));
  });

  it('rejects a requesterContactId from another org and writes nothing', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, requesterContactId: null }])
      .mockResolvedValueOnce([{ id: 'ct-x', orgId: 'o-OTHER', name: 'Intruder', email: 'x@evil.test' }]);

    const err = await updateTicketFields('t-1', { requesterContactId: 'ct-x' }, actor).catch((e) => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.code).toBe('REQUESTER_CONTACT_WRONG_ORG');
    expect(setMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('clears the contact link on requesterContactId: null without touching the snapshot', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { ...BASE_TICKET, submittedBy: null, submitterName: 'Jane Doe', submitterEmail: 'jane@acme.test', requesterContactId: 'ct-1' },
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, requesterContactId: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { requesterContactId: null }, actor);

    const payload = setMock.mock.calls[0]![0];
    expect(payload).toMatchObject({ requesterContactId: null });
    expect(payload).not.toHaveProperty('submitterName');
    expect(payload).not.toHaveProperty('submitterEmail');
  });

  it('keeps the login-derived name/email when a contact is named alongside a portal user', async () => {
    // selects in order: ticket, portal user, contact
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, submittedBy: null, submitterName: null, submitterEmail: null, requesterContactId: null }])
      .mockResolvedValueOnce([{ id: 'pu-1', orgId: 'o-1', name: 'Login Name', email: 'login@acme.test', contactId: 'ct-login' }])
      .mockResolvedValueOnce([{ id: 'ct-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@acme.test' }]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, requesterContactId: 'ct-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { submittedBy: 'pu-1', requesterContactId: 'ct-1' }, actor);

    expect(setMock.mock.calls[0]![0]).toMatchObject({
      submittedBy: 'pu-1',
      // The explicit contact wins the LINK...
      requesterContactId: 'ct-1',
      // ...but the login still owns the snapshot, exactly as on create.
      submitterName: 'Login Name',
      submitterEmail: 'login@acme.test',
    });
  });

  it('leaves requesterContactId ALONE when only submitterName changes', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { ...BASE_TICKET, submittedBy: null, submitterName: 'Jane', submitterEmail: 'jane@acme.test', requesterContactId: 'ct-1' },
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, submitterName: 'Walk-in' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { submitterName: 'Walk-in' }, actor);

    // Not "set to the same value" — absent from the patch entirely, so a
    // concurrent re-link cannot be clobbered by a display-name correction.
    expect(setMock.mock.calls[0]![0]).not.toHaveProperty('requesterContactId');
    expect(matchContactMock).not.toHaveBeenCalled();
  });

  it('writes NOTHING when the requester editor is saved unchanged on an emailed ticket', async () => {
    // The exact payload apps/web TicketWorkbench posts when a tech opens the
    // requester editor on an emailed ticket and clicks Save without editing:
    // the editor renders as MANUAL_REQUESTER because there is no portal login.
    // Under the old rule this nulled requester_contact_id and the customer's
    // ticket disappeared from their portal.
    dbMocks.selectResult.mockResolvedValue([
      { ...BASE_TICKET, submittedBy: null, submitterName: 'Jane Doe', submitterEmail: 'jane@acme.test', requesterContactId: 'ct-1' },
    ]);

    const result = await updateTicketFields(
      't-1',
      { submittedBy: null, submitterName: 'Jane Doe', submitterEmail: 'jane@acme.test' },
      actor,
    );

    expect(setMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
    expect((result as Record<string, unknown>).requesterContactId).toBe('ct-1');
  });

  it('re-resolves the contact when the requester EMAIL changes on a login-less ticket', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { ...BASE_TICKET, submittedBy: null, submitterName: 'Jane', submitterEmail: 'jane@acme.test', requesterContactId: 'ct-old' },
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);
    matchContactMock.mockResolvedValue({ kind: 'contact', contactId: 'ct-new' });

    await updateTicketFields('t-1', { submitterEmail: 'bob@acme.test' }, actor);

    expect(matchContactMock).toHaveBeenCalledWith(expect.anything(), 'o-1', 'bob@acme.test');
    expect(setMock.mock.calls[0]![0]).toMatchObject({ submitterEmail: 'bob@acme.test', requesterContactId: 'ct-new' });
  });

  it('clears the link when the new requester email resolves to several contacts', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { ...BASE_TICKET, submittedBy: null, submitterName: 'Jane', submitterEmail: 'jane@acme.test', requesterContactId: 'ct-old' },
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);
    matchContactMock.mockResolvedValue({ kind: 'none', reason: 'shared-mailbox' });

    await updateTicketFields('t-1', { submitterEmail: 'support@acme.test' }, actor);

    // Same exactly-one rule inbound uses: no guess, and no stale link left
    // behind pointing at whoever used to hold the old address.
    expect(setMock.mock.calls[0]![0]).toMatchObject({ requesterContactId: null });
  });

  it('does NOT re-resolve when the submitted email is byte-identical to the stored one', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { ...BASE_TICKET, submittedBy: null, submitterName: 'Jane', submitterEmail: 'jane@acme.test', requesterContactId: 'ct-1' },
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { submitterName: 'Jane D.', submitterEmail: 'jane@acme.test' }, actor);

    expect(matchContactMock).not.toHaveBeenCalled();
    expect(setMock.mock.calls[0]![0]).not.toHaveProperty('requesterContactId');
  });

  it('drops the derived link when an existing portal login is cleared', async () => {
    dbMocks.selectResult.mockResolvedValue([
      { ...BASE_TICKET, submittedBy: 'pu-1', submitterName: 'Jane', submitterEmail: 'jane@acme.test', requesterContactId: 'ct-1' },
    ]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    // Email unchanged, so nothing to re-resolve from — the link was DERIVED
    // from the login that is being removed, so it goes with it.
    await updateTicketFields('t-1', { submittedBy: null }, actor);

    expect(setMock.mock.calls[0]![0]).toMatchObject({ submittedBy: null, requesterContactId: null });
    expect(matchContactMock).not.toHaveBeenCalled();
  });

  it('writes the update when ONLY the contact link changes (requester still counts as changed)', async () => {
    // Same portal user, but the ticket carried no contact link yet: the
    // re-derivation is the only difference, and it must still be persisted.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, submittedBy: 'pu-1', submitterName: 'Jane Doe', submitterEmail: 'jane@example.com', requesterContactId: null }])
      .mockResolvedValueOnce([{ id: 'pu-1', orgId: 'o-1', name: 'Jane Doe', email: 'jane@example.com', contactId: 'ct-5' }]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { submittedBy: 'pu-1' }, actor);

    expect(setMock).toHaveBeenCalled();
    expect(setMock.mock.calls[0]![0]).toMatchObject({ requesterContactId: 'ct-5' });
  });

  it('rejects a requester portal user from another org on update and writes nothing', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([{ id: 'pu-x', orgId: 'o-OTHER', name: 'Intruder', email: 'x@evil.com' }]);

    const err = await updateTicketFields('t-1', { submittedBy: 'pu-x' }, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(setMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
  });

  // ---- #3258 W03 review I6: the login -> contact derivation reads IN-CONTEXT ----

  it('derives the contact from the login without opening a system-context connection', async () => {
    // `getPortalUserForValidation` reads through
    // runOutsideDbContext(withSystemDbAccessContext(...)), which opens a SECOND
    // pooled connection — the exact shape assertRequesterContactInOrg's comment
    // explains cannot see rows the caller's still-open transaction has written.
    // The inbound path creates the contact and the ticket in ONE transaction.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])                        // org
      .mockResolvedValueOnce([{ id: 'pu-1', orgId: 'o-1', contactId: 'ct-9' }]);       // login -> contact
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-new', orgId: 'o-1', internalNumber: 'T-1' }]);

    await createTicket(
      { orgId: 'o-1', subject: 'Emailed in', source: 'email', submittedBy: 'pu-1', submitterEmail: 'jane@acme.test' } as never,
      actor,
    );

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ requesterContactId: 'ct-9' });
    expect(ctxMocks.withSystemDbAccessContext).not.toHaveBeenCalled();
    expect(ctxMocks.runOutsideDbContext).not.toHaveBeenCalled();
  });

  it('rejects a derived login that belongs to another org with a TYPED error', async () => {
    // A raw 23503 from the composite FK would surface as a 500 with a Postgres
    // message; the guard turns it into the same 400 shape every other requester
    // tenant check produces.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'pu-x', orgId: 'o-OTHER', contactId: 'ct-x' }]);

    const err = await createTicket(
      { orgId: 'o-1', subject: 'Cross-org', source: 'email', submittedBy: 'pu-x' } as never,
      actor,
    ).catch((e) => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.code).toBe('REQUESTER_CONTACT_WRONG_ORG');
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('no-op when the requester is unchanged', async () => {
    dbMocks.selectResult.mockResolvedValue([{ ...BASE_TICKET, submittedBy: null, submitterName: 'Jane', submitterEmail: 'jane@example.com' }]);
    await updateTicketFields('t-1', { submittedBy: null, submitterName: 'Jane', submitterEmail: 'jane@example.com' }, actor);
    expect(setMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });
});

describe('createTicketFromAlert', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    allocateMock.mockResolvedValue('T-2026-0042');
  });

  it('creates a pre-filled ticket linked created_from', async () => {
    // selects in order: alert, org (inside createTicket), device (inside createTicket),
    // ticket (inside linkAlertToTicket), alert (inside linkAlertToTicket)
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'a-1', orgId: 'o-1', deviceId: 'd-1', title: 'Disk 90%', message: 'C: at 92%', severity: 'high' }])
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'd-1', orgId: 'o-1' }])
      .mockResolvedValueOnce([{ id: 't-9', orgId: 'o-1', partnerId: 'p-1', status: 'new' }])
      .mockResolvedValueOnce([{ id: 'a-1', orgId: 'o-1', title: 'Disk 90%' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-9', orgId: 'o-1', internalNumber: 'T-2026-0042' }]);

    const t = await createTicketFromAlert('a-1', actor);
    expect(t.id).toBe('t-9');
    expect(valuesMock.mock.calls.map((c) => c[0])).toContainEqual(
      expect.objectContaining({ ticketId: 't-9', eventType: 'ticket.created' }),
    );

    // Assert createTicket's insert payload got priority: 'high' for severity: 'high'
    const ticketInsertPayload = valuesMock.mock.calls[0]![0];
    expect(ticketInsertPayload).toMatchObject({ priority: 'high' });
    // #4176 W03: the alert chose the device — a trusted 'alert' link, with no
    // technician confirmation.
    expect(ticketInsertPayload).toMatchObject({
      deviceId: 'd-1', deviceLinkSource: 'alert', deviceLinkConfirmedBy: null, deviceLinkConfirmedAt: null,
    });
  });

  it('404s on a missing alert', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([]);
    await expect(createTicketFromAlert('missing', actor)).rejects.toThrow(/alert not found/i);
  });

  // Consistent with #7920's endpoint display: text copied from an alert shows
  // endpoints as scheme + host, including alerts stored before that change.
  function primeAlertCreate(alert: Record<string, unknown>) {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'a-3', orgId: 'o-1', deviceId: null, severity: 'high', ...alert }])
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 't-11', orgId: 'o-1', partnerId: 'p-1', status: 'new' }])
      .mockResolvedValueOnce([{ id: 'a-3', orgId: 'o-1', title: 'x' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-11', orgId: 'o-1', internalNumber: 'T-2026-0042' }]);
  }

  it('shows endpoint URLs copied from the alert title and message as scheme + host', async () => {
    primeAlertCreate({
      title: 'Check https://status.example.com/hook?token=abc failed',
      message: 'Monitor API is offline. Target: https://u:pw@api.example.com:8443/v1/health?key=k1. Status: offline.'
    });

    await createTicketFromAlert('a-3', actor);

    const payload = valuesMock.mock.calls[0]![0];
    expect(payload.subject).toBe('Check https://status.example.com failed');
    expect(payload.description).toBe('Monitor API is offline. Target: https://api.example.com:8443. Status: offline.');
  });

  it('reduces a scheme-less network-monitor target in a stored alert message to its host', async () => {
    primeAlertCreate({
      title: 'API offline',
      message: 'Monitor API is offline. Target: admin:pw@db.example.com/status?k=1. Status: offline.',
      context: { source: 'network_monitor', target: 'admin:pw@db.example.com/status?k=1' }
    });

    await createTicketFromAlert('a-3', actor);

    const payload = valuesMock.mock.calls[0]![0];
    expect(payload.description).toBe('Monitor API is offline. Target: db.example.com. Status: offline.');
  });

  it('keeps a subject and description supplied by the user as typed', async () => {
    primeAlertCreate({ title: 'https://a.example.com/x?t=1', message: 'https://a.example.com/y?t=2' });

    await createTicketFromAlert('a-3', actor, {
      subject: 'See https://kb.example.com/article/42',
      description: 'Runbook: https://kb.example.com/runbooks/api?step=3'
    });

    const payload = valuesMock.mock.calls[0]![0];
    expect(payload.subject).toBe('See https://kb.example.com/article/42');
    expect(payload.description).toBe('Runbook: https://kb.example.com/runbooks/api?step=3');
  });

  it('link failure after create → rejects with plain Error (not TicketServiceError), making create+link atomic', async () => {
    // Selects: alert, org (createTicket), ticket (linkAlertToTicket), alert (linkAlertToTicket)
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'a-2', orgId: 'o-1', deviceId: null, title: 'CPU high', message: null, severity: 'critical' }])
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 't-10', orgId: 'o-1', partnerId: 'p-1', status: 'new', internalNumber: 'T-2026-0042' }])
      .mockResolvedValueOnce([{ id: 'a-2', orgId: 'o-2', title: 'CPU high' }]); // different org → link throws 400
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-10', orgId: 'o-1', internalNumber: 'T-2026-0042' }]);

    const err = await createTicketFromAlert('a-2', actor).catch(e => e);
    // Must NOT be TicketServiceError — must be a plain Error so it bubbles past
    // the route's handleServiceError catch and triggers a transaction rollback.
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TicketServiceError);
    expect(err.message).toMatch(/created but alert link failed/i);
  });
});

describe('category tenant validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    allocateMock.mockResolvedValue('T-2026-0042');
  });

  it('createTicket rejects a category from another partner with 400', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])        // org
      .mockResolvedValueOnce([{ id: 'cat-1', partnerId: 'p-OTHER' }]); // category

    const err = await createTicket(
      { orgId: 'o-1', subject: 'x', source: 'manual', categoryId: 'cat-1' }, actor
    ).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(allocateMock).not.toHaveBeenCalled();
  });

  it('createTicket rejects a nonexistent category with 404', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]) // org
      .mockResolvedValueOnce([]);                                // category missing

    const err = await createTicket(
      { orgId: 'o-1', subject: 'x', source: 'manual', categoryId: 'cat-ghost' }, actor
    ).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
  });

  it('createTicket accepts a same-partner category', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])    // org
      .mockResolvedValueOnce([{ id: 'cat-1', partnerId: 'p-1' }]); // category
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-3', orgId: 'o-1', internalNumber: 'T-2026-0044', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'x', source: 'manual', categoryId: 'cat-1' }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ categoryId: 'cat-1' });
  });

  it('updateTicketFields rejects a cross-partner category with 400', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', categoryId: null, subject: 'Printer' }]) // ticket
      .mockResolvedValueOnce([{ id: 'cat-1', partnerId: 'p-OTHER' }]);                                              // category

    const err = await updateTicketFields('t-1', { categoryId: 'cat-1' }, actor).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('updateTicketFields allows clearing the category (null) without a lookup', async () => {
    dbMocks.selectResult
      // priority is NOT NULL on real rows; the #6691 SLA restamp reads it.
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', categoryId: 'cat-1', priority: 'normal', subject: 'Printer' }]) // ticket only
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1' }]) // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', categoryId: 'cat-1', priority: 'normal', subject: 'Printer' }]); // re-read under the lock (a category change can restamp SLA)
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', categoryId: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]); // system feed comment insert

    const t = await updateTicketFields('t-1', { categoryId: null }, actor);
    expect(t?.categoryId).toBeNull();
    expect(dbMocks.selectResult).toHaveBeenCalledTimes(3); // ticket + row lock + locked re-read; no category lookup
  });
});

describe('assignee tenant validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    allocateMock.mockResolvedValue('T-2026-0042');
  });

  it('createTicket rejects an assignee from another partner with 400', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])      // org
      .mockResolvedValueOnce([{ id: 'u-evil', partnerId: 'p-OTHER' }]); // assignee

    const err = await createTicket(
      { orgId: 'o-1', subject: 'x', source: 'manual', assigneeId: 'u-evil' }, actor
    ).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(allocateMock).not.toHaveBeenCalled(); // rejected before burning a counter value
  });

  it('createTicket rejects a nonexistent assignee with 404', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]) // org
      .mockResolvedValueOnce([]);                                // assignee missing

    const err = await createTicket(
      { orgId: 'o-1', subject: 'x', source: 'manual', assigneeId: 'u-ghost' }, actor
    ).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
  });

  it('createTicket accepts a same-partner assignee', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])  // org
      .mockResolvedValueOnce([{ id: 'u-99', partnerId: 'p-1' }]); // assignee
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-2', orgId: 'o-1', internalNumber: 'T-2026-0043', status: 'open' }]);

    await createTicket({ orgId: 'o-1', subject: 'Test', source: 'manual', assigneeId: 'u-99' }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ status: 'open', assignedTo: 'u-99' });
  });

  it('assignTicket rejects an assignee from another partner with 400', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', assignedTo: null }]) // ticket
      .mockResolvedValueOnce([{ id: 'u-evil', partnerId: 'p-OTHER' }]);                                        // assignee

    const err = await assignTicket('t-1', 'u-evil', actor).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('assignTicket resolves partner via the org when ticket.partnerId is null (legacy row)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: null, status: 'new', assignedTo: null }]) // ticket
      .mockResolvedValueOnce([{ partnerId: 'p-1' }])                                                          // org fallback
      .mockResolvedValueOnce([{ id: 'u-2', partnerId: 'p-1' }]);                                              // assignee
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: 'u-2', status: 'open' }]);

    const t = await assignTicket('t-1', 'u-2', actor);
    expect(t?.assignedTo).toBe('u-2');
  });

  it('assignTicket skips validation when unassigning (null assignee)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', assignedTo: 'u-2' }]) // ticket only
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1' }]); // #8972 W0: lockTicketForWrite
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: null }]);

    const t = await assignTicket('t-1', null, actor);
    expect(t?.assignedTo).toBeNull();
    expect(dbMocks.selectResult).toHaveBeenCalledTimes(2); // ticket + row lock; no user lookup
  });

  it('assignTicket fails closed (500, not a blame-the-input 400) when the ticket partner is unresolvable', async () => {
    // Legacy ticket with null partnerId whose org row is also missing — broken
    // data. The guard must not report this as a cross-partner assignee problem.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-gone', partnerId: null, status: 'new', assignedTo: null }]) // ticket
      .mockResolvedValueOnce([])                                  // org fallback: missing
      .mockResolvedValueOnce([{ id: 'u-2', partnerId: 'p-1' }]); // assignee exists

    const err = await assignTicket('t-1', 'u-2', actor).catch(e => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(500);
    expect(err.code).toBe('TICKET_PARTNER_UNRESOLVABLE');
    expect(setMock).not.toHaveBeenCalled();
  });
});

describe('changeTicketStatus — SLA pause/resume (D4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sets slaPausedAt when entering pending', async () => {
    const now = new Date('2026-06-11T10:00:00Z');
    vi.setSystemTime(now);

    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1',
      status: 'open',
      slaPausedAt: null,
      slaPausedMinutes: 0
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'pending' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'pending' }, {}, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.slaPausedAt).toBeInstanceOf(Date);
  });

  it('folds paused time into slaPausedMinutes when leaving on_hold', async () => {
    const now = new Date('2026-06-11T10:30:00Z');
    vi.setSystemTime(now);
    const pausedAt = new Date('2026-06-11T10:00:00Z'); // 30 minutes ago

    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1',
      status: 'on_hold',
      slaPausedAt: pausedAt,
      slaPausedMinutes: 10
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.slaPausedAt).toBeNull();
    expect(updatePayload.slaPausedMinutes).toBe(40); // 10 existing + 30 elapsed
  });

  it('folds pause on resolve directly from pending', async () => {
    const now = new Date('2026-06-11T10:05:00Z');
    vi.setSystemTime(now);
    const pausedAt = new Date('2026-06-11T10:00:00Z'); // 5 minutes ago

    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1',
      status: 'pending',
      slaPausedAt: pausedAt,
      slaPausedMinutes: 0,
      resolvedAt: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'resolved' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Fixed it' }, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.slaPausedAt).toBeNull();
    expect(updatePayload.slaPausedMinutes).toBe(5); // 0 existing + 5 elapsed
  });

  it('does not touch pause fields for open -> resolved', async () => {
    const now = new Date('2026-06-11T10:00:00Z');
    vi.setSystemTime(now);

    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1',
      status: 'open',
      slaPausedAt: null,
      slaPausedMinutes: 0,
      resolvedAt: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'resolved' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Done' }, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).not.toHaveProperty('slaPausedAt');
    expect(updatePayload).not.toHaveProperty('slaPausedMinutes');
  });

  it('leaving pending with slaPausedAt: null (anomalous legacy row) clears slaPausedAt and does not set slaPausedMinutes', async () => {
    const now = new Date('2026-06-11T10:00:00Z');
    vi.setSystemTime(now);

    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1',
      status: 'pending',
      slaPausedAt: null,
      slaPausedMinutes: 10,
      resolvedAt: null
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.slaPausedAt).toBeNull();
    expect(updatePayload).not.toHaveProperty('slaPausedMinutes');
  });

  it('pending -> on_hold touches neither pause field', async () => {
    const now = new Date('2026-06-11T11:00:00Z');
    vi.setSystemTime(now);
    const pausedAt = new Date('2026-06-11T10:00:00Z'); // 60 minutes ago

    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1',
      status: 'pending',
      slaPausedAt: pausedAt,
      slaPausedMinutes: 5
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'on_hold' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'on_hold' }, {}, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).not.toHaveProperty('slaPausedAt');
    expect(updatePayload).not.toHaveProperty('slaPausedMinutes');
  });

  it('floor boundary: 90 seconds paused yields slaPausedMinutes: 1 (floor of 1.5)', async () => {
    const now = new Date('2026-06-11T10:01:30Z');
    vi.setSystemTime(now);
    const pausedAt = new Date('2026-06-11T10:00:00Z'); // 90 seconds ago

    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1',
      status: 'on_hold',
      slaPausedAt: pausedAt,
      slaPausedMinutes: 0
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.slaPausedAt).toBeNull();
    expect(updatePayload.slaPausedMinutes).toBe(1); // floor(1.5) = 1
  });
});

// Finding #9: these mutations previously emitted only a BullMQ event and left no
// tamper-evident audit_logs row. Each must now write an audit row mirroring the
// createTicket/changeTicketStatus/updateTicketFields reference pattern.
describe('Finding #9 — audit-log coverage for mutating ticket actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('assignTicket writes a ticket.assign audit row with previous/new assignee', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', assignedTo: 'u-old' }]) // ticket
      .mockResolvedValueOnce([{ id: 'u-2', partnerId: 'p-1' }]);                                                   // assignee
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', assignedTo: 'u-2', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await assignTicket('t-1', 'u-2', actor);

    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'o-1',
      actorId: 'u-1',
      action: 'ticket.assign',
      resourceType: 'ticket',
      resourceId: 't-1',
      details: { from: 'u-old', to: 'u-2' },
      result: 'success'
    }));
  });

  it('addTicketComment writes a ticket.comment audit row with commentId + isInternal (no body)', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: new Date() }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-9', isPublic: false }]);

    await addTicketComment('t-1', { content: 'secret internal note', isPublic: false }, actor);

    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'o-1',
      actorId: 'u-1',
      action: 'ticket.comment',
      resourceType: 'ticket',
      resourceId: 't-1',
      details: { commentId: 'c-9', isInternal: true },
      result: 'success'
    }));
    // The comment body must never be dumped into the audit details.
    const auditArg = auditMock.mock.calls[0]![0];
    expect(JSON.stringify(auditArg)).not.toContain('secret internal note');
  });

  it('linkAlertToTicket writes a ticket.alert_link audit row with the alertId', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open' }])
      .mockResolvedValueOnce([{ id: 'a-1', orgId: 'o-1', title: 'CPU high' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'link-1' }]);

    await linkAlertToTicket('t-1', 'a-1', actor);

    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'o-1',
      actorId: 'u-1',
      action: 'ticket.alert_link',
      resourceType: 'ticket',
      resourceId: 't-1',
      details: { alertId: 'a-1' },
      result: 'success'
    }));
  });

  it('unlinkAlertFromTicket writes a ticket.alert_unlink audit row with the alertId', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValueOnce([{ id: 'link-1' }]).mockResolvedValue([{ id: 'c-1' }]);

    await unlinkAlertFromTicket('t-1', 'a-1', actor);

    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'o-1',
      actorId: 'u-1',
      action: 'ticket.alert_unlink',
      resourceType: 'ticket',
      resourceId: 't-1',
      details: { alertId: 'a-1' },
      result: 'success'
    }));
  });

  it('does NOT audit when the mutation fails (e.g. concurrent assign conflict)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', assignedTo: null }])
      .mockResolvedValueOnce([{ id: 'u-2', partnerId: 'p-1' }]);
    dbMocks.updateReturning.mockResolvedValue([]); // concurrent modification → throws before audit

    await assignTicket('t-1', 'u-2', actor).catch(() => {});
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe('changeTicketStatus — statusId path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('(a) statusId with custom row mapped to pending → stamps both status:pending AND statusId; feed comment has correct values', async () => {
    const STATUS_UUID = 'aaaaaaaa-1111-4222-8333-444455556666';
    dbMocks.selectResult.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: 'old-status-uuid',
      resolvedAt: null, slaPausedAt: null, slaPausedMinutes: 0
    }]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: STATUS_UUID, partnerId: 'p-1', coreStatus: 'pending', name: 'Waiting on vendor',
      isActive: true, isSystem: false
    });
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'pending', statusId: STATUS_UUID }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { statusId: STATUS_UUID }, {}, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({ status: 'pending', statusId: STATUS_UUID });

    const commentPayload = valuesMock.mock.calls[0]![0];
    expect(commentPayload).toMatchObject({
      commentType: 'status_change',
      oldValue: 'open',
      newValue: 'pending',
      content: 'Waiting on vendor'
    });
  });

  it('(b) statusId from another partner → TicketServiceError STATUS_NOT_FOUND 404', async () => {
    const STATUS_UUID = 'aaaaaaaa-1111-4222-8333-444455556666';
    dbMocks.selectResult.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: null
    }]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: STATUS_UUID, partnerId: 'p-OTHER', coreStatus: 'pending', name: 'Other partner status',
      isActive: true, isSystem: false
    });

    const err = await changeTicketStatus('t-1', { statusId: STATUS_UUID }, {}, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.code).toBe('STATUS_NOT_FOUND');
    expect(err.status).toBe(404);
  });

  it('(c) isActive:false row → TicketServiceError STATUS_INACTIVE 400', async () => {
    const STATUS_UUID = 'aaaaaaaa-1111-4222-8333-444455556666';
    dbMocks.selectResult.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: null
    }]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: STATUS_UUID, partnerId: 'p-1', coreStatus: 'pending', name: 'Deactivated',
      isActive: false, isSystem: false
    });

    const err = await changeTicketStatus('t-1', { statusId: STATUS_UUID }, {}, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.code).toBe('STATUS_INACTIVE');
    expect(err.status).toBe(400);
  });

  it('(d) legacy {status:open} path still works AND stamps statusId from getSystemStatusId', async () => {
    const SYS_STATUS_ID = 'sys-status-uuid';
    dbMocks.selectResult.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', statusId: null,
      resolvedAt: null, slaPausedAt: null, slaPausedMinutes: 0
    }]);
    configMocks.getSystemStatusId.mockResolvedValueOnce(SYS_STATUS_ID);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open', statusId: SYS_STATUS_ID }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload).toMatchObject({ status: 'open', statusId: SYS_STATUS_ID });
  });

  it('(e) invalid transition via statusId (closed→pending) → 409 INVALID_TRANSITION', async () => {
    const STATUS_UUID = 'aaaaaaaa-1111-4222-8333-444455556666';
    dbMocks.selectResult.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'closed', statusId: null
    }]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: STATUS_UUID, partnerId: 'p-1', coreStatus: 'pending', name: 'Pending',
      isActive: true, isSystem: true
    });

    const err = await changeTicketStatus('t-1', { statusId: STATUS_UUID }, {}, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.code).toBe('INVALID_TRANSITION');
    expect(err.status).toBe(409);
  });

  it('(f) statusId resolving to coreStatus=resolved but no resolutionNote → 400', async () => {
    const STATUS_UUID = 'aaaaaaaa-1111-4222-8333-444455556666';
    dbMocks.selectResult.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: null
    }]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: STATUS_UUID, partnerId: 'p-1', coreStatus: 'resolved', name: 'Resolved',
      isActive: true, isSystem: true
    });

    const err = await changeTicketStatus('t-1', { statusId: STATUS_UUID }, {}, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/resolution note/i);
  });

  it('(g) no-op: same statusId AND same core → return ticket unchanged', async () => {
    const STATUS_UUID = 'aaaaaaaa-1111-4222-8333-444455556666';
    const ticket = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: STATUS_UUID };
    dbMocks.selectResult.mockResolvedValueOnce([ticket]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: STATUS_UUID, partnerId: 'p-1', coreStatus: 'open', name: 'Open',
      isActive: true, isSystem: true
    });

    const result = await changeTicketStatus('t-1', { statusId: STATUS_UUID }, {}, actor);
    expect(result).toBe(ticket);
    expect(setMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('(h) fast path: same core status, different statusId → updates DB + feed but does NOT emit ticket.status_changed', async () => {
    const OLD_STATUS_UUID = 'old-status-uuid-1111-2222-3333-4444';
    const NEW_STATUS_UUID = 'new-status-uuid-5555-6666-7777-8888';
    dbMocks.selectResult.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: OLD_STATUS_UUID,
      resolvedAt: null, slaPausedAt: null, slaPausedMinutes: 0
    }]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: NEW_STATUS_UUID, partnerId: 'p-1', coreStatus: 'open', name: 'In Progress',
      isActive: true, isSystem: false
    });
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open', statusId: NEW_STATUS_UUID }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { statusId: NEW_STATUS_UUID }, {}, actor);

    // DB update and feed comment must still happen
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ statusId: NEW_STATUS_UUID }));
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ commentType: 'status_change' }));

    // WHERE clause must include 3 conditions: id, status, AND statusId CAS
    expect(whereMock).toHaveBeenCalledTimes(1);
    const whereArg = whereMock.mock.calls[0]![0];
    // drizzle-orm `and(...)` with 3 args produces an object whose `.conditions` array has length 3
    expect(whereArg).toBeDefined();
    if (whereArg && 'conditions' in whereArg) {
      expect((whereArg as { conditions: unknown[] }).conditions).toHaveLength(3);
    }

    // But no status_changed event — core status is identical (both 'open')
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('(i) fast path CAS: concurrent label swap → 409 CONCURRENT_MODIFICATION', async () => {
    const OLD_STATUS_UUID = 'old-status-uuid-1111-2222-3333-4444';
    const NEW_STATUS_UUID = 'new-status-uuid-5555-6666-7777-8888';
    dbMocks.selectResult.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: OLD_STATUS_UUID,
      resolvedAt: null, slaPausedAt: null, slaPausedMinutes: 0
    }]);
    configMocks.getTicketStatusById.mockResolvedValueOnce({
      id: NEW_STATUS_UUID, partnerId: 'p-1', coreStatus: 'open', name: 'In Progress',
      isActive: true, isSystem: false
    });
    // Simulate concurrent update — another request already swapped the label
    dbMocks.updateReturning.mockResolvedValue([]);

    const err = await changeTicketStatus('t-1', { statusId: NEW_STATUS_UUID }, {}, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(err.code).toBe('CONCURRENT_MODIFICATION');
    expect(err.message).toMatch(/concurrently/i);
    // No comment insert, no event
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('both status + statusId → 400 INVALID_INPUT', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: null
    }]);

    const err = await changeTicketStatus('t-1', { status: 'pending', statusId: 'some-uuid' }, {}, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.status).toBe(400);
  });

  it('neither status nor statusId → 400 INVALID_INPUT', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', statusId: null
    }]);

    const err = await changeTicketStatus('t-1', {}, {}, actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.status).toBe(400);
  });
});

// Base comment and ticket fixture shared by comment-mutation tests.
const BASE_COMMENT = {
  id: 'c1', ticketId: 't1', userId: 'tech-1', portalUserId: null,
  commentType: 'comment', content: 'old', deletedAt: null,
  isPublic: true, authorType: 'staff', createdAt: new Date('2026-01-01T10:00:00Z'),
  editedAt: null, authorName: 'Tech'
};
const BASE_TICKET = { id: 't1', orgId: 'o1', partnerId: 'p1', status: 'open' };

describe('SYSTEM_COMMENT_TYPES', () => {
  it('contains the four expected type strings', () => {
    expect(SYSTEM_COMMENT_TYPES).toContain('status_change');
    expect(SYSTEM_COMMENT_TYPES).toContain('assignment');
    expect(SYSTEM_COMMENT_TYPES).toContain('time_entry');
    expect(SYSTEM_COMMENT_TYPES).toContain('system');
    expect(SYSTEM_COMMENT_TYPES.size).toBe(4);
  });
});

describe('editTicketComment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('lets the author edit their own comment and stamps editedAt + audit with previousContent', async () => {
    const updatedRow = { ...BASE_COMMENT, content: 'new', editedAt: new Date() };
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])  // loadCommentWithTicket: comment lookup
      .mockResolvedValueOnce([BASE_TICKET])  // loadCommentWithTicket: getTicketOrThrow
      .mockResolvedValueOnce([BASE_TICKET])   // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([BASE_COMMENT]); // #8972 W0: the comment, FOR UPDATE
    dbMocks.txUpdateReturning.mockResolvedValue([updatedRow]);

    const result = await editTicketComment('c1', { content: 'new' }, { kind: 'user' as const, userId: 'tech-1', name: 'Tech' }, { canManageAny: false });

    expect(result.content).toBe('new');
    expect(result.editedAt).toBeInstanceOf(Date);

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.content).toBe('new');
    expect(updatePayload.editedAt).toBeInstanceOf(Date);

    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.comment.edit',
      details: expect.objectContaining({ commentId: 'c1', previousContent: 'old' }),
      result: 'success'
    }));

    // Fix 1: edit must NOT emit a ticket event — doing so re-triggers "new reply"
    // emails to the portal requester. Regression guard: if emitMock is called here
    // the spurious customer notification bug has returned.
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('rejects a non-author without canManageAny (403)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET]);

    const err = await editTicketComment('c1', { content: 'x' }, { kind: 'user' as const, userId: 'other-tech' }, { canManageAny: false }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(403);
  });

  it('allows a non-author WITH canManageAny', async () => {
    const updatedRow = { ...BASE_COMMENT, content: 'x', editedAt: new Date() };
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([BASE_TICKET])   // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([BASE_COMMENT]); // #8972 W0: the comment, FOR UPDATE
    dbMocks.txUpdateReturning.mockResolvedValue([updatedRow]);

    const result = await editTicketComment('c1', { content: 'x' }, { kind: 'user' as const, userId: 'admin' }, { canManageAny: true });
    expect(result.content).toBe('x');
  });

  it('throws 404 when expectedTicketId is provided but does not match the comment ticketId', async () => {
    // Comment belongs to ticket 't1'; caller supplies a different URL ticket id.
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])  // loadCommentWithTicket: comment lookup (ticketId='t1')
      .mockResolvedValueOnce([BASE_TICKET]);  // loadCommentWithTicket: getTicketOrThrow

    const err = await editTicketComment('c1', { content: 'x' }, { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: true, expectedTicketId: 'other-ticket-id' }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
    // Must not reveal the comment exists or write any audit/event
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('passes through when expectedTicketId is omitted (backward-compat)', async () => {
    const updatedRow = { ...BASE_COMMENT, content: 'compat', editedAt: new Date() };
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([BASE_TICKET])   // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([BASE_COMMENT]); // #8972 W0: the comment, FOR UPDATE
    dbMocks.txUpdateReturning.mockResolvedValue([updatedRow]);

    // No expectedTicketId in opts — must still succeed
    const result = await editTicketComment('c1', { content: 'compat' }, { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: false });
    expect(result.content).toBe('compat');
  });

  it('rejects editing a system-type comment (409 SYSTEM_COMMENT_READ_ONLY)', async () => {
    const sysComment = { ...BASE_COMMENT, id: 'c-sys', commentType: 'system' };
    dbMocks.selectResult
      .mockResolvedValueOnce([sysComment])
      .mockResolvedValueOnce([BASE_TICKET]);

    const err = await editTicketComment('c-sys', { content: 'x' }, { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: true }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(err.code).toBe('SYSTEM_COMMENT_READ_ONLY');
  });

  // #9960: the deliverable notes (instructions, awaiting-evidence, auto-evidence)
  // are commentType 'internal' but system-authored — a tickets:manage user must
  // still not be able to rewrite them.
  it('rejects editing a system-authored internal note even with canManageAny (409)', async () => {
    const sysNote = { ...BASE_COMMENT, id: 'c-note', userId: null, commentType: 'internal', authorType: 'system', authorName: 'Breeze', originPrincipalKind: 'system', isPublic: false };
    dbMocks.selectResult
      .mockResolvedValueOnce([sysNote])
      .mockResolvedValueOnce([BASE_TICKET]);

    const err = await editTicketComment('c-note', { content: 'x' }, { kind: 'user' as const, userId: 'admin' }, { canManageAny: true }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(err.code).toBe('SYSTEM_COMMENT_READ_ONLY');
    expect(setMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  // Each marker alone must be enough — dropping any clause of
  // isSystemAuthoredComment fails one of these.
  it.each([
    ['originPrincipalKind', { authorType: 'internal', originPrincipalKind: 'system' }],
    ['authorType', { authorType: 'system', originPrincipalKind: null }],
  ])('rejects editing a note whose only system marker is %s (409)', async (_marker, markers) => {
    const sysNote = { ...BASE_COMMENT, id: 'c-note', userId: null, commentType: 'internal', ...markers };
    dbMocks.selectResult
      .mockResolvedValueOnce([sysNote])
      .mockResolvedValueOnce([BASE_TICKET]);

    const err = await editTicketComment('c-note', { content: 'x' }, { kind: 'user' as const, userId: 'admin' }, { canManageAny: true }).catch(e => e);
    expect(err.status).toBe(409);
    expect(err.code).toBe('SYSTEM_COMMENT_READ_ONLY');
    expect(setMock).not.toHaveBeenCalled();
  });

  it('rejects editing an already-deleted comment (409)', async () => {
    const deletedComment = { ...BASE_COMMENT, id: 'c-del', deletedAt: new Date() };
    dbMocks.selectResult
      .mockResolvedValueOnce([deletedComment])
      .mockResolvedValueOnce([BASE_TICKET]);

    const err = await editTicketComment('c-del', { content: 'x' }, { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: true }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
  });

  it('throws 404 when the comment does not exist', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([]); // no comment found

    const err = await editTicketComment('missing', { content: 'x' }, { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: true }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
  });

  it('rejects all SYSTEM_COMMENT_TYPES (status_change, assignment, time_entry)', async () => {
    for (const type of ['status_change', 'assignment', 'time_entry']) {
      vi.clearAllMocks();
      const typedComment = { ...BASE_COMMENT, commentType: type };
      dbMocks.selectResult
        .mockResolvedValueOnce([typedComment])
        .mockResolvedValueOnce([BASE_TICKET]);

      const err = await editTicketComment('c1', { content: 'x' }, { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: true }).catch(e => e);
      expect(err.status).toBe(409);
    }
  });
});

describe('deleteTicketComment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('soft-deletes (sets deletedAt) and audits with previousContent', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
    // delete path: update returns the soft-deleted row (required by TOCTOU guard)
      .mockResolvedValueOnce([BASE_TICKET])   // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([BASE_COMMENT]); // #8972 W0: the comment, FOR UPDATE
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 'c1' }]);

    const res = await deleteTicketComment('c1', { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: false });

    expect(res.id).toBe('c1');

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.deletedAt).toBeInstanceOf(Date);
    expect(updatePayload).not.toHaveProperty('content'); // only deletedAt stamped

    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.comment.delete',
      details: expect.objectContaining({ commentId: 'c1', previousContent: 'old' }),
      result: 'success'
    }));

    // Fix 1: delete must NOT emit a ticket event — doing so sends a ghost "new
    // reply" email to the portal requester. Regression guard: if emitMock is called
    // here the spurious customer notification bug has returned.
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('rejects a non-author without canManageAny (403)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET]);

    const err = await deleteTicketComment('c1', { kind: 'user' as const, userId: 'other' }, { canManageAny: false }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(403);
  });

  it('allows a non-author WITH canManageAny', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([BASE_TICKET])   // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([BASE_COMMENT]); // #8972 W0: the comment, FOR UPDATE
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 'c1' }]);

    const res = await deleteTicketComment('c1', { kind: 'user' as const, userId: 'admin' }, { canManageAny: true });
    expect(res.id).toBe('c1');
  });

  it('throws 404 when expectedTicketId is provided but does not match the comment ticketId', async () => {
    // Comment belongs to ticket 't1'; caller supplies a different URL ticket id.
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])  // loadCommentWithTicket: comment lookup (ticketId='t1')
      .mockResolvedValueOnce([BASE_TICKET]);  // loadCommentWithTicket: getTicketOrThrow

    const err = await deleteTicketComment('c1', { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: true, expectedTicketId: 'other-ticket-id' }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
    // Must not reveal the comment exists or write any audit/event
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('passes through when expectedTicketId is omitted (backward-compat)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([BASE_TICKET])   // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([BASE_COMMENT]); // #8972 W0: the comment, FOR UPDATE
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 'c1' }]);

    // No expectedTicketId in opts — must still succeed
    const res = await deleteTicketComment('c1', { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: false });
    expect(res.id).toBe('c1');
  });

  it('rejects deleting a system-type comment (409)', async () => {
    const sysComment = { ...BASE_COMMENT, commentType: 'status_change' };
    dbMocks.selectResult
      .mockResolvedValueOnce([sysComment])
      .mockResolvedValueOnce([BASE_TICKET]);

    const err = await deleteTicketComment('c1', { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: true }).catch(e => e);
    expect(err.status).toBe(409);
    expect(err.code).toBe('SYSTEM_COMMENT_READ_ONLY');
  });

  // #9960: the deliverable system note must not be deletable by a tickets:manage user.
  it('rejects deleting a system-authored internal note even with canManageAny (409)', async () => {
    const sysNote = { ...BASE_COMMENT, userId: null, commentType: 'internal', authorType: 'system', authorName: 'Breeze', originPrincipalKind: 'system', isPublic: false };
    dbMocks.selectResult
      .mockResolvedValueOnce([sysNote])
      .mockResolvedValueOnce([BASE_TICKET]);

    const err = await deleteTicketComment('c1', { kind: 'user' as const, userId: 'admin' }, { canManageAny: true }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(err.code).toBe('SYSTEM_COMMENT_READ_ONLY');
    expect(setMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it.each([
    ['originPrincipalKind', { authorType: 'internal', originPrincipalKind: 'system' }],
    ['authorType', { authorType: 'system', originPrincipalKind: null }],
  ])('rejects deleting a note whose only system marker is %s (409)', async (_marker, markers) => {
    const sysNote = { ...BASE_COMMENT, userId: null, commentType: 'internal', ...markers };
    dbMocks.selectResult
      .mockResolvedValueOnce([sysNote])
      .mockResolvedValueOnce([BASE_TICKET]);

    const err = await deleteTicketComment('c1', { kind: 'user' as const, userId: 'admin' }, { canManageAny: true }).catch(e => e);
    expect(err.status).toBe(409);
    expect(err.code).toBe('SYSTEM_COMMENT_READ_ONLY');
    expect(setMock).not.toHaveBeenCalled();
  });

  it('rejects deleting an already-deleted comment (409)', async () => {
    const deletedComment = { ...BASE_COMMENT, deletedAt: new Date() };
    dbMocks.selectResult
      .mockResolvedValueOnce([deletedComment])
      .mockResolvedValueOnce([BASE_TICKET]);

    const err = await deleteTicketComment('c1', { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: true }).catch(e => e);
    expect(err.status).toBe(409);
  });

  it('throws 409 when the soft-delete update races and returns zero rows (TOCTOU)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
    // Simulate concurrent soft-delete: the UPDATE matched nothing.
      .mockResolvedValueOnce([BASE_TICKET])   // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([BASE_COMMENT]); // #8972 W0: the comment, FOR UPDATE
    dbMocks.txUpdateReturning.mockResolvedValue([]);

    const err = await deleteTicketComment('c1', { kind: 'user' as const, userId: 'tech-1' }, { canManageAny: false }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    // Audit and event must NOT have fired.
    expect(auditMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });
});

describe('comment writers re-check on the locked rows (#8972 W0)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    dbMocks.selectResult.mockReset();
    dbMocks.txUpdateReturning.mockReset();
  });

  const author = { kind: 'user' as const, userId: 'tech-1', name: 'Tech' };

  it('edit: a ticket gone by the time it is locked answers 404 "Ticket not found" and writes nothing', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([]); // lockTicketForWrite: not visible any more
    const err = await editTicketComment('c1', { content: 'x' }, author, { canManageAny: false }).catch((e) => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err).toMatchObject({ status: 404, message: 'Ticket not found' });
    expect(setMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('edit: a comment that left the locked ticket is indistinguishable from missing', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([{ ...BASE_COMMENT, ticketId: 't-elsewhere' }]);
    const err = await editTicketComment('c1', { content: 'x' }, author, { canManageAny: false }).catch((e) => e);
    expect(err).toMatchObject({ status: 404, message: 'Comment not found' });
    expect(setMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('edit: previousContent in the audit is the content of the LOCKED row', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([{ ...BASE_COMMENT, content: 'changed meanwhile' }]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ ...BASE_COMMENT, content: 'new' }]);
    await editTicketComment('c1', { content: 'new' }, author, { canManageAny: false });
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      details: expect.objectContaining({ previousContent: 'changed meanwhile' }),
    }));
  });

  it('delete: a comment deleted while waiting for the lock answers 409 and writes nothing', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([{ ...BASE_COMMENT, deletedAt: new Date() }]);
    const err = await deleteTicketComment('c1', author, { canManageAny: false }).catch((e) => e);
    expect(err).toMatchObject({ status: 409, message: 'Comment already deleted' });
    expect(setMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('add: a ticket gone by the time it is locked answers 404 and inserts nothing', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([]); // lockTicketForWrite
    const err = await addTicketComment('t-1', { content: 'hi', isPublic: true }, actor).catch((e) => e);
    expect(err).toMatchObject({ status: 404, message: 'Ticket not found' });
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('add: the first-response decision reads the ticket AFTER the lock', async () => {
    // Lock row, then the full ticket re-read under it: already stamped, so a
    // public reply must not restamp first_response_at.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1' }])
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: new Date('2026-01-01T00:00:00Z') }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true }]);
    const result = await addTicketComment('t-1', { content: 'again', isPublic: true }, actor);
    expect(result.firstResponseStamped).toBe(false);
    expect(setMock).not.toHaveBeenCalled();
  });
});

describe('softDeleteTicket', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('stamps deletedAt/deletedBy, audits ticket.delete, and emits NO event', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ ...BASE_TICKET, ticketNumber: 'ABC123', subject: 'Spam', deletedAt: null }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't1' }]); // CAS returns the row

    const res = await softDeleteTicket('t1', actor);
    expect(res).toEqual({ id: 't1' });

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.deletedAt).toBeInstanceOf(Date);
    expect(updatePayload.deletedBy).toBe('u-1');

    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.delete',
      resourceType: 'ticket',
      resourceId: 't1',
      details: expect.objectContaining({ ticketNumber: 'ABC123', subject: 'Spam' }),
      result: 'success'
    }));
    // Deleting must not emit a lifecycle event (would notify the portal requester).
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('rejects an already-deleted ticket (409) without updating or auditing', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ ...BASE_TICKET, deletedAt: new Date() }]);

    const err = await softDeleteTicket('t1', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(setMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('throws 409 when the CAS update loses a race (no row returned)', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ ...BASE_TICKET, deletedAt: null }]);
    dbMocks.updateReturning.mockResolvedValue([]); // concurrent delete won

    const err = await softDeleteTicket('t1', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('throws 404 when the ticket does not exist', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([]);
    const err = await softDeleteTicket('nope', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
  });
});

describe('restoreTicket', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('clears deletedAt/deletedBy and audits ticket.restore', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, ticketNumber: 'ABC123', subject: 'Spam', deletedAt: new Date() }])
      .mockResolvedValueOnce([{ ...BASE_TICKET, mergedIntoTicketId: null }]); // #8972 W1: lockTicketForWrite
    dbMocks.updateReturning.mockResolvedValue([{ id: 't1', deletedAt: null }]);

    const res = await restoreTicket('t1', actor);
    expect(res).toMatchObject({ id: 't1', deletedAt: null });

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.deletedAt).toBeNull();
    expect(updatePayload.deletedBy).toBeNull();

    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.restore',
      resourceId: 't1',
      result: 'success'
    }));
  });

  // #3828 wave-6-3 task 2: restore gets a NEW ticket_outbox row (no legacy
  // emitTicketEvent call existed for restore before this PR, and none is added
  // — restoreTicket's only announcement is the outbox row).
  it('writes a ticket_outbox row (restored), id-only payload; still emits no legacy event', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ ...BASE_TICKET, ticketNumber: 'ABC123', subject: 'Spam', deletedAt: new Date() }])
      .mockResolvedValueOnce([{ ...BASE_TICKET, mergedIntoTicketId: null }]); // #8972 W1: lockTicketForWrite
    dbMocks.updateReturning.mockResolvedValue([{ id: 't1', deletedAt: null }]);

    await restoreTicket('t1', actor);

    expect(valuesMock).toHaveBeenCalledTimes(1);
    const outboxPayload = valuesMock.mock.calls[0]![0];
    expect(outboxPayload).toMatchObject({ orgId: 'o1', ticketId: 't1', eventType: 'ticket.restored' });
    expect(outboxPayload.payload).toEqual({});
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('rejects restoring a ticket that is not deleted (409)', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ ...BASE_TICKET, deletedAt: null }]);

    const err = await restoreTicket('t1', actor).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(409);
    expect(setMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
  });
});

// #3828 wave-6-3 task 2: the outbox row must land in the SAME Postgres
// transaction as the ticket mutation it announces — a later rollback of that
// transaction must take the outbox row down with it. This unit harness mocks
// `withSystemDbAccessContext`/`runOutsideDbContext` as identity passthroughs
// (see the `../db` mock above), so it cannot behaviorally distinguish "ran in
// the ambient request tx" from "ran in a separately-opened system tx" the way
// a real Postgres integration test could. The mechanism that makes this true
// is structural: `writeTicketOutbox` must call the plain `db.insert` with NO
// `runOutsideDbContext`/`withSystemDbAccessContext` wrapping — exactly the
// opposite of `createAuditLogAsync`, whose own doc comment explains that its
// wrapping is why an audit row survives a request rollback (auditService.ts).
// This test greps the source for that structural guarantee.
describe('ticket_outbox — same-transaction write (source guarantee)', () => {
  it('writeTicketOutbox never wraps its db.insert in withSystemDbAccessContext or runOutsideDbContext', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.join(__dirname, 'ticketService.ts'), 'utf8');
    const match = src.match(/async function writeTicketOutbox\([\s\S]*?\n}/);
    expect(match).not.toBeNull();
    const body = match![0];
    expect(body).not.toContain('withSystemDbAccessContext');
    expect(body).not.toContain('runOutsideDbContext');
    expect(body).toContain('db.insert(ticketOutbox)');
  });
});

describe('portalCommentMutable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('returns ok:true when portal author has no later non-portal comments', async () => {
    const portalComment = {
      ...BASE_COMMENT,
      userId: null,
      portalUserId: 'pu-42',
      authorType: 'portal',
      createdAt: new Date('2026-01-01T10:00:00Z')
    };
    dbMocks.selectResult
      .mockResolvedValueOnce([portalComment])  // comment lookup
      .mockResolvedValueOnce([]);              // later comments: none

    const result = await portalCommentMutable('c1', 'pu-42');
    expect(result).toEqual({ ok: true });
  });

  it('returns not_found when comment does not exist', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([]);

    const result = await portalCommentMutable('missing', 'pu-42');
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });

  it('returns not_found when comment is soft-deleted', async () => {
    const deletedComment = {
      ...BASE_COMMENT,
      userId: null,
      portalUserId: 'pu-42',
      authorType: 'portal',
      deletedAt: new Date()
    };
    dbMocks.selectResult.mockResolvedValueOnce([deletedComment]);

    const result = await portalCommentMutable('c1', 'pu-42');
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });

  it('returns not_author when portalUserId does not match', async () => {
    const portalComment = {
      ...BASE_COMMENT,
      userId: null,
      portalUserId: 'pu-99',
      authorType: 'portal',
      deletedAt: null
    };
    dbMocks.selectResult.mockResolvedValueOnce([portalComment]);

    const result = await portalCommentMutable('c1', 'pu-42');
    expect(result).toEqual({ ok: false, reason: 'not_author' });
  });

  it('returns staff_replied when a later comment exists with authorType !== portal', async () => {
    const portalComment = {
      ...BASE_COMMENT,
      userId: null,
      portalUserId: 'pu-42',
      authorType: 'portal',
      deletedAt: null,
      createdAt: new Date('2026-01-01T10:00:00Z')
    };
    const laterStaffComment = { authorType: 'staff' };
    dbMocks.selectResult
      .mockResolvedValueOnce([portalComment])        // comment lookup
      .mockResolvedValueOnce([laterStaffComment]);   // later rows with authorType

    const result = await portalCommentMutable('c1', 'pu-42');
    expect(result).toEqual({ ok: false, reason: 'staff_replied' });
  });

  it.each(['portal', 'assist'])('keeps the portal edit window open after a %s requester reply', async (authorType) => {
    const portalComment = {
      ...BASE_COMMENT,
      userId: null,
      portalUserId: 'pu-42',
      authorType: 'portal',
      deletedAt: null,
      createdAt: new Date('2026-01-01T10:00:00Z')
    };
    // The later-reply check filters in SQL: customer replies match nothing.
    dbMocks.selectResult
      .mockResolvedValueOnce([portalComment])
      .mockResolvedValueOnce([]);

    const result = await portalCommentMutable('c1', 'pu-42');
    expect(result).toEqual({ ok: true });
    // One existence query that excludes the customer's own reply kinds (and
    // keeps rows with no author type), not a bounded page filtered in code.
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const q = new PgDialect().sqlToQuery(selectWhereMock.mock.calls.at(-1)![0] as never);
    expect(q.sql).toMatch(/is null or .* not in \(\$\d+, \$\d+\)/);
    expect(q.params).toEqual(expect.arrayContaining(['portal', 'assist']));
    expect(selectLimitMock).toHaveBeenLastCalledWith(1);
    void authorType;
  });
});

describe('moveTicketOrg', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    whereMock.mockClear();
    dbMocks.txExecuteMock.mockClear();
    dbMocks.txUpdateReturning.mockClear();
    guardMock.mockReset();
    guardMock.mockResolvedValue(null);
  });

  // Extracts the raw table identifier drizzle's sql.identifier() embeds as
  // queryChunks[1].value (verified shape: UPDATE <identifier> SET ... WHERE ...).
  //
  // Statements that carry no sql.identifier() chunk are skipped rather than
  // crashing on `chunks[1]!.value`: since #4596 the transaction opens with a
  // plain `SET CONSTRAINTS time_entries_ticket_org_fk,
  // ticket_parts_ticket_org_fk DEFERRED`, which names no table. That statement
  // is asserted on its own in the '#4596' test below, so skipping it here
  // cannot hide its removal.
  function executedTableNames(): string[] {
    return dbMocks.txExecuteMock.mock.calls
      .map((call) => {
        const chunks = (call[0] as { queryChunks?: Array<{ value?: unknown }> }).queryChunks ?? [];
        return chunks[1]?.value;
      })
      .filter((v): v is string => typeof v === 'string');
  }

  // Renders a tx.execute() call back to its literal SQL text (the non-parameter
  // chunks), for statements that are not table-identifier UPDATEs.
  function executedSqlTexts(): string[] {
    return dbMocks.txExecuteMock.mock.calls.map((call) => {
      const chunks = (call[0] as { queryChunks?: Array<{ value?: unknown }> }).queryChunks ?? [];
      return chunks
        .map((c) => (Array.isArray(c?.value) ? c.value.join('') : typeof c?.value === 'string' ? c.value : ''))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
    });
  }

  // invocationCallOrder of the first tx.execute() that actually rewrites a
  // child table. Since #4596 the transaction's FIRST execute is a
  // `SET CONSTRAINTS ... DEFERRED` that names no table, so index 0 is no
  // longer the first rewrite.
  function firstRewriteInvocationOrder(): number {
    const calls = dbMocks.txExecuteMock.mock.calls;
    for (let i = 0; i < calls.length; i++) {
      const chunks = (calls[i]![0] as { queryChunks?: Array<{ value?: unknown }> }).queryChunks ?? [];
      if (typeof chunks[1]?.value === 'string') {
        return dbMocks.txExecuteMock.mock.invocationCallOrder[i]!;
      }
    }
    throw new Error('no child-table rewrite tx.execute() was issued');
  }

  it.each([
    { actor: { kind: 'user' as const, userId: 'human', name: 'Human' }, userId: 'human', authorType: 'internal', originPrincipalKind: 'user' },
    { actor: { kind: 'ai_agent' as const, agentId: 'agent', name: 'Ticket Agent' }, userId: null, authorType: 'ai_agent', originPrincipalKind: 'ai_agent' },
  ])('preserves comment and event attribution for $authorType moves', async ({ actor, userId, authorType, originPrincipalKind }) => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta', currencyCode: 'USD' },
      ]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB' }]);
    dbMocks.txExecuteMock.mockResolvedValue(undefined);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'comment' }]);

    await moveTicketOrg('t1', 'oB', actor);

    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      ticketId: 't1', userId, authorName: actor.name, authorType, originPrincipalKind,
      agentRunId: null, commentType: 'system', isPublic: false,
    }));
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.updated', orgId: 'oB', actorUserId: userId,
    }));
    expect(auditMock).toHaveBeenCalledTimes(2);
    for (const [audit] of auditMock.mock.calls) {
      expect(audit).toMatchObject(userId === null
        ? { actorType: 'ai_agent', actorId: 'agent', initiatedBy: 'ai' }
        : { actorId: 'human' });
    }
  });

  it('E3: detaches every live Operator human-work link on the moved ticket, BEFORE the org re-stamp', async () => {
    // Ordering is asserted, not incidental. The detach reads
    // ticket_checklist_items by ticket_id and compares nothing about org, so it
    // works either side of the re-stamp — but running it FIRST keeps the lock
    // order identical to the ai_agent_runs sever it sits beside, and a
    // divergent lock order between the ticket and device axes is exactly what
    // #4657 was.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: null }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta Corp', currencyCode: 'USD' }
      ]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB', deviceId: null }]);
    dbMocks.txExecuteMock.mockResolvedValue(undefined);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-sys' }]);
    detachHumanWorkLinksMock.mockResolvedValueOnce(1);

    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });

    expect(detachHumanWorkLinksMock).toHaveBeenCalledTimes(1);
    expect(detachHumanWorkLinksMock.mock.calls[0]?.[1]).toMatchObject({
      ticketId: 't1', reason: expect.stringContaining('moved'),
    });
    // BEFORE the tickets UPDATE (the tx.update().set(...) that re-stamps org_id)
    // and BEFORE the ticket_checklist_items re-stamp.
    const detachOrder = detachHumanWorkLinksMock.mock.invocationCallOrder[0]!;
    const ticketUpdateIdx = setMock.mock.calls.findIndex(
      (c) => (c[0] as Record<string, unknown> | undefined)?.orgId === 'oB',
    );
    expect(ticketUpdateIdx).toBeGreaterThanOrEqual(0);
    expect(detachOrder).toBeLessThan(setMock.mock.invocationCallOrder[ticketUpdateIdx]!);
    expect(detachOrder).toBeLessThan(firstRewriteInvocationOrder());
  });

  it("E3: passes the mover's own transaction handle, so a rolled-back move detaches nothing", async () => {
    // A detach committed outside the move's transaction would strand a task on a
    // move that never happened.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: null }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta Corp', currencyCode: 'USD' }
      ]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB', deviceId: null }]);
    dbMocks.txExecuteMock.mockResolvedValue(undefined);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-sys' }]);

    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });

    const handle = detachHumanWorkLinksMock.mock.calls[0]?.[0] as { execute?: unknown; update?: unknown };
    // The tx stub is the object whose `execute` is the tx execute spy — not the
    // bare `db` mock, which has no `execute` at all.
    expect(typeof handle.execute).toBe('function');
    expect(typeof handle.update).toBe('function');
  });

  it('#4596/#5783: defers the ticket/org composite FKs by name as the first statement', async () => {
    // The tickets UPDATE below changes tickets.org_id while time_entries and
    // ticket_parts still point at the old org, so both composite FKs must be
    // deferred to COMMIT or the UPDATE 23503s the instant it completes.
    // BY NAME, never ALL: tickets_requester_contact_org_fk,
    // ticket_drafts_ticket_org_fk and action_intents_scope_ticket_org_fk are
    // deliberately left IMMEDIATE as fail-fast guards.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: 'd1' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta Corp', currencyCode: 'USD' }
      ]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB', deviceId: null }]);
    dbMocks.txExecuteMock.mockResolvedValue(undefined);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-sys' }]);

    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });

    const texts = executedSqlTexts();
    expect(texts[0]).toBe(
      'SET CONSTRAINTS time_entries_ticket_org_fk, ticket_parts_ticket_org_fk, assist_requests_ticket_org_fk, ticket_checklist_items_ticket_org_fk, ticket_external_refs_ticket_org_fk, partner_api_idempotency_keys_ticket_org_fk, ticket_approval_requests_ticket_org_fk, ticket_links_source_org_fk, ticket_links_target_org_fk, tickets_merged_into_org_fk DEFERRED'
    );
    // Never `SET CONSTRAINTS ALL DEFERRED` — that would also defer the three
    // constraints this path relies on failing fast.
    expect(texts.some((t) => /SET CONSTRAINTS ALL/i.test(t))).toBe(false);
    // Pin the total tx.execute() count so a regression that issues the
    // SET CONSTRAINTS statement twice, or interposes an extra unnamed raw
    // statement, is visible here — executedTableNames() only counts
    // statements with a table identifier chunk and would not catch either.
    // 1 SET CONSTRAINTS + 1 ai_operator_task_targets ticket detach (#6167,
    // recipe library E2) + 11 child-table rewrites (time_entries, ticket_parts,
    // ticket_alert_links, ticket_outbox, assist_requests, ticket_attachments, ticket_email_links,
    // ticket_checklist_items, ticket_external_refs, partner_api_idempotency_keys,
    // ticket_approval_requests — same 11 tables as the 'moves ticket to a
    // same-partner org' test below) + 1 ticket_links delete on both legs
    // (#7900 W02, the TICKET_ORG_MOVE_DELETE_TABLES tail, after the rewrites).
    // + 1 shared ticket_links advisory lock right after SET CONSTRAINTS
    // (services/ticketLinkLock.ts), before any row lock.
    expect(texts).toHaveLength(15);
    expect(texts[1]).toMatch(/^SELECT pg_advisory_xact_lock_shared\(hashtextextended\(/);
    const linkDelete = texts.findIndex((t) => /DELETE FROM ticket_links WHERE source_ticket_id = .* OR target_ticket_id = /.test(t));
    expect(linkDelete).toBe(texts.length - 1);
    // The Operator target detach severs the plain ticket_id FK and stamps the
    // detach in the same statement (one_pointer_chk).
    expect(texts.filter((t) => /UPDATE ai_operator_task_targets\s+SET ticket_id = NULL/.test(t))).toHaveLength(1);
    expect(texts.filter((t) => t === 'SET CONSTRAINTS time_entries_ticket_org_fk, ticket_parts_ticket_org_fk, assist_requests_ticket_org_fk, ticket_checklist_items_ticket_org_fk, ticket_external_refs_ticket_org_fk, partner_api_idempotency_keys_ticket_org_fk, ticket_approval_requests_ticket_org_fk, ticket_links_source_org_fk, ticket_links_target_org_fk, tickets_merged_into_org_fk DEFERRED')).toHaveLength(1);
  });

  it('#5573 W02: refuses to move a ticket pinned to a deliverable occurrence, before the ticket UPDATE', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: null }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta Corp', currencyCode: 'USD' }
      ]);
    dbMocks.txPinnedOccurrences.mockReturnValueOnce([{ id: 'o1' }]);

    await expect(moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' }))
      .rejects.toMatchObject({ status: 409, code: 'DELIVERABLE_TICKET_PINNED' });
    const pinQuery = new PgDialect().sqlToQuery(selectWhereMock.mock.calls.at(-1)![0]);
    expect(pinQuery.sql).toContain('"service_deliverable_occurrences"."org_id" =');
    expect(pinQuery.params).toEqual(['t1', 'oA']);
    expect(setMock).not.toHaveBeenCalled();
    expect(executedTableNames()).toEqual([]);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('moves ticket to a same-partner org, detaches device, re-stamps each ticket child’s org_id', async () => {
    // Ticket { id:'t1', orgId:'oA', partnerId:'p1', deviceId:'d1' }
    // Target org { id:'oB', partnerId:'p1', name:'Beta Corp' }
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: 'd1' }]) // getTicketOrThrow
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])  // org SHARE barrier: oA (#3778)
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])  // org SHARE barrier: oB
      .mockResolvedValueOnce([                                                               // org lookup (IN clause)
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta Corp', currencyCode: 'USD' }
      ]);
    // txUpdateReturning returns the updated ticket row from the tx.update() call
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB', deviceId: null }]);
    dbMocks.txExecuteMock.mockResolvedValue(undefined); // 4 child-table raw UPDATEs
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-sys' }]); // tx.insert ticketComments

    const result = await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });

    expect(result.orgId).toBe('oB');
    expect(result.deviceId).toBeNull();

    // The tx.update call should have set orgId + deviceId:null
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'oB', deviceId: null }));

    // 4 raw SQL executes for the child tables (time_entries, ticket_parts,
    // ticket_alert_links, ticket_outbox — #3828 wave-6-3 review fix: an
    // unpublished outbox row must move with the ticket or it keeps routing
    // to the source org's helpdesk agents after the move).
    // W08 #3902 added ticket_attachments as the 5th entry.
    // #4643 added ticket_email_links as the 6th and LAST entry.
    // Counts the child-table rewrites specifically: since #4596 the
    // transaction also issues a leading SET CONSTRAINTS that names no table,
    // so this must NOT be asserted against dbMocks.txExecuteMock's raw call
    // count (which would include that statement) — executedTableNames()
    // already filters to statements with a table identifier chunk.
    //
    // Ordered, not arrayContaining: the ORDER is the lock order this path
    // shares with the device move (#4657), so an order-agnostic assertion here
    // would let the loop be rewritten as hand-written statements in a
    // different sequence without anything failing — the mirror of the bug
    // #4657 fixed on the device axis, which moveOrg.test.ts pins the same way.
    // Compared against the shared constant so the two stay coupled.
    expect(executedTableNames()).toEqual([...TICKET_ORG_DENORMALIZED_TABLES]);

    // #8356: time_entries.site_id is a plain FK to sites and tickets carry no
    // site, so the moved entries must drop their source-org site link in the
    // SAME statement that re-stamps org_id (one UPDATE keeps the shared lock
    // order unchanged). Every other child table keeps the org_id-only rewrite.
    const rewrites = executedSqlTexts().filter((t) => t.startsWith('UPDATE '));
    const timeEntryRewrites = rewrites.filter((t) => t.startsWith('UPDATE time_entries '));
    expect(timeEntryRewrites).toEqual(['UPDATE time_entries SET org_id = ::uuid, site_id = NULL WHERE ticket_id = ::uuid']);
    for (const t of rewrites.filter((r) => !r.startsWith('UPDATE time_entries '))) {
      expect(t, 'only time_entries carries a site_id to re-point').not.toContain('site_id');
    }

    // System feed comment inserted with "Moved to <org name>"
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      ticketId: 't1',
      commentType: 'system',
      content: 'Moved to Beta Corp'
    }));

    // ticket.updated event emitted
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.updated',
      ticketId: 't1',
      orgId: 'oB',
      payload: { changed: ['orgId'] }
    }));

    // Dual-org audit: source + target
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'oA',
      action: 'ticket.move_org.source',
      resourceId: 't1'
    }));
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'oB',
      action: 'ticket.move_org.target',
      resourceId: 't1'
    }));
  });

  it('nulls proposed_by_run_id alongside agent_run_id on a cross-org move (#4211)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: 'd1' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta Corp', currencyCode: 'USD' }
      ]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB', deviceId: null }]);
    dbMocks.txExecuteMock.mockResolvedValue(undefined);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-sys' }]);

    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });

    // The ticket_comments detach UPDATE clears BOTH reverse pointers in one
    // statement (agentRunId per #4524, proposedByRunId per #4211) so a
    // target-org comment never names a source-org run under either column.
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({ agentRunId: null, proposedByRunId: null })
    );
    // The system feed-entry insert also carries proposedByRunId: null,
    // alongside the pre-existing agentRunId: null.
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      ticketId: 't1', agentRunId: null, proposedByRunId: null, commentType: 'system'
    }));
  });

  it('detaches requester_contact_id in the SAME UPDATE that re-stamps org_id', async () => {
    // #3258 W03 final review C1: `tickets_requester_contact_org_fk` is
    // COMPOSITE (requester_contact_id, org_id) -> contacts(id, org_id) and
    // DEFERRABLE INITIALLY IMMEDIATE, so it is checked at the END of the
    // statement that changes org_id. A contact-linked ticket moved to another
    // org 23503s on this very UPDATE unless the link is dropped by it.
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: 'd1', requesterContactId: 'ct-1' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta Corp', currencyCode: 'USD' }
      ]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB', deviceId: null }]);
    dbMocks.txExecuteMock.mockResolvedValue(undefined);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-sys' }]);

    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });

    // One statement, three columns: the org, the device and the person.
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: 'oB', deviceId: null, requesterContactId: null })
    );
  });

  it('re-stamps ticket_attachments.org_id before ticket_email_links on ticket move (W08 #3902, #4643)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: 'd1' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta Corp', currencyCode: 'USD' }
      ]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB', deviceId: null }]);
    dbMocks.txExecuteMock.mockResolvedValue(undefined);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-sys' }]);

    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });

    const tables = executedTableNames();
    expect(tables).toContain('ticket_attachments');
    expect(tables).toContain('ticket_email_links');
    // ticket_checklist_items (#5783 W01) is appended last, after
    // ticket_email_links, which itself follows ticket_attachments — so the
    // device-move path (routes/devices/moveOrg.ts) and this path touch the
    // ticket-linked tables in the same relative order. The shared order lives
    // in ticketOrgMoveLockOrder.ts.
    // ticket_external_refs and partner_api_idempotency_keys (Partner API
    // tickets) follow it, in that order, and ticket_approval_requests (#4617)
    // is appended last after them.
    expect(tables[tables.length - 1]).toBe('ticket_approval_requests');
    expect(tables.indexOf('ticket_external_refs')).toBeLessThan(tables.indexOf('partner_api_idempotency_keys'));
    expect(tables.indexOf('partner_api_idempotency_keys')).toBeLessThan(tables.indexOf('ticket_approval_requests'));
    expect(tables.indexOf('ticket_attachments')).toBeLessThan(tables.indexOf('ticket_email_links'));
    expect(tables.indexOf('ticket_email_links')).toBeLessThan(tables.indexOf('ticket_checklist_items'));
    expect(tables.indexOf('ticket_checklist_items')).toBeLessThan(tables.indexOf('ticket_external_refs'));
  });


  it('rejects a cross-partner target (400)', async () => {
    // Ticket in org oA (partner p1), target org oX (partner p2)
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: null }]) // ticket
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])  // org SHARE barrier: oA (#3778)
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])  // org SHARE barrier: oX
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oX', partnerId: 'p2', name: 'Cross Corp', currencyCode: 'USD' }  // different partner!
      ]);

    const err = await moveTicketOrg('t1', 'oX', { kind: 'user' as const, userId: 'admin' }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/same partner/i);
    // The transaction opens (the org SHARE barrier is its first statement, #3778)
    // but rolls back: nothing is written.
    expect(setMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('no-ops when target equals the current org', async () => {
    const ticket = { id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: null };
    dbMocks.selectResult.mockResolvedValueOnce([ticket]); // getTicketOrThrow

    const result = await moveTicketOrg('t1', 'oA', { kind: 'user' as const, userId: 'admin' });
    // Returns the existing ticket unchanged
    expect(result).toBe(ticket);
    // No org lookup, no transaction, no event, no audit
    expect(dbMocks.selectResult).toHaveBeenCalledTimes(1);
    expect(setMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('rejects when target org is not found (404)', async () => {
    // Org lookup returns only the source org — target is missing
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: null }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])  // org SHARE barrier: oA (#3778)
      .mockResolvedValueOnce([])                          // org SHARE barrier: oB — absent, tolerated
      .mockResolvedValueOnce([{ id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' }]); // no oB row

    const err = await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' }).catch(e => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(404);
    expect(err.message).toMatch(/target organization not found/i);
    expect(setMock).not.toHaveBeenCalled();
  });

  // ── Multi-currency guard (#3776, Task 13) ──────────────────────────────────
  function seedCrossCurrencyMove() {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: null }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])  // org SHARE barrier: oA (#3778)
      .mockResolvedValueOnce([{ currencyCode: 'EUR' }])  // org SHARE barrier: oB
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta Corp', currencyCode: 'EUR' }
      ]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB', deviceId: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-sys' }]);
  }

  it('(a) rejects with the guard error, runs no child rewrites, writes no feed/audit when the guard blocks', async () => {
    seedCrossCurrencyMove();
    const blocked = new TicketMoveCurrencyBlockedError('blocked', {
      sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 1, unbilledParts: 0, accepted: false,
      blockedByCurrency: [{ currencyCode: 'USD', timeEntries: 1, parts: 0 }]
    });
    guardMock.mockRejectedValueOnce(blocked);

    const err = await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' }).catch((e) => e);
    expect(err).toBe(blocked);
    expect(guardMock).toHaveBeenCalledWith(expect.anything(), {
      ticketIds: ['t1'], sourceCurrency: 'USD', targetCurrency: 'EUR', targetOrgName: 'Beta Corp', acceptCurrencyMismatch: false
    });
    // No child-table rewrite ran. (tx.execute WAS called once, for the #4596
    // leading SET CONSTRAINTS, which is issued before the guard can block.)
    expect(executedTableNames()).toHaveLength(0);
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('(b) an accepted mismatch proceeds: rewrites run, feed says how many items stay in USD, audit carries currencyMismatchAccepted', async () => {
    seedCrossCurrencyMove();
    const details = { sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 2, unbilledParts: 0, accepted: true };
    guardMock.mockResolvedValueOnce(details);

    const result = await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' }, { acceptCurrencyMismatch: true });
    expect(result.orgId).toBe('oB');
    expect(guardMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ acceptCurrencyMismatch: true }));
    expect(executedTableNames()).toHaveLength(TICKET_ORG_DENORMALIZED_TABLES.length);
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      commentType: 'system',
      content: 'Moved to Beta Corp — 2 unbilled items stay in USD'
    }));
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.move_org.source',
      details: expect.objectContaining({ currencyMismatchAccepted: details })
    }));
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.move_org.target',
      details: expect.objectContaining({ currencyMismatchAccepted: details })
    }));
  });

  it('(b2) an accepted mismatch with nothing stranded keeps the plain feed comment and no audit flag', async () => {
    seedCrossCurrencyMove();
    guardMock.mockResolvedValueOnce({ sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 0, unbilledParts: 0, accepted: true });

    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' }, { acceptCurrencyMismatch: true });
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ content: 'Moved to Beta Corp' }));
    const sourceAudit = auditMock.mock.calls.find((c) => c[0].action === 'ticket.move_org.source')![0];
    expect(sourceAudit.details).toEqual({ fromOrgId: 'oA', toOrgId: 'oB', detachedDeviceId: null, currencyMismatchAccepted: expect.objectContaining({ accepted: true }) });
  });

  it('(c) a same-currency move calls the guard with matching currencies (it short-circuits) and changes nothing else', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't1', orgId: 'oA', partnerId: 'p1', deviceId: null }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])  // org SHARE barrier: oA (#3778)
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])  // org SHARE barrier: oB
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha Corp', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta Corp', currencyCode: 'USD' }
      ]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB', deviceId: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-sys' }]);

    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });
    expect(guardMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sourceCurrency: 'USD', targetCurrency: 'USD', acceptCurrencyMismatch: false }));
    expect(executedTableNames()).toHaveLength(TICKET_ORG_DENORMALIZED_TABLES.length);
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ content: 'Moved to Beta Corp' }));
    const sourceAudit = auditMock.mock.calls.find((c) => c[0].action === 'ticket.move_org.source')![0];
    expect(sourceAudit.details).not.toHaveProperty('currencyMismatchAccepted');
  });

  it('(d) the guard runs AFTER tx.update(tickets) and BEFORE the child rewrites (lock order tickets → time_entries → ticket_parts)', async () => {
    seedCrossCurrencyMove();
    guardMock.mockResolvedValueOnce({ sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 0, unbilledParts: 0, accepted: false });

    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });
    const updateOrder = setMock.mock.invocationCallOrder[0]!;
    const guardOrder = guardMock.mock.invocationCallOrder[0]!;
    const firstRewriteOrder = firstRewriteInvocationOrder();
    expect(updateOrder).toBeLessThan(guardOrder);
    expect(guardOrder).toBeLessThan(firstRewriteOrder);
  });

  it('(e) #8181: the block-drawn guard runs on the moving ticket after tx.update(tickets), BEFORE the currency guard', async () => {
    seedCrossCurrencyMove();
    guardMock.mockResolvedValueOnce({ sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 0, unbilledParts: 0, accepted: false });

    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });
    expect(hourBlockGuardMock).toHaveBeenCalledWith(expect.anything(), { ticketIds: ['t1'] });
    const updateOrder = setMock.mock.invocationCallOrder[0]!;
    const blockOrder = hourBlockGuardMock.mock.invocationCallOrder.at(-1)!;
    const guardOrder = guardMock.mock.invocationCallOrder[0]!;
    expect(updateOrder).toBeLessThan(blockOrder);
    expect(blockOrder).toBeLessThan(guardOrder);
  });

  it('(g) #4617: the pending-approval guard runs on the moving ticket after tx.update(tickets), before the other guards', async () => {
    seedCrossCurrencyMove();
    guardMock.mockResolvedValueOnce({ sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 0, unbilledParts: 0, accepted: false });
    await moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' });
    expect(approvalGuardMock).toHaveBeenCalledWith(expect.anything(), { ticketIds: ['t1'] });
    const updateOrder = setMock.mock.invocationCallOrder[0]!;
    const approvalOrder = approvalGuardMock.mock.invocationCallOrder.at(-1)!;
    expect(updateOrder).toBeLessThan(approvalOrder);
    expect(approvalOrder).toBeLessThan(hourBlockGuardMock.mock.invocationCallOrder.at(-1)!);
  });

  it('(h) #4617: a pending-approval refusal is a 409 that aborts before any child rewrite', async () => {
    const { TicketMoveApprovalPendingError } = await vi.importActual<typeof import('./ticketMoveApprovalGuard')>('./ticketMoveApprovalGuard');
    seedCrossCurrencyMove();
    approvalGuardMock.mockRejectedValueOnce(new TicketMoveApprovalPendingError({ pendingApprovalRequests: 1 }));
    await expect(moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' }))
      .rejects.toMatchObject({ status: 409, code: 'APPROVAL_REQUEST_PENDING', details: { pendingApprovalRequests: 1 } });
    expect(guardMock).not.toHaveBeenCalled();
    expect(hourBlockGuardMock).not.toHaveBeenCalled();
  });

  it('(f) #8181: a block-drawn refusal aborts before the currency guard and any child rewrite', async () => {
    const { TicketMoveHourBlockError } = await vi.importActual<typeof import('./ticketMoveHourBlockGuard')>('./ticketMoveHourBlockGuard');
    seedCrossCurrencyMove();
    hourBlockGuardMock.mockRejectedValueOnce(new TicketMoveHourBlockError({ drawnTimeEntries: 2 }));
    await expect(moveTicketOrg('t1', 'oB', { kind: 'user' as const, userId: 'admin' }))
      .rejects.toMatchObject({ status: 409, code: 'HOUR_BLOCK_DRAWN_TIME', details: { drawnTimeEntries: 2 } });
    expect(guardMock).not.toHaveBeenCalled();
  });
});

describe('listOrgTicketsForAddin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Walks the real (unmocked) drizzle-orm SQL tree instead of token-scanning the
  // rendered string — see memory/vacuous_drizzle_where_clause_assertions. Column
  // refs are plain strings in the schema mock (tickets.orgId === 'orgId'), so a
  // literal only shows up here if the corresponding eq/inArray/isNull call was
  // actually made — not supplied for free by a real Column's schema metadata.
  function flattenSql(node: unknown, out: unknown[] = []): unknown[] {
    if (node && typeof node === 'object' && Array.isArray((node as { queryChunks?: unknown[] }).queryChunks)) {
      for (const c of (node as { queryChunks: unknown[] }).queryChunks) flattenSql(c, out);
    } else if (node && typeof node === 'object' && Array.isArray((node as { value?: unknown[] }).value)) {
      // StringChunk: SQL punctuation ("(", " and ", " = ", " desc", ...) — not a bound value.
    } else {
      out.push(node);
    }
    return out;
  }

  const openRow = {
    id: 't-open-1',
    internalNumber: 'T-1001',
    subject: 'Printer offline',
    status: 'open',
    priority: 'high',
    updatedAt: new Date('2026-08-14T00:00:00Z'),
    submitterEmail: 'User@Example.com'
  };
  const recentRow = {
    id: 't-recent-1',
    internalNumber: 'T-0900',
    subject: 'VPN drops',
    status: 'closed',
    priority: 'normal',
    updatedAt: new Date('2026-08-01T00:00:00Z'),
    submitterEmail: null
  };

  it('scopes the open-ticket query by org, partner, active statuses, and not-deleted; orders by updatedAt desc; limits 10', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([openRow]).mockResolvedValueOnce([]);

    await listOrgTicketsForAddin({ orgId: 'org-1', partnerId: 'partner-1' });

    const openWhere = flattenSql(selectWhereMock.mock.calls[0]![0]);
    expect(openWhere).toEqual([
      'orgId', 'org-1',
      'partnerId', 'partner-1',
      'status', ['new', 'open', 'pending', 'on_hold'],
      'deletedAt'
    ]);
    expect(flattenSql(orderByMock.mock.calls[0]![0])).toEqual(['updatedAt']);
    expect(selectLimitMock.mock.calls[0]![0]).toBe(10);
  });

  it('scopes the recent-ticket query by org, partner, and not-deleted only (no status filter); orders by createdAt desc; limits 10', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([]).mockResolvedValueOnce([recentRow]);

    await listOrgTicketsForAddin({ orgId: 'org-1', partnerId: 'partner-1' });

    const recentWhere = flattenSql(selectWhereMock.mock.calls[1]![0]);
    expect(recentWhere).toEqual(['orgId', 'org-1', 'partnerId', 'partner-1', 'deletedAt']);
    expect(recentWhere).not.toContain('status');
    expect(flattenSql(orderByMock.mock.calls[1]![0])).toEqual(['createdAt']);
    expect(selectLimitMock.mock.calls[1]![0]).toBe(10);
  });

  it('sets matchesSubmitter true on a case-insensitive email match', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([openRow]).mockResolvedValueOnce([]);

    const result = await listOrgTicketsForAddin({
      orgId: 'org-1',
      partnerId: 'partner-1',
      submitterEmail: 'user@example.com'
    });

    expect(result.openTickets).toHaveLength(1);
    expect(result.openTickets[0]!.matchesSubmitter).toBe(true);
    expect(result.openTickets[0]!.id).toBe('t-open-1');
  });

  it('sets matchesSubmitter false when the submitter email does not match', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([openRow]).mockResolvedValueOnce([]);

    const result = await listOrgTicketsForAddin({
      orgId: 'org-1',
      partnerId: 'partner-1',
      submitterEmail: 'someone-else@example.com'
    });

    expect(result.openTickets[0]!.matchesSubmitter).toBe(false);
  });

  it('sets matchesSubmitter false for every row when no submitterEmail is provided', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([openRow]).mockResolvedValueOnce([recentRow]);

    const result = await listOrgTicketsForAddin({ orgId: 'org-1', partnerId: 'partner-1' });

    expect(result.openTickets[0]!.matchesSubmitter).toBe(false);
    expect(result.recentTickets[0]!.matchesSubmitter).toBe(false);
  });

  it('sets matchesSubmitter false when the row has no submitter email', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([]).mockResolvedValueOnce([recentRow]);

    const result = await listOrgTicketsForAddin({
      orgId: 'org-1',
      partnerId: 'partner-1',
      submitterEmail: 'user@example.com'
    });

    expect(result.recentTickets[0]!.matchesSubmitter).toBe(false);
  });

  it('returns openTickets and recentTickets keyed from their respective queries', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([openRow]).mockResolvedValueOnce([recentRow]);

    const result = await listOrgTicketsForAddin({ orgId: 'org-1', partnerId: 'partner-1' });

    expect(result.openTickets.map(t => t.id)).toEqual(['t-open-1']);
    expect(result.recentTickets.map(t => t.id)).toEqual(['t-recent-1']);
  });
});

describe('postProposalNote (#4211)', () => {
  const TICKET_ID = 't-proposal-1';
  const RUN_ID = 'run-proposal-1';
  const OTHER_RUN_ID = 'run-other';
  const USER_ID = 'tech-1';

  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    auditMock.mockClear();
  });

  it('posts under the technician identity, private, linked to the run', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: TICKET_ID, orgId: 'org-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: RUN_ID }])
      .mockResolvedValueOnce([{ id: TICKET_ID, orgId: 'org-1' }]); // #8972 W0: lockTicketForWrite
    dbMocks.insertReturning.mockResolvedValueOnce([{ id: 'comment-1' }]);

    await postProposalNote(TICKET_ID, RUN_ID, 'Proposed summary', { kind: 'user' as const, userId: USER_ID, name: 'Tech' });

    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      userId: USER_ID,
      originPrincipalKind: 'user',
      agentRunId: null,
      proposedByRunId: RUN_ID,
      isPublic: false,
      commentType: 'internal',
      authorType: 'internal',
    }));
  });

  it('audits the technician as actor and the run in details', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: TICKET_ID, orgId: 'org-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: RUN_ID }])
      .mockResolvedValueOnce([{ id: TICKET_ID, orgId: 'org-1' }]); // #8972 W0: lockTicketForWrite
    dbMocks.insertReturning.mockResolvedValueOnce([{ id: 'comment-1' }]);

    await postProposalNote(TICKET_ID, RUN_ID, 'Proposed summary', { kind: 'user' as const, userId: USER_ID, name: 'Tech' });

    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      actorId: USER_ID,
      actorType: 'user',
      action: 'ticket.comment',
      initiatedBy: 'ai',
      details: expect.objectContaining({ isInternal: true, fromAgentRunId: RUN_ID }),
    }));
  });

  it('404s when the run does not belong to this ticket', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: TICKET_ID, orgId: 'org-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([]);

    await expect(postProposalNote(TICKET_ID, OTHER_RUN_ID, 'x', { kind: 'user' as const, userId: USER_ID }))
      .rejects.toMatchObject({ status: 404 });
  });

  it('recovers via ticket_comments_one_proposal_note_per_run_uq on a duplicate retry (#4211 review)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: TICKET_ID, orgId: 'org-1', partnerId: 'p-1' }]) // getTicketOrThrow
      .mockResolvedValueOnce([{ id: RUN_ID }]) // run lookup
      .mockResolvedValueOnce([{ id: TICKET_ID, orgId: 'org-1' }]) // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([{ id: 'existing-comment' }]); // catch's existing-row lookup
    dbMocks.insertReturning.mockRejectedValueOnce(Object.assign(new Error('duplicate key value'), { code: '23505' }));

    const result = await postProposalNote(TICKET_ID, RUN_ID, 'Proposed summary', { kind: 'user' as const, userId: USER_ID, name: 'Tech' });

    expect(result.comment).toEqual({ id: 'existing-comment' });
    // No duplicate side effects: the original successful attempt already
    // emitted the event/outbox/audit row, so a recovered retry must not
    // re-fire them.
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('rethrows a non-unique-violation insert failure unchanged', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: TICKET_ID, orgId: 'org-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: RUN_ID }])
      .mockResolvedValueOnce([{ id: TICKET_ID, orgId: 'org-1' }]); // #8972 W0: lockTicketForWrite
    dbMocks.insertReturning.mockRejectedValueOnce(new Error('connection reset'));

    await expect(postProposalNote(TICKET_ID, RUN_ID, 'Proposed summary', { kind: 'user' as const, userId: USER_ID, name: 'Tech' }))
      .rejects.toThrow('connection reset');
  });
});

describe('AI time-entry proposal claim on the ticket outbox (#4177, W04)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  /** The ticket_outbox row payload written by the call under test, by event type. */
  function outboxPayload(eventType: string): Record<string, unknown> | undefined {
    const row = valuesMock.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .find((v) => v && v.eventType === eventType && 'payload' in v);
    return row?.payload as Record<string, unknown> | undefined;
  }

  const ticket = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: new Date() };
  const replyDraft = { id: 'draft-1', ticketId: 't-1', kind: 'reply', state: 'active', content: 'Draft body', runId: 'run-1' };

  it('sendTicketDraft writes the aiDraft claim (draft, run, trigger) into the ticket.commented outbox payload', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([ticket]).mockResolvedValueOnce([replyDraft])
      .mockResolvedValueOnce([ticket]); // #8972 W1: lockTicketForWrite
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', originPrincipalKind: 'user', originPrincipalId: null }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 'draft-1' }]);

    await sendTicketDraft('t-1', 'draft-1', undefined, actor);

    expect(outboxPayload('ticket.commented')).toEqual({
      commentId: 'c-1',
      isPublic: true,
      originPrincipalKind: 'user',
      originPrincipalId: null,
      aiDraft: { draftId: 'draft-1', runId: 'run-1', trigger: 'draft_sent' },
    });
  });

  it('sendTicketDraft writes no claim for a draft with no run', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([ticket]).mockResolvedValueOnce([{ ...replyDraft, runId: null }])
      .mockResolvedValueOnce([ticket]); // #8972 W1: lockTicketForWrite
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', originPrincipalKind: 'user', originPrincipalId: null }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 'draft-1' }]);

    await sendTicketDraft('t-1', 'draft-1', undefined, actor);

    expect(outboxPayload('ticket.commented')).toEqual({ commentId: 'c-1', isPublic: true, originPrincipalKind: 'user', originPrincipalId: null });
  });

  it('resolving with an aiDraftId writes the resolved_with_ai_note claim into the ticket.status_changed outbox payload', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'resolution_note', state: 'active', content: 'AI note', runId: 'run-9' }])
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1' }]) // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }]); // re-read under the lock
    dbMocks.updateReturning
      .mockResolvedValueOnce([{ id: 't-1', status: 'resolved' }])
      .mockResolvedValueOnce([{ id: 'draft-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { aiDraftId: 'draft-1' }, actor);

    expect(outboxPayload('ticket.status_changed')).toEqual({
      from: 'open',
      to: 'resolved',
      statusId: null,
      aiDraft: { draftId: 'draft-1', runId: 'run-9', trigger: 'resolved_with_ai_note' },
    });
  });

  it('resolving without an aiDraftId writes the unchanged status_changed payload', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }])
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1' }]) // #8972 W0: lockTicketForWrite
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }]); // re-read under the lock
    dbMocks.updateReturning.mockResolvedValueOnce([{ id: 't-1', status: 'resolved' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'resolved' }, { resolutionNote: 'Replaced toner' }, actor);

    expect(outboxPayload('ticket.status_changed')).toEqual({ from: 'open', to: 'resolved', statusId: null });
  });

  it('ticketService never imports the action-intent graph (worker closure contract)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(path.join(__dirname, 'ticketService.ts'), 'utf8');
    expect(src).not.toMatch(/import\(['"]\.\/aiTimeEntryProposal['"]\)/);
    expect(src).not.toMatch(/^import (?!type ).*from ['"]\.\/aiTimeEntryProposal['"]/m);
    expect(src).not.toMatch(/from ['"]\.\/actionIntents\/intentService['"]/);
  });
});

describe('assignee eligibility after ticket scope changes (#5551)', () => {
  const ticket = { id: 't-1', orgId: 'o-1', partnerId: 'p-1', deviceId: 'd-old', assignedTo: 'tech' };
  const assignee = { id: 'tech', partnerId: 'p-1', status: 'active', email: 'tech@example.test' };
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.selectResult.mockReset();
    dbMocks.updateReturning.mockReset();
    dbMocks.txUpdateReturning.mockReset();
    assigneeEligibleMock.mockReset().mockResolvedValue(true);
    guardMock.mockResolvedValue(null);
  });

  it.each([false, true])('rechecks the current device and preserves only eligible assignees (eligible=%s)', async (eligible) => {
    const changed = { ...ticket, deviceId: 'd-new' };
    dbMocks.selectResult
      .mockResolvedValueOnce([ticket])
      .mockResolvedValueOnce([{ id: 'd-new', orgId: ticket.orgId, hostname: 'NEW' }])
      .mockResolvedValueOnce([{ hostname: 'OLD', displayName: null }])
      .mockResolvedValueOnce([ticket]) // #8972 W0: lockTicketForWrite (updateTicketFields' ticket write)
      .mockResolvedValueOnce([ticket]) // W03: the re-read under the lock before the device-link stamp
      .mockResolvedValueOnce([assignee]);
    // #8972 W0: the unassignment inside revalidateTicketAssignee locks again
    if (!eligible) dbMocks.selectResult.mockResolvedValueOnce([ticket]);
    dbMocks.updateReturning.mockResolvedValueOnce([changed]).mockResolvedValueOnce([{ ...changed, assignedTo: null }]);
    assigneeEligibleMock.mockResolvedValue(eligible);
    const result = await updateTicketFields(ticket.id, { deviceId: 'd-new' }, actor);
    expect(assigneeEligibleMock).toHaveBeenCalledWith(expect.objectContaining({ userId: 'tech' }), 'p-1', 'o-1', 'd-new', { bypassCache: true });
    expect(result?.assignedTo).toBe(eligible ? 'tech' : null);
    expect(setMock.mock.calls.filter(([patch]) => patch.assignedTo === null)).toHaveLength(eligible ? 0 : 1);
    if (!eligible) expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.assign', details: { from: 'tech', to: null, reason: 'assignee_no_longer_eligible' },
    }));
  });

  it('clears a missing assignee and attributes an AI unassignment without a user foreign key', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([ticket]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([ticket]); // #8972 W0: lockTicketForWrite
    dbMocks.updateReturning.mockResolvedValueOnce([{ ...ticket, assignedTo: null }]);
    await revalidateTicketAssignee(ticket.id, { kind: 'ai_agent', agentId: 'agent-id' });
    expect(assigneeEligibleMock).not.toHaveBeenCalled();
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      commentType: 'assignment', userId: null, authorType: 'ai_agent', oldValue: 'tech', newValue: null,
    }));
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'agent-id', actorType: 'ai_agent' }));
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('does not audit an unassignment lost to a concurrent scope or assignee change', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([ticket]).mockResolvedValueOnce([assignee])
      .mockResolvedValueOnce([ticket]); // #8972 W0: lockTicketForWrite
    assigneeEligibleMock.mockResolvedValue(false);
    dbMocks.updateReturning.mockResolvedValueOnce([]);
    await expect(revalidateTicketAssignee(ticket.id, actor)).rejects.toMatchObject({ code: 'CONCURRENT_MODIFICATION' });
    expect(auditMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('rechecks the destination org with the detached device and audits automatic unassignment', async () => {
    const moved = { ...ticket, orgId: 'o-2', deviceId: null };
    dbMocks.selectResult
      .mockResolvedValueOnce([ticket])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([
        { id: 'o-1', partnerId: 'p-1', name: 'Alpha', currencyCode: 'USD' },
        { id: 'o-2', partnerId: 'p-1', name: 'Beta', currencyCode: 'USD' },
      ])
      .mockResolvedValueOnce([assignee])
      .mockResolvedValueOnce([moved]); // #8972 W0: lockTicketForWrite (revalidateTicketAssignee on the tx)
    dbMocks.txUpdateReturning.mockResolvedValueOnce([moved]).mockResolvedValueOnce([{ ...moved, assignedTo: null }]);
    assigneeEligibleMock.mockResolvedValue(false);
    const result = await moveTicketOrg(ticket.id, 'o-2', actor);
    expect(assigneeEligibleMock).toHaveBeenCalledWith(expect.objectContaining({ userId: 'tech' }), 'p-1', 'o-2', null, { bypassCache: true });
    expect(result.assignedTo).toBeNull();
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'o-2', action: 'ticket.assign', details: { from: 'tech', to: null, reason: 'assignee_no_longer_eligible' },
    }));
  });
});

// ─── Partner API service-principal actor (Wave 1) ────────────────────────────
//
// A partner service principal (`brz_sp_` key) has no human owner and acts as
// itself, identified by the PRINCIPAL id: users(id)-FK columns get null,
// comments/feed rows are tagged origin_principal_kind 'service_principal' +
// origin_principal_id, audit rows are actor_type 'api_key' with the principal
// id as actor_id and the key id in details. The 'user' actor — including a
// human-owned `brz_` key via MCP, which is delegation — keeps every existing
// behaviour.
describe('service-principal actor (Partner API tickets, Wave 1)', () => {
  const SP_PRINCIPAL_ID = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
  const SP_KEY_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const spActor = {
    kind: 'service_principal' as const,
    principalId: SP_PRINCIPAL_ID,
    keyId: SP_KEY_ID,
    name: 'PSA Bridge',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    allocateMock.mockResolvedValue('T-2026-0042');
    assertTicketCreationAllowedMock.mockReset().mockResolvedValue(undefined);
    assigneeEligibleMock.mockResolvedValue(true);
  });

  it('actor accessors: users FK null, audit identity = principal id, event identity carries the principal', () => {
    expect(actorUserFk(spActor)).toBeNull();
    expect(actorUserFk(actor)).toBe('u-1');
    expect(actorAuditIdentity(spActor)).toEqual({ actorId: SP_PRINCIPAL_ID, actorType: 'api_key', initiatedBy: 'integration' });
    expect(actorAuditIdentity(actor)).toEqual({ actorId: 'u-1' });
    expect(actorAuditDetails(spActor)).toEqual({ partnerServicePrincipalId: SP_PRINCIPAL_ID, partnerServicePrincipalName: 'PSA Bridge', keyId: SP_KEY_ID });
    expect(actorEventIdentity(spActor)).toEqual({ actorUserId: null, actorPrincipalId: SP_PRINCIPAL_ID });
    expect(actorEventIdentity(actor)).toEqual({ actorUserId: 'u-1', actorPrincipalId: null });
    expect(actorAuthorFields(spActor)).toEqual({
      userId: null, authorName: 'PSA Bridge', authorType: 'internal', originPrincipalKind: 'service_principal', originPrincipalId: SP_PRINCIPAL_ID,
    });
    expect(actorAuthorFields(actor)).toEqual({ userId: 'u-1', authorName: 'Tess Tech', authorType: 'internal', originPrincipalKind: 'user', originPrincipalId: null });
    // A system actor keeps the documented 'user' origin default on feed rows.
    expect(actorAuthorFields({ kind: 'system', source: 'inbound_email', name: 'Inbound Email' }).originPrincipalKind).toBe('user');
    expect(actorOwnsComment(spActor, { userId: null, originPrincipalId: SP_PRINCIPAL_ID })).toBe(true);
    expect(actorOwnsComment(spActor, { userId: null, originPrincipalId: 'other' })).toBe(false);
    expect(actorOwnsComment(actor, { userId: 'u-1' })).toBe(true);
    expect(actorOwnsComment({ kind: 'ai_agent', agentId: 'a' }, { userId: null })).toBe(false);
    expect(() => humanUserId(spActor, 'X')).toThrow(TicketServiceError);
    expect(humanUserId(actor, 'X')).toBe('u-1');
  });

  it('addTicketComment: user_id null, origin service_principal + principal id, audit api_key keyed by principal, event actorUserId null', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: new Date() }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true }]);

    await addTicketComment('t-1', { content: 'Mirrored from the PSA', isPublic: true }, spActor);

    const commentRow = valuesMock.mock.calls[0]![0];
    expect(commentRow).toMatchObject({
      userId: null,
      authorName: 'PSA Bridge',
      authorType: 'internal',
      originPrincipalKind: 'service_principal',
      originPrincipalId: SP_PRINCIPAL_ID,
      commentType: 'comment',
    });
    // First response already stamped: nothing on tickets is touched (feed
    // invalidation is the ticket_comments trigger's job, not updated_at's).
    expect(setMock).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'ticket.commented', actorUserId: null, actorPrincipalId: SP_PRINCIPAL_ID }));
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.comment',
      actorId: SP_PRINCIPAL_ID,
      actorType: 'api_key',
      initiatedBy: 'integration',
      details: expect.objectContaining({
        commentId: 'c-1',
        partnerServicePrincipalId: SP_PRINCIPAL_ID,
        partnerServicePrincipalName: 'PSA Bridge',
        keyId: SP_KEY_ID,
      }),
    }));
  });

  it('addTicketComment: refuses attachmentIds from a machine actor (403 HUMAN_SESSION_REQUIRED) before any write', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: null }]);

    const err = await addTicketComment('t-1', { content: 'x', isPublic: false, attachmentIds: ['a-1'] }, spActor).catch((e) => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(403);
    expect(err.code).toBe('HUMAN_SESSION_REQUIRED');
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('changeTicketStatus (close): closedBy null, feed row tagged with the principal, audit api_key, ML feedback actorUserId null', async () => {
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'resolved',
      resolvedAt: new Date('2026-01-10T12:00:00Z'), closedAt: null, closedBy: null, pendingReason: null,
      createdAt: new Date('2026-01-10T10:00:00Z'),
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'closed' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await changeTicketStatus('t-1', { status: 'closed' }, {}, spActor);

    expect(setMock.mock.calls[0]![0].closedBy).toBeNull();
    const feedRow = valuesMock.mock.calls.map((c) => c[0]).find((v) => v.commentType === 'status_change');
    expect(feedRow).toMatchObject({ userId: null, originPrincipalKind: 'service_principal', originPrincipalId: SP_PRINCIPAL_ID, authorName: 'PSA Bridge' });
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'ticket.status_changed', actorUserId: null }));
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.status_change', actorId: SP_PRINCIPAL_ID, actorType: 'api_key', initiatedBy: 'integration',
    }));
    // The principal id is a real UUID that is NOT a users row: it must never
    // reach ml_feedback_events.actor_user_id (FK).
    for (const call of emitTriageFeedbackMock.mock.calls) {
      expect((call[0] as { actorUserId?: string | null }).actorUserId).toBeNull();
    }
  });

  it('changeTicketStatus: a machine actor may not apply an AI draft (403)', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', resolvedAt: null }]);

    const err = await changeTicketStatus('t-1', { status: 'resolved' }, { aiDraftId: '2c1c9d1e-2f4b-4c6a-9d3e-8f1a2b3c4d5e' }, spActor).catch((e) => e);

    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(403);
    expect(err.code).toBe('HUMAN_SESSION_REQUIRED');
    expect(setMock).not.toHaveBeenCalled();
  });

  it('assignTicket + updateTicketFields: feed rows and events never name a user; provenance stamps service_principal', async () => {
    dbMocks.selectResult.mockResolvedValue([{
      id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', assignedTo: null, subject: 'Old', priority: 'normal',
      categoryId: null, firstResponseAt: null, workKind: 'support', responseSlaMinutes: null, resolutionSlaMinutes: null,
      fieldProvenance: {}, submittedBy: null, submitterName: null, submitterEmail: null, requesterContactId: null,
      tags: [], dueDate: null, deviceId: null, description: null,
    }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1', status: 'open' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await assignTicket('t-1', 'u-tech', spActor);
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ commentType: 'assignment', userId: null, originPrincipalKind: 'service_principal', originPrincipalId: SP_PRINCIPAL_ID });
    expect(valuesMock.mock.calls[1]![0]).toMatchObject({
      eventType: 'ticket.assigned',
      payload: { assigneeId: 'u-tech', actorUserId: null, actorPrincipalId: SP_PRINCIPAL_ID, partnerId: 'p-1' },
    });
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'ticket.assign', actorType: 'api_key', actorId: SP_PRINCIPAL_ID }));

    valuesMock.mockClear(); setMock.mockClear(); auditMock.mockClear();
    await updateTicketFields('t-1', { subject: 'New', tags: ['psa'] }, spActor);
    const patch = setMock.mock.calls[0]![0];
    expect(patch).toMatchObject({ subject: 'New', tags: ['psa'] });
    const provenanceSql = new PgDialect().sqlToQuery(patch.fieldProvenance);
    expect(provenanceSql.params.some((p) => typeof p === 'string' && p.includes('"subject":"service_principal"'))).toBe(true);
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      commentType: 'system', userId: null, originPrincipalKind: 'service_principal', originPrincipalId: SP_PRINCIPAL_ID,
      content: 'Updated subject, tags',
    });
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.update', actorType: 'api_key', actorId: SP_PRINCIPAL_ID,
      details: expect.objectContaining({ changed: ['subject', 'tags'], keyId: SP_KEY_ID }),
    }));
  });

  it('softDeleteTicket: refused for a machine actor (delete stays a human, tickets:manage action)', async () => {
    const err = await softDeleteTicket('t-1', spActor).catch((e) => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err.status).toBe(403);
    expect(err.code).toBe('HUMAN_SESSION_REQUIRED');
    expect(setMock).not.toHaveBeenCalled();
  });

  it('restoreTicket: refused for every machine actor before the ticket is even read (design §3.4)', async () => {
    const machines = [
      spActor,
      { kind: 'ai_agent' as const, agentId: 'agent-1', runId: 'run-1', name: 'Agent' },
      { kind: 'system' as const, source: 'inbound_email' as const, name: 'Breeze' },
      { kind: 'portal_user' as const, portalUserId: 'pu-1', name: 'Requester' },
    ];
    for (const machine of machines) {
      dbMocks.selectResult.mockClear();
      const err = await restoreTicket('t-1', machine).catch((e) => e);
      expect(err, machine.kind).toBeInstanceOf(TicketServiceError);
      expect(err.status).toBe(403);
      expect(err.code).toBe('HUMAN_SESSION_REQUIRED');
      expect(dbMocks.selectResult).not.toHaveBeenCalled();
    }
    expect(setMock).not.toHaveBeenCalled();
  });

  it('actorProvenance: every kind maps to a declared field_provenance value; a portal requester is a person', () => {
    expect(actorProvenance(actor)).toBe('user');
    expect(actorProvenance({ kind: 'portal_user', portalUserId: 'pu-1' })).toBe('user');
    expect(actorProvenance(spActor)).toBe('service_principal');
    expect(actorProvenance({ kind: 'ai_agent', agentId: 'agent-1' })).toBe('ai_agent');
    expect(actorProvenance({ kind: 'system', source: 'planned_work' })).toBe('system');
  });

  it('createTicket: audited as api_key keyed by the principal, outbox actorUserId null', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    const t = await createTicket({ orgId: 'o-1', subject: 'From PSA', source: 'api' }, spActor);
    expect(t.id).toBe('t-1');
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ source: 'api', submitterName: 'PSA Bridge' });
    expect(valuesMock.mock.calls.map((c) => c[0])).toContainEqual(expect.objectContaining({
      eventType: 'ticket.created',
      payload: expect.objectContaining({ actorUserId: null, actorPrincipalId: SP_PRINCIPAL_ID }),
    }));
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.create', actorType: 'api_key', actorId: SP_PRINCIPAL_ID,
      details: expect.objectContaining({ source: 'api', partnerServicePrincipalName: 'PSA Bridge' }),
    }));
  });

  it('the user actor is unchanged: feed rows name the user, audit rows carry no actorType', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: new Date() }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true }]);

    await addTicketComment('t-1', { content: 'Human reply', isPublic: true }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ userId: 'u-1', authorName: 'Tess Tech', originPrincipalKind: 'user', originPrincipalId: null });
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'ticket.commented', actorUserId: 'u-1' }));
    const audit = auditMock.mock.calls[0]![0];
    expect(audit.actorId).toBe('u-1');
    expect('actorType' in audit).toBe(false);
    expect('initiatedBy' in audit).toBe(false);
  });
});


// ─── #7900 / #8592 W01: ticket_type ────────────────────────────────────────────

describe('ticket_type — create-path defaults and provenance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    allocateMock.mockResolvedValue('T-2026-0042');
    assertTicketCreationAllowedMock.mockReset().mockResolvedValue(undefined);
    assigneeEligibleMock.mockResolvedValue(true);
  });

  it.each(['manual', 'api', 'ai'] as const)('a %s ticket with no explicit type defaults to incident and stamps no provenance', async (source) => {
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-tt-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Type default', source }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload.ticketType).toBe('incident');
    expect(insertPayload.fieldProvenance).toBeUndefined();
  });

  it('a portal ticket defaults to incident', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]).mockResolvedValueOnce([]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-tt-2', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Portal', source: 'portal', submittedBy: 'pu-1', submitterEmail: 'a@example.com' }, actor);

    expect(valuesMock.mock.calls[0]![0].ticketType).toBe('incident');
  });

  it('honours an explicit ticketType and stamps it with the caller provenance', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-tt-3', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Explicit', source: 'manual', ticketType: 'problem' }, actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload.ticketType).toBe('problem');
    expect(insertPayload.fieldProvenance).toEqual({ ticketType: 'user' });
  });

  it('planned work (non-support work kind) defaults to service_request with no provenance', async () => {
    dbMocks.selectResult.mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-tt-4', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    const { createPlannedWorkTicket } = await import('./plannedWorkTicket');
    const result = await createPlannedWorkTicket(
      { orgId: 'o-1', workKind: 'deliverable', subject: 'Monthly review', dueDate: new Date('2026-11-01T00:00:00Z'), assigneeId: null, categoryId: null },
      { kind: 'system', source: 'planned_work' } as never,
      {},
    );

    expect(result.kind).toBe('created');
    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload).toMatchObject({ workKind: 'deliverable', ticketType: 'service_request' });
    expect(insertPayload.fieldProvenance).toBeUndefined();
  });

  it('an alert-created ticket is an incident (no explicit value, so no provenance)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'a-1', orgId: 'o-1', deviceId: null, title: 'Disk 90%', message: 'C: at 92%', severity: 'high' }])
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 't-tt-5', orgId: 'o-1', partnerId: 'p-1', status: 'new' }])
      .mockResolvedValueOnce([{ id: 'a-1', orgId: 'o-1', title: 'Disk 90%' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-tt-5', orgId: 'o-1', internalNumber: 'T-2026-0042' }]);

    await createTicketFromAlert('a-1', actor);

    const insertPayload = valuesMock.mock.calls[0]![0];
    expect(insertPayload.ticketType).toBe('incident');
    expect(insertPayload.fieldProvenance).toBeUndefined();
  });
});

describe('ticket_type — updateTicketFields', () => {
  const BASE_TICKET = {
    id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: null,
    subject: 'Printer offline', description: null, categoryId: null,
    priority: 'normal', dueDate: null, deviceId: null, tags: [], ticketType: 'incident',
    responseSlaMinutes: 60, resolutionSlaMinutes: 480, workKind: 'support', fieldProvenance: {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
    matchContactMock.mockResolvedValue({ kind: 'no-match' });
  });

  it('changes the type: ONE internal system comment with old/new, ticket.updated changed=[ticketType], provenance, no SLA/due-date restamp', async () => {
    dbMocks.selectResult.mockResolvedValue([BASE_TICKET]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, ticketType: 'problem' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    const t = await updateTicketFields('t-1', { ticketType: 'problem' }, actor);
    expect(t).toMatchObject({ ticketType: 'problem' });

    const updatePayload = setMock.mock.calls[0]![0];
    expect(updatePayload.ticketType).toBe('problem');
    for (const key of ['responseSlaMinutes', 'resolutionSlaMinutes', 'dueDate', 'categoryId', 'priority']) {
      expect(updatePayload).not.toHaveProperty(key);
    }
    // Provenance is stamped in the same statement (a SQL jsonb merge).
    expect(updatePayload.fieldProvenance).toBeDefined();

    // Exactly one feed comment (then the outbox row).
    expect(valuesMock).toHaveBeenCalledTimes(2);
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      ticketId: 't-1',
      commentType: 'system',
      isPublic: false,
      content: 'Updated type',
      oldValue: 'incident',
      newValue: 'problem',
    });

    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.updated',
      payload: { changed: ['ticketType'] },
    }));
    // No category/priority triage feedback for a classification edit.
    expect(emitTriageFeedbackMock).not.toHaveBeenCalled();
  });

  it('a type change mixed with another field keeps a single comment', async () => {
    dbMocks.selectResult.mockResolvedValue([BASE_TICKET]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, subject: 'New', ticketType: 'change' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { subject: 'New', ticketType: 'change' }, actor);

    expect(valuesMock).toHaveBeenCalledTimes(2);
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ content: 'Updated subject, type', oldValue: 'incident', newValue: 'change' });
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ payload: { changed: ['subject', 'ticketType'] } }));
  });

  it('an unchanged type is a no-op (no write, no comment, no event)', async () => {
    dbMocks.selectResult.mockResolvedValue([BASE_TICKET]);

    await updateTicketFields('t-1', { ticketType: 'incident' }, actor);

    expect(setMock).not.toHaveBeenCalled();
    expect(valuesMock).not.toHaveBeenCalled();
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('a non-type edit leaves oldValue/newValue unset on the feed comment', async () => {
    dbMocks.selectResult.mockResolvedValue([BASE_TICKET]);
    dbMocks.updateReturning.mockResolvedValue([{ ...BASE_TICKET, subject: 'New' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);

    await updateTicketFields('t-1', { subject: 'New' }, actor);

    const comment = valuesMock.mock.calls[0]![0];
    expect(comment.oldValue).toBeUndefined();
    expect(comment.newValue).toBeUndefined();
  });
});

describe('ticket_type — listOrgTicketsForAddin (additive field)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('selects ticketType for both lists and returns it on each summary', async () => {
    const row = {
      id: 't-1', internalNumber: 'T-1', subject: 'S', status: 'open', priority: 'normal',
      updatedAt: new Date('2026-08-14T00:00:00Z'), submitterEmail: null, ticketType: 'problem',
    };
    dbMocks.selectResult.mockResolvedValueOnce([row]).mockResolvedValueOnce([row]);

    const result = await listOrgTicketsForAddin({ orgId: 'org-1', partnerId: 'partner-1' });

    const { db } = await import('../db');
    const selections = (db.select as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c[0]);
    expect(selections).toHaveLength(2);
    for (const sel of selections) expect(sel).toMatchObject({ ticketType: 'ticketType' });
    expect(result.openTickets[0]!.ticketType).toBe('problem');
    expect(result.recentTickets[0]!.ticketType).toBe('problem');
  });
});

// ---------------------------------------------------------------------------
// #8973 W3 — stored SLA deadlines written at every write point (spec §4.3).
// Each patch must ride the SAME update statement as the change that caused
// it (the status CAS / first-response stamp), never a separate write.
// ---------------------------------------------------------------------------

describe('SLA deadlines — createTicket stamps due/warn (#8973)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T10:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    configMocks.getPartnerPrioritySla.mockResolvedValue({ responseMinutes: null, resolutionMinutes: null });
  });

  it('computes both deadlines from the created_at it inserts', async () => {
    configMocks.getPartnerPrioritySla.mockResolvedValue({ responseMinutes: 60, resolutionMinutes: 480 });
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Printer', source: 'manual' }, actor);

    const insert = valuesMock.mock.calls[0]![0];
    const createdAt = new Date('2026-06-11T10:00:00Z');
    expect(insert).toMatchObject({
      createdAt,
      updatedAt: createdAt,
      responseSlaMinutes: 60,
      resolutionSlaMinutes: 480,
      responseDueAt: new Date('2026-06-11T11:00:00Z'),
      responseWarnAt: new Date('2026-06-11T10:48:00Z'),
      resolutionDueAt: new Date('2026-06-11T18:00:00Z'),
      resolutionWarnAt: new Date('2026-06-11T16:24:00Z'),
    });
  });

  it('responseTarget none pins the absent response target and keeps the policy resolution deadline', async () => {
    configMocks.getPartnerPrioritySla.mockResolvedValue({ responseMinutes: 60, resolutionMinutes: 480 });
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Printer', source: 'assist', responseTarget: 'none', ticketType: 'problem' }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      responseSlaMinutes: null, responseDueAt: null, responseWarnAt: null,
      resolutionSlaMinutes: 480, resolutionDueAt: new Date('2026-06-11T18:00:00Z'),
      fieldProvenance: { responseSlaMinutes: 'user', ticketType: 'user' },
    });
  });

  it('null targets store null deadlines', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Printer', source: 'manual' }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      responseDueAt: null, responseWarnAt: null, resolutionDueAt: null, resolutionWarnAt: null,
    });
  });
});

describe('SLA deadlines — changeTicketStatus pause end and reopen (#8973)', () => {
  const created = new Date('2026-06-11T08:00:00Z');
  const base = {
    id: 't-1', orgId: 'o-1', partnerId: 'p-1', createdAt: created,
    responseSlaMinutes: 60, resolutionSlaMinutes: 480,
    slaPausedMinutes: 10, slaPausedBusinessMinutes: 10,
    firstResponseAt: null, resolvedAt: null, slaBreachReason: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setMock.mockClear();
    vi.useFakeTimers();
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);
  });
  afterEach(() => vi.useRealTimers());

  it('pause end → open accrues business minutes and recomputes both arms in the CAS update', async () => {
    vi.setSystemTime(new Date('2026-06-11T10:30:00Z'));
    dbMocks.selectResult.mockResolvedValue([{ ...base, status: 'on_hold', slaPausedAt: new Date('2026-06-11T10:00:00Z') }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    // setMock call 0 is the status CAS update itself.
    expect(setMock.mock.calls[0]![0]).toMatchObject({
      status: 'open',
      slaPausedAt: null,
      slaPausedMinutes: 40,
      slaPausedBusinessMinutes: 40,
      responseDueAt: new Date(created.getTime() + 100 * 60_000),
      responseWarnAt: new Date(created.getTime() + 88 * 60_000),
      resolutionDueAt: new Date(created.getTime() + 520 * 60_000),
      resolutionWarnAt: new Date(created.getTime() + 424 * 60_000),
    });
  });

  it('a responded ticket recomputes resolution only', async () => {
    vi.setSystemTime(new Date('2026-06-11T10:30:00Z'));
    dbMocks.selectResult.mockResolvedValue([{
      ...base, status: 'pending', slaPausedAt: new Date('2026-06-11T10:00:00Z'), firstResponseAt: new Date('2026-06-11T08:20:00Z'),
    }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    const cas = setMock.mock.calls[0]![0];
    expect(cas).not.toHaveProperty('responseDueAt');
    expect(cas).not.toHaveProperty('responseWarnAt');
    expect(cas.resolutionDueAt).toEqual(new Date(created.getTime() + 520 * 60_000));
  });

  it.each(['resolved', 'closed'] as const)('resolve/close while paused accrues the open pause first, then freezes resolution (→ %s)', async (to) => {
    vi.setSystemTime(new Date('2026-06-11T10:05:00Z'));
    dbMocks.selectResult.mockResolvedValue([{ ...base, status: 'pending', slaPausedAt: new Date('2026-06-11T10:00:00Z') }]);

    await changeTicketStatus('t-1', { status: to }, { resolutionNote: 'Fixed' }, actor);

    const cas = setMock.mock.calls[0]![0];
    expect(cas.resolvedAt).toBeInstanceOf(Date);
    expect(cas.slaPausedBusinessMinutes).toBe(15);
    // The resolution deadline includes the final pause (10 + 5), so "met"
    // compares against the clock that actually ran.
    expect(cas.resolutionDueAt).toEqual(new Date(created.getTime() + 495 * 60_000));
  });

  it('entering a pause writes no deadline', async () => {
    vi.setSystemTime(new Date('2026-06-11T10:05:00Z'));
    dbMocks.selectResult.mockResolvedValue([{ ...base, status: 'open', slaPausedAt: null }]);

    await changeTicketStatus('t-1', { status: 'pending' }, {}, actor);

    const cas = setMock.mock.calls[0]![0];
    expect(cas.slaPausedAt).toBeInstanceOf(Date);
    for (const key of ['responseDueAt', 'responseWarnAt', 'resolutionDueAt', 'resolutionWarnAt', 'slaPausedBusinessMinutes']) {
      expect(cas).not.toHaveProperty(key);
    }
  });

  it('reopen unfreezes resolution and recomputes it with the same formula', async () => {
    vi.setSystemTime(new Date('2026-06-12T10:00:00Z'));
    dbMocks.selectResult.mockResolvedValue([{
      ...base, status: 'resolved', slaPausedAt: null,
      firstResponseAt: new Date('2026-06-11T08:20:00Z'), resolvedAt: new Date('2026-06-11T12:00:00Z'),
      resolutionSlaMinutes: 600,
    }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    const cas = setMock.mock.calls[0]![0];
    expect(cas.resolvedAt).toBeNull();
    expect(cas).not.toHaveProperty('responseDueAt');
    expect(cas.resolutionDueAt).toEqual(new Date(created.getTime() + 610 * 60_000));
    expect(cas.resolutionWarnAt).toEqual(new Date(created.getTime() + 490 * 60_000));
  });

  it('a stamped resolution breach stays frozen across a reopen (one-shot rule)', async () => {
    vi.setSystemTime(new Date('2026-06-12T10:00:00Z'));
    dbMocks.selectResult.mockResolvedValue([{
      ...base, status: 'resolved', slaPausedAt: null, slaBreachReason: 'resolution',
      firstResponseAt: new Date('2026-06-11T08:20:00Z'), resolvedAt: new Date('2026-06-11T20:00:00Z'),
    }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    expect(setMock.mock.calls[0]![0]).not.toHaveProperty('resolutionDueAt');
  });
});

describe('SLA deadlines — live first-response writers freeze the response deadline (#8973)', () => {
  const created = new Date('2026-06-11T08:00:00Z');
  const ticket = {
    id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', createdAt: created,
    responseSlaMinutes: 60, resolutionSlaMinutes: 480,
    slaPausedMinutes: 10, slaPausedBusinessMinutes: 10, slaPausedAt: null,
    firstResponseAt: null, resolvedAt: null, slaBreachReason: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setMock.mockClear();
    valuesMock.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T08:30:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ['technician', 'comment', false],
    ['technician', 'draft', false],
    ['form', 'comment', true],
  ] as const)('Assist %s with a public staff %s sets firstResponseAt only on a requester-started ticket', async (entryPoint, method, expected) => {
    const assistTicket = { ...ticket, source: 'assist', responseSlaMinutes: null };
    dbMocks.selectResult.mockResolvedValueOnce([assistTicket]);
    if (method === 'draft') {
      dbMocks.selectResult.mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'reply', state: 'active', content: 'Draft body' }]);
      dbMocks.updateReturning.mockResolvedValue([{ id: 'draft-1' }]);
    }
    dbMocks.selectResult.mockResolvedValueOnce([assistTicket]).mockResolvedValue([{ entryPoint }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true, originPrincipalKind: 'user' }]);

    const result = method === 'draft'
      ? await sendTicketDraft('t-1', 'draft-1', undefined, actor)
      : await addTicketComment('t-1', { content: 'On it', isPublic: true }, actor);

    expect(result.firstResponseStamped).toBe(expected);
    expect(setMock.mock.calls.some(([payload]) => payload.firstResponseAt instanceof Date)).toBe(expected);
  });

  it('addTicketComment: the freeze rides the firstResponseAt stamp', async () => {
    dbMocks.selectResult.mockResolvedValue([ticket]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true }]);

    await addTicketComment('t-1', { content: 'On it', isPublic: true }, actor);

    const stamp = setMock.mock.calls[0]![0];
    expect(stamp.firstResponseAt).toBeInstanceOf(Date);
    expect(stamp).toMatchObject({
      responseDueAt: new Date(created.getTime() + 70 * 60_000),
      responseWarnAt: new Date(created.getTime() + 58 * 60_000),
    });
    expect(stamp).not.toHaveProperty('slaPausedBusinessMinutes');
  });

  it('addTicketComment while paused: transient accrual, nothing persisted', async () => {
    dbMocks.selectResult.mockResolvedValue([{ ...ticket, status: 'pending', slaPausedAt: new Date('2026-06-11T08:10:00Z') }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true }]);

    await addTicketComment('t-1', { content: 'Update', isPublic: true }, actor);

    const stamp = setMock.mock.calls[0]![0];
    // 10 persisted + 20 open-pause minutes, counted transiently.
    expect(stamp.responseDueAt).toEqual(new Date(created.getTime() + 90 * 60_000));
    expect(stamp).not.toHaveProperty('slaPausedBusinessMinutes');
    expect(stamp).not.toHaveProperty('slaPausedMinutes');
  });

  it('no second freeze once a first response exists', async () => {
    dbMocks.selectResult.mockResolvedValue([{ ...ticket, firstResponseAt: new Date('2026-06-11T08:05:00Z') }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true }]);

    await addTicketComment('t-1', { content: 'More', isPublic: true }, actor);

    expect(setMock.mock.calls.some((c) => 'responseDueAt' in (c[0] as object))).toBe(false);
  });

  it('sendTicketDraft: the freeze rides the firstResponseAt stamp', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([ticket])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'reply', state: 'active', content: 'Draft body' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1' }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 'draft-1' }]);

    await sendTicketDraft('t-1', 'draft-1', undefined, actor);

    const stamp = setMock.mock.calls.find((c) => 'firstResponseAt' in (c[0] as object))![0];
    expect(stamp).toMatchObject({
      responseDueAt: new Date(created.getTime() + 70 * 60_000),
      responseWarnAt: new Date(created.getTime() + 58 * 60_000),
    });
  });
});

// ── #8972 W1 Task 1.2: tombstones are read-only (spec §3.2) ─────────────────
describe('tombstone guard: every ticketService writer refuses a merged ticket (#8972 W1)', () => {
  // One row shape that answers every unlocked read AND the lock: a live-looking
  // ticket (and comment / alert, for the writers that read those first) whose
  // locked row says it was merged into t-survivor.
  const TOMB = {
    id: 't1', ticketId: 't1', orgId: 'o1', partnerId: 'p1', status: 'open', statusId: null,
    mergedIntoTicketId: 't-survivor', deletedAt: null, firstResponseAt: new Date(), resolvedAt: null,
    assignedTo: null, deviceId: null, workKind: 'support', priority: 'normal', categoryId: null,
    userId: 'u-1', portalUserId: null, authorType: 'internal', commentType: 'comment', isPublic: false,
    originPrincipalKind: 'user', content: 'x', createdAt: new Date(), kind: 'reply', state: 'active',
    alertId: 'a1', severity: 'high', fieldProvenance: {}, slaPausedAt: null, slaPausedMinutes: 0,
    rowVersion: 'v1',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.selectResult.mockResolvedValue([TOMB]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', originPrincipalKind: 'user', originPrincipalId: null }]);
    dbMocks.updateReturning.mockResolvedValue([TOMB]);
    dbMocks.txUpdateReturning.mockResolvedValue([TOMB]);
    dbMocks.txExecuteMock.mockResolvedValue(undefined);
  });
  afterEach(() => {
    dbMocks.selectResult.mockReset();
    dbMocks.insertReturning.mockReset();
    dbMocks.updateReturning.mockReset();
    dbMocks.txUpdateReturning.mockReset();
  });

  const writers: Array<[string, () => Promise<unknown>]> = [
    ['addTicketComment', () => addTicketComment('t1', { content: 'hi', isPublic: true }, actor)],
    ['editTicketComment', () => editTicketComment('t1', { content: 'edit' }, actor, { canManageAny: true })],
    ['deleteTicketComment', () => deleteTicketComment('t1', actor, { canManageAny: true })],
    ['addAiTriageNote', () => addAiTriageNote('t1', 'run-1', 'note', 'o1')],
    ['postProposalNote', () => postProposalNote('t1', 'run-1', 'note', actor)],
    ['changeTicketStatus', () => changeTicketStatus('t1', { status: 'resolved' }, { resolutionNote: 'done' }, actor)],
    ['updateTicketFields', () => updateTicketFields('t1', { subject: 'new subject' }, actor)],
    ['assignTicket', () => assignTicket('t1', null, actor)],
    ['linkAlertToTicket', () => linkAlertToTicket('t1', 'a1', actor)],
    ['unlinkAlertFromTicket', () => unlinkAlertFromTicket('t1', 'a1', actor)],
    ['sendTicketDraft', () => sendTicketDraft('t1', 'draft-1', undefined, actor)],
    ['discardTicketDraft', () => discardTicketDraft('t1', 'draft-1', actor)],
    ['applyAiFieldUpdates', () => applyAiFieldUpdates('t1', 'o1', { priority: { value: 'high', expectedCurrent: 'normal' } }, 'run-1')],
    ['restoreTicket', () => restoreTicket('t1', actor)],
    ['moveTicketOrg', () => moveTicketOrg('t1', 'o2', actor)],
  ];

  it.each(writers)('refuses %s on a tombstone with TICKET_MERGED', async (_name, run) => {
    if (_name === 'restoreTicket') dbMocks.selectResult.mockResolvedValue([{ ...TOMB, deletedAt: new Date() }]);
    const err = (await run().then(() => null, (e: unknown) => e)) as TicketMergedError;
    expect(err).toBeInstanceOf(TicketMergedError);
    expect(err).toMatchObject({ code: 'TICKET_MERGED', status: 409, mergedIntoTicketId: 't-survivor' });
    expect(err.toBody()).toEqual({
      error: expect.any(String), code: 'TICKET_MERGED', details: { mergedIntoTicketId: 't-survivor' },
    });
  });

  it('revalidateTicketAssignee skips a tombstone (the movers carry it) instead of failing the move', async () => {
    assigneeEligibleMock.mockResolvedValueOnce(false);
    const current = { ...TOMB, assignedTo: 'u-gone' } as never;
    const res = await revalidateTicketAssignee('t1', actor, undefined, current);
    expect(res).toBe(current);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('verification decision on a merged ticket lands on the survivor (Gate B6: never throws)', async () => {
    const survivor = { ...TOMB, id: 't-survivor', mergedIntoTicketId: null };
    dbMocks.selectResult
      .mockResolvedValueOnce([{ mergedIntoTicketId: 't-survivor' }]) // unlocked pointer peek
      .mockResolvedValueOnce([survivor]) // lockTicketForWrite(survivor) — the ONLY ticket lock
      .mockResolvedValueOnce([{ mergedIntoTicketId: 't-survivor' }]); // pointer re-checked under that lock
    await expect(addCallerVerificationSystemComment({
      orgId: 'o1', ticketId: 't1', verificationId: 'v-1', event: 'rejected',
    })).resolves.toBeUndefined();
    const comment = valuesMock.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => v.commentType === 'system');
    expect(comment).toMatchObject({ ticketId: 't-survivor', content: 'Caller verification rejected (v-1)' });
    const outbox = valuesMock.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => v.eventType === 'ticket.commented');
    expect(outbox).toMatchObject({ ticketId: 't-survivor' });
  });

  it('a verification decision on a live ticket still lands on that ticket', async () => {
    const live = { ...TOMB, mergedIntoTicketId: null };
    dbMocks.selectResult
      .mockResolvedValueOnce([{ mergedIntoTicketId: null }])
      .mockResolvedValueOnce([live]);
    await addCallerVerificationSystemComment({ orgId: 'o1', ticketId: 't1', verificationId: 'v-2', event: 'approved' });
    const comment = valuesMock.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => v.commentType === 'system');
    expect(comment).toMatchObject({ ticketId: 't1' });
  });

  it('re-reads when the tombstone was re-pointed between the peek and the lock (path compression)', async () => {
    const survivorB = { ...TOMB, id: 't-b', mergedIntoTicketId: 't-c' };
    const survivorC = { ...TOMB, id: 't-c', mergedIntoTicketId: null };
    dbMocks.selectResult
      .mockResolvedValueOnce([{ mergedIntoTicketId: 't-b' }]) // peek: A → B
      .mockResolvedValueOnce([survivorB]) // lock B …
      .mockResolvedValueOnce([{ mergedIntoTicketId: 't-c' }]) // … but A now points at C: savepoint rolls back
      .mockResolvedValueOnce([{ mergedIntoTicketId: 't-c' }]) // peek again: A → C
      .mockResolvedValueOnce([survivorC]) // lock C
      .mockResolvedValueOnce([{ mergedIntoTicketId: 't-c' }]); // stable under C's lock
    await addCallerVerificationSystemComment({ orgId: 'o1', ticketId: 't1', verificationId: 'v-3', event: 'rejected' });
    const comment = valuesMock.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => v.commentType === 'system');
    expect(comment).toMatchObject({ ticketId: 't-c' });
  });
});

// ---------------------------------------------------------------------------
// #8973 W4 — business-hours calendars at the SLA write points (spec §4.3).
// The resolver and the snapshot loader are module-mocked here (the unit db
// mock has no execute); real Postgres coverage lives in
// businessCalendarCallerContexts / ticket-move-org integration tests.
// Default: no calendar applies (24×7), so every test above is unchanged.
// ---------------------------------------------------------------------------

const { calendarMocks } = vi.hoisted(() => ({
  calendarMocks: {
    resolve: vi.fn(async (..._args: unknown[]) => ({ revisionId: null as string | null, calendarId: null as string | null, source: 'none' as 'org' | 'partner' | 'none' })),
    load: vi.fn(async (_db: unknown, _revisionId: string | null): Promise<unknown> => null),
  },
}));
vi.mock('./businessCalendars/resolve', () => ({ resolveBusinessCalendar: calendarMocks.resolve }));
vi.mock('./ticketSlaDeadlines', async () => {
  const actual = await vi.importActual<typeof import('./ticketSlaDeadlines')>('./ticketSlaDeadlines');
  return { ...actual, loadTicketCalendar: calendarMocks.load };
});

/** Mon–Fri 09:00–17:00 America/New_York (EDT = UTC-4 in June). */
const NY_WEEKDAYS = {
  revision: { timezone: 'America/New_York', intervals: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) },
  holidays: [] as string[],
};

function useCalendar(revisionId: string) {
  calendarMocks.resolve.mockResolvedValue({ revisionId, calendarId: 'cal-1', source: 'partner' });
  calendarMocks.load.mockImplementation(async (_db: unknown, id: string | null) => (id === revisionId ? NY_WEEKDAYS : null));
}

function resetCalendar() {
  calendarMocks.resolve.mockReset().mockResolvedValue({ revisionId: null, calendarId: null, source: 'none' });
  calendarMocks.load.mockReset().mockImplementation(async () => null);
}

describe('SLA calendars — createTicket snapshots the resolved revision (#8973 W4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    vi.useFakeTimers();
    // Friday 16:00 in New York.
    vi.setSystemTime(new Date('2026-06-12T20:00:00Z'));
    useCalendar('rev-1');
  });
  afterEach(() => {
    vi.useRealTimers();
    resetCalendar();
    configMocks.getPartnerPrioritySla.mockResolvedValue({ responseMinutes: null, resolutionMinutes: null });
  });

  it('resolves for the ticket org + its partner and writes business-time due/warn', async () => {
    configMocks.getPartnerPrioritySla.mockResolvedValue({ responseMinutes: 120, resolutionMinutes: 480 });
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Printer', source: 'manual' }, actor);

    expect(calendarMocks.resolve).toHaveBeenCalledWith(expect.anything(), { partnerId: 'p-1', orgId: 'o-1' });
    expect(calendarMocks.load).toHaveBeenCalledWith(expect.anything(), 'rev-1');
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      slaCalendarRevisionId: 'rev-1',
      // Fri 16:00 + 120 business minutes = Mon 10:00 NY; warn 96 = Mon 09:36.
      responseDueAt: new Date('2026-06-15T14:00:00Z'),
      responseWarnAt: new Date('2026-06-15T13:36:00Z'),
      // 480 = Fri 60 + Mon 420 → Mon 16:00; warn 384 → Mon 14:24.
      resolutionDueAt: new Date('2026-06-15T20:00:00Z'),
      resolutionWarnAt: new Date('2026-06-15T18:24:00Z'),
    });
  });

  it('with no calendar the snapshot is null and the deadlines are wall clock', async () => {
    resetCalendar();
    configMocks.getPartnerPrioritySla.mockResolvedValue({ responseMinutes: 120, resolutionMinutes: null });
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);

    await createTicket({ orgId: 'o-1', subject: 'Printer', source: 'manual' }, actor);

    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ slaCalendarRevisionId: null, responseDueAt: new Date('2026-06-12T22:00:00Z') });
  });
});

describe('SLA calendars — write points use the ticket snapshot (#8973 W4)', () => {
  // Mon 2026-06-15 09:00 New York.
  const created = new Date('2026-06-15T13:00:00Z');
  const base = {
    id: 't-1', orgId: 'o-1', partnerId: 'p-1', createdAt: created, slaCalendarRevisionId: 'rev-1',
    responseSlaMinutes: 60, resolutionSlaMinutes: 480,
    slaPausedMinutes: 10, slaPausedBusinessMinutes: 10,
    firstResponseAt: null, resolvedAt: null, slaBreachReason: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setMock.mockClear();
    vi.useFakeTimers();
    dbMocks.updateReturning.mockResolvedValue([{ id: 't-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true }]);
    useCalendar('rev-1');
  });
  afterEach(() => {
    vi.useRealTimers();
    resetCalendar();
  });

  it('pause end accrues BUSINESS minutes over a weekend and recomputes on the calendar', async () => {
    // Paused Fri 16:00 NY, resumed Mon 10:00 NY: 66 wall-clock hours, 120 business minutes.
    vi.setSystemTime(new Date('2026-06-22T14:00:00Z'));
    dbMocks.selectResult.mockResolvedValue([{ ...base, status: 'pending', slaPausedAt: new Date('2026-06-19T20:00:00Z') }]);

    await changeTicketStatus('t-1', { status: 'open' }, {}, actor);

    expect(calendarMocks.load).toHaveBeenCalledWith(expect.anything(), 'rev-1');
    expect(setMock.mock.calls[0]![0]).toMatchObject({
      slaPausedMinutes: 10 + 66 * 60,
      slaPausedBusinessMinutes: 130,
      // created Mon 09:00 + (60 + 130) business minutes = Mon 12:10 NY.
      responseDueAt: new Date('2026-06-15T16:10:00Z'),
      // + (480 + 130) = Mon 480 + Tue 130 → Tue 11:10 NY.
      resolutionDueAt: new Date('2026-06-16T15:10:00Z'),
    });
  });

  it('a first response freezes on the ticket calendar (addTicketComment)', async () => {
    vi.setSystemTime(new Date('2026-06-15T13:30:00Z'));
    dbMocks.selectResult.mockResolvedValue([{ ...base, status: 'open', slaPausedAt: null }]);

    await addTicketComment('t-1', { content: 'On it', isPublic: true }, actor);

    expect(calendarMocks.load).toHaveBeenCalledWith(expect.anything(), 'rev-1');
    // 60 + 10 paused business minutes from Mon 09:00 → Mon 10:10 NY.
    expect(setMock.mock.calls[0]![0]).toMatchObject({ responseDueAt: new Date('2026-06-15T14:10:00Z') });
  });

  it('a target override recomputes on the ticket calendar (updateTicketFields)', async () => {
    vi.setSystemTime(new Date('2026-06-15T13:30:00Z'));
    dbMocks.selectResult.mockResolvedValue([{ ...base, status: 'open', slaPausedAt: null, fieldProvenance: {} }]);

    await updateTicketFields('t-1', { responseSlaMinutes: 600 }, actor).catch(() => undefined);

    expect(calendarMocks.load).toHaveBeenCalledWith(expect.anything(), 'rev-1');
  });
});

describe('SLA calendars — moveTicketOrg re-resolves for the target org (#8973 W4)', () => {
  const created = new Date('2026-06-15T13:00:00Z'); // Mon 09:00 NY
  const snapshot = {
    id: 't1', orgId: 'oA', partnerId: 'p1', createdAt: created, slaCalendarRevisionId: 'rev-src',
    responseSlaMinutes: 60, resolutionSlaMinutes: 480, slaPausedAt: null, slaPausedBusinessMinutes: 0,
    firstResponseAt: null, resolvedAt: null, slaBreachReason: null,
  };

  function queueMove(ticket: object) {
    dbMocks.selectResult
      .mockResolvedValueOnce([ticket])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([{ currencyCode: 'USD' }])
      .mockResolvedValueOnce([
        { id: 'oA', partnerId: 'p1', name: 'Alpha', currencyCode: 'USD' },
        { id: 'oB', partnerId: 'p1', name: 'Beta', currencyCode: 'USD' },
      ]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 't1', orgId: 'oB' }]);
    dbMocks.txExecuteMock.mockResolvedValue(undefined);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'comment' }]);
  }
  const moveSet = () => setMock.mock.calls.map((c) => c[0] as Record<string, unknown>).find((s) => s.orgId === 'oB' && 'requesterContactId' in s)!;

  beforeEach(() => {
    vi.clearAllMocks();
    setMock.mockClear();
    guardMock.mockReset().mockResolvedValue(null);
  });
  afterEach(() => resetCalendar());

  it('snapshots the target org revision and recomputes the unfrozen arms in the move statement', async () => {
    useCalendar('rev-tgt');
    queueMove(snapshot);

    await moveTicketOrg('t1', 'oB', actor);

    expect(calendarMocks.resolve).toHaveBeenCalledWith(expect.anything(), { orgId: 'oB', partnerId: 'p1' });
    expect(moveSet()).toMatchObject({
      orgId: 'oB',
      slaCalendarRevisionId: 'rev-tgt',
      responseDueAt: new Date('2026-06-15T14:00:00Z'), // Mon 10:00 NY
      resolutionDueAt: new Date('2026-06-15T21:00:00Z'), // Mon 17:00 NY
    });
  });

  it('a frozen arm keeps its deadline across the move', async () => {
    useCalendar('rev-tgt');
    queueMove({ ...snapshot, firstResponseAt: new Date('2026-06-15T13:20:00Z') });

    await moveTicketOrg('t1', 'oB', actor);

    const set = moveSet();
    expect(set.slaCalendarRevisionId).toBe('rev-tgt');
    expect(set).not.toHaveProperty('responseDueAt');
    expect(set).toHaveProperty('resolutionDueAt');
  });

  it("never leaves the source org's calendar referenced: no target calendar → null snapshot, wall clock", async () => {
    queueMove(snapshot);

    await moveTicketOrg('t1', 'oB', actor);

    expect(moveSet()).toMatchObject({
      slaCalendarRevisionId: null,
      responseDueAt: new Date(created.getTime() + 60 * 60_000),
    });
  });

  it('the same revision on both sides writes no SLA columns', async () => {
    useCalendar('rev-src');
    queueMove(snapshot);

    await moveTicketOrg('t1', 'oB', actor);

    const set = moveSet();
    expect(set).not.toHaveProperty('slaCalendarRevisionId');
    expect(set).not.toHaveProperty('responseDueAt');
  });
});

// ---------------------------------------------------------------------------
// #8883 W5 T5.3 — routing rules at create (spec §5.2). The evaluator is
// module-mocked (the unit db mock has no execute); its own behaviour is
// covered by ticketRouting/evaluate.test.ts and real Postgres by
// ticketCreateCallerContexts.integration.test.ts. Default: no rule matched,
// so every test above is unchanged.
// ---------------------------------------------------------------------------

const { routingMocks } = vi.hoisted(() => ({
  routingMocks: {
    evaluate: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({
      ruleId: null, ruleName: null, applied: {}, skipped: [], appliedStatusCore: null,
    })),
  },
}));
vi.mock('./ticketRouting/evaluate', () => ({ evaluateRoutingRules: routingMocks.evaluate }));

function routeTo(outcome: Record<string, unknown>) {
  routingMocks.evaluate.mockResolvedValue({
    ruleId: 'rule-1', ruleName: 'Printers', applied: {}, skipped: [], appliedStatusCore: null, ...outcome,
  });
}

describe('createTicket — routing rules (#8883 W5 T5.3)', () => {
  const insertedTicket = () => valuesMock.mock.calls[0]![0] as Record<string, unknown>;
  const valuesOf = (pred: (v: Record<string, unknown>) => boolean) =>
    valuesMock.mock.calls.map((c) => c[0] as Record<string, unknown>).filter(pred);

  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    routingMocks.evaluate.mockReset().mockResolvedValue({ ruleId: null, ruleName: null, applied: {}, skipped: [], appliedStatusCore: null });
    dbMocks.selectResult.mockResolvedValue([{ id: 'o-1', partnerId: 'p-1' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 't-1', orgId: 'o-1', internalNumber: 'T-2026-0042', status: 'new' }]);
    assigneeEligibleMock.mockResolvedValue(true);
    configMocks.getSystemStatusId.mockImplementation(async (_p: string, core: string) => `sys-${core}`);
  });
  afterEach(() => {
    configMocks.getSystemStatusId.mockReset().mockResolvedValue(null);
    configMocks.getPartnerPrioritySla.mockResolvedValue({ responseMinutes: null, resolutionMinutes: null });
  });

  it('evaluates once with the ticket org + partner + device, the final requester email, and explicit-choice flags', async () => {
    await createTicket({
      orgId: 'o-1', subject: 'Printer jam', source: 'email', submitterEmail: 'jane@example.com', priority: 'high',
    }, actor);
    expect(routingMocks.evaluate).toHaveBeenCalledTimes(1);
    const [, owner, facts, explicit] = routingMocks.evaluate.mock.calls[0]!;
    expect(owner).toEqual({ partnerId: 'p-1', orgId: 'o-1', deviceId: null });
    expect(facts).toEqual({ source: 'email', priority: 'high', categoryId: null, subject: 'Printer jam', requesterEmail: 'jane@example.com' });
    expect(explicit).toEqual({ priority: true, categoryId: false, assigneeId: false, statusId: false });
  });

  it('is skipped for a continuation ticket (Gate B14): nothing is copied or routed', async () => {
    routeTo({ applied: { priority: 'urgent' } });
    await createTicket({ orgId: 'o-1', subject: 'Re: T-1 (continued)', source: 'email', submitterEmail: 'a@b.com', continuationOfTicketId: 't-0' }, actor);
    expect(routingMocks.evaluate).not.toHaveBeenCalled();
    expect(insertedTicket()).toMatchObject({ priority: 'normal', routingRuleId: null });
  });

  it('no priority and no matching rule still stores normal (the service default stays)', async () => {
    await createTicket({ orgId: 'o-1', subject: 'x', source: 'manual' }, actor);
    expect(insertedTicket()).toMatchObject({ priority: 'normal', routingRuleId: null, status: 'new', statusId: 'sys-new', assignedTo: null });
    // No rule matched: no routing note, no routing audit keys.
    expect(valuesOf((v) => v.commentType === 'system')).toEqual([]);
    expect(auditMock.mock.calls[0]![0].details).not.toHaveProperty('routingRuleId');
  });

  it("a rule's priority feeds the SLA target resolution and the insert", async () => {
    routeTo({ applied: { priority: 'urgent' } });
    configMocks.getPartnerPrioritySla.mockImplementation(async (_p: string, prio: string) =>
      (prio === 'urgent' ? { responseMinutes: 15, resolutionMinutes: 60 } : { responseMinutes: null, resolutionMinutes: null }));
    await createTicket({ orgId: 'o-1', subject: 'x', source: 'manual' }, actor);
    expect(insertedTicket()).toMatchObject({ priority: 'urgent', responseSlaMinutes: 15, resolutionSlaMinutes: 60, routingRuleId: 'rule-1' });
  });

  it('precedence: an intake priority wins over the rule (the evaluator is told it is explicit)', async () => {
    routeTo({ applied: {} });
    formMocks.getTicketFormForOrg.mockResolvedValueOnce({ id: 'f-1' });
    formMocks.applyIntakeForm.mockReturnValueOnce({ categoryId: undefined, defaultPriority: 'low', subjectFromForm: 'From form', descriptionBlock: null, defaultTags: [], intakeSnapshot: {} });
    await createTicket({ orgId: 'o-1', source: 'manual', formId: 'f-1', formResponses: {} }, actor);
    const [, , facts, explicit] = routingMocks.evaluate.mock.calls[0]!;
    expect((facts as { priority: string }).priority).toBe('low');
    expect((explicit as { priority: boolean }).priority).toBe(true);
    expect(insertedTicket()).toMatchObject({ priority: 'low' });
  });

  it("a rule's category is validated, stored and drives the category SLA", async () => {
    routeTo({ applied: { categoryId: 'cat-9' } });
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]) // org
      .mockResolvedValueOnce([{ id: 'cat-9', partnerId: 'p-1', responseSlaMinutes: 30, resolutionSlaMinutes: 240 }]); // category
    await createTicket({ orgId: 'o-1', subject: 'x', source: 'manual' }, actor);
    expect(insertedTicket()).toMatchObject({ categoryId: 'cat-9', responseSlaMinutes: 30, resolutionSlaMinutes: 240 });
  });

  it("a rule's assignee is stored and the ticket starts at core open, like an explicit assignee", async () => {
    routeTo({ applied: { assigneeId: 'u-9' } });
    await createTicket({ orgId: 'o-1', subject: 'x', source: 'manual' }, actor);
    expect(insertedTicket()).toMatchObject({ assignedTo: 'u-9', status: 'open', statusId: 'sys-open' });
  });

  it("a rule's status overrides the derivation; a pending/on_hold core starts the SLA clock paused at created_at", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-12T20:00:00Z'));
    try {
      routeTo({ applied: { assigneeId: 'u-9', statusId: 'st-wait' }, appliedStatusCore: 'pending' });
      await createTicket({ orgId: 'o-1', subject: 'x', source: 'manual' }, actor);
      expect(insertedTicket()).toMatchObject({
        status: 'pending', statusId: 'st-wait', assignedTo: 'u-9',
        slaPausedAt: new Date('2026-06-12T20:00:00Z'), createdAt: new Date('2026-06-12T20:00:00Z'),
      });
      valuesMock.mockClear();
      routeTo({ applied: { statusId: 'st-open' }, appliedStatusCore: 'open' });
      await createTicket({ orgId: 'o-1', subject: 'x', source: 'manual' }, actor);
      expect(insertedTicket()).toMatchObject({ status: 'open', statusId: 'st-open', slaPausedAt: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a rule's tags are added to the intake form's default tags", async () => {
    routeTo({ applied: { tags: ['vip', 'printer'] } });
    formMocks.getTicketFormForOrg.mockResolvedValueOnce({ id: 'f-1' });
    formMocks.applyIntakeForm.mockReturnValueOnce({ categoryId: undefined, defaultPriority: undefined, subjectFromForm: 'From form', descriptionBlock: null, defaultTags: ['printer', 'hw'], intakeSnapshot: {} });
    await createTicket({ orgId: 'o-1', source: 'manual', formId: 'f-1', formResponses: {} }, actor);
    expect(insertedTicket().tags).toEqual(['printer', 'hw', 'vip']);
  });

  it('the ticket.created outbox row carries the FINAL assignee; no ticket.assigned row is written', async () => {
    routeTo({ applied: { assigneeId: 'u-9' } });
    await createTicket({ orgId: 'o-1', subject: 'x', source: 'manual' }, actor);
    const outbox = valuesOf((v) => typeof v.eventType === 'string');
    expect(outbox.map((v) => v.eventType)).toEqual(['ticket.created']);
    expect(outbox[0]!.payload).toMatchObject({ assigneeId: 'u-9' });
  });

  it('writes one internal system comment naming the rule and its applied and skipped actions, and audits them', async () => {
    routeTo({
      applied: { priority: 'high', tags: ['vip'] },
      skipped: [{ action: 'set_assignee', reason: 'assignee_ineligible' }],
    });
    await createTicket({ orgId: 'o-1', subject: 'x', source: 'manual' }, actor);
    const notes = valuesOf((v) => v.commentType === 'system');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ ticketId: 't-1', isPublic: false, authorType: 'internal', originPrincipalKind: 'system' });
    expect(notes[0]!.content).toContain('"Printers"');
    expect(notes[0]!.content).toContain('priority (high)');
    expect(notes[0]!.content).toContain('tags (vip)');
    expect(notes[0]!.content).toMatch(/Skipped: assignee — /);
    expect(auditMock.mock.calls[0]![0].details).toMatchObject({
      routingRuleId: 'rule-1',
      routingActions: { applied: { priority: 'high', tags: ['vip'] }, skipped: [{ action: 'set_assignee', reason: 'assignee_ineligible' }] },
    });
  });

  it('an explicit ineligible assignee still errors (the rule never rescues it)', async () => {
    routeTo({ applied: {} });
    assigneeEligibleMock.mockResolvedValueOnce(false);
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'u-2', partnerId: 'p-1', status: 'active', email: 'u2@example.com' }]);
    await expect(createTicket({ orgId: 'o-1', subject: 'x', source: 'manual', assigneeId: 'u-2' }, actor))
      .rejects.toMatchObject({ code: 'ASSIGNEE_NOT_ELIGIBLE' });
    expect(routingMocks.evaluate).not.toHaveBeenCalled();
  });

  // Precedence pinned at the insert, not only via the evaluator's explicit
  // flags: even an outcome that (wrongly) carried a value for a field the
  // caller set must lose to the caller.
  it('precedence at the insert: explicit priority, category and assignee beat a conflicting rule outcome', async () => {
    routeTo({ applied: { priority: 'urgent', categoryId: 'cat-rule', assigneeId: 'u-rule' } });
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }]) // org
      .mockResolvedValueOnce([{ id: 'u-2', partnerId: 'p-1', status: 'active', email: 'u2@example.com' }]) // explicit assignee
      .mockResolvedValueOnce([{ id: 'cat-mine', partnerId: 'p-1', responseSlaMinutes: null, resolutionSlaMinutes: null }]); // explicit category
    await createTicket({ orgId: 'o-1', subject: 'x', source: 'manual', priority: 'low', categoryId: 'cat-mine', assigneeId: 'u-2' }, actor);
    expect(insertedTicket()).toMatchObject({ priority: 'low', categoryId: 'cat-mine', assignedTo: 'u-2' });
  });

  it('precedence at the insert: an intake form priority and category beat a conflicting rule outcome', async () => {
    routeTo({ applied: { priority: 'urgent', categoryId: 'cat-rule' } });
    formMocks.getTicketFormForOrg.mockResolvedValueOnce({ id: 'f-1' });
    formMocks.applyIntakeForm.mockReturnValueOnce({ categoryId: 'cat-form', defaultPriority: 'low', subjectFromForm: 'From form', descriptionBlock: null, defaultTags: [], intakeSnapshot: {} });
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 'o-1', partnerId: 'p-1' }])
      .mockResolvedValueOnce([{ id: 'cat-form', partnerId: 'p-1', responseSlaMinutes: null, resolutionSlaMinutes: null }]);
    await createTicket({ orgId: 'o-1', source: 'manual', formId: 'f-1', formResponses: {} }, actor);
    expect(insertedTicket()).toMatchObject({ priority: 'low', categoryId: 'cat-form' });
  });

  // Fail-closed by design: createTicket runs inside the caller's transaction,
  // and a failed statement there aborts it anyway, so a routing read error is
  // not swallowed into an unrouted create.
  it('an unexpected routing error fails the create (no silent unrouted ticket)', async () => {
    routingMocks.evaluate.mockRejectedValueOnce(new Error('connection reset'));
    await expect(createTicket({ orgId: 'o-1', subject: 'x', source: 'manual' }, actor)).rejects.toThrow('connection reset');
    expect(valuesMock).not.toHaveBeenCalled();
  });
});

// AI-run helpdesk loop W06 (#4176, W00 C8): the reply plumbing in
// addTicketComment, the first-response predicate every stamp writer uses, and
// the edit freeze on a sent AI reply.
describe('W06: AI reply authorisation in the comment writers', () => {
  const INTENT = '0f1e2d3c-4b5a-4968-8776-655443322110';
  const aiActor = { kind: 'ai_agent' as const, agentId: 'agent-1', runId: 'run-1', name: 'Helpdesk' };
  const userActor = { kind: 'user' as const, userId: 'tech-1', name: 'Tech' };

  beforeEach(() => {
    vi.clearAllMocks();
    valuesMock.mockClear();
    setMock.mockClear();
  });

  it('countsAsFirstResponse: public human yes, public AI no, private never', () => {
    expect(countsAsFirstResponse({ isPublic: true, originPrincipalKind: 'user' })).toBe(true);
    expect(countsAsFirstResponse({ isPublic: true, originPrincipalKind: 'service_principal' })).toBe(true);
    expect(countsAsFirstResponse({ isPublic: true, originPrincipalKind: 'ai_agent' })).toBe(false);
    expect(countsAsFirstResponse({ isPublic: false, originPrincipalKind: 'user' })).toBe(false);
    expect(countsAsFirstResponse({ isPublic: false, originPrincipalKind: 'ai_agent' })).toBe(false);
  });

  it.each<[string, Parameters<typeof addTicketComment>[2], Partial<Parameters<typeof addTicketComment>[1]>]>([
    ['a user actor', userActor, { isPublic: true }],
    ['a private AI comment', aiActor, { isPublic: false }],
    ['an AI actor without runId', { kind: 'ai_agent', agentId: 'agent-1', name: 'Helpdesk' }, { isPublic: true }],
    ['attachments', aiActor, { isPublic: true, attachmentIds: ['11111111-2222-4333-8444-555555555555'] }],
  ])('replyIntentId with %s is 400 REPLY_INTENT_NOT_ALLOWED before any write', async (_n, actor, extra) => {
    const err = await addTicketComment('t-1', { content: 'Hi\n\nAI', isPublic: true, replyIntentId: INTENT, ...extra }, actor).catch((e) => e);
    expect(err).toBeInstanceOf(TicketServiceError);
    expect(err).toMatchObject({ status: 400, code: 'REPLY_INTENT_NOT_ALLOWED' });
    expect(valuesMock).not.toHaveBeenCalled();
    expect(setMock).not.toHaveBeenCalled();
  });

  it('a public AI comment without replyIntentId is 400 REPLY_INTENT_REQUIRED before any write', async () => {
    const err = await addTicketComment('t-1', { content: 'Hi', isPublic: true }, aiActor).catch((e) => e);
    expect(err).toMatchObject({ status: 400, code: 'REPLY_INTENT_REQUIRED' });
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('an AI reply inserts the intent reference and its run, and never stamps first response', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', firstResponseAt: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true, originPrincipalKind: 'ai_agent', originPrincipalId: 'agent-1' }]);

    const result = await addTicketComment('t-1', { content: 'Hi\n\nAI', isPublic: true, replyIntentId: INTENT }, aiActor);

    expect(result.firstResponseStamped).toBe(false);
    expect(setMock).not.toHaveBeenCalled();
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({
      replyIntentId: INTENT, agentRunId: 'run-1', isPublic: true, originPrincipalKind: 'ai_agent', originPrincipalId: 'agent-1', userId: null,
    });
  });

  // W07 (#4176, W00 C7/C8): the AI reply carries its source draft and the
  // `reply` note purpose, and its event names the intent so the notify worker
  // recognises it without reading ticket_comments.
  it('W07: sourceDraftId and aiNotePurpose ride with the intent; the event carries aiReplyIntentId', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', firstResponseAt: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true, originPrincipalKind: 'ai_agent', originPrincipalId: 'agent-1' }]);
    const DRAFT = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    await addTicketComment('t-1', { content: 'Hi\n\nAI', isPublic: true, replyIntentId: INTENT, sourceDraftId: DRAFT, aiNotePurpose: 'reply' }, aiActor);
    expect(valuesMock.mock.calls[0]![0]).toMatchObject({ replyIntentId: INTENT, sourceDraftId: DRAFT, aiNotePurpose: 'reply' });
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ticket.commented',
      payload: { commentId: 'c-1', isPublic: true, aiReplyIntentId: INTENT },
    }));
  });

  it.each([
    ['sourceDraftId', { sourceDraftId: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d' }],
    ['aiNotePurpose', { aiNotePurpose: 'reply' as const }],
  ])('W07: %s without replyIntentId is 400 REPLY_INTENT_NOT_ALLOWED before any write', async (_n, extra) => {
    const err = await addTicketComment('t-1', { content: 'On it', isPublic: true, ...extra }, userActor).catch((e) => e);
    expect(err).toMatchObject({ status: 400, code: 'REPLY_INTENT_NOT_ALLOWED' });
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('W07: a technician comment event carries no aiReplyIntentId', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', firstResponseAt: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true, originPrincipalKind: 'user', originPrincipalId: null }]);
    await addTicketComment('t-1', { content: 'On it', isPublic: true }, userActor);
    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ payload: { commentId: 'c-1', isPublic: true } }));
  });

  it('a technician comment carries no reply reference and still stamps first response', async () => {
    dbMocks.selectResult.mockResolvedValue([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'new', firstResponseAt: null }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', isPublic: true, originPrincipalKind: 'user', originPrincipalId: null }]);
    const result = await addTicketComment('t-1', { content: 'On it', isPublic: true }, userActor);
    expect(result.firstResponseStamped).toBe(true);
    expect(valuesMock.mock.calls[0]![0]).not.toHaveProperty('replyIntentId');
  });

  it('editing a row with replyIntentId is 409 AI_REPLY_IMMUTABLE before any write', async () => {
    const sent = { ...BASE_COMMENT, replyIntentId: INTENT, originPrincipalKind: 'ai_agent', userId: null };
    dbMocks.selectResult.mockResolvedValueOnce([sent]).mockResolvedValueOnce([BASE_TICKET]);
    const err = await editTicketComment('c1', { content: 'edited' }, userActor, { canManageAny: true }).catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: 'AI_REPLY_IMMUTABLE' });
    expect(setMock).not.toHaveBeenCalled();
  });

  it('the freeze is re-checked on the locked row (a reply that became sent between read and lock)', async () => {
    const sent = { ...BASE_COMMENT, replyIntentId: INTENT, originPrincipalKind: 'ai_agent', userId: null };
    dbMocks.selectResult
      .mockResolvedValueOnce([BASE_COMMENT])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([sent]);
    const err = await editTicketComment('c1', { content: 'edited' }, userActor, { canManageAny: true }).catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: 'AI_REPLY_IMMUTABLE' });
    expect(setMock).not.toHaveBeenCalled();
  });

  it('a technician sending an AI draft as themselves still stamps first response (sendTicketDraft uses the same predicate)', async () => {
    dbMocks.selectResult
      .mockResolvedValueOnce([{ id: 't-1', orgId: 'o-1', partnerId: 'p-1', status: 'open', firstResponseAt: null }])
      .mockResolvedValueOnce([{ id: 'draft-1', ticketId: 't-1', kind: 'reply', state: 'active', content: 'Draft body' }]);
    dbMocks.insertReturning.mockResolvedValue([{ id: 'c-1', originPrincipalKind: 'user', originPrincipalId: null }]);
    dbMocks.updateReturning.mockResolvedValue([{ id: 'draft-1' }]);
    const result = await sendTicketDraft('t-1', 'draft-1', undefined, userActor);
    expect(result.firstResponseStamped).toBe(true);
    expect(setMock.mock.calls.some(([payload]) => payload?.firstResponseAt instanceof Date)).toBe(true);
  });

  it('soft-deleting a sent AI reply is allowed', async () => {
    const sent = { ...BASE_COMMENT, replyIntentId: INTENT, originPrincipalKind: 'ai_agent', userId: null };
    dbMocks.selectResult
      .mockResolvedValueOnce([sent])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([BASE_TICKET])
      .mockResolvedValueOnce([sent]);
    dbMocks.txUpdateReturning.mockResolvedValue([{ id: 'c1' }]);
    const res = await deleteTicketComment('c1', userActor, { canManageAny: true });
    expect(res.id).toBe('c1');
    expect(setMock.mock.calls[0]![0].deletedAt).toBeInstanceOf(Date);
  });
});
