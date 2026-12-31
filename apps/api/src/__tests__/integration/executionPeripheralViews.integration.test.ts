/**
 * The effective-configuration and precedence views show the peripheral rule a
 * device gets on a reviewed group (#13824 A3e, #14069).
 *
 * A group's `peripheral_control` link applies in full to a device that
 * executes in the group (an admitted device, an ordinary group's member). To a
 * stored member that does not (a member waiting for admission or dismissed,
 * every member of a refused group) it applies per device class only where it
 * is at least as strict as the rule the device has without the group (A3d,
 * `peripheralEffectivePolicy.ts`). The views say so:
 *
 *  - effective configuration: the feature's winner is the link the device has
 *    without the group; the group's link is a restriction beside it, marked
 *    "applies after admission" for a reviewed group, with the device's rule per
 *    device class as resolved. Parity: per class, the view equals
 *    `loadAndResolveEffectivePeripheralPolicySet`, the resolver the push job
 *    and the device's effective-peripheral endpoint use.
 *  - precedence: such a device counts as restricted by the group's policy, not
 *    as won by it, and a competitor that reaches it only that way does not
 *    outrank the policy the device otherwise gets.
 *
 * Tenant: `peripheralGroupFixtures.ts` (P waiting, A admitted, N admitted with
 * no membership row, X dismissed, S admitted in another site; an ordinary
 * group P, X, S; a refused group P, A, C). Real Postgres as `breeze_app`.
 */
import './setup';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { peripheralPolicies } from '../../db/schema';
import { computePolicyPrecedence } from '../../services/configPolicyPrecedence';
import { resolveEffectiveConfig } from '../../services/configurationPolicy';
import { describeAppliedRestrictions } from '../../services/effectiveConfigRestrictions';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import { createSystemAuthContext } from '../../services/featureConfigResolver';
import { loadAndResolveEffectivePeripheralPolicySet } from '../../services/peripheralEffectivePolicy';
import { linkFrom, peripheral, seedTenant, type GroupKey, type Tenant } from './peripheralGroupFixtures';
import { getTestDb } from './setup';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

type ClassRules = Record<string, string>;

/** Per device class, the policy the device's rule comes from, as the device gets it. */
async function enforced(deviceId: string): Promise<ClassRules> {
  const resolved = await loadAndResolveEffectivePeripheralPolicySet(deviceId);
  if (!resolved) throw new Error('device missing');
  return Object.fromEntries(resolved.effectivePolicies.map((p) => [p.effectiveClass, p.policyId]));
}

async function effectiveView(deviceId: string) {
  const result = await asSystem(() => resolveEffectiveConfig(deviceId, createSystemAuthContext(), { includeBaseline: true }));
  if (!result) throw new Error('device missing');
  const restrictions = await asSystem(() => describeAppliedRestrictions(result));
  return { result, restriction: restrictions.peripheral_control };
}

/**
 * Per device class, the policy the effective-configuration view says the
 * device's rule comes from. These fixtures carry only `peripheral_control`
 * links, so with no restriction the winning link's policy is the device's whole
 * rule: its own class, and storage too for an all-USB policy.
 */
async function viewAnswer(deviceId: string): Promise<ClassRules> {
  const { result, restriction } = await effectiveView(deviceId);
  if (restriction) {
    return Object.fromEntries((restriction.peripheralClasses ?? []).map((c) => [c.deviceClass, c.policyId]));
  }
  const winner = result.features.peripheral_control;
  if (!winner || winner.sourceLevel === 'default' || !winner.featurePolicyId) return {};
  const [policy] = await getTestDb().select({ deviceClass: peripheralPolicies.deviceClass })
    .from(peripheralPolicies).where(eq(peripheralPolicies.id, winner.featurePolicyId));
  const classes = policy!.deviceClass === 'all_usb' ? ['all_usb', 'storage'] : [policy!.deviceClass];
  return Object.fromEntries(classes.map((c) => [c, winner.featurePolicyId!]));
}

async function expectParity(t: Tenant) {
  for (const [symbol, id] of Object.entries(t.everyDevice)) {
    expect(await viewAnswer(id), `device ${symbol}`).toEqual(await enforced(id));
  }
}

/** The devices whose effective view shows the group's link as a restriction, and how. */
async function restrictedDevices(t: Tenant, groupId: string): Promise<Record<string, 'after_admission' | 'where_stricter'>> {
  const out: Record<string, 'after_admission' | 'where_stricter'> = {};
  for (const [symbol, id] of Object.entries(t.everyDevice)) {
    const { result, restriction } = await effectiveView(id);
    // The group's link is never shown as the plain winner of a device it only restricts.
    if (restriction) {
      expect(restriction.sourceTargetId, symbol).toBe(groupId);
      expect(result.features.peripheral_control?.sourceTargetId, symbol).not.toBe(groupId);
      out[symbol] = restriction.appliesAfterAdmission ? 'after_admission' : 'where_stricter';
    }
  }
  return out;
}

const precedence = async (policyId: string) => {
  const answer = await asSystem(() => computePolicyPrecedence(createSystemAuthContext(), policyId));
  if (!answer || answer.capped) throw new Error('precedence capped or unreadable');
  return answer.features.peripheral_control;
};

let t: Tenant;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetRefusedExecutionGroupAuditThrottle();
  __setReviewedGroupsExecuteForTest(true);
  t = await seedTenant();
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));

const RESTRICTED: Record<GroupKey, Record<string, 'after_admission' | 'where_stricter'>> = {
  reviewed: { P: 'after_admission', X: 'after_admission' },
  refused: { P: 'where_stricter', A: 'where_stricter', C: 'where_stricter' },
  ordinary: {},
};

describe.each(['reviewed', 'ordinary', 'refused'] as const)('the %s group (#14069)', (groupKey) => {
  it('a group allow over a site block: the view per class equals the rule the device gets', async () => {
    const siteBlock = await peripheral(t, 'site-block', { action: 'block', target: { type: 'organization' } });
    const groupAllow = await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'organization' } });
    await linkFrom(t, 'site', t.site1, siteBlock);
    await linkFrom(t, 'device_group', t.groups[groupKey], groupAllow);
    await expectParity(t);
    expect(await restrictedDevices(t, t.groups[groupKey])).toEqual(RESTRICTED[groupKey]);
  });

  it('a group block over an organization allow: the view per class equals the rule the device gets', async () => {
    const orgAllow = await peripheral(t, 'org-allow', { action: 'allow', target: { type: 'organization' } });
    const groupBlock = await peripheral(t, 'group-block', { action: 'block', target: { type: 'organization' } });
    await linkFrom(t, 'organization', t.orgId, orgAllow);
    await linkFrom(t, 'device_group', t.groups[groupKey], groupBlock);
    await expectParity(t);
    expect(await restrictedDevices(t, t.groups[groupKey])).toEqual(RESTRICTED[groupKey]);
  });

  it('a per-class mix: the view per class equals the rule the device gets', async () => {
    const siteStorageBlock = await peripheral(t, 'site-storage', { deviceClass: 'storage', action: 'block', target: { type: 'organization' } });
    const groupUsbAllow = await peripheral(t, 'group-usb', { deviceClass: 'all_usb', action: 'allow', target: { type: 'organization' } });
    await linkFrom(t, 'site', t.site1, siteStorageBlock);
    await linkFrom(t, 'device_group', t.groups[groupKey], groupUsbAllow);
    await expectParity(t);
    expect(await restrictedDevices(t, t.groups[groupKey])).toEqual(RESTRICTED[groupKey]);
  });
});

describe('what the restriction says per device class (#14069)', () => {
  it('a waiting device: the group\'s block applies (stricter), marked as coming from the group\'s link', async () => {
    const orgAllow = await peripheral(t, 'org-allow', { action: 'allow', target: { type: 'organization' } });
    const groupBlock = await peripheral(t, 'group-block', { action: 'block', target: { type: 'organization' } });
    await linkFrom(t, 'organization', t.orgId, orgAllow);
    const groupPolicy = await linkFrom(t, 'device_group', t.groups.reviewed, groupBlock);
    const { result, restriction } = await effectiveView(t.d.P);
    expect(result.features.peripheral_control?.featurePolicyId).toBe(orgAllow);
    expect(restriction).toMatchObject({
      featureType: 'peripheral_control',
      sourcePolicyId: groupPolicy,
      sourceLevel: 'device_group',
      sourceTargetId: t.groups.reviewed,
      appliesAfterAdmission: true,
    });
    expect(restriction!.sourceTargetName).toMatch(/^periph-reviewed-/);
    expect(restriction!.peripheralClasses).toEqual([
      { deviceClass: 'storage', policyId: groupBlock, policyName: 'periph-group-block', action: 'block', fromRestriction: true },
    ]);
  });

  it('a waiting device: the group\'s allow does not apply over a site block; the class keeps the site\'s rule', async () => {
    const siteBlock = await peripheral(t, 'site-block', { action: 'block', target: { type: 'organization' } });
    const groupAllow = await peripheral(t, 'group-allow', { action: 'allow', target: { type: 'organization' } });
    await linkFrom(t, 'site', t.site1, siteBlock);
    await linkFrom(t, 'device_group', t.groups.reviewed, groupAllow);
    const { result, restriction } = await effectiveView(t.d.X);
    expect(result.features.peripheral_control?.featurePolicyId).toBe(siteBlock);
    expect(restriction?.peripheralClasses).toEqual([
      { deviceClass: 'storage', policyId: siteBlock, policyName: 'periph-site-block', action: 'block', fromRestriction: false },
    ]);
  });

  it('a per-class mix names each class\'s rule and where it comes from', async () => {
    const siteStorageBlock = await peripheral(t, 'site-storage', { deviceClass: 'storage', action: 'block', target: { type: 'organization' } });
    const groupUsbAllow = await peripheral(t, 'group-usb', { deviceClass: 'all_usb', action: 'allow', target: { type: 'organization' } });
    await linkFrom(t, 'site', t.site1, siteStorageBlock);
    await linkFrom(t, 'device_group', t.groups.refused, groupUsbAllow);
    const { restriction } = await effectiveView(t.C);
    expect(restriction?.appliesAfterAdmission).toBeUndefined();
    expect(restriction?.peripheralClasses).toEqual([
      { deviceClass: 'all_usb', policyId: groupUsbAllow, policyName: 'periph-group-usb', action: 'allow', fromRestriction: true },
      { deviceClass: 'storage', policyId: siteStorageBlock, policyName: 'periph-site-storage', action: 'block', fromRestriction: false },
    ]);
  });

  it('with no other link, the group\'s rule is the only one: Breeze Defaults is the winner and the class comes from the restriction', async () => {
    const groupBlock = await peripheral(t, 'group-block', { action: 'block', target: { type: 'organization' } });
    await linkFrom(t, 'device_group', t.groups.reviewed, groupBlock);
    const { result, restriction } = await effectiveView(t.d.P);
    expect(result.features.peripheral_control?.sourceLevel).toBe('default');
    expect(restriction?.peripheralClasses).toEqual([
      { deviceClass: 'storage', policyId: groupBlock, policyName: 'periph-group-block', action: 'block', fromRestriction: true },
    ]);
  });

  it('an admitted device and an ordinary member show the group\'s link as the plain winner, with no restriction', async () => {
    const orgAllow = await peripheral(t, 'org-allow', { action: 'allow', target: { type: 'organization' } });
    const groupBlock = await peripheral(t, 'group-block', { action: 'block', target: { type: 'organization' } });
    await linkFrom(t, 'organization', t.orgId, orgAllow);
    await linkFrom(t, 'device_group', t.groups.reviewed, groupBlock);
    await linkFrom(t, 'device_group', t.groups.ordinary, groupBlock);
    for (const id of [t.d.A, t.d.S]) {
      const { result, restriction } = await effectiveView(id);
      expect(restriction).toBeUndefined();
      expect(result.features.peripheral_control?.featurePolicyId).toBe(groupBlock);
    }
  });

  it('with reviewed groups not running, the reviewed group is refused: its link restricts every stored member', async () => {
    __setReviewedGroupsExecuteForTest(false);
    const orgAllow = await peripheral(t, 'org-allow', { action: 'allow', target: { type: 'organization' } });
    const groupBlock = await peripheral(t, 'group-block', { action: 'block', target: { type: 'organization' } });
    await linkFrom(t, 'organization', t.orgId, orgAllow);
    await linkFrom(t, 'device_group', t.groups.reviewed, groupBlock);
    await expectParity(t);
    expect(await restrictedDevices(t, t.groups.reviewed)).toEqual({ P: 'where_stricter', A: 'where_stricter', X: 'where_stricter' });
  });
});

describe('precedence (#14069)', () => {
  async function groupBlockOverOrgAllow(groupKey: GroupKey) {
    const orgAllow = await peripheral(t, 'org-allow', { action: 'allow', target: { type: 'organization' } });
    const groupBlock = await peripheral(t, 'group-block', { action: 'block', target: { type: 'organization' } });
    const orgPolicy = await linkFrom(t, 'organization', t.orgId, orgAllow);
    const groupPolicy = await linkFrom(t, 'device_group', t.groups[groupKey], groupBlock);
    return { orgPolicy, groupPolicy };
  }
  const groupName = async (groupId: string) =>
    (await getTestDb().execute<{ name: string }>(sql`SELECT name FROM device_groups WHERE id = ${groupId}::uuid`))[0]!.name;

  it('the reviewed group\'s policy restricts its waiting and dismissed members, wins on the admitted one, and is outranked where it does not apply', async () => {
    const { orgPolicy, groupPolicy } = await groupBlockOverOrgAllow('reviewed');
    // Reached: the stored members P, A, X and the admitted N (S is outside the
    // group's site). N has no membership row, so the group's link does not
    // apply to it and the organization's link wins there.
    expect(await precedence(groupPolicy)).toEqual({
      reached: 4,
      outranked: 1,
      restricting: 2,
      awaitingAdmission: 2,
      restrictingGroups: [{ id: t.groups.reviewed, name: await groupName(t.groups.reviewed) }],
    });
    // The organization's link is outranked only where the group's applies in full (A).
    expect((await precedence(orgPolicy))?.outranked).toBe(1);
  });

  it('a refused group\'s policy restricts every member; nobody waits for admission', async () => {
    const { orgPolicy, groupPolicy } = await groupBlockOverOrgAllow('refused');
    expect(await precedence(groupPolicy)).toMatchObject({ reached: 3, outranked: 0, restricting: 3, awaitingAdmission: 0 });
    expect((await precedence(orgPolicy))?.outranked).toBe(0);
  });

  it('an ordinary group\'s policy wins on every member, as before', async () => {
    const { orgPolicy, groupPolicy } = await groupBlockOverOrgAllow('ordinary');
    expect(await precedence(groupPolicy)).toMatchObject({ reached: 3, outranked: 0, restricting: 0, awaitingAdmission: 0 });
    expect((await precedence(orgPolicy))?.outranked).toBe(3);
  });

  it('a group policy outranked by a device-level link on a waiting device does not count it as restricting', async () => {
    const { groupPolicy } = await groupBlockOverOrgAllow('reviewed');
    const deviceAllow = await peripheral(t, 'device-allow', { action: 'allow', target: { type: 'organization' } });
    await linkFrom(t, 'device', t.d.P, deviceAllow);
    expect(await precedence(groupPolicy)).toMatchObject({ reached: 4, outranked: 2, restricting: 1, awaitingAdmission: 1 });
  });
});
