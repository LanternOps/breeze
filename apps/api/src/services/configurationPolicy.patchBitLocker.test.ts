import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #13202: the database-side readers of BitLocker suspension before restarts
 * (`patch.rebootSuspendBitLocker`) and the addFeatureLink / updateFeatureLink
 * backstop. The readers take the normalized settings row (what devices get)
 * over the JSON mirror, and fail CLOSED on a policy or parent this context
 * cannot see.
 */

const { selectQueue, handoffCandidatesMock } = vi.hoisted(() => ({
  selectQueue: [] as unknown[][],
  handoffCandidatesMock: vi.fn(async (..._args: unknown[]): Promise<string[]> => []),
}));

function chain() {
  const rows = selectQueue.shift() ?? [];
  const c: any = {};
  for (const m of ['from', 'where', 'innerJoin', 'leftJoin', 'orderBy']) c[m] = vi.fn(() => c);
  c.limit = vi.fn(() => Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) }));
  c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject);
  return c;
}

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => chain()),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('./configPolicyCodeAuthoring', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./configPolicyCodeAuthoring')>()),
  handoffCandidatePolicyIds: handoffCandidatesMock,
}));

import {
  addFeatureLink,
  assignmentRemovalExposesPatchBitLocker,
  parentPolicyArmsPatchBitLocker,
  patchLinkDeleteExposesPatchBitLocker,
  policyEffectivelyArmsPatchBitLocker,
  policyWithdrawalExposesPatchBitLocker,
  updateFeatureLink,
} from './configurationPolicy';
import { PatchBitLockerLinkWriteError } from './patchBitLockerLinkWrite';
import { db } from '../db';

const ON = { rebootPolicy: 'always', rebootSuspendBitLocker: true };
const OFF = { rebootPolicy: 'always', rebootSuspendBitLocker: false };
const TX_REACHED = new Error('the write reached its transaction');

/** One patch link read: the link row, then its normalized settings row. */
const patchRead = (linkMirror: unknown, rowValue: boolean | null): unknown[][] => [
  [{ id: 'link-1', inlineSettings: linkMirror }],
  rowValue === null ? [] : [{ rebootSuspendBitLocker: rowValue }],
];

beforeEach(() => {
  vi.clearAllMocks();
  selectQueue.length = 0;
  vi.mocked(db.transaction).mockImplementation(async () => {
    throw TX_REACHED;
  });
  handoffCandidatesMock.mockReset().mockResolvedValue([]);
});

describe('parentPolicyArmsPatchBitLocker', () => {
  it('reads the parent\'s own patch link, the normalized row winning over the mirror', async () => {
    selectQueue.push(...patchRead(OFF, true));
    expect(await parentPolicyArmsPatchBitLocker('parent')).toBe(true);
    selectQueue.push(...patchRead(ON, false));
    expect(await parentPolicyArmsPatchBitLocker('parent')).toBe(false);
  });

  it('a link without a normalized row falls back to the mirror, read as the runtime reads it', async () => {
    selectQueue.push(...patchRead(ON, null));
    expect(await parentPolicyArmsPatchBitLocker('parent')).toBe(true);
    selectQueue.push(...patchRead({ ...ON, scheduleTime: 'bad' }, null));
    expect(await parentPolicyArmsPatchBitLocker('parent')).toBe(false);
  });

  it('no patch link is off', async () => {
    selectQueue.push([]);
    expect(await parentPolicyArmsPatchBitLocker('parent')).toBe(false);
  });
});

describe('policyEffectivelyArmsPatchBitLocker (own, else inherited whole; fails closed)', () => {
  it('an own link decides', async () => {
    selectQueue.push(...patchRead(OFF, true));
    expect(await policyEffectivelyArmsPatchBitLocker('p')).toBe(true);
    selectQueue.push(...patchRead(ON, false));
    expect(await policyEffectivelyArmsPatchBitLocker('p')).toBe(false);
  });

  it('with no own link: no parent is off, the parent\'s link decides', async () => {
    selectQueue.push([], [{ parentPolicyId: null }]);
    expect(await policyEffectivelyArmsPatchBitLocker('p')).toBe(false);
    selectQueue.push([], [{ parentPolicyId: 'parent' }], [{ id: 'parent' }], ...patchRead(OFF, true));
    expect(await policyEffectivelyArmsPatchBitLocker('p')).toBe(true);
    selectQueue.push([], [{ parentPolicyId: 'parent' }], [{ id: 'parent' }], []);
    expect(await policyEffectivelyArmsPatchBitLocker('p')).toBe(false);
  });

  it('a policy or a parent this context cannot see reads as on', async () => {
    selectQueue.push([], []);
    expect(await policyEffectivelyArmsPatchBitLocker('p')).toBe(true);
    selectQueue.push([], [{ parentPolicyId: 'parent' }], []);
    expect(await policyEffectivelyArmsPatchBitLocker('p')).toBe(true);
  });
});

describe('assignmentRemovalExposesPatchBitLocker (AI removal of an assignment)', () => {
  const ASSIGNMENT = { configPolicyId: 'removed', level: 'site', targetId: 'site-1' };

  it('true when the removed policy has it off and a policy that can take over has it on', async () => {
    selectQueue.push(
      [{ status: 'active' }],
      ...patchRead(OFF, false), // the removed policy: off
      ...patchRead(ON, true), // the candidate: on
    );
    handoffCandidatesMock.mockResolvedValue(['next']);
    expect(await assignmentRemovalExposesPatchBitLocker(ASSIGNMENT)).toBe(true);
    expect(handoffCandidatesMock).toHaveBeenCalledWith(expect.anything(), 'removed', { level: 'site', targetId: 'site-1' });
  });

  it('false when every candidate has it off, or there is none', async () => {
    selectQueue.push([{ status: 'active' }], ...patchRead(OFF, false), ...patchRead(OFF, false));
    handoffCandidatesMock.mockResolvedValue(['next']);
    expect(await assignmentRemovalExposesPatchBitLocker(ASSIGNMENT)).toBe(false);

    selectQueue.push([{ status: 'active' }], ...patchRead(OFF, false));
    handoffCandidatesMock.mockResolvedValue([]);
    expect(await assignmentRemovalExposesPatchBitLocker(ASSIGNMENT)).toBe(false);
  });

  it('false when the removed policy already has it on, carries no patch link, or is not active', async () => {
    handoffCandidatesMock.mockResolvedValue(['next']);
    selectQueue.push([{ status: 'active' }], ...patchRead(ON, true));
    expect(await assignmentRemovalExposesPatchBitLocker(ASSIGNMENT)).toBe(false);

    selectQueue.push([{ status: 'active' }], [], [{ parentPolicyId: null }]);
    expect(await assignmentRemovalExposesPatchBitLocker(ASSIGNMENT)).toBe(false);

    selectQueue.push([{ status: 'inactive' }]);
    expect(await assignmentRemovalExposesPatchBitLocker(ASSIGNMENT)).toBe(false);
    expect(handoffCandidatesMock).not.toHaveBeenCalled();
  });

  it('fails closed: an unreadable removed policy, or a candidate whose parent cannot be read', async () => {
    selectQueue.push([]);
    expect(await assignmentRemovalExposesPatchBitLocker(ASSIGNMENT)).toBe(true);

    handoffCandidatesMock.mockResolvedValue(['next']);
    selectQueue.push(
      [{ status: 'active' }],
      ...patchRead(OFF, false),
      [], [{ parentPolicyId: 'hidden' }], [], // the candidate inherits from a parent it cannot see
    );
    expect(await assignmentRemovalExposesPatchBitLocker(ASSIGNMENT)).toBe(true);
  });

  it('a removed policy whose own parent cannot be read is judged as off (it shields nothing)', async () => {
    handoffCandidatesMock.mockResolvedValue(['next']);
    selectQueue.push([{ status: 'active' }], [], [{ parentPolicyId: 'hidden' }], [], ...patchRead(ON, true));
    expect(await assignmentRemovalExposesPatchBitLocker(ASSIGNMENT)).toBe(true);
  });
});

// #13202 review: the assistant's other doors that hand a policy's devices to
// the next policy in line: deactivating or deleting the policy (every one of
// its assignments stops applying) and deleting its own patch link.
describe('policyWithdrawalExposesPatchBitLocker (AI deactivate / delete of a policy)', () => {
  const ASSIGNMENTS = [{ level: 'site', targetId: 'site-1' }, { level: 'organization', targetId: 'org-1' }];
  const ROWS = ASSIGNMENTS.map((a) => ({ configPolicyId: 'withdrawn', ...a }));

  it('true when the policy has it off and a policy that can take over at ANY of its assignments has it on', async () => {
    selectQueue.push(
      [{ status: 'active' }],
      ...patchRead(OFF, false), // the withdrawn policy: off
      ROWS,
      ...patchRead(ON, true), // the candidate at the second assignment: on
    );
    handoffCandidatesMock.mockResolvedValueOnce([]).mockResolvedValueOnce(['next']);
    expect(await policyWithdrawalExposesPatchBitLocker('withdrawn')).toBe(true);
    expect(handoffCandidatesMock).toHaveBeenNthCalledWith(1, expect.anything(), 'withdrawn', ASSIGNMENTS[0]);
    expect(handoffCandidatesMock).toHaveBeenNthCalledWith(2, expect.anything(), 'withdrawn', ASSIGNMENTS[1]);
  });

  it('reads a candidate shared by several assignments once', async () => {
    selectQueue.push([{ status: 'active' }], ...patchRead(OFF, false), ROWS, ...patchRead(OFF, false));
    handoffCandidatesMock.mockResolvedValue(['next']);
    expect(await policyWithdrawalExposesPatchBitLocker('withdrawn')).toBe(false);
    expect(selectQueue).toHaveLength(0);
  });

  it('false when every candidate has it off, the policy has no assignment, or there is no candidate', async () => {
    selectQueue.push([{ status: 'active' }], ...patchRead(OFF, false), ROWS, ...patchRead(OFF, false));
    handoffCandidatesMock.mockResolvedValue(['next']);
    expect(await policyWithdrawalExposesPatchBitLocker('withdrawn')).toBe(false);

    selectQueue.push([{ status: 'active' }], ...patchRead(OFF, false), []);
    expect(await policyWithdrawalExposesPatchBitLocker('withdrawn')).toBe(false);

    handoffCandidatesMock.mockReset().mockResolvedValue([]);
    selectQueue.push([{ status: 'active' }], ...patchRead(OFF, false), ROWS);
    expect(await policyWithdrawalExposesPatchBitLocker('withdrawn')).toBe(false);
  });

  it('false when the policy already has it on, carries no patch link, or is not active', async () => {
    handoffCandidatesMock.mockResolvedValue(['next']);
    selectQueue.push([{ status: 'active' }], ...patchRead(ON, true));
    expect(await policyWithdrawalExposesPatchBitLocker('withdrawn')).toBe(false);

    selectQueue.push([{ status: 'active' }], [], [{ parentPolicyId: null }]);
    expect(await policyWithdrawalExposesPatchBitLocker('withdrawn')).toBe(false);

    selectQueue.push([{ status: 'inactive' }]);
    expect(await policyWithdrawalExposesPatchBitLocker('withdrawn')).toBe(false);
    expect(handoffCandidatesMock).not.toHaveBeenCalled();
  });

  it('fails closed: an unreadable policy, or a candidate whose parent cannot be read', async () => {
    selectQueue.push([]);
    expect(await policyWithdrawalExposesPatchBitLocker('withdrawn')).toBe(true);

    handoffCandidatesMock.mockResolvedValue(['next']);
    selectQueue.push(
      [{ status: 'active' }],
      ...patchRead(OFF, false),
      [ROWS[0]],
      [], [{ parentPolicyId: 'hidden' }], [],
    );
    expect(await policyWithdrawalExposesPatchBitLocker('withdrawn')).toBe(true);
  });
});

describe('patchLinkDeleteExposesPatchBitLocker (AI delete of a policy\'s own patch link)', () => {
  const SITE = { level: 'site', targetId: 'site-1' };
  const row = (configPolicyId: string) => ({ configPolicyId, ...SITE });

  it('a policy with no parent stops deciding patch: true when a policy that can take over has it on', async () => {
    selectQueue.push(
      [{ status: 'active', parentPolicyId: null }],
      ...patchRead(OFF, false), // the link being deleted: off
      [], // no children
      [row('p')], // the policy's assignments
      ...patchRead(ON, true), // the candidate: on
    );
    handoffCandidatesMock.mockResolvedValue(['next']);
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(true);
    expect(handoffCandidatesMock).toHaveBeenCalledWith(expect.anything(), 'p', SITE);
  });

  it('false when every candidate has it off', async () => {
    selectQueue.push([{ status: 'active', parentPolicyId: null }], ...patchRead(OFF, false), [], [row('p')], ...patchRead(OFF, false));
    handoffCandidatesMock.mockResolvedValue(['next']);
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(false);
  });

  it('false when the deleted link has it on (narrowing), or the policy has no own patch link', async () => {
    handoffCandidatesMock.mockResolvedValue(['next']);
    selectQueue.push([{ status: 'active', parentPolicyId: null }], ...patchRead(ON, true));
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(false);
    selectQueue.push([{ status: 'active', parentPolicyId: null }], []);
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(false);
    expect(handoffCandidatesMock).not.toHaveBeenCalled();
  });

  it('with a parent: its patch link off keeps the policy deciding; none hands over; on, or unreadable, is true', async () => {
    handoffCandidatesMock.mockResolvedValue(['next']);
    const head = [{ status: 'active', parentPolicyId: 'parent' }];

    selectQueue.push(head, ...patchRead(OFF, false), [{ id: 'parent' }], ...patchRead(OFF, false), []);
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(false);
    expect(handoffCandidatesMock).not.toHaveBeenCalled();

    selectQueue.push(head, ...patchRead(OFF, false), [{ id: 'parent' }], [], [], [row('p')], ...patchRead(ON, true));
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(true);

    selectQueue.push(head, ...patchRead(OFF, false), [{ id: 'parent' }], ...patchRead(OFF, true));
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(true);

    selectQueue.push(head, ...patchRead(OFF, false), []);
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(true);
  });

  it('an active child that inherits the link stops deciding patch too, even under an inactive parent', async () => {
    handoffCandidatesMock.mockResolvedValue(['next']);
    selectQueue.push(
      [{ status: 'inactive', parentPolicyId: null }],
      ...patchRead(OFF, false),
      [{ id: 'child' }], // active children
      [], // the child has no own patch link: it inherits this one
      [row('child')], // the child's assignments
      ...patchRead(ON, true),
    );
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(true);
    expect(handoffCandidatesMock).toHaveBeenCalledWith(expect.anything(), 'child', SITE);

    // A child with its own patch link keeps deciding.
    selectQueue.push([{ status: 'inactive', parentPolicyId: null }], ...patchRead(OFF, false), [{ id: 'child' }], ...patchRead(OFF, false));
    handoffCandidatesMock.mockClear();
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(false);
    expect(handoffCandidatesMock).not.toHaveBeenCalled();
  });

  it('fails closed on a policy this context cannot read', async () => {
    selectQueue.push([]);
    expect(await patchLinkDeleteExposesPatchBitLocker('p')).toBe(true);
  });
});

describe('addFeatureLink backstop', () => {
  it('a patch link that turns it on without authorization is refused before the write', async () => {
    // The policy inherits nothing: the effective view has no patch link.
    selectQueue.push([]);
    await expect(addFeatureLink('p', 'patch', null, ON)).rejects.toBeInstanceOf(PatchBitLockerLinkWriteError);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('compared with the link it inherits: keeping a parent\'s "on" passes the backstop', async () => {
    selectQueue.push([{ id: 'parent-link', inlineSettings: OFF }], [{ rebootSuspendBitLocker: true }]);
    await expect(addFeatureLink('p', 'patch', null, ON)).rejects.toBe(TX_REACHED);
  });

  it('authorized, or with it off, the write goes ahead without reading anything first', async () => {
    await expect(addFeatureLink('p', 'patch', null, ON, undefined, undefined, { patchBitLockerArmAuthorized: true })).rejects.toBe(TX_REACHED);
    await expect(addFeatureLink('p', 'patch', null, OFF)).rejects.toBe(TX_REACHED);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('updateFeatureLink backstop (compared with the stored link, under its row lock)', () => {
  function mockTx(existing: Record<string, unknown>, normalizedRow: unknown[]) {
    const queue: unknown[][] = [[existing], normalizedRow];
    const tx: any = {
      select: vi.fn(() => {
        const rows = queue.shift() ?? [];
        const c: any = {};
        for (const m of ['from', 'where']) c[m] = vi.fn(() => c);
        c.limit = vi.fn(() => Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) }));
        return c;
      }),
      update: vi.fn(() => { throw TX_REACHED; }),
      delete: vi.fn(() => { throw TX_REACHED; }),
      insert: vi.fn(() => { throw TX_REACHED; }),
    };
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
    return tx;
  }
  const existing = { id: 'link-1', configPolicyId: 'p', featureType: 'patch', featurePolicyId: null, inlineSettings: ON };

  it('turning it on where the normalized row has it off is refused, whatever the mirror says', async () => {
    const tx = mockTx(existing, [{ rebootSuspendBitLocker: false }]);
    await expect(updateFeatureLink('link-1', { inlineSettings: ON }, 'p')).rejects.toBeInstanceOf(PatchBitLockerLinkWriteError);
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('keeping it on, turning it off, or an authorized writer passes the backstop', async () => {
    mockTx(existing, [{ rebootSuspendBitLocker: true }]);
    await expect(updateFeatureLink('link-1', { inlineSettings: ON }, 'p')).rejects.not.toBeInstanceOf(PatchBitLockerLinkWriteError);
    mockTx({ ...existing, inlineSettings: OFF }, [{ rebootSuspendBitLocker: false }]);
    await expect(updateFeatureLink('link-1', { inlineSettings: OFF }, 'p')).rejects.not.toBeInstanceOf(PatchBitLockerLinkWriteError);
    mockTx({ ...existing, inlineSettings: OFF }, [{ rebootSuspendBitLocker: false }]);
    await expect(updateFeatureLink('link-1', { inlineSettings: ON }, 'p', undefined, undefined, { patchBitLockerArmAuthorized: true }))
      .rejects.not.toBeInstanceOf(PatchBitLockerLinkWriteError);
  });
});
