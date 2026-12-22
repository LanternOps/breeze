/**
 * Every compliance total of a configuration policy counts the results of its
 * CURRENT rules, against real Postgres as breeze_app (RLS enforced).
 *
 * A saved policy replaces its rule rows, so a removed or renamed rule leaves
 * its old results behind. The policy's own tab leaves them out; this proves
 * that `/compliance/stats`, `/compliance/summary` and the assistant's
 * `configuration_policy_compliance` (summary, status) do too, and that the
 * assistant counts the rules a policy inherits, on that policy's own devices.
 *
 * Run:
 *   pnpm test-stack up   # worktree root
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/policyComplianceCurrentRules.integration.test.ts
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { withDbAccessContext } from '../../db';
import {
  automationPolicyCompliance,
  configPolicyComplianceRules,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { policyRoutes } from '../../routes/policyManagement';
import type { AiTool } from '../../services/aiTools';
import { registerConfigPolicyTools } from '../../services/aiToolsConfigPolicy';
import { getTestDb } from './setup';
import { createDevice, createOrganization, createSite, setupTestEnvironment } from './db-utils';

const app = new Hono().route('/api/v1/policies', policyRoutes);

async function seed() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const org = env.organization;
  const secondSite = await createSite({ orgId: org.id });
  const otherOrg = await createOrganization({ partnerId: env.partner.id });
  const otherSite = await createSite({ orgId: otherOrg.id });
  const good = await createDevice({ orgId: org.id, siteId: env.site.id });
  const bad = await createDevice({ orgId: org.id, siteId: secondSite.id });
  const onlyStale = await createDevice({ orgId: org.id, siteId: env.site.id });
  const otherOrgDevice = await createDevice({ orgId: otherOrg.id, siteId: otherSite.id });
  const testDb = getTestDb();

  const policy = async (values: typeof configurationPolicies.$inferInsert) =>
    (await testDb.insert(configurationPolicies).values(values).returning())[0]!;
  const complianceLink = async (configPolicyId: string, rule: string) => {
    const [link] = await testDb.insert(configPolicyFeatureLinks)
      .values({ configPolicyId, featureType: 'compliance', inlineSettings: {} }).returning();
    await testDb.insert(configPolicyComplianceRules).values({ featureLinkId: link!.id, name: rule, rules: [] });
    return link!.id;
  };

  const own = await policy({ orgId: org.id, name: 'Own rules' });
  const parent = await policy({ orgId: null, partnerId: env.partner.id, name: 'Parent' });
  const child = await policy({ orgId: org.id, name: 'Child', parentPolicyId: parent.id });
  const sameOrgSibling = await policy({ orgId: org.id, name: 'Same organization', parentPolicyId: parent.id });
  const sibling = await policy({ orgId: otherOrg.id, name: 'Sibling', parentPolicyId: parent.id });
  const ownLink = await complianceLink(own.id, 'Current');
  const parentLink = await complianceLink(parent.id, 'Inherited');

  const result = (
    configPolicyId: string, configItemName: string, deviceId: string, status: 'compliant' | 'non_compliant',
  ) => ({ configPolicyId, configItemName, deviceId, status, details: {}, lastCheckedAt: new Date() });
  await testDb.insert(automationPolicyCompliance).values([
    result(ownLink, 'Current', good.id, 'compliant'),
    result(ownLink, 'Current', bad.id, 'non_compliant'),
    // The rule these belong to was removed (or renamed to "Current").
    result(ownLink, 'Removed', good.id, 'non_compliant'),
    result(ownLink, 'Removed', onlyStale.id, 'non_compliant'),
    result(parentLink, 'Inherited', bad.id, 'non_compliant'),
    result(parentLink, 'Inherited', otherOrgDevice.id, 'compliant'),
    result(parentLink, 'Removed', bad.id, 'non_compliant'),
  ]);

  const get = async (path: string) => {
    const res = await app.request(`/api/v1/policies${path}`, { headers: { Authorization: `Bearer ${env.token}` } });
    expect(res.status, path).toBe(200);
    return res.json();
  };
  const orgIds = [org.id, otherOrg.id];
  const assistant = (input: Record<string, unknown>, allowedSiteIds?: string[]) => {
    const tools = new Map<string, AiTool>();
    registerConfigPolicyTools(tools);
    const auth = {
      user: { id: env.user.id, email: 'op@example.com', name: 'Op', isPlatformAdmin: false },
      token: {},
      partnerId: env.partner.id, orgId: null, scope: 'partner', partnerOrgAccess: 'all',
      accessibleOrgIds: orgIds,
      orgCondition: () => undefined,
      canAccessOrg: (id: string) => orgIds.includes(id),
      allowedSiteIds,
      canAccessSite: (id: string | null | undefined) => !allowedSiteIds || (!!id && allowedSiteIds.includes(id)),
    } as unknown as AuthContext;
    return withDbAccessContext(
      {
        scope: 'partner', orgId: null, accessibleOrgIds: orgIds,
        accessiblePartnerIds: [env.partner.id], currentPartnerId: env.partner.id, userId: env.user.id,
      },
      async () => JSON.parse(
        await tools.get('configuration_policy_compliance')!.handler(input, auth),
      ) as any,
    );
  };
  /** A device that has a result of the policy's current rule and is now in another organization. */
  const moveAway = () => testDb.insert(automationPolicyCompliance)
    .values(result(ownLink, 'Current', otherOrgDevice.id, 'non_compliant'));
  return { env, org, otherOrg, otherOrgDevice, moveAway, own, parent, child, sibling, sameOrgSibling, good, bad, onlyStale, get, assistant };
}

const counts = (c: { total: number; compliant: number; nonCompliant: number }) =>
  [c.total, c.compliant, c.nonCompliant];

describe('compliance totals count the current rules only (real Postgres)', () => {
  it('the policy tab, stats and summary agree', async () => {
    const s = await seed();

    const tab = await s.get(`/${s.own.id}/compliance`);
    expect(counts(tab.overall)).toEqual([2, 1, 1]);

    const stats = await s.get(`/compliance/stats?orgId=${s.org.id}`);
    expect(stats.data.complianceOverview).toEqual({ compliant: 1, non_compliant: 1, pending: 0 });
    expect(stats.data.complianceRate).toBe(50);

    const summary = await s.get(`/compliance/summary?orgId=${s.org.id}`);
    expect(counts(summary.policies.find((p: any) => p.policyId === s.own.id).compliance)).toEqual([2, 1, 1]);
    expect(counts(summary.overall)).toEqual([2, 1, 1]);
    // `good` passes now, and `onlyStale` has no current result at all.
    expect(summary.nonCompliantDevices.map((d: any) => d.deviceId)).toEqual([s.bad.id]);
  });

  it("the assistant's summary agrees with the tab, inherited rules included", async () => {
    const s = await seed();
    const { summary, coverage } = await s.assistant({ action: 'summary' });
    const of = (id: string) => counts(summary.find((p: any) => p.policyId === id).compliance);

    expect(of(s.own.id)).toEqual([2, 1, 1]);
    // One link, two inheriting policies: each counts its own organization.
    expect(of(s.child.id)).toEqual([1, 0, 1]);
    expect(counts((await s.get(`/${s.child.id}/compliance`)).overall)).toEqual([1, 0, 1]);
    expect(of(s.sibling.id)).toEqual([1, 1, 0]);
    // Two children in one organization show the same results, as their tabs do,
    // and the answer warns against adding them up.
    expect(of(s.sameOrgSibling.id)).toEqual([1, 0, 1]);
    expect(coverage).toMatch(/do not add/);
    // The parent itself covers every organization.
    expect(of(s.parent.id)).toEqual([2, 1, 1]);
  });

  it("the assistant's status lists current results, inherited rules included", async () => {
    const s = await seed();
    const list = async (policyId: string) => (await s.assistant({ action: 'status', policyId })).devices
      .map((d: any) => [d.deviceId, d.configItemName]).sort();

    expect(await list(s.own.id)).toEqual([[s.good.id, 'Current'], [s.bad.id, 'Current']].sort());
    expect(await list(s.child.id)).toEqual([[s.bad.id, 'Inherited']]);
  });

  it('a device in another organization does not count for a policy of this one', async () => {
    const s = await seed();
    await s.moveAway();

    expect(counts((await s.get(`/${s.own.id}/compliance`)).overall)).toEqual([2, 1, 1]);

    // One organization, and all the partner's organizations at once.
    for (const query of [`?orgId=${s.org.id}`, '']) {
      const stats = await s.get(`/compliance/stats${query}`);
      expect(stats.data.complianceOverview).toEqual({ compliant: 1, non_compliant: 1, pending: 0 });
      const summary = await s.get(`/compliance/summary${query}`);
      expect(counts(summary.policies.find((p: any) => p.policyId === s.own.id).compliance)).toEqual([2, 1, 1]);
      expect(counts(summary.overall)).toEqual([2, 1, 1]);
      expect(summary.nonCompliantDevices.map((d: any) => d.deviceId)).toEqual([s.bad.id]);
    }

    const { summary } = await s.assistant({ action: 'summary' });
    expect(counts(summary.find((p: any) => p.policyId === s.own.id).compliance)).toEqual([2, 1, 1]);
    const { devices } = await s.assistant({ action: 'status', policyId: s.own.id });
    expect(devices.map((d: any) => d.deviceId).sort()).toEqual([s.good.id, s.bad.id].sort());
  });

  it('a site-restricted caller of the assistant still counts its own sites only', async () => {
    const s = await seed();
    const { summary } = await s.assistant({ action: 'summary' }, [s.env.site.id]);
    const of = (id: string) => counts(summary.find((p: any) => p.policyId === id).compliance);

    expect(of(s.own.id)).toEqual([1, 1, 0]);
    expect(of(s.child.id)).toEqual([0, 0, 0]);
    expect((await s.assistant({ action: 'status', policyId: s.child.id }, [s.env.site.id])).devices).toEqual([]);
  });
});
