import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const dbMocks = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../db', () => {
  const chain = () => {
    const c: any = {};
    for (const m of [
      'select',
      'from',
      'where',
      'limit',
      'orderBy',
      'innerJoin',
      'leftJoin',
      'insert',
      'values',
      'update',
      'set',
      'delete',
      'returning',
      'groupBy',
      'execute',
      'for', // #8972 W0: lockTicketForWrite ends in .for('update')
    ]) {
      c[m] = vi.fn(() => c);
    }
    c.then = (res: (v: unknown) => void) => res(dbMocks.rows.shift() ?? []);
    c.transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(c));
    return c;
  };
  return { db: chain(), withDbTransactionIfHeld: (fn: () => unknown) => fn() };
});

// #5808 W03 — the delete guard's RULES live in ./checklistTemplateReference and
// have their own suite. Mocked here so these cases test the ORDERING inside
// deleteChecklistTemplate (404 -> 403 -> 409) rather than re-testing the rules.
const refMocks = vi.hoisted(() => ({ assertChecklistTemplateNotInUse: vi.fn() }));
vi.mock('./checklistTemplateReference', () => refMocks);

// #6930 — the waiting-Operator-step RULE has its own suite (humanWork tests);
// mocked here so these cases assert only that replace_unticked consults it,
// inside the transaction, before the delete.
const humanWorkMocks = vi.hoisted(() => ({ assertTicketUntickedChecklistItemsDeletable: vi.fn() }));
vi.mock('./aiOperator/humanWorkService', () => ({
  ...humanWorkMocks,
  assertChecklistItemDeletable: vi.fn(),
  onChecklistItemDone: vi.fn(),
  onChecklistItemUnticked: vi.fn(),
}));

import { db as mockedDb } from '../db';
import {
  addChecklistTemplateItem,
  applyChecklistTemplateToTicket,
  createChecklistTemplate,
  createChecklistTemplateFromTicket,
  duplicateChecklistTemplate,
  deleteChecklistTemplate,
  listChecklistTemplates,
  removeChecklistTemplateItem,
  reorderChecklistTemplateItems,
  updateChecklistTemplate,
  updateChecklistTemplateItem,
  visibleChecklistTemplateCondition,
  ChecklistTemplateServiceError,
} from './ticketChecklistTemplateService';
import { PartnerWideWriteDeniedError } from './partnerWideAccess';

const PARTNER_ADMIN = {
  userId: 'u-1',
  partnerId: 'p-1',
  accessibleOrgIds: ['o-1', 'o-2'],
  scope: 'partner' as const,
  partnerOrgAccess: 'all' as const,
};
const PARTNER_TECH = { ...PARTNER_ADMIN, userId: 'u-2', partnerOrgAccess: 'selected' as const };
const ORG_USER = {
  userId: 'u-3',
  partnerId: 'p-1',
  accessibleOrgIds: ['o-1'],
  scope: 'organization' as const,
  partnerOrgAccess: null,
};

/** Compile a drizzle SQL fragment to its literal text + bound params. */
function compile(fragment: unknown): { sql: string; params: unknown[] } {
  const { sql, params } = new PgDialect().sqlToQuery(fragment as SQL);
  return { sql, params };
}

/**
 * The chain mock carries a `then`, so it is THENABLE: returning it from an
 * async function (or awaiting it) resolves it THROUGH that `then` and hands
 * back the next queued row set instead of the chain. So it is imported
 * statically here — `vi.mock` is hoisted above imports — and never crosses an
 * await boundary.
 */
type ChainMock = Record<string, ReturnType<typeof vi.fn>>;
const dbMock = mockedDb as unknown as ChainMock;
/** Non-optional accessors: the chain mock defines every method in its factory. */
const spy = (name: string): ReturnType<typeof vi.fn> => dbMock[name]!;
const db = {
  values: spy('values'),
  where: spy('where'),
  orderBy: spy('orderBy'),
  insert: spy('insert'),
  update: spy('update'),
  delete: spy('delete'),
  execute: spy('execute'),
  transaction: spy('transaction'),
};

/**
 * Clear CALL HISTORY only. `vi.clearAllMocks()` would strip the chain methods'
 * `() => c` implementations, which turns every later `db.insert(...).values(...)`
 * into a TypeError — the whole mock is one shared object.
 */
function resetDbCalls() {
  for (const value of Object.values(dbMock)) {
    if (typeof value === 'function' && 'mockClear' in value) value.mockClear();
  }
}

describe('visibility', () => {
  it('adds the partner-wide arm for a PARTNER-scoped actor', () => {
    const { sql, params } = compile(visibleChecklistTemplateCondition(PARTNER_TECH));
    // Positive control: the org arm is bound too, so neither assertion can pass
    // merely because nothing was inspected.
    expect(params).toContain('o-1');
    expect(params).toContain('p-1');
    expect(sql).toContain('partner_id');
  });

  it('does NOT add the partner-wide arm for an ORG-scoped actor', () => {
    // An org token carries a partnerId but never passes
    // breeze_has_partner_access. Adding the arm app-side would promise a read
    // the database then refuses — and would claim a parity that does not exist.
    const { sql, params } = compile(visibleChecklistTemplateCondition(ORG_USER));
    expect(params).toContain('o-1');
    expect(params).not.toContain('p-1');
    expect(sql).not.toContain('partner_id');
  });

  it('returns undefined (everything) for a system actor', () => {
    expect(
      visibleChecklistTemplateCondition({
        userId: null,
        partnerId: null,
        accessibleOrgIds: null,
        scope: 'system',
        partnerOrgAccess: null,
      }),
    ).toBeUndefined();
  });
});

describe('partner-wide write gating', () => {
  beforeEach(() => {
    dbMocks.rows.length = 0;
    resetDbCalls();
    refMocks.assertChecklistTemplateNotInUse.mockReset();
    refMocks.assertChecklistTemplateNotInUse.mockResolvedValue(undefined);
  });

  it('a partner admin may create a partner-wide template', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: null, partnerId: 'p-1', name: 'X', isActive: true }]);
    await createChecklistTemplate({ ownerScope: 'partner', name: 'X', items: [] }, PARTNER_ADMIN);
    expect(db.values).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: null, partnerId: 'p-1' }),
    );
  });

  it('a partner tech with orgAccess=selected may NOT create a partner-wide template', async () => {
    await expect(
      createChecklistTemplate({ ownerScope: 'partner', name: 'X', items: [] }, PARTNER_TECH),
    ).rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
    expect(db.values).not.toHaveBeenCalled();
  });

  it('an org-scope user may NOT create a partner-wide template either', async () => {
    await expect(
      createChecklistTemplate({ ownerScope: 'partner', name: 'X', items: [] }, ORG_USER),
    ).rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
  });

  it('404s an org the actor cannot access, without touching the db', async () => {
    await expect(
      createChecklistTemplate(
        { ownerScope: 'organization', orgId: 'o-9', name: 'X', items: [] },
        PARTNER_ADMIN,
      ),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(db.values).not.toHaveBeenCalled();
  });

  it('a partner tech may NOT update a partner-wide template', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: null, partnerId: 'p-1' }]);
    await expect(
      updateChecklistTemplate('t-1', { name: 'Y' }, PARTNER_TECH),
    ).rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
  });

  it('a partner tech may NOT delete a partner-wide template', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: null, partnerId: 'p-1' }]);
    await expect(deleteChecklistTemplate('t-1', PARTNER_TECH)).rejects.toBeInstanceOf(
      PartnerWideWriteDeniedError,
    );
  });

  // ── #5808 W03: the CHECKLIST_TEMPLATE_IN_USE delete guard ────────────────
  it('refuses to delete a template a deliverable still references (409)', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: 'o-1', partnerId: null }]);
    refMocks.assertChecklistTemplateNotInUse.mockRejectedValueOnce(
      Object.assign(new Error('in use'), {
        status: 409,
        code: 'CHECKLIST_TEMPLATE_IN_USE',
        details: { deliverables: [{ id: 'd-1', name: 'Monthly review' }], templateItems: [] },
      }),
    );
    await expect(deleteChecklistTemplate('t-1', PARTNER_ADMIN)).rejects.toMatchObject({
      status: 409,
      code: 'CHECKLIST_TEMPLATE_IN_USE',
      details: { deliverables: [{ id: 'd-1', name: 'Monthly review' }] },
    });
    // Nothing was deleted: the guard runs BEFORE the delete.
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('deletes when nothing references the template', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: 'o-1', partnerId: null }]);
    refMocks.assertChecklistTemplateNotInUse.mockResolvedValueOnce(undefined);
    await expect(deleteChecklistTemplate('t-1', PARTNER_ADMIN)).resolves.toBeUndefined();
    expect(refMocks.assertChecklistTemplateNotInUse).toHaveBeenCalledWith('t-1');
    expect(db.delete).toHaveBeenCalled();
  });

  it('404s BEFORE consulting the in-use guard', async () => {
    // A caller who cannot see the template must not learn from a 409 that it
    // exists and what references it.
    dbMocks.rows.push([]);
    await expect(deleteChecklistTemplate('FOREIGN', PARTNER_ADMIN)).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
    expect(refMocks.assertChecklistTemplateNotInUse).not.toHaveBeenCalled();
  });

  it('403s a partner tech BEFORE consulting the in-use guard', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: null, partnerId: 'p-1' }]);
    await expect(deleteChecklistTemplate('t-1', PARTNER_TECH)).rejects.toBeInstanceOf(
      PartnerWideWriteDeniedError,
    );
    expect(refMocks.assertChecklistTemplateNotInUse).not.toHaveBeenCalled();
  });

  it('a partner tech MAY update an ORG-owned template they can reach', async () => {
    dbMocks.rows.push([{ id: 't-2', orgId: 'o-1', partnerId: null }]);
    dbMocks.rows.push([{ id: 't-2', orgId: 'o-1', partnerId: null, name: 'Y', isActive: true }]);
    dbMocks.rows.push([]); // items hydrate
    await expect(updateChecklistTemplate('t-2', { name: 'Y' }, PARTNER_TECH)).resolves.toBeDefined();
  });

  it('404s a template outside the caller’s org and partner', async () => {
    dbMocks.rows.push([]);
    await expect(updateChecklistTemplate('FOREIGN', { name: 'Y' }, PARTNER_TECH)).rejects.toMatchObject(
      { status: 404, code: 'NOT_FOUND' },
    );
  });

  // Items go through the SAME requireWritable gate as the parent, and this is
  // the likelier place to slip a step into a shared MSP procedure.

  it('a partner tech may NOT add an item to a partner-wide template', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: null, partnerId: 'p-1' }]);
    await expect(
      addChecklistTemplateItem('t-1', { label: 'Sneak', sortOrder: 0 }, PARTNER_TECH),
    ).rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('a partner ADMIN may add an item to a partner-wide template (positive control)', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: null, partnerId: 'p-1' }]);
    dbMocks.rows.push([{ id: 'ti-1', templateId: 't-1', label: 'Step', detail: null, sortOrder: 0 }]);
    await expect(
      addChecklistTemplateItem('t-1', { label: 'Step', sortOrder: 0 }, PARTNER_ADMIN),
    ).resolves.toBeDefined();
    // Owner columns are copied from the PARENT, never from input — that is what
    // keeps the two branch FKs satisfiable.
    expect(db.values).toHaveBeenCalledWith(
      expect.objectContaining({ templateId: 't-1', orgId: null, partnerId: 'p-1' }),
    );
  });

  it('a partner tech may NOT update an item of a partner-wide template', async () => {
    dbMocks.rows.push([{ id: 'ti-1', templateId: 't-1', label: 'A' }]); // the item
    dbMocks.rows.push([{ id: 't-1', orgId: null, partnerId: 'p-1' }]); // its template
    await expect(
      updateChecklistTemplateItem('ti-1', { label: 'B' }, PARTNER_TECH),
    ).rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('a partner tech may NOT remove an item of a partner-wide template', async () => {
    dbMocks.rows.push([{ id: 'ti-1', templateId: 't-1', label: 'A' }]);
    dbMocks.rows.push([{ id: 't-1', orgId: null, partnerId: 'p-1' }]);
    await expect(removeChecklistTemplateItem('ti-1', PARTNER_TECH)).rejects.toBeInstanceOf(
      PartnerWideWriteDeniedError,
    );
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('404s an item whose template is outside the caller’s org and partner', async () => {
    dbMocks.rows.push([{ id: 'ti-1', templateId: 'FOREIGN', label: 'A' }]);
    dbMocks.rows.push([]); // the template is not visible
    await expect(
      updateChecklistTemplateItem('ti-1', { label: 'B' }, PARTNER_TECH),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});

describe('reorderChecklistTemplateItems', () => {
  beforeEach(() => {
    dbMocks.rows.length = 0;
    resetDbCalls();
  });

  it('a partner tech may NOT reorder a partner-wide template', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: null, partnerId: 'p-1' }]);
    await expect(
      reorderChecklistTemplateItems('t-1', ['ti-1'], PARTNER_TECH),
    ).rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('refuses a PARTIAL list with 400 and writes nothing', async () => {
    // The mismatch guard is what stops a partial or foreign id list from
    // silently leaving items behind at a stale position.
    dbMocks.rows.push([{ id: 't-1', orgId: 'o-1', partnerId: null }]);
    dbMocks.rows.push([{ id: 'ti-1' }, { id: 'ti-2' }]);
    await expect(
      reorderChecklistTemplateItems('t-1', ['ti-1'], PARTNER_ADMIN),
    ).rejects.toMatchObject({ status: 400, code: 'CHECKLIST_TEMPLATE_REORDER_MISMATCH' });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('refuses a FOREIGN id even when the count matches', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: 'o-1', partnerId: null }]);
    dbMocks.rows.push([{ id: 'ti-1' }, { id: 'ti-2' }]);
    await expect(
      reorderChecklistTemplateItems('t-1', ['ti-1', 'ti-999'], PARTNER_ADMIN),
    ).rejects.toMatchObject({ status: 400, code: 'CHECKLIST_TEMPLATE_REORDER_MISMATCH' });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('refuses a DUPLICATED id even when the count matches', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: 'o-1', partnerId: null }]);
    dbMocks.rows.push([{ id: 'ti-1' }, { id: 'ti-2' }]);
    await expect(
      reorderChecklistTemplateItems('t-1', ['ti-1', 'ti-1'], PARTNER_ADMIN),
    ).rejects.toMatchObject({ status: 400, code: 'CHECKLIST_TEMPLATE_REORDER_MISMATCH' });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('writes the whole list in ONE statement when the set matches exactly', async () => {
    dbMocks.rows.push([{ id: 't-1', orgId: 'o-1', partnerId: null }]);
    dbMocks.rows.push([{ id: 'ti-1' }, { id: 'ti-2' }]);
    dbMocks.rows.push([]); // the execute's own await
    dbMocks.rows.push([]); // loadItems re-read
    await reorderChecklistTemplateItems('t-1', ['ti-2', 'ti-1'], PARTNER_ADMIN);
    // One statement, not one per row: two concurrent reorders then serialize at
    // the row locks instead of interleaving into a half-order.
    expect(db.execute).toHaveBeenCalledTimes(1);
    const { sql, params } = compile(db.execute.mock.calls.at(-1)?.[0]);
    expect(sql).toContain('ticket_checklist_template_items');
    expect(sql).toContain('sort_order');
    // The template id is bound, so the UPDATE cannot reach another template's rows.
    expect(params).toContain('t-1');
    expect(params).toEqual(expect.arrayContaining(['ti-2', 'ti-1']));
  });
});

describe('listChecklistTemplates', () => {
  beforeEach(() => {
    dbMocks.rows.length = 0;
    resetDbCalls();
  });

  it('a pinned orgId still lists partner-wide templates for a partner-scope reader', async () => {
    // The web fetchWithAuth wrapper pins orgId on EVERY request once an org is
    // open, so a bare `org_id = $1` would hide every partner-wide template the
    // moment a technician opens a ticket (#5675).
    dbMocks.rows.push([]);
    await listChecklistTemplates(PARTNER_ADMIN, { orgId: 'o-1' });
    const { sql, params } = compile(db.where.mock.calls.at(-1)?.[0]);
    expect(params).toContain('o-1');
    expect(params).toContain('p-1');
    expect(sql).toContain('partner_id');
  });

  it('hides inactive templates unless includeInactive is set', async () => {
    dbMocks.rows.push([]);
    await listChecklistTemplates(PARTNER_ADMIN, {});
    const activeOnly = compile(db.where.mock.calls.at(-1)?.[0]);
    expect(activeOnly.sql).toContain('is_active');

    resetDbCalls();
    dbMocks.rows.push([]);
    await listChecklistTemplates(PARTNER_ADMIN, { includeInactive: true });
    const withInactive = compile(db.where.mock.calls.at(-1)?.[0]);
    expect(withInactive.sql).not.toContain('is_active');
  });
});

describe('applyChecklistTemplateToTicket', () => {
  beforeEach(() => {
    dbMocks.rows.length = 0;
    resetDbCalls();
  });

  /** load template -> load its items -> (tx) ticket lock -> (tx) max position -> (tx) insert. */
  function queueApply(
    template: Record<string, unknown> | null,
    items: Array<Record<string, unknown>>,
    maxPosition: number | null = null,
  ) {
    dbMocks.rows.push(template ? [template] : []);
    if (!template) return;
    dbMocks.rows.push(items);
    dbMocks.rows.push([{ id: 'tk-1', orgId: 'o-1' }]); // #8972 W0: lockTicketForWrite (first statement in the tx)
    dbMocks.rows.push([{ maxPosition }]);
    dbMocks.rows.push([]); // the insert's own await
    dbMocks.rows.push([]); // listChecklist re-read
  }

  it('stamps copied rows with the TICKET’s org even for a partner-wide template', async () => {
    queueApply({ id: 't-1', orgId: null, partnerId: 'p-1' }, [
      { id: 'ti-1', label: 'Step A', detail: null, sortOrder: 0 },
      { id: 'ti-2', label: 'Step B', detail: 'note', sortOrder: 1 },
    ]);
    await applyChecklistTemplateToTicket(
      { id: 'tk-1', orgId: 'o-1' },
      { templateId: 't-1', mode: 'append' },
      PARTNER_TECH,
    );

    const rows = db.values.mock.calls.at(-1)?.[0] as Array<Record<string, unknown>>;
    // The TICKET's org, never the template's nullable owner. This is what keeps
    // a partner-wide template from creating a cross-tenant row.
    expect(rows.every((r) => r.orgId === 'o-1')).toBe(true);
    expect(rows.map((r) => r.source)).toEqual(['checklist_template', 'checklist_template']);
    expect(rows.map((r) => r.sourceTemplateItemId)).toEqual(['ti-1', 'ti-2']);
  });

  it('preserves the template order and appends after the existing items', async () => {
    // Ordering is Postgres's job (ORDER BY sort_order, label) and the chain
    // mock cannot model it, so the queued rows arrive already ordered as the
    // database would return them. The ORDER BY itself is asserted below, and
    // the real ordering is proven against Postgres in
    // ticketChecklistTemplatesPartnerRls.integration.test.ts.
    queueApply(
      { id: 't-1', orgId: 'o-1', partnerId: null },
      [
        { id: 'ti-1', label: 'A', detail: null, sortOrder: 0 },
        { id: 'ti-2', label: 'B', detail: null, sortOrder: 1 },
      ],
      2,
    );
    await applyChecklistTemplateToTicket(
      { id: 'tk-1', orgId: 'o-1' },
      { templateId: 't-1', mode: 'append' },
      PARTNER_TECH,
    );
    const orderClauses = db.orderBy.mock.calls.map((c) => compile(c[0]).sql);
    expect(orderClauses.some((s) => s.includes('sort_order'))).toBe(true);

    const rows = db.values.mock.calls.at(-1)?.[0] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.label)).toEqual(['A', 'B']);
    // max(position) was 2, so the copy starts at 3 rather than colliding with
    // the steps already on the ticket.
    expect(rows.map((r) => r.position)).toEqual([3, 4]);
  });

  it('replace_unticked deletes only unticked rows, in the SAME transaction', async () => {
    queueApply({ id: 't-1', orgId: 'o-1', partnerId: null }, [
      { id: 'ti-1', label: 'A', detail: null, sortOrder: 0 },
    ]);
    await applyChecklistTemplateToTicket(
      { id: 'tk-1', orgId: 'o-1' },
      { templateId: 't-1', mode: 'replace_unticked' },
      PARTNER_TECH,
    );
    expect(db.delete).toHaveBeenCalled();
    // A ticked item is a human attestation. Applying a template must never
    // destroy one (spec §3.3), so the predicate carries done_at IS NULL.
    const { sql } = compile(db.where.mock.calls.find((c) => {
      try {
        return compile(c[0]).sql.includes('done_at');
      } catch {
        return false;
      }
    })?.[0]);
    expect(sql).toContain('done_at');
    // replace + insert must be atomic, or a failure halfway leaves the ticket
    // with its old steps deleted and no new ones.
    expect(db.transaction).toHaveBeenCalledTimes(1);
  });

  it('replace_unticked checks for waiting Operator steps inside the transaction, before deleting', async () => {
    humanWorkMocks.assertTicketUntickedChecklistItemsDeletable.mockClear();
    queueApply({ id: 't-1', orgId: 'o-1', partnerId: null }, [
      { id: 'ti-1', label: 'A', detail: null, sortOrder: 0 },
    ]);
    await applyChecklistTemplateToTicket(
      { id: 'tk-1', orgId: 'o-1' },
      { templateId: 't-1', mode: 'replace_unticked' },
      PARTNER_TECH,
    );
    // The chain mock's transaction hands back the same object as its tx.
    expect(humanWorkMocks.assertTicketUntickedChecklistItemsDeletable).toHaveBeenCalledWith('tk-1', mockedDb);
    expect(humanWorkMocks.assertTicketUntickedChecklistItemsDeletable.mock.invocationCallOrder[0])
      .toBeLessThan(db.delete.mock.invocationCallOrder[0]!);
  });

  it('replace_unticked deletes nothing when a waiting Operator step is on the ticket', async () => {
    humanWorkMocks.assertTicketUntickedChecklistItemsDeletable.mockClear();
    queueApply({ id: 't-1', orgId: 'o-1', partnerId: null }, [
      { id: 'ti-1', label: 'A', detail: null, sortOrder: 0 },
    ]);
    humanWorkMocks.assertTicketUntickedChecklistItemsDeletable.mockRejectedValueOnce(
      Object.assign(new Error('waiting'), { status: 409, code: 'CHECKLIST_OPERATOR_STEP_WAITING' }),
    );
    await expect(
      applyChecklistTemplateToTicket(
        { id: 'tk-1', orgId: 'o-1' },
        { templateId: 't-1', mode: 'replace_unticked' },
        PARTNER_TECH,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CHECKLIST_OPERATOR_STEP_WAITING' });
    expect(db.delete).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('append does NOT delete anything', async () => {
    humanWorkMocks.assertTicketUntickedChecklistItemsDeletable.mockClear();
    queueApply({ id: 't-1', orgId: 'o-1', partnerId: null }, [
      { id: 'ti-1', label: 'A', detail: null, sortOrder: 0 },
    ]);
    await applyChecklistTemplateToTicket(
      { id: 'tk-1', orgId: 'o-1' },
      { templateId: 't-1', mode: 'append' },
      PARTNER_TECH,
    );
    expect(db.delete).not.toHaveBeenCalled();
    expect(humanWorkMocks.assertTicketUntickedChecklistItemsDeletable).not.toHaveBeenCalled();
  });

  it('404s on a template outside the caller’s org and partner', async () => {
    queueApply(null, []);
    await expect(
      applyChecklistTemplateToTicket(
        { id: 'tk-1', orgId: 'o-1' },
        { templateId: 'FOREIGN', mode: 'append' },
        PARTNER_TECH,
      ),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('a partner TECH may apply a partner-wide template (apply is not partner-wide administration)', async () => {
    // Spec §6.2: applying is a READ of the source plus a WRITE to the target,
    // not an edit of partner-wide state. Requiring partnerOrgAccess === 'all'
    // to *use* a shared checklist would make partner-wide templates useless to
    // the technicians they exist for.
    queueApply({ id: 't-1', orgId: null, partnerId: 'p-1' }, [
      { id: 'ti-1', label: 'A', detail: null, sortOrder: 0 },
    ]);
    await expect(
      applyChecklistTemplateToTicket(
        { id: 'tk-1', orgId: 'o-1' },
        { templateId: 't-1', mode: 'append' },
        PARTNER_TECH,
      ),
    ).resolves.toBeDefined();
  });

  it('refuses an INACTIVE template with 409', async () => {
    queueApply({ id: 't-1', orgId: 'o-1', partnerId: null, isActive: false }, []);
    await expect(
      applyChecklistTemplateToTicket(
        { id: 'tk-1', orgId: 'o-1' },
        { templateId: 't-1', mode: 'append' },
        PARTNER_TECH,
      ),
    ).rejects.toBeInstanceOf(ChecklistTemplateServiceError);
  });

  it('inserts nothing when the template has no items', async () => {
    queueApply({ id: 't-1', orgId: 'o-1', partnerId: null }, []);
    await applyChecklistTemplateToTicket(
      { id: 'tk-1', orgId: 'o-1' },
      { templateId: 't-1', mode: 'append' },
      PARTNER_TECH,
    );
    expect(db.insert).not.toHaveBeenCalled();
  });
});

describe('createChecklistTemplateFromTicket (#9180)', () => {
  beforeEach(() => {
    dbMocks.rows.length = 0;
    resetDbCalls();
  });

  const TICKET = { id: 'tk-1', orgId: 'o-1' };
  const item = (label: string, source = 'manual', detail: string | null = null) => ({
    id: `i-${label}`, label, detail, source, position: 0,
  });

  /** ticket items -> tx: template insert -> one insert per kept item. */
  function queue(items: Array<Record<string, unknown>>, kept: number, owner: { orgId: string | null; partnerId: string | null } = { orgId: 'o-1', partnerId: null }) {
    dbMocks.rows.push(items);
    dbMocks.rows.push([{ id: 't-new', ...owner, name: 'N', isActive: true }]);
    for (let i = 0; i < kept; i++) dbMocks.rows.push([{ id: `ti-${i}`, templateId: 't-new', label: 'x', detail: null, sortOrder: i }]);
  }

  it('de-duplicates labels (first wins) so the (template_id, label) unique rule cannot trip', async () => {
    queue([item('Backup'), item('Patch'), item('Backup', 'manual', 'later note'), item('Verify')], 3);
    const out = await createChecklistTemplateFromTicket(TICKET, { name: 'N', ownerScope: 'organization' }, PARTNER_ADMIN);

    const inserted = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((v) => 'label' in v);
    expect(inserted.map((v) => v.label)).toEqual(['Backup', 'Patch', 'Verify']);
    expect(inserted.map((v) => v.sortOrder)).toEqual([0, 1, 2]);
    expect(out.skipped).toEqual({ operator: 0, duplicates: 1 });
  });

  it('skips Operator-sourced rows and reports how many', async () => {
    queue([item('Human step'), item('Operator step', 'operator_task'), item('Another', 'checklist_template')], 2);
    const out = await createChecklistTemplateFromTicket(TICKET, { name: 'N', ownerScope: 'organization' }, PARTNER_ADMIN);

    const inserted = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((v) => 'label' in v);
    expect(inserted.map((v) => v.label)).toEqual(['Human step', 'Another']);
    expect(out.skipped.operator).toBe(1);
  });

  it('owns the template by the TICKET org, copying detail and never ticked state', async () => {
    queue([item('A', 'manual', 'note')], 1);
    await createChecklistTemplateFromTicket(TICKET, { name: 'N', ownerScope: 'organization' }, PARTNER_TECH);
    const tpl = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => 'name' in v)!;
    expect(tpl).toMatchObject({ orgId: 'o-1', partnerId: null });
    const it0 = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => 'label' in v)!;
    expect(it0).toMatchObject({ label: 'A', detail: 'note', orgId: 'o-1' });
    expect(it0).not.toHaveProperty('doneAt');
  });

  it('400s when nothing is left to save (empty or Operator-only)', async () => {
    dbMocks.rows.push([item('Only', 'operator_task')]);
    await expect(
      createChecklistTemplateFromTicket(TICKET, { name: 'N', ownerScope: 'organization' }, PARTNER_ADMIN),
    ).rejects.toMatchObject({ status: 400, code: 'CHECKLIST_NO_STEPS_TO_SAVE' });
    expect(db.values).not.toHaveBeenCalled();
  });

  it('a partner tech may NOT save as a PARTNER-WIDE template', async () => {
    dbMocks.rows.push([item('A')]);
    await expect(
      createChecklistTemplateFromTicket(TICKET, { name: 'N', ownerScope: 'partner' }, PARTNER_TECH),
    ).rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
    expect(db.values).not.toHaveBeenCalled();
    // Owner is resolved BEFORE the ticket's steps are read.
    expect(spy('select')).not.toHaveBeenCalled();
  });

  it('exactly 100 distinct steps is accepted (cap counts KEPT steps, after dedupe)', async () => {
    const raw = [...Array.from({ length: 100 }, (_, i) => item(`S${i}`)), item('S0'), item('S1')];
    queue(raw, 100);
    const out = await createChecklistTemplateFromTicket(TICKET, { name: 'N', ownerScope: 'organization' }, PARTNER_ADMIN);
    expect(out.skipped.duplicates).toBe(2);
  });

  it('a partner admin may save partner-wide (positive control)', async () => {
    queue([item('A')], 1, { orgId: null, partnerId: 'p-1' });
    await createChecklistTemplateFromTicket(TICKET, { name: 'N', ownerScope: 'partner' }, PARTNER_ADMIN);
    const tpl = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => 'name' in v)!;
    expect(tpl).toMatchObject({ orgId: null, partnerId: 'p-1' });
  });

  it('404s when the ticket org is outside the actor access', async () => {
    await expect(
      createChecklistTemplateFromTicket({ id: 'tk-9', orgId: 'o-9' }, { name: 'N', ownerScope: 'organization' }, PARTNER_ADMIN),
    ).rejects.toMatchObject({ status: 404 });
    expect(db.values).not.toHaveBeenCalled();
  });

  it('400s rather than silently truncating a ticket with more steps than a template holds', async () => {
    dbMocks.rows.push(Array.from({ length: 101 }, (_, i) => item(`S${i}`)));
    await expect(
      createChecklistTemplateFromTicket(TICKET, { name: 'N', ownerScope: 'organization' }, PARTNER_ADMIN),
    ).rejects.toMatchObject({ status: 400, code: 'CHECKLIST_TOO_MANY_STEPS' });
  });
});

describe('duplicateChecklistTemplate (#9180)', () => {
  beforeEach(() => {
    dbMocks.rows.length = 0;
    resetDbCalls();
  });

  const SRC_ORG = { id: 't-1', orgId: 'o-1', partnerId: null, name: 'Onboarding', description: 'd', instructions: 'i', isActive: false };
  const SRC_PARTNER = { id: 't-2', orgId: null, partnerId: 'p-1', name: 'Shared', description: null, instructions: null, isActive: true };
  const srcItems = [
    { id: 'a', templateId: 't-1', label: 'A', detail: 'x', sortOrder: 0 },
    { id: 'b', templateId: 't-1', label: 'B', detail: null, sortOrder: 1 },
  ];

  function queue(src: Record<string, unknown>, items = srcItems) {
    dbMocks.rows.push([src]);
    dbMocks.rows.push(items);
    dbMocks.rows.push([{ ...src, id: 't-new', isActive: true }]);
    for (let i = 0; i < items.length; i++) dbMocks.rows.push([{ id: `n${i}`, templateId: 't-new', label: 'x', detail: null, sortOrder: i }]);
  }

  it('copies name, description, instructions and items with the SAME owner, active', async () => {
    queue(SRC_ORG);
    await duplicateChecklistTemplate('t-1', {}, PARTNER_TECH);
    const calls = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>);
    const tpl = calls.find((v) => 'name' in v)!;
    expect(tpl).toMatchObject({ name: 'Copy of Onboarding', description: 'd', instructions: 'i', orgId: 'o-1', partnerId: null });
    expect(calls.filter((v) => 'label' in v).map((v) => [v.label, v.detail, v.sortOrder, v.orgId])).toEqual([
      ['A', 'x', 0, 'o-1'],
      ['B', null, 1, 'o-1'],
    ]);
  });

  it('uses an explicit name when given', async () => {
    queue(SRC_ORG);
    await duplicateChecklistTemplate('t-1', { name: 'Mine' }, PARTNER_ADMIN);
    const tpl = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => 'name' in v)!;
    expect(tpl.name).toBe('Mine');
  });

  it('truncates the default name to the 200-char limit', async () => {
    queue({ ...SRC_ORG, name: 'x'.repeat(200) });
    await duplicateChecklistTemplate('t-1', {}, PARTNER_ADMIN);
    const tpl = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => 'name' in v)!;
    expect((tpl.name as string).length).toBeLessThanOrEqual(200);
    expect((tpl.name as string).startsWith('Copy of ')).toBe(true);
  });

  it('a partner tech may NOT duplicate a PARTNER-WIDE template (the copy is partner-wide)', async () => {
    dbMocks.rows.push([SRC_PARTNER]);
    await expect(duplicateChecklistTemplate('t-2', {}, PARTNER_TECH)).rejects.toBeInstanceOf(PartnerWideWriteDeniedError);
    expect(db.values).not.toHaveBeenCalled();
  });

  it('a partner admin may duplicate a partner-wide template into a partner-wide copy', async () => {
    queue(SRC_PARTNER, []);
    await duplicateChecklistTemplate('t-2', {}, PARTNER_ADMIN);
    const tpl = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => 'name' in v)!;
    expect(tpl).toMatchObject({ orgId: null, partnerId: 'p-1' });
  });

  it('404s a template the actor cannot see, writing nothing', async () => {
    dbMocks.rows.push([]);
    await expect(duplicateChecklistTemplate('t-x', {}, PARTNER_ADMIN)).rejects.toMatchObject({ status: 404 });
    expect(db.values).not.toHaveBeenCalled();
  });

  it('404s when the source org is outside the actor org access', async () => {
    dbMocks.rows.push([{ ...SRC_ORG, orgId: 'o-9' }]);
    await expect(duplicateChecklistTemplate('t-1', {}, ORG_USER)).rejects.toMatchObject({ status: 404 });
    expect(db.values).not.toHaveBeenCalled();
  });

  it('creates the copy ACTIVE even when the source is inactive', async () => {
    queue(SRC_ORG);
    await duplicateChecklistTemplate('t-1', {}, PARTNER_ADMIN);
    const tpl = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>).find((v) => 'name' in v)!;
    // isActive is omitted from the insert, so the column default (true) applies.
    expect(tpl.isActive === undefined || tpl.isActive === true).toBe(true);
  });

  describe('name collision handling', () => {
    const nameClash = () => {
      const e: any = new Error('dup');
      e.code = '23505';
      e.constraint_name = 'ticket_checklist_templates_org_name_uq';
      return e;
    };

    it('an explicit name that collides is a 409 with NO retry', async () => {
      dbMocks.rows.push([SRC_ORG], srcItems);
      db.transaction.mockImplementationOnce(async () => { throw nameClash(); });
      await expect(duplicateChecklistTemplate('t-1', { name: 'Taken' }, PARTNER_ADMIN)).rejects.toMatchObject({
        status: 409, code: 'DUPLICATE_CHECKLIST_TEMPLATE_NAME',
      });
      expect(db.transaction).toHaveBeenCalledTimes(1);
    });

    it('a default name that collides is retried with a numeric suffix that still fits 200 chars', async () => {
      dbMocks.rows.push([{ ...SRC_ORG, name: 'x'.repeat(200) }], srcItems);
      db.transaction.mockImplementationOnce(async () => { throw nameClash(); });
      dbMocks.rows.push([{ ...SRC_ORG, id: 't-new' }], [{ id: 'n0', templateId: 't-new', label: 'A', detail: null, sortOrder: 0 }], [{ id: 'n1', templateId: 't-new', label: 'B', detail: null, sortOrder: 1 }]);
      await duplicateChecklistTemplate('t-1', {}, PARTNER_ADMIN);
      expect(db.transaction).toHaveBeenCalledTimes(2);
      const names = db.values.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((v) => 'name' in v).map((v) => v.name as string);
      expect(names.at(-1)!.endsWith(' (2)')).toBe(true);
      expect(names.at(-1)!.length).toBeLessThanOrEqual(200);
    });
  });
});
