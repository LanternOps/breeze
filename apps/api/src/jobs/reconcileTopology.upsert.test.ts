import { beforeEach, describe, expect, it, vi } from 'vitest';

// Hoisted mocks so we can inspect the upsert shape that reconcileTopology emits.
const {
  selectMock,
  insertMock,
  valuesMock,
  onConflictMock,
  deleteMock,
  assetRows,
  topologyRows,
} = vi.hoisted(() => ({
  selectMock: vi.fn(),
  insertMock: vi.fn(),
  valuesMock: vi.fn(),
  onConflictMock: vi.fn(),
  deleteMock: vi.fn(),
  assetRows: [] as unknown[],
  topologyRows: [] as unknown[],
}));

vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  return {
    ...actual,
    db: {
      ...actual.db,
      select: (...args: unknown[]) => selectMock(...(args as [])),
      insert: (...args: unknown[]) => insertMock(...(args as [])),
      delete: (...args: unknown[]) => deleteMock(...(args as [])),
      execute: vi.fn(async () => undefined),
    },
  };
});

import { reconcileTopology } from './reconcileTopology';
import { discoveredAssets, networkTopology } from '../db/schema';
import type { DeviceAdjacency, DiscoveredHostResult } from './discoveryWorker';

const SWITCH_ID = '00000000-0000-0000-0000-0000000000aa';
const HOST_ID = '00000000-0000-0000-0000-0000000000bb';
// The job's server-held scan targets (profile ranges or dispatch snapshot).
const TARGETS = { includedTargets: ['10.0.0.0/24'], excludedTargets: [] as string[] };

// buildAssetIndex selects FROM discoveredAssets → return seeded asset rows.
// ageOutMeasuredEdges selects FROM networkTopology → return [] (nothing to age out).
function makeFrom(from: unknown) {
  const rows = from === discoveredAssets ? assetRows : from === networkTopology ? topologyRows : [];
  const where = vi.fn(() => Promise.resolve(rows));
  return { where };
}

beforeEach(() => {
  vi.clearAllMocks();
  assetRows.length = 0;
  topologyRows.length = 0;
  assetRows.push(
    { id: SWITCH_ID, ip: '10.0.0.254', mac: '00:de:ad:00:00:01', sysName: 'core-sw', snmp: null },
    { id: HOST_ID, ip: '10.0.0.50', mac: 'aa:bb:cc:dd:ee:ff', sysName: 'host-1', snmp: null },
  );

  selectMock.mockImplementation(() => ({ from: (f: unknown) => makeFrom(f) }));

  // insert().values().onConflictDoUpdate() — thenable so `await` resolves.
  onConflictMock.mockImplementation(() => Promise.resolve(undefined));
  valuesMock.mockImplementation(() => ({ onConflictDoUpdate: onConflictMock }));
  insertMock.mockImplementation(() => ({ values: valuesMock }));

  deleteMock.mockImplementation(() => ({ where: vi.fn(() => Promise.resolve(undefined)) }));
});

describe('reconcileTopology — FDB upsert pass', () => {
  const hosts: DiscoveredHostResult[] = [
    { ip: '10.0.0.254', assetType: 'network_device', methods: ['snmp'] },
    { ip: '10.0.0.50', mac: 'aa:bb:cc:dd:ee:ff', assetType: 'workstation', methods: ['ping'] },
  ];

  const adjacency: DeviceAdjacency[] = [
    {
      sourceDeviceIp: '10.0.0.254',
      lldp: [],
      cdp: [],
      fdb: [{ mac: 'aa:bb:cc:dd:ee:ff', bridgePort: 5, ifName: 'Gi0/5', vlan: 100 }],
    },
  ];

  it('upserts an fdb access edge with the provenance-tuple conflict target', async () => {
    await reconcileTopology('org-1', 'site-1', hosts, adjacency, TARGETS);

    expect(insertMock).toHaveBeenCalled();
    // The networkTopology table object must be the insert target.
    const insertTargets = insertMock.mock.calls.map((c) => c[0]);
    expect(insertTargets.length).toBeGreaterThan(0);

    // Find the FDB values payload among all upserts.
    const fdbValues = valuesMock.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .find((v) => v.method === 'fdb');
    expect(fdbValues).toBeDefined();
    expect(fdbValues).toMatchObject({
      orgId: 'org-1',
      siteId: 'site-1',
      sourceType: 'discovered_asset',
      sourceId: SWITCH_ID,
      targetType: 'discovered_asset',
      targetId: HOST_ID,
      connectionType: 'access',
      method: 'fdb',
      confidence: 'medium',
      interfaceName: 'Gi0/5',
      vlan: 100,
    });
    expect(fdbValues!.lastVerifiedAt).toBeInstanceOf(Date);

    // The onConflictDoUpdate target is the 7-column provenance tuple.
    const fdbConflict = onConflictMock.mock.calls
      .map((c) => c[0] as { target: unknown[]; set: Record<string, unknown> })
      .find((c) => c.set.method === 'fdb' || c.set.connectionType === 'access');
    expect(fdbConflict).toBeDefined();
    expect(Array.isArray(fdbConflict!.target)).toBe(true);
    expect(fdbConflict!.target).toHaveLength(7);
    expect(fdbConflict!.set).toMatchObject({
      connectionType: 'access',
      confidence: 'medium',
      interfaceName: 'Gi0/5',
      vlan: 100,
    });
    expect(fdbConflict!.set.lastVerifiedAt).toBeInstanceOf(Date);
  });

  it('is idempotent — a second identical reconcile does not throw', async () => {
    await reconcileTopology('org-1', 'site-1', hosts, adjacency, TARGETS);
    await expect(reconcileTopology('org-1', 'site-1', hosts, adjacency, TARGETS)).resolves.toBeUndefined();
  });
});

describe('reconcileTopology — adjacency sources must be hosts of the same scan', () => {
  const lldpToHost = { localPort: '1', remoteChassisId: 'aa:bb:cc:dd:ee:ff', remotePortId: 'p1' };

  // An existing measured edge from the switch: ageing it out is what a walked
  // (accepted) source entry would do.
  beforeEach(() => {
    topologyRows.push({ id: 'existing-edge', sourceId: SWITCH_ID });
  });

  it('drops an adjacency entry whose source IP is not a host this scan reported', async () => {
    const scanHosts: DiscoveredHostResult[] = [
      { ip: '10.0.0.50', mac: 'aa:bb:cc:dd:ee:ff', assetType: 'workstation', methods: ['ping'] },
    ];
    await reconcileTopology('org-1', 'site-1', scanHosts, [
      { sourceDeviceIp: '10.0.0.254', lldp: [lldpToHost], cdp: [], fdb: [{ mac: 'aa:bb:cc:dd:ee:ff', bridgePort: 5 }] },
    ], TARGETS);

    expect(insertMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it.each(['', 'not-an-ip', '10.0.0.254/24', ' 10.0.0.254'])(
    'drops an adjacency entry whose source IP %j is not a valid address, even when its chassis id matches an asset',
    async (sourceDeviceIp) => {
      const scanHosts: DiscoveredHostResult[] = [
        { ip: sourceDeviceIp, assetType: 'network_device', methods: ['snmp'] },
        { ip: '10.0.0.50', mac: 'aa:bb:cc:dd:ee:ff', assetType: 'workstation', methods: ['ping'] },
      ];
      await reconcileTopology('org-1', 'site-1', scanHosts, [
        { sourceDeviceIp, sourceChassisId: '00:de:ad:00:00:01', lldp: [lldpToHost], cdp: [], fdb: [] },
      ], TARGETS);

      expect(insertMock).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
    },
  );

  it('keeps an entry from a scanned host beside a dropped foreign one', async () => {
    const scanHosts: DiscoveredHostResult[] = [
      { ip: '10.0.0.254', assetType: 'network_device', methods: ['snmp'] },
      { ip: '10.0.0.50', mac: 'aa:bb:cc:dd:ee:ff', assetType: 'workstation', methods: ['ping'] },
    ];
    await reconcileTopology('org-1', 'site-1', scanHosts, [
      { sourceDeviceIp: '10.0.0.254', lldp: [lldpToHost], cdp: [], fdb: [] },
      { sourceDeviceIp: '10.9.9.9', sourceChassisId: '00:de:ad:00:00:01', lldp: [], cdp: [], fdb: [] },
    ], TARGETS);

    const edges = valuesMock.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(edges).toEqual([expect.objectContaining({ sourceId: SWITCH_ID, targetId: HOST_ID, method: 'lldp' })]);
  });
});

describe('reconcileTopology — adjacency sources must be inside the job\'s server-held targets', () => {
  const lldpToHost = { localPort: '1', remoteChassisId: 'aa:bb:cc:dd:ee:ff', remotePortId: 'p1' };

  beforeEach(() => {
    topologyRows.push({ id: 'existing-edge', sourceId: SWITCH_ID });
  });

  it('drops a source the result lists as a host when it is outside the job\'s targets', async () => {
    // The result names 10.0.0.254 as a host and as an adjacency source, but the
    // job only covers 10.1.0.0/24: the host list comes from the same sender.
    const scanHosts: DiscoveredHostResult[] = [
      { ip: '10.0.0.254', assetType: 'network_device', methods: ['snmp'] },
      { ip: '10.0.0.50', mac: 'aa:bb:cc:dd:ee:ff', assetType: 'workstation', methods: ['ping'] },
    ];
    await reconcileTopology('org-1', 'site-1', scanHosts, [
      { sourceDeviceIp: '10.0.0.254', lldp: [lldpToHost], cdp: [], fdb: [{ mac: 'aa:bb:cc:dd:ee:ff', bridgePort: 5 }] },
    ], { includedTargets: ['10.1.0.0/24'], excludedTargets: [] });

    expect(insertMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('drops a source the job excludes, even inside an included range', async () => {
    const scanHosts: DiscoveredHostResult[] = [
      { ip: '10.0.0.254', assetType: 'network_device', methods: ['snmp'] },
    ];
    await reconcileTopology('org-1', 'site-1', scanHosts, [
      { sourceDeviceIp: '10.0.0.254', lldp: [lldpToHost], cdp: [], fdb: [] },
    ], { includedTargets: ['10.0.0.0/24'], excludedTargets: ['10.0.0.254'] });

    expect(insertMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('drops every source when the job has no server-held targets', async () => {
    const scanHosts: DiscoveredHostResult[] = [
      { ip: '10.0.0.254', assetType: 'network_device', methods: ['snmp'] },
    ];
    await reconcileTopology('org-1', 'site-1', scanHosts, [
      { sourceDeviceIp: '10.0.0.254', lldp: [lldpToHost], cdp: [], fdb: [] },
    ], { includedTargets: [], excludedTargets: [] });

    expect(insertMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('keeps the switch the agent walked inside the job\'s targets', async () => {
    const scanHosts: DiscoveredHostResult[] = [
      { ip: '10.0.0.254', assetType: 'network_device', methods: ['snmp'] },
      { ip: '10.0.0.50', mac: 'aa:bb:cc:dd:ee:ff', assetType: 'workstation', methods: ['ping'] },
    ];
    await reconcileTopology('org-1', 'site-1', scanHosts, [
      { sourceDeviceIp: '10.0.0.254', lldp: [lldpToHost], cdp: [], fdb: [] },
    ], { includedTargets: ['10.0.0.254'], excludedTargets: [] });

    const edges = valuesMock.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect(edges).toEqual([expect.objectContaining({ sourceId: SWITCH_ID, targetId: HOST_ID, method: 'lldp' })]);
  });

  // The scanned source 10.0.0.9 has no asset in this site, so only its reported chassis MAC could name a switch.
  describe('a source resolved only by its chassis MAC', () => {
    const scanHosts: DiscoveredHostResult[] = [
      { ip: '10.0.0.9', assetType: 'network_device', methods: ['snmp'] },
    ];
    const block: DeviceAdjacency = {
      sourceDeviceIp: '10.0.0.9',
      sourceChassisId: '00:de:ad:00:00:01', // SWITCH_ID, at 10.0.0.254
      lldp: [],
      cdp: [],
      fdb: [{ mac: 'aa:bb:cc:dd:ee:ff', bridgePort: 5, ifName: 'Gi0/5', vlan: 100 }],
    };

    it('attaches nothing to a switch whose own address is outside the job\'s targets', async () => {
      await reconcileTopology('org-1', 'site-1', scanHosts, [block], { includedTargets: ['10.0.0.0/28'], excludedTargets: [] });

      const fdb = valuesMock.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((v) => v.method === 'fdb');
      expect(fdb).toEqual([]);
    });

    it('attaches to a switch whose own address is inside the job\'s targets', async () => {
      await reconcileTopology('org-1', 'site-1', scanHosts, [block], TARGETS);

      const fdb = valuesMock.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((v) => v.method === 'fdb');
      expect(fdb).toEqual([expect.objectContaining({ sourceId: SWITCH_ID, targetId: HOST_ID })]);
    });
  });
});
