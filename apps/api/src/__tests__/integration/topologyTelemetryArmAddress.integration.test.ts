import './setup';
import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

/**
 * An SNMP telemetry arm polls the one address its target node had when it was
 * armed. Once the node's discovered address changes (the asset is
 * re-addressed, the node is rebound to another asset, or the node goes away),
 * the arm stops: no new poll is minted, and a poll minted before the change is
 * not delivered.
 */
import { closeDb, db } from '../../db';
import { claimPendingCommandForDelivery } from '../../services/commandDispatch';
import { topologyTelemetryArmAuthority } from '../../services/topology/telemetryArmFence';
import { armTopologyTelemetry, dispatchDueTopologyTelemetryArms } from '../../services/topology/telemetryArms';
import { seedTopologyMonitoringFixture, system } from '../helpers/topologyMonitoring';

afterAll(() => closeDb());

async function armed() {
  const f = await seedTopologyMonitoringFixture();
  await f.inOrg(() => armTopologyTelemetry(f.ctx, {
    targetNodeId: f.switchNodeId, collectorDeviceId: f.deviceId, credentialProfileId: f.profileId, interfaceIds: [f.ifaceA], intervalSeconds: 60, ttlDays: 30,
  }));
  const readArm = async () => (await system(() => db.execute<{ state: string; blocked_reason: string | null; target_address: string }>(
    sql`SELECT state, blocked_reason, target_address FROM topology_telemetry_arms WHERE target_node_id = ${f.switchNodeId}::uuid`)))[0]!;
  const reAddress = (ip: string) => system(() => db.execute(
    sql`UPDATE discovered_assets SET ip_address = ${ip} WHERE id = (SELECT discovered_asset_id FROM topology_node_bindings WHERE node_id = ${f.switchNodeId}::uuid AND discovered_asset_id IS NOT NULL)`));
  const pollCommands = () => system(() => db.execute<{ id: string; status: string }>(
    sql`SELECT id, status FROM device_commands WHERE device_id = ${f.deviceId}::uuid AND type = 'topology_interface_poll'`));
  return { ...f, readArm, reAddress, pollCommands };
}

describe('telemetry arm target address', () => {
  it('keeps polling while the node keeps the armed address', async () => {
    const f = await armed();
    expect((await f.readArm()).target_address).toBe('192.0.2.10');
    expect(await dispatchDueTopologyTelemetryArms({ now: new Date(Date.now() + 1000) })).toMatchObject({ dispatched: 1, blocked: 0 });
    expect((await f.readArm()).state).toBe('armed');
  });

  it('stops minting polls once the node is re-addressed', async () => {
    const f = await armed();
    await f.reAddress('192.0.2.99');
    expect(await dispatchDueTopologyTelemetryArms({ now: new Date(Date.now() + 1000) })).toMatchObject({ dispatched: 0, blocked: 1 });
    expect(await f.pollCommands()).toHaveLength(0);
    expect(await f.readArm()).toMatchObject({ state: 'blocked', blocked_reason: 'target_address_changed' });
  });

  it('stops once the node loses its discovered address binding', async () => {
    const f = await armed();
    await system(() => db.execute(sql`DELETE FROM topology_node_bindings WHERE node_id = ${f.switchNodeId}::uuid AND discovered_asset_id IS NOT NULL`));
    expect(await dispatchDueTopologyTelemetryArms({ now: new Date(Date.now() + 1000) })).toMatchObject({ dispatched: 0, blocked: 1 });
    expect((await f.readArm()).blocked_reason).toBe('target_address_changed');
  });

  it('does not deliver a poll minted before the address changed', async () => {
    const f = await armed();
    expect(await dispatchDueTopologyTelemetryArms({ now: new Date(Date.now() + 1000) })).toMatchObject({ dispatched: 1 });
    const [command] = await f.pollCommands();
    expect(command?.status).toBe('pending');
    await f.reAddress('192.0.2.99');
    const outcome = await claimPendingCommandForDelivery(command!.id);
    expect(outcome.status).not.toBe('claimed');
    const [after] = await f.pollCommands();
    expect(after?.status).not.toBe('sent');
  });

  it('does not accept a result once the node is re-addressed', async () => {
    const f = await armed();
    expect(await dispatchDueTopologyTelemetryArms({ now: new Date(Date.now() + 1000) })).toMatchObject({ dispatched: 1 });
    const [command] = await f.pollCommands();
    const request = {
      family: 'if_metrics' as const, producerKind: 'snmp' as const, scope: f.ctx.scope,
      device: { id: f.deviceId, orgId: f.orgId, siteId: f.siteId }, authorityKey: 'snmp:192.0.2.10', commandId: command!.id,
    };
    expect(await system(() => topologyTelemetryArmAuthority(request))).toMatchObject({ authorized: true });
    await f.reAddress('192.0.2.99');
    expect(await system(() => topologyTelemetryArmAuthority(request))).toEqual({ authorized: false, reason: 'target_address_changed' });
  });

  it('reads the oldest discovered address binding of a node that carries two, at arm time and at every fence', async () => {
    const f = await seedTopologyMonitoringFixture();
    // A merged node can carry several discovered assets; the second is newer.
    const secondAsset = crypto.randomUUID();
    await system(async () => {
      await db.execute(sql`INSERT INTO discovered_assets (id,org_id,site_id,ip_address,asset_type) VALUES (${secondAsset}::uuid,${f.orgId}::uuid,${f.siteId}::uuid,'192.0.2.20','switch')`);
      await db.execute(sql`INSERT INTO topology_node_bindings (org_id,site_id,node_id,discovered_asset_id,created_at)
        VALUES (${f.orgId}::uuid,${f.siteId}::uuid,${f.switchNodeId}::uuid,${secondAsset}::uuid,now() + interval '1 minute')`);
    });
    await f.inOrg(() => armTopologyTelemetry(f.ctx, {
      targetNodeId: f.switchNodeId, collectorDeviceId: f.deviceId, credentialProfileId: f.profileId, interfaceIds: [f.ifaceA], intervalSeconds: 60, ttlDays: 30,
    }));
    const [arm] = await system(() => db.execute<{ target_address: string }>(
      sql`SELECT target_address FROM topology_telemetry_arms WHERE target_node_id = ${f.switchNodeId}::uuid`));
    expect(arm!.target_address).toBe('192.0.2.10');

    // Rewrite the older binding row unchanged, so it no longer comes first in storage.
    await system(() => db.execute(sql`WITH moved AS (
        DELETE FROM topology_node_bindings WHERE node_id = ${f.switchNodeId}::uuid AND discovered_asset_id <> ${secondAsset}::uuid RETURNING *)
      INSERT INTO topology_node_bindings SELECT * FROM moved`));
    expect(await dispatchDueTopologyTelemetryArms({ now: new Date(Date.now() + 1000) })).toMatchObject({ dispatched: 1, blocked: 0 });
  });
});

describe('telemetry arm target address on a node with several discovered addresses', () => {
  /** Bind one more discovered asset at `ip` to `nodeId`, `age` before or after the existing bindings. */
  const bindAsset = (f: Awaited<ReturnType<typeof armed>>, nodeId: string, ip: string, age: string) => system(async () => {
    const assetId = crypto.randomUUID();
    await db.execute(sql`INSERT INTO discovered_assets (id,org_id,site_id,ip_address,asset_type) VALUES (${assetId}::uuid,${f.orgId}::uuid,${f.siteId}::uuid,${ip},'switch')`);
    await db.execute(sql`INSERT INTO topology_node_bindings (org_id,site_id,node_id,discovered_asset_id,created_at)
      VALUES (${f.orgId}::uuid,${f.siteId}::uuid,${nodeId}::uuid,${assetId}::uuid,now() + ${age}::interval)`);
    return assetId;
  });
  const reAddressAsset = (assetId: string, ip: string) => system(() => db.execute(sql`UPDATE discovered_assets SET ip_address = ${ip} WHERE id = ${assetId}::uuid`));
  /** The discovered asset the node was armed with (read before a second binding is added). */
  const armedAsset = async (f: Awaited<ReturnType<typeof armed>>) => (await system(() => db.execute<{ id: string }>(
    sql`SELECT discovered_asset_id AS id FROM topology_node_bindings WHERE node_id = ${f.switchNodeId}::uuid AND discovered_asset_id IS NOT NULL`)))[0]!.id;
  const tick = () => dispatchDueTopologyTelemetryArms({ now: new Date(Date.now() + 1000) });

  it('keeps polling an arm whose stored address is the newer of its node\'s two bound addresses', async () => {
    const f = await armed();
    // A later merge moves an older binding onto the node: the armed address is now the newer one.
    await bindAsset(f, f.switchNodeId, '192.0.2.20', '-1 hour');
    expect(await tick()).toMatchObject({ dispatched: 1, blocked: 0 });
    expect((await f.readArm()).state).toBe('armed');
    const [command] = await f.pollCommands();
    expect((await claimPendingCommandForDelivery(command!.id)).status).toBe('claimed');
    const request = {
      family: 'if_metrics' as const, producerKind: 'snmp' as const, scope: f.ctx.scope,
      device: { id: f.deviceId, orgId: f.orgId, siteId: f.siteId }, authorityKey: 'snmp:192.0.2.10', commandId: command!.id,
    };
    expect(await system(() => topologyTelemetryArmAuthority(request))).toMatchObject({ authorized: true });
  });

  it('stops an arm whose stored address is no longer bound to its node, though another address still is', async () => {
    const f = await armed();
    const own = await armedAsset(f);
    await bindAsset(f, f.switchNodeId, '192.0.2.20', '1 hour');
    await reAddressAsset(own, '192.0.2.99');
    expect(await tick()).toMatchObject({ dispatched: 0, blocked: 1 });
    expect(await f.readArm()).toMatchObject({ state: 'blocked', blocked_reason: 'target_address_changed' });
  });

  it('stops an arm whose binding is removed while another binding of the node remains', async () => {
    const f = await armed();
    const other = await bindAsset(f, f.switchNodeId, '192.0.2.20', '1 hour');
    await system(() => db.execute(sql`DELETE FROM topology_node_bindings WHERE node_id = ${f.switchNodeId}::uuid AND discovered_asset_id <> ${other}::uuid`));
    expect(await tick()).toMatchObject({ dispatched: 0, blocked: 1 });
    expect((await f.readArm()).blocked_reason).toBe('target_address_changed');
  });

  it('is not kept alive by the armed address bound only to another node of the same organization', async () => {
    const f = await armed();
    await reAddressAsset(await armedAsset(f), '192.0.2.99');
    await bindAsset(f, f.nodeId, '192.0.2.10', '-1 hour');
    expect(await tick()).toMatchObject({ dispatched: 0, blocked: 1 });
    expect(await f.readArm()).toMatchObject({ state: 'blocked', blocked_reason: 'target_address_changed' });
  });

  it('is not kept alive by the armed address bound to a node of another organization', async () => {
    const f = await armed();
    // Another organization's switch node is bound to an asset at the same address.
    const other = await seedTopologyMonitoringFixture();
    const [address] = await system(() => db.execute<{ ip: string }>(sql`SELECT host(a.ip_address) AS ip FROM topology_node_bindings b
      JOIN discovered_assets a ON a.id = b.discovered_asset_id WHERE b.node_id = ${other.switchNodeId}::uuid`));
    expect(address!.ip).toBe('192.0.2.10');
    await f.reAddress('192.0.2.99');
    expect(await tick()).toMatchObject({ dispatched: 0, blocked: 1 });
    expect(await f.readArm()).toMatchObject({ state: 'blocked', blocked_reason: 'target_address_changed' });
  });
});
