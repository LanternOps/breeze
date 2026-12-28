import './setup';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  elevationRequests,
  organizations,
  softwareCatalog,
  softwareInventory,
  softwarePolicies,
} from '../../db/schema';
import { currentOwnershipEpochSql } from '../../services/deviceOwnershipEpoch';
import { getSoftwarePolicyEvaluationRulesForDevice } from '../../services/softwarePolicyConflicts';
import { evaluateSoftwarePolicyForDevice } from '../../services/softwarePolicyService';
import { previewAdditiveSoftwarePolicies } from '../../services/softwarePolicyRollout';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

describe('additive software policy rollout impact inventory', () => {
  it('finds affected devices by org and compares assigned PAM and remediation rules before opt-in', async () => {
    const { id: partnerId } = await createPartner();
    const { id: orgId } = await createOrganization({ partnerId });
    const { id: siblingId } = await createOrganization({ partnerId });
    const { id: siteId } = await createSite({ orgId });
    const siblingSite = await createSite({ orgId: siblingId });
    const observed = await createDevice({ orgId, siteId, hostname: 'Observed' });
    const unobserved = await createDevice({ orgId, siteId, hostname: 'Unobserved' });
    await createDevice({ orgId: siblingId, siteId: siblingSite.id });

    const hash = 'a'.repeat(64);
    const path = 'C:\\Program Files\\Vendor\\Tool.exe';
    const testDb = getTestDb();
    const [allow, block] = await testDb.insert(softwarePolicies).values([
      {
        orgId, name: 'Org allowlist', mode: 'allowlist',
        rules: { software: [{ name: 'Tool' }], executable: [{ name: 'Known binary', sha256: hash }] },
      },
      {
        partnerId, name: 'Partner blocklist', mode: 'blocklist',
        rules: { software: [{ name: 'Tool' }], executable: [{ name: 'Tools directory', pathGlob: 'c:/program files/vendor/*.exe' }] },
        enforceMode: true, remediationOptions: { autoUninstall: true },
      },
    ]).returning({ id: softwarePolicies.id });
    const [orgPolicy, partnerPolicy] = await testDb.insert(configurationPolicies).values([
      { orgId, name: 'Allow config', status: 'active' },
      { partnerId, name: 'Block config', status: 'active' },
    ]).returning({ id: configurationPolicies.id });
    await testDb.insert(configPolicyFeatureLinks).values([
      { configPolicyId: orgPolicy!.id, featureType: 'software_policy', featurePolicyId: allow!.id },
      { configPolicyId: partnerPolicy!.id, featureType: 'software_policy', featurePolicyId: block!.id },
    ]);
    await testDb.insert(configPolicyAssignments).values([
      { configPolicyId: orgPolicy!.id, level: 'organization', targetId: orgId },
      { configPolicyId: partnerPolicy!.id, level: 'partner', targetId: partnerId },
    ]);
    await testDb.insert(softwareInventory).values({
      orgId,
      deviceId: observed.id,
      name: 'Tool',
      version: '1.0',
    });
    await testDb.insert(elevationRequests).values({
      orgId, siteId, partnerId, deviceId: observed.id,
      deviceEpoch: currentOwnershipEpochSql(observed.id),
      flowType: 'uac_intercept',
      subjectUsername: 'WS\\enduser',
      reason: 'Observed executable',
      targetExecutablePath: path,
      targetExecutableHash: hash,
    });

    const context = {
      scope: 'organization' as const,
      orgId,
      accessibleOrgIds: [orgId],
      accessiblePartnerIds: [],
      currentPartnerId: partnerId,
      userId: null,
    };
    const preview = await withDbAccessContext(context, () => previewAdditiveSoftwarePolicies(orgId));
    expect(preview).toMatchObject({
      enabled: false,
      summary: {
        devicesEvaluated: 2,
        devicesAffected: 2,
        devicesWithNewPolicies: 2,
        devicesWithPotentialPamOverlap: 2,
        devicesWithPamVerdictChanges: 1,
        devicesWithRemediationChanges: 1,
      },
      devices: expect.arrayContaining([
        {
          deviceId: observed.id,
          name: 'Observed',
          currentPolicyName: 'Org allowlist',
          additionalPolicyNames: ['Partner blocklist'],
          pamPotentialOverlap: true,
          pamVerdictChanges: [{ path, before: 'allowlist', after: 'blocklist' }],
          remediationChanges: [{ name: 'Tool', verb: 'uninstall', change: 'added' }],
        },
        {
          deviceId: unobserved.id,
          name: 'Unobserved',
          currentPolicyName: 'Org allowlist',
          additionalPolicyNames: ['Partner blocklist'],
          pamPotentialOverlap: true,
          pamVerdictChanges: [],
          remediationChanges: [],
        },
      ]),
    });
    const next = await withDbAccessContext(context, () => previewAdditiveSoftwarePolicies(orgId, 1));
    expect(next?.devices).toHaveLength(1);
    expect(next?.fingerprint).toBe(preview?.fingerprint);
    expect(await withDbAccessContext(context, () => previewAdditiveSoftwarePolicies(siblingId))).toBeNull();

    await testDb.update(organizations).set({ additiveSoftwarePoliciesEnabled: true }).where(eq(organizations.id, orgId));
    expect(await withDbAccessContext(context, () => previewAdditiveSoftwarePolicies(orgId))).toMatchObject({
      enabled: true,
      devices: [],
    });
  });

  it.each(['allowlist', 'blocklist'] as const)('previews and applies the managed-agent interaction with an existing %s', async (mode) => {
    const { id: partnerId } = await createPartner();
    const { id: orgId } = await createOrganization({ partnerId });
    const { id: siteId } = await createSite({ orgId });
    const { id: deviceId } = await createDevice({ orgId, siteId });
    const testDb = getTestDb();

    const [config] = await testDb.insert(configurationPolicies)
      .values({ orgId, name: 'Existing configuration', status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [catalog] = await testDb.insert(softwareCatalog)
      .values({ orgId, name: 'Security Agent', vendor: 'Vendor' })
      .returning({ id: softwareCatalog.id });
    const strict = mode === 'allowlist';
    if (strict) {
      await testDb.insert(softwareInventory).values({
        orgId, deviceId, name: 'Security Agent', catalogId: catalog!.id, version: '1.0',
      });
    }
    const [customer] = await testDb.insert(softwarePolicies).values({
      orgId,
      name: 'Existing policy',
      mode,
      rules: { software: strict ? [] : [{ name: 'Security Agent' }] },
      enforceMode: true,
      remediationOptions: { autoUninstall: true },
    }).returning();
    const [securityLink] = await testDb.insert(configPolicyFeatureLinks).values([
      { configPolicyId: config!.id, featureType: 'security_agents', inlineSettings: { version: 1, agents: [] } },
      { configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: customer!.id },
    ]).returning({ id: configPolicyFeatureLinks.id });
    await testDb.insert(softwarePolicies).values({
      orgId,
      name: 'Generated security-agent policy',
      mode: 'allowlist',
      rules: { allowUnknown: true, software: [{ name: 'Security Agent', catalogId: catalog!.id }] },
      managedByLinkId: securityLink!.id,
      enforceMode: true,
      remediationOptions: { autoInstall: true },
    });
    await testDb.insert(configPolicyAssignments).values({
      configPolicyId: config!.id,
      level: 'organization',
      targetId: orgId,
    });

    const context = {
      scope: 'organization' as const,
      orgId,
      accessibleOrgIds: [orgId],
      accessiblePartnerIds: [],
      currentPartnerId: partnerId,
      userId: null,
    };
    await withDbAccessContext(context, async () => {
      if (strict) {
        expect((await evaluateSoftwarePolicyForDevice(customer!, deviceId)).violations)
          .toMatchObject([{ type: 'unauthorized' }]);
      }
      expect(await previewAdditiveSoftwarePolicies(orgId)).toMatchObject({
        summary: {
          devicesEvaluated: 1,
          devicesAffected: 1,
          devicesWithNewPolicies: 0,
          devicesWithRemediationChanges: 1,
        },
        devices: [{
          deviceId,
          currentPolicyName: 'Existing policy',
          additionalPolicyNames: [],
          remediationChanges: [{ name: 'Security Agent', verb: strict ? 'uninstall' : 'install', change: 'removed' }],
        }],
      });
    });
    await testDb.update(organizations).set({ additiveSoftwarePoliciesEnabled: true }).where(eq(organizations.id, orgId));
    await withDbAccessContext(context, async () => {
      if (strict) {
        expect((await evaluateSoftwarePolicyForDevice(customer!, deviceId)).violations).toEqual([]);
      } else {
        expect((await getSoftwarePolicyEvaluationRulesForDevice(deviceId))?.blockedRules)
          .toEqual([{ name: 'Security Agent' }]);
      }
    });
  });
});
