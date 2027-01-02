import './setup';
import { randomUUID } from 'node:crypto';
import { NoopLogger } from 'drizzle-orm/logger';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { and, asc, eq, inArray, like } from 'drizzle-orm';
import { pgErrorCode } from '@breeze/shared/pgErrors';
import { closeDb, withDbAccessContext } from '../../db';
import { auditLogs, devices, discoveredAssets, organizations, topologyChangeOutbox, topologyLayout, topologyLayouts, topologyManualNodes, topologyNodeBindings, topologyNodePositions } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import type { UserPermissions } from '../../services/permissions';
import type { TopologyRequestContext } from '../../services/topology/access';
import { importLegacyTopologySite } from '../../services/topology/legacyImport';
import { saveTopologyLayout } from '../../services/topology/layouts';
import { setupTestEnvironment } from './db-utils';
import { orgContext } from './topology-fixtures';
import { getTestDb } from './setup';

afterAll(() => closeDb());

const grants = [{ resource: 'topology', action: 'read' }, { resource: 'devices', action: 'read' }, { resource: 'topology', action: 'write' }];
type Counts = { deviceCount?: number; manualCount?: number; assetCount?: number; linkedAssets?: number };

/** `linkedAssets` are merged into the first device's node, so it has several bindings. */
async function fixture({ deviceCount = 0, manualCount = 0, assetCount = 0, linkedAssets = 0 }: Counts) {
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: grants });
  const scope = { orgId: env.organization.id, siteId: env.site.id };
  const database = getTestDb();
  const many = <T>(length: number, row: (index: number) => T) => Array.from({ length }, (_, index) => row(index));
  await database.update(organizations).set({ settings: { topologyFeatureFlags: { materialization: true } } }).where(eq(organizations.id, scope.orgId));
  const deviceRows = deviceCount ? await database.insert(devices).values(many(deviceCount, n => ({ ...scope, agentId: randomUUID(), hostname: `device-${n}`, osType: 'linux' as const, osVersion: '1', architecture: 'amd64', agentVersion: '1' }))).returning({ id: devices.id }) : [];
  const manualRows = manualCount ? await database.insert(topologyManualNodes).values(many(manualCount, n => ({ ...scope, label: `manual-${n}`, role: 'router' }))).returning({ id: topologyManualNodes.id }) : [];
  const assetRows = assetCount + linkedAssets ? await database.insert(discoveredAssets).values(many(assetCount + linkedAssets, n => ({ ...scope, ipAddress: `192.0.2.${n + 1}`, hostname: `asset-${n}`,
    ...(n < linkedAssets ? { linkedDeviceId: deviceRows[0]!.id, linkSource: 'manual' as const } : {}) }))).returning({ id: discoveredAssets.id }) : [];
  const scoped = <T>(run: () => Promise<T>) => withDbAccessContext(orgContext(scope.orgId), run);
  for (let pass = 0; pass < 3; pass++) await scoped(() => importLegacyTopologySite(scope, { batchSize: 1000 }));
  const bindings = await database.select().from(topologyNodeBindings).where(eq(topologyNodeBindings.siteId, scope.siteId));
  const nodeOf = new Map(bindings.map(b => [(b.deviceId ?? b.discoveredAssetId ?? b.manualNodeId)!, b.nodeId]));
  const ctx: TopologyRequestContext = { scope,
    auth: { user: env.user, scope: 'organization', orgId: scope.orgId, partnerId: env.partner.id, accessibleOrgIds: [scope.orgId], canAccessOrg: (orgId: string) => orgId === scope.orgId } as AuthContext,
    permissions: { permissions: grants, scope: 'organization', partnerId: env.partner.id, orgId: scope.orgId, roleId: env.role.id } as UserPermissions };
  const save = (expectedRevision: string, nodeIds: string[], offset = 0) => scoped(() => saveTopologyLayout(ctx, 'overview', { expectedRevision, positions: nodeIds.map((nodeId, index) => ({ nodeId, x: offset + index, y: 500 - index, pinned: index % 2 === 0 })) }));
  const legacyRows = () => database.select().from(topologyLayout).where(eq(topologyLayout.siteId, scope.siteId)).orderBy(asc(topologyLayout.id));
  const ids = (rows: { id: string }[]) => rows.map(row => row.id);
  const sources = { devices: ids(deviceRows), manual: ids(manualRows), linked: ids(assetRows).slice(0, linkedAssets), assets: ids(assetRows).slice(linkedAssets) };
  return { scope, userId: env.user.id, save, legacyRows, sources, node: (sourceId: string) => nodeOf.get(sourceId)! };
}

async function countStatements(run: () => Promise<unknown>) {
  const spy = vi.spyOn(NoopLogger.prototype, 'logQuery');
  try { await run(); return spy.mock.calls.length; } finally { spy.mockRestore(); }
}

async function written({ siteId, orgId }: { siteId: string; orgId: string }) {
  const database = getTestDb();
  return {
    layouts: await database.select().from(topologyLayouts).where(eq(topologyLayouts.siteId, siteId)),
    positions: await database.select().from(topologyNodePositions).where(eq(topologyNodePositions.siteId, siteId)).orderBy(asc(topologyNodePositions.nodeId)),
    legacy: await database.select().from(topologyLayout).where(eq(topologyLayout.siteId, siteId)).orderBy(asc(topologyLayout.id)),
    events: await database.select().from(topologyChangeOutbox).where(eq(topologyChangeOutbox.siteId, siteId)).orderBy(asc(topologyChangeOutbox.sourceRevision)),
    audits: await database.select().from(auditLogs).where(and(eq(auditLogs.orgId, orgId), like(auditLogs.action, 'topology.%'))).orderBy(asc(auditLogs.id)),
  };
}

describe('saving many topology positions at once', () => {
  it('uses the same number of statements for 2 and 40 device nodes', async () => {
    const f = await fixture({ deviceCount: 40 });
    const nodes = f.sources.devices.map(f.node);
    await f.save('0', nodes);
    const few = await countStatements(() => f.save('1', nodes.slice(0, 2), 100));
    const many = await countStatements(() => f.save('2', nodes, 200));
    expect(few).toBeGreaterThan(0);
    expect(many).toBe(few);
  });

  it('returns positions, row revisions and queued events in request order', async () => {
    const f = await fixture({ deviceCount: 2, manualCount: 4 });
    const [a, b, c, d] = f.sources.manual.map(f.node) as [string, string, string, string];
    const [e, g] = f.sources.devices.map(f.node) as [string, string];
    await f.save('0', [a, e]);
    await f.save('1', [a, c]);
    const before = (await written(f.scope)).events.length;
    // An uppercase UUID is valid input and comes back as it was sent.
    const requested = [d, a, g, c.toUpperCase(), e, b];
    const result = await f.save('2', requested, 50);
    expect(result).toEqual({ siteId: f.scope.siteId, view: 'overview', layoutRevision: '3', positions: requested.map((nodeId, index) => (
      { nodeId, x: 50 + index, y: 500 - index, pinned: index % 2 === 0, source: 'user', rowRevision: ['1', '3', '1', '2', '2', '1'][index] })) });
    const after = await written(f.scope);
    expect(after.layouts).toMatchObject([{ view: 'overview', revision: 3n }]);
    for (const position of result.positions) {
      expect(after.positions.find(row => row.nodeId === position.nodeId.toLowerCase())).toMatchObject({
        x: position.x, y: position.y, pinned: position.pinned, revision: BigInt(position.rowRevision), positionSource: 'user', updatedBy: f.userId, deletedAt: null });
    }
    const events = after.events.slice(before).map(row => (row.payload as { data: { nodeId: string } }).data.nodeId);
    expect(events.map(f.node)).toEqual([d, a, c, b]);
  });

  it('updates the old table for manual, asset and device nodes, including several sources on one node', async () => {
    const f = await fixture({ deviceCount: 2, manualCount: 2, assetCount: 2, linkedAssets: 2 });
    const { devices: [merged, device], manual, assets, linked } = f.sources;
    for (const assetId of linked) expect(f.node(assetId)).toBe(f.node(merged!));
    const nodes = [device!, manual[0]!, merged!, assets[0]!, manual[1]!, assets[1]!].map(f.node);
    await f.save('0', nodes);
    await f.save('1', nodes, 30);
    const at = (nodeType: string, nodeId: string) => {
      const index = nodes.indexOf(f.node(nodeId));
      return { nodeType, nodeId, x: 30 + index, y: 500 - index, pinned: index % 2 === 0, updatedBy: f.userId };
    };
    const rows = (await f.legacyRows()).map(({ nodeType, nodeId, x, y, pinned, updatedBy }) => ({ nodeType, nodeId, x, y, pinned, updatedBy }));
    const expected = [...manual.map(id => at('manual_node', id)), ...[...assets, ...linked].map(id => at('discovered_asset', id))];
    expect(rows).toHaveLength(expected.length);
    expect(rows).toEqual(expect.arrayContaining(expected));
  });

  it('cannot bind one source to two nodes, so one save never repeats an old row', async () => {
    const f = await fixture({ deviceCount: 1, manualCount: 1, assetCount: 1 });
    const nodeId = f.node(f.sources.devices[0]!);
    for (const source of [{ manualNodeId: f.sources.manual[0]! }, { discoveredAssetId: f.sources.assets[0]! }]) {
      const error = await getTestDb().insert(topologyNodeBindings).values({ ...f.scope, nodeId, ...source }).then(() => null, caught => caught);
      expect(pgErrorCode(error)).toBe('23505');
    }
  });

  it('returns 409 and writes nothing when one old row is locked', async () => {
    const f = await fixture({ deviceCount: 1, manualCount: 3 });
    const nodes = [...f.sources.devices, ...f.sources.manual].map(f.node);
    await f.save('0', nodes);
    const before = await written(f.scope);
    await getTestDb().transaction(async tx => {
      await tx.select().from(topologyLayout).where(inArray(topologyLayout.nodeId, [f.sources.manual[1]!])).for('update');
      await expect(f.save('1', nodes, 500)).rejects.toMatchObject({ code: 'topology_inventory_busy', status: 409 });
    });
    expect(await written(f.scope)).toEqual(before);
    await expect(f.save('1', nodes, 500)).resolves.toMatchObject({ layoutRevision: '2' });
  });

  it('accepts one of two concurrent saves and returns 409 for the other', async () => {
    const f = await fixture({ deviceCount: 3, manualCount: 3 });
    const nodes = [...f.sources.devices, ...f.sources.manual].map(f.node);
    const results = await Promise.allSettled([f.save('0', nodes, 100), f.save('0', [...nodes].reverse(), 200)]);
    const saved = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
    expect(saved).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    const after = await written(f.scope);
    expect(after.layouts).toMatchObject([{ revision: 1n }]);
    for (const { nodeId, x } of saved[0]!.positions) expect(after.positions.find(row => row.nodeId === nodeId)).toMatchObject({ x, revision: 1n });
  });

  it('saves the maximum of 1,000 positions, each with an old row', async () => {
    const f = await fixture({ manualCount: 1000 });
    const nodes = f.sources.manual.map(f.node);
    const result = await f.save('0', nodes);
    expect(result.positions.map(p => p.nodeId)).toEqual(nodes);
    const rows = new Map((await f.legacyRows()).map(row => [row.nodeId, row.x]));
    expect(f.sources.manual.map(id => rows.get(id))).toEqual(nodes.map((_, index) => index));
  });
});
