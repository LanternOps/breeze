import { beforeEach, describe, expect, it, vi } from 'vitest';

// The judge's verdicts are covered by deviceGroupTargetJudge.test.ts and the
// verdict endpoint's test; here the gate's answer is given and the save rule's
// reading of it is asserted.
// The cause-group read of the disclosure rule (groupRefusalDisclosure.ts):
// answers the fixture rows whose id is among the statement's parameters.
const h = vi.hoisted(() => ({ groups: [] as Array<Record<string, unknown>> }));
vi.mock('../db', async () => {
  const { PgDialect: Dialect } = await import('drizzle-orm/pg-core');
  const dialect = new Dialect();
  const select = () => {
    let where: any;
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: (w: unknown) => { where = w; return chain; },
      then: (resolve: (rows: unknown[]) => unknown, reject: (err: unknown) => unknown) => {
        const params = where ? (dialect.sqlToQuery(where).params as unknown[]).flat() : [];
        return Promise.resolve(h.groups.filter((row) => params.includes(row.id))).then(resolve, reject);
      },
    };
    return chain;
  };
  return { db: { select: vi.fn(select) } };
});

vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...await importOriginal<typeof import('./executionTargetGating')>(),
  resolveExecutionSafeGroupIds: vi.fn(),
}));

import { resolveExecutionSafeGroupIds, type RefusedExecutionGroup } from './executionTargetGating';
import { checkGroupTargetsForSave } from './groupTargetSaveRule';

const ORG = '11111111-1111-4111-8111-111111111111';
const G1 = 'a0000000-0000-4000-8000-000000000001';
const G2 = 'a0000000-0000-4000-8000-000000000002';
const G3 = 'a0000000-0000-4000-8000-000000000003';
const SITE_1 = 'e1000000-0000-4000-8000-000000000001';
const SITE_2 = 'e2000000-0000-4000-8000-000000000002';

const orgCaller = {
  scope: 'organization' as const, orgId: ORG, partnerId: null, partnerOrgAccess: undefined,
  accessibleOrgIds: [ORG], canAccessOrg: (id: string) => id === ORG,
};
const siteCaller = { ...orgCaller, allowedSiteIds: [SITE_1] };

function judged(allowed: string[], refused: RefusedExecutionGroup[]) {
  vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({ allowedGroupIds: allowed, refusedGroups: refused });
}

const fields = (id: string): RefusedExecutionGroup => ({ id, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: id });

beforeEach(() => {
  vi.mocked(resolveExecutionSafeGroupIds).mockReset();
  h.groups = [
    { id: G1, orgId: ORG, partnerId: null, siteId: SITE_1 },
    { id: G2, orgId: ORG, partnerId: null, siteId: SITE_1 },
    { id: G3, orgId: ORG, partnerId: null, siteId: SITE_2 },
  ];
});

describe('checkGroupTargetsForSave', () => {
  it('passes groups the judge allows, with no warning', async () => {
    judged([G1, G2], []);
    await expect(checkGroupTargetsForSave([G1, G2], { orgId: ORG }, orgCaller)).resolves.toEqual({ ok: true, warnings: [] });
    expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([G1, G2], { members: { scope: 'group' }, orgId: ORG });
  });

  it('reads nothing for an empty list', async () => {
    await expect(checkGroupTargetsForSave([], { orgId: ORG }, orgCaller)).resolves.toEqual({ ok: true, warnings: [] });
    expect(resolveExecutionSafeGroupIds).not.toHaveBeenCalled();
  });

  it('saves a group refused only for device-reported fields, with the warning', async () => {
    judged([G1], [fields(G2)]);
    const result = await checkGroupTargetsForSave([G1, G2], { orgId: ORG }, orgCaller);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(G2);
    expect(result.warnings[0]).toContain('hostname');
  });

  it.each([
    ['cycle', { id: G1, refusedFields: [], reason: 'cycle', causeGroupId: G3 }],
    ['limit', { id: G1, refusedFields: [], reason: 'limit', causeGroupId: G1 }],
    ['unreadable_rules', { id: G1, refusedFields: [], reason: 'unreadable_rules', causeGroupId: G1 }],
    ['unexplained_members', { id: G1, refusedFields: [], reason: 'unexplained_members', causeGroupId: G1 }],
    ['unavailable (a referenced group)', { id: G1, refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G3 }],
  ] as Array<[string, RefusedExecutionGroup]>)('refuses a group with a broken definition: %s', async (_label, refused) => {
    judged([], [refused]);
    const result = await checkGroupTargetsForSave([G1], { orgId: ORG }, orgCaller);
    expect(result).toMatchObject({
      ok: false,
      body: {
        code: 'GROUP_TARGET_BROKEN',
        groupIds: [G1],
        groups: [{ groupId: G1, reason: refused.reason, causeGroupId: refused.causeGroupId }],
      },
    });
    if (result.ok) return;
    expect(result.body.error).toContain(G1);
  });

  it('leaves a requested group that is itself not found to the caller: no refusal, no warning', async () => {
    judged([G1], [{ id: G2, refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G2 }]);
    await expect(checkGroupTargetsForSave([G1, G2], { orgId: ORG }, orgCaller)).resolves.toEqual({ ok: true, warnings: [] });
  });

  it('refuses when any group is broken, naming only the broken ones', async () => {
    judged([G1], [fields(G2), { id: G3, refusedFields: [], reason: 'cycle', causeGroupId: G3 }]);
    const result = await checkGroupTargetsForSave([G1, G2, G3], { orgId: ORG }, orgCaller);
    expect(result).toMatchObject({ ok: false, body: { code: 'GROUP_TARGET_BROKEN', groupIds: [G3] } });
  });

  describe('what the answer says about a referenced group the caller cannot read', () => {
    const cycleThroughG3: RefusedExecutionGroup = { id: G1, refusedFields: [], reason: 'cycle', causeGroupId: G3 };
    const fieldsOfG3: RefusedExecutionGroup = { id: G1, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G3 };

    it('a site-restricted caller gets the 400 with the neutral reason and without the other group', async () => {
      judged([], [cycleThroughG3]);
      const result = await checkGroupTargetsForSave([G1], { orgId: ORG }, siteCaller);
      expect(result).toMatchObject({ ok: false, body: { code: 'GROUP_TARGET_BROKEN', groupIds: [G1] } });
      if (result.ok) return;
      expect(result.body.groups).toEqual([{ groupId: G1, reason: 'unavailable' }]);
      expect(JSON.stringify(result.body)).not.toContain(G3);
      expect(result.body.error).not.toMatch(/cycle|chain/i);
    });

    it('a site-restricted caller saves a group refused for its fields with a warning that names neither the group nor the fields', async () => {
      judged([], [fieldsOfG3]);
      const result = await checkGroupTargetsForSave([G1], { orgId: ORG }, siteCaller);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain(G1);
      expect(result.warnings[0]).not.toContain(G3);
      expect(result.warnings[0]).not.toContain('hostname');
    });

    it('an unrestricted caller gets the reason and the cause group', async () => {
      judged([], [cycleThroughG3]);
      const result = await checkGroupTargetsForSave([G1], { orgId: ORG }, orgCaller);
      if (result.ok) throw new Error('expected a refusal');
      expect(result.body.groups).toEqual([{ groupId: G1, reason: 'cycle', causeGroupId: G3 }]);
      expect(result.body.error).toContain(G3);
    });

    it('a referenced group that is not found is not named', async () => {
      h.groups = [{ id: G1, orgId: ORG, partnerId: null, siteId: SITE_1 }];
      judged([], [{ id: G1, refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: G3 }]);
      const result = await checkGroupTargetsForSave([G1], { orgId: ORG }, orgCaller);
      if (result.ok) throw new Error('expected a refusal');
      expect(result.body.groups).toEqual([{ groupId: G1, reason: 'unavailable' }]);
    });
  });

  // The ids come from the client: no save path checks the caller may read them
  // first. A requested group the caller may not read is, to this rule, one that
  // is not found, as on the verdict route: the save path's own handling of an
  // unknown id answers for it, as it did before this rule existed.
  describe('a requested group the caller cannot read', () => {
    const cycleG3: RefusedExecutionGroup = { id: G3, refusedFields: [], reason: 'cycle', causeGroupId: G3 };

    it('a site-restricted caller naming a broken group on another site is not refused for it, and told nothing', async () => {
      judged([], [cycleG3]);
      await expect(checkGroupTargetsForSave([G3], { orgId: ORG }, siteCaller)).resolves.toEqual({ ok: true, warnings: [] });
    });

    it('a site-restricted caller naming a group on another site refused for its fields gets no warning naming it or the fields', async () => {
      judged([], [fields(G3)]);
      await expect(checkGroupTargetsForSave([G3], { orgId: ORG }, siteCaller)).resolves.toEqual({ ok: true, warnings: [] });
    });

    it('a broken group on its own site still refuses, and the answer names only that group', async () => {
      judged([], [{ id: G1, refusedFields: [], reason: 'cycle', causeGroupId: G1 }, cycleG3]);
      const result = await checkGroupTargetsForSave([G1, G3], { orgId: ORG }, siteCaller);
      if (result.ok) throw new Error('expected a refusal');
      expect(result.body.groupIds).toEqual([G1]);
      expect(result.body.groups).toEqual([{ groupId: G1, reason: 'cycle', causeGroupId: G1 }]);
      expect(JSON.stringify(result.body)).not.toContain(G3);
    });

    it('control: an unrestricted caller naming the same group gets the full reason', async () => {
      judged([], [cycleG3]);
      const result = await checkGroupTargetsForSave([G3], { orgId: ORG }, orgCaller);
      if (result.ok) throw new Error('expected a refusal');
      expect(result.body.groups).toEqual([{ groupId: G3, reason: 'cycle', causeGroupId: G3 }]);
    });

    it('control: a site-restricted caller gets the full warning for a group on its own site', async () => {
      judged([], [fields(G1)]);
      const result = await checkGroupTargetsForSave([G1], { orgId: ORG }, siteCaller);
      expect(result).toMatchObject({ ok: true });
      if (!result.ok) return;
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('hostname');
    });
  });

  it('judges partner groups without an organization', async () => {
    judged([G1], []);
    await checkGroupTargetsForSave([G1], {}, orgCaller);
    expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([G1], { members: { scope: 'group' } });
  });
});
