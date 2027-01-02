/**
 * The changes that mark devices of `device_patch_compliance` for a new evaluation
 * (#15191), on real Postgres: each one marks the devices it can move and no other,
 * once it has committed.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configPolicyPatchSettings, configurationPolicies,
  deviceGroups, devicePatchCompliance, devicePatches, devices, patchApprovals, patches, patchPolicies,
} from '../../db/schema';
import { runPatchComplianceTick } from '../../jobs/patchComplianceWorker';
import type { AuthContext } from '../../middleware/auth';
import {
  addFeatureLink, assignPolicy, deleteConfigPolicy, removeFeatureLink, unassignPolicy, updateAssignment,
  updateConfigPolicy, updateFeatureLink,
} from '../../services/configurationPolicy';
import { deleteDeviceGroup } from '../../services/deviceGroupDelete';
import { markPatchComplianceChanges } from '../../services/patchCompliance/affectedDevices';
import { schedulePatchComplianceMarks } from '../../services/patchCompliance/marks';
import { executeOrgMerge } from '../../services/orgMerge';
import * as store from '../../services/patchCompliance/store';
import { createDevice, createIntegrationTestClient, createOrganization, createPartner, createSite, type IntegrationTestClient } from './db-utils';
import { buildUserApp } from './patchPerTenantFixtures';

const app = buildUserApp();
const system = { scope: 'system', user: { id: null }, orgCondition: () => undefined } as unknown as AuthContext;
const ALL = { scriptsExecute: true, pamManagePolicy: true, mfaSatisfied: true, canAccessOrg: () => true };
let client: IntegrationTestClient;
let partnerId: string;
let orgA: string;
let a1: string;
let a2: string;
let b1: string;
let other: string; // a device of another partner

beforeEach(async () => {
  client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
  partnerId = client.env.partner.id;
  orgA = client.env.organization.id;
  const orgB = (await createOrganization({ partnerId })).id;
  const orgX = (await createOrganization({ partnerId: (await createPartner()).id })).id;
  a1 = (await createDevice({ orgId: orgA, siteId: client.env.site.id })).id;
  a2 = (await createDevice({ orgId: orgA, siteId: client.env.site.id })).id;
  b1 = (await createDevice({ orgId: orgB, siteId: (await createSite({ orgId: orgB }))!.id })).id;
  other = (await createDevice({ orgId: orgX, siteId: (await createSite({ orgId: orgX }))!.id })).id;
  await getTestDb().update(devices).set({ osType: 'windows' });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** Judges every device, so none is marked. */
async function clean(): Promise<void> {
  await getTestDb().execute(sql`UPDATE device_patch_compliance SET dirty_at = now() - interval '1 minute' WHERE dirty_at IS NOT NULL`);
  await runPatchComplianceTick();
  expect(await marked()).toEqual([]);
}
async function marked(): Promise<string[]> {
  const rows = await getTestDb().select({ id: devicePatchCompliance.deviceId }).from(devicePatchCompliance)
    .where(sql`${devicePatchCompliance.dirtyAt} IS NOT NULL`);
  return rows.map((row) => row.id).sort();
}
/** The marks come after the commit, and all of one change together. */
const expectMarked = (...ids: string[]) =>
  vi.waitFor(async () => expect(await marked()).toEqual([...ids].sort()), { timeout: 5_000, interval: 50 });
/** Long enough for a mark to arrive, if there were one. */
const expectNoMark = async () => {
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(await marked()).toEqual([]);
};

async function ring(): Promise<string> {
  const [row] = await getTestDb().insert(patchPolicies).values({
    partnerId, kind: 'ring', name: `ring-${randomUUID().slice(0, 8)}`, enabled: true, deferralDays: 7, deadlineDays: 14,
    autoApprove: { enabled: true, severities: ['critical'], deferralDays: 7 },
  }).returning({ id: patchPolicies.id });
  return row!.id;
}
async function policy(ringId: string | null, target: { orgId?: string; own?: boolean; feature?: 'patch' | 'event_log' } = {}) {
  const t = getTestDb();
  const [created] = await t.insert(configurationPolicies).values({
    partnerId: target.own ? null : partnerId, orgId: target.own ? target.orgId! : null, name: `policy-${randomUUID().slice(0, 8)}`, status: 'active',
  }).returning({ id: configurationPolicies.id });
  const [feature] = await t.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: created!.id, featureType: target.feature ?? 'patch', featurePolicyId: ringId })
    .returning({ id: configPolicyFeatureLinks.id });
  if (!target.feature) {
    await t.insert(configPolicyPatchSettings).values({
      featureLinkId: feature!.id, sources: ['os', 'third_party'], scheduleFrequency: 'daily', scheduleTime: '02:00', rebootPolicy: 'never',
    });
  }
  const [assignment] = await t.insert(configPolicyAssignments).values({
    configPolicyId: created!.id, level: target.orgId ? 'organization' : 'partner', targetId: target.orgId ?? partnerId,
  }).returning({ id: configPolicyAssignments.id });
  return { id: created!.id, linkId: feature!.id, assignmentId: assignment!.id };
}
async function patch(deviceIds: string[], opts: { externalId?: string; status?: 'pending' | 'installed' } = {}): Promise<string> {
  const [created] = await getTestDb().insert(patches).values({
    source: opts.externalId ? 'third_party' : 'microsoft', externalId: opts.externalId ?? `microsoft:${randomUUID()}`, title: 'Update',
  }).returning({ id: patches.id });
  for (const deviceId of deviceIds) {
    const [device] = await getTestDb().select({ orgId: devices.orgId }).from(devices).where(eq(devices.id, deviceId));
    await getTestDb().insert(devicePatches).values({
      deviceId, orgId: device!.orgId, patchId: created!.id, status: opts.status ?? 'pending', lastCheckedAt: new Date(),
    });
  }
  return created!.id;
}
const send = async (method: 'post' | 'patch' | 'delete', path: string, body?: unknown) => {
  const res = method === 'delete' ? await client.delete(path) : await client[method](path, body as never);
  expect(res.status, await res.clone().text()).toBeLessThan(300);
};

describe('decisions and version holds', () => {
  it.each([
    ['approve', {}],
    ['decline', {}],
    ['decline', { allRings: true }],
    ['defer', { deferUntil: new Date(Date.now() + 86_400_000).toISOString() }],
  ])('%s %o marks the devices of the partner where the patch is pending', async (action, body) => {
    const id = await patch([a1, b1, other]);
    await patch([a2]);
    await clean();
    await send('post', `/patches/${id}/${action}`, body);
    await expectMarked(a1, b1);
  });

  it('a device that has the patch installed is not marked', async () => {
    const id = await patch([a1], { status: 'installed' });
    await clean();
    await send('post', `/patches/${id}/approve`, {});
    await expectNoMark();
  });

  it('a bulk approval looks for its devices once', async () => {
    const ids = [await patch([a1]), await patch([a1, b1]), await patch([b1])];
    await clean();
    const mark = vi.spyOn(store, 'markDevicesForEvaluation');
    await send('post', '/patches/bulk-approve', { patchIds: ids });
    await expectMarked(a1, b1);
    expect(mark).toHaveBeenCalledTimes(1);
  });

  it.each(['held', 'released'])('a version %s marks the devices where the package is pending, whatever the case of its id', async (state) => {
    const name = `Vendor.App${randomUUID().slice(0, 8)}`;
    await patch([a1, other], { externalId: `winget:${name}` });
    await patch([a2], { externalId: `winget:${name}Two` });
    await clean();
    await send('post', '/patches/held-versions', { provider: 'winget', packageId: name.toLowerCase(), version: '1.2.3', state });
    await expectMarked(a1);
  });
});

describe('rings and policies', () => {
  it('an edit of a ring marks the devices judged against it', async () => {
    const mine = await ring();
    await policy(mine, { orgId: orgA });
    await policy(await ring());
    await clean();
    await send('patch', `/update-rings/${mine}`, { deadlineDays: 3 });
    await expectMarked(a1, a2);
  });

  it('an edit of its name, description or position alone marks nothing, also when the whole ring is sent', async () => {
    const same = { enabled: true, deferralDays: 7, deadlineDays: 14, autoApprove: { enabled: true, severities: ['critical'], deferralDays: 7 } };
    const res = await client.post('/update-rings', { name: 'Ring', ...same });
    const mine = (await res.json() as { id: string }).id;
    await policy(mine);
    await clean();
    await send('patch', `/update-rings/${mine}`, { name: 'Renamed', description: 'Text', ringOrder: 4 });
    await send('patch', `/update-rings/${mine}`, { name: 'Renamed again', ...same });
    await expectNoMark();
    await send('patch', `/update-rings/${mine}`, { name: 'Renamed again', ...same, autoApprove: { ...same.autoApprove, severities: ['critical', 'important'] } });
    await expectMarked(a1, a2, b1);
  });

  it('a ring that is disabled marks them, and so does one that is enabled again', async () => {
    const mine = await ring();
    await policy(mine);
    await clean();
    await send('delete', `/update-rings/${mine}`);
    await expectMarked(a1, a2, b1);
    await clean();
    expect((await getTestDb().select().from(devicePatchCompliance).where(eq(devicePatchCompliance.deviceId, a1)))[0]!.ringId).toBeNull();
    await send('patch', `/update-rings/${mine}`, { enabled: true });
    await expectMarked(a1, a2, b1);
  });

  const inSystem = <T>(work: () => Promise<T>) => withSystemDbAccessContext(work);

  it('a patch link that is added, changed or removed marks the devices of the owner', async () => {
    const [mine, next] = [await ring(), await ring()];
    const own = await policy(null, { orgId: orgA, own: true, feature: 'event_log' });
    await clean();
    const added = await inSystem(() => addFeatureLink(own.id, 'patch', mine, { sources: ['os'] }));
    await expectMarked(a1, a2);
    await clean();
    await inSystem(() => updateFeatureLink(added!.id, { featurePolicyId: next }, own.id));
    await expectMarked(a1, a2);
    await clean();
    await inSystem(() => removeFeatureLink(added!.id, own.id));
    await expectMarked(a1, a2);
  });

  it('an assignment that is added, changed or removed, a policy switched off and one deleted do too', async () => {
    const wide = await policy(await ring());
    await clean();
    const steps: Array<() => Promise<unknown>> = [
      () => assignPolicy(wide.id, 'organization', orgA, 0, null),
      () => updateAssignment(wide.assignmentId, wide.id, { priority: 5 }),
      () => unassignPolicy(wide.assignmentId, wide.id),
      () => updateConfigPolicy(wide.id, { status: 'inactive' }, system),
      () => deleteConfigPolicy(wide.id, system),
    ];
    for (const step of steps) {
      expect(await inSystem(step)).toBeTruthy();
      await expectMarked(a1, a2, b1);
      await clean();
    }
  });

  it('a group that is deleted with its assignment does too', async () => {
    const own = await policy(await ring(), { orgId: orgA, own: true });
    const [group] = await getTestDb().insert(deviceGroups).values({ orgId: orgA, name: 'group', type: 'static' }).returning({ id: deviceGroups.id });
    await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: own.id, level: 'device_group', targetId: group!.id });
    await clean();
    await inSystem(() => deleteDeviceGroup(group!.id, { orgId: orgA }, { codeAuthority: ALL }));
    await expectMarked(a1, a2);
  });

  it('a policy without patch settings marks nothing', async () => {
    const unrelated = await policy(null, { feature: 'event_log' });
    await clean();
    await inSystem(() => assignPolicy(unrelated.id, 'organization', orgA, 0, null));
    await inSystem(() => updateConfigPolicy(unrelated.id, { status: 'inactive' }, system));
    await expectNoMark();
  });
});

describe('a merge of two organizations', () => {
  const merge = async () => {
    vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0');
    const [orgB] = await getTestDb().select({ id: devices.orgId }).from(devices).where(eq(devices.id, b1));
    const { user } = client.env;
    await executeOrgMerge({ loserOrgId: orgA, survivorOrgId: orgB!.id, partnerId, performedBy: user.id, performedByEmail: user.email });
  };

  it('also marks the devices of the one that remains, when it gets an assignment of the other', async () => {
    await policy(await ring(), { orgId: orgA });
    await clean();
    await merge();
    await expectMarked(a1, a2, b1);
  }, 60_000);

  it('but not when it gets none', async () => {
    await policy(await ring());
    await clean();
    await merge();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await marked()).toEqual([a1, a2].sort());
  }, 60_000);
});

describe('the marks', () => {
  it('a change that is rolled back marks nothing', async () => {
    const id = await patch([a1]);
    await clean();
    await expect(withSystemDbAccessContext(async () => {
      schedulePatchComplianceMarks({ kind: 'decision', partnerId, patchId: id });
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    await expectNoMark();
  });

  it('a failure is reported and does not reach the change', async () => {
    const id = await patch([a1]);
    await clean();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(store, 'markDevicesForEvaluation').mockRejectedValue(new Error('unavailable'));
    await send('post', `/patches/${id}/approve`, {});
    await vi.waitFor(() => expect(log.mock.calls.flat().join(' ')).toContain('devices not marked after a decision change'));
  });

  it('rows are locked in the order of their device, however they are stored', async () => {
    const t = getTestDb();
    const [first, second] = [a1, a2].sort() as [string, string];
    // The second one is stored before the first.
    await t.execute(sql`DELETE FROM device_patch_compliance`);
    for (const id of [second, first]) {
      await t.execute(sql`INSERT INTO device_patch_compliance (device_id, org_id) VALUES (${id}::uuid, ${orgA}::uuid)`);
    }
    const lock = (tx: Pick<typeof t, 'execute'>, id: string) =>
      tx.execute(sql`SELECT 1 FROM device_patch_compliance WHERE device_id = ${id}::uuid FOR UPDATE NOWAIT`);
    let mark: Promise<void> | undefined;
    await t.transaction(async (tx) => {
      await lock(tx, first);
      mark = withSystemDbAccessContext(() => store.markDevicesForEvaluation([second, first]));
      await vi.waitFor(async () => {
        const [row] = await t.execute<{ waiting: number }>(sql`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%device_patch_compliance%'`);
        expect(row!.waiting).toBe(1);
      }, { timeout: 5_000, interval: 50 });
      // It waits for the first row and holds nothing else.
      await lock(tx, second);
    });
    await mark;
    expect(await marked()).toEqual([first, second]);
  });

  it('approvals for many devices and reports of the same devices at the same time do not deadlock', async () => {
    const template = sql`INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      SELECT org_id, site_id, gen_random_uuid()::text, 'many', os_type, os_version, architecture, agent_version
        FROM devices, generate_series(1, 700) WHERE id = ${a1}::uuid RETURNING id`;
    const many = (await getTestDb().execute<{ id: string }>(template)).map((row) => row.id);
    const id = await patch([a1]);
    await getTestDb().execute(sql`INSERT INTO device_patches (device_id, org_id, patch_id, status)
      SELECT id, org_id, ${id}::uuid, 'pending' FROM devices WHERE hostname = 'many'`);
    await getTestDb().execute(sql`INSERT INTO device_patch_compliance (device_id, org_id) SELECT id, org_id FROM devices WHERE hostname = 'many'`);
    const reports = (ids: string[]) => Promise.all(ids.map((deviceId) => withSystemDbAccessContext(async () => {
      const { db } = await import('../../db');
      await store.recordPatchReport(db, deviceId, { os: true, thirdParty: false });
    })));
    const change = { kind: 'decision', partnerId, patchId: id } as const;
    const counts = await Promise.all([
      markPatchComplianceChanges([change]), reports(many.slice(0, 60)), markPatchComplianceChanges([change]),
      reports(many.slice(-60)), markPatchComplianceChanges([change]),
    ]);
    expect(counts[0]).toBeGreaterThanOrEqual(700);
    const [row] = await getTestDb().execute<{ least: number; reported: number }>(sql`
      SELECT min(dirty_seq)::int AS least, count(*) FILTER (WHERE dirty_seq = 4)::int AS reported
        FROM device_patch_compliance c JOIN devices d ON d.id = c.device_id WHERE d.hostname = 'many'`);
    expect(row).toEqual({ least: 3, reported: 120 });
  }, 60_000);
});
