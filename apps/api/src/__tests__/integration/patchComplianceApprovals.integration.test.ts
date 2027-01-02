/**
 * GET /patches/compliance without an orgId: which pending patches count as approved,
 * and whose devices each caller sees. Real Postgres, RLS enforced.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { devicePatches, organizationUsers, partnerUsers, patchApprovals, patches, patchPolicies, users } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { createDevice, createIntegrationTestClient, createOrganization, createSite, type IntegrationTestClient } from './db-utils';
import { buildUserApp } from './patchPerTenantFixtures';
import { getTestDb } from './setup';

const app = buildUserApp();
let client: IntegrationTestClient;
let other: IntegrationTestClient;
let orgB: string;
let siteB: string;
let ringId: string;

beforeEach(async () => {
  client = await createIntegrationTestClient(app, { scope: 'partner' });
  other = await createIntegrationTestClient(app, { scope: 'partner' });
  orgB = (await createOrganization({ partnerId: client.env.partner.id })).id;
  siteB = (await createSite({ orgId: orgB }))!.id;
  const [ring] = await getTestDb().insert(patchPolicies)
    .values({ partnerId: client.env.partner.id, kind: 'ring', name: `ring-${randomUUID().slice(0, 8)}` })
    .returning({ id: patchPolicies.id });
  ringId = ring!.id;
});

async function pendingOn(...on: Array<{ orgId: string; siteId: string }>) {
  const [patch] = await getTestDb().insert(patches)
    .values({ source: 'microsoft', externalId: `KB${randomUUID()}`, title: 'Update' }).returning({ id: patches.id });
  const deviceIds: string[] = [];
  for (const { orgId, siteId } of on) {
    const { id } = await createDevice({ orgId, siteId });
    await getTestDb().insert(devicePatches)
      .values({ deviceId: id, orgId, patchId: patch!.id, status: 'pending', lastCheckedAt: new Date() });
    deviceIds.push(id);
  }
  return { patchId: patch!.id, deviceIds };
}

async function decide(
  patchId: string,
  status: 'approved' | 'rejected' | 'deferred',
  opts: { partnerId?: string; ringId?: string; deferDays?: number; minutesAgo?: number } = {},
) {
  await getTestDb().insert(patchApprovals).values({
    partnerId: opts.partnerId ?? client.env.partner.id, patchId, ringId: opts.ringId ?? null, status,
    deferUntil: opts.deferDays === undefined ? null : new Date(Date.now() + opts.deferDays * 86_400_000),
    updatedAt: new Date(Date.now() - (opts.minutesAgo ?? 0) * 60_000),
  });
}

/** Device id to 'approved' or 'unapproved', for every device the caller is shown. */
async function read(token = client.token, qs = '') {
  const res = await app.request(`/patches/compliance${qs}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  const { data } = (await res.json()) as {
    data: { totalDevices: number; devicesNeedingPatches: Array<{ id: string; approvedMissing: number; unapprovedMissing: number }> };
  };
  expect(data.totalDevices).toBe(data.devicesNeedingPatches.length);
  return Object.fromEntries(data.devicesNeedingPatches.map((d) => {
    expect(d.approvedMissing + d.unapprovedMissing).toBe(1);
    return [d.id, d.approvedMissing === 1 ? 'approved' : 'unapproved'];
  }));
}

describe('patch compliance across a partner', () => {
  const inA = () => ({ orgId: client.env.organization.id, siteId: client.env.site.id });
  const inB = () => ({ orgId: orgB, siteId: siteB });

  it('counts an approval only while no newer decline or running deferral stands against it', async () => {
    const approved = await pendingOn(inA(), inB());
    const declinedSince = await pendingOn(inA());
    const deferredSince = await pendingOn(inB());
    const deferralOver = await pendingOn(inA());
    const ringOnly = await pendingOn(inB());
    const otherPartners = await pendingOn(inA());
    const undecided = await pendingOn(inB());

    await decide(approved.patchId, 'approved');
    await decide(declinedSince.patchId, 'approved', { minutesAgo: 60 });
    await decide(declinedSince.patchId, 'rejected', { ringId });
    await decide(deferredSince.patchId, 'approved', { ringId, minutesAgo: 60 });
    await decide(deferredSince.patchId, 'deferred', { deferDays: 3 });
    await decide(deferralOver.patchId, 'approved', { ringId, minutesAgo: 60 });
    await decide(deferralOver.patchId, 'deferred', { deferDays: -1 });
    await decide(ringOnly.patchId, 'approved', { ringId });
    await decide(otherPartners.patchId, 'approved', { partnerId: other.env.partner.id });

    expect(await read()).toEqual({
      [approved.deviceIds[0]!]: 'approved',
      [approved.deviceIds[1]!]: 'approved',
      [declinedSince.deviceIds[0]!]: 'unapproved',
      [deferredSince.deviceIds[0]!]: 'unapproved',
      [deferralOver.deviceIds[0]!]: 'approved',
      [ringOnly.deviceIds[0]!]: 'approved',
      [otherPartners.deviceIds[0]!]: 'unapproved',
      [undecided.deviceIds[0]!]: 'unapproved',
    });
  });

  it('shows a partner user limited to selected organizations only those', async () => {
    const { patchId, deviceIds } = await pendingOn(inA(), inB());
    await decide(patchId, 'approved');
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [orgB] })
      .where(eq(partnerUsers.userId, client.env.user.id));
    expect(await read()).toEqual({ [deviceIds[1]!]: 'approved' });
    const denied = await client.get(`/patches/compliance?orgId=${client.env.organization.id}`);
    expect(denied.status).toBe(403);
  });

  it('shows a site-restricted user only the devices of their sites', async () => {
    const orgUser = await createIntegrationTestClient(app, { scope: 'organization' });
    const { organization, partner, site, user } = orgUser.env;
    const secondSite = (await createSite({ orgId: organization.id }))!.id;
    const { patchId, deviceIds } = await pendingOn(
      { orgId: organization.id, siteId: site.id }, { orgId: organization.id, siteId: secondSite },
    );
    await decide(patchId, 'approved', { partnerId: partner.id });
    await getTestDb().update(organizationUsers).set({ siteIds: [secondSite] }).where(eq(organizationUsers.userId, user.id));
    const expected = { [deviceIds[1]!]: 'approved' };
    expect(await read(orgUser.token)).toEqual(expected);
    expect(await read(orgUser.token, `?orgId=${organization.id}`)).toEqual(expected);
  });

  it("judges each device by its own partner's approvals in system scope", async () => {
    const { patchId, deviceIds } = await pendingOn(
      inA(), { orgId: other.env.organization.id, siteId: other.env.site.id },
    );
    await decide(patchId, 'approved', { partnerId: other.env.partner.id });
    const { user, role } = client.env;
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
    const token = await createAccessToken({
      sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId: null, scope: 'system',
      mfa: false, aep: 1, mep: 1, sid: randomUUID(),
    });
    expect(await read(token)).toEqual({ [deviceIds[0]!]: 'unapproved', [deviceIds[1]!]: 'approved' });
  });
});
