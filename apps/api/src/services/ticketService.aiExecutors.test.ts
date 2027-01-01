import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// P2-4 (#4191). Real drizzle-orm + REAL schema throughout this suite
// (deliberately NOT mocked, unlike ticketService.test.ts's flat-string
// `../db/schema` mock) — the CAS predicate in `applyAiFieldUpdates` is
// security/correctness-critical (it is the ONLY thing standing between an
// autonomous AI write and clobbering a human-set field or a concurrent
// change), so it is asserted on COMPILED SQL via
// `new PgDialect().sqlToQuery(...)`, matching `deviceUninstallDrain.test.ts`'s
// precedent and the vacuous-Drizzle-assertion rule (CLAUDE.md): a mock that
// only echoes back whatever `.set()` was called with would pass identically
// whether the code wrote `IS NOT DISTINCT FROM` or `=`, or compared the
// wrong column.
const dialect = new PgDialect();
function sqlOf(fragment: unknown) {
  return dialect.sqlToQuery(fragment as never);
}

const { emitMock, auditMock, dbState } = vi.hoisted(() => ({
  emitMock: vi.fn().mockResolvedValue(undefined),
  auditMock: vi.fn().mockResolvedValue(undefined),
  dbState: {
    // table identity -> queue of row-arrays, shifted per select call.
    selectQueues: new Map<unknown, unknown[][]>(),
    updateReturningQueue: [] as unknown[][],
    insertReturningQueue: [] as Array<unknown[] | Error>,
  },
}));

vi.mock('./ticketEvents', () => ({ emitTicketEvent: emitMock }));
vi.mock('./auditService', () => ({ createAuditLogAsync: auditMock }));

// #8972 W0: writers lock the ticket row first; the lock helper has its own tests, so
// here it echoes the ticket back (same org as the fixtures) and records the id.
const { lockMock } = vi.hoisted(() => ({
  lockMock: vi.fn(async (_tx: unknown, id: string) => ({
    id, orgId: '22222222-2222-2222-2222-222222222222', partnerId: 'p-1', status: 'open', deletedAt: null, workKind: 'support',
  })),
}));
vi.mock('./ticketRowLock', () => ({ lockTicketForWrite: lockMock, lockTicketsForWrite: vi.fn(async () => new Map()) }));
const setMock = vi.fn();
const updateWhereMock = vi.fn();
const insertValuesMock = vi.fn();
const selectWhereMock = vi.fn();

vi.mock('../db', () => {
  const dbMock: Record<string, unknown> = {
    // #4209 (W03): addAiTriageNote wraps its insert in db.transaction() (a
    // SAVEPOINT) so the unique-violation recovery is not run on a transaction
    // postgres.js has already marked aborted. The callback receives the same
    // builder surface, so handing it `dbMock` keeps the insert queue shared
    // and lets the queued 23505 propagate exactly as the real driver's would.
    transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(dbMock)),
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn((w: unknown) => {
          selectWhereMock(w);
          return {
            limit: vi.fn(() => {
              const queue = dbState.selectQueues.get(table) ?? [];
              return Promise.resolve(queue.shift() ?? []);
            }),
          };
        }),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((v: unknown) => {
        setMock(v);
        return {
          where: vi.fn((w: unknown) => {
            updateWhereMock(w);
            return {
              returning: vi.fn(() => Promise.resolve(dbState.updateReturningQueue.shift() ?? [])),
            };
          }),
        };
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((v: unknown) => {
        insertValuesMock(v);
        return {
          returning: vi.fn(() => {
            const next = dbState.insertReturningQueue.shift();
            if (next instanceof Error) return Promise.reject(next);
            return Promise.resolve(next ?? []);
          }),
        };
      }),
    })),
  };
  return {
    // The real one waits for the commit; with no context held it runs the work at once, as here.
    runAfterDbContextCommit: (_label: string, work: () => unknown) => { void work(); },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    db: dbMock,
  };
});

import { tickets, ticketComments, ticketCategories } from '../db/schema';
import {
  addAiTicketNote,
  addAiTriageNote,
  applyAiFieldUpdates,
  updateTicketFields,
  TicketServiceError,
  type TicketActor,
} from './ticketService';

function queueSelect(table: unknown, rows: unknown[]) {
  if (!dbState.selectQueues.has(table)) dbState.selectQueues.set(table, []);
  dbState.selectQueues.get(table)!.push(rows);
}

beforeEach(() => {
  vi.clearAllMocks();
  dbState.selectQueues.clear();
  dbState.updateReturningQueue.length = 0;
  dbState.insertReturningQueue.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

const TICKET_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID = '22222222-2222-2222-2222-222222222222';
const PARTNER_ID = '33333333-3333-3333-3333-333333333333';
const CATEGORY_ID = '44444444-4444-4444-4444-444444444444';
const RUN_ID = '55555555-5555-5555-5555-555555555555';

describe('applyAiFieldUpdates — CAS predicate (P2-4, #4191)', () => {
  it('compiles a CAS predicate requiring both value-unchanged (IS NOT DISTINCT FROM) and no human stamp', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    queueSelect(ticketCategories, [{ id: CATEGORY_ID, partnerId: PARTNER_ID, responseSlaMinutes: null, resolutionSlaMinutes: null }]);
    dbState.updateReturningQueue.push([{ categoryId: CATEGORY_ID, priority: 'high', fieldProvenance: { categoryId: 'ai_agent', priority: 'ai_agent' } }]);

    await applyAiFieldUpdates(
      TICKET_ID,
      ORG_ID,
      {
        categoryId: { value: CATEGORY_ID, expectedCurrent: null },
        priority: { value: 'high', expectedCurrent: 'normal' },
      },
      RUN_ID,
    );

    const setArg = setMock.mock.calls[0]![0] as Record<string, unknown>;
    const categorySql = sqlOf(setArg.categoryId).sql.toLowerCase();
    expect(categorySql).toContain('case when');
    expect(categorySql).toContain('is not distinct from');
    expect(categorySql).toContain('coalesce');
    expect(categorySql).toContain("not in ('user', 'service_principal')");

    const provenanceSql = sqlOf(setArg.fieldProvenance).sql.toLowerCase();
    expect(provenanceSql).toContain('||');
    expect(provenanceSql).toContain('case when');

    const whereSql = sqlOf(updateWhereMock.mock.calls[0]![0]);
    expect(whereSql.sql.toLowerCase()).toContain('"org_id" = $');
  });

  it('CAS skips a human-set field: DB reports the value unchanged and provenance still "user"', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    queueSelect(ticketCategories, [{ id: CATEGORY_ID, partnerId: PARTNER_ID, responseSlaMinutes: null, resolutionSlaMinutes: null }]);
    // DB simulates: the CASE WHEN did NOT fire — category_id stayed at its
    // prior human-set value, and field_provenance was left untouched ('user').
    dbState.updateReturningQueue.push([{ categoryId: 'human-chosen-category', priority: 'normal', fieldProvenance: { categoryId: 'user' } }]);

    const result = await applyAiFieldUpdates(
      TICKET_ID,
      ORG_ID,
      { categoryId: { value: CATEGORY_ID, expectedCurrent: 'human-chosen-category' } },
      RUN_ID,
    );

    expect(result.categoryId).toEqual({ applied: false, skipped: 'human_set' });
  });

  it('CAS skips on a concurrent value change: expectedCurrent no longer matches, provenance is not "user"', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    // DB simulates: someone else's concurrent AI/system write already moved
    // priority away from what this caller expected; provenance stayed 'ai_agent'
    // (not 'user'), so this is a concurrent-change skip, not a human_set skip.
    dbState.updateReturningQueue.push([{ categoryId: null, priority: 'urgent', fieldProvenance: { priority: 'ai_agent' } }]);

    const result = await applyAiFieldUpdates(
      TICKET_ID,
      ORG_ID,
      { priority: { value: 'high', expectedCurrent: 'normal' } },
      RUN_ID,
    );

    expect(result.priority).toEqual({ applied: false, skipped: 'concurrent_change' });
  });

  it('applies when the CAS condition holds (DB reports the new value + ai_agent stamp)', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.updateReturningQueue.push([{ categoryId: null, priority: 'high', fieldProvenance: { priority: 'ai_agent' } }]);

    const result = await applyAiFieldUpdates(
      TICKET_ID,
      ORG_ID,
      { priority: { value: 'high', expectedCurrent: 'normal' } },
      RUN_ID,
    );

    expect(result.priority).toEqual({ applied: true });
  });

  it('validates categoryId against ticket_categories for the ticket\'s PARTNER before writing', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    // Category belongs to a DIFFERENT partner — must fail closed, never reach the UPDATE.
    queueSelect(ticketCategories, [{ id: CATEGORY_ID, partnerId: 'other-partner', responseSlaMinutes: null, resolutionSlaMinutes: null }]);

    await expect(
      applyAiFieldUpdates(TICKET_ID, ORG_ID, { categoryId: { value: CATEGORY_ID, expectedCurrent: null } }, RUN_ID),
    ).rejects.toThrow(TicketServiceError);
    expect(setMock).not.toHaveBeenCalled();
  });

  it('404s when the ticket is not found in the given org (tenancy guard)', async () => {
    queueSelect(tickets, []);
    await expect(
      applyAiFieldUpdates(TICKET_ID, ORG_ID, { priority: { value: 'high', expectedCurrent: 'normal' } }, RUN_ID),
    ).rejects.toThrow(TicketServiceError);
  });

  it('409s when the UPDATE matches zero rows (ticket disappeared mid-flight)', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.updateReturningQueue.push([]);
    await expect(
      applyAiFieldUpdates(TICKET_ID, ORG_ID, { priority: { value: 'high', expectedCurrent: 'normal' } }, RUN_ID),
    ).rejects.toThrow(TicketServiceError);
  });

  it('leaves an unproposed field out of the write entirely (only the proposed field is set)', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.updateReturningQueue.push([{ categoryId: null, priority: 'high', fieldProvenance: {} }]);

    await applyAiFieldUpdates(TICKET_ID, ORG_ID, { priority: { value: 'high', expectedCurrent: 'normal' } }, RUN_ID);

    const setArg = setMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(setArg.categoryId).toBeUndefined();
    expect(sqlOf(setArg.fieldProvenance).sql).not.toContain('categoryId');
  });
});

/**
 * #4466. The CAS predicate proves only that the field has not MOVED since the
 * caller observed it — it says nothing about whether the AI is actually
 * changing anything. So an AI that merely re-asserts the value already on the
 * ticket used to satisfy the predicate and stamp `field_provenance` to
 * 'ai_agent' anyway. On a field a human set through a path that left no
 * provenance entry (the stamp COALESCEs to '' and sails past the `NOT IN ('user', 'service_principal')`
 * guard), that silently transferred ownership of a human's value to the AI —
 * exactly the guarantee the provenance guard exists to provide.
 *
 * The guard is a distinctness check against the PROPOSED value, folded into
 * the same predicate that drives the field write, so the stamp and the write
 * can never drift apart. Asserted on compiled SQL for the reason the suite
 * header gives: a mock that echoes `.set()` back cannot tell a real predicate
 * from a missing one.
 */
describe('applyAiFieldUpdates — a same-value confirmation must not take ownership (#4466)', () => {
  /** The `field_provenance || CASE ... END` arm that stamps `field`. */
  function provenanceArm(fragment: unknown, field: 'categoryId' | 'priority') {
    const compiled = sqlOf(fragment);
    // Each arm is its own `||` operand, and neither a jsonb literal nor
    // `->>` contains `||`, so splitting on it isolates them cleanly.
    const arm = compiled.sql.split('||').find((part) => part.includes(`'{"${field}":"ai_agent"}'`));
    expect(arm, `no provenance arm for ${field} in: ${compiled.sql}`).toBeDefined();
    return { arm: arm!, params: compiled.params };
  }

  /** The value a `$n` placeholder inside `arm` is bound to. */
  function boundValue(arm: string, params: unknown[], pattern: RegExp) {
    const match = pattern.exec(arm);
    expect(match, `expected ${pattern} in: ${arm}`).not.toBeNull();
    return params[Number(match![1]) - 1];
  }

  const NOT_DISTINCT = /"priority" is not distinct from \$(\d+)/i;
  const DISTINCT = /"priority" is distinct from \$(\d+)/i;

  it('does not stamp provenance when the proposed priority is the value already on the ticket', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    // The ticket already sits at 'high' with NO provenance entry for it — a
    // human set it via a path that never stamped, so the `NOT IN ('user', 'service_principal')` guard
    // alone cannot protect it. The AI re-proposes the same 'high'.
    dbState.updateReturningQueue.push([{ categoryId: null, priority: 'high', fieldProvenance: {} }]);

    const result = await applyAiFieldUpdates(
      TICKET_ID,
      ORG_ID,
      { priority: { value: 'high', expectedCurrent: 'high' } },
      RUN_ID,
    );

    const { arm, params } = provenanceArm((setMock.mock.calls[0]![0] as Record<string, unknown>).fieldProvenance, 'priority');
    // The CAS half and the human guard both survive...
    expect(arm.toLowerCase()).toContain('is not distinct from');
    expect(arm.toLowerCase()).toContain("not in ('user', 'service_principal')");
    // ...and both comparisons bind the SAME value, which makes the predicate
    // `x IS NOT DISTINCT FROM 'high' AND x IS DISTINCT FROM 'high'`
    // unsatisfiable: Postgres cannot reach the stamp on this call at all.
    expect(boundValue(arm, params, NOT_DISTINCT)).toBe('high');
    expect(boundValue(arm, params, DISTINCT)).toBe('high');

    // ...and the caller still sees the field as being in the desired state —
    // a confirmation is not a concurrent-change skip.
    expect(result.priority).toEqual({ applied: true });
  });

  it('still stamps ai_agent when the proposed priority is a real change', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.updateReturningQueue.push([{ categoryId: null, priority: 'urgent', fieldProvenance: { priority: 'ai_agent' } }]);

    const result = await applyAiFieldUpdates(
      TICKET_ID,
      ORG_ID,
      { priority: { value: 'urgent', expectedCurrent: 'normal' } },
      RUN_ID,
    );

    const { arm, params } = provenanceArm((setMock.mock.calls[0]![0] as Record<string, unknown>).fieldProvenance, 'priority');
    // The distinctness guard compares against the PROPOSED value, not the
    // observed one — comparing against `expectedCurrent` would be the same
    // tautology the CAS half already covers and would never block anything.
    expect(boundValue(arm, params, NOT_DISTINCT)).toBe('normal');
    expect(boundValue(arm, params, DISTINCT)).toBe('urgent');

    expect(result.priority).toEqual({ applied: true });
  });

  it('gates the categoryId stamp on a real change too', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    queueSelect(ticketCategories, [{ id: CATEGORY_ID, partnerId: PARTNER_ID, responseSlaMinutes: null, resolutionSlaMinutes: null }]);
    dbState.updateReturningQueue.push([{ categoryId: CATEGORY_ID, priority: 'normal', fieldProvenance: {} }]);

    await applyAiFieldUpdates(
      TICKET_ID,
      ORG_ID,
      { categoryId: { value: CATEGORY_ID, expectedCurrent: CATEGORY_ID } },
      RUN_ID,
    );

    const { arm, params } = provenanceArm((setMock.mock.calls[0]![0] as Record<string, unknown>).fieldProvenance, 'categoryId');
    expect(boundValue(arm, params, /"category_id" is not distinct from \$(\d+)/i)).toBe(CATEGORY_ID);
    expect(boundValue(arm, params, /"category_id" is distinct from \$(\d+)/i)).toBe(CATEGORY_ID);
  });

  it('stamps only the field that really changed when one arm confirms and the other changes', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    queueSelect(ticketCategories, [{ id: CATEGORY_ID, partnerId: PARTNER_ID, responseSlaMinutes: null, resolutionSlaMinutes: null }]);
    dbState.updateReturningQueue.push([{ categoryId: CATEGORY_ID, priority: 'urgent', fieldProvenance: { priority: 'ai_agent' } }]);

    const result = await applyAiFieldUpdates(
      TICKET_ID,
      ORG_ID,
      {
        // categoryId is a no-op confirmation; priority is a real change.
        categoryId: { value: CATEGORY_ID, expectedCurrent: CATEGORY_ID },
        priority: { value: 'urgent', expectedCurrent: 'normal' },
      },
      RUN_ID,
    );

    // Both arms are concatenated into ONE fragment, so their `$n` placeholders
    // are numbered across the whole statement — the case most likely to expose
    // a param-index or arm-ordering mistake, and the reason each arm is
    // resolved back to its bound value rather than matched as a bare string.
    const provenance = (setMock.mock.calls[0]![0] as Record<string, unknown>).fieldProvenance;

    const category = provenanceArm(provenance, 'categoryId');
    expect(boundValue(category.arm, category.params, /"category_id" is not distinct from \$(\d+)/i)).toBe(CATEGORY_ID);
    expect(boundValue(category.arm, category.params, /"category_id" is distinct from \$(\d+)/i)).toBe(CATEGORY_ID);

    const priority = provenanceArm(provenance, 'priority');
    expect(boundValue(priority.arm, priority.params, NOT_DISTINCT)).toBe('normal');
    expect(boundValue(priority.arm, priority.params, DISTINCT)).toBe('urgent');

    expect(result).toEqual({ categoryId: { applied: true }, priority: { applied: true } });
  });

  /**
   * Two claims in one, because they are easy to conflate: the outcome is
   * derived from the RETURNING row, so `applied: true` means "the field holds
   * the proposed value" and never "this call wrote it" (that half holds with
   * or without the fix) — while the predicate that would stamp the field is
   * unsatisfiable twice over (that half is #4466 and fails on revert). This is
   * the shape a future reader is most likely to misread as "the AI took the
   * field", so both halves are pinned together.
   */
  it('reports applied:true — never a human_set skip — when a user-stamped field already holds the proposed value', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.updateReturningQueue.push([{ categoryId: null, priority: 'high', fieldProvenance: { priority: 'user' } }]);

    const result = await applyAiFieldUpdates(
      TICKET_ID,
      ORG_ID,
      { priority: { value: 'high', expectedCurrent: 'high' } },
      RUN_ID,
    );

    expect(result.priority).toEqual({ applied: true });
    // ...and `applied: true` here is emphatically NOT the AI taking the field:
    // the predicate that gates the stamp fails twice over — the human guard
    // AND the same-value guard — so Postgres cannot reach it.
    const { arm, params } = provenanceArm((setMock.mock.calls[0]![0] as Record<string, unknown>).fieldProvenance, 'priority');
    expect(arm.toLowerCase()).toContain("not in ('user', 'service_principal')");
    expect(boundValue(arm, params, NOT_DISTINCT)).toBe('high');
    expect(boundValue(arm, params, DISTINCT)).toBe('high');
  });
});

describe('addAiTriageNote — AI-origin internal comment (P2-4, #4191)', () => {
  it('inserts an internal, non-public comment with no users-FK id and the AI origin columns stamped', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.insertReturningQueue.push([{ id: 'comment-1' }]);

    const result = await addAiTriageNote(TICKET_ID, RUN_ID, 'The disk is at 95% capacity.', ORG_ID);

    expect(result).toEqual({ comment: { id: 'comment-1' } });
    expect(lockMock).toHaveBeenCalledWith(expect.anything(), TICKET_ID); // #8972 W0: ticket locked first
    const insertArg = insertValuesMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(insertArg).toMatchObject({
      ticketId: TICKET_ID,
      userId: null,
      portalUserId: null,
      authorType: 'ai_agent',
      commentType: 'internal',
      isPublic: false,
      originPrincipalKind: 'ai_agent',
      agentRunId: RUN_ID,
    });
  });

  it('emits ticket.commented — the loop guard is origin-based, not a suppression of this event', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.insertReturningQueue.push([{ id: 'comment-1' }]);

    await addAiTriageNote(TICKET_ID, RUN_ID, 'note', ORG_ID);

    expect(emitMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'ticket.commented', ticketId: TICKET_ID }));
  });

  it('is idempotent per run: a unique-violation retry returns the EXISTING row instead of erroring', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.insertReturningQueue.push(Object.assign(new Error('duplicate key'), { code: '23505' }));
    queueSelect(ticketComments, [{ id: 'existing-comment' }]);

    const result = await addAiTriageNote(TICKET_ID, RUN_ID, 'note', ORG_ID);

    expect(result).toEqual({ comment: { id: 'existing-comment' } });
    // Must not have emitted a SECOND ticket.commented for the duplicate attempt.
    expect(emitMock).not.toHaveBeenCalled();
  });

  it('404s when the ticket does not belong to the given org (tenancy guard)', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: 'some-other-org', partnerId: PARTNER_ID }]);
    await expect(addAiTriageNote(TICKET_ID, RUN_ID, 'note', ORG_ID)).rejects.toThrow(TicketServiceError);
  });
});

describe('addAiTicketNote — one AI note per run per purpose (#4176 W04)', () => {
  it('stamps the purpose on the row and in the audit details, and reports created', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.insertReturningQueue.push([{ id: 'comment-f' }]);

    const result = await addAiTicketNote({ ticketId: TICKET_ID, runId: RUN_ID, orgId: ORG_ID, content: 'findings', purpose: 'findings' });

    expect(result).toEqual({ comment: { id: 'comment-f' }, created: true });
    expect(insertValuesMock.mock.calls[0]![0]).toMatchObject({ aiNotePurpose: 'findings', agentRunId: RUN_ID, isPublic: false });
  });

  it('a retry recovers ITS OWN purpose only: the recovery select is keyed on (run, purpose)', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.insertReturningQueue.push(Object.assign(new Error('duplicate key'), { code: '23505' }));
    queueSelect(ticketComments, [{ id: 'existing-findings' }]);

    const result = await addAiTicketNote({ ticketId: TICKET_ID, runId: RUN_ID, orgId: ORG_ID, content: 'again', purpose: 'findings' });

    expect(result).toEqual({ comment: { id: 'existing-findings' }, created: false });
    expect(emitMock).not.toHaveBeenCalled();
    const recovery = sqlOf(selectWhereMock.mock.calls.at(-1)![0]);
    expect(recovery.sql).toContain('coalesce("ticket_comments"."ai_note_purpose", \'triage\') =');
    expect(recovery.params).toEqual(expect.arrayContaining([RUN_ID, 'ai_agent', 'findings']));
  });

  it('addAiTriageNote delegates with purpose triage and keeps its old return shape', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.insertReturningQueue.push([{ id: 'comment-t' }]);

    expect(await addAiTriageNote(TICKET_ID, RUN_ID, 'note', ORG_ID)).toEqual({ comment: { id: 'comment-t' } });
    expect(insertValuesMock.mock.calls[0]![0]).toMatchObject({ aiNotePurpose: 'triage' });
  });
});

describe('updateTicketFields — field_provenance stamped in the same UPDATE (P2-4, #4191)', () => {
  const actor: TicketActor = { kind: 'user', userId: 'user-1', name: 'Tess Tech' };

  it('stamps field_provenance for every changed field, in the SAME .set() call as the field write', async () => {
    queueSelect(tickets, [{
      id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID, subject: 'old subject',
      description: null, categoryId: null, priority: 'normal', dueDate: null,
      responseSlaMinutes: null, resolutionSlaMinutes: null, deviceId: null, tags: [],
    }]);
    dbState.updateReturningQueue.push([{ id: TICKET_ID, subject: 'new subject', orgId: ORG_ID, partnerId: PARTNER_ID }]);

    await updateTicketFields(TICKET_ID, { subject: 'new subject' }, actor);

    // Exactly ONE .set() call carries BOTH the field write and its provenance
    // stamp — not two separate statements (would defeat "in the same
    // transaction/statement" for the human-set-field authority).
    expect(setMock).toHaveBeenCalledTimes(1);
    const setArg = setMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(setArg.subject).toBe('new subject');
    const provenanceSql = sqlOf(setArg.fieldProvenance);
    expect(provenanceSql.sql.toLowerCase()).toContain('||');
    expect(provenanceSql.params).toContain(JSON.stringify({ subject: 'user' }));
  });

  it('defaults principalKind to "user" when the actor does not specify one', async () => {
    queueSelect(tickets, [{
      id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID, subject: 'old subject',
      description: null, categoryId: null, priority: 'normal', dueDate: null,
      responseSlaMinutes: null, resolutionSlaMinutes: null, deviceId: null, tags: [],
    }]);
    dbState.updateReturningQueue.push([{ id: TICKET_ID, subject: 'new subject' }]);

    await updateTicketFields(TICKET_ID, { subject: 'new subject' }, actor);

    const setArg = setMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(sqlOf(setArg.fieldProvenance).params).toContain(JSON.stringify({ subject: 'user' }));
  });
});

// #4209 (W03) — the autonomous private-note lane writes without a human in the
// loop, so the audit row IS the compliance artefact. Asserted on the real
// `createAuditLogAsync` argument (the module is mocked at the top of this file),
// not on a spy that would pass for any shape.
describe('addAiTriageNote audit trail (#4209, W03)', () => {
  it('writes an ai_agent-actor audit row naming the run', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.insertReturningQueue.push([{ id: 'comment-1' }]);

    await addAiTriageNote(TICKET_ID, RUN_ID, 'note', ORG_ID, 'Helpdesk Agent');

    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0]![0]).toMatchObject({
      orgId: ORG_ID,
      actorType: 'ai_agent',
      actorId: RUN_ID,
      action: 'ticket.comment',
      resourceType: 'ticket',
      resourceId: TICKET_ID,
      initiatedBy: 'ai',
      result: 'success',
      details: expect.objectContaining({
        commentId: 'comment-1',
        agentRunId: RUN_ID,
        isInternal: true,
        isPublic: false,
      }),
    });
  });

  it('audits BEFORE the non-transactional side effects, so an outbox failure cannot lose the audit row', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.insertReturningQueue.push([{ id: 'comment-1' }]);

    const order: string[] = [];
    auditMock.mockImplementation(async () => { order.push('audit'); });
    emitMock.mockImplementation(async () => { order.push('emit'); });

    await addAiTriageNote(TICKET_ID, RUN_ID, 'note', ORG_ID);

    // The comment row is already durably committed by the time any of these
    // run. writeTicketOutbox can throw for reasons that are NOT unique
    // violations; if it ran first, that throw would skip the audit and leave a
    // committed autonomous note with no compliance record — while a retry
    // would return the existing row as a clean success.
    expect(order[0]).toBe('audit');
    expect(order).toContain('emit');
  });

  it('does not double-audit when the idempotent retry returns the existing row', async () => {
    queueSelect(tickets, [{ id: TICKET_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]);
    dbState.insertReturningQueue.push(Object.assign(new Error('duplicate key'), { code: '23505' }));
    queueSelect(ticketComments, [{ id: 'existing-comment' }]);

    await addAiTriageNote(TICKET_ID, RUN_ID, 'note', ORG_ID);

    expect(auditMock).not.toHaveBeenCalled();
  });
});
