/**
 * A deferred patch waits, and what an update ring's patch list says, on real Postgres:
 *   - a deferral keeps a patch out of the ring's own approval until its date, with no job
 *     that rewrites the row, and without a date until somebody decides;
 *   - the compliance numbers read a standing approval the same way;
 *   - the ring list names the patches the ring approves by itself, and follows the
 *     organization chosen in the header;
 *   - the bulk install says beforehand which patches a version hold keeps out.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { withDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyPatchSettings,
  configurationPolicies,
  devicePatches,
  patchApprovals,
  patches,
  patchPolicies,
  patchVersionHolds,
} from '../../db/schema';
import { evaluatePatchInstallEligibility, resolveDevicePatchEvaluation } from '../../services/patchEligibility';
import { loadPatchEvidence } from '../../services/aiAgents/patchEvidence';
import { approvalStandsSql, resolveLatestManualDecisions, selectManualDecisionRows } from '../../services/patchManualDecisions';
import { createDevice, createIntegrationTestClient, createOrganization, createSite, type IntegrationTestClient } from './db-utils';
import { buildUserApp, postWithMfa } from './patchPerTenantFixtures';

const app = buildUserApp();
let client: IntegrationTestClient;
let partnerId: string;
let orgA: string;
let orgB: string;
let deviceA: string;
let deviceA2: string;
let deviceB: string;

beforeEach(async () => {
  client = await createIntegrationTestClient(app, { scope: 'partner' });
  partnerId = client.env.partner.id;
  orgA = client.env.organization.id;
  orgB = (await createOrganization({ partnerId })).id;
  const siteB = await createSite({ orgId: orgB });
  deviceA = (await createDevice({ orgId: orgA, siteId: client.env.site.id })).id;
  deviceA2 = (await createDevice({ orgId: orgA, siteId: client.env.site.id })).id;
  deviceB = (await createDevice({ orgId: orgB, siteId: siteB!.id })).id;
});

/** A ring that approves critical patches at once, linked for every device of the partner. */
async function ring(values: Partial<typeof patchPolicies.$inferInsert> = {}): Promise<string> {
  const db = getTestDb();
  const [row] = await db.insert(patchPolicies).values({
    partnerId, kind: 'ring', name: `ring-${randomUUID().slice(0, 8)}`, enabled: true, deferralDays: 0,
    autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0, thirdPartyApps: true },
    ...values,
  }).returning({ id: patchPolicies.id });
  const [policy] = await db.insert(configurationPolicies)
    .values({ partnerId, orgId: null, name: `policy-${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  const [feature] = await db.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: row!.id })
    .returning({ id: configPolicyFeatureLinks.id });
  await db.insert(configPolicyPatchSettings).values({
    featureLinkId: feature!.id, sources: ['os', 'third_party'], scheduleFrequency: 'daily', scheduleTime: '02:00', rebootPolicy: 'never',
  });
  await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'partner', targetId: partnerId });
  return row!.id;
}

// The shared catalog outlives a test and a run: package ids of this run only.
const VENDOR = `Vendor${randomUUID().slice(0, 8)}`;

async function patch(deviceIds: string[], opts: {
  severity?: 'critical' | 'low'; releaseDate?: string; status?: 'pending' | 'installed'; packageId?: string; version?: string;
} = {}): Promise<string> {
  const db = getTestDb();
  const [row] = await db.insert(patches).values({
    source: opts.packageId ? 'third_party' : 'microsoft',
    externalId: opts.packageId ? `winget:${opts.packageId}` : `KB${randomUUID().slice(0, 8)}`,
    title: 'Update',
  }).returning({ id: patches.id });
  for (const deviceId of deviceIds) {
    await db.insert(devicePatches).values({
      deviceId,
      orgId: deviceId === deviceB ? orgB : orgA,
      patchId: row!.id,
      status: opts.status ?? 'pending',
      availableVersion: opts.version ?? null,
      reportedTitle: opts.packageId ?? 'Security Update',
      // An agent reports neither a severity nor a release date for an installed patch.
      ...(opts.status === 'installed' ? {} : {
        reportedSeverity: opts.severity ?? 'critical',
        reportedReleaseDate: opts.releaseDate ?? '2020-01-01',
      }),
      reportedCategory: opts.packageId ? 'application' : 'security',
      lastCheckedAt: new Date(),
    });
  }
  return row!.id;
}

type Decision = 'approved' | 'rejected' | 'deferred';
async function decide(patchId: string, status: Decision, opts: { ringId?: string; deferUntil?: Date; ago?: number } = {}) {
  await getTestDb().execute(sql`DELETE FROM patch_approvals
    WHERE partner_id = ${partnerId} AND patch_id = ${patchId} AND ring_id IS NOT DISTINCT FROM ${opts.ringId ?? null}::uuid`);
  await getTestDb().insert(patchApprovals).values({
    partnerId, patchId, ringId: opts.ringId ?? null, status, deferUntil: opts.deferUntil ?? null,
    updatedAt: new Date(Date.now() - (opts.ago ?? 0) * 60_000),
  });
}
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);

/** What a patch job would do with the patch on the device, now. */
async function judged(deviceId: string, patchId: string) {
  return withDbAccessContext(
    { scope: 'partner', orgId: null, accessibleOrgIds: [orgA, orgB], accessiblePartnerIds: [partnerId], userId: null },
    async () => {
      const { config } = await resolveDevicePatchEvaluation(deviceId);
      const verdict = await evaluatePatchInstallEligibility({ deviceId, orgId: orgA, config, patchIds: [patchId] });
      return verdict.eligible.length > 0 ? 'installs' : verdict.ineligible[0]!;
    },
  );
}

type RingRow = { id: string; approvalStatus: string; approvedByRing: boolean; deferUntil: string | null; outstandingDeviceCount: number };
async function list(path: string): Promise<Map<string, RingRow>> {
  const res = await client.get(path);
  expect(res.status).toBe(200);
  return new Map(((await res.json()) as { data: RingRow[] }).data.map((row) => [row.id, row]));
}

describe('a deferred patch waits until its date', () => {
  it('is not installed by the ring before the date, and is after it, from the same row', async () => {
    const ringId = await ring();
    const [waiting, over, undated, elsewhere] = [await patch([deviceA]), await patch([deviceA]), await patch([deviceA]), await patch([deviceA])];
    const until = inDays(3);
    await decide(waiting, 'deferred', { deferUntil: until });
    await decide(over, 'deferred', { deferUntil: inDays(-1) });
    await decide(undated, 'deferred', { ringId });
    await decide(elsewhere, 'deferred', { ringId: await ring({ enabled: false }), deferUntil: until });

    expect(await judged(deviceA, waiting)).toMatchObject({ reason: 'deferred_by_decision', holdUntil: until.toISOString() });
    expect(await judged(deviceA, over)).toBe('installs');
    expect(await judged(deviceA, undated)).toMatchObject({ reason: 'deferred_by_decision', holdUntil: null });
    // Another ring's deferral is not this ring's.
    expect(await judged(deviceA, elsewhere)).toBe('installs');
  });

  it('the lists say it, with the date', async () => {
    const ringId = await ring();
    const [waiting, over, undated] = [await patch([deviceA]), await patch([deviceA]), await patch([deviceA])];
    const until = inDays(3);
    await decide(waiting, 'deferred', { deferUntil: until });
    await decide(over, 'deferred', { deferUntil: inDays(-1) });
    await decide(undated, 'deferred');

    for (const path of ['/patches', `/update-rings/${ringId}/patches`]) {
      const rows = await list(path);
      expect(rows.get(waiting), path).toMatchObject({ approvalStatus: 'deferred', deferUntil: until.toISOString() });
      expect(rows.get(undated), path).toMatchObject({ approvalStatus: 'deferred', deferUntil: null });
      expect(rows.get(over), path).toMatchObject({ approvalStatus: 'pending', deferUntil: null });
    }
  });

  it('the compliance numbers count an approval deferred since as not approved, until the date', async () => {
    const ringId = await ring();
    const [approved, deferredSince, deferralOver] = [await patch([deviceA]), await patch([deviceA]), await patch([deviceA])];
    for (const id of [approved, deferredSince, deferralOver]) await decide(id, 'approved', { ago: 60 });
    await decide(deferredSince, 'deferred', { ringId, deferUntil: inDays(3) });
    await decide(deferralOver, 'deferred', { ringId, deferUntil: inDays(-1) });

    const res = await client.get(`/update-rings/${ringId}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { approvalSummary: Record<string, number> }).approvalSummary).toMatchObject({ approved: 2, deferred: 1 });
  });

  it('the compliance page and the AI evidence count it the same way', async () => {
    const ringId = await ring();
    const ids = [await patch([deviceA]), await patch([deviceA]), await patch([deviceA])] as const;
    const approvedCount = async (query: string) => {
      const res = await client.get(`/patches/compliance?${query}`);
      expect(res.status).toBe(200);
      const { devicesNeedingPatches } = ((await res.json()) as { data: { devicesNeedingPatches: Array<{ id: string; approvedMissing: number }> } }).data;
      return devicesNeedingPatches.find((d) => d.id === deviceA)?.approvedMissing;
    };

    const withoutApproval = async () => {
      const evidence = await withDbAccessContext(
        { scope: 'organization', orgId: orgA, accessibleOrgIds: [orgA], accessiblePartnerIds: [partnerId], userId: null },
        () => loadPatchEvidence(orgA, partnerId),
      );
      return evidence.sections.ringPosture.rows.find((row) => row.fields.ringId === ringId)!.fields.withoutApprovalRow;
    };
    const numbers = async () => [await approvedCount(`orgId=${orgA}`), await approvedCount(`ringId=${ringId}`), await withoutApproval()];

    for (const id of ids) await decide(id, 'approved', { ringId, ago: 60 });
    expect(await numbers()).toEqual([3, 3, 0]);
    // For all rings, after the ring's approval: one still runs, one is over.
    await decide(ids[1], 'deferred', { deferUntil: inDays(3) });
    await decide(ids[2], 'deferred', { deferUntil: inDays(-1) });
    expect(await numbers()).toEqual([2, 2, 1]);
    // A decline for all rings ends the ring's older approval too.
    await decide(ids[0], 'rejected');
    expect(await numbers()).toEqual([1, 1, 2]);
  });

  it("a ring's decline ends an older approval for all rings, and a newer approval there ends the decline", async () => {
    const ringId = await ring();
    const id = await patch([deviceA]);
    const approvedCounts = async () => Promise.all([`orgId=${orgA}`, `ringId=${ringId}`].map(async (query) => {
      const { data } = (await (await client.get(`/patches/compliance?${query}`)).json()) as { data: { devicesNeedingPatches: Array<{ id: string; approvedMissing: number }> } };
      return data.devicesNeedingPatches.find((d) => d.id === deviceA)?.approvedMissing ?? 0;
    }));
    await decide(id, 'approved', { ago: 60 });
    expect(await approvedCounts()).toEqual([1, 0]); // the ring's page lists the ring's own approvals
    await decide(id, 'rejected', { ringId, ago: 30 });
    expect(await approvedCounts()).toEqual([0, 0]);
    await decide(id, 'approved', { ringId });
    expect(await approvedCounts()).toEqual([1, 1]);
  });

  it("one ring's deferral does not hide the approval for all rings from the list of all rings", async () => {
    const ringId = await ring();
    const id = await patch([deviceA]);
    await decide(id, 'approved', { ago: 60 });
    await decide(id, 'deferred', { ringId, deferUntil: inDays(3) });
    expect((await list('/patches')).get(id)!.approvalStatus).toBe('approved');
    expect((await list(`/update-rings/${ringId}/patches`)).get(id)!.approvalStatus).toBe('deferred');
  });
});

describe('the rule in SQL and the rule in code', () => {
  it('decide the same for every pair of a ring\'s decision and one for all rings, in any order', async () => {
    const [ringId, otherRing] = [await ring({ enabled: false }), await ring({ enabled: false })];
    const now = Date.now();
    // Each kind of row, written before, together with, and after the others.
    const kinds: Array<{ status: Decision | 'pending'; deferUntil?: Date | null }> = [
      { status: 'approved' }, { status: 'rejected' }, { status: 'pending' },
      { status: 'deferred', deferUntil: null },
      { status: 'deferred', deferUntil: new Date(now + 3_600_000) },
      { status: 'deferred', deferUntil: new Date(now - 3_600_000) },
    ];
    const rows = [null, ...kinds.flatMap((kind) => [30, 20, 10].map((ago) => ({ ...kind, updatedAt: new Date(now - ago * 60_000) })))];
    const other = [null, { status: 'approved' as const, updatedAt: new Date(now) }, { status: 'rejected' as const, updatedAt: new Date(now) }, { status: 'deferred' as const, deferUntil: null, updatedAt: new Date(now) }];
    const histories = rows.flatMap((own) => rows.flatMap((all) => other.map((foreign) => ({ own, all, foreign }))));

    const db = getTestDb();
    const patchIds = (await db.insert(patches).values(histories.map(() => ({
      source: 'microsoft' as const, externalId: `KB${randomUUID()}`, title: 'Update',
    }))).returning({ id: patches.id })).map((row) => row.id);
    await db.insert(patchApprovals).values(histories.flatMap(({ own, all, foreign }, i) => [
      ...(own ? [{ ...own, ringId }] : []), ...(all ? [{ ...all, ringId: null }] : []), ...(foreign ? [{ ...foreign, ringId: otherRing }] : []),
    ].map((row) => ({ ...row, partnerId, patchId: patchIds[i]! }))));

    const say = (approved: ReadonlySet<string>) => histories.map((history, i) => ({ history, approved: approved.has(patchIds[i]!) }));
    for (const scope of [ringId, null, 'any'] as const) {
      const stands = approvalStandsSql(
        { partnerId: sql`pa.partner_id`, patchId: sql`pa.patch_id`, updatedAt: sql`pa.updated_at` },
        scope && scope !== 'any' ? sql`${scope}::uuid` : scope as null | 'any',
      );
      const inSql = await db.execute(sql`SELECT DISTINCT pa.patch_id FROM patch_approvals pa
        WHERE pa.partner_id = ${partnerId} AND pa.status = 'approved'
          ${scope === 'any' ? sql`` : sql`AND (pa.ring_id IS NULL ${scope ? sql`OR pa.ring_id = ${scope}` : sql``})`} AND ${stands}`) as unknown as Array<{ patch_id: string }>;
      const inCode = await withDbAccessContext(
        { scope: 'partner', orgId: null, accessibleOrgIds: [orgA, orgB], accessiblePartnerIds: [partnerId], userId: null },
        async () => resolveLatestManualDecisions(await selectManualDecisionRows(partnerId, patchIds), scope === 'any' ? 'any' : { ringId: scope }),
      );
      expect(inCode.approved.size).toBeGreaterThan(0);
      // Without a ring the code leaves deferrals to its callers (a technician's install); the counts follow the one for all rings.
      const compared = ({ history }: ReturnType<typeof say>[number]) => scope !== 'any' || history.all?.status !== 'deferred';
      expect(say(new Set(inSql.map((row) => row.patch_id))).filter(compared)).toEqual(say(inCode.approved).filter(compared));
    }
  });
});

describe('the patch list of a ring', () => {
  it('says which undecided patches the ring approves by itself', async () => {
    const ringId = await ring({ deferralDays: 7, autoApprove: { enabled: true, severities: ['critical'], deferralDays: 7 } });
    const today = new Date().toISOString().slice(0, 10);
    const byRing = await patch([deviceA, deviceB]);
    const installed = await patch([deviceA], { status: 'installed' });
    // Waiting on one device, and on another since before the ring: that device does not wait for it.
    const shipped = await patch([deviceA, deviceA2]);
    await getTestDb().update(devicePatches).set({ status: 'installed', reportedSeverity: null, reportedReleaseDate: null })
      .where(sql`${devicePatches.patchId} = ${shipped} AND ${devicePatches.deviceId} = ${deviceA2}`);
    const window = await patch([deviceA], { releaseDate: today });
    const manualOnly = await patch([deviceA], { severity: 'low' });
    const decided = await patch([deviceA]);
    await decide(decided, 'approved');

    const rows = await list(`/update-rings/${ringId}/patches`);
    expect([...rows.values()].filter((row) => row.approvedByRing).map((row) => row.id).sort()).toEqual([byRing, shipped].sort());
    expect(rows.get(installed)!.approvalStatus).toBe('pending');
    for (const id of [byRing, window, manualOnly]) expect(rows.get(id)!.approvalStatus).toBe('pending');
    expect(rows.get(decided)!.approvalStatus).toBe('approved');
  });

  it('leaves a patch pending when one of the ring\'s devices still waits for it, or its version is held', async () => {
    const ringId = await ring();
    const mixed = await patch([deviceA, deviceA2]);
    await getTestDb().update(devicePatches).set({ reportedSeverity: 'low' })
      .where(sql`${devicePatches.patchId} = ${mixed} AND ${devicePatches.deviceId} = ${deviceA2}`);
    const free = await patch([deviceA], { packageId: `${VENDOR}.Free`, version: '2.0' });
    const held = await patch([deviceA], { packageId: `${VENDOR}.Held`, version: '2.0' });
    await getTestDb().insert(patchVersionHolds).values({
      partnerId, source: 'winget', packageId: `${VENDOR}.Held`, version: '2.0', origin: 'manual', reasonCode: 'manual', state: 'held',
    });

    const rows = await list(`/update-rings/${ringId}/patches`);
    expect(rows.get(free)!.approvedByRing).toBe(true);
    expect(rows.get(mixed)!.approvedByRing).toBe(false);
    expect(rows.get(held)!.approvedByRing).toBe(false);
  });

  it('follows the organization in the header, with the same rows and device counts as All rings', async () => {
    const ringId = await ring();
    const [both, onlyB] = [await patch([deviceA, deviceA2, deviceB]), await patch([deviceB])];

    const everywhere = await list(`/update-rings/${ringId}/patches`);
    expect(everywhere.get(both)!.outstandingDeviceCount).toBe(3);
    expect(everywhere.has(onlyB)).toBe(true);

    const all = await list(`/patches?orgId=${orgA}`);
    const ofRing = await list(`/update-rings/${ringId}/patches?orgId=${orgA}`);
    expect([...ofRing.keys()].sort()).toEqual([...all.keys()].sort());
    expect(ofRing.has(onlyB)).toBe(false);
    expect(ofRing.get(both)!.outstandingDeviceCount).toBe(2);
    expect(all.get(both)!.outstandingDeviceCount).toBe(2);

    const foreign = await client.get(`/update-rings/${ringId}/patches?orgId=${randomUUID()}`);
    expect(foreign.status).toBe(403);
  });
});

describe('POST /patches/install/preview', () => {
  async function preview(deviceIds: string[]) {
    const res = await client.post('/patches/install/preview', { deviceIds });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { heldTotal: number; held: Array<Record<string, unknown>>; deferredTotal: number; deferred: Array<Record<string, unknown>> } }).data;
  }
  const hold = (packageId: string, version: string, origin: 'manual' | 'auto' = 'manual') => getTestDb().insert(patchVersionHolds).values({
    partnerId, source: 'winget', packageId, version, origin, reasonCode: origin === 'auto' ? 'removes_app' : 'manual', state: 'held',
    expiresAt: origin === 'auto' ? inDays(7) : null,
  });

  it('names up to five held versions and says how many there are', async () => {
    await ring();
    for (let i = 0; i < 6; i++) {
      const id = await patch(i === 0 ? [deviceA, deviceB] : [deviceA], { packageId: `${VENDOR}.App${i}`, version: '2.0' });
      await decide(id, 'approved');
      await hold(`${VENDOR}.App${i}`, '2.0');
    }
    // Neither held nor left out: another version of the package is held.
    await decide(await patch([deviceA], { packageId: `${VENDOR}.Other`, version: '3.0' }), 'approved');
    await hold(`${VENDOR}.Other`, '2.0');
    // Held, but nobody approved it: the install does not take it anyway.
    await patch([deviceA], { packageId: `${VENDOR}.Unapproved`, version: '2.0' });
    await hold(`${VENDOR}.Unapproved`, '2.0');

    const data = await preview([deviceA, deviceB]);
    expect(data.heldTotal).toBe(6);
    expect(data.held).toHaveLength(5);
    expect(data.held[0]).toMatchObject({ title: `${VENDOR}.App0`, version: '2.0', deviceCount: 2 });
  });

  it('names the approved patches that a deferral keeps out on the devices\' own ring, and says how many there are', async () => {
    const [ringId, other] = [await ring(), await ring({ enabled: false })];
    // Approved in another ring, which is enough for a technician's install, and deferred for all rings.
    for (let i = 0; i < 6; i++) {
      const id = await patch(i === 0 ? [deviceA, deviceB] : [deviceA]);
      await decide(id, 'approved', { ringId: other, ago: 60 });
      await decide(id, 'deferred', { deferUntil: inDays(3) });
    }
    const undated = await patch([deviceA, deviceA2, deviceB]);
    await decide(undated, 'approved', { ago: 60 });
    await decide(undated, 'deferred', { ringId });
    // Not left out: the date has come, the deferral is another ring's, or it was approved since.
    const [over, elsewhere, approvedSince] = [await patch([deviceA]), await patch([deviceA]), await patch([deviceA])];
    await decide(over, 'approved', { ago: 60 });
    await decide(over, 'deferred', { ringId, deferUntil: inDays(-1) });
    await decide(elsewhere, 'approved', { ago: 60 });
    await decide(elsewhere, 'deferred', { ringId: other });
    await decide(approvedSince, 'deferred', { ago: 60 });
    await decide(approvedSince, 'approved', { ringId });

    const data = await preview([deviceA, deviceA2, deviceB]);
    expect(data.deferredTotal).toBe(7);
    expect(data.deferred).toHaveLength(5);
    expect(data.deferred[0]).toEqual({ patchId: undated, title: 'Security Update', deviceCount: 3 });
    expect(data.deferred.map((row) => row.deviceCount)).toEqual([3, 2, 1, 1, 1]);
    expect(data.heldTotal).toBe(0);
  });

  it.each([[true, 1], [false, 0]])('an automatic hold counts only where the ring follows it (%s)', async (holdFailingVersions, expected) => {
    await ring({ holdFailingVersions });
    // The shared catalog outlives a test: a package of its own per case.
    const packageId = `${VENDOR}.Auto${holdFailingVersions}`;
    await decide(await patch([deviceA], { packageId, version: '2.0' }), 'approved');
    await hold(packageId, '2.0', 'auto');
    expect((await preview([deviceA])).heldTotal).toBe(expected);
  });
});

describe("Install on a device's Patches tab (#15180)", () => {
  const install = (patchId: string, deviceId = deviceA) =>
    postWithMfa(app, { client } as Parameters<typeof postWithMfa>[1], `/devices/${deviceId}/patches/install`, { patchIds: [patchId] });

  it('takes what the ring of the device approves now, and nothing the ring keeps out', async () => {
    await ring();
    const [auto, low, declined, deferred] = [await patch([deviceA]), await patch([deviceA], { severity: 'low' }), await patch([deviceA]), await patch([deviceA])];
    await decide(declined, 'rejected');
    await decide(deferred, 'deferred', { deferUntil: inDays(3) });

    expect((await install(auto)).status).toBe(200);
    for (const patchId of [low, declined, deferred]) {
      const res = await install(patchId);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ unapprovedPatchIds: [patchId] });
    }
  });

  it('waits for the deferral window of the ring, and a device without a ring needs an approval by hand', async () => {
    const patchId = await patch([deviceA]);
    expect((await install(patchId)).status).toBe(409);
    await ring({ autoApprove: { enabled: true, severities: ['critical'], deferralDays: 14 } });
    const fresh = await patch([deviceA], { releaseDate: new Date().toISOString().slice(0, 10) });
    expect((await install(fresh)).status).toBe(409);
    expect((await install(patchId)).status).toBe(200);
  });
});
