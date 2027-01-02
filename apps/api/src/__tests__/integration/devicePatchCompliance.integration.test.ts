/**
 * `device_patch_compliance` (#15191) on real Postgres: the tenancy of the table, what
 * the worker computes and keeps up to date, and the marks of the agent's reports.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { getTestDb } from './setup';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configPolicyPatchSettings, configurationPolicies,
  devicePatchCompliance, devicePatches, devices, patchApprovals, patches, patchPolicies, patchVersionHolds,
} from '../../db/schema';
import { runPatchComplianceTick } from '../../jobs/patchComplianceWorker';
import { patchesRoutes } from '../../routes/agents/patches';
import { runInstallIncarnationBoundary } from '../../services/deviceInstallBoundary';
import { getVendorLaneDeliveries } from '../../services/oemUpdates/laneDelivery';
import { executeOrgMerge } from '../../services/orgMerge';
import * as evaluate from '../../services/patchCompliance/evaluate';
import { claimDueDevices, storeComplianceResults } from '../../services/patchCompliance/store';
import { evaluatePatchInstallEligibility, resolveDevicePatchEvaluation } from '../../services/patchEligibility';
import { getOrCreateUnassignedPoolOrg } from '../../services/unassignedPool/poolOrg';
import { createDevice, createIntegrationTestClient, createOrganization, createPartner, createSite, type IntegrationTestClient } from './db-utils';
import { buildUserApp } from './patchPerTenantFixtures';

vi.mock('../../services/oemUpdates/laneDelivery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/oemUpdates/laneDelivery')>();
  return { ...actual, getVendorLaneDeliveries: vi.fn(actual.getVendorLaneDeliveries) };
});

const DAY = 86_400_000;
const app = buildUserApp();
let client: IntegrationTestClient;
let partnerId: string;
let orgA: string;
let orgB: string;
let a1: string;
let a2: string;
let b1: string;

beforeEach(async () => {
  client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
  partnerId = client.env.partner.id;
  orgA = client.env.organization.id;
  orgB = (await createOrganization({ partnerId })).id;
  a1 = (await createDevice({ orgId: orgA, siteId: client.env.site.id })).id;
  a2 = (await createDevice({ orgId: orgA, siteId: client.env.site.id })).id;
  b1 = (await createDevice({ orgId: orgB, siteId: (await createSite({ orgId: orgB }))!.id })).id;
  await getTestDb().update(devices).set({ osType: 'windows' });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** Critical updates are approved 7 days after their release, and have 14 more to be installed. */
async function ring(values: Partial<typeof patchPolicies.$inferInsert> = {}): Promise<string> {
  const [row] = await getTestDb().insert(patchPolicies).values({
    partnerId, kind: 'ring', name: `ring-${randomUUID().slice(0, 8)}`, enabled: true, deferralDays: 7, deadlineDays: 14,
    autoApprove: { enabled: true, severities: ['critical'], deferralDays: 7, thirdPartyApps: true }, ...values,
  }).returning({ id: patchPolicies.id });
  return row!.id;
}
async function link(ringId: string | null, opts: { sources?: string[]; orgId?: string } = {}): Promise<void> {
  const t = getTestDb();
  const [policy] = await t.insert(configurationPolicies)
    .values({ partnerId, orgId: null, name: `policy-${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  const [feature] = await t.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: ringId })
    .returning({ id: configPolicyFeatureLinks.id });
  await t.insert(configPolicyPatchSettings).values({
    featureLinkId: feature!.id, sources: opts.sources ?? ['os', 'third_party'], scheduleFrequency: 'daily', scheduleTime: '02:00', rebootPolicy: 'never',
  });
  await t.insert(configPolicyAssignments).values({
    configPolicyId: policy!.id, level: opts.orgId ? 'organization' : 'partner', targetId: opts.orgId ?? partnerId,
  });
}

const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const dateOf = (d: Date) => d.toISOString().slice(0, 10);
const midnight = (d: Date) => new Date(`${dateOf(d)}T00:00:00Z`);
const plusDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY);

async function patch(deviceIds: string[], opts: Partial<typeof devicePatches.$inferInsert> & {
  source?: 'microsoft' | 'third_party'; externalId?: string; supersededBy?: string;
} = {}): Promise<string> {
  const { source = 'microsoft', externalId, supersededBy, ...row } = opts;
  const [created] = await getTestDb().insert(patches).values({
    source, externalId: externalId ?? `${source}:${randomUUID()}`, title: 'Update', supersededBy: supersededBy ?? null,
  }).returning({ id: patches.id });
  for (const deviceId of deviceIds) {
    await getTestDb().insert(devicePatches).values({
      deviceId, orgId: deviceId === b1 ? orgB : orgA, patchId: created!.id, status: 'pending',
      reportedTitle: 'Security Update', reportedSeverity: 'critical',
      reportedCategory: source === 'third_party' ? 'application' : 'security',
      reportedReleaseDate: source === 'third_party' ? null : dateOf(daysAgo(10)),
      lastCheckedAt: new Date(), pendingSince: sql`now()`, ...row,
    });
  }
  return created!.id;
}
const decide = (patchId: string, status: 'approved' | 'rejected' | 'deferred', deferUntil: Date | null = null) =>
  getTestDb().insert(patchApprovals).values({ partnerId, patchId, ringId: null, status, deferUntil });

const read = async (deviceId: string) => {
  const [row] = await getTestDb().select().from(devicePatchCompliance).where(eq(devicePatchCompliance.deviceId, deviceId));
  return row!;
};
/** Let the debounce pass, as time would. */
const settle = () => getTestDb().execute(sql`UPDATE device_patch_compliance SET dirty_at = dirty_at - interval '1 minute' WHERE dirty_at IS NOT NULL`);
const org = (orgId: string): DbAccessContext => ({ scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null });
const codeOf = async (work: Promise<unknown>) => {
  try { await work; return null; } catch (e) { return (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code; }
};

describe('tenancy', () => {
  const insert = (as: string, orgId: string, deviceId: string) => withDbAccessContext(org(as), () => db.execute(sql`
    INSERT INTO device_patch_compliance (device_id, org_id) VALUES (${deviceId}::uuid, ${orgId}::uuid)`));

  it('a row belongs to the organization of its device, and only that one sees it', async () => {
    expect(await codeOf(insert(orgA, orgB, b1))).toBe('42501');
    expect(await codeOf(insert(orgA, orgA, b1))).toBe('23503');
    await insert(orgA, orgA, a1);
    await insert(orgB, orgB, b1);
    await withDbAccessContext(org(orgA), async () => {
      expect((await db.select().from(devicePatchCompliance)).map((row) => row.deviceId)).toEqual([a1]);
      expect(await db.update(devicePatchCompliance).set({ osAwaiting: 9 }).where(eq(devicePatchCompliance.deviceId, b1)).returning()).toEqual([]);
      expect(await db.delete(devicePatchCompliance).where(eq(devicePatchCompliance.deviceId, b1)).returning()).toEqual([]);
    });
  });

  it('a row moves with its device and is marked, by a move of the device', async () => {
    await runPatchComplianceTick();
    const before = await read(a1);
    expect(before.dirtyAt).toBeNull();
    const site = await createSite({ orgId: orgB });
    await getTestDb().update(devices).set({ orgId: orgB, siteId: site!.id }).where(eq(devices.id, a1));
    const moved = await read(a1);
    expect(moved).toMatchObject({ orgId: orgB, dirtySeq: before.dirtySeq + 1 });
    expect(moved.dirtyAt).not.toBeNull();
  });

  it('and by a merge of its organization', async () => {
    await runPatchComplianceTick();
    vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0');
    await executeOrgMerge({ loserOrgId: orgA, survivorOrgId: orgB, partnerId, performedBy: client.env.user.id, performedByEmail: client.env.user.email });
    expect(await read(a2)).toMatchObject({ orgId: orgB, dirtyAt: expect.any(Date) });
  }, 60_000); // a merge walks every table

  it('goes away with its device', async () => {
    await runPatchComplianceTick();
    await getTestDb().delete(devices).where(eq(devices.id, a2));
    expect(await read(a2)).toBeUndefined();
  });

  it('a new install of the device starts from nothing', async () => {
    const ringId = await ring();
    await link(ringId);
    await patch([a1]);
    await runPatchComplianceTick();
    const before = await read(a1);
    expect(before).toMatchObject({ ringId, osExpected: 1 });
    await withSystemDbAccessContext(() => runInstallIncarnationBoundary({ deviceId: a1, expectedIncarnation: 1, actorUserId: client.env.user.id }));
    expect(await read(a1)).toMatchObject({
      ringId: null, osScannedAt: null, osCovered: false, osExpected: 0, osDueAt: null, evaluatedAt: null,
      exceptions: { os: {}, third_party: {} }, dirtySeq: before.dirtySeq + 1,
    });
  });
});

describe('what the worker computes', () => {
  it('counts what a job may install, what waits for a decision and the rest by reason, for each group', async () => {
    const ringId = await ring();
    await link(ringId);
    await patch([a1]); // released 10 days ago: past the hold of 7
    await patch([a1], { reportedReleaseDate: dateOf(daysAgo(30)) });
    await patch([a1], { reportedReleaseDate: dateOf(daysAgo(1)) });
    await patch([a1], { reportedSeverity: 'low' });
    await decide(await patch([a1]), 'rejected');
    await patch([a1], { status: 'missing' });
    await patch([a1], { status: 'installed' });
    await patch([a1], { supersededBy: await patch([]) });
    const started = daysAgo(9);
    await patch([a1], { source: 'third_party', pendingSince: started, createdAt: started });
    await patch([a1], { source: 'third_party', scope: 'user' });

    expect(await runPatchComplianceTick()).toEqual({ created: 3, evaluated: 3, failed: 0 });
    const row = await read(a1);
    expect(row).toMatchObject({
      orgId: orgA, ringId, osCovered: true, thirdPartyCovered: true,
      osExpected: 2, osAwaiting: 1, thirdPartyExpected: 1, thirdPartyAwaiting: 0,
      exceptions: { os: { held_by_deferral: 1, explicitly_declined: 1 }, third_party: { unsupported_user_scope: 1 } },
      osDueAt: plusDays(midnight(daysAgo(30)), 21), dirtyAt: null,
    });
    // The app has no release date: 7 + 14 days after the device first had it.
    expect(row.thirdPartyDueAt).toEqual(plusDays(started, 21));
    expect(row.evaluatedAt).not.toBeNull();
    // An update released yesterday leaves its hold in 6 days, so the daily pass comes first.
    expect(row.nextEvaluationAt!.getTime() - row.evaluatedAt!.getTime()).toBe(DAY);
    expect(await read(a2)).toMatchObject({ ringId, osExpected: 0, osDueAt: null, exceptions: { os: {}, third_party: {} } });
  });

  it('comes back when the first hold ends', async () => {
    await link(await ring());
    await patch([a1], { reportedReleaseDate: dateOf(daysAgo(7)) });
    const until = new Date(Date.now() + 3_600_000);
    await decide(await patch([a2]), 'deferred', until);
    await runPatchComplianceTick();
    expect(await read(a2)).toMatchObject({ exceptions: { os: { deferred_by_decision: 1 } }, nextEvaluationAt: until });
  });

  it('a device without a usable ring is not measured; one whose ring only waits for approval is', async () => {
    const manual = await ring({ autoApprove: {} });
    await link(manual, { orgId: orgA });
    await patch([a1, b1]);
    await runPatchComplianceTick();
    expect(await read(a1)).toMatchObject({ ringId: manual, osCovered: true, osAwaiting: 1 });
    // No policy reaches it.
    expect(await read(b1)).toMatchObject({ ringId: null, osCovered: false, osAwaiting: 0, exceptions: { os: {}, third_party: {} }, evaluatedAt: expect.any(Date) });

    await getTestDb().update(patchPolicies).set({ enabled: false }).where(eq(patchPolicies.id, manual));
    await getTestDb().update(devicePatchCompliance).set({ nextEvaluationAt: daysAgo(1) });
    await runPatchComplianceTick();
    expect(await read(a1)).toMatchObject({ ringId: null, osAwaiting: 0 });
  });

  it('a policy with a link but no ring is not measured either', async () => {
    await link(null);
    await decide(await patch([a1]), 'approved');
    await runPatchComplianceTick();
    expect(await read(a1)).toMatchObject({ ringId: null, osExpected: 0 });
  });

  it('says which groups the policy covers', async () => {
    await link(await ring(), { sources: ['os'] });
    await patch([a1], { source: 'third_party' });
    await runPatchComplianceTick();
    expect(await read(a1)).toMatchObject({
      osCovered: true, thirdPartyCovered: false, thirdPartyExpected: 0, exceptions: { third_party: { blocked_by_source: 1 } },
    });
  });

  it('an update that was installed and came back is not overdue at once', async () => {
    await link(await ring());
    const back = daysAgo(1);
    await patch([a1], { reportedReleaseDate: dateOf(daysAgo(300)), createdAt: daysAgo(200), pendingSince: back });
    await runPatchComplianceTick();
    expect((await read(a1)).osDueAt).toEqual(plusDays(back, 21));
  });

  it('agrees with the evaluator of one device, over a mixed fleet', async () => {
    const [wide, close] = [await ring({ excludeCategories: ['tools'] }), await ring({ autoApprove: { enabled: true, severities: ['critical', 'low'], deferralDays: 0, thirdPartyApps: false } })];
    await link(wide);
    await link(close, { orgId: orgB });
    const all = [a1, a2, b1];
    await patch(all);
    await patch(all, { reportedSeverity: 'low' });
    await patch(all, { reportedCategory: 'tools' });
    await patch(all, { reportedReleaseDate: dateOf(daysAgo(2)) });
    await patch(all, { source: 'third_party', createdAt: daysAgo(20), pendingSince: daysAgo(20) });
    await decide(await patch(all, { reportedSeverity: 'low' }), 'approved');
    await decide(await patch(all), 'rejected');
    const held = `Vendor${randomUUID().slice(0, 8)}.App`;
    await patch(all, { source: 'third_party', externalId: `winget:${held}`, availableVersion: '2.0', createdAt: daysAgo(20) });
    await getTestDb().insert(patchVersionHolds).values({ partnerId, source: 'winget', packageId: held, version: '2.0', origin: 'manual', reasonCode: 'manual', state: 'held' });
    const driver = await patch(all, { reportedCategory: 'driver', reportedUpdateType: 'driver', reportedUpdateOwner: 'dell' });
    vi.mocked(getVendorLaneDeliveries).mockImplementation(async (ids) => new Map(ids.map((id) => [
      id, id === a1 ? { lane: 'dell', classes: new Set(['driver' as const]) } : { lane: null, classes: new Set<never>() },
    ])));

    expect(await runPatchComplianceTick()).toMatchObject({ evaluated: 3, failed: 0 });
    for (const [deviceId, orgId] of [[a1, orgA], [a2, orgA], [b1, orgB]] as const) {
      const single = await withSystemDbAccessContext(async () => {
        const { config } = await resolveDevicePatchEvaluation(deviceId);
        return evaluatePatchInstallEligibility({ deviceId, orgId, config, excludeSuperseded: true });
      });
      const reasons: Record<string, number> = {};
      for (const { patchId, reason } of single.ineligible) {
        // The single evaluator asks the vendor lane by another reader, not answered for here.
        if (patchId !== driver) reasons[reason] = (reasons[reason] ?? 0) + 1;
      }
      const { awaiting_manual_approval: awaiting = 0, ...exceptions } = reasons;
      const row = await read(deviceId);
      const merged: Record<string, number> = {};
      for (const group of Object.values(row.exceptions)) for (const [reason, n] of Object.entries(group)) merged[reason] = (merged[reason] ?? 0) + n;
      expect(merged.managed_by_vendor_updates ?? 0, deviceId).toBe(deviceId === a1 ? 1 : 0);
      delete merged.managed_by_vendor_updates;
      expect(merged, deviceId).toEqual(exceptions);
      expect(row.osAwaiting + row.thirdPartyAwaiting, deviceId).toBe(awaiting);
      const eligible = single.eligible.filter((entry) => deviceId !== a1 || entry.patchId !== driver).length;
      expect(row.osExpected + row.thirdPartyExpected, deviceId).toBe(eligible);
      expect(row.ringId).toBe(deviceId === b1 ? close : wide);
    }
  });
});

describe('a deferral made by a person', () => {
  const approve = async (patchId: string) => {
    const res = await client.post(`/patches/${patchId}/approve`, {});
    expect(res.status, await res.clone().text()).toBe(200);
  };
  const deferred = async (patchId: string) => {
    const [row] = await getTestDb().select({ status: patchApprovals.status, until: patchApprovals.deferUntil })
      .from(patchApprovals).where(eq(patchApprovals.patchId, patchId));
    return row!;
  };

  it('gives the deadline from its end, also after an approval replaced it', async () => {
    await link(await ring());
    const old = { reportedReleaseDate: dateOf(daysAgo(100)) };
    const over = await patch([a1], old);
    const ended = daysAgo(2);
    await decide(over, 'deferred', ended);
    const early = await patch([a2], old);
    await decide(early, 'deferred', plusDays(new Date(), 30));
    await approve(early);
    const undated = await patch([b1], old);
    await decide(undated, 'deferred');
    await approve(undated);
    await approve(undated); // a second approval keeps it too

    for (const id of [early, undated]) {
      const { status, until } = await deferred(id);
      expect(status).toBe('approved');
      expect(Math.abs(until!.getTime() - Date.now())).toBeLessThan(60_000);
    }
    await runPatchComplianceTick();
    expect((await read(a1)).osDueAt).toEqual(plusDays(ended, 14));
    expect((await read(a2)).osDueAt).toEqual(plusDays((await deferred(early)).until!, 14));
    expect((await read(b1)).osDueAt).toEqual(plusDays((await deferred(undated)).until!, 14));

    await approve(over);
    expect((await deferred(over)).until).toEqual(ended);
  });

  it('leaves no date behind on an approval without one, or on a decline', async () => {
    const [plain, declined] = [await patch([a1]), await patch([a1])];
    await approve(plain);
    expect(await deferred(plain)).toEqual({ status: 'approved', until: null });
    await decide(declined, 'deferred', daysAgo(1));
    const res = await client.post(`/patches/${declined}/decline`, {});
    expect(res.status).toBe(200);
    expect(await deferred(declined)).toEqual({ status: 'rejected', until: null });
  });
});

describe('keeping it up to date', () => {
  const report = async (body: Record<string, unknown>, path = 'patches/pending') => {
    const [device] = await getTestDb().select().from(devices).where(eq(devices.id, a1));
    const agent = new Hono().use('*', async (c, next) => {
      c.set('agent', { deviceId: a1, orgId: orgA, agentId: device!.agentId, partnerId: null, role: 'agent' } as never);
      await next();
    }).route('/agents', patchesRoutes);
    const res = await agent.request(`/agents/${device!.agentId}/${path}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };

  it('takes the first scan dates from the last full scan and the newest check of each group', async () => {
    const [scan, check] = [daysAgo(3), daysAgo(1)];
    await getTestDb().update(devices).set({ lastPatchScanAt: scan });
    await patch([a1], { lastCheckedAt: check });
    await patch([a1], { source: 'third_party', lastCheckedAt: daysAgo(5), status: 'installed' });
    await patch([a2], { lastCheckedAt: daysAgo(6) });
    await runPatchComplianceTick();
    expect((await read(a1)).osScannedAt).toEqual(check);
    expect(Math.round((Date.now() - (await read(a1)).thirdPartyScannedAt!.getTime()) / DAY)).toBe(5);
    expect(await read(a2)).toMatchObject({ osScannedAt: scan, thirdPartyScannedAt: null });
  });

  it('gives no row to a device that is not managed', async () => {
    await getTestDb().update(devices).set({ isEphemeral: true }).where(eq(devices.id, a1));
    const pool = await getOrCreateUnassignedPoolOrg(partnerId);
    const parked = await getTestDb().transaction(async (tx) => {
      // Only an enrollment may place a device there.
      await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
      const [row] = await tx.insert(devices).values({
        orgId: pool.orgId, siteId: pool.siteId, agentId: randomUUID(), hostname: 'parked',
        osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0',
      }).returning({ id: devices.id });
      return row!;
    });
    expect(await runPatchComplianceTick()).toEqual({ created: 2, evaluated: 2, failed: 0 });
    expect([await read(a1), await read(parked.id)]).toEqual([undefined, undefined]);
  });

  it('a report marks its device alone, with the date of the groups it covered', async () => {
    await runPatchComplianceTick();
    const [before, other] = [await read(a1), await read(a2)];
    await report({ full: true, coveredSources: ['microsoft'], patches: [] });
    const after = await read(a1);
    expect(after).toMatchObject({ dirtySeq: before.dirtySeq + 1, dirtyAt: expect.any(Date), osScannedAt: expect.any(Date), thirdPartyScannedAt: null });
    expect(await read(a2)).toEqual(other);

    await report({ installed: [] }, 'patches/installed');
    expect(await read(a1)).toMatchObject({ dirtySeq: before.dirtySeq + 2, dirtyAt: after.dirtyAt, osScannedAt: after.osScannedAt });
    await report({ full: true, coveredSources: ['third_party'], patches: [] });
    expect(await read(a1)).toMatchObject({ osScannedAt: after.osScannedAt, thirdPartyScannedAt: expect.any(Date) });
  });

  it('judges a marked device after a short wait, and no other', async () => {
    await link(await ring());
    await runPatchComplianceTick();
    await report({ full: true, coveredSources: ['microsoft'], patches: [
      { name: 'Security Update', source: 'microsoft', externalId: `KB${randomUUID().slice(0, 8)}`, severity: 'critical', category: 'security', releaseDate: dateOf(daysAgo(10)) },
    ] });
    expect(await runPatchComplianceTick()).toEqual({ created: 0, evaluated: 0, failed: 0 });
    await settle();
    expect(await runPatchComplianceTick()).toEqual({ created: 0, evaluated: 1, failed: 0 });
    expect(await read(a1)).toMatchObject({ osExpected: 1, dirtyAt: null });
  });

  describe('when many devices wait', () => {
    const claim = async (limit: number) => [...(await withSystemDbAccessContext(() => claimDueDevices(limit))).keys()];
    /** Devices of `orgId` that wait since `minutes` ago, the first one the longest. */
    const waiting = async (orgId: string, count: number, minutes: number, column: 'dirty_at' | 'next_evaluation_at' = 'dirty_at') => {
      const site = await createSite({ orgId });
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const { id } = await createDevice({ orgId, siteId: site!.id });
        await getTestDb().execute(sql`INSERT INTO device_patch_compliance (device_id, org_id, ${sql.raw(column)})
          VALUES (${id}::uuid, ${orgId}::uuid, now() - make_interval(mins => ${minutes}, secs => ${-i}))`);
        ids.push(id);
      }
      return ids;
    };
    const orgOf = async (partner?: string) => (await createOrganization({ partnerId: partner ?? (await createPartner()).id })).id;

    it('a large change does not hold up another partner, nor another organization of the same one', async () => {
      const large = await waiting(orgA, 8, 60);
      const sameOrgPartner = await waiting(orgB, 2, 10);
      const other = await waiting(await orgOf(), 2, 5);
      // Partners take turns: 1st turn of each, then the 2nd. Within the first one, so do its organizations.
      expect((await claim(4)).sort()).toEqual([large[0]!, other[0]!, sameOrgPartner[0]!, other[1]!].sort());
      expect((await claim(3)).sort()).toEqual([large[1]!, sameOrgPartner[1]!, large[2]!].sort());
      // Nobody else waits, so the large one gets it all.
      expect((await claim(10)).sort()).toEqual(large.slice(3).sort());
    });

    it('many organizations do not give a partner more turns', async () => {
      const first = [...await waiting(orgA, 1, 60), ...await waiting(orgB, 1, 50), ...await waiting(await orgOf(partnerId), 1, 40)];
      const other = await waiting(await orgOf(), 3, 5);
      expect((await claim(4)).sort()).toEqual([first[0]!, first[1]!, other[0]!, other[1]!].sort());
    });

    it('a change comes before a device whose time has come, of whatever partner', async () => {
      const timed = await waiting(await orgOf(), 2, 600, 'next_evaluation_at');
      const changed = await waiting(orgA, 3, 5);
      expect((await claim(3)).sort()).toEqual([...changed].sort());
      expect((await claim(3)).sort()).toEqual([...timed].sort());
    });

    it('two workers at the same time each get a full batch, and no device twice', async () => {
      const all = await waiting(orgA, 12, 60);
      let second: string[] = [];
      const first = await withSystemDbAccessContext(async () => {
        const mine = [...(await claimDueDevices(5)).keys()];
        second = await runOutsideDbContext(() => claim(5));
        return mine;
      });
      expect([first.length, second.length]).toEqual([5, 5]);
      expect([...first, ...second].sort()).toEqual(all.slice(0, 10).sort());
    });

    it('nor when many of them go on until nothing is left', async () => {
      await waiting(orgA, 1, 60);
      await getTestDb().execute(sql`WITH many AS (
          INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
          SELECT org_id, site_id, gen_random_uuid()::text, 'many', os_type, os_version, architecture, agent_version
            FROM devices, generate_series(1, 600) WHERE id = ${a1}::uuid RETURNING id, org_id)
        INSERT INTO device_patch_compliance (device_id, org_id, dirty_at) SELECT id, org_id, now() - interval '1 hour' FROM many`);
      const worker = async () => {
        const mine: string[] = [];
        for (let batch = await claim(10); batch.length > 0; batch = await claim(10)) mine.push(...batch);
        return mine;
      };
      const taken = (await Promise.all(Array.from({ length: 6 }, worker))).flat();
      expect(taken).toHaveLength(601);
      expect(new Set(taken).size).toBe(601);
    }, 60_000);
  });

  it('does not lose a change that comes while the device is being judged', async () => {
    await link(await ring());
    await runPatchComplianceTick();
    await report({ full: true, coveredSources: ['microsoft'], patches: [] });
    await settle();
    const original = evaluate.evaluatePatchComplianceCohort;
    const claimed = await withSystemDbAccessContext(() => claimDueDevices(10));
    expect([...claimed.keys()]).toEqual([a1]);
    // Claimed: nobody else takes it.
    expect((await withSystemDbAccessContext(() => claimDueDevices(10))).size).toBe(0);
    const [cohort] = await withSystemDbAccessContext(() => evaluate.groupDevicesByPatchPolicy([a1]));
    const results = await withSystemDbAccessContext(() => original(cohort!));
    await report({ full: true, coveredSources: ['microsoft'], patches: [] });
    await withSystemDbAccessContext(() => storeComplianceResults(results, claimed, new Date()));
    expect((await read(a1)).dirtyAt!.getTime()).toBeLessThanOrEqual(Date.now());
    await settle();
    expect(await runPatchComplianceTick()).toMatchObject({ evaluated: 1 });
    expect((await read(a1)).dirtyAt).toBeNull();
  });

  describe('a slow worker that claimed a device before another one', () => {
    /** Claims the device and judges it, as a worker does before it stores the result. */
    const claimAndJudge = async () => {
      await settle();
      const claimed = await withSystemDbAccessContext(() => claimDueDevices(10));
      expect([...claimed.keys()]).toEqual([a1]);
      const [cohort] = await withSystemDbAccessContext(() => evaluate.groupDevicesByPatchPolicy([a1]));
      const now = new Date();
      const results = await withSystemDbAccessContext(() => evaluate.evaluatePatchComplianceCohort(cohort!, now));
      return () => withSystemDbAccessContext(() => storeComplianceResults(results, claimed, now));
    };
    beforeEach(async () => {
      await link(await ring());
      await runPatchComplianceTick();
      await report({ full: true, coveredSources: ['microsoft'], patches: [] });
    });

    it('does not put its old result over the newer one', async () => {
      const storeOld = await claimAndJudge();
      await patch([a1]);
      await report({ installed: [] }, 'patches/installed');
      const storeNew = await claimAndJudge();
      await storeNew();
      const stored = await read(a1);
      expect(stored).toMatchObject({ osExpected: 1, dirtyAt: null });
      await storeOld();
      expect(await read(a1)).toEqual(stored);
    });

    it('nor over the reset of a new install', async () => {
      const storeOld = await claimAndJudge();
      await withSystemDbAccessContext(() => runInstallIncarnationBoundary({ deviceId: a1, expectedIncarnation: 1, actorUserId: client.env.user.id }));
      const reset = await read(a1);
      expect(reset.evaluatedAt).toBeNull();
      await storeOld();
      expect(await read(a1)).toEqual(reset);
    });
  });

  it('a result that cannot be stored does not stop the ones beside it', async () => {
    await link(await ring());
    const a3 = (await createDevice({ orgId: orgA, siteId: client.env.site.id })).id;
    const bad = [a1, a2, a3].sort()[1]!;
    const original = evaluate.evaluatePatchComplianceCohort;
    vi.spyOn(evaluate, 'evaluatePatchComplianceCohort').mockImplementation(async (...args) =>
      (await original(...args)).map((result) => (
        // A year that Postgres does not take.
        result.deviceId === bad ? { ...result, os: { ...result.os, expected: 1, dueAt: new Date(Date.UTC(10_000, 0, 1)) } } : result
      )));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await runPatchComplianceTick()).toEqual({ created: 4, evaluated: 3, failed: 1 });
    for (const id of [a1, a2, a3, b1]) {
      if (id !== bad) expect(await read(id)).toMatchObject({ evaluatedAt: expect.any(Date), dirtyAt: null });
    }
    const failed = await read(bad);
    expect(failed.evaluatedAt).toBeNull();
    expect(failed.dirtyAt!.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
  });

  it('an update with a release date of 9999-12-31 is due from when the device had it', async () => {
    await link(await ring());
    const since = daysAgo(2);
    await decide(await patch([a1], { reportedReleaseDate: '9999-12-31', pendingSince: since }), 'approved');
    expect(await runPatchComplianceTick()).toMatchObject({ evaluated: 3, failed: 0 });
    expect(await read(a1)).toMatchObject({ osExpected: 1, osDueAt: plusDays(since, 21) });
  });

  it('a failure to find the policies ends that batch only', async () => {
    vi.spyOn(evaluate, 'groupDevicesByPatchPolicy').mockRejectedValueOnce(new Error('unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await runPatchComplianceTick()).toEqual({ created: 3, evaluated: 0, failed: 3 });
    expect((await read(a1)).dirtyAt!.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
  });

  it('judges every device again after a day', async () => {
    await runPatchComplianceTick();
    expect(await runPatchComplianceTick()).toMatchObject({ evaluated: 0 });
    await getTestDb().update(devicePatchCompliance).set({ nextEvaluationAt: daysAgo(0) }).where(eq(devicePatchCompliance.deviceId, a2));
    expect(await runPatchComplianceTick()).toMatchObject({ evaluated: 1 });
  });

  it('a policy that cannot be judged does not stop the others, and is tried again later', async () => {
    const [bad, good] = [await ring(), await ring()];
    await link(bad, { orgId: orgA });
    await link(good, { orgId: orgB });
    await patch([a1], { reportedUpdateType: 'driver', reportedUpdateOwner: 'dell', reportedCategory: 'driver' });
    vi.mocked(getVendorLaneDeliveries).mockRejectedValueOnce(new Error('unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await runPatchComplianceTick()).toEqual({ created: 3, evaluated: 1, failed: 2 });
    expect(await read(b1)).toMatchObject({ ringId: good, dirtyAt: null });
    const failed = await read(a1);
    expect(failed.evaluatedAt).toBeNull();
    expect(failed.dirtyAt!.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
    expect(await runPatchComplianceTick()).toMatchObject({ evaluated: 0 });
    await getTestDb().update(devicePatchCompliance).set({ dirtyAt: daysAgo(0.01) }).where(eq(devicePatchCompliance.orgId, orgA));
    expect(await runPatchComplianceTick()).toMatchObject({ evaluated: 2, failed: 0 });
  });

  it('reports and results for the same devices at the same time do not deadlock', async () => {
    await link(await ring());
    await runPatchComplianceTick();
    const rounds = Array.from({ length: 8 }, async () => {
      await report({ full: true, coveredSources: ['microsoft'], patches: [] });
      await settle();
      await runPatchComplianceTick();
    });
    await expect(Promise.all(rounds)).resolves.toBeDefined();
    await settle();
    await runPatchComplianceTick();
    expect((await read(a1)).dirtyAt).toBeNull();
  });
});
