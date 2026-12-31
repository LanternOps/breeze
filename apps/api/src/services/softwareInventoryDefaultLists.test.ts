import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// #9635 placement guard: its resolver-backed reads are covered on real
// Postgres by softwarePolicyTie.integration.test.ts; here only the order of
// the steps and what the write does with its answer.
vi.mock('./softwarePolicyCoverage', () => ({
  checkDefaultListPlacement: vi.fn(async () => ({ ok: true, overrides: [] })),
}));

import { checkDefaultListPlacement } from './softwarePolicyCoverage';
import {
  applyDefaultListChange,
  planDefaultListChange,
  ruleMatchesTitle,
  type DefaultListRow,
} from './softwareInventoryDefaultLists';

const ORG = '11111111-1111-1111-1111-111111111111';
const USER = '22222222-2222-2222-2222-222222222222';

function allowlist(software: Array<Record<string, unknown>>, extra: Partial<DefaultListRow> = {}): DefaultListRow {
  return { id: 'allow-1', name: 'Default Allowlist', mode: 'allowlist', isActive: true, enforceMode: false, remediationOptions: null, rules: { software, allowUnknown: false }, ...extra };
}
function blocklist(software: Array<Record<string, unknown>>, extra: Partial<DefaultListRow> = {}): DefaultListRow {
  return { id: 'block-1', name: 'Default Blocklist', mode: 'blocklist', isActive: true, enforceMode: false, remediationOptions: null, rules: { software }, ...extra };
}
function softwareOf(rules: unknown): Array<Record<string, unknown>> {
  return (rules as { software: Array<Record<string, unknown>> }).software;
}

describe('planDefaultListChange', () => {
  it('approve writes permittedOnly on a new rule', () => {
    const plan = planDefaultListChange({
      action: 'approve', rows: [allowlist([])], titles: [{ name: 'Zoom', vendor: 'Zoom Video' }],
    });
    expect(plan.results).toEqual([{ title: { name: 'Zoom', vendor: 'Zoom Video' }, outcome: 'succeeded', changedRows: ['allow-1'] }]);
    expect(softwareOf(plan.changed.get('allow-1'))).toEqual([{ name: 'Zoom', vendor: 'Zoom Video', permittedOnly: true }]);
  });

  it('approve creates the Default Allowlist with every title when there is none', () => {
    const plan = planDefaultListChange({
      action: 'approve', rows: [], titles: [{ name: 'Zoom', vendor: null }, { name: 'Slack', vendor: 'Slack' }],
    });
    expect(plan.target).toBeNull();
    expect(plan.create).toEqual({
      software: [{ name: 'Zoom', permittedOnly: true }, { name: 'Slack', vendor: 'Slack', permittedOnly: true }],
      allowUnknown: false,
    });
    expect(plan.results.map((r) => r.outcome)).toEqual(['succeeded', 'succeeded']);
  });

  it('approve sets permittedOnly on an existing rule without it and reports succeeded', () => {
    const plan = planDefaultListChange({
      action: 'approve',
      rows: [allowlist([{ name: 'Zoom', vendor: 'Zoom Video', minVersion: '5.0' }])],
      titles: [{ name: 'zoom', vendor: 'zoom video' }],
    });
    expect(plan.results[0]).toMatchObject({ outcome: 'succeeded' });
    expect(softwareOf(plan.changed.get('allow-1'))).toEqual([
      { name: 'Zoom', vendor: 'Zoom Video', minVersion: '5.0', permittedOnly: true },
    ]);
  });

  it('approve of a permitted title not on the blocklist is unchanged', () => {
    const plan = planDefaultListChange({
      action: 'approve',
      rows: [allowlist([{ name: 'Zoom', permittedOnly: true }]), blocklist([{ name: 'Other' }])],
      titles: [{ name: 'Zoom', vendor: null }],
    });
    expect(plan.results).toEqual([{ title: { name: 'Zoom', vendor: null }, outcome: 'unchanged' }]);
    expect(plan.changed.size).toBe(0);
    expect(plan.create).toBeNull();
  });

  it('approve removes the title from the Default Blocklist and reports MOVED_FROM_OTHER_LIST', () => {
    const plan = planDefaultListChange({
      action: 'approve',
      rows: [allowlist([]), blocklist([{ name: 'ZOOM' }, { name: 'Other' }])],
      titles: [{ name: 'Zoom', vendor: '' as unknown as null }],
    });
    expect(plan.results[0]).toMatchObject({ outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST' });
    expect(softwareOf(plan.changed.get('block-1'))).toEqual([{ name: 'Other' }]);
    expect(softwareOf(plan.changed.get('allow-1'))).toEqual([{ name: 'Zoom', permittedOnly: true }]);
  });

  it('approve of a permitted title that is also on the blocklist only takes it off the blocklist', () => {
    const plan = planDefaultListChange({
      action: 'approve',
      rows: [allowlist([{ name: 'Zoom', permittedOnly: true }]), blocklist([{ name: 'Zoom' }])],
      titles: [{ name: 'Zoom', vendor: null }],
    });
    expect(plan.results[0]).toMatchObject({ outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST' });
    expect([...plan.changed.keys()]).toEqual(['block-1']);
  });

  it('deny removes it from the Default Allowlist', () => {
    const plan = planDefaultListChange({
      action: 'deny',
      rows: [allowlist([{ name: 'Zoom', permittedOnly: true }]), blocklist([])],
      titles: [{ name: 'Zoom', vendor: null }],
    });
    expect(plan.results[0]).toMatchObject({ outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST' });
    expect(softwareOf(plan.changed.get('allow-1'))).toEqual([]);
    expect(softwareOf(plan.changed.get('block-1'))).toEqual([{ name: 'Zoom' }]);
  });

  it('deny of a title already on the blocklist and not on the allowlist is unchanged', () => {
    const plan = planDefaultListChange({
      action: 'deny', rows: [blocklist([{ name: 'Zoom' }])], titles: [{ name: 'zoom', vendor: null }],
    });
    expect(plan.results[0]).toEqual({ title: { name: 'zoom', vendor: null }, outcome: 'unchanged' });
    expect(plan.changed.size).toBe(0);
  });

  it('clear removes the title from both active default lists and leaves an inactive one alone', () => {
    const plan = planDefaultListChange({
      action: 'clear',
      rows: [allowlist([{ name: 'Zoom' }]), blocklist([{ name: 'Zoom' }], { isActive: false })],
      titles: [{ name: 'Zoom', vendor: null }, { name: 'Absent', vendor: null }],
    });
    expect(plan.results.map((r) => r.outcome)).toEqual(['succeeded', 'unchanged']);
    expect([...plan.changed.keys()]).toEqual(['allow-1']);
  });

  it('Zoom and zoom with vendor null and "" are one title', () => {
    const plan = planDefaultListChange({
      action: 'approve',
      rows: [allowlist([])],
      titles: [{ name: 'Zoom', vendor: null }, { name: 'zoom', vendor: '' as unknown as null }, { name: ' ZOOM ', vendor: null }],
    });
    expect(plan.results).toHaveLength(1);
    expect(softwareOf(plan.changed.get('allow-1'))).toEqual([{ name: 'Zoom', permittedOnly: true }]);
  });

  it('a name with * from inventory is written to match literally, and is not a person\'s wildcard rule', () => {
    const plan = planDefaultListChange({
      action: 'deny',
      rows: [blocklist([{ name: 'Acme*' }])],
      titles: [{ name: 'Acme*', vendor: 'Acme' }],
    });
    // The wildcard rule a person wrote stays; the inventory title gets its own literal rule.
    expect(plan.results[0]).toMatchObject({ outcome: 'succeeded' });
    expect(softwareOf(plan.changed.get('block-1'))).toEqual([
      { name: 'Acme*' },
      { name: 'Acme*', vendor: 'Acme', literalName: true },
    ]);
  });

  it('records the vendor the device reported on the rule', () => {
    const plan = planDefaultListChange({
      action: 'deny', rows: [], titles: [{ name: 'Zoom', vendor: 'Zoom Video Communications, Inc.' }],
    });
    expect(plan.create).toEqual({ software: [{ name: 'Zoom', vendor: 'Zoom Video Communications, Inc.' }] });
  });
});

describe('ruleMatchesTitle', () => {
  it('matches by lowered name and vendor, and needs literalName when the rule name carries *', () => {
    expect(ruleMatchesTitle({ name: 'ZOOM', vendor: 'Zoom' }, { name: 'zoom', vendor: 'zoom' })).toBe(true);
    expect(ruleMatchesTitle({ name: 'Zoom' }, { name: 'Zoom', vendor: 'Zoom' })).toBe(false);
    expect(ruleMatchesTitle({ name: 'Zoom*' }, { name: 'Zoom*', vendor: null })).toBe(false);
    expect(ruleMatchesTitle({ name: 'Zoom*', literalName: true }, { name: 'zoom*', vendor: null })).toBe(true);
  });
});

/**
 * A fake transaction: records every call in `order` and answers queued rows.
 * select() chains end in `.for('no key update')` (the locked read) or are awaited
 * directly (the read of other policies).
 */
function fakeTx(opts: { locked: DefaultListRow[]; others?: Array<{ id: string; rules: unknown }>; created?: { id: string; name: string } }) {
  const order: string[] = [];
  const updates: Array<{ set: Record<string, unknown> }> = [];
  const inserts: Array<Record<string, unknown>> = [];
  const tx: any = {
    execute: vi.fn(async (query: any) => {
      order.push('advisoryLock');
      tx.lastExecute = query;
      return [];
    }),
    select: vi.fn(() => {
      const chain: any = {};
      chain.from = () => chain;
      chain.where = () => chain;
      chain.orderBy = (...args: unknown[]) => { tx.orderByArgs = args; return chain; };
      chain.for = vi.fn(async (mode: string) => { order.push(`lockRows:${mode}`); tx.lastForMode = mode; return opts.locked; });
      chain.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
        order.push('readOthers');
        return Promise.resolve(opts.others ?? []).then(res, rej);
      };
      return chain;
    }),
    update: vi.fn(() => ({
      set: (set: Record<string, unknown>) => {
        updates.push({ set });
        order.push('update');
        return { where: () => Promise.resolve() };
      },
    })),
    insert: vi.fn(() => ({
      values: (values: Record<string, unknown>) => {
        inserts.push(values);
        order.push('insert');
        return { returning: () => Promise.resolve([opts.created ?? { id: 'new-1', name: values.name }]) };
      },
    })),
  };
  return { tx, order, updates, inserts };
}

describe('applyDefaultListChange', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkDefaultListPlacement).mockResolvedValue({ ok: true, overrides: [] });
  });

  it('takes the advisory lock before the placement check', async () => {
    const { tx, order } = fakeTx({ locked: [allowlist([])] });
    vi.mocked(checkDefaultListPlacement).mockImplementation(async () => {
      order.push('placement');
      return { ok: true, overrides: [] };
    });
    await applyDefaultListChange(tx, { orgId: ORG, action: 'approve', titles: [{ name: 'Zoom', vendor: null }], actorUserId: USER });
    expect(order.slice(0, 3)).toEqual(['advisoryLock', 'placement', 'lockRows:no key update']);
    // One lock per organization, keyed by its id.
    expect(JSON.stringify(tx.lastExecute)).toContain(`software-default-lists:${ORG}`);
  });

  it('locks Allowlist before Blocklist (one locked read ordered by name)', async () => {
    const { tx } = fakeTx({ locked: [allowlist([]), blocklist([])] });
    await applyDefaultListChange(tx, { orgId: ORG, action: 'deny', titles: [{ name: 'Zoom', vendor: null }], actorUserId: USER });
    expect(tx.select).toHaveBeenCalled();
    expect(tx.orderByArgs?.length).toBeGreaterThan(0);
    // The first ORDER BY term is the policy name, ascending: 'Default Allowlist' < 'Default Blocklist'.
    expect(new PgDialect().sqlToQuery(tx.orderByArgs[0]).sql).toBe('"software_policies"."name" asc');
    expect(tx.lastForMode).toBe('no key update');
  });

  it('a refused placement of a Deny writes nothing and takes no row lock', async () => {
    const { tx, order } = fakeTx({ locked: [allowlist([])] });
    vi.mocked(checkDefaultListPlacement).mockResolvedValue({ ok: false, body: { error: 'would not apply' } });
    const result = await applyDefaultListChange(tx, { orgId: ORG, action: 'deny', titles: [{ name: 'Zoom', vendor: null }], actorUserId: USER });
    expect(result).toEqual({ refused: { status: 409, body: { error: 'would not apply' } } });
    expect(order).toEqual(['advisoryLock']);
  });

  // #14797: the allowlist would govern no device, but the title is on the Default Blocklist.
  describe('approve where the Default Allowlist would apply to no device', () => {
    beforeEach(() => {
      vi.mocked(checkDefaultListPlacement).mockResolvedValue({ ok: false, body: { error: 'would not apply' } });
    });
    const approve = (tx: any, names: string[], onLocked?: any) => applyDefaultListChange(tx, {
      orgId: ORG, action: 'approve', actorUserId: USER, titles: names.map((name) => ({ name, vendor: null })), onLocked,
    });

    it('takes a denied title off the blocklist and creates no allowlist', async () => {
      const { tx, order, updates, inserts } = fakeTx({ locked: [blocklist([{ name: 'zoom', autoRemove: true }, { name: 'Other' }])] });
      const result = await approve(tx, ['Zoom']);
      expect(result).toEqual({
        applied: {
          target: null, created: false, overrides: [], takenOffOnly: true,
          results: [{ title: { name: 'Zoom', vendor: null }, outcome: 'succeeded', code: 'TAKEN_OFF_BLOCKLIST', changedRows: ['block-1'] }],
          changedRows: [{ id: 'block-1', name: 'Default Blocklist', mode: 'blocklist' }],
        },
      });
      expect(inserts).toEqual([]);
      expect(updates).toHaveLength(1);
      expect(softwareOf(updates[0]!.set.rules)).toEqual([{ name: 'Other' }]);
      expect(updates[0]!.set).toHaveProperty('approvalGeneration');
      expect(order).toEqual(['advisoryLock', 'lockRows:no key update', 'update']);
    });

    it('leaves an existing allowlist alone', async () => {
      const { tx, updates } = fakeTx({ locked: [allowlist([]), blocklist([{ name: 'Zoom' }])] });
      const result = await approve(tx, ['Zoom']);
      expect('applied' in result && result.applied.changedRows.map((r) => r.id)).toEqual(['block-1']);
      expect(updates).toHaveLength(1);
    });

    it('a title that is not on the blocklist keeps the refusal, with nothing written', async () => {
      const { tx, updates, inserts } = fakeTx({ locked: [allowlist([]), blocklist([{ name: 'Other' }])] });
      expect(await approve(tx, ['Zoom'])).toEqual({ refused: { status: 409, body: { error: 'would not apply' } } });
      expect(updates).toEqual([]);
      expect(inserts).toEqual([]);
    });

    it('in a mixed batch the titles that are not on the blocklist are skipped with their own code', async () => {
      const { tx } = fakeTx({ locked: [blocklist([{ name: 'Zoom' }])] });
      const result = await approve(tx, ['Zoom', 'Slack']);
      expect('applied' in result && result.applied.results).toEqual([
        { title: { name: 'Zoom', vendor: null }, outcome: 'succeeded', code: 'TAKEN_OFF_BLOCKLIST', changedRows: ['block-1'] },
        { title: { name: 'Slack', vendor: null }, outcome: 'skipped', code: 'ALLOWLIST_WOULD_NOT_APPLY' },
      ]);
    });

    it("a person's wildcard rule is not the title's own rule: refused", async () => {
      const { tx } = fakeTx({ locked: [blocklist([{ name: 'Zoom*' }])] });
      expect(await approve(tx, ['Zoom*'])).toHaveProperty('refused');
    });

    it('writes no link, so the link checks (onLocked) are not asked', async () => {
      const onLocked = vi.fn(async () => ({ status: 409 as const, body: { error: 'foreign link' } }));
      const { tx } = fakeTx({ locked: [blocklist([{ name: 'Zoom' }])] });
      expect(await approve(tx, ['Zoom'], onLocked)).toHaveProperty('applied');
      expect(onLocked).not.toHaveBeenCalled();
    });
  });

  it('clear never runs the placement check', async () => {
    const { tx } = fakeTx({ locked: [allowlist([{ name: 'Zoom' }])] });
    await applyDefaultListChange(tx, { orgId: ORG, action: 'clear', titles: [{ name: 'Zoom', vendor: null }], actorUserId: USER });
    expect(checkDefaultListPlacement).not.toHaveBeenCalled();
  });

  it('approvalGeneration bumps once per changed list, not per title', async () => {
    const { tx, updates } = fakeTx({
      locked: [allowlist([]), blocklist([{ name: 'A' }, { name: 'B' }, { name: 'C' }])],
    });
    const result = await applyDefaultListChange(tx, {
      orgId: ORG, action: 'approve', actorUserId: USER,
      titles: [{ name: 'A', vendor: null }, { name: 'B', vendor: null }, { name: 'C', vendor: null }],
    });
    expect('applied' in result && result.applied.results.map((r) => r.code)).toEqual([
      'MOVED_FROM_OTHER_LIST', 'MOVED_FROM_OTHER_LIST', 'MOVED_FROM_OTHER_LIST',
    ]);
    expect(updates).toHaveLength(2);
    for (const u of updates) expect(u.set).toHaveProperty('approvalGeneration');
  });

  it('a new denial starts its waiting time now, on a list that is there and on one it creates; a stored one keeps its start', async () => {
    const deny = async (locked: DefaultListRow[]) => {
      const { tx, updates, inserts } = fakeTx({ locked });
      await applyDefaultListChange(tx, { orgId: ORG, action: 'deny', titles: [{ name: 'Zoom', vendor: null }], actorUserId: USER });
      return softwareOf((updates[0]?.set ?? inserts[0]!).rules);
    };
    const since = '2026-01-01T00:00:00.000Z';
    const before = Date.now();
    const onExisting = await deny([blocklist([{ name: 'Old', since }, { name: 'Older' }])]);
    expect(onExisting).toEqual([{ name: 'Old', since }, { name: 'Older' }, { name: 'Zoom', since: expect.any(String) }]);
    expect(Date.parse((onExisting[2] as { since: string }).since)).toBeGreaterThanOrEqual(before);
    expect(await deny([])).toEqual([{ name: 'Zoom', since: expect.any(String) }]);
  });

  it('creates the target list once for many titles', async () => {
    const { tx, inserts, updates } = fakeTx({ locked: [], created: { id: 'allow-new', name: 'Default Allowlist' } });
    const result = await applyDefaultListChange(tx, {
      orgId: ORG, action: 'approve', actorUserId: USER,
      titles: [{ name: 'A', vendor: null }, { name: 'B', vendor: null }],
    });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ orgId: ORG, name: 'Default Allowlist', mode: 'allowlist', createdBy: USER });
    expect(updates).toHaveLength(0);
    expect(result).toMatchObject({ applied: { created: true, target: { id: 'allow-new', name: 'Default Allowlist' } } });
  });

  it('a created list that comes back without a row fails the write instead of reporting success', async () => {
    const { tx } = fakeTx({ locked: [] });
    tx.insert = vi.fn(() => ({ values: () => ({ returning: () => Promise.resolve([]) }) }));
    await expect(applyDefaultListChange(tx, {
      orgId: ORG, action: 'approve', actorUserId: USER, titles: [{ name: 'A', vendor: null }],
    })).rejects.toThrow('The default software list was not created');
  });

  it('runs onLocked after the row lock and before any write; its refusal writes nothing', async () => {
    const { tx, order } = fakeTx({ locked: [allowlist([])] });
    const onLocked = vi.fn(async () => {
      order.push('onLocked');
      return { status: 403 as const, body: { error: 'no' } };
    });
    const result = await applyDefaultListChange(tx, {
      orgId: ORG, action: 'approve', titles: [{ name: 'Zoom', vendor: null }], actorUserId: USER, onLocked,
    });
    expect(result).toEqual({ refused: { status: 403, body: { error: 'no' } } });
    expect(onLocked).toHaveBeenCalledWith(expect.objectContaining({ id: 'allow-1' }));
    expect(order).toEqual(['advisoryLock', 'lockRows:no key update', 'onLocked']);
    expect(order).not.toContain('update');
    expect(order).not.toContain('insert');
  });

  it('clear of a title another active policy names reports GOVERNED_BY_OTHER_POLICY', async () => {
    const { tx } = fakeTx({
      locked: [allowlist([{ name: 'Zoom' }])],
      others: [{ id: 'team-policy', rules: { software: [{ name: 'zoom' }] } }],
    });
    const result = await applyDefaultListChange(tx, {
      orgId: ORG, action: 'clear', actorUserId: USER,
      titles: [{ name: 'Zoom', vendor: null }, { name: 'Slack', vendor: null }],
    });
    expect('applied' in result && result.applied.results).toEqual([
      { title: { name: 'Zoom', vendor: null }, outcome: 'succeeded', code: 'GOVERNED_BY_OTHER_POLICY', changedRows: ['allow-1'] },
      { title: { name: 'Slack', vendor: null }, outcome: 'unchanged' },
    ]);
  });
});
