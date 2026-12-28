/**
 * Patches an update ring holds forever (#13079), on real Postgres.
 *
 * A Windows Update or Apple patch with no release date cannot start a deferral
 * window, so the evaluator holds it with no end date. These tests pin the count
 * of those patches: which rows the SQL admits, that every other gate of the
 * evaluator still decides, whose devices are counted, and (the parity test)
 * that the fleet-wide count equals what the per-device evaluator answers.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import { withDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyPatchSettings,
  configurationPolicies,
  devicePatches,
  organizationUsers,
  partnerUsers,
  patchApprovals,
  patches,
  patchPolicies,
} from '../../db/schema';
import { evaluatePatchInstallEligibility, resolveDevicePatchEvaluation } from '../../services/patchEligibility';
import { loadRingHeldIndefinitely } from '../../services/ringHeldIndefinitely';
import { resolveRingDevicesByPolicy } from '../../routes/updateRingsHelpers';
import { resolveOutstandingDeviceScope } from '../../services/patchOutstandingDevices';
import { clearPermissionCache } from '../../services/permissions';
import { createDevice, createIntegrationTestClient, createOrganization, createSite, type IntegrationTestClient } from './db-utils';
import { buildUserApp } from './patchPerTenantFixtures';
import { getVendorLaneDeliveries } from '../../services/oemUpdates/laneDelivery';

// The real reader unless a test answers for it: arming a real lane is
// oemLaneDelivery.integration.test.ts's subject.
vi.mock('../../services/oemUpdates/laneDelivery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/oemUpdates/laneDelivery')>();
  return { ...actual, getVendorLaneDeliveries: vi.fn(actual.getVendorLaneDeliveries) };
});

type Severity = 'critical' | 'important' | 'moderate' | 'low' | 'unknown';
type Source = 'microsoft' | 'apple' | 'linux' | 'third_party';
type AutoApprove = { enabled: boolean; severities: Severity[]; deferralDays: number; thirdPartyApps?: boolean };

const WEEK_HOLD: AutoApprove = { enabled: true, severities: ['critical'], deferralDays: 7 };

const app = buildUserApp();
let client: IntegrationTestClient;
let partnerId: string;
let orgA: string;
let orgB: string;
let deviceA1: string;
let deviceA2: string;
let deviceB1: string;

beforeEach(async () => {
  client = await createIntegrationTestClient(app, { scope: 'partner' });
  partnerId = client.env.partner.id;
  orgA = client.env.organization.id;
  orgB = (await createOrganization({ partnerId })).id;
  const siteB = await createSite({ orgId: orgB });
  deviceA1 = (await createDevice({ orgId: orgA, siteId: client.env.site.id })).id;
  deviceA2 = (await createDevice({ orgId: orgA, siteId: client.env.site.id })).id;
  deviceB1 = (await createDevice({ orgId: orgB, siteId: siteB!.id })).id;
});

async function ring(values: Partial<typeof patchPolicies.$inferInsert> = {}, owner = partnerId): Promise<string> {
  const [row] = await getTestDb().insert(patchPolicies).values({
    partnerId: owner,
    kind: 'ring',
    name: `ring-${randomUUID().slice(0, 8)}`,
    enabled: true,
    deferralDays: 7,
    autoApprove: WEEK_HOLD,
    ...values,
  }).returning({ id: patchPolicies.id });
  return row!.id;
}

/** A partner-wide policy that links the ring, assigned to the partner or to one organization. */
async function link(ringId: string, opts: { sources?: string[]; orgId?: string } = {}): Promise<void> {
  const db = getTestDb();
  const [policy] = await db.insert(configurationPolicies)
    .values({ partnerId, orgId: null, name: `policy-${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  const [feature] = await db.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: ringId })
    .returning({ id: configPolicyFeatureLinks.id });
  await db.insert(configPolicyPatchSettings).values({
    featureLinkId: feature!.id,
    sources: opts.sources ?? ['os'],
    scheduleFrequency: 'daily',
    scheduleTime: '02:00',
    rebootPolicy: 'never',
  });
  await db.insert(configPolicyAssignments).values({
    configPolicyId: policy!.id,
    level: opts.orgId ? 'organization' : 'partner',
    targetId: opts.orgId ?? partnerId,
  });
}

async function patch(
  deviceIds: string[],
  opts: {
    source?: Source;
    severity?: Severity;
    category?: string;
    releaseDate?: string | null;
    status?: 'pending' | 'installed' | 'missing';
  } = {},
): Promise<string> {
  const db = getTestDb();
  const source = opts.source ?? 'apple';
  const [row] = await db.insert(patches).values({
    source,
    externalId: `${source}:${randomUUID()}`,
    title: 'Security Update',
  }).returning({ id: patches.id });
  for (const deviceId of deviceIds) {
    await db.insert(devicePatches).values({
      deviceId,
      orgId: deviceId === deviceB1 ? orgB : orgA,
      patchId: row!.id,
      status: opts.status ?? 'pending',
      reportedTitle: 'Security Update',
      reportedSeverity: opts.severity ?? 'critical',
      reportedCategory: opts.category ?? 'security',
      reportedReleaseDate: opts.releaseDate ?? null,
      lastCheckedAt: new Date(),
    });
  }
  return row!.id;
}

async function decide(patchId: string, status: 'approved' | 'rejected', ringId: string | null = null) {
  await getTestDb().insert(patchApprovals).values({ partnerId, patchId, ringId, status });
}

type Counts = { patchCount: number; deviceCount: number };

async function counts(ringId: string, as = client): Promise<Counts> {
  const res = await as.get('/update-rings/held-indefinitely');
  expect(res.status).toBe(200);
  const { data } = await res.json() as { data: Array<Counts & { ringId: string }> };
  const found = data.find((row) => row.ringId === ringId);
  if (!found) throw new Error('ring missing from the response');
  return { patchCount: found.patchCount, deviceCount: found.deviceCount };
}

async function preview(ringId: string, draft: Record<string, unknown>): Promise<Counts> {
  const res = await client.post(`/update-rings/${ringId}/held-indefinitely/preview`, draft);
  expect(res.status).toBe(200);
  return (await res.json() as { data: Counts }).data;
}

async function heldList(ringId: string): Promise<{ ids: string[]; total: number }> {
  const res = await client.get(`/update-rings/${ringId}/patches?held=indefinitely`);
  expect(res.status).toBe(200);
  const body = await res.json() as { data: Array<{ id: string }>; pagination: { total: number } };
  return { ids: body.data.map((row) => row.id).sort(), total: body.pagination.total };
}

/** What the per-device evaluator (the device Patches tab, the job) answers, over every device. */
async function perDeviceHeld(): Promise<{ ids: string[]; deviceCount: number }> {
  const ids = new Set<string>();
  let deviceCount = 0;
  for (const [deviceId, orgId] of [[deviceA1, orgA], [deviceA2, orgA], [deviceB1, orgB]] as const) {
    const held = await withDbAccessContext(
      { scope: 'partner', orgId: null, accessibleOrgIds: [orgA, orgB], accessiblePartnerIds: [partnerId], userId: null },
      async () => {
        const { config } = await resolveDevicePatchEvaluation(deviceId);
        const verdict = await evaluatePatchInstallEligibility({ deviceId, orgId, config });
        return verdict.ineligible.filter((entry) => entry.reason === 'held_by_deferral' && entry.holdUntil === null);
      },
    );
    if (held.length > 0) deviceCount += 1;
    for (const entry of held) ids.add(entry.patchId);
  }
  return { ids: [...ids].sort(), deviceCount };
}

describe('update ring: patches held indefinitely (#13079)', () => {
  it('counts distinct OS patches with no release date, and the devices they are on', async () => {
    const ringId = await ring();
    await link(ringId);
    const apple = await patch([deviceA1, deviceA2, deviceB1]);
    const windows = await patch([deviceA1], { source: 'microsoft' });
    // None of these is held forever: dated, first-seen fallback, or not outstanding.
    await patch([deviceA1], { source: 'microsoft', releaseDate: new Date().toISOString().slice(0, 10) });
    await patch([deviceA1], { source: 'linux' });
    await patch([deviceA1], { source: 'third_party', category: 'application' });
    await patch([deviceA1], { status: 'installed' });
    await patch([deviceA1], { status: 'missing' });

    expect(await counts(ringId)).toEqual({ patchCount: 2, deviceCount: 3 });
    expect(await heldList(ringId)).toEqual({ ids: [apple, windows].sort(), total: 2 });
  });

  it('leaves out a patch another gate of the evaluator decides', async () => {
    const ringId = await ring({
      categoryRules: [
        { category: 'definitions', autoApprove: true, deferralDaysOverride: 0 },
        { category: 'driver', autoApprove: false },
        { category: 'firmware', autoApprove: true, deferralDaysOverride: 3 },
      ],
      appRules: [],
    });
    const otherRing = await ring();
    await link(ringId);

    const held = await patch([deviceA1]);
    const heldByOverride = await patch([deviceA1], { source: 'microsoft', category: 'firmware', severity: 'low' });
    const approvedElsewhere = await patch([deviceA1]);
    await decide(approvedElsewhere, 'approved', otherRing);

    await decide(await patch([deviceA1]), 'approved');
    await decide(await patch([deviceA1]), 'approved', ringId);
    await decide(await patch([deviceA1]), 'rejected');
    await patch([deviceA1], { severity: 'low' }); // the severity never auto-approves
    await patch([deviceA1], { source: 'microsoft', category: 'definitions' }); // override: no window
    await patch([deviceA1], { source: 'microsoft', category: 'driver' }); // override: manual
    await patch([deviceA1], { category: 'feature' }); // macOS major upgrade: manual only

    expect((await heldList(ringId)).ids).toEqual([held, heldByOverride, approvedElsewhere].sort());
    expect(await counts(ringId)).toEqual({ patchCount: 3, deviceCount: 1 });
  });

  it('equals the per-device evaluator over a mixed fleet', async () => {
    const ringId = await ring({
      deferralDays: 5,
      excludeCategories: ['tools'],
      categoryRules: [{ category: 'critical_updates', autoApprove: true }], // inherits the ring's 5 days
    });
    await link(ringId);
    await link(ringId, { orgId: orgB, sources: ['microsoft'] }); // closer level: this org skips Apple
    await patch([deviceA1, deviceB1]);
    await patch([deviceB1]);
    await patch([deviceA2, deviceB1], { source: 'microsoft', category: 'critical_updates', severity: 'unknown' });
    await patch([deviceA2], { category: 'tools' });
    await patch([deviceA2], { source: 'microsoft', severity: 'important' });
    await decide(await patch([deviceA1]), 'approved');

    const expected = await perDeviceHeld();
    expect(expected).toMatchObject({ deviceCount: 3 });
    expect(expected.ids).toHaveLength(2);
    expect((await heldList(ringId)).ids).toEqual(expected.ids);
    expect(await counts(ringId)).toEqual({ patchCount: 2, deviceCount: 3 });
  });

  it('counts a patch once when its devices report it differently, and only where it is held', async () => {
    const ringId = await ring();
    await link(ringId);
    const id = await patch([deviceA1, deviceA2]);
    await getTestDb().update(devicePatches).set({ reportedSeverity: 'low' })
      .where(and(eq(devicePatches.patchId, id), eq(devicePatches.deviceId, deviceA2)));
    expect(await counts(ringId)).toEqual({ patchCount: 1, deviceCount: 1 });
  });

  it('leaves out a driver only on the device whose vendor lane delivers it', async () => {
    const ringId = await ring({ autoApprove: { ...WEEK_HOLD, severities: ['critical'] } });
    await link(ringId);
    const id = await patch([deviceA1, deviceA2], { source: 'microsoft', category: 'driver' });
    await getTestDb().update(devicePatches).set({ reportedUpdateType: 'driver', reportedUpdateOwner: 'dell' })
      .where(eq(devicePatches.patchId, id));
    expect(await counts(ringId)).toEqual({ patchCount: 1, deviceCount: 2 });

    vi.mocked(getVendorLaneDeliveries).mockResolvedValueOnce(new Map([
      [deviceA1, { lane: 'dell', classes: new Set(['driver' as const]) }],
    ]));
    expect(await counts(ringId)).toEqual({ patchCount: 1, deviceCount: 1 });
  });

  it('judges a preview with the unsaved settings and leaves the ring alone', async () => {
    const ringId = await ring({ deferralDays: 0, autoApprove: { ...WEEK_HOLD, deferralDays: 0 } });
    await link(ringId);
    await patch([deviceA1, deviceB1]);

    expect(await counts(ringId)).toEqual({ patchCount: 0, deviceCount: 0 });
    expect(await preview(ringId, { deferralDays: 7, autoApprove: WEEK_HOLD, categoryRules: [] }))
      .toEqual({ patchCount: 1, deviceCount: 2 });
    expect(await preview(ringId, {
      deferralDays: 7,
      autoApprove: WEEK_HOLD,
      categoryRules: [{ category: 'security', autoApprove: true, deferralDaysOverride: 0 }],
    })).toEqual({ patchCount: 0, deviceCount: 0 });
    expect(await counts(ringId)).toEqual({ patchCount: 0, deviceCount: 0 });
  });

  it('counts only the organizations a restricted partner user can open', async () => {
    const ringId = await ring();
    await link(ringId);
    await patch([deviceA1, deviceB1]);
    await patch([deviceB1]);
    expect(await counts(ringId)).toEqual({ patchCount: 2, deviceCount: 2 });

    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [orgA] })
      .where(eq(partnerUsers.userId, client.env.user.id));
    await clearPermissionCache(client.env.user.id);
    expect(await counts(ringId)).toEqual({ patchCount: 1, deviceCount: 1 });
    expect((await heldList(ringId)).total).toBe(1);
  });

  it('narrows to the device scope it is given, beyond what the database context allows', async () => {
    const ringId = await ring();
    await link(ringId);
    await patch([deviceA1, deviceB1]);
    const held = (allowedSiteIds?: string[]) => withDbAccessContext(
      { scope: 'partner', orgId: null, accessibleOrgIds: [orgA, orgB], accessiblePartnerIds: [partnerId], userId: null },
      async () => (await loadRingHeldIndefinitely({
        ring: { id: ringId, partnerId, deferralDays: 7 },
        devicesByPolicy: (await resolveRingDevicesByPolicy([ringId])).get(ringId)!,
        deviceScope: resolveOutstandingDeviceScope({ orgCondition: () => undefined }, { allowedSiteIds }),
      })).deviceCount,
    );
    expect(await held()).toBe(2);
    expect(await held([client.env.site.id])).toBe(1);
    expect(await held([])).toBe(0);
  });

  it('shows another partner nothing, and refuses organization scope', async () => {
    const ringId = await ring();
    await link(ringId);
    await patch([deviceA1]);

    const other = await createIntegrationTestClient(app, { scope: 'partner' });
    const list = await other.get('/update-rings/held-indefinitely');
    expect(await list.json()).toEqual({ data: [] });
    expect((await other.post(`/update-rings/${ringId}/held-indefinitely/preview`, {})).status).toBe(404);
    expect((await other.get(`/update-rings/${ringId}/patches?held=indefinitely`)).status).toBe(404);

    const org = await createIntegrationTestClient(app, { scope: 'organization' });
    expect(await getTestDb().select().from(organizationUsers).where(eq(organizationUsers.userId, org.env.user.id))).toHaveLength(1);
    expect((await org.get('/update-rings/held-indefinitely')).status).toBe(403);
    expect((await org.post(`/update-rings/${ringId}/held-indefinitely/preview`, {})).status).toBe(403);
  });

  it('counts nothing for a ring that is disabled or has no devices', async () => {
    const unlinked = await ring();
    const disabled = await ring({ enabled: false });
    await link(disabled);
    await patch([deviceA1]);
    expect(await counts(unlinked)).toEqual({ patchCount: 0, deviceCount: 0 });
    expect(await preview(disabled, { deferralDays: 7, autoApprove: WEEK_HOLD })).toEqual({ patchCount: 0, deviceCount: 0 });
    expect(await heldList(disabled)).toEqual({ ids: [], total: 0 });
  });
});
