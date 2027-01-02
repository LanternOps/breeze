import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { titleKeyIdentity } from '@breeze/shared/validators';

// #9635 placement guard: its resolver-backed reads are covered on real
// Postgres by softwarePolicyTie.integration.test.ts; here only the order of
// the steps and what the write does with its answer.
vi.mock('./softwarePolicyCoverage', () => ({
  checkDefaultListPlacement: vi.fn(async () => ({ ok: true, overrides: [] })),
}));

import { checkDefaultListPlacement } from './softwarePolicyCoverage';
import {
  applyDefaultListChange,
  blocklistRulesStillCovering,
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

  describe('approve records an answer and changes nothing else', () => {
    const zoom = { name: 'Zoom', vendor: null };
    const approve = (rows: DefaultListRow[], ...titles: Array<{ name: string; vendor: string | null }>) =>
      planDefaultListChange({ action: 'approve', rows, titles: titles.length > 0 ? titles : [zoom] });

    it('a required rule for every version stays, and the answer is already allowed and required', () => {
      const plan = approve([allowlist([{ name: 'ZOOM', catalogId: '', minVersion: ' ' }])]);
      expect(plan.results).toEqual([{ title: zoom, outcome: 'unchanged', alreadyRequired: true }]);
      expect(plan.changed.size).toBe(0);
      // Taken off the blocklist at the same time, the required rule is still not touched.
      const moved = approve([allowlist([{ name: 'Zoom' }]), blocklist([{ name: 'Zoom' }])]);
      expect(moved.results).toEqual([
        { title: zoom, outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST', changedRows: ['block-1'], alreadyRequired: true },
      ]);
    });

    it.each([
      ['minVersion', { minVersion: '5.0' }],
      ['maxVersion', { maxVersion: '6.0' }],
      ['catalogId', { catalogId: '11111111-1111-4111-8111-111111111111' }],
    ])('rules with a version or a catalog limit stay, and a permitted rule is added beside them (%s)', (_key, limit) => {
      const own = [{ name: 'Zoom', ...limit }, { name: 'Zoom', ...limit, permittedOnly: true }];
      const plan = approve([allowlist(own)]);
      expect(plan.results).toEqual([{ title: zoom, outcome: 'succeeded', changedRows: ['allow-1'] }]);
      expect(softwareOf(plan.changed.get('allow-1'))).toEqual([...own, { name: 'Zoom', permittedOnly: true }]);
    });

    it('a rule with another letter that lower case joins gets the own rule of the title beside it, once', () => {
      const kelvin = { name: '\u212aiosk', vendor: null };
      const plan = approve([allowlist([{ name: 'Kiosk' }])], kelvin);
      expect(softwareOf(plan.changed.get('allow-1'))).toEqual([{ name: 'Kiosk' }, { name: '\u212aiosk', permittedOnly: true }]);
      expect(approve([allowlist([{ name: 'Kiosk' }, { name: '\u212aiosk', permittedOnly: true }])], kelvin).results[0]?.outcome).toBe('unchanged');
      // A name that a device reports with a space at its end.
      expect(approve([allowlist([{ name: 'Zoom ', permittedOnly: true }])], { name: 'Zoom ', vendor: null }).results[0]?.outcome).toBe('unchanged');
    });

    it('every denial of the title goes, from every active list', () => {
      const plan = approve([
        allowlist([], { rules: {
          software: [], allowUnknown: false,
          denied: [{ name: 'zoom' }, { name: 'Zoom', maxVersion: '3' }, { name: 'Other', autoRemove: true }],
        } }),
        blocklist([{ name: 'Zoom', autoRemove: true }, { name: 'ZOOM', minVersion: '2' }, { name: 'Zoom', catalogId: 'c' }, { name: 'Other' }]),
        blocklist([{ name: 'Zoom' }], { id: 'block-2' }),
      ]);
      expect(plan.results).toEqual([
        { title: zoom, outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST', changedRows: ['allow-1', 'block-1', 'block-2'] },
      ]);
      expect(plan.changed.get('allow-1')).toEqual({
        software: [{ name: 'Zoom', permittedOnly: true }], allowUnknown: false, denied: [{ name: 'Other', autoRemove: true }],
      });
      expect(softwareOf(plan.changed.get('block-1'))).toEqual([{ name: 'Other' }]);
      expect(softwareOf(plan.changed.get('block-2'))).toEqual([]);
    });

    it('a wildcard denial stays and is named', () => {
      const rows = [
        allowlist([], { rules: { software: [], denied: [{ name: 'Zo*' }] } }),
        blocklist([{ name: 'Zoom*', autoRemove: true }, { name: 'Zoom' }], { enforceMode: true }),
      ];
      const plan = approve(rows, { name: 'Zoom', vendor: 'Zoom Inc' });
      // The rule without a vendor is not the own rule of a title that has one.
      expect(plan.changed.has('block-1')).toBe(false);
      expect((plan.changed.get('allow-1') as unknown as { denied: unknown }).denied).toEqual([{ name: 'Zo*' }]);
      expect(blocklistRulesStillCovering(rows, plan, { name: 'Zoom', vendor: 'Zoom Inc' })).toEqual([
        { name: 'Zo*', vendor: null, removes: false },
        { name: 'Zoom*', vendor: null, removes: true },
        { name: 'Zoom', vendor: null, removes: false },
      ]);
    });

    it('a denial of the allowlist that removes by itself says so', () => {
      const rows = [allowlist([], { enforceMode: true, rules: { software: [], denied: [{ name: 'Zo*', autoRemove: true }] } })];
      expect(blocklistRulesStillCovering(rows, approve(rows), zoom)).toEqual([{ name: 'Zo*', vendor: null, removes: true }]);
    });

    it('without an allowlist: a denied title leaves the blocklist, any other is refused with SOFTWARE_ANSWER_NOT_STORABLE', () => {
      const plan = approve([blocklist([{ name: 'zoom' }, { name: 'Other' }])], zoom, { name: 'Slack', vendor: null });
      expect(plan.results).toEqual([
        { title: zoom, outcome: 'succeeded', code: 'TAKEN_OFF_BLOCKLIST', changedRows: ['block-1'] },
        { title: { name: 'Slack', vendor: null }, outcome: 'skipped', code: 'SOFTWARE_ANSWER_NOT_STORABLE' },
      ]);
      expect(softwareOf(plan.changed.get('block-1'))).toEqual([{ name: 'Other' }]);
      for (const rows of [[], [blocklist([])], [blocklist([{ name: 'Zoom*' }])]]) {
        const none = approve(rows);
        expect(none.results).toEqual([{ title: zoom, outcome: 'skipped', code: 'SOFTWARE_ANSWER_NOT_STORABLE' }]);
        expect([none.create, none.changed.size]).toEqual([null, 0]);
      }
    });

    it('without an allowlist: a title that the blocklist holds as approved is unchanged, and the entry stays', () => {
      const rows = [blocklist([{ name: 'Zoom' }], { rules: { software: [], approved: [{ name: 'Zoom' }] } })];
      expect(approve(rows)).toMatchObject({ results: [{ title: zoom, outcome: 'unchanged' }] });
      const both = [blocklist([], { rules: { software: [{ name: 'Zoom' }], approved: [{ name: 'Zoom' }] } })];
      const plan = approve(both);
      expect(plan.results[0]).toMatchObject({ outcome: 'succeeded', code: 'TAKEN_OFF_BLOCKLIST' });
      expect(plan.changed.get('block-1')).toEqual({ software: [], approved: [{ name: 'Zoom' }] });
    });

    it('a switched-off list is not written and is named', () => {
      const off = { isActive: false };
      // The active allowlist takes the answer; the switched-off blocklist still denies the title.
      const plan = approve([allowlist([]), blocklist([{ name: 'Zoom' }], off)]);
      expect([...plan.changed.keys()]).toEqual(['allow-1']);
      expect(plan.results[0]).toMatchObject({ outcome: 'succeeded', switchedOff: [{ name: 'Default Blocklist', answer: 'denied' }] });
      expect(plan.results[0]).not.toHaveProperty('code');
      // The title leaves the blocklist; the switched-off allowlist holds it with the same answer.
      const other = approve([allowlist([{ name: 'Zoom' }], off), blocklist([{ name: 'Zoom' }])]);
      expect([...other.changed.keys()]).toEqual(['block-1']);
      expect(other.results[0]).toMatchObject({ code: 'TAKEN_OFF_BLOCKLIST', switchedOff: [{ name: 'Default Allowlist', answer: 'approved' }] });
    });

    it.each([
      ['an allowlist', [allowlist([], { isActive: false })]],
      ['an allowlist beside an active blocklist without the title', [allowlist([], { isActive: false }), blocklist([])]],
      ['a blocklist that denies the title', [blocklist([{ name: 'Zoom' }], { isActive: false })]],
    ])('only a switched-off list could take the answer: SOFTWARE_DEFAULT_LIST_OFF (%s)', (_name, rows) => {
      const plan = approve(rows);
      expect(plan.results[0]).toMatchObject({ outcome: 'skipped', code: 'SOFTWARE_DEFAULT_LIST_OFF' });
      expect(plan.changed.size).toBe(0);
    });

    it('a list with the name of a default and another mode is not a default list', () => {
      const plan = approve([allowlist([], { mode: 'audit' }), blocklist([{ name: 'Zoom' }], { mode: 'audit' })]);
      expect(plan.results[0]).toMatchObject({ outcome: 'skipped', code: 'SOFTWARE_ANSWER_NOT_STORABLE' });
      expect(plan.changed.size).toBe(0);
    });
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

  describe('deny', () => {
    const zoom = { name: 'Zoom', vendor: 'Zoom Inc' };
    const deny = (rows: DefaultListRow[], facts?: Parameters<typeof planDefaultListChange>[0]['facts']) =>
      planDefaultListChange({ action: 'deny', rows, titles: [zoom], facts });
    const identity = titleKeyIdentity(zoom);

    it('every allow rule of the title goes, required ones too, and a list that is switched off is left alone', () => {
      const plan = deny([
        allowlist([{ ...zoom }, { ...zoom, minVersion: '2' }, { name: 'Other' }]),
        allowlist([{ ...zoom }], { id: 'allow-off', isActive: false }),
        blocklist([], { rules: { software: [], approved: [{ ...zoom }] } }),
      ]);
      expect(plan.results[0]).toMatchObject({ outcome: 'succeeded', code: 'MOVED_FROM_OTHER_LIST' });
      expect([...plan.changed.keys()].sort()).toEqual(['allow-1', 'block-1']);
      expect(softwareOf(plan.changed.get('allow-1'))).toEqual([{ name: 'Other' }]);
      expect(plan.changed.get('block-1')).toEqual({ software: [zoom], approved: [] });
    });

    it.each([['maxVersion', { maxVersion: '3' }], ['catalogId', { catalogId: 'c1' }]])('a denial with a limit stays with its flag, and a new rule covers the rest (%s)', (_key, limit) => {
      const limited = { ...zoom, ...limit, autoRemove: true };
      expect(softwareOf(deny([blocklist([limited])]).changed.get('block-1'))).toEqual([limited, zoom]);
      // With a rule for every version beside it there is nothing to add.
      expect(deny([blocklist([limited, zoom])])).toMatchObject({ results: [{ outcome: 'unchanged' }] });
    });

    it.each<[string, Record<string, unknown>, string[]?]>([
      ['a wildcard', { name: 'Zo*' }],
      ['the name without a vendor', { name: 'zoom' }],
      ['the catalog item of a device', { name: 'Suite', catalogId: 'c1' }, ['c1']],
    ])('a title that another rule requires is skipped, and the rule is named (%s)', (_what, rule, catalogIds) => {
      const facts = catalogIds ? { catalogIds: new Map([[identity, new Set(catalogIds)]]) } : undefined;
      const plan = deny([allowlist([zoom, rule]), blocklist([])], facts);
      expect(plan.results).toEqual([{ title: zoom, outcome: 'skipped', code: 'SOFTWARE_TITLE_REQUIRED', requiredBy: rule.name }]);
      expect([plan.changed.size, plan.create]).toEqual([0, null]);
      expect(deny([allowlist([{ ...rule, permittedOnly: true }]), blocklist([])], facts).results[0]!.outcome).toBe('succeeded');
      expect(deny([allowlist([rule], { isActive: false }), blocklist([])], facts).results[0]!.outcome).toBe('succeeded');
    });

    it('a title that Breeze installs is skipped', () => {
      const plan = deny([], { managed: new Map([[identity, { configPolicyName: 'Security' }]]) });
      expect(plan.results).toEqual([{ title: zoom, outcome: 'skipped', code: 'SOFTWARE_MANAGED_BY_POLICY', managedBy: 'Security' }]);
      expect(plan.create).toBeNull();
    });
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

  it('clear takes the title off denied and approved too', () => {
    const plan = planDefaultListChange({
      action: 'clear',
      rows: [
        allowlist([], { rules: { software: [], denied: [{ name: 'Zoom' }, { name: 'Other' }] } }),
        blocklist([], { rules: { software: [], approved: [{ name: 'Zoom' }] } }),
      ],
      titles: [{ name: 'Zoom', vendor: null }],
    });
    expect(plan.results[0]).toMatchObject({ outcome: 'succeeded', changedRows: ['allow-1', 'block-1'] });
    expect(plan.changed.get('allow-1')).toEqual({ software: [], denied: [{ name: 'Other' }] });
    expect(plan.changed.get('block-1')).toEqual({ software: [], approved: [] });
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
  it('tells names apart as the evaluator does, not as lower case does', () => {
    expect(ruleMatchesTitle({ name: '\u212aiosk' }, { name: 'Kiosk', vendor: null })).toBe(false);
    // Two spellings of one letter that upper case joins and lower case does not.
    expect(ruleMatchesTitle({ name: 'ΟΔΟΣ' }, { name: 'οδος', vendor: null })).toBe(true);
    expect(ruleMatchesTitle({ name: 'οδος' }, { name: 'οδοσ', vendor: null })).toBe(true);
  });

  it.each(['approve', 'deny', 'clear'] as const)('%s leaves the rule of the other name where it is', (action) => {
    const other = { name: '\u212aiosk' };
    const rows = [allowlist([other]), blocklist([other])];
    const plan = planDefaultListChange({ action, rows, titles: [{ name: 'Kiosk', vendor: null }] });
    for (const row of rows) expect(softwareOf(plan.changed.get(row.id) ?? row.rules)).toContainEqual(other);
    if (action === 'clear') expect(plan.results[0]?.outcome).toBe('unchanged');
  });

  it('matches by name and vendor, and needs literalName when the rule name carries *', () => {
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
    await applyDefaultListChange(tx, { orgId: ORG, action: 'deny', titles: [{ name: 'Zoom', vendor: null }], actorUserId: USER });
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

  describe('approve', () => {
    const approve = (tx: any, names: string[], hooks: Record<string, unknown> = {}) => applyDefaultListChange(tx, {
      orgId: ORG, action: 'approve', actorUserId: USER, titles: names.map((name) => ({ name, vendor: null })), ...hooks,
    });

    it('calls no placement check, creates no list, and asks neither onLocked nor onChange', async () => {
      const [onLocked, onChange] = [vi.fn(), vi.fn()];
      const { tx, order, inserts } = fakeTx({ locked: [allowlist([]), blocklist([{ name: 'Zoom' }])] });
      const result = await approve(tx, ['Zoom'], { onLocked, onChange });
      expect('applied' in result && result.applied).toMatchObject({ target: { id: 'allow-1' }, created: false, overrides: [] });
      expect(order).toEqual(['advisoryLock', 'lockRows:no key update', 'update', 'update']);
      expect(inserts).toEqual([]);
      for (const asked of [checkDefaultListPlacement, onLocked, onChange]) expect(asked).not.toHaveBeenCalled();
    });

    it('takes a denied title off the blocklist and creates no allowlist', async () => {
      const { tx, order, updates, inserts } = fakeTx({ locked: [blocklist([{ name: 'zoom', autoRemove: true }, { name: 'Other' }])] });
      const result = await approve(tx, ['Zoom']);
      expect(result).toEqual({
        applied: {
          target: null, created: false, overrides: [], blocklist: { id: 'block-1', name: 'Default Blocklist' },
          activeListIds: ['block-1'],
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

    it('nothing could be stored: 409 for the whole request, nothing written', async () => {
      const { tx, updates, inserts } = fakeTx({ locked: [blocklist([{ name: 'Other' }])] });
      expect(await approve(tx, ['Zoom', 'Slack'])).toEqual({
        refused: { status: 409, body: {
          error: expect.stringMatching(/no "Default Allowlist".*Create an allowlist.*under Software policies/), code: 'SOFTWARE_ANSWER_NOT_STORABLE',
        } },
      });
      expect([updates, inserts]).toEqual([[], []]);
    });

    it('only switched-off lists: 409 that names them', async () => {
      const { tx, updates } = fakeTx({ locked: [allowlist([], { isActive: false })] });
      const result = await approve(tx, ['Zoom']);
      expect(result).toEqual({ refused: { status: 409, body: {
        error: expect.stringContaining('"Default Allowlist" is switched off'), code: 'SOFTWARE_DEFAULT_LIST_OFF', lists: ['Default Allowlist'],
      } } });
      expect(updates).toEqual([]);
    });

    it('names only a list that could take the answer', async () => {
      const off = { isActive: false };
      const lists = async (locked: DefaultListRow[]) => {
        const result = await approve(fakeTx({ locked }).tx, ['Zoom']);
        return 'refused' in result ? (result.refused.body as { lists?: string[] }).lists : null;
      };
      expect(await lists([allowlist([], off), blocklist([{ name: 'Other' }], off)])).toEqual(['Default Allowlist']);
      expect(await lists([allowlist([], off), blocklist([{ name: 'Zoom' }], off)])).toEqual(['Default Allowlist']);
      expect(await lists([blocklist([{ name: 'Zoom' }], off)])).toEqual(['Default Blocklist']);
    });

    it('in a mixed batch the titles that cannot be stored are skipped with their own code', async () => {
      const { tx } = fakeTx({ locked: [blocklist([{ name: 'Zoom' }])] });
      const result = await approve(tx, ['Zoom', 'Slack']);
      expect('applied' in result && result.applied.results.map((r) => [r.outcome, r.code])).toEqual([
        ['succeeded', 'TAKEN_OFF_BLOCKLIST'], ['skipped', 'SOFTWARE_ANSWER_NOT_STORABLE'],
      ]);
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
    const { tx, inserts, updates } = fakeTx({ locked: [], created: { id: 'block-new', name: 'Default Blocklist' } });
    const result = await applyDefaultListChange(tx, {
      orgId: ORG, action: 'deny', actorUserId: USER,
      titles: [{ name: 'A', vendor: null }, { name: 'B', vendor: null }],
    });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ orgId: ORG, name: 'Default Blocklist', mode: 'blocklist', createdBy: USER });
    expect(updates).toHaveLength(0);
    expect(result).toMatchObject({ applied: { created: true, target: { id: 'block-new', name: 'Default Blocklist' } } });
  });

  it('a created list that comes back without a row fails the write instead of reporting success', async () => {
    const { tx } = fakeTx({ locked: [] });
    tx.insert = vi.fn(() => ({ values: () => ({ returning: () => Promise.resolve([]) }) }));
    await expect(applyDefaultListChange(tx, {
      orgId: ORG, action: 'deny', actorUserId: USER, titles: [{ name: 'A', vendor: null }],
    })).rejects.toThrow('The default software list was not created');
  });

  it('runs onLocked after the row lock and before any write; its refusal writes nothing', async () => {
    const { tx, order } = fakeTx({ locked: [blocklist([])] });
    const onLocked = vi.fn(async () => {
      order.push('onLocked');
      return { status: 403 as const, body: { error: 'no' } };
    });
    const result = await applyDefaultListChange(tx, {
      orgId: ORG, action: 'deny', titles: [{ name: 'Zoom', vendor: null }], actorUserId: USER, onLocked,
    });
    expect(result).toEqual({ refused: { status: 403, body: { error: 'no' } } });
    expect(onLocked).toHaveBeenCalledWith(expect.objectContaining({ id: 'block-1' }));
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
