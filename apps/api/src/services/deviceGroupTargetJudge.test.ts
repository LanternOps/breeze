import { describe, expect, it, vi } from 'vitest';
import { hasAmbiguousRuleNode, judgeGroupGraph, MAX_JUDGED_GROUPS, storedFieldListChangesReview, type GatedGroup } from './deviceGroupTargetJudge';

const G = (n: number) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const rule = (field: string, value: unknown = field === 'osType' ? 'windows' : 'x', operator = 'equals') => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const group = (n: number, over: Partial<GatedGroup> = {}): GatedGroup => ({
  id: G(n), orgId: ORG, type: 'dynamic', siteId: null, filterFieldsUsed: [], filterConditions: null, hasRuleMembers: false, ...over,
});
const link = (from: number, to: number | number[], operator = Array.isArray(to) ? 'in' : 'equals') =>
  group(from, { filterConditions: all(rule('groupId', Array.isArray(to) ? to.map(G) : G(to), operator)) });
const loader = (...groups: GatedGroup[]) => vi.fn(async (ids: string[]) => groups.filter((g) => ids.includes(g.id)));

async function verdictOf(root: number, ...groups: GatedGroup[]) {
  const { verdicts } = await judgeGroupGraph([G(root)], { load: loader(...groups) });
  return verdicts.get(G(root));
}

describe('judgeGroupGraph', () => {
  it('allows a group on allowed fields and a nested group over one', async () => {
    expect(await verdictOf(1, group(1, { filterConditions: all(rule('osType')) }))).toEqual({ allowed: true });
    expect(await verdictOf(1, link(1, 2), group(2, { filterConditions: all(rule('siteId')) }))).toEqual({ allowed: true });
  });

  // #14387: group routes store any value, so a stored condition whose operator
  // takes no value can hold `value: null`; such a group stays a valid target.
  it('allows a stored rule holding value null on an operator that takes no value', async () => {
    expect(await verdictOf(1, group(1, { filterConditions: all(rule('osType'), rule('enrolledAt', null, 'isNull')) }))).toEqual({ allowed: true });
  });

  // #14387: a value its column cannot read is refused when a rule is written,
  // not when a stored one is read, so such a group is judged as it was before.
  it('judges a stored rule holding an empty site id as it did before', async () => {
    expect(await verdictOf(1, group(1, { filterConditions: all(rule('osType'), rule('siteId', '')) }))).toEqual({ allowed: true });
  });

  it('refuses a group on its current rules whatever the stored field list says, naming the fields', async () => {
    for (const filterFieldsUsed of [[], null, ['osType']]) {
      expect(await verdictOf(1, group(1, { filterFieldsUsed, filterConditions: all(rule('hostname')) })))
        .toEqual({ allowed: false, reason: 'refused_fields', fields: ['hostname'], causeGroupId: G(1) , reviewable: true });
    }
  });

  it.each(['equals', 'notEquals', 'in', 'notIn'])('refuses through a reference (%s), naming the referenced group', async (operator) => {
    const value = operator === 'in' || operator === 'notIn' ? [G(2)] : G(2);
    const outer = group(1, { filterConditions: all(rule('osType'), rule('groupId', value, operator)) });
    expect(await verdictOf(1, outer, group(2, { filterConditions: all(rule('tags', 'pos', 'contains')) })))
      .toEqual({ allowed: false, reason: 'refused_fields', fields: ['tags'], causeGroupId: G(2) , reviewable: true });
  });

  it('refuses a reference to a group that is not found, or that another org holds', async () => {
    expect(await verdictOf(1, link(1, 2))).toEqual({ allowed: false, reason: 'unavailable', fields: [], causeGroupId: G(2) , reviewable: false });
    expect(await verdictOf(1, link(1, 2), group(2, { orgId: OTHER_ORG })))
      .toEqual({ allowed: false, reason: 'unavailable', fields: [], causeGroupId: G(2) , reviewable: false });
    expect(await verdictOf(1, link(1, 2), group(2, { orgId: null })))
      .toEqual({ allowed: false, reason: 'unavailable', fields: [], causeGroupId: G(2) , reviewable: false });
  });

  it('refuses a requested group that is not found, or that is outside the required org', async () => {
    expect(await verdictOf(1)).toEqual({ allowed: false, reason: 'unavailable', fields: [], causeGroupId: G(1) , reviewable: false });
    const { verdicts } = await judgeGroupGraph([G(1)], { load: loader(group(1, { orgId: OTHER_ORG })), rootOrgId: ORG });
    expect(verdicts.get(G(1))).toMatchObject({ allowed: false, reason: 'unavailable', causeGroupId: G(1) });
  });

  it('refuses a group holding members its current definition does not explain', async () => {
    expect(await verdictOf(1, group(1, { type: 'static', hasRuleMembers: true })))
      .toEqual({ allowed: false, reason: 'unexplained_members', fields: [], causeGroupId: G(1) , reviewable: false });
    expect(await verdictOf(1, link(1, 2), group(2, { hasRuleMembers: true })))
      .toMatchObject({ allowed: false, reason: 'unexplained_members', causeGroupId: G(2) });
  });

  it('refuses rules it cannot read', async () => {
    expect(await verdictOf(1, group(1, { filterConditions: all() })))
      .toEqual({ allowed: false, reason: 'unreadable_rules', fields: [], causeGroupId: G(1) , reviewable: false });
    expect(await verdictOf(1, group(1, { filterConditions: all(rule('groupId', 'not-a-group')) })))
      .toMatchObject({ allowed: false, reason: 'unreadable_rules' });
  });

  it('a static group\'s leftover rules decide nothing', async () => {
    expect(await verdictOf(1, group(1, { type: 'static', filterConditions: all(rule('groupId', G(9))) }))).toEqual({ allowed: true });
    expect(await verdictOf(1, group(1, { type: 'static', filterFieldsUsed: ['hostname'], filterConditions: all(rule('hostname')) }))).toEqual({ allowed: true });
  });

  describe('cycles', () => {
    it('refuses a group that names itself, and two groups that name each other, without reading forever', async () => {
      const load = loader(link(1, 1));
      const { verdicts } = await judgeGroupGraph([G(1)], { load });
      expect(verdicts.get(G(1))).toEqual({ allowed: false, reason: 'cycle', fields: [], causeGroupId: G(1) , reviewable: false });
      expect(load).toHaveBeenCalledTimes(1);

      const pair = loader(link(1, 2), link(2, 1));
      const both = await judgeGroupGraph([G(1)], { load: pair });
      expect(both.verdicts.get(G(1))).toEqual({ allowed: false, reason: 'cycle', fields: [], causeGroupId: G(1) , reviewable: false });
      expect(pair).toHaveBeenCalledTimes(2);
    });

    it('refuses a cycle below the requested group, naming the group that closes it', async () => {
      expect(await verdictOf(1, link(1, 2), link(2, 3), link(3, 2))).toEqual({ allowed: false, reason: 'cycle', fields: [], causeGroupId: G(2) , reviewable: false });
    });

    it('two paths to one group are not a cycle', async () => {
      expect(await verdictOf(1, link(1, [2, 3]), link(2, 4), link(3, 4), group(4, { type: 'static' }))).toEqual({ allowed: true });
    });
  });

  describe('the bound', () => {
    const chain = (length: number) => [
      ...Array.from({ length: length - 1 }, (_, i) => link(i + 1, i + 2)),
      group(length, { type: 'static' }),
    ];

    it(`allows ${MAX_JUDGED_GROUPS} groups including the requested one, and refuses one more`, async () => {
      expect(MAX_JUDGED_GROUPS).toBe(50);
      expect(await verdictOf(1, ...chain(MAX_JUDGED_GROUPS))).toEqual({ allowed: true });
      expect(await verdictOf(1, ...chain(MAX_JUDGED_GROUPS + 1))).toMatchObject({ allowed: false, reason: 'limit', fields: [] });
    });

    it('counts distinct groups, so a wide list past the bound is refused without reading past it', async () => {
      const wide = Array.from({ length: MAX_JUDGED_GROUPS }, (_, i) => group(i + 2, { type: 'static' }));
      const load = loader(link(1, wide.map((_, i) => i + 2)), ...wide);
      const { verdicts } = await judgeGroupGraph([G(1)], { load });
      expect(verdicts.get(G(1))).toMatchObject({ allowed: false, reason: 'limit', causeGroupId: G(1) });
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('a long chain is read at most once per level the bound allows', async () => {
      const load = loader(...chain(MAX_JUDGED_GROUPS * 2));
      await judgeGroupGraph([G(1)], { load });
      expect(load).toHaveBeenCalledTimes(MAX_JUDGED_GROUPS);
    });
  });

  describe('reads', () => {
    it('reads each group once per judgement, level by level, whoever names it', async () => {
      const load = loader(link(1, [2, 3]), link(2, 4), link(3, 4), group(4, { type: 'static' }), link(5, 4), group(6, { filterConditions: all(rule('osType')) }));
      const { verdicts } = await judgeGroupGraph([G(1), G(5), G(6), G(1).toUpperCase()], { load });
      expect([...verdicts.values()].every((v) => v.allowed)).toBe(true);
      expect(load.mock.calls).toEqual([[[G(1), G(5), G(6)]], [[G(2), G(3), G(4)]]]);
    });

    it('does not read a group again after it was not found', async () => {
      const load = loader(link(1, 9), link(2, 3), link(3, 9));
      const { verdicts } = await judgeGroupGraph([G(9), G(1), G(2)], { load });
      expect([...verdicts.values()].map((v) => v.allowed)).toEqual([false, false, false]);
      expect(load.mock.calls).toEqual([[[G(9), G(1), G(2)]], [[G(3)]]]);
    });

    it('makes no read past the requested groups when none references another', async () => {
      const load = loader(group(1, { filterConditions: all(rule('osType')) }), group(2, { type: 'static' }));
      await judgeGroupGraph([G(1), G(2)], { load });
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('makes no read for no groups', async () => {
      const load = loader();
      expect((await judgeGroupGraph([], { load })).verdicts.size).toBe(0);
      expect(load).not.toHaveBeenCalled();
    });

    it('returns refusals instead of throwing for every kind of unsafe graph', async () => {
      const load = loader(link(1, 1), link(2, 99), group(3, { filterConditions: 'garbage' }), group(4, { hasRuleMembers: true }));
      const { verdicts } = await judgeGroupGraph([G(1), G(2), G(3), G(4)], { load });
      expect([...verdicts.values()].map((v) => (v.allowed ? 'allowed' : v.reason)))
        .toEqual(['cycle', 'unavailable', 'unreadable_rules', 'unexplained_members']);
    });
  });
});

describe('a node that is both a condition and a group', () => {
  const ambiguous = { field: 'osType', operator: 'OR', value: 'linux', conditions: [{ field: 'hostname', operator: 'contains', value: 'pos' }] };

  it('is found at any depth of a filter', () => {
    expect(hasAmbiguousRuleNode(all(rule('osType'), all(ambiguous)))).toBe(true);
    expect(hasAmbiguousRuleNode(all(rule('osType'), all(rule('siteId'))))).toBe(false);
  });

  it('makes stored rules unreadable', async () => {
    const { verdicts } = await judgeGroupGraph([G(1)], { load: async () => [group(1, { filterConditions: all(ambiguous) })] });
    expect(verdicts.get(G(1))).toMatchObject({ allowed: false, reason: 'unreadable_rules' });
  });
});

describe('groups reached through an exclusion', () => {
  /** A load spy recording each call's ids as numbers, over rows that may differ per loader. */
  const recording = (calls: number[][], ...groups: GatedGroup[]) => vi.fn(async (ids: string[]) => {
    calls.push(ids.map((id) => Number(id.slice(-12))).sort((a, b) => a - b));
    return groups.filter((g) => ids.includes(g.id));
  });
  const refs = (n: number, ...to: Array<[number, string]>) =>
    group(n, { filterConditions: all(...to.map(([id, operator]) => rule('groupId', operator === 'in' || operator === 'notIn' ? [G(id)] : G(id), operator))) });

  it('reads groups reached only through `equals` or `in` with `load`, and any below a `notEquals` or `notIn` with `loadExcluded`', async () => {
    const graph = [refs(1, [2, 'equals'], [5, 'in']), refs(2, [3, 'notEquals']), refs(3, [4, 'in']), group(4, { type: 'static' }), group(5, { type: 'static' })];
    const plain: number[][] = [];
    const excluded: number[][] = [];
    const { verdicts } = await judgeGroupGraph([G(1)], { load: recording(plain, ...graph), loadExcluded: recording(excluded, ...graph) });
    expect(verdicts.get(G(1))).toEqual({ allowed: true });
    expect(plain).toEqual([[1], [2, 5]]);
    expect(excluded).toEqual([[3], [4]]);
  });

  it('a group reached both ways is read as excluded, and so is every group below it', async () => {
    const graph = [refs(1, [2, 'in'], [3, 'notIn']), refs(3, [2, 'equals']), refs(2, [4, 'equals'])];
    const plain: number[][] = [];
    const excluded: number[][] = [];
    const { verdicts } = await judgeGroupGraph([G(1)], {
      load: recording(plain, ...graph, group(4, { type: 'static' })),
      loadExcluded: recording(excluded, ...graph, group(4, { type: 'static', hasRuleMembers: true })),
    });
    expect(excluded.flat().sort()).toEqual([2, 3, 4]);
    expect(verdicts.get(G(1))).toEqual({ allowed: false, reason: 'unexplained_members', fields: [], causeGroupId: G(4) , reviewable: false });
  });

  it('judges an excluded group on its excluded read', async () => {
    const outer = refs(1, [2, 'notIn']);
    const { verdicts } = await judgeGroupGraph([G(1)], {
      load: loader(outer, group(2, { type: 'static' })),
      loadExcluded: loader(group(2, { type: 'static', hasRuleMembers: true })),
    });
    expect(verdicts.get(G(1))).toEqual({ allowed: false, reason: 'unexplained_members', fields: [], causeGroupId: G(2) , reviewable: false });
  });

  it('without `loadExcluded`, reads every group once with `load`', async () => {
    const load = loader(refs(1, [2, 'notIn']), refs(2, [3, 'equals']), group(3, { type: 'static' }));
    const { verdicts } = await judgeGroupGraph([G(1)], { load });
    expect(verdicts.get(G(1))).toEqual({ allowed: true });
    expect(load).toHaveBeenCalledTimes(3);
  });
});

describe('the reviewed verdict: device-reported fields keep the walk going', () => {
  const hostnameAnd = (n: number, ...more: unknown[]) => group(n, { filterConditions: all(rule('hostname'), ...more) });

  it('a hostname group is refused_fields with reviewable true', async () => {
    expect(await verdictOf(1, hostnameAnd(1)))
      .toEqual({ allowed: false, reason: 'refused_fields', fields: ['hostname'], causeGroupId: G(1), reviewable: true });
  });

  it('a hostname group that references a group in a cycle is refused cycle (reviewable false)', async () => {
    expect(await verdictOf(1, hostnameAnd(1, rule('groupId', G(2))), link(2, 3), link(3, 2)))
      .toEqual({ allowed: false, reason: 'cycle', fields: [], causeGroupId: G(2), reviewable: false });
  });

  it('a hostname group whose reference is unavailable is refused unavailable', async () => {
    expect(await verdictOf(1, hostnameAnd(1, rule('groupId', G(2)))))
      .toEqual({ allowed: false, reason: 'unavailable', fields: [], causeGroupId: G(2), reviewable: false });
    expect(await verdictOf(1, hostnameAnd(1, rule('groupId', G(2))), group(2, { orgId: OTHER_ORG })))
      .toEqual({ allowed: false, reason: 'unavailable', fields: [], causeGroupId: G(2), reviewable: false });
  });

  it.each(['in', 'notIn'])('a group referencing a reviewable group with "%s" is reviewable with its own causeGroupId', async (operator) => {
    const outer = group(1, { filterConditions: all(rule('osType'), rule('groupId', [G(2)], operator)) });
    expect(await verdictOf(1, outer, hostnameAnd(2)))
      .toEqual({ allowed: false, reason: 'refused_fields', fields: ['hostname'], causeGroupId: G(2), reviewable: true });
    // Judged together, each requested group carries its own verdict.
    const { verdicts } = await judgeGroupGraph([G(1), G(2)], { load: loader(outer, hostnameAnd(2)) });
    expect(verdicts.get(G(1))).toMatchObject({ reason: 'refused_fields', causeGroupId: G(2), reviewable: true });
    expect(verdicts.get(G(2))).toMatchObject({ reason: 'refused_fields', causeGroupId: G(2), reviewable: true });
  });

  it('a hostname group over the 50-group limit is refused limit', async () => {
    const wide = Array.from({ length: MAX_JUDGED_GROUPS }, (_, i) => group(i + 2, { type: 'static' }));
    expect(await verdictOf(1, hostnameAnd(1, rule('groupId', wide.map((g) => g.id), 'in')), ...wide))
      .toMatchObject({ allowed: false, reason: 'limit', reviewable: false });
  });

  it('a static group with a leftover hostname rule is allowed (as today)', async () => {
    expect(await verdictOf(1, group(1, { type: 'static', filterFieldsUsed: ['hostname'], filterConditions: all(rule('hostname')) })))
      .toEqual({ allowed: true });
  });

  it('a hard refusal deeper down wins over device-reported fields found first, at any depth', async () => {
    // Two levels below the reviewable root, behind another reviewable group.
    expect(await verdictOf(1, hostnameAnd(1, rule('groupId', G(2))), hostnameAnd(2, rule('groupId', G(3))), group(3, { hasRuleMembers: true })))
      .toEqual({ allowed: false, reason: 'unexplained_members', fields: [], causeGroupId: G(3), reviewable: false });
    expect(await verdictOf(1, hostnameAnd(1, rule('groupId', G(2))), group(2, { filterConditions: 'garbage' })))
      .toMatchObject({ allowed: false, reason: 'unreadable_rules', causeGroupId: G(2), reviewable: false });
    // A sibling on the same level, listed after the reviewable one.
    expect(await verdictOf(1, group(1, { filterConditions: all(rule('groupId', [G(2), G(3)], 'in')) }), hostnameAnd(2)))
      .toEqual({ allowed: false, reason: 'unavailable', fields: [], causeGroupId: G(3), reviewable: false });
  });

  it('names the first group with device-reported fields when the whole graph is otherwise sound', async () => {
    const graph = [group(1, { filterConditions: all(rule('groupId', [G(2), G(3)], 'in')) }), hostnameAnd(2, rule('groupId', G(4))), group(3, { filterConditions: all(rule('tags', 'pos', 'contains')) }), group(4, { type: 'static' })];
    expect(await verdictOf(1, ...graph))
      .toEqual({ allowed: false, reason: 'refused_fields', fields: ['hostname'], causeGroupId: G(2), reviewable: true });
  });

  it('reads the groups below a reviewable group once each, level by level', async () => {
    const load = loader(hostnameAnd(1, rule('groupId', G(2))), link(2, 3), group(3, { type: 'static' }));
    await judgeGroupGraph([G(1)], { load });
    expect(load.mock.calls).toEqual([[[G(1)]], [[G(2)]], [[G(3)]]]);
  });

  it('keeps a reviewable group out of the judged rows', async () => {
    const { judged } = await judgeGroupGraph([G(1), G(2)], { load: loader(hostnameAnd(1), group(2, { filterConditions: all(rule('osType')) })) });
    expect([...judged.keys()]).toEqual([G(2)]);
  });

  it('every hard refusal says reviewable false', async () => {
    const load = loader(link(1, 1), link(2, 99), group(3, { filterConditions: 'garbage' }), group(4, { hasRuleMembers: true }));
    const { verdicts } = await judgeGroupGraph([G(1), G(2), G(3), G(4)], { load });
    for (const verdict of verdicts.values()) expect(verdict).toMatchObject({ allowed: false, reviewable: false });
  });
});

describe('allowed is unchanged by the reviewed verdict (randomised graphs against an oracle)', () => {
  /** Deterministic PRNG, so a failure reproduces. */
  const prng = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  type Spec = { kind: 'ok' | 'hostname' | 'missing' | 'foreign' | 'unexplained' | 'garbage' | 'static'; refs: Array<{ to: number; operator: string }> };

  function build(specs: Spec[]): GatedGroup[] {
    return specs.flatMap((spec, i): GatedGroup[] => {
      const n = i + 1;
      if (spec.kind === 'missing') return [];
      if (spec.kind === 'static') return [group(n, { type: 'static' })];
      if (spec.kind === 'garbage') return [group(n, { filterConditions: 'garbage' })];
      const refs = spec.refs.map(({ to, operator }) => rule('groupId', operator === 'in' || operator === 'notIn' ? [G(to)] : G(to), operator));
      const own = spec.kind === 'hostname' ? [rule('hostname')] : [rule('osType')];
      return [group(n, {
        orgId: spec.kind === 'foreign' ? OTHER_ORG : ORG,
        hasRuleMembers: spec.kind === 'unexplained',
        filterConditions: all(...own, ...refs),
      })];
    });
  }

  /** Allowed iff every group reachable from the root is found, same org, readable, explained, free of device-reported fields, and acyclic. */
  function oracle(root: number, specs: Spec[]): { allowed: boolean; onlyDeviceReported: boolean } {
    let hard = false;
    let reported = false;
    const onPath = new Set<number>();
    const done = new Set<number>();
    const visit = (n: number) => {
      if (onPath.has(n)) { hard = true; return; }
      if (done.has(n)) return;
      const spec = specs[n - 1]!;
      if (spec.kind === 'missing' || spec.kind === 'unexplained' || spec.kind === 'garbage' || (spec.kind === 'foreign' && n !== root)) { hard = true; done.add(n); return; }
      if (spec.kind === 'hostname') reported = true;
      onPath.add(n);
      if (spec.kind !== 'static') for (const ref of spec.refs) visit(ref.to);
      onPath.delete(n);
      done.add(n);
    };
    visit(root);
    return { allowed: !hard && !reported, onlyDeviceReported: !hard && reported };
  }

  it('agrees with the oracle on 2,000 random graphs, and is reviewable exactly when device-reported fields are the only problem', async () => {
    const random = prng(13829);
    const kinds: Spec['kind'][] = ['ok', 'ok', 'ok', 'hostname', 'hostname', 'missing', 'foreign', 'unexplained', 'garbage', 'static'];
    const operators = ['equals', 'notEquals', 'in', 'notIn'];
    let reviewable = 0;
    let hardBehindReported = 0;
    for (let trial = 0; trial < 2000; trial += 1) {
      const size = 1 + Math.floor(random() * 7);
      const specs: Spec[] = Array.from({ length: size }, () => ({
        kind: kinds[Math.floor(random() * kinds.length)]!,
        refs: Array.from({ length: Math.floor(random() * 3) }, () => ({ to: 1 + Math.floor(random() * size), operator: operators[Math.floor(random() * operators.length)]! })),
      }));
      // The root exists and is the caller's org.
      if (specs[0]!.kind === 'missing' || specs[0]!.kind === 'foreign') specs[0]!.kind = 'ok';
      const expected = oracle(1, specs);
      const { verdicts } = await judgeGroupGraph([G(1)], { load: async (ids) => build(specs).filter((g) => ids.includes(g.id)) });
      const verdict = verdicts.get(G(1))!;
      const label = JSON.stringify(specs);
      expect(verdict.allowed, label).toBe(expected.allowed);
      if (!verdict.allowed) {
        expect(verdict.reviewable, label).toBe(expected.onlyDeviceReported);
        expect(verdict.reason === 'refused_fields', label).toBe(expected.onlyDeviceReported);
        if (expected.onlyDeviceReported) reviewable += 1;
        else if (specs.some((s) => s.kind === 'hostname')) hardBehindReported += 1;
      }
    }
    // The corpus reaches both outcomes the change is about.
    expect(reviewable).toBeGreaterThan(50);
    expect(hardBehindReported).toBeGreaterThan(50);
  });
});

describe('storedFieldListChangesReview', () => {
  const os = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }] };
  const host = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'kiosk' }] };

  it('dropping the only device-reported field the rule does not use changes review state', () => {
    expect(storedFieldListChangesReview(os, ['hostname', 'osType'], ['osType'])).toBe(true);
  });
  it('dropping fields while the rule keeps a device-reported one does not', () => {
    expect(storedFieldListChangesReview(host, ['hostname', 'displayName'], ['hostname'])).toBe(false);
  });
  it('dropping fields that are not device-reported does not', () => {
    expect(storedFieldListChangesReview(os, ['architecture', 'osType'], ['osType'])).toBe(false);
  });
  it('one device-reported field for another does not', () => {
    expect(storedFieldListChangesReview(os, ['hostname', 'osType'], ['displayName', 'osType'])).toBe(false);
  });
  it('rules that cannot be read refuse the group whatever the list: no change', () => {
    expect(storedFieldListChangesReview({ not: 'a rule' }, ['hostname'], [])).toBe(false);
  });
});
