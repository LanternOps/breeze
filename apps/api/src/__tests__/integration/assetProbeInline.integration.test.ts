/**
 * "Check now" answers inline (#14322). The agent's result is written by another
 * transaction than the one that stamps the asset, so only a real database shows
 * whether that write finds the pending row.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

const relay = vi.hoisted(() => ({ dispatchCommandToAgent: vi.fn() }));
vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({ ...(await importOriginal<object>()), ...relay }));
vi.mock('../../services/networkExecutorSelection', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  selectNetworkExecutor: vi.fn(async () => ({ agentId: 'agent-under-test' })),
}));

import { runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { discoveredAssets } from '../../db/schema';
import { applyProbeResult } from '../../services/assetProbe';
import { runStampedProbe, stampAssetProbe } from '../../services/assetProbeRun';
import { getTestDb } from './setup';
import { createTopologyTenant, orgContext } from './topology-fixtures';

const IP = '192.0.2.44';
type Tenant = Awaited<ReturnType<typeof createTopologyTenant>>;

const inDbOf = (t: Tenant) => <T>(fn: () => Promise<T>) => withDbAccessContext(orgContext(t.orgId), fn);
const assetOf = async (id: string) =>
  (await getTestDb().select().from(discoveredAssets).where(eq(discoveredAssets.id, id)))[0]!;
async function seed() {
  const t = await createTopologyTenant();
  const [asset] = await getTestDb().insert(discoveredAssets)
    .values({ orgId: t.orgId, siteId: t.siteId, ipAddress: IP }).returning();
  return { t, asset: asset! };
}

describe('"Check now" against Postgres', () => {
  beforeEach(() => {
    // The agent answers at once, on a connection of its own.
    relay.dispatchCommandToAgent.mockReset().mockImplementation(async (_agent, command) => {
      await runOutsideDbContext(() => withSystemDbAccessContext(() => applyProbeResult({
        commandId: command.id, assetId: command.payload.probeAssetId, expectedIp: IP,
        expectedSiteId: command.payload.probeSiteId, status: 'ok', responseMs: 1.5, error: null,
      })));
      return { status: 'sent' };
    });
  });

  it("answers with the agent's result", async () => {
    const { t, asset } = await seed();
    const stamp = await inDbOf(t)(() => stampAssetProbe(asset));
    if (!('probe' in stamp)) throw new Error('refused');
    const result = await runStampedProbe(stamp.probe, inDbOf(t));
    expect(result).toMatchObject({ status: 200, body: { probe: { state: 'ok', responseMs: 1.5 } } });
    expect(result.body.reachability).toMatchObject({ source: 'probe' });
    expect(await assetOf(asset.id)).toMatchObject({ lastProbeStatus: 'ok', lastProbeRef: stamp.probe.commandId });
  });

  it('of two clicks at the same moment one starts a probe', async () => {
    const { t, asset } = await seed();
    const both = await Promise.all([1, 2].map(() => inDbOf(t)(() => stampAssetProbe(asset))));
    expect(both.filter((s) => 'probe' in s)).toHaveLength(1);
    expect(both.find((s) => 'refused' in s)).toMatchObject({ refused: { status: 409, body: { code: 'PROBE_IN_FLIGHT' } } });
  });

  it('a stamp older than two minutes does not block a new probe', async () => {
    const { t, asset } = await seed();
    await getTestDb().update(discoveredAssets)
      .set({ lastProbeStatus: 'pending', lastProbeAt: new Date(Date.now() - 130_000) }).where(eq(discoveredAssets.id, asset.id));
    const stamp = await inDbOf(t)(async () => stampAssetProbe(await assetOf(asset.id)));
    expect(stamp).toHaveProperty('probe');
  });
});
