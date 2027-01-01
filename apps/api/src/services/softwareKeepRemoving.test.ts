/**
 * The pure parts of keep removing / stop removing (#8959 W4a). The database
 * behaviour (the Default Blocklist write, the lock, the cancel, RLS) is in
 * __tests__/integration/softwareKeepRemoving.integration.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  db: { select: vi.fn(), transaction: vi.fn() },
  writeInventoryDefaultLists: vi.fn(),
  checkListAnswers: vi.fn(async (): Promise<unknown> => null),
  schedule: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('../db', () => ({
  db: mocks.db,
  withDbTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
  withDbTransactionAndItsCommitWork: vi.fn((fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_c: unknown, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../jobs/softwareComplianceWorker', () => ({ scheduleSoftwareComplianceCheck: mocks.schedule }));
vi.mock('./softwareInventoryPolicy', () => ({
  writeInventoryDefaultLists: mocks.writeInventoryDefaultLists, checkKeepRemovingListAnswers: mocks.checkListAnswers,
}));
vi.mock('./commandCancelPropagation', () => ({ cancelDeviceCommands: vi.fn() }));
vi.mock('./softwarePolicyService', async (orig) => ({
  ...(await orig<typeof import('./softwarePolicyService')>()),
  recordSoftwarePolicyAudit: mocks.audit,
}));

import { otherFlaggedTitles, keepRemovingTitleRefusal, keepRemovingTitles, KeepRemovingHeldError, newlyArmedTitles, planRuleFlags, undoneWhenHeld } from './softwareKeepRemoving';
import type { AuthContext } from '../middleware/auth';

describe('keepRemovingTitleRefusal', () => {
  it('refuses a wildcard name KEEP_REMOVING_WILDCARD', () => {
    expect(keepRemovingTitleRefusal([{ name: 'Fine', vendor: null }, { name: 'Bad*Name', vendor: null }]))
      .toMatchObject({ status: 400, body: { code: 'KEEP_REMOVING_WILDCARD' } });
  });
  it('refuses a protected title with the queue\'s code', () => {
    expect(keepRemovingTitleRefusal([{ name: 'Breeze Agent', vendor: 'Breeze' }]))
      .toMatchObject({ status: 400, body: { code: 'SOFTWARE_REMOVAL_PROTECTED_TITLE' } });
  });
  it('accepts ordinary titles', () => {
    expect(keepRemovingTitleRefusal([{ name: 'Example Toolbar', vendor: 'Example' }])).toBeNull();
  });
});

describe('undoneWhenHeld', () => {
  it('a wait that could not be started is a refusal; an answer passes through, and any other failure stays one', async () => {
    expect(await undoneWhenHeld(async () => { throw new KeepRemovingHeldError(); }))
      .toMatchObject({ ok: false, reason: 'keep_removing_refused', refusal: { status: 409, body: { code: 'SOFTWARE_POLICY_CHANGED' } } });
    expect(await undoneWhenHeld(async () => 'done')).toBe('done');
    await expect(undoneWhenHeld(async () => { throw new Error('queue exploded'); })).rejects.toThrow('queue exploded');
  });
});

describe('newlyArmedTitles', () => {
  const zoom = { name: 'Zoom', vendor: 'Zoom Inc' };
  const tool = { name: 'Tool', vendor: null };
  const list = (software: unknown[], over: Record<string, unknown> = {}) =>
    ({ rules: { software }, enforceMode: true, remediationOptions: null, ...over });

  it('every title is new without a list, and one whose rule was only denied', () => {
    expect(newlyArmedTitles(null, [zoom, tool])).toEqual([zoom, tool]);
    expect(newlyArmedTitles(list([{ name: 'Zoom', vendor: 'Zoom Inc' }]), [zoom])).toEqual([zoom]);
  });
  it('a title that was removed already is not new, whichever rule or option removed it', () => {
    expect(newlyArmedTitles(list([{ name: 'zoom', vendor: 'zoom inc', autoRemove: true }]), [zoom, tool])).toEqual([tool]);
    expect(newlyArmedTitles(list([{ name: 'Zoom*', autoRemove: true }]), [zoom])).toEqual([]);
    expect(newlyArmedTitles(list([{ name: 'Zoom' }], { remediationOptions: { autoUninstall: true } }), [zoom])).toEqual([]);
  });
  it('a flagged title is new while enforcement was off: nothing removed it', () => {
    expect(newlyArmedTitles(list([{ name: 'Zoom', autoRemove: true }], { enforceMode: false }), [zoom])).toEqual([zoom]);
  });
});

describe('planRuleFlags', () => {
  it('never flags the rule of a name that the evaluator tells apart, and counts it as another title', () => {
    const rules = { software: [{ name: '\u212aiosk' }, { name: 'Kiosk' }] };
    const plan = planRuleFlags(rules, [{ name: 'Kiosk', vendor: null }], true);
    expect(plan.rules.software).toEqual([{ name: '\u212aiosk' }, { name: 'Kiosk', autoRemove: true }]);
    expect(otherFlaggedTitles({ software: [{ name: '\u212aiosk', autoRemove: true }] }, [{ name: 'Kiosk', vendor: null }])).toHaveLength(1);
  });

  const rules = {
    software: [
      { name: 'Example Toolbar', vendor: 'Example' },
      { name: 'Example*' },
      { name: 'Other', autoRemove: true },
    ],
    allowUnknown: false,
  };

  it('sets autoRemove on the title\'s own literal rule only, never on a wildcard pattern', () => {
    const plan = planRuleFlags(rules, [{ name: 'example toolbar', vendor: 'EXAMPLE' }], true);
    expect(plan.changed).toEqual([{ name: 'example toolbar', vendor: 'EXAMPLE' }]);
    expect(plan.rules.software).toEqual([
      { name: 'Example Toolbar', vendor: 'Example', autoRemove: true },
      { name: 'Example*' },
      { name: 'Other', autoRemove: true },
    ]);
    expect(plan.rules.allowUnknown).toBe(false);
  });

  it('a title already flagged is unchanged', () => {
    expect(planRuleFlags(rules, [{ name: 'Other', vendor: null }], true).changed).toEqual([]);
  });

  it('clearing removes the key and keeps the rule', () => {
    const plan = planRuleFlags(rules, [{ name: 'Other', vendor: null }], false);
    expect(plan.changed).toHaveLength(1);
    expect(plan.rules.software[2]).toEqual({ name: 'Other' });
  });

  it('names the other titles the list would start removing: any flagged rule that is not one of the requested titles', () => {
    const list = { software: [
      { name: 'Asked', vendor: 'V', autoRemove: true }, { name: 'Other', vendor: 'V', autoRemove: true },
      { name: 'Any*', autoRemove: true }, { name: 'Breeze Agent', autoRemove: true }, { name: 'Only denied', vendor: 'V' },
    ] };
    expect(otherFlaggedTitles(list, [{ name: 'Asked', vendor: 'V' }])).toEqual([{ name: 'Other', vendor: 'V' }, { name: 'Any*', vendor: null }]);
    expect(otherFlaggedTitles(null, [])).toEqual([]);
  });

  it('does not mutate its input', () => {
    planRuleFlags(rules, [{ name: 'Example Toolbar', vendor: 'Example' }], true);
    expect(rules.software[0]).toEqual({ name: 'Example Toolbar', vendor: 'Example' });
  });
});

describe('keepRemovingTitles writes only the row it judged (compare-and-set on approvalGeneration)', () => {
  function chain(result: unknown): any {
    const p: any = Promise.resolve(result);
    for (const m of ['from', 'where', 'orderBy', 'limit', 'for', 'set', 'returning']) p[m] = () => p;
    return p;
  }

  it('when the Default Blocklist changed under the arm write: 409 SOFTWARE_POLICY_CHANGED, no audit, no check queued', async () => {
    const lockedRows = [
      [{ enforceMode: true, remediationOptions: null }],
      [{ id: 'p1', name: 'Default Blocklist', rules: { software: [{ name: 'Example Toolbar' }] }, enforceMode: true, isActive: true, remediationOptions: null, approvalGeneration: 5 }],
    ];
    const tx = {
      execute: vi.fn(async () => []),
      select: vi.fn(() => chain(lockedRows.shift() ?? [])),
      update: vi.fn(() => chain([])), // the conditional UPDATE matched no row
    };
    mocks.db.transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));
    mocks.db.select.mockImplementation(() => chain([])); // nothing on the Default Allowlist
    mocks.writeInventoryDefaultLists.mockResolvedValue({
      action: 'deny', target: { id: 'p1', name: 'Default Blocklist' }, created: false, overrides: [], results: [], link: null, uninstallsCancelled: 0,
    });
    const audit = vi.fn();

    const outcome = await keepRemovingTitles({
      auth: {} as AuthContext, orgId: 'org-1', titles: [{ name: 'Example Toolbar', vendor: null }], actorUserId: 'user-1', audit,
    });

    expect(outcome).toMatchObject({ ok: false, status: 409, body: { code: 'SOFTWARE_POLICY_CHANGED' } });
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(mocks.schedule).not.toHaveBeenCalled();
  });

  it('a title that the Default Blocklist holds as approved is refused, and nothing is written', async () => {
    const tx = { execute: vi.fn(async () => []), select: vi.fn(() => chain([])), update: vi.fn() };
    mocks.db.transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));
    mocks.db.select.mockImplementation(() => chain([
      { mode: 'blocklist', rules: { software: [{ name: 'Other' }], approved: [{ name: 'Example Toolbar' }] } },
    ]));
    mocks.writeInventoryDefaultLists.mockClear();
    const ask = (name: string) => keepRemovingTitles({
      auth: {} as AuthContext, orgId: 'org-1', titles: [{ name, vendor: null }], actorUserId: 'user-1', audit: vi.fn(),
    });
    expect(await ask('Example Toolbar')).toMatchObject({
      ok: false, status: 409, body: { code: 'KEEP_REMOVING_APPROVED', titles: [{ name: 'Example Toolbar', vendor: null }] },
    });
    expect(mocks.writeInventoryDefaultLists).not.toHaveBeenCalled();
    // A denial on the blocklist is no approval.
    mocks.writeInventoryDefaultLists.mockResolvedValue({ refusal: { status: 403, body: { code: 'STOP' } } });
    expect(await ask('Other')).toMatchObject({ body: { code: 'STOP' } });
  });

  it('asks for the running servers before its first lock, and the Deny inside it never goes to the allowlist', async () => {
    const order: string[] = [];
    const notReady = { status: 409, body: { error: 'x', code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' } };
    mocks.checkListAnswers.mockImplementationOnce(async () => { order.push('servers'); return notReady; });
    const tx = { execute: vi.fn(async () => { order.push('lock'); return []; }), select: vi.fn(() => chain([])), update: vi.fn() };
    mocks.db.transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));
    mocks.db.select.mockImplementation(() => chain([]));
    const refusal = { status: 409, body: { code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY' } };
    mocks.writeInventoryDefaultLists.mockClear();
    mocks.writeInventoryDefaultLists.mockResolvedValue({ refusal });
    const outcome = await keepRemovingTitles({
      auth: {} as AuthContext, orgId: 'org-1', titles: [{ name: 'Example Toolbar', vendor: null }], actorUserId: 'user-1', audit: vi.fn(),
    });
    expect(outcome).toMatchObject({ ok: false, ...refusal });
    expect(order.slice(0, 2)).toEqual(['servers', 'lock']);
    expect(mocks.writeInventoryDefaultLists).toHaveBeenCalledWith(expect.objectContaining({ denial: 'keep_removing', notReady }));
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('a list saved under that name after the check, with other titles set to be removed: 409, nothing written', async () => {
    const update = vi.fn(() => chain([{ approvalGeneration: 6 }]));
    const lockedRows = [
      [], // no Default Blocklist to judge or lock
      [{ id: 'p1', name: 'Default Blocklist', rules: { software: [{ name: 'Example Toolbar' }, { name: 'Other', autoRemove: true }] }, enforceMode: false, isActive: true, remediationOptions: null, approvalGeneration: 5 }],
    ];
    const tx = { execute: vi.fn(async () => []), select: vi.fn(() => chain(lockedRows.shift() ?? [])), update };
    mocks.db.transaction.mockImplementation(async (fn: (t: unknown) => unknown) => fn(tx));
    mocks.db.select.mockImplementation(() => chain([]));
    mocks.writeInventoryDefaultLists.mockResolvedValue({
      action: 'deny', target: { id: 'p1', name: 'Default Blocklist' }, created: false, overrides: [], results: [], link: null, uninstallsCancelled: 0,
    });
    const outcome = await keepRemovingTitles({
      auth: {} as AuthContext, orgId: 'org-1', titles: [{ name: 'Example Toolbar', vendor: null }], actorUserId: 'user-1', audit: vi.fn(),
    });
    expect(outcome).toMatchObject({ ok: false, status: 409, body: { code: 'SOFTWARE_POLICY_CHANGED' } });
    expect(update).not.toHaveBeenCalled();
  });
});
