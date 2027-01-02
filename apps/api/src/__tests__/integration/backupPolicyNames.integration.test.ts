/**
 * The configuration policies that GET /backup/profiles and GET /backup/jobs/:id
 * name, on real Postgres through the real routes: the same policies that
 * GET /configuration-policies lists for the same person.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import {
  backupConfigs,
  backupJobs,
  backupProfiles,
  configPolicyAssignments,
  configPolicyBackupSettings,
  configPolicyFeatureLinks,
  configurationPolicies,
  partnerUsers,
} from '../../db/schema';
import { backupRoutes } from '../../routes/backup';
import { configPolicyRoutes } from '../../routes/configurationPolicies';
import { clearPermissionCache } from '../../services/permissions';
import { createDevice, createOrganization, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const BACKUP_ONLY = [{ resource: 'organizations', action: 'read' }, { resource: 'backup', action: 'read' }];
const READ = [...BACKUP_ONLY, { resource: 'devices', action: 'read' }];

const app = new Hono().route('/backup', backupRoutes).route('/configuration-policies', configPolicyRoutes);

async function read(token: string, path: string) {
  const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json();
}

/** A profile for all organizations, used by an organization's own policy and two partner-wide ones. */
async function seed(scope: 'organization' | 'partner', rolePermissions = READ) {
  const tdb = getTestDb();
  const env = await setupTestEnvironment({ scope, rolePermissions });
  const orgId = env.organization.id;
  const partnerId = env.partner.id;
  // A partner user who may reach this one organization only.
  if (scope === 'partner') {
    await tdb.update(partnerUsers).set({ orgAccess: 'selected', orgIds: [orgId] }).where(eq(partnerUsers.userId, env.user.id));
    await clearPermissionCache(env.user.id);
  }
  const otherOrg = await createOrganization({ partnerId });
  const [profile] = await tdb.insert(backupProfiles)
    .values({ partnerId, name: 'Servers', selections: { file: { enabled: true, paths: ['/srv'] } } as never })
    .returning({ id: backupProfiles.id });

  const policy = async (name: string, owner: string | null, target?: string) => {
    const axis = { orgId: owner, partnerId: owner ? null : partnerId };
    const [row] = await tdb.insert(configurationPolicies)
      .values({ ...axis, name, status: 'active' }).returning({ id: configurationPolicies.id });
    if (target) {
      await tdb.insert(configPolicyAssignments)
        .values({ configPolicyId: row!.id, level: 'organization', targetId: target, priority: 0 });
    }
    // A trigger checks the link against its settings at commit: both in one transaction.
    const linkId = await tdb.transaction(async (tx) => {
      const [link] = await tx.insert(configPolicyFeatureLinks)
        .values({ configPolicyId: row!.id, featureType: 'backup', featurePolicyId: profile!.id })
        .returning({ id: configPolicyFeatureLinks.id });
      await tx.insert(configPolicyBackupSettings)
        .values({ featureLinkId: link!.id, backupProfileId: profile!.id, ...axis, schedule: {}, retention: {} });
      return link!.id;
    });
    return { id: row!.id, name, linkId };
  };

  const own = await policy('Own servers', orgId);
  const shared = await policy('Applied here', null, orgId);
  const elsewhere = await policy('Applied elsewhere', null, otherOrg.id);

  const device = await createDevice({ orgId, siteId: env.site.id });
  const [config] = await tdb.insert(backupConfigs)
    .values({ orgId, name: 'Store', type: 'file', provider: 'local', providerConfig: {} })
    .returning({ id: backupConfigs.id });
  const jobOf = async (featureLinkId: string | null) => {
    const id = randomUUID();
    await tdb.insert(backupJobs).values({
      id, orgId, configId: config!.id, deviceId: device.id, featureLinkId, status: 'completed', type: 'scheduled',
    });
    return id;
  };
  return { token: env.token, orgId, profileId: profile!.id, own, shared, elsewhere, jobOf };
}

const named = ({ id, name }: { id: string; name: string }) => ({ id, name });

describe('policy names in the backup answers', () => {
  const profileRow = async (s: Awaited<ReturnType<typeof seed>>) =>
    (await read(s.token, '/backup/profiles')).data.find((p: { id: string }) => p.id === s.profileId);
  const job = async (s: Awaited<ReturnType<typeof seed>>, featureLinkId: string | null) =>
    read(s.token, `/backup/jobs/${await s.jobOf(featureLinkId)}?orgId=${s.orgId}`);

  it('a profile names the policies that the policy list shows; the number counts all three', async () => {
    const s = await seed('partner');
    const row = await profileRow(s);
    expect(row.policies).toEqual([named(s.shared), named(s.own)]);
    expect(row.inUseByPolicies).toBe(3);

    const listed = (await read(s.token, '/configuration-policies?limit=100')).data.map((p: { id: string }) => p.id);
    expect(new Set(listed)).toEqual(new Set([s.shared.id, s.own.id]));
  });

  it.each(['organization', 'partner'] as const)('a job names its policy by the same rule (%s)', async (scope) => {
    const s = await seed(scope);
    expect((await job(s, s.own.linkId)).configurationPolicy).toEqual(named(s.own));
    expect((await job(s, s.shared.linkId)).configurationPolicy).toEqual(named(s.shared));
    expect(await job(s, s.elsewhere.linkId)).toMatchObject({ configurationPolicy: null, featureLinkId: s.elsewhere.linkId });
    expect((await job(s, null)).configurationPolicy).toBeNull();
  });

  it('names no policy for a role that cannot open the policy list', async () => {
    const s = await seed('partner', BACKUP_ONLY);
    expect(await profileRow(s)).toMatchObject({ policies: [], inUseByPolicies: 3 });
    expect((await job(s, s.own.linkId)).configurationPolicy).toBeNull();
  });
});
