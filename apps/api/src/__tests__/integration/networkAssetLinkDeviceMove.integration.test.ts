/**
 * A discovered asset's device link names a device of the asset's org. When a
 * device moves to another org, the move clears the discovered-asset links that
 * point at it, and the network alert resolvers ignore any linked device that is
 * not in the org they are resolving for: a network-check alert or a baseline
 * change alert raised for the source org anchors on a device of that org, never
 * on the moved device.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { alerts, devices, discoveredAssets, networkBaselines, networkChangeEvents } from '../../db/schema';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { resolveNetworkCheckAlertDevice } from '../../services/monitors/networkCheckAlertDevice';
import { createNetworkChangeAlert } from '../../services/networkBaseline';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';

const sys = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

async function seed() {
  return sys(async () => {
    const partner = await createPartner();
    const orgA = await createOrganization({ partnerId: partner.id });
    const orgB = await createOrganization({ partnerId: partner.id });
    const siteA = await createSite({ orgId: orgA.id });
    const siteB = await createSite({ orgId: orgB.id });
    const actor = await createUser({ partnerId: partner.id });
    const moving = await createDevice({ orgId: orgA.id, siteId: siteA!.id });
    const staying = await createDevice({ orgId: orgA.id, siteId: siteA!.id });
    // The moving device is the most recently seen, so a resolver that falls back
    // by recency would pick it while it is still in org A — after the move it is
    // not in org A at all, so only `staying` can be org A's anchor.
    await db.update(devices).set({ lastSeenAt: new Date(Date.now() - 60_000) }).where(eq(devices.id, staying.id));
    await db.update(devices).set({ lastSeenAt: new Date() }).where(eq(devices.id, moving.id));
    const [asset] = await db.insert(discoveredAssets).values({
      orgId: orgA.id, siteId: siteA!.id, ipAddress: '10.20.30.40', assetType: 'workstation',
      linkedDeviceId: moving.id, linkSource: 'auto',
    }).returning({ id: discoveredAssets.id });
    const [baseline] = await db.insert(networkBaselines).values({
      orgId: orgA.id, siteId: siteA!.id, subnet: '10.20.30.0/24',
    }).returning({ id: networkBaselines.id });
    return { partner, orgA, orgB, siteA: siteA!, siteB: siteB!, actor, moving, staying, asset: asset!, baseline: baseline! };
  });
}

type Fixture = Awaited<ReturnType<typeof seed>>;

function moveDevice(f: Fixture) {
  return sys(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
    deviceId: f.moving.id, sourceOrgId: f.orgA.id, targetOrgId: f.orgB.id, targetSiteId: f.siteB.id,
    targetOrgName: 'target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
    actor: { userId: f.actor.id, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
  })));
}

describe('discovered-asset device links across a device org move (real DB)', () => {
  it('the move clears the source org asset link to the moved device; the asset row survives', async () => {
    const f = await seed();
    await moveDevice(f);
    const [row] = await sys(() => db.select({ linkedDeviceId: discoveredAssets.linkedDeviceId, orgId: discoveredAssets.orgId })
      .from(discoveredAssets).where(eq(discoveredAssets.id, f.asset.id)));
    expect(row).toEqual({ linkedDeviceId: null, orgId: f.orgA.id });
  });

  it('after the move the network-check alert for the source org anchors on a source org device', async () => {
    const f = await seed();
    await moveDevice(f);
    const picked = await sys(() => resolveNetworkCheckAlertDevice({ orgId: f.orgA.id, assetId: f.asset.id }));
    expect(picked).toBe(f.staying.id);
  });

  it('honest path: an asset linked to a device of its own org still anchors on that device', async () => {
    const f = await seed();
    const picked = await sys(() => resolveNetworkCheckAlertDevice({ orgId: f.orgA.id, assetId: f.asset.id }));
    expect(picked).toBe(f.moving.id);
  });

  it('the network-check resolver ignores a linked device that is not in the asset org', async () => {
    const f = await seed();
    const foreign = await sys(() => createDevice({ orgId: f.orgB.id, siteId: f.siteB.id }));
    await sys(() => db.update(discoveredAssets).set({ linkedDeviceId: foreign.id }).where(eq(discoveredAssets.id, f.asset.id)));
    const picked = await sys(() => resolveNetworkCheckAlertDevice({ orgId: f.orgA.id, assetId: f.asset.id }));
    expect(picked).not.toBe(foreign.id);
    expect([f.moving.id, f.staying.id]).toContain(picked);
  });

  it('a baseline change alert whose event links the moved device anchors on a source org device', async () => {
    const f = await seed();
    const [event] = await sys(() => db.insert(networkChangeEvents).values({
      orgId: f.orgA.id, siteId: f.siteA.id, baselineId: f.baseline.id, eventType: 'new_device',
      ipAddress: '10.20.30.40', linkedDeviceId: f.moving.id,
    }).returning());
    await moveDevice(f);
    await sys(() => createNetworkChangeAlert('new_device', event!, { alertSettings: { newDevice: true } }));
    const rows = await sys(() => db.select({ deviceId: alerts.deviceId, orgId: alerts.orgId }).from(alerts)
      .where(sql`${alerts.context}->>'networkChangeEventId' = ${event!.id}`));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ deviceId: f.staying.id, orgId: f.orgA.id });
  });

  async function alertForUnlinkedEvent(f: Fixture) {
    const [event] = await sys(() => db.insert(networkChangeEvents).values({
      orgId: f.orgA.id, siteId: f.siteA.id, baselineId: f.baseline.id, eventType: 'new_device',
      ipAddress: '10.20.30.40',
    }).returning());
    await sys(() => createNetworkChangeAlert('new_device', event!, { alertSettings: { newDevice: true } }));
    return sys(() => db.select({ deviceId: alerts.deviceId, orgId: alerts.orgId }).from(alerts)
      .where(sql`${alerts.context}->>'networkChangeEventId' = ${event!.id}`));
  }

  it('a baseline change alert ignores an asset at the event address linked to a device of another org', async () => {
    const f = await seed();
    // A link left from before moves cleared them: the asset names a device now in org B.
    const foreign = await sys(() => createDevice({ orgId: f.orgB.id, siteId: f.siteB.id }));
    await sys(() => db.update(discoveredAssets).set({ linkedDeviceId: foreign.id }).where(eq(discoveredAssets.id, f.asset.id)));
    const rows = await alertForUnlinkedEvent(f);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.deviceId).not.toBe(foreign.id);
    expect(rows[0]!.orgId).toBe(f.orgA.id);
    expect([f.moving.id, f.staying.id]).toContain(rows[0]!.deviceId);
  });

  it('honest path: a baseline change alert anchors on the org device the asset at the event address links', async () => {
    const f = await seed();
    // `staying` is not the most recently seen device, so only the asset link picks it.
    await sys(() => db.update(discoveredAssets).set({ linkedDeviceId: f.staying.id }).where(eq(discoveredAssets.id, f.asset.id)));
    const rows = await alertForUnlinkedEvent(f);
    expect(rows).toEqual([{ deviceId: f.staying.id, orgId: f.orgA.id }]);
  });
});
