/**
 * What the API says about devices and their update ring's deadline (#15191), on real
 * Postgres with row security: the states over the stored dates, and who sees which device.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { withDbAccessContext } from '../../db';
import { devicePatchCompliance, devices, organizationUsers, patchPolicies } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import type { AiTool } from '../../services/aiTools';
import { registerFleetTools } from '../../services/aiToolsFleet';
import { clearPermissionCache } from '../../services/permissions';
import { createDevice, createIntegrationTestClient, createOrganization, createPartner, createSite, type IntegrationTestClient } from './db-utils';
import { buildUserApp } from './patchPerTenantFixtures';
import { getTestDb } from './setup';

const app = buildUserApp();
const DAY = 86_400_000;
const daysFromNow = (days: number) => new Date(Date.now() + days * DAY);
let client: IntegrationTestClient;
let partnerId: string;
let orgId: string;
let siteId: string;
let ringId: string;

type Row = Partial<typeof devicePatchCompliance.$inferInsert>;

async function ring(partner = partnerId): Promise<string> {
  const [row] = await getTestDb().insert(patchPolicies)
    .values({ partnerId: partner, kind: 'ring', name: 'Ring', enabled: true }).returning();
  return row!.id;
}
/** A device that was scanned now and has nothing to install, but for what `row` says. Null: no row yet. */
async function device(row: Row | null, place: { orgId?: string; siteId?: string } = {}): Promise<string> {
  const at = { orgId, siteId, ...place };
  const { id } = await createDevice(at);
  if (row) {
    await getTestDb().insert(devicePatchCompliance).values({
      deviceId: id, orgId: at.orgId, ringId, osCovered: true, osScannedAt: new Date(), evaluatedAt: new Date(), ...row,
    });
  }
  return id;
}
const due = (days: number): Row => ({ osExpected: 1, osDueAt: daysFromNow(days) });
const read = async (qs = '', as = client) => {
  const res = await as.get(`/patches/compliance?${qs}`);
  expect(res.status).toBe(200);
  return (await res.json()).data;
};
const ids = (data: { devices: Array<{ id: string }> }) => data.devices.map((d) => d.id).sort();

beforeEach(async () => {
  client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
  partnerId = client.env.partner.id;
  orgId = client.env.organization.id;
  siteId = client.env.site.id;
  ringId = await ring();
});

describe('GET /patches/compliance', () => {
  it('gives each device its state from the stored dates and the current time', async () => {
    const byState = {
      'up-to-date': [await device({}), await device({ osScannedAt: daysFromNow(-9.9) })],
      'within-deadline': [await device(due(0.1))],
      overdue: [await device(due(-0.1)), await device({ thirdPartyCovered: true, thirdPartyScannedAt: new Date(), thirdPartyExpected: 1, thirdPartyDueAt: daysFromNow(-1) })],
      'no-recent-data': [await device({ osScannedAt: daysFromNow(-10.1), ...due(-1) })],
      'not-measured': [await device({ ringId: null }), await device({ osCovered: false }), await device({ osScannedAt: null })],
      calculating: [await device(null), await device({ evaluatedAt: null, ringId: null, osCovered: false })],
    };
    const data = await read(`orgId=${orgId}`);
    expect(data.ringCompliance).toMatchObject({
      devices: { total: 11, upToDate: 2, withinDeadline: 1, overdue: 2, noRecentData: 1, notMeasured: 3, calculating: 2 },
      notMeasuredReasons: { noUsableRing: 1, notCovered: 1, neverScanned: 1 },
      percent: 50,
      os: { percent: 66, measured: 6, notMeasured: 3 },
      thirdParty: { percent: 0, measured: 1, notMeasured: 8 },
    });
    expect(data.ringCompliance.devices.total).toBe(data.totalDevices);
    for (const [state, expected] of Object.entries(byState)) {
      const page = await read(`orgId=${orgId}&ringState=${state}`);
      expect(ids(page), state).toEqual([...expected].sort());
      expect(page.devicesPage).toMatchObject({ ringState: state, total: expected.length });
      // The filter narrows the list only.
      expect(page.ringCompliance).toEqual(data.ringCompliance);
    }
    expect((await client.get('/patches/compliance?ringState=late')).status).toBe(400);
  });

  it('gives each device its due date and what awaits a decision', async () => {
    const dueAt = daysFromNow(3);
    const id = await device({
      osExpected: 1, osDueAt: dueAt, osAwaiting: 2, thirdPartyCovered: true, thirdPartyScannedAt: new Date(), thirdPartyAwaiting: 1,
      exceptions: { os: { held_by_deferral: 4 }, third_party: { explicitly_declined: 1 } },
    });
    await getTestDb().update(devices).set({ pendingReboot: true }).where(eq(devices.id, id));
    const data = await read(`orgId=${orgId}`);
    expect(data.devices).toEqual([expect.objectContaining({ id, ringState: 'within-deadline', ringDueAt: dueAt.toISOString(), awaitingDecision: 3 })]);
    expect(data.ringCompliance).toMatchObject({
      awaitingDecision: { patches: 3, devices: 1 }, exceptions: { held_by_deferral: 4, explicitly_declined: 1 }, pendingReboot: 1,
    });
  });

  it('with a ring, speaks about the devices judged against it only', async () => {
    const mine = await device(due(-1));
    const elsewhere = await device({ ringId: await ring() });
    await device(null);
    const data = await read(`ringId=${ringId}`);
    expect(data.ringCompliance.devices).toMatchObject({ total: 1, overdue: 1, calculating: 0 });
    expect(data.totalDevices).toBe(3);
    expect(data.devices.find((d: { id: string }) => d.id === elsewhere)).toMatchObject({ ringState: null, ringDueAt: null });
    expect(ids(await read(`ringId=${ringId}&ringState=overdue`))).toEqual([mine]);
    expect(ids(await read(`ringId=${ringId}&ringState=up-to-date`))).toEqual([]);
  });

  it('leaves the object out when the answer is about some of the updates', async () => {
    await device({});
    for (const filter of ['severity=critical', 'source=microsoft']) {
      const data = await read(`orgId=${orgId}&${filter}`);
      expect(data).not.toHaveProperty('ringCompliance');
      expect(data.devices[0].ringState).toBe('up-to-date');
    }
  });

  it('counts the devices of the caller only, and no removed one', async () => {
    const mine = await device({});
    const orgB = (await createOrganization({ partnerId })).id;
    const inB = await device({}, { orgId: orgB, siteId: (await createSite({ orgId: orgB }))!.id });
    const removed = await device({});
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, removed));
    const orgX = (await createOrganization({ partnerId: (await createPartner()).id })).id;
    await device({}, { orgId: orgX, siteId: (await createSite({ orgId: orgX }))!.id });

    const all = await read();
    expect(ids(all)).toEqual([mine, inB].sort());
    expect(all.ringCompliance.devices.total).toBe(2);
    expect((await read(`orgId=${orgId}`)).ringCompliance.devices.total).toBe(1);
  });

  it('counts the devices of the sites of a caller who is limited to them', async () => {
    const limited = await createIntegrationTestClient(app, { scope: 'organization' });
    const { organization, site, user, partner } = limited.env;
    const place = { orgId: organization.id, siteId: site.id };
    const theirRing = await ring(partner.id);
    const mine = await device({ ringId: theirRing }, place);
    await device({ ringId: theirRing, ...due(-1) }, { ...place, siteId: (await createSite({ orgId: organization.id }))!.id });
    const limitTo = async (siteIds: string[]) => {
      await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
      await clearPermissionCache(user.id);
    };

    await limitTo([site.id]);
    const data = await read('', limited);
    expect(ids(data)).toEqual([mine]);
    expect(data.ringCompliance).toMatchObject({ devices: { total: 1, upToDate: 1, overdue: 0 }, percent: 100 });
    await limitTo([]);
    expect((await read('', limited)).ringCompliance).toMatchObject({ devices: { total: 0 }, percent: null });
  });

  it('answers with an empty object when there is no device', async () => {
    expect((await read(`orgId=${orgId}`)).ringCompliance).toMatchObject({ devices: { total: 0 }, percent: null });
  });
});

describe('GET /update-rings/:id/compliance', () => {
  it('carries the object for the devices judged against the ring, next to its own numbers', async () => {
    await device({});
    await device(due(-1));
    await device({ ringId: await ring() });
    const orgX = (await createOrganization({ partnerId: (await createPartner()).id })).id;
    await device({}, { orgId: orgX, siteId: (await createSite({ orgId: orgX }))!.id });
    const res = await client.get(`/update-rings/${ringId}/compliance`);
    expect(res.status).toBe(200);
    // No policy assigns the ring here, so the older numbers have no device.
    expect((await res.json()).data).toMatchObject({
      summary: { total: 0 }, compliancePercent: 100, ringCompliance: { devices: { total: 2, upToDate: 1, overdue: 1 }, percent: 50 },
    });
  });
});

describe('manage_patches compliance', () => {
  it('carries the same object, for the devices the caller may see', async () => {
    const otherSite = (await createSite({ orgId }))!.id;
    await device({});
    await device(due(-1), { siteId: otherSite });
    const tools = new Map<string, AiTool>();
    registerFleetTools(tools);
    const ask = async (allowedSiteIds?: string[]) => JSON.parse(await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      () => tools.get('manage_patches')!.handler({ action: 'compliance' }, {
        user: { id: client.env.user.id }, token: null, partnerId, orgId, scope: 'organization', accessibleOrgIds: [orgId],
        orgCondition: (column) => eq(column, orgId), canAccessOrg: (id) => id === orgId,
        allowedSiteIds, canAccessSite: (id) => !allowedSiteIds || (!!id && allowedSiteIds.includes(id)),
      } as AuthContext, {}),
    ));
    expect((await ask()).ringCompliance).toEqual((await read(`orgId=${orgId}`)).ringCompliance);
    expect((await ask([otherSite])).ringCompliance.devices).toMatchObject({ total: 1, overdue: 1 });
    expect((await ask([])).ringCompliance).toMatchObject({ devices: { total: 0 }, percent: null });
  });
});
