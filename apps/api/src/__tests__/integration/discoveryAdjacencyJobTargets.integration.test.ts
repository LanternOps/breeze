/**
 * The result writer binds LLDP/CDP adjacency sources to the scan targets the
 * server recorded for the job: the job's dispatch snapshot when it has one,
 * otherwise its own profile's ranges. Each case scans a host inside those
 * targets and one outside them; both are hosts of the same result, so only the
 * job's targets decide which adjacency block may write a topology edge.
 */
import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import { createTopologyTenant, orgContext } from './topology-fixtures';
import { withDbAccessContext } from '../../db';
import { discoveredAssets, discoveryJobs, discoveryProfiles, networkTopology } from '../../db/schema';
import { processResults, type DeviceAdjacency, type DiscoveredHostResult } from '../../jobs/discoveryWorker';
import { captureException } from '../../services/sentry';

vi.mock('../../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/sentry')>()),
  captureException: vi.fn(),
}));

const INSIDE_SOURCE = '10.0.0.1';
const OUTSIDE_SOURCE = '10.9.9.9';
const CORE_IP = '10.0.0.254';
const CORE_MAC = 'aa:bb:cc:dd:ee:ff';

type Tenant = Awaited<ReturnType<typeof createTopologyTenant>>;

const hex64 = (c: string) => c.repeat(64);

function snapshotFor(t: Tenant, profileId: string, includedTargets: string[]) {
  const now = new Date();
  return {
    version: 1,
    scope: { orgId: t.orgId, siteId: t.siteId },
    deviceId: randomUUID(),
    profileId,
    includedTargets,
    excludedTargets: [],
    protocols: ['lldp', 'cdp'],
    contexts: ['default'],
    configurationGeneration: hex64('a'),
    acceptedAdjacencyVersions: [2],
    producerEpoch: hex64('b'),
    sourceIdentity: 'discovery-test',
    expectedIntervalSeconds: 3600,
    dispatchedAt: now.toISOString(),
    deadline: new Date(now.getTime() + 15 * 60_000).toISOString(),
  };
}

const host = (ip: string, mac: string, hostname: string): DiscoveredHostResult => ({
  ip, mac, hostname, assetType: 'switch', methods: ['snmp'],
});

const lldpToCore = (sourceDeviceIp: string): DeviceAdjacency => ({
  sourceDeviceIp,
  lldp: [{ localPort: '1', localIfName: 'Gi0/1', remoteChassisId: CORE_MAC, remotePortId: 'Gi0/24', remoteSysName: 'core' }],
  cdp: [],
  fdb: [],
});

/**
 * One scan whose result names the core, the inside switch and the outside
 * switch as hosts, and reports an LLDP neighbour (the core) from `source`.
 * The profile's ranges always cover the inside source only; `snapshot` adds a
 * dispatch snapshot with the given targets.
 */
async function scan(
  t: Tenant,
  source: string | string[],
  snapshot: string[] | null,
  editSnapshot: (s: ReturnType<typeof snapshotFor>) => Record<string, unknown> = (s) => s,
) {
  const scope = { orgId: t.orgId, siteId: t.siteId };
  const [profile] = await getTestDb().insert(discoveryProfiles)
    .values({ ...scope, name: 'adjacency scan', subnets: ['10.0.0.0/24'], methods: ['snmp'] })
    .returning();
  const built = snapshot ? snapshotFor(t, profile!.id, snapshot) : null;
  const dispatch = built ? { ...editSnapshot(built), deadline: built.deadline, configurationGeneration: built.configurationGeneration } : null;
  const [job] = await getTestDb().insert(discoveryJobs).values({
    ...scope,
    profileId: profile!.id,
    ...(dispatch ? {
      topologyDispatch: dispatch,
      topologyDeadlineAt: new Date(dispatch.deadline),
      topologyConfigGeneration: dispatch.configurationGeneration,
    } : {}),
  }).returning();
  await withDbAccessContext(orgContext(t.orgId), () => processResults({
    type: 'process-results', jobId: job!.id, profileId: profile!.id, ...scope,
    hosts: [
      host(CORE_IP, CORE_MAC, 'core'),
      host(INSIDE_SOURCE, '02:00:00:00:00:01', 'edge-inside'),
      host(OUTSIDE_SOURCE, '02:00:00:00:00:09', 'edge-outside'),
    ],
    hostsScanned: 3, hostsDiscovered: 3,
    adjacency: (Array.isArray(source) ? source : [source]).map(lldpToCore),
  }));
  return job!.id;
}

async function edgeSourceIps(orgId: string): Promise<string[]> {
  const rows = await getTestDb()
    .select({ ip: discoveredAssets.ipAddress })
    .from(networkTopology)
    .innerJoin(discoveredAssets, eq(discoveredAssets.id, networkTopology.sourceId))
    .where(eq(networkTopology.orgId, orgId));
  return rows.map((r) => r.ip).filter((ip): ip is string => ip !== null).sort();
}

describe('processResults binds adjacency sources to the job\'s own targets', () => {
  it('stores no edge from a source outside the job\'s dispatch snapshot, though the result lists it as a host', async () => {
    const t = await createTopologyTenant();
    await scan(t, OUTSIDE_SOURCE, ['10.0.0.0/24']);

    expect(await edgeSourceIps(t.orgId)).toEqual([]);
    // The outside host itself is still stored as an asset: only its adjacency is refused.
    const assets = await getTestDb().select({ ip: discoveredAssets.ipAddress }).from(discoveredAssets)
      .where(eq(discoveredAssets.orgId, t.orgId));
    expect(assets.map((a) => a.ip)).toContain(OUTSIDE_SOURCE);
  });

  it('stores the edge from a source inside the job\'s dispatch snapshot', async () => {
    const t = await createTopologyTenant();
    await scan(t, INSIDE_SOURCE, ['10.0.0.0/24']);

    expect(await edgeSourceIps(t.orgId)).toEqual([INSIDE_SOURCE]);
  });

  it('uses the snapshot, not the profile\'s live ranges, when the job has one', async () => {
    const t = await createTopologyTenant();
    // The profile covers 10.0.0.0/24, but this job was dispatched for 10.9.9.9 only.
    await scan(t, INSIDE_SOURCE, ['10.9.9.9']);

    expect(await edgeSourceIps(t.orgId)).toEqual([]);
  });

  it('without a snapshot, stores no edge from a source outside the profile\'s ranges', async () => {
    const t = await createTopologyTenant();
    await scan(t, OUTSIDE_SOURCE, null);

    expect(await edgeSourceIps(t.orgId)).toEqual([]);
  });

  it('without a snapshot, stores the edge from a source inside the profile\'s ranges', async () => {
    const t = await createTopologyTenant();
    await scan(t, INSIDE_SOURCE, null);

    expect(await edgeSourceIps(t.orgId)).toEqual([INSIDE_SOURCE]);
  });
});

describe('processResults reports a dispatch snapshot it cannot read', () => {
  afterEach(() => {
    vi.mocked(captureException).mockClear();
    vi.restoreAllMocks();
  });

  const MARKER = '[DiscoveryWorker] Topology dispatch snapshot unreadable; adjacency refused for this job';

  it('refuses every adjacency block and reports it once per job, not once per host or block', async () => {
    const t = await createTopologyTenant();
    const warn = vi.spyOn(console, 'warn');
    // A snapshot from a later server version: an object the check constraint
    // admits, but not one this server can read.
    const jobId = await scan(t, [INSIDE_SOURCE, CORE_IP], ['10.0.0.0/24'], (s) => ({ ...s, version: 2 }));

    expect(await edgeSourceIps(t.orgId)).toEqual([]);
    const reports = warn.mock.calls.filter((c) => c[0] === MARKER);
    expect(reports).toHaveLength(1);
    expect(reports[0]![1]).toMatchObject({
      jobId, orgId: t.orgId, siteId: t.siteId, snapshotVersion: 2, adjacencyBlocks: 2,
    });
    const errorReports = vi.mocked(captureException).mock.calls
      .filter(([err]) => err instanceof Error && err.message.includes('Topology dispatch snapshot unreadable'));
    expect(errorReports).toHaveLength(1);
  });

  it('says nothing for a readable snapshot or a job without one', async () => {
    const t = await createTopologyTenant();
    const warn = vi.spyOn(console, 'warn');
    await scan(t, INSIDE_SOURCE, ['10.0.0.0/24']);
    await scan(t, INSIDE_SOURCE, null);

    expect(warn.mock.calls.filter((c) => c[0] === MARKER)).toHaveLength(0);
    expect(vi.mocked(captureException).mock.calls
      .filter(([err]) => err instanceof Error && err.message.includes('Topology dispatch snapshot unreadable'))).toHaveLength(0);
  });
});
