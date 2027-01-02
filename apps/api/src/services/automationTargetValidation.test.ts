vi.mock('./deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('./deviceGroupOwnership')>(),
  findPartnerOwnedGroupIds: vi.fn().mockResolvedValue([]),
  findPartnerOwnedGroupIdsOfPartner: vi.fn().mockResolvedValue([]),
}));
import { findPartnerOwnedGroupIds, findPartnerOwnedGroupIdsOfPartner } from './deviceGroupOwnership';
// The execution-target judge's verdicts are covered by its own suites; here the
// gate's answer is given and the save rule (groupTargetSaveRule.ts) is real.
vi.mock('./executionTargetGating', async (importOriginal) => ({
  ...await importOriginal<typeof import('./executionTargetGating')>(),
  resolveExecutionSafeGroupIds: vi.fn(),
}));
import { resolveExecutionSafeGroupIds } from './executionTargetGating';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
}));

import { db } from '../db';
import { validateAutomationTargetConditions } from './automationTargetValidation';

const O1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const O2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const P1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const G3 = '55555555-5555-4555-8555-555555555555';
const G1 = '11111111-1111-4111-8111-111111111111';
const G2 = '22222222-2222-4222-8222-222222222222';
const D1 = '33333333-3333-4333-8333-333333333333';
const D2 = '44444444-4444-4444-8444-444444444444';

const orgOwner = { orgId: O1, partnerId: null };
const caller = {
  scope: 'organization' as const, orgId: O1, partnerId: null, partnerOrgAccess: undefined,
  accessibleOrgIds: [O1], canAccessOrg: (id: string) => id === O1,
};
const partnerOwner = { orgId: null, partnerId: P1 };

function queueSelect(rows: unknown[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }),
  } as never);
}

beforeEach(() => {
  vi.mocked(findPartnerOwnedGroupIds).mockReset().mockResolvedValue([]);
  vi.mocked(findPartnerOwnedGroupIdsOfPartner).mockReset().mockResolvedValue([]);
  vi.mocked(db.select).mockReset();
  vi.mocked(resolveExecutionSafeGroupIds).mockReset()
    .mockImplementation(async (groupIds) => ({ allowedGroupIds: [...groupIds], refusedGroups: [] }));
});

describe('validateAutomationTargetConditions', () => {
  it('refuses partner-group targets on an org-owned automation before owner checks', async () => {
    const owner = orgOwner;
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([G1]);
    await expect(validateAutomationTargetConditions({ caller, owner, conditions: { type: 'groups', groupIds: [G1] } }))
      .resolves.toMatchObject({ ok: false, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [G1] });
    expect(db.select).not.toHaveBeenCalled();
    expect(findPartnerOwnedGroupIds).toHaveBeenCalledWith([G1]);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a legacy condition array', [{ type: 'os', operator: 'is', value: 'windows' }]],
    ['an empty legacy array', []],
    ['an empty object', {}],
  ])('passes %s through untouched, with no DB read', async (_label, conditions) => {
    await expect(validateAutomationTargetConditions({ caller, owner: orgOwner, conditions })).resolves.toEqual({ ok: true });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('rejects an object whose type is unknown (it would otherwise target every device in the org)', async () => {
    const r = await validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'gruops', groupIds: [G1] } });
    expect(r).toMatchObject({ ok: false, code: 'INVALID_TARGET' });
  });

  it('rejects an object with keys but no type', async () => {
    const r = await validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { groupIds: [G1] } });
    expect(r).toMatchObject({ ok: false, code: 'INVALID_TARGET' });
  });

  it('rejects a non-object, non-array value', async () => {
    const r = await validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: 'groups' });
    expect(r).toMatchObject({ ok: false, code: 'INVALID_TARGET' });
  });

  it('rejects an empty groupIds list and a filter target without a filter', async () => {
    await expect(validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'groups', groupIds: [] } }))
      .resolves.toMatchObject({ ok: false, code: 'INVALID_TARGET' });
    await expect(validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'filter' } }))
      .resolves.toMatchObject({ ok: false, code: 'INVALID_TARGET' });
  });

  it('refuses a filter target of 501 conditions with FILTER_TOO_LARGE', async () => {
    const filter = { operator: 'AND', conditions: Array.from({ length: 501 }, () => ({ field: 'osType', operator: 'equals', value: 'windows' })) };
    await expect(validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'filter', filter } }))
      .resolves.toMatchObject({ ok: false, code: 'FILTER_TOO_LARGE', error: expect.stringContaining('at most 500 conditions') });
  });

  it('names the filter limit, not another problem, when a target has both', async () => {
    const filter = { operator: 'AND', conditions: Array.from({ length: 501 }, () => ({ field: 'osType', operator: 'equals', value: 'windows' })) };
    await expect(validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'filter', deviceIds: ['not-a-uuid'], filter } }))
      .resolves.toMatchObject({ ok: false, code: 'FILTER_TOO_LARGE', error: 'Invalid automation target: filter: A filter may hold at most 500 conditions' });
  });

  it('accepts an org-owned groups target whose groups are all in the owner org', async () => {
    queueSelect([{ id: G1, orgId: O1 }, { id: G2, orgId: O1 }]);
    await expect(validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'groups', groupIds: [G1, G2] } }))
      .resolves.toEqual({ ok: true });
  });

  it('rejects a group from another org, naming it', async () => {
    queueSelect([{ id: G1, orgId: O1 }, { id: G2, orgId: O2 }]);
    const r = await validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'groups', groupIds: [G1, G2] } });
    expect(r).toMatchObject({ ok: false, code: 'INVALID_TARGET', groupIds: [G2] });
  });

  it('rejects a nonexistent group with the same message as a cross-org one (no existence leak)', async () => {
    queueSelect([{ id: G1, orgId: O1 }]);
    const missing = await validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'groups', groupIds: [G1, G2] } });
    queueSelect([{ id: G1, orgId: O1 }, { id: G2, orgId: O2 }]);
    const crossOrg = await validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'groups', groupIds: [G1, G2] } });
    expect(missing).toEqual(crossOrg);
  });

  it('rejects a device from another org, or a missing one, naming it', async () => {
    queueSelect([{ id: D1, orgId: O1 }]);
    const r = await validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'devices', deviceIds: [D1, D2] } });
    expect(r).toMatchObject({ ok: false, code: 'INVALID_TARGET', deviceIds: [D2] });
  });

  it('accepts an org-owned devices target in the owner org', async () => {
    queueSelect([{ id: D1, orgId: O1 }]);
    await expect(validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'devices', deviceIds: [D1] } }))
      .resolves.toEqual({ ok: true });
  });

  it('rejects a devices target on a partner-wide automation, steering to all/filter', async () => {
    const r = await validateAutomationTargetConditions({ caller, owner: partnerOwner, conditions: { type: 'devices', deviceIds: [D1] } });
    expect(r).toMatchObject({ ok: false, code: 'INVALID_TARGET' });
    expect(r.ok === false && r.error).toMatch(/partner-wide/i);
    expect(r.ok === false && r.error).toMatch(/all devices|filter/i);
    expect(db.select).not.toHaveBeenCalled();
  });

  describe('a partner-wide automation with a groups target', () => {
    it("accepts its own partner's groups, read pinned to the automation's partner", async () => {
      vi.mocked(findPartnerOwnedGroupIdsOfPartner).mockResolvedValueOnce([G1, G2]);
      await expect(validateAutomationTargetConditions({ caller, owner: partnerOwner, conditions: { type: 'groups', groupIds: [G1, G2, G1] } }))
        .resolves.toEqual({ ok: true });
      expect(findPartnerOwnedGroupIdsOfPartner).toHaveBeenCalledWith([G1, G2], P1);
      // The caller-pinned lookup is the org-owned refusal; it plays no part here.
      expect(findPartnerOwnedGroupIds).not.toHaveBeenCalled();
      expect(db.select).not.toHaveBeenCalled();
    });

    it("answers PARTNER_GROUP_TARGET_UNSUPPORTED for another partner's group, naming only it", async () => {
      vi.mocked(findPartnerOwnedGroupIdsOfPartner).mockResolvedValueOnce([G1]);
      queueSelect([]); // not an organization group the caller can see
      const r = await validateAutomationTargetConditions({ caller, owner: partnerOwner, conditions: { type: 'groups', groupIds: [G1, G3] } });
      expect(r).toMatchObject({ ok: false, code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [G3] });
      expect(r.ok === false && r.error).toContain(G3);
      expect(r.ok === false && r.error).not.toContain(G1);
    });

    it('refuses an organization group as before, steering to all/filter', async () => {
      queueSelect([{ id: G2, orgId: O1 }]);
      const r = await validateAutomationTargetConditions({ caller, owner: partnerOwner, conditions: { type: 'groups', groupIds: [G2] } });
      expect(r).toMatchObject({ ok: false, code: 'INVALID_TARGET', groupIds: [G2] });
      expect(r.ok === false && r.error).toMatch(/partner-wide/i);
      expect(r.ok === false && r.error).toMatch(/all devices|filter/i);
    });

    it('refuses a partner-wide owner with no partner id before reading anything', async () => {
      const r = await validateAutomationTargetConditions({ caller, owner: { orgId: null, partnerId: null }, conditions: { type: 'groups', groupIds: [G1] } });
      expect(r).toMatchObject({ ok: false, code: 'INVALID_TARGET' });
      expect(findPartnerOwnedGroupIdsOfPartner).not.toHaveBeenCalled();
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  it('accepts all and filter targets on a partner-wide automation', async () => {
    await expect(validateAutomationTargetConditions({ caller, owner: partnerOwner, conditions: { type: 'all' } }))
      .resolves.toEqual({ ok: true });
    await expect(validateAutomationTargetConditions({
      caller,
      owner: partnerOwner,
      conditions: { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } },
    })).resolves.toEqual({ ok: true });
  });

  describe('the save rule for a group the execution-target judge refuses', () => {
    it('a standalone automation saved with a group refused for a broken definition answers GROUP_TARGET_BROKEN with the reason', async () => {
      queueSelect([{ id: G1, orgId: O1 }, { id: G2, orgId: O1 }]);
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [G1],
        refusedGroups: [{ id: G2, refusedFields: [], reason: 'cycle', causeGroupId: G3 }],
      });
      // The disclosure rule's read: the refused group and its cause.
      queueSelect([{ id: G2, orgId: O1, partnerId: null, siteId: null }, { id: G3, orgId: O1, partnerId: null, siteId: null }]);
      const r = await validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'groups', groupIds: [G1, G2] } });
      expect(r).toMatchObject({ ok: false, code: 'GROUP_TARGET_BROKEN', groupIds: [G2] });
      expect(r.ok === false && r.error).toMatch(/chain that leads back/);
      expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([G1, G2], { members: { scope: 'group' }, orgId: O1 });
    });

    it('a site-restricted caller is not told the reason or id of a referenced group on another site', async () => {
      queueSelect([{ id: G1, orgId: O1 }, { id: G2, orgId: O1 }]);
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [G1],
        refusedGroups: [{ id: G2, refusedFields: [], reason: 'cycle', causeGroupId: G3 }],
      });
      queueSelect([{ id: G2, orgId: O1, partnerId: null, siteId: 'site-1' }, { id: G3, orgId: O1, partnerId: null, siteId: 'site-2' }]);
      const r = await validateAutomationTargetConditions({
        caller: { ...caller, allowedSiteIds: ['site-1'] }, owner: orgOwner, conditions: { type: 'groups', groupIds: [G1, G2] },
      });
      expect(r).toMatchObject({ ok: false, code: 'GROUP_TARGET_BROKEN', groupIds: [G2] });
      expect(r.ok === false && r.error).not.toContain(G3);
      expect(r.ok === false && r.error).not.toMatch(/chain that leads back/);
    });

    it('a group refused only for device-reported fields is saved and the response carries the warning', async () => {
      queueSelect([{ id: G1, orgId: O1 }]);
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [],
        refusedGroups: [{ id: G1, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: G1 }],
      });
      queueSelect([{ id: G1, orgId: O1, partnerId: null, siteId: null }]);
      const r = await validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'groups', groupIds: [G1] } });
      expect(r.ok).toBe(true);
      expect(r.ok && r.warnings).toEqual([expect.stringContaining('hostname')]);
    });

    it('a site-restricted caller naming a broken group on another site is not refused for it (the route\'s site check answers)', async () => {
      queueSelect([{ id: G2, orgId: O1 }]);
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [],
        refusedGroups: [{ id: G2, refusedFields: [], reason: 'cycle', causeGroupId: G2 }],
      });
      queueSelect([{ id: G2, orgId: O1, partnerId: null, siteId: 'site-2' }]);
      const r = await validateAutomationTargetConditions({
        caller: { ...caller, allowedSiteIds: ['site-1'] }, owner: orgOwner, conditions: { type: 'groups', groupIds: [G2] },
      });
      expect(r).toEqual({ ok: true });
    });

    it('judges nothing when the owner check already refused the target', async () => {
      queueSelect([{ id: G1, orgId: O2 }]);
      const r = await validateAutomationTargetConditions({ caller, owner: orgOwner, conditions: { type: 'groups', groupIds: [G1] } });
      expect(r).toMatchObject({ ok: false, code: 'INVALID_TARGET' });
      expect(resolveExecutionSafeGroupIds).not.toHaveBeenCalled();
    });

    it("judges a partner-wide automation's own partner groups without an organization", async () => {
      vi.mocked(findPartnerOwnedGroupIdsOfPartner).mockResolvedValueOnce([G1]);
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [],
        refusedGroups: [{ id: G1, refusedFields: [], reason: 'unreadable_rules', causeGroupId: G1 }],
      });
      queueSelect([{ id: G1, orgId: null, partnerId: P1, siteId: null }]);
      // Partner-wide automations are written only with full partner access (canManagePartnerWidePolicies).
      const partnerCaller = {
        scope: 'partner' as const, orgId: null, partnerId: P1, partnerOrgAccess: 'all' as const,
        accessibleOrgIds: [O1], canAccessOrg: (id: string) => id === O1,
      };
      const r = await validateAutomationTargetConditions({ caller: partnerCaller, owner: partnerOwner, conditions: { type: 'groups', groupIds: [G1] } });
      expect(r).toMatchObject({ ok: false, code: 'GROUP_TARGET_BROKEN', groupIds: [G1] });
      expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([G1], { members: { scope: 'group' } });
    });
  });
});
