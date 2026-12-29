import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// P2-4 (#4191): link_device and draft, plus the ai_agent-principal routing
// of update_fields/comment. Real drizzle-orm + REAL schema (not the flat-
// string `../db/schema` mock aiToolsTicketing.writeGaps.test.ts uses) — the
// draft executor's serialization is security/correctness-critical (it is
// what keeps two concurrent drafts of the same kind from both landing
// 'active'), so it is asserted on COMPILED SQL via
// `new PgDialect().sqlToQuery(...)` rather than a mock-echo, matching the
// vacuous-Drizzle-assertion rule (CLAUDE.md) and ticketService.aiExecutors.test.ts's
// precedent in this same PR.
const dialect = new PgDialect();
function sqlOf(fragment: unknown) {
  return dialect.sqlToQuery(fragment as never);
}

const TICKET_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID = '22222222-2222-2222-2222-222222222222';
const DEVICE_ID = '66666666-6666-6666-6666-666666666666';
const RUN_ID = '77777777-7777-7777-7777-777777777777';
const ALERT_ID = '88888888-8888-8888-8888-888888888888';

const { serviceMocks, dbState } = vi.hoisted(() => ({
  serviceMocks: {
    createTicket: vi.fn(),
    changeTicketStatus: vi.fn(),
    assignTicket: vi.fn(),
    addTicketComment: vi.fn(),
    addAiTriageNote: vi.fn(),
    applyAiFieldUpdates: vi.fn(),
    updateTicketFields: vi.fn(),
    linkAlertToTicket: vi.fn(),
    unlinkAlertFromTicket: vi.fn(),
    createTicketFromAlert: vi.fn(),
    editTicketComment: vi.fn(),
    deleteTicketComment: vi.fn(),
    moveTicketOrg: vi.fn(),
    revalidateTicketAssignee: vi.fn(),
  },
  dbState: {
    selectQueues: new Map<unknown, unknown[][]>(),
    txSelectQueues: new Map<unknown, unknown[][]>(),
    updateReturningQueue: [] as unknown[][],
    txInsertReturningQueue: [] as Array<unknown[] | Error>,
  },
}));

const topUpdateSetMock = vi.fn();
const topUpdateWhereMock = vi.fn();
const txSelectWhereMock = vi.fn();
const txSelectForMock = vi.fn();
const txInsertValuesMock = vi.fn();
const txUpdateSetMock = vi.fn();
const txUpdateWhereMock = vi.fn();
const deviceSelectWhereMock = vi.fn();

function awaitable(rows: unknown[], extra: Record<string, unknown> = {}) {
  return Object.assign(Promise.resolve(rows), extra);
}

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        leftJoin: vi.fn(() => ({
          where: vi.fn((w: unknown) => {
            deviceSelectWhereMock(w);
            return {
              limit: vi.fn(() => Promise.resolve((dbState.selectQueues.get(table) ?? []).shift() ?? [])),
            };
          }),
        })),
        where: vi.fn(() => ({
          // `.for('update')` on the result: #8972 W1's ticket row lock (link_device).
          limit: vi.fn(() => {
            const rows = (dbState.selectQueues.get(table) ?? []).shift() ?? [];
            return Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) });
          }),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((v: unknown) => {
        topUpdateSetMock(v);
        return {
          where: vi.fn((w: unknown) => {
            topUpdateWhereMock(w);
            return { returning: vi.fn(() => Promise.resolve(dbState.updateReturningQueue.shift() ?? [])) };
          }),
        };
      }),
    })),
    transaction: vi.fn(async (fn: (tx: unknown) => unknown) => {
      const tx = {
        select: vi.fn(() => ({
          from: vi.fn((table: unknown) => ({
            where: vi.fn((w: unknown) => {
              txSelectWhereMock(w);
              return {
                limit: vi.fn(() => {
                  const rows = (dbState.txSelectQueues.get(table) ?? []).shift() ?? [];
                  return awaitable(rows, {
                    for: vi.fn((mode: string) => { txSelectForMock(mode); return Promise.resolve(rows); }),
                  });
                }),
              };
            }),
          })),
        })),
        insert: vi.fn(() => ({
          values: vi.fn((v: unknown) => {
            txInsertValuesMock(v);
            return {
              returning: vi.fn(() => {
                const next = dbState.txInsertReturningQueue.shift();
                if (next instanceof Error) return Promise.reject(next);
                if (next) return Promise.resolve(next);
                // No canned value queued: echo back the id actually passed to
                // .values() — this is what lets a test prove the new row's id
                // (client-generated) really is what got written as the old
                // row's supersededBy, rather than a coincidentally-matching
                // fixture value.
                const insertedId = (v as { id?: string }).id;
                return Promise.resolve(insertedId ? [{ id: insertedId }] : []);
              }),
            };
          }),
        })),
        update: vi.fn(() => ({
          set: vi.fn((v: unknown) => {
            txUpdateSetMock(v);
            return { where: vi.fn((w: unknown) => { txUpdateWhereMock(w); return Promise.resolve(undefined); }) };
          }),
        })),
      };
      return fn(tx);
    }),
  },
}));

vi.mock('../middleware/auth', () => ({
  siteAccessCheck: (allowed: string[]) => (siteId?: string | null) => !!siteId && allowed.includes(siteId),
  isAiAgentPrincipal: (auth: { principal?: { kind?: string } }) => auth?.principal?.kind === 'ai_agent',
}));

vi.mock('../routes/tickets/siteScope', () => ({
  deviceInSiteScope: vi.fn().mockResolvedValue(true),
  ticketSiteScopeCondition: vi.fn().mockReturnValue(undefined),
}));

vi.mock('./permissions', () => ({
  getUserPermissions: vi.fn(),
  hasPermission: vi.fn(),
  PERMISSIONS: { TICKETS_MANAGE: { resource: 'tickets', action: 'manage' } },
}));

vi.mock('./ticketService', async () => {
  const actual = await vi.importActual<typeof import('./ticketService')>('./ticketService');
  return { ...actual, ...serviceMocks };
});

vi.mock('./timeEntryService', () => ({
  createTimeEntry: vi.fn(),
  startTimer: vi.fn(),
  stopTimer: vi.fn(),
  TimeEntryServiceError: class TimeEntryServiceError extends Error {},
}));

vi.mock('./ticketConfigService', () => ({
  findStatusByName: vi.fn(),
  listActiveStatusNames: vi.fn(),
}));

import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { registerTicketingTools } from './aiToolsTicketing';
import { createTimeEntry } from './timeEntryService';
import { alerts, tickets, devices, deviceHardware, ticketDrafts } from '../db/schema';

function getTool(): AiTool {
  const tools = new Map<string, AiTool>();
  registerTicketingTools(tools);
  const tool = tools.get('manage_tickets');
  if (!tool) throw new Error('manage_tickets not registered');
  return tool;
}

function queueSelect(table: unknown, rows: unknown[]) {
  if (!dbState.selectQueues.has(table)) dbState.selectQueues.set(table, []);
  dbState.selectQueues.get(table)!.push(rows);
}

function queueTxSelect(table: unknown, rows: unknown[]) {
  if (!dbState.txSelectQueues.has(table)) dbState.txSelectQueues.set(table, []);
  dbState.txSelectQueues.get(table)!.push(rows);
}

function makeAgentAuth(): AuthContext {
  return {
    principal: { kind: 'ai_agent', agentId: 'agent-1', runId: RUN_ID },
    user: { id: 'agent-1', email: 'agent+agent-1@breeze.internal', name: 'Triage Agent', isPlatformAdmin: false },
    token: null,
    partnerId: 'partner-1',
    orgId: ORG_ID,
    scope: 'organization',
    accessibleOrgIds: [ORG_ID],
    orgCondition: vi.fn(() => undefined),
    canAccessOrg: vi.fn(() => true),
  } as unknown as AuthContext;
}

function makeHumanAuth(): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: 'user-1', email: 'tech@example.com', name: 'Tech User', isPlatformAdmin: false },
    token: {} as AuthContext['token'],
    partnerId: 'partner-1',
    orgId: ORG_ID,
    scope: 'organization',
    accessibleOrgIds: [ORG_ID],
    orgCondition: vi.fn(() => undefined),
    canAccessOrg: vi.fn(() => true),
  } as unknown as AuthContext;
}

function accessibleTicket(overrides: Record<string, unknown> = {}) {
  return { id: TICKET_ID, orgId: ORG_ID, partnerId: 'partner-1', deviceId: null, categoryId: null, priority: 'normal', ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.selectQueues.clear();
  dbState.txSelectQueues.clear();
  dbState.updateReturningQueue.length = 0;
  dbState.txInsertReturningQueue.length = 0;
});

describe('link_device (P2-4, #4191)', () => {
  it('revalidates the assignee after a successful device link without attributing a synthetic user', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueSelect(devices, [{ id: DEVICE_ID }]);
    dbState.updateReturningQueue.push([{ id: TICKET_ID }]);
    await getTool().handler({ action: 'link_device', ticketId: TICKET_ID, hostname: 'WKS-042' }, makeAgentAuth());
    expect(serviceMocks.revalidateTicketAssignee).toHaveBeenCalledWith(TICKET_ID, expect.objectContaining({ kind: 'ai_agent' }));
    expect(serviceMocks.revalidateTicketAssignee.mock.invocationCallOrder[0]).toBeGreaterThan(topUpdateWhereMock.mock.invocationCallOrder[0]!);
  });

  it('links when exactly one device matches by hostname and the ticket is currently unlinked', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueSelect(devices, [{ id: DEVICE_ID }]);
    dbState.updateReturningQueue.push([{ id: TICKET_ID }]);

    const out = await getTool().handler(
      { action: 'link_device', ticketId: TICKET_ID, hostname: 'WKS-042' },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toEqual({ linked: true, deviceId: DEVICE_ID });
    const setArg = topUpdateSetMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(setArg.deviceId).toBe(DEVICE_ID);
    const provenanceSql = sqlOf(setArg.fieldProvenance);
    expect(provenanceSql.sql.toLowerCase()).toContain('||');
    const whereSql = sqlOf(topUpdateWhereMock.mock.calls[0]![0]);
    expect(whereSql.sql.toLowerCase()).toContain('"device_id" is null');

    // The device-matching query itself excludes ephemeral AND decommissioned
    // devices — never a sane link target (Minor fix, review round). Booleans
    // are parameterized by drizzle too, so this asserts column + params, not
    // a literal `= false` substring.
    const deviceWhereSql = sqlOf(deviceSelectWhereMock.mock.calls[0]![0]);
    expect(deviceWhereSql.sql.toLowerCase()).toContain('"is_ephemeral" = $');
    expect(deviceWhereSql.sql.toLowerCase()).toContain('"status" <> $');
    expect(deviceWhereSql.params).toEqual(expect.arrayContaining([false, 'decommissioned']));
  });

  it('#8972: refuses a merged tombstone under its row lock (TICKET_MERGED to the model, no write)', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueSelect(devices, [{ id: DEVICE_ID }]);
    queueSelect(tickets, [{ ...accessibleTicket(), id: TICKET_ID, mergedIntoTicketId: 'survivor-1' }]); // lockTicketForWrite

    const out = await getTool().handler(
      { action: 'link_device', ticketId: TICKET_ID, hostname: 'WKS-042' },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toMatchObject({ code: 'TICKET_MERGED', mergedIntoTicketId: 'survivor-1' });
    expect(topUpdateSetMock).not.toHaveBeenCalled();
  });

  it('is a no-op with reason "no_match" when zero devices match', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueSelect(devices, []);

    const out = await getTool().handler(
      { action: 'link_device', ticketId: TICKET_ID, hostname: 'GHOST-1' },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toEqual({ linked: false, reason: 'no_match' });
    expect(topUpdateSetMock).not.toHaveBeenCalled();
  });

  it('is a no-op with reason "multiple_matches" when more than one device matches', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueSelect(devices, [{ id: 'dev-a' }, { id: 'dev-b' }]);

    const out = await getTool().handler(
      { action: 'link_device', ticketId: TICKET_ID, hostname: 'AMBIGUOUS' },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toEqual({ linked: false, reason: 'multiple_matches' });
    expect(topUpdateSetMock).not.toHaveBeenCalled();
  });

  it('is a no-op with reason "already_linked" when the ticket already has a device', async () => {
    queueSelect(tickets, [accessibleTicket({ deviceId: 'existing-device' })]);
    queueSelect(devices, [{ id: DEVICE_ID }]);

    const out = await getTool().handler(
      { action: 'link_device', ticketId: TICKET_ID, hostname: 'WKS-042' },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toEqual({ linked: false, reason: 'already_linked' });
    expect(topUpdateSetMock).not.toHaveBeenCalled();
  });

  it('loses the race (CAS WHERE device_id IS NULL matches zero rows) => already_linked, never an error', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueSelect(devices, [{ id: DEVICE_ID }]);
    dbState.updateReturningQueue.push([]); // lost the race

    const out = await getTool().handler(
      { action: 'link_device', ticketId: TICKET_ID, hostname: 'WKS-042' },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toEqual({ linked: false, reason: 'already_linked' });
    expect(serviceMocks.revalidateTicketAssignee).not.toHaveBeenCalled();
  });

  it('requires hostname or serial', async () => {
    const out = await getTool().handler({ action: 'link_device', ticketId: TICKET_ID }, makeAgentAuth());
    expect(JSON.parse(out)).toEqual({ error: 'hostname or serial is required for link_device action' });
  });
});

describe('draft (P2-4, #4191)', () => {
  it('inserts a new active draft when there is no existing one, org_id pinned and run_id from the agent principal', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueTxSelect(ticketDrafts, []); // no existing active draft
    dbState.txInsertReturningQueue.push([{ id: 'draft-1' }]);

    const out = await getTool().handler(
      { action: 'draft', ticketId: TICKET_ID, kind: 'reply', content: 'Have you tried rebooting?' },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toEqual({ draft: { id: 'draft-1' } });
    const insertArg = txInsertValuesMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(insertArg).toMatchObject({ orgId: ORG_ID, ticketId: TICKET_ID, runId: RUN_ID, kind: 'reply' });
    expect(txUpdateSetMock).not.toHaveBeenCalled(); // nothing to supersede
  });

  it('supersedes an existing active draft of the same kind — serialized via SELECT ... FOR UPDATE', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueTxSelect(ticketDrafts, [{ id: 'old-draft' }]);
    // Deliberately NOT queuing a canned insert-returning value here: letting
    // the mock's default echo-the-inserted-id behavior fire is what proves
    // the id flowing into supersededBy is the REAL client-generated id, not
    // a fixture value that only coincidentally matches (review round fix —
    // the bug this catches: superseding AFTER insert instead of before).

    const out = await getTool().handler(
      { action: 'draft', ticketId: TICKET_ID, kind: 'resolution_note', content: 'Root cause: disk full.' },
      makeAgentAuth(),
    );

    // The lock must be a real FOR UPDATE, not a plain read — never a
    // vacuous mock-echo (CLAUDE.md): assert the code actually calls
    // `.for('update')` on the select chain AND, on compiled SQL, that the
    // WHERE clause names ticket_id/kind/state='active' (not some other
    // column, which would make the lock meaningless).
    expect(txSelectForMock).toHaveBeenCalledWith('update');
    // #8972 W1: the draft lock, then the ticket row lock (tombstone guard).
    expect(txSelectWhereMock).toHaveBeenCalledTimes(2);
    expect(sqlOf(txSelectWhereMock.mock.calls[1]![0]).sql).toContain('"tickets"."id" = $');
    const whereSql = sqlOf(txSelectWhereMock.mock.calls[0]![0]);
    expect(whereSql.sql.toLowerCase()).toContain('"ticket_id" = $');
    expect(whereSql.sql.toLowerCase()).toContain('"kind" = $');
    expect(whereSql.sql.toLowerCase()).toContain("\"state\" = $");
    expect(whereSql.params).toEqual([TICKET_ID, 'resolution_note', 'active']);

    // ORDERING (the actual bug): the old row must be superseded BEFORE the
    // new row is inserted, never the reverse — inserting first collides
    // with ticket_drafts_active_uq (a plain, non-deferrable partial unique
    // index) on every normal supersession, not just a genuine concurrent
    // race.
    expect(txUpdateSetMock).toHaveBeenCalledTimes(1);
    expect(txInsertValuesMock).toHaveBeenCalledTimes(1);
    const updateOrder = txUpdateSetMock.mock.invocationCallOrder[0]!;
    const insertOrder = txInsertValuesMock.mock.invocationCallOrder[0]!;
    expect(updateOrder).toBeLessThan(insertOrder);

    // The old draft is superseded, pointing at the new one — and that new
    // id is EXACTLY the id the INSERT actually wrote (not merely a fixture
    // that happens to match), and exactly what the caller gets back.
    const updateSetArg = txUpdateSetMock.mock.calls[0]![0] as Record<string, unknown>;
    const insertValuesArg = txInsertValuesMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(updateSetArg.state).toBe('superseded');
    expect(updateSetArg.supersededBy).toBe(insertValuesArg.id);
    expect(JSON.parse(out)).toEqual({ draft: { id: insertValuesArg.id } });

    const updateWhereSql = sqlOf(txUpdateWhereMock.mock.calls[0]![0]);
    expect(updateWhereSql.sql.toLowerCase()).toContain('"id" = $');
    expect(updateWhereSql.params).toContain('old-draft');
  });

  it('stores the reply class on a reply draft (W01, #12384)', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueTxSelect(ticketDrafts, []);
    dbState.txInsertReturningQueue.push([{ id: 'draft-1' }]);
    await getTool().handler(
      { action: 'draft', ticketId: TICKET_ID, kind: 'reply', content: 'Which printer?', replyClass: 'info_request' },
      makeAgentAuth(),
    );
    expect(txInsertValuesMock.mock.calls[0]![0]).toMatchObject({ kind: 'reply', replyClass: 'info_request' });
  });

  it('a pre-W01 intent with no replyClass stores other (W01, #12384)', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueTxSelect(ticketDrafts, []);
    dbState.txInsertReturningQueue.push([{ id: 'draft-1' }]);
    await getTool().handler({ action: 'draft', ticketId: TICKET_ID, kind: 'reply', content: 'Hello' }, makeAgentAuth());
    expect(txInsertValuesMock.mock.calls[0]![0]).toMatchObject({ replyClass: 'other' });
  });

  it('a resolution_note draft stores no class even when one is passed (W01, #12384)', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueTxSelect(ticketDrafts, []);
    dbState.txInsertReturningQueue.push([{ id: 'draft-1' }]);
    await getTool().handler(
      { action: 'draft', ticketId: TICKET_ID, kind: 'resolution_note', content: 'Disk full.', replyClass: 'status_update' },
      makeAgentAuth(),
    );
    expect(txInsertValuesMock.mock.calls[0]![0]).toMatchObject({ replyClass: null });
  });

  it('superseding a draft records outcome superseded with a time and no actor (W01, #12384)', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    queueTxSelect(ticketDrafts, [{ id: 'old-draft' }]);
    await getTool().handler({ action: 'draft', ticketId: TICKET_ID, kind: 'reply', content: 'Newer' }, makeAgentAuth());
    const set = txUpdateSetMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(set).toMatchObject({ state: 'superseded', outcome: 'superseded', outcomeAt: expect.any(Date) });
    expect(set).not.toHaveProperty('outcomeBy');
  });

  it('retries once on a partial-unique race (23505) and returns the winning row after a fresh read', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    // First attempt: no existing active draft observed, but the INSERT itself
    // loses the race against a concurrent writer (23505).
    queueTxSelect(ticketDrafts, []);
    dbState.txInsertReturningQueue.push(Object.assign(new Error('duplicate key'), { code: '23505' }));
    // Retry: now sees the concurrent winner as the existing active draft and supersedes it.
    queueTxSelect(ticketDrafts, [{ id: 'concurrent-winner' }]);
    dbState.txInsertReturningQueue.push([{ id: 'our-draft-after-retry' }]);

    const out = await getTool().handler(
      { action: 'draft', ticketId: TICKET_ID, kind: 'reply', content: 'retry content' },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toEqual({ draft: { id: 'our-draft-after-retry' } });
  });

  it('requires kind and content', async () => {
    const noKind = await getTool().handler({ action: 'draft', ticketId: TICKET_ID, content: 'x' }, makeAgentAuth());
    expect(JSON.parse(noKind)).toEqual({ error: 'kind (reply or resolution_note) is required for draft action' });

    const noContent = await getTool().handler({ action: 'draft', ticketId: TICKET_ID, kind: 'reply' }, makeAgentAuth());
    expect(JSON.parse(noContent)).toEqual({ error: 'content is required for draft action' });
  });
});

describe('update_fields routes ai_agent-principal calls to applyAiFieldUpdates, human calls unaffected (P2-4, #4191)', () => {
  it('ai_agent principal routes to applyAiFieldUpdates with expectedCurrent from the freshly-read ticket', async () => {
    queueSelect(tickets, [accessibleTicket({ categoryId: 'old-cat', priority: 'normal' })]);
    serviceMocks.applyAiFieldUpdates.mockResolvedValue({ priority: { applied: true } });

    const out = await getTool().handler(
      { action: 'update_fields', ticketId: TICKET_ID, fields: { priority: 'high' } },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toEqual({ fields: { priority: { applied: true } } });
    expect(serviceMocks.applyAiFieldUpdates).toHaveBeenCalledWith(
      TICKET_ID,
      ORG_ID,
      { priority: { value: 'high', expectedCurrent: 'normal' } },
      RUN_ID,
    );
    expect(serviceMocks.updateTicketFields).not.toHaveBeenCalled();
  });

  it('attended-chat (human user_session) is unaffected — still calls updateTicketFields', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    serviceMocks.updateTicketFields.mockResolvedValue({ id: TICKET_ID, subject: 'Updated' });

    const out = await getTool().handler(
      { action: 'update_fields', ticketId: TICKET_ID, fields: { subject: 'Updated' } },
      makeHumanAuth(),
    );

    expect(JSON.parse(out)).toEqual({ ticket: { id: TICKET_ID, subject: 'Updated' } });
    expect(serviceMocks.applyAiFieldUpdates).not.toHaveBeenCalled();
  });

  it('rejects an ai_agent update_fields call naming only unsupported fields', async () => {
    queueSelect(tickets, [accessibleTicket()]);

    const out = await getTool().handler(
      { action: 'update_fields', ticketId: TICKET_ID, fields: { subject: 'New subject' } },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toEqual({ error: 'An AI agent may only update categoryId and priority via update_fields' });
  });
});

describe('comment routes ai_agent-principal calls to addAiTriageNote (P2-4, #4191)', () => {
  it('ai_agent principal routes to addAiTriageNote, never addTicketComment', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    serviceMocks.addAiTriageNote.mockResolvedValue({ comment: { id: 'note-1' } });

    const out = await getTool().handler(
      { action: 'comment', ticketId: TICKET_ID, content: 'Investigating disk usage.' },
      makeAgentAuth(),
    );

    expect(JSON.parse(out)).toEqual({ comment: { id: 'note-1' } });
    // The acting agent is stamped as the note's origin principal; the run is its own column.
    expect(serviceMocks.addAiTriageNote).toHaveBeenCalledWith(TICKET_ID, RUN_ID, 'Investigating disk usage.', ORG_ID, undefined, 'agent-1');
    expect(serviceMocks.addTicketComment).not.toHaveBeenCalled();
  });

  it('attended-chat (human user_session) is unaffected — still calls addTicketComment', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    serviceMocks.addTicketComment.mockResolvedValue({ comment: { id: 'c-1' }, firstResponseStamped: false });

    const out = await getTool().handler(
      { action: 'comment', ticketId: TICKET_ID, content: 'Human note' },
      makeHumanAuth(),
    );

    expect(JSON.parse(out)).toEqual({ comment: { id: 'c-1' } });
    expect(serviceMocks.addAiTriageNote).not.toHaveBeenCalled();
  });

  it('#8972: a write that reaches a merged tombstone answers the model with the survivor (no thrown tool error)', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    const { TicketMergedError } = await import('./ticketMerge/errors');
    serviceMocks.addTicketComment.mockRejectedValue(new TicketMergedError(TICKET_ID, 'survivor-9'));

    const out = await getTool().handler(
      { action: 'comment', ticketId: TICKET_ID, content: 'Human note' },
      makeHumanAuth(),
    );

    expect(JSON.parse(out)).toMatchObject({ code: 'TICKET_MERGED', mergedIntoTicketId: 'survivor-9' });
  });
});

// #4209 (W03). `assign`, `update_status` and `create` call actorFrom(auth)
// unconditionally, and for an ai_agent principal `auth.user.id` is an
// `aiAgents.id` (attribution only — agentAuthContext.ts), never a `users` row.
// Writing it into tickets.assigned_to / created_by is a users-FK forge that
// would surface in production as a 23503. They refuse instead, loudly and by a
// stable error code, until agent attribution for assignment/status is designed.
describe('manage_tickets refuses the three users-FK actions for an ai_agent principal (#4209)', () => {
  const CASES = [
    { action: 'assign', input: { action: 'assign', ticketId: TICKET_ID, assigneeId: 'user-9' }, humanMock: 'assignTicket' },
    { action: 'update_status', input: { action: 'update_status', ticketId: TICKET_ID, status: 'resolved' }, humanMock: 'changeTicketStatus' },
    { action: 'create', input: { action: 'create', subject: 'Printer down', orgId: ORG_ID }, humanMock: 'createTicket' },
    // #7490 review: with a typed ai_agent actor these would no longer fail on
    // the users FK — they would succeed. Refused until agent attribution for
    // alert linking is designed, the same product decision as the three above.
    { action: 'link_alert', input: { action: 'link_alert', ticketId: TICKET_ID, alertId: ALERT_ID }, humanMock: 'linkAlertToTicket' },
    { action: 'unlink_alert', input: { action: 'unlink_alert', ticketId: TICKET_ID, alertId: ALERT_ID }, humanMock: 'unlinkAlertFromTicket' },
    { action: 'create_from_alert', input: { action: 'create_from_alert', alertId: ALERT_ID }, humanMock: 'createTicketFromAlert' },
  ] as const;

  for (const { action, input, humanMock } of CASES) {
    it(`${action} returns a typed refusal and writes nothing`, async () => {
      // Queue a visible ticket anyway: the refusal must fire even when every
      // other precondition is satisfiable, so a green here is not "the lookup
      // happened to miss".
      queueSelect(tickets, [accessibleTicket()]);

      const out = await getTool().handler(input as Record<string, unknown>, makeAgentAuth());

      const parsed = JSON.parse(out);
      expect(parsed).toEqual({ error: 'agent_principal_unsupported_action', action });
      // Guards the classifier contract in aiAgentSdkTools.ts: a payload
      // carrying `success`/`data`/`configured` is EXEMPTED from being flagged
      // as a tool error, which would log this refusal as an ordinary success.
      expect(parsed).not.toHaveProperty('success');
      expect(parsed).not.toHaveProperty('data');
      expect(parsed).not.toHaveProperty('configured');
      expect(serviceMocks[humanMock]).not.toHaveBeenCalled();
      expect(topUpdateSetMock).not.toHaveBeenCalled();
      expect(txInsertValuesMock).not.toHaveBeenCalled();
    });

    it(`${action} still works for a user_session principal`, async () => {
      queueSelect(tickets, [accessibleTicket()]);
      queueSelect(alerts, [{ id: ALERT_ID, orgId: ORG_ID, deviceId: null }]);
      serviceMocks[humanMock].mockResolvedValue({ id: TICKET_ID });

      const out = await getTool().handler(input as Record<string, unknown>, makeHumanAuth());

      expect(JSON.parse(out)).not.toMatchObject({ error: 'agent_principal_unsupported_action' });
      expect(serviceMocks[humanMock]).toHaveBeenCalledTimes(1);
    });
  }
});

// Tool catalog W04 (#5219): a flow principal has no agent id (the ai_agent
// TicketActor and triage lane) and no users row (the user TicketActor), so
// every manage_tickets WRITE refuses it before any lookup or write — including
// the comment/update_fields actions that have an AGENT design.
describe('manage_tickets refuses ticket writes for a flow principal (W04 #5219)', () => {
  const flowAuth = {
    ...makeAgentAuth(),
    principal: { kind: 'flow', flowId: 'flow-1', runId: RUN_ID },
    user: { id: 'flow-1', email: 'flow+flow-1@breeze.internal', name: 'Nightly cleanup', isPlatformAdmin: false },
  } as unknown as AuthContext;

  for (const input of [
    { action: 'create', subject: 'Printer down', orgId: ORG_ID },
    { action: 'comment', ticketId: TICKET_ID, content: 'note' },
    { action: 'update_fields', ticketId: TICKET_ID, fields: { priority: 'high' } },
    { action: 'assign', ticketId: TICKET_ID, assigneeId: 'user-9' },
    { action: 'update_status', ticketId: TICKET_ID, status: 'resolved' },
  ]) {
    it(`${input.action} returns a typed flow refusal and writes nothing`, async () => {
      queueSelect(tickets, [accessibleTicket()]);
      const parsed = JSON.parse(await getTool().handler(input as Record<string, unknown>, flowAuth));
      expect(parsed).toEqual({ error: 'flow_principal_unsupported_action', action: input.action });
      expect(topUpdateSetMock).not.toHaveBeenCalled();
      expect(txInsertValuesMock).not.toHaveBeenCalled();
    });
  }
});

// -----------------------------------------------------------------------------
// #4177 (W04): log_time_entry and the agent principal.
//
// A time entry is OWNED by a real technician (`time_entries.user_id` is a
// users FK, NOT NULL). An agent may PROPOSE one (an action_intents row) but
// never create one inline — `timeEntryActorFrom(auth).userId` would be the
// agent's synthetic id, a guaranteed 23503. The release path swaps in the
// APPROVER's auth and marks the call via `context.approverRelease`, which is
// what stamps `source: 'ai_suggested'`.
// -----------------------------------------------------------------------------
describe('log_time_entry ownership (#4177, W04)', () => {
  const block = { action: 'log_time_entry', ticketId: TICKET_ID, startedAt: '2026-06-11T09:00:00Z', endedAt: '2026-06-11T09:15:00Z' };

  it('an agent principal calling log_time_entry directly (not via release) is refused', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    const out = await getTool().handler(block, makeAgentAuth());
    expect(JSON.parse(out)).toEqual({ error: 'agent_principal_requires_intent_release', action: 'log_time_entry' });
    expect(createTimeEntry).not.toHaveBeenCalled();
  });

  it('a released proposal runs as the approver with source ai_suggested', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    vi.mocked(createTimeEntry).mockResolvedValueOnce({ id: 'te-1', orgId: ORG_ID, currencyCode: 'USD', durationMinutes: 15 } as never);
    const approver = makeHumanAuth();

    const out = await getTool().handler(block, approver, { actionIntentId: 'intent-1', approverRelease: { approverUserId: 'user-1' } });

    expect(JSON.parse(out)).toMatchObject({ timeEntry: { id: 'te-1' } });
    expect(createTimeEntry).toHaveBeenCalledWith(
      expect.objectContaining({ ticketId: TICKET_ID }),
      expect.objectContaining({ userId: 'user-1', manageAll: false }),
      { source: 'ai_suggested' },
    );
  });

  it('a released proposal whose auth is not the approver is refused (never writes under a mismatched owner)', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    const out = await getTool().handler(block, makeHumanAuth(), { actionIntentId: 'intent-1', approverRelease: { approverUserId: 'someone-else' } });
    expect(JSON.parse(out)).toEqual({ error: 'approver_auth_mismatch', action: 'log_time_entry' });
    expect(createTimeEntry).not.toHaveBeenCalled();
  });

  it('a human calling log_time_entry directly keeps source manual', async () => {
    queueSelect(tickets, [accessibleTicket()]);
    vi.mocked(createTimeEntry).mockResolvedValueOnce({ id: 'te-2', orgId: ORG_ID, currencyCode: 'USD', durationMinutes: 15 } as never);
    await getTool().handler(block, makeHumanAuth());
    expect(createTimeEntry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: 'user-1' }), { source: 'manual' });
  });
});
