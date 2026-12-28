import { beforeEach, describe, expect, it, vi } from 'vitest';

// The dispatch handlers re-read the tenant before sending; these tests run an
// active tenant.
vi.mock('../services/tenantStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/tenantStatus')>()),
  getAgentTenantState: vi.fn(async () => 'active'),
}));
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DispatchOutcome } from '../services/agentCommandRelay';

const { mockDb } = vi.hoisted(() => ({
  mockDb: {
    delete: vi.fn(),
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
    execute: vi.fn(async (_query: unknown) => [] as unknown[]),
    // A nested db.transaction is a savepoint; the mock hands back the same db.
    transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(mockDb)),
  }
}));

vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class {},
  Job: class {},
  UnrecoverableError: class extends Error {},
}));

// Each savepoint the worker opens with withDbTransactionIfHeld; the depth now.
const { savepoint } = vi.hoisted(() => ({ savepoint: { depth: 0 } }));
vi.mock('../db', () => ({
  db: mockDb,
  withSystemDbAccessContext: undefined,
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => {
    savepoint.depth++;
    try { return await fn(); } finally { savepoint.depth--; }
  }),
}));

// Placement reconciliation itself is covered by services/assetPlacement.test.ts;
// here only its wiring into the auto-link write is asserted.
const { reconcileMock } = vi.hoisted(() => ({ reconcileMock: vi.fn(async (_args: unknown) => 'noop') }));
vi.mock('../services/assetPlacement', () => ({
  reconcilePlacementOnLinkOrThrow: reconcileMock,
}));

vi.mock('../db/schema', () => ({
  discoveryProfiles: { id: 'discoveryProfiles.id' },
  discoveryJobs: { id: 'discoveryJobs.id', status: 'discoveryJobs.status' },
  discoveredAssets: {
    id: 'discoveredAssets.id',
    orgId: 'discoveredAssets.orgId',
    siteId: 'discoveredAssets.siteId',
    ipAddress: 'discoveredAssets.ipAddress',
    macAddress: 'discoveredAssets.macAddress',
    openPorts: 'discoveredAssets.openPorts',
    linkedDeviceId: 'discoveredAssets.linkedDeviceId',
    linkSource: 'discoveredAssets.linkSource',
    typeSource: 'discoveredAssets.typeSource',
    assetType: 'discoveredAssets.assetType',
    detectedAssetType: 'discoveredAssets.detectedAssetType',
    detectedTypeSource: 'discoveredAssets.detectedTypeSource',
    autoLinkSuppressedAt: 'discoveredAssets.autoLinkSuppressedAt',
    approvalStatus: 'discoveredAssets.approvalStatus'
  },
  deviceHardwareComponents: {
    deviceId: 'deviceHardwareComponents.deviceId',
    orgId: 'deviceHardwareComponents.orgId',
    componentType: 'deviceHardwareComponents.componentType',
    stale: 'deviceHardwareComponents.stale',
    attributes: 'deviceHardwareComponents.attributes',
  },
  networkTopology: {
    id: 'networkTopology.id',
    orgId: 'networkTopology.orgId',
    siteId: 'networkTopology.siteId',
    sourceType: 'networkTopology.sourceType',
    targetType: 'networkTopology.targetType',
    connectionType: 'networkTopology.connectionType'
  },
  networkBaselines: {
    id: 'networkBaselines.id',
    orgId: 'networkBaselines.orgId',
    siteId: 'networkBaselines.siteId',
    lastScanJobId: 'networkBaselines.lastScanJobId'
  },
  networkKnownGuests: {},
  networkChangeEvents: {
    $inferInsert: {}
  },
  organizations: {},
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    deviceRole: 'devices.deviceRole',
    deviceRoleSource: 'devices.deviceRoleSource',
    agentId: 'devices.agentId',
    status: 'devices.status',
    isEphemeral: 'devices.isEphemeral'
  },
  deviceNetwork: {
    deviceId: 'deviceNetwork.deviceId',
    macAddress: 'deviceNetwork.macAddress',
    ipAddress: 'deviceNetwork.ipAddress'
  }
}));

vi.mock('../services/assetApproval', () => ({
  normalizeMac: vi.fn(),
  buildApprovalDecision: vi.fn()
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

const agentRelayMock = {
  isAgentConnectedAnywhere: vi.fn(async () => true),
  dispatchCommandToAgent: vi.fn(async (): Promise<DispatchOutcome> => ({ status: 'sent', via: 'local' })),
};
vi.mock('../services/agentCommandRelay', () => ({
  isAgentConnectedAnywhere: agentRelayMock.isAgentConnectedAnywhere,
  dispatchCommandToAgent: agentRelayMock.dispatchCommandToAgent,
}));

vi.mock('../services/cronDue', () => ({
  isCronDue: vi.fn()
}));

vi.mock('../services/macVendorLookup', () => ({
  lookupMacVendor: vi.fn(),
  inferAssetTypeFromVendor: vi.fn()
}));

const { compareBaselineScanMock } = vi.hoisted(() => ({ compareBaselineScanMock: vi.fn(async (_input: unknown) => ({})) }));
vi.mock('../services/networkBaseline', () => ({
  buildEventFingerprint: vi.fn(() => 'fingerprint'),
  compareBaselineScan: compareBaselineScanMock
}));

vi.mock('../services/topology/identityDirty', () => ({ markTopologyIdentityDirty: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));

vi.mock('./networkBaselineWorker', () => ({
  enqueueBaselineComparison: vi.fn(async () => 'enqueued'),
  getNetworkBaselineQueue: vi.fn()
}));

// Learned networks (#12369 W03a): the site lock is a no-op and the gate's reads see a site that is not gated, so
// the real gate decides (row 1 included) and every case below takes today's unrestricted path. The phase-3
// profile read returns the phase-1 row, and the attempt record is the 'running' write through the same mocked
// update chain (its real SQL is proven in discoveryNetworkGate.integration.test.ts).
const networkGateMock = vi.hoisted(() => ({ phase1Profile: null as unknown }));
vi.mock('../services/learnedNetworks/siteLock', () => ({ lockSitesForNetworkGate: vi.fn(async () => {}) }));
vi.mock('../services/learnedNetworks/siteNetworks', () => ({
  loadSiteGateState: vi.fn(async () => ({ gated: false, assignedNetworkIds: [] })),
  loadNetworkSiteId: vi.fn(async () => null),
  loadNetworkGateways: vi.fn(async () => []),
}));
vi.mock('../services/learnedNetworks/snmpGrants', () => ({ loadUsableGrantGateways: vi.fn(async () => []) }));
vi.mock('../services/learnedNetworks/gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/learnedNetworks/gate')>();
  return {
    ...actual,
    gateProfileFromRow: (row: Parameters<typeof actual.gateProfileFromRow>[0]) => {
      networkGateMock.phase1Profile = row;
      return actual.gateProfileFromRow(row);
    },
  };
});
vi.mock('../services/learnedNetworks/attempt', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/learnedNetworks/attempt')>()),
  loadProfileForDispatch: vi.fn(async () => networkGateMock.phase1Profile),
  recordDispatchAttempt: vi.fn(async (_jobId: string, record: { agentId: string }) => {
    const now = new Date();
    await (mockDb.update as unknown as (table: unknown) => { set: (v: unknown) => { where: (w: unknown) => Promise<unknown> } })({})
      .set({ networkDispatch: record, agentId: record.agentId, status: 'running', startedAt: now, updatedAt: now })
      .where({});
    return true;
  }),
}));

import { db } from '../db';
import { buildApprovalDecision } from '../services/assetApproval';
import { inferAssetTypeFromVendor, lookupMacVendor } from '../services/macVendorLookup';
import { devices, discoveredAssets, deviceHardwareComponents } from '../db/schema';
import type { DiscoveredHostResult } from './discoveryWorker';

const { cleanupSpeculativeTopologyLinks, processResults, buildScanUpdateSet, __testables } = await import('./discoveryWorker') as typeof import('./discoveryWorker');

// Helper: build a chainable Drizzle-like mock that resolves to resolveValue
// when awaited directly (thenable) or via .limit() / .returning().
function makeSelectChain(
  resolveValue: unknown[],
  onWhere?: (condition: unknown) => unknown[] | void,
) {
  let currentValue = resolveValue;
  const chain: Record<string, unknown> = {};
  chain.from = () => chain;
  chain.where = (condition: unknown) => {
    const replacement = onWhere?.(condition);
    if (replacement) currentValue = replacement;
    return chain;
  };
  chain.limit = () => Promise.resolve(currentValue);
  chain.leftJoin = () => chain;
  chain.innerJoin = () => chain;
  chain.onConflictDoNothing = () => chain;
  chain.returning = () => Promise.resolve(resolveValue);
  // Make thenable so `await db.select().from().where()` (no .limit) works
  chain.then = (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
    Promise.resolve(currentValue).then(resolve, reject);
  return chain;
}

// True for the BMC-identity projection (`{deviceId: deviceHardwareComponents.deviceId}`)
// so a mock `select` implementation can special-case it without consuming the
// pre-existing FIFO NIC-query fixtures.
function isBmcProjection(selection: unknown): boolean {
  return typeof selection === 'object' && selection !== null && 'deviceId' in selection
    && (selection as { deviceId: unknown }).deviceId === deviceHardwareComponents.deviceId;
}

// A conditional-returning UPDATE result: awaitable directly (empty array,
// matching the old unconditional-update mocks) and also supports `.returning()`
// for the new gated auto-link write.
function updateResult() {
  return Object.assign(Promise.resolve([]), { returning: () => Promise.resolve([{ id: 'asset-1' }]) });
}

function collectSqlLeafStrings(node: unknown, seen = new Set<unknown>(), acc: string[] = []): string[] {
  if (typeof node === 'string') {
    acc.push(node);
    return acc;
  }
  if (node === null || typeof node !== 'object' || seen.has(node)) return acc;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectSqlLeafStrings(item, seen, acc);
    return acc;
  }
  const queryChunks = (node as { queryChunks?: unknown[] }).queryChunks;
  if (Array.isArray(queryChunks)) {
    for (const item of queryChunks) collectSqlLeafStrings(item, seen, acc);
  }
  return acc;
}

// Render a drizzle `sql` fragment to the exact query Postgres would receive
// (text + bound params), mirroring unifiSyncService.test.ts's renderSql.
//
// Unlike that file, `../db/schema` is mocked here with plain strings standing
// in for columns (see the vi.mock block above) rather than real PgColumn
// instances, so a column reference renders as an ordinary bound parameter
// (e.g. "discoveredAssets.typeSource" as $1) instead of a quoted identifier
// ("discovered_assets"."type_source"). That still pins everything that
// matters for these tests: which column is the CASE subject, the
// (source, rank) ladder in order, the writing classifier's own rank
// threshold, the proposed value, and which column is read back on the
// fallback arm — an inverted guard or wrong fallback column changes this
// output. The real column-identifier rendering is covered by
// unifiSyncService.test.ts, which imports the actual schema.
function renderSqlQuery(value: unknown): { sql: string; params: unknown[] } {
  const { sql, params } = new PgDialect().sqlToQuery(value as never);
  return { sql, params };
}

// The (source, rank) ladder, in precedence order — mirrors
// DISCOVERED_ASSET_DETECTION_SOURCES / DETECTION_SOURCE_RANK in
// discoveredAssetClassification.ts. Every buildClassificationWrite() guard
// embeds this same sequence as the stored-rank CASE's arms.
const RANK_LADDER_PARAMS = ['vendor_oui', 10, 'agent_scan', 20, 'unifi_controller', 30];

// asset_type yields to BOTH axes: a manual pin always wins (first `when`), and
// among classifiers only an equal-or-stronger source may overwrite (second
// `when`), falling back to the existing asset_type column when outranked.
const ASSET_TYPE_CASE_SQL =
  'case when $1 = \'manual\' then $2 when case $3 when $4 then $5 when $6 then $7 when $8 then $9 else 0 end <= $10 then $11 else $12 end';
function assetTypeCaseParams(proposed: string, writerRank: number): unknown[] {
  return [
    'discoveredAssets.typeSource',
    'discoveredAssets.assetType',
    'discoveredAssets.detectedTypeSource',
    ...RANK_LADDER_PARAMS,
    writerRank,
    proposed,
    'discoveredAssets.assetType',
  ];
}

// detected_asset_type ignores the manual axis but still respects precedence,
// falling back to the existing detected_asset_type column when outranked.
const DETECTED_ASSET_TYPE_CASE_SQL =
  'case when case $1 when $2 then $3 when $4 then $5 when $6 then $7 else 0 end <= $8 then $9 else $10 end';
function detectedAssetTypeCaseParams(proposed: string, writerRank: number): unknown[] {
  return [
    'discoveredAssets.detectedTypeSource',
    ...RANK_LADDER_PARAMS,
    writerRank,
    proposed,
    'discoveredAssets.detectedAssetType',
  ];
}

// detected_type_source: same rank guard, proposed value is always the source
// itself (a bound literal, cast to the enum), falling back to the existing
// detected_type_source column when outranked.
const DETECTED_TYPE_SOURCE_CASE_SQL =
  'case when case $1 when $2 then $3 when $4 then $5 when $6 then $7 else 0 end <= $8 then $9::discovered_asset_detection_source else $10 end';
function detectedTypeSourceCaseParams(source: string, writerRank: number): unknown[] {
  return [
    'discoveredAssets.detectedTypeSource',
    ...RANK_LADDER_PARAMS,
    writerRank,
    source,
    'discoveredAssets.detectedTypeSource',
  ];
}

describe('buildScanUpdateSet', () => {
  it('stamps status provenance on every scan sighting (spec §4.3)', () => {
    const set = buildScanUpdateSet({ isOnline: true, lastSeenAt: new Date() }, null) as Record<string, unknown>;
    expect(set.statusSource).toBe('scan');
    expect(set.statusObservedAt).toBeInstanceOf(Date);
  });
});

describe('processResults — type_source', () => {
  let capturedUpdateSet: Record<string, unknown> | null;
  let capturedInsertValues: Record<string, unknown> | null;
  // FIFO queue of resolved values for each successive db.select() call
  let selectQueue: unknown[][];
  let selectCallIndex: number;
  let capturedWherePredicates: unknown[];

  // Minimal host payload that exercises the asset upsert path
  const makeData = (hosts: DiscoveredHostResult[]) => ({
    type: 'process-results' as const,
    jobId: 'job-1',
    orgId: 'org-1',
    siteId: 'site-1',
    hosts,
    hostsScanned: hosts.length,
    hostsDiscovered: hosts.length,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    capturedUpdateSet = null;
    capturedInsertValues = null;
    selectQueue = [];
    selectCallIndex = 0;
    capturedWherePredicates = [];

    vi.mocked(buildApprovalDecision).mockReturnValue({ approvalStatus: 'pending', shouldAlert: false });

    vi.mocked(mockDb.select).mockImplementation((selection?: unknown) => {
      if (isBmcProjection(selection)) return makeSelectChain([]);
      return makeSelectChain(selectQueue[selectCallIndex++] ?? [], (condition) => {
        capturedWherePredicates.push(condition);
      });
    });

    vi.mocked(mockDb.update).mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.set = (args: Record<string, unknown>) => {
        // Capture only the first update (the main asset upsert, not the later
        // approvalStatus update or auto-link update).
        if (capturedUpdateSet === null) capturedUpdateSet = args;
        return chain;
      };
      chain.where = () => updateResult();
      return chain;
    });

    vi.mocked(mockDb.insert).mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.values = (args: Record<string, unknown>) => {
        capturedInsertValues = args;
        return chain;
      };
      chain.onConflictDoNothing = () => chain;
      chain.returning = () => Promise.resolve([{ id: 'new-asset-id' }]);
      return chain;
    });
  });

  // Standard select-call ordering for processResults (no profileId supplied):
  //  [0] job status
  //  [1] profileId from job  (since no profileId in data)
  //  [2] org partnerId
  //  [3] scanned-existing assets (thenable, no .limit)
  //  [4] monitored assets       (thenable, no .limit)
  //  [5] network baseline
  //  [6] per-host existing asset  ← seeded per test
  //  [7] linkedDeviceId (if existing)
  //  [8] auto-link match
  const baseSelectQueue = () => [
    [{ status: 'running', orgId: 'org-1', siteId: 'site-1', profileId: null }],   // [0] job row — non-cancelled, same org and site as the payload
    [],                         // [1] profileId from job — none
    [{ partnerId: null }],      // [2] org — no partner → no known-guests query
    [],                         // [3] scanned-existing assets
    [],                         // [4] monitored assets
    [{ id: 'baseline-1' }],    // [5] network baseline — exists, skip insert
  ];

  it('preserves asset_type but updates detected_asset_type when type_source=manual', async () => {
    selectQueue = [
      ...baseSelectQueue(),
      [{ id: 'asset-1', typeSource: 'manual', detectedTypeSource: null }], // [6] existing asset
      [{ linkedDeviceId: null }],                  // [7] linkedDeviceId
      [],                                           // [8] auto-link
    ];

    await processResults(makeData([
      { ip: '192.168.1.50', assetType: 'workstation', methods: [] },
    ]));

    expect(capturedUpdateSet).not.toBeNull();
    // asset_type is now ALWAYS present in the update set — the manual-vs-auto
    // decision moved entirely into SQL (#3187), evaluated against the real row
    // at write time rather than the JS-side `existing.typeSource` this test used
    // to branch on. What must still hold is that the guard's manual arm reads
    // back the existing asset_type unconditionally, so a manual pin is a no-op
    // against the real row regardless of what this scan proposed.
    const assetType = renderSqlQuery(capturedUpdateSet!.assetType);
    expect(assetType.sql).toBe(ASSET_TYPE_CASE_SQL);
    expect(assetType.params).toEqual(assetTypeCaseParams('workstation', 20));

    // detected_asset_type (what the scan sees) ignores the manual axis entirely
    // and is guarded only by rank against the stronger of the two classifiers.
    const detectedAssetType = renderSqlQuery(capturedUpdateSet!.detectedAssetType);
    expect(detectedAssetType.sql).toBe(DETECTED_ASSET_TYPE_CASE_SQL);
    expect(detectedAssetType.params).toEqual(detectedAssetTypeCaseParams('workstation', 20));

    // detected_type_source itself is written as 'agent_scan' (rank 20), guarded
    // by the same rank check.
    const detectedTypeSource = renderSqlQuery(capturedUpdateSet!.detectedTypeSource);
    expect(detectedTypeSource.sql).toBe(DETECTED_TYPE_SOURCE_CASE_SQL);
    expect(detectedTypeSource.params).toEqual(detectedTypeSourceCaseParams('agent_scan', 20));
  });

  it('updates asset_type normally when type_source=auto', async () => {
    selectQueue = [
      ...baseSelectQueue(),
      [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }], // [6] existing asset
      [{ linkedDeviceId: null }],                // [7] linkedDeviceId
      [],                                         // [8] auto-link
    ];

    await processResults(makeData([
      { ip: '192.168.1.51', assetType: 'printer', methods: [] },
    ]));

    expect(capturedUpdateSet).not.toBeNull();
    // Auto source: the SQL guard's manual arm reads back the existing column
    // (a no-op here since type_source isn't 'manual' on the real row), so the
    // rank-guard arm is what actually lets 'printer' through — same shape as
    // the manual-row test above, because the decision moved into SQL (#3187).
    const assetType = renderSqlQuery(capturedUpdateSet!.assetType);
    expect(assetType.sql).toBe(ASSET_TYPE_CASE_SQL);
    expect(assetType.params).toEqual(assetTypeCaseParams('printer', 20));

    // detected_asset_type is always written, guarded only by rank.
    const detectedAssetType = renderSqlQuery(capturedUpdateSet!.detectedAssetType);
    expect(detectedAssetType.sql).toBe(DETECTED_ASSET_TYPE_CASE_SQL);
    expect(detectedAssetType.params).toEqual(detectedAssetTypeCaseParams('printer', 20));
  });

  it('fresh insert sets type_source=auto and detected_asset_type', async () => {
    selectQueue = [
      ...baseSelectQueue(),
      [],  // [6] no existing asset
      [],  // [7] auto-link
    ];

    await processResults(makeData([
      { ip: '192.168.1.52', assetType: 'server', methods: [] },
    ]));

    expect(capturedInsertValues).not.toBeNull();
    expect(capturedInsertValues!.typeSource).toBe('auto');
    expect(capturedInsertValues!.detectedAssetType).toBe('server');
  });

  it('marks topology identity dirty when a scan creates a discovered asset (an SNMP target subject by IP)', async () => {
    const { markTopologyIdentityDirty } = await import('../services/topology/identityDirty');
    selectQueue = [...baseSelectQueue(), [], []];
    await processResults(makeData([{ ip: '192.168.1.60', assetType: 'switch', methods: [] }]));
    const data = makeData([]);
    expect(vi.mocked(markTopologyIdentityDirty)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(markTopologyIdentityDirty)).toHaveBeenCalledWith(expect.anything(), { orgId: data.orgId, siteId: data.siteId });
  });

  // #5998 review: a failed dirty mark leaves new SNMP subjects unresolved
  // until some other identity change; it must reach Sentry, not only a log.
  it('reports a failed topology identity dirty mark to Sentry and still completes the job', async () => {
    const { markTopologyIdentityDirty } = await import('../services/topology/identityDirty');
    const { captureException } = await import('../services/sentry');
    const failure = new Error('dirty mark failed');
    vi.mocked(markTopologyIdentityDirty).mockRejectedValueOnce(failure);
    selectQueue = [...baseSelectQueue(), [], []];
    await processResults(makeData([{ ip: '192.168.1.62', assetType: 'switch', methods: [] }]));
    expect(vi.mocked(captureException)).toHaveBeenCalledWith(failure);
  });

  // #15481: only a scan that did not scan ports leaves the stored ports alone.
  it.each([
    ['methods without a port scan', ['arp', 'ping'], undefined, 'kept'],
    ['methods with a port scan', ['ping', 'port_scan'], undefined, null],
    ['no methods (the agent uses its defaults)', [], undefined, null],
    ['a profile that is gone', null, undefined, null],
    ['an answer that carries ports after all', ['ping'], [], []],
    ['null in the answer', ['ping', 'port_scan'], null, 'kept'],
  ])('stored open ports after %s', async (_name, methods, openPorts, expected) => {
    selectQueue = [
      [{ status: 'running', orgId: 'org-1', siteId: 'site-1', profileId: 'profile-1' }], // job row
      methods ? [{ id: 'profile-1', subnets: [], methods }] : [],                        // profile
      [{ partnerId: null }], [], [], [{ id: 'baseline-1' }],                             // as baseSelectQueue
      [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }],                 // existing asset
      [{ linkedDeviceId: null }],
    ];

    await processResults({
      ...makeData([{ ip: '192.168.1.50', assetType: 'workstation', methods: ['ping'], ...(openPorts !== undefined ? { openPorts } : {}) }]),
      profileId: 'profile-1',
    });

    expect(capturedUpdateSet).not.toBeNull();
    if (expected === 'kept') expect(capturedUpdateSet).not.toHaveProperty('openPorts');
    else expect(capturedUpdateSet).toHaveProperty('openPorts', expected);
  });

  it('reads whether ports were scanned from the methods sent with the scan, not from the profile as it is now', async () => {
    for (const [sent, now, expected] of [[['ping'], ['ping', 'port_scan'], 'kept'], [['ping', 'port_scan'], ['ping'], null]] as const) {
      capturedUpdateSet = null;
      selectCallIndex = 0;
      selectQueue = [
        [{ status: 'running', orgId: 'org-1', siteId: 'site-1', profileId: 'profile-1', networkDispatch: {
          version: 1, mode: 'unrestricted', agentId: 'a', deviceId: 'd', allowedNetworkIds: [], allowedGatewayIds: [], decidedAt: 'x', methods: sent,
        } }],
        [{ id: 'profile-1', subnets: [], methods: now }],
        [{ partnerId: null }], [], [], [{ id: 'baseline-1' }],
        [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }],
        [{ linkedDeviceId: null }],
      ];
      await processResults({ ...makeData([{ ip: '192.168.1.50', assetType: 'workstation', methods: ['ping'] }]), profileId: 'profile-1' });
      if (expected === 'kept') expect(capturedUpdateSet).not.toHaveProperty('openPorts');
      else expect(capturedUpdateSet).toHaveProperty('openPorts', expected);
    }
  });

  it('merges a partial list into the stored ports and holds the stored scan type; a complete list does neither', async () => {
    const run = async (extra: Partial<DiscoveredHostResult>) => {
      capturedUpdateSet = null;
      selectCallIndex = 0;
      selectQueue = [
        ...baseSelectQueue(),
        [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }],
        [{ linkedDeviceId: null }],
      ];
      await processResults(makeData([{
        ip: '192.168.1.50', assetType: 'workstation', methods: ['port_scan'], openPorts: [{ port: 22, service: 'ssh' }], ...extra,
      }]));
      return capturedUpdateSet!;
    };

    const partial = await run({ openPortsPartial: true });
    const merge = renderSqlQuery(partial.openPorts);
    expect(merge.params).toContain('discoveredAssets.openPorts'); // reads the stored list
    expect(merge.params).toContain(JSON.stringify([{ port: 22, service: 'ssh' }]));
    expect(renderSqlQuery(partial.assetType).sql).not.toBe(ASSET_TYPE_CASE_SQL);

    // The type is held only where a port that was not tried may have changed it.
    for (const extra of [{ openPorts: null }, { openPortsPartial: true, snmpData: { sysDescr: 'x' } }, { openPortsPartial: true, assetType: 'server' }] as const) {
      expect(renderSqlQuery((await run(extra)).assetType).sql).toBe(ASSET_TYPE_CASE_SQL);
    }

    const complete = await run({});
    expect(complete.openPorts).toEqual([{ port: 22, service: 'ssh' }]);
    expect(renderSqlQuery(complete.assetType).sql).toBe(ASSET_TYPE_CASE_SQL);
  });

  it('does not mark topology identity dirty when a scan only refreshes existing assets', async () => {
    const { markTopologyIdentityDirty } = await import('../services/topology/identityDirty');
    selectQueue = [...baseSelectQueue(), [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }], [{ linkedDeviceId: null }], []];
    await processResults(makeData([{ ip: '192.168.1.61', assetType: 'switch', methods: [] }]));
    expect(vi.mocked(markTopologyIdentityDirty)).not.toHaveBeenCalled();
  });

  describe('the job row decides the org and site a result is stored under', () => {
    const jobRow = (overrides: Record<string, unknown> = {}) =>
      [{ status: 'running', orgId: 'org-1', siteId: 'site-1', profileId: 'profile-1', ...overrides }];

    it('stores a result whose payload org and site match the job row', async () => {
      selectQueue = [jobRow(), ...baseSelectQueue().slice(1), [], []];
      const out = await processResults({ ...makeData([{ ip: '192.168.1.70', assetType: 'server', methods: [] }]), profileId: 'profile-1' });
      expect(capturedInsertValues).not.toBeNull();
      expect(capturedInsertValues!.orgId).toBe('org-1');
      expect(capturedInsertValues!.siteId).toBe('site-1');
      expect(out.newAssets).toBe(1);
    });

    it.each([
      ['a payload org that differs from the job row', jobRow({ orgId: 'org-2' }), {}],
      ['a payload site that differs from the job row', jobRow({ siteId: 'site-9' }), {}],
      ['a payload profile that differs from the job row', jobRow(), { profileId: 'profile-other' }],
      ['a job id with no job row', [], {}],
    ])('refuses %s and writes nothing', async (_label, firstSelect, extra) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      selectQueue = [firstSelect as unknown[], ...baseSelectQueue().slice(1), [], []];
      const out = await processResults({ ...makeData([{ ip: '192.168.1.71', assetType: 'server', methods: [] }]), ...extra });
      expect(out).toMatchObject({ newAssets: 0, updatedAssets: 0 });
      expect(capturedInsertValues).toBeNull();
      expect(capturedUpdateSet).toBeNull();
      // Only the job row is read; no profile, org, asset or baseline read follows.
      expect(selectCallIndex).toBe(1);
      warn.mockRestore();
    });
  });

  describe('a cancel that lands while results are being stored', () => {
    // The job row's status, as the completion write sees it. The write matches
    // when its compiled WHERE would match this row in Postgres.
    let jobStatus: string;
    // This file's schema mock names columns by strings, so a column compiles
    // to a bound parameter ('discoveryJobs.status').
    function completionWriteMatches(where: unknown): boolean {
      const { sql, params } = new PgDialect().sqlToQuery(where as never);
      if (!params.includes('job-1')) return false;
      const value = (n: string | undefined) => params[Number(n) - 1];
      for (const [, left, right] of sql.matchAll(/\$(\d+) <> \$(\d+)/g)) {
        if (value(left) === 'discoveryJobs.status' && jobStatus === value(right)) return false;
      }
      for (const [, left, list] of sql.matchAll(/\$(\d+) in \(([^)]*)\)/g)) {
        if (value(left) !== 'discoveryJobs.status') continue;
        const allowed = [...(list ?? '').matchAll(/\$(\d+)/g)].map((m) => value(m[1]));
        if (!allowed.includes(jobStatus)) return false;
      }
      return true;
    }

    beforeEach(() => {
      jobStatus = 'running';
      vi.mocked(mockDb.update).mockImplementation(() => {
        let values: Record<string, unknown> = {};
        const chain: Record<string, unknown> = {};
        chain.set = (args: Record<string, unknown>) => { values = args; return chain; };
        chain.where = (where: unknown) => {
          if (values.status === 'completed' && completionWriteMatches(where)) jobStatus = 'completed';
          return updateResult();
        };
        return chain;
      });
    });

    it('a cancel before the completion write keeps the job cancelled', async () => {
      const { markTopologyIdentityDirty } = await import('../services/topology/identityDirty');
      // The operator cancels after the start-of-processing read and before the completion write.
      vi.mocked(markTopologyIdentityDirty).mockImplementationOnce(async () => { jobStatus = 'cancelled'; });
      selectQueue = [...baseSelectQueue(), [], []];

      await processResults(makeData([{ ip: '192.168.1.80', assetType: 'switch', methods: [] }]));

      expect(jobStatus).toBe('cancelled');
    });

    it('a cancel after the completion write finds the job completed, which the cancel route refuses', async () => {
      selectQueue = [...baseSelectQueue(), [], []];

      await processResults(makeData([{ ip: '192.168.1.81', assetType: 'switch', methods: [] }]));
      expect(jobStatus).toBe('completed');
      // The cancel route only cancels a scheduled or running job (routes/discovery.ts).
      if (['scheduled', 'running'].includes(jobStatus)) jobStatus = 'cancelled';

      expect(jobStatus).toBe('completed');
    });
  });

  describe('the baseline comparison a scan owes', () => {
    // The baseline whose last scan is this job: the read of `network_baselines` by `last_scan_job_id`.
    const ownerTarget = { id: 'baseline-1', orgId: 'org-1', siteId: 'site-1' };
    const isOwnerRead = (selection: unknown) => typeof selection === 'object' && selection !== null
      && (selection as { siteId?: unknown }).siteId === 'networkBaselines.siteId';

    beforeEach(() => {
      vi.mocked(mockDb.select).mockImplementation((selection?: unknown) => {
        if (isBmcProjection(selection)) return makeSelectChain([]);
        if (isOwnerRead(selection)) return makeSelectChain([ownerTarget]);
        return makeSelectChain(selectQueue[selectCallIndex++] ?? []);
      });
    });

    it('runs inside the storing transaction, after the job is marked completed', async () => {
      const order: string[] = [];
      vi.mocked(mockDb.update).mockImplementation(() => {
        const chain: Record<string, unknown> = {};
        chain.set = (args: Record<string, unknown>) => {
          if (args.status === 'completed') order.push('job completed');
          return chain;
        };
        chain.where = () => updateResult();
        return chain;
      });
      compareBaselineScanMock.mockImplementationOnce(async () => { order.push('compared'); return {}; });
      selectQueue = [...baseSelectQueue(), [], []];

      const out = await processResults(makeData([{ ip: '192.168.1.90', assetType: 'server', methods: [] }]));

      expect(compareBaselineScanMock).toHaveBeenCalledTimes(1);
      expect(compareBaselineScanMock).toHaveBeenCalledWith({
        baselineId: 'baseline-1', orgId: 'org-1', siteId: 'site-1', jobId: 'job-1',
      });
      expect(order).toEqual(['job completed', 'compared']);
      // Nothing is left for a later job to compare.
      expect(out).not.toHaveProperty('baselineComparison');
    });

    it('a redelivered job that is already completed compares nothing again', async () => {
      // The comparison committed with the scan: the baseline was stamped after the job completed.
      vi.mocked(mockDb.select).mockImplementation((selection?: unknown) => {
        if (isBmcProjection(selection)) return makeSelectChain([]);
        if (isOwnerRead(selection)) return makeSelectChain([{ ...ownerTarget, lastScanAt: new Date('2026-12-09T10:00:05Z') }]);
        return makeSelectChain(selectQueue[selectCallIndex++] ?? []);
      });
      selectQueue = [[{
        status: 'completed', orgId: 'org-1', siteId: 'site-1', profileId: null, completedAt: new Date('2026-12-09T10:00:00Z'),
      }]];

      const out = await processResults(makeData([{ ip: '192.168.1.91', assetType: 'server', methods: [] }]));

      expect(compareBaselineScanMock).not.toHaveBeenCalled();
      expect(out).toMatchObject({ newAssets: 0, updatedAssets: 0 });
      expect(out).not.toHaveProperty('baselineComparison');
    });

    // A job an earlier release stored but whose queued comparison was never
    // added (it retried the whole job instead): the scan is completed, and the
    // baseline that launched it has not been compared since.
    it.each([
      ['never compared', null],
      ['last compared before this scan completed', new Date('2026-12-09T09:00:00Z')],
    ])('a redelivered completed job whose baseline was %s compares it, in its own savepoint, reporting no disappeared device', async (_label, lastScanAt) => {
      vi.mocked(mockDb.select).mockImplementation((selection?: unknown) => {
        if (isBmcProjection(selection)) return makeSelectChain([]);
        if (isOwnerRead(selection)) return makeSelectChain([{ ...ownerTarget, lastScanAt }]);
        return makeSelectChain(selectQueue[selectCallIndex++] ?? []);
      });
      let depthAtCompare = -1;
      compareBaselineScanMock.mockImplementationOnce(async () => { depthAtCompare = savepoint.depth; return {}; });
      selectQueue = [[{
        status: 'completed', orgId: 'org-1', siteId: 'site-1', profileId: null, completedAt: new Date('2026-12-09T10:00:00Z'),
      }]];

      const out = await processResults(makeData([{ ip: '192.168.1.94', assetType: 'server', methods: [] }]));

      expect(compareBaselineScanMock).toHaveBeenCalledTimes(1);
      expect(compareBaselineScanMock).toHaveBeenCalledWith({
        baselineId: 'baseline-1', orgId: 'org-1', siteId: 'site-1', jobId: 'job-1', reportDisappeared: false,
      });
      expect(depthAtCompare).toBe(1);
      expect(out).toMatchObject({ newAssets: 0, updatedAssets: 0 });
    });

    // A statement the comparison's helpers run on the ambient executor would
    // otherwise run on the storing transaction itself, where a failure the
    // catch handles still fails the scan's commit.
    it('runs in a savepoint of its own, with the catch outside it', async () => {
      let depthAtCompare = -1;
      compareBaselineScanMock.mockImplementationOnce(async () => { depthAtCompare = savepoint.depth; return {}; });
      selectQueue = [...baseSelectQueue(), [], []];

      await processResults(makeData([{ ip: '192.168.1.93', assetType: 'server', methods: [] }]));

      expect(depthAtCompare).toBe(1);
      expect(savepoint.depth).toBe(0);
    });

    it('a failed comparison is reported and the stored scan is kept', async () => {
      const { captureException } = await import('../services/sentry');
      const failure = new Error('comparison failed');
      compareBaselineScanMock.mockRejectedValueOnce(failure);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      selectQueue = [...baseSelectQueue(), [], []];

      const out = await processResults(makeData([{ ip: '192.168.1.92', assetType: 'server', methods: [] }]));

      expect(out.newAssets).toBe(1);
      expect(vi.mocked(captureException)).toHaveBeenCalledWith(failure);
      error.mockRestore();
    });
  });

  describe('SNMP identity ingest wiring', () => {
    const sysObjectId = '.1.3.6.1.4.1.253.8.62.1.37.1.4.1.1';
    const xeroxHost: DiscoveredHostResult = {
      ip: '192.168.1.53',
      mac: 'aa:bb:cc:11:22:33',
      assetType: 'printer',
      model: sysObjectId,
      methods: ['snmp'],
      snmpData: {
        sysObjectId,
        sysDescr: 'Xerox(R) C325 Color MFP; SS CXTGV.230.096, kernel 5.4.254-yocto-standard, All-N-1',
      },
    };

    beforeEach(() => {
      vi.mocked(lookupMacVendor).mockReturnValue('LEXMARK INTERNATIONAL, INC.');
    });

    it('inserts Xerox identity from SNMP instead of the NIC vendor or raw OID', async () => {
      selectQueue = [...baseSelectQueue(), [], []];

      await processResults(makeData([xeroxHost]));

      expect(lookupMacVendor).toHaveBeenCalledWith(xeroxHost.mac);
      expect(capturedInsertValues).not.toBeNull();
      expect.soft(capturedInsertValues!.manufacturer).toBe('Xerox');
      expect.soft(capturedInsertValues!.model).toBe('Xerox(R) C325 Color MFP');
    });

    it('binds resolved Xerox identity into the UPDATE manual guards without the raw OID', async () => {
      selectQueue = [
        ...baseSelectQueue(),
        [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }],
        [{ linkedDeviceId: null }],
        [],
      ];

      await processResults(makeData([xeroxHost]));

      expect(lookupMacVendor).toHaveBeenCalledWith(xeroxHost.mac);
      expect(capturedUpdateSet).not.toBeNull();
      const manufacturer = renderSqlQuery(capturedUpdateSet!.manufacturer);
      const model = renderSqlQuery(capturedUpdateSet!.model);
      expect(manufacturer.sql).toContain('case when');
      expect(model.sql).toContain('case when');
      expect.soft(manufacturer.params).toContain('Xerox');
      expect.soft(model.params).toContain('Xerox(R) C325 Color MFP');
      expect.soft(manufacturer.params).not.toContain(sysObjectId);
      expect.soft(model.params).not.toContain(sysObjectId);
    });
  });

  it('guards the device_role propagation on a manual asset type in SQL, not in JS', async () => {
    // The manual check used to be a JS decision made from the pre-read row. It
    // now rides in the statement's WHERE clause, because `type_source` can be
    // set by a user between that SELECT and this UPDATE. A mock can only prove
    // we built the right statement — assert the predicate is actually there.
    const updateCalls: Array<{ table: unknown; args: Record<string, unknown>; where: unknown }> = [];

    selectQueue = [
      ...baseSelectQueue(),
      [{ id: 'asset-1', typeSource: 'manual', detectedTypeSource: null }], // [6] existing — manual typeSource
      [{ linkedDeviceId: null }],                  // [7] not yet linked
      [{ deviceId: 'device-1' }],                  // [8] auto-link match found
    ];

    vi.mocked(mockDb.update).mockImplementation((table: unknown) => {
      const chain: Record<string, unknown> = {};
      let args: Record<string, unknown> = {};
      chain.set = (a: Record<string, unknown>) => { args = a; return chain; };
      chain.where = (w: unknown) => {
        updateCalls.push({ table, args, where: w });
        return updateResult();
      };
      return chain;
    });

    await processResults(makeData([
      { ip: '192.168.1.53', mac: 'aa:bb:cc:dd:ee:53', assetType: 'workstation', methods: [] },
    ]));

    const roleUpdate = updateCalls.find((c) => c.table === devices && 'deviceRole' in c.args);
    expect(roleUpdate).toBeDefined();
    // Postgres decides whether any row matches; the carve-outs must be in the
    // predicate we send. `../db/schema` is mocked here, so column references
    // render as bound params carrying their mock identity — assert on those.
    // The literal rendered SQL is pinned in the real-DB suite,
    // src/__tests__/integration/discoveredAssetDetectionSource.integration.test.ts.
    const where = renderSqlQuery(roleUpdate!.where);
    // Reads the ASSET's type_source, not the stale pre-read value.
    expect(where.params).toContain('discoveredAssets.typeSource');
    // ...and the device's own manual role is protected too — and so is an
    // 'ai' role a technician approved from a Fleet Design (W03 #5653). The
    // COALESCE keeps a NULL device_role_source (never set) counting as
    // non-manual, as the old IS DISTINCT FROM did.
    expect(where.params).toContain('devices.deviceRoleSource');
    expect(where.sql).toContain(`coalesce(`);
  });

  it('only lets discovery claim a device role nobody else owns — never an agent-detected one (#7971)', async () => {
    // A Windows Server with RDP/SMB and no SSH classifies as 'workstation' on
    // the agent's port scan. Its OS-derived role ('server', source 'auto') must
    // outrank that guess. The guard is a POSITIVE allowlist in the statement:
    // discovery may overwrite only its own earlier write ('discovery') or an
    // agent-sourced row that still carries no role ('auto' + 'unknown'). Any
    // other source — manual, ai, or a source added later — is left alone.
    const updateCalls: Array<{ table: unknown; args: Record<string, unknown>; where: unknown }> = [];

    selectQueue = [
      ...baseSelectQueue(),
      [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }], // [6] existing
      [{ linkedDeviceId: null }],                                          // [7] not yet linked
      [{ deviceId: 'device-1' }],                                          // [8] auto-link match found
    ];

    vi.mocked(mockDb.update).mockImplementation((table: unknown) => {
      const chain: Record<string, unknown> = {};
      let args: Record<string, unknown> = {};
      chain.set = (a: Record<string, unknown>) => { args = a; return chain; };
      chain.where = (w: unknown) => {
        updateCalls.push({ table, args, where: w });
        return updateResult();
      };
      return chain;
    });

    await processResults(makeData([
      { ip: '192.168.1.54', mac: 'aa:bb:cc:dd:ee:54', assetType: 'workstation', methods: [] },
    ]));

    const roleUpdate = updateCalls.find((c) => c.table === devices && 'deviceRole' in c.args);
    expect(roleUpdate).toBeDefined();
    const where = renderSqlQuery(roleUpdate!.where);
    expect(where.params).toContain('devices.deviceRoleSource');
    // Pin the whole clause, not loose substrings: dropping the role conjunct or
    // turning the inner `and` into `or` must fail here, and each placeholder
    // must bind the right column.
    const normalized = where.sql.replace(/\s+/g, ' ');
    const clause = normalized.match(
      /\(coalesce\(\$(\d+), 'auto'\) = 'discovery' or \(coalesce\(\$(\d+), 'auto'\) = 'auto' and coalesce\(\$(\d+), 'unknown'\) = 'unknown'\)\)/,
    );
    expect(clause).not.toBeNull();
    const [, srcA, srcB, role] = clause!;
    expect(where.params[Number(srcA) - 1]).toBe('devices.deviceRoleSource');
    expect(where.params[Number(srcB) - 1]).toBe('devices.deviceRoleSource');
    expect(where.params[Number(role) - 1]).toBe('devices.deviceRole');
    // The old deny-list let an 'auto' role through; it must be gone.
    expect(where.sql).not.toContain(`not in ('manual', 'ai')`);
  });

  it('reconciles placement in automatic mode inside the same savepoint as the auto-link write (#8134)', async () => {
    selectQueue = [
      ...baseSelectQueue(),
      [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }], // [6] existing
      [{ linkedDeviceId: null }],                                          // [7] not yet linked
      [{ deviceId: 'device-1' }],                                          // [8] auto-link match found
    ];
    vi.mocked(mockDb.update).mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.set = () => chain;
      chain.where = () => updateResult();
      return chain;
    });

    await processResults(makeData([
      { ip: '192.168.1.55', mac: 'aa:bb:cc:dd:ee:55', assetType: 'workstation', methods: [] },
    ]));

    expect(mockDb.transaction).toHaveBeenCalled();
    expect(reconcileMock).toHaveBeenCalledWith(expect.objectContaining({
      discoveredAssetId: 'asset-1', deviceId: 'device-1', mode: 'automatic', executor: mockDb,
    }));
  });

  it('does not auto-link a same-MAC/private-IP device from a sibling site', async () => {
    selectQueue = [
      ...baseSelectQueue(),
      [], // [6] no existing asset in this site
    ];

    const updatePayloads: Record<string, unknown>[] = [];
    vi.mocked(mockDb.update).mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.set = (args: Record<string, unknown>) => {
        updatePayloads.push(args);
        return chain;
      };
      chain.where = () => updateResult();
      return chain;
    });

    vi.mocked(mockDb.select).mockImplementation((selection?: unknown) => {
      if (isBmcProjection(selection)) return makeSelectChain([]);
      const callIndex = selectCallIndex++;
      const initialRows = callIndex === 7
        ? [{ deviceId: 'sibling-site-device' }]
        : (selectQueue[callIndex] ?? []);
      return makeSelectChain(initialRows, (condition) => {
        capturedWherePredicates.push(condition);
        if (callIndex !== 7) return;
        const leaves = collectSqlLeafStrings(condition);
        return leaves.includes('devices.siteId') && leaves.includes('site-1')
          ? []
          : initialRows;
      });
    });

    await processResults(makeData([
      {
        ip: '192.168.1.53',
        mac: 'aa:bb:cc:dd:ee:ff',
        assetType: 'unknown',
        methods: [],
      },
    ]));

    expect(updatePayloads).not.toContainEqual(expect.objectContaining({
      linkedDeviceId: 'sibling-site-device',
    }));
    const allWhereLeaves = capturedWherePredicates.flatMap((condition) => collectSqlLeafStrings(condition));
    expect(allWhereLeaves).toContain('devices.siteId');
    expect(allWhereLeaves).toContain('site-1');
  });

  it('clears a stale cross-site link before applying the current scan result', async () => {
    selectQueue = [
      ...baseSelectQueue(),
      [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }],
      [{ linkedDeviceId: 'sibling-site-device', linkedDeviceSiteId: 'site-2' }],
      [],
    ];

    const updatePayloads: Record<string, unknown>[] = [];
    vi.mocked(mockDb.update).mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.set = (args: Record<string, unknown>) => {
        updatePayloads.push(args);
        return chain;
      };
      chain.where = () => updateResult();
      return chain;
    });

    await processResults(makeData([
      { ip: '192.168.1.54', assetType: 'unknown', methods: [] },
    ]));

    expect(updatePayloads).toContainEqual(expect.objectContaining({
      linkedDeviceId: null,
      linkSource: null,
    }));
    expect(buildApprovalDecision).toHaveBeenCalled();
  });

  it('unlink-then-rescan: suppresses auto-link until manually re-linked, then resumes', async () => {
    // Three phases against the SAME MAC/IP, each a separate processResults()
    // call (i.e. a separate worker run). updatesByPhase[n] collects every
    // `.set(...)` payload written during phase n.
    const updatesByPhase: Record<string, unknown>[][] = [[], [], []];
    let phase = 0;
    vi.mocked(mockDb.update).mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.set = (args: Record<string, unknown>) => {
        updatesByPhase[phase]!.push(args);
        return chain;
      };
      chain.where = () => updateResult();
      return chain;
    });

    // assetType deliberately maps to 'unknown' (not in mapAssetType's table) so
    // device-role propagation never fires — irrelevant to this test and would
    // otherwise require mocking an extra select per phase.
    const host: DiscoveredHostResult = {
      ip: '192.168.1.60',
      mac: 'aa:bb:cc:dd:ee:60',
      assetType: 'unrecognized-type',
      methods: [],
    };

    // ── Phase 1 (first worker run): fresh asset, MAC/IP matches an enrolled
    // device — auto-link writes linkedDeviceId + link_source:'auto'. ──
    phase = 0;
    selectCallIndex = 0;
    selectQueue = [
      ...baseSelectQueue(),
      [],                          // [6] no existing asset yet
      [{ deviceId: 'device-1' }],  // [7] auto-link match found
    ];
    await processResults(makeData([host]));

    expect(updatesByPhase[0]).toContainEqual(expect.objectContaining({
      linkedDeviceId: 'device-1',
      linkSource: 'auto',
    }));

    // ── Phase 2: simulate a manual unlink directly on the fixture — the
    // route under test elsewhere sets these; here we're only testing the
    // WORKER's read of that state. Rescanning the identical MAC/IP match
    // must skip the auto-linker entirely: no match query attempted, no
    // re-link write, row stays unlinked. ──
    phase = 1;
    selectCallIndex = 0;
    selectQueue = [
      ...baseSelectQueue(),
      [{
        id: 'new-asset-id',
        typeSource: 'auto',
        autoLinkSuppressedAt: new Date('2026-08-08T00:00:00Z'),
      }],                                                     // [6] existing, suppressed
      [{ linkedDeviceId: null, linkedDeviceSiteId: null }],    // [7] currentAsset — unlinked
      // Deliberately no [8]: if the worker still queried for a match while
      // suppressed, it would consume this slot and find no seeded rows — but
      // the real assertion is that NO re-link write happens below.
    ];
    await processResults(makeData([host]));

    expect(updatesByPhase[1]).not.toContainEqual(expect.objectContaining({ linkSource: 'auto' }));
    expect(
      updatesByPhase[1]!.some((u) => 'linkedDeviceId' in u && u.linkedDeviceId != null)
    ).toBe(false);

    // ── Phase 3: simulate what a manual re-link does — clears
    // auto_link_suppressed_at back to null. Rescanning the SAME MAC/IP match
    // now succeeds again: auto-linking resumes. ──
    phase = 2;
    selectCallIndex = 0;
    selectQueue = [
      ...baseSelectQueue(),
      [{ id: 'new-asset-id', typeSource: 'auto', autoLinkSuppressedAt: null }], // [6] existing, suppression cleared
      [{ linkedDeviceId: null, linkedDeviceSiteId: null }],                     // [7] currentAsset — still unlinked
      [{ deviceId: 'device-1' }],                                              // [8] auto-link match found again
    ];
    await processResults(makeData([host]));

    expect(updatesByPhase[2]).toContainEqual(expect.objectContaining({
      linkedDeviceId: 'device-1',
      linkSource: 'auto',
    }));
  });

  // Nested inside `processResults — type_source` (rather than a sibling
  // top-level describe) so these tests can reuse the outer beforeEach's
  // harness — selectQueue/capturedUpdateSet/capturedInsertValues and the
  // default mockDb.select/update/insert wiring — without duplicating it.
  describe('processResults — classifier precedence (#3187)', () => {
    it('writes none of the three type columns when this scan has no opinion (unclassified agent, no vendor match)', async () => {
      // Headline regression: before #3187 an unrecognised agent type with no
      // vendor fallback still round-tripped through buildClassificationWrite
      // (or its precursor) and stamped 'unknown' back over a better answer.
      // With no classification at all, none of the three columns should be
      // touched in the update set.
      selectQueue = [
        ...baseSelectQueue(),
        [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }], // [6] existing asset
        [{ linkedDeviceId: null }],                                          // [7] linkedDeviceId
        [],                                                                    // [8] auto-link (no mac/ip match)
      ];

      await processResults(makeData([
        { ip: '192.168.1.60', assetType: 'unknown', methods: [] }, // no mac, no manufacturer
      ]));

      expect(capturedUpdateSet).not.toBeNull();
      expect(capturedUpdateSet).not.toHaveProperty('assetType');
      expect(capturedUpdateSet).not.toHaveProperty('detectedAssetType');
      expect(capturedUpdateSet).not.toHaveProperty('detectedTypeSource');
    });

    it('an agent-classified host writes detected_type_source as a guarded SQL CASE on the update path', async () => {
      selectQueue = [
        ...baseSelectQueue(),
        [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }], // [6] existing asset
        [{ linkedDeviceId: null }],                                          // [7] linkedDeviceId
        [],                                                                    // [8] auto-link
      ];

      await processResults(makeData([
        { ip: '192.168.1.61', assetType: 'server', methods: [] }, // agent recognised this host
      ]));

      expect(capturedUpdateSet).not.toBeNull();
      const detectedTypeSource = renderSqlQuery(capturedUpdateSet!.detectedTypeSource);
      expect(detectedTypeSource.sql).toBe(DETECTED_TYPE_SOURCE_CASE_SQL);
      expect(detectedTypeSource.params).toEqual(detectedTypeSourceCaseParams('agent_scan', 20));
    });

    it('an agent-classified host stamps detected_type_source=agent_scan as a plain value on a fresh insert', async () => {
      selectQueue = [
        ...baseSelectQueue(),
        [], // [6] no existing asset
        [], // [7] auto-link
      ];

      await processResults(makeData([
        { ip: '192.168.1.62', assetType: 'server', methods: [] },
      ]));

      expect(capturedInsertValues).not.toBeNull();
      expect(capturedInsertValues!.assetType).toBe('server');
      expect(capturedInsertValues!.detectedAssetType).toBe('server');
      expect(capturedInsertValues!.detectedTypeSource).toBe('agent_scan');
    });

    it('a host the agent could not classify but whose manufacturer maps via OUI stamps detected_type_source=vendor_oui on a fresh insert', async () => {
      vi.mocked(inferAssetTypeFromVendor).mockReturnValue('access_point' as never);

      selectQueue = [
        ...baseSelectQueue(),
        [], // [6] no existing asset
        [], // [7] auto-link
      ];

      await processResults(makeData([
        {
          ip: '192.168.1.63',
          assetType: 'unknown', // agent has no opinion
          manufacturer: 'Ruckus Wireless', // vendor is single-purpose enough to infer from
          methods: [],
        },
      ]));

      expect(capturedInsertValues).not.toBeNull();
      expect(capturedInsertValues!.assetType).toBe('access_point');
      expect(capturedInsertValues!.detectedAssetType).toBe('access_point');
      expect(capturedInsertValues!.detectedTypeSource).toBe('vendor_oui');
    });

    it('never propagates this scan\'s own guess — device_role is read back out of the asset row', async () => {
      // The row was already classified by the UniFi controller (rank 30). This
      // scan can only offer a vendor_oui guess (rank 10), which the asset write's
      // SQL guard rejects. The device_role write must NOT carry that rejected
      // guess, or the OUI value would leak onto the linked device and reintroduce
      // the flap one table over (#3187).
      //
      // It does not do that by skipping the write from JS — a pre-read decision
      // can go stale. It writes a SUBQUERY that reads whatever the asset row
      // actually settled on, so the device converges on the winning value no
      // matter which classifier won.
      vi.mocked(inferAssetTypeFromVendor).mockReturnValue('access_point' as never);

      const updateCalls: Array<{ table: unknown; args: Record<string, unknown> }> = [];
      vi.mocked(mockDb.update).mockImplementation((table: unknown) => {
        const chain: Record<string, unknown> = {};
        chain.set = (args: Record<string, unknown>) => {
          updateCalls.push({ table, args });
          return chain;
        };
        chain.where = () => updateResult();
        return chain;
      });

      selectQueue = [
        ...baseSelectQueue(),
        [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: 'unifi_controller' }], // [6] existing — UniFi already won this row
        [{ linkedDeviceId: null }],                                                        // [7] not yet linked
        [{ deviceId: 'device-1' }],                                                        // [8] auto-link match found
      ];

      await processResults(makeData([
        {
          ip: '192.168.1.64',
          mac: 'aa:bb:cc:11:22:33',
          assetType: 'unknown',
          manufacturer: 'Ruckus Wireless',
          methods: [],
        },
      ]));

      const roleUpdate = updateCalls.find((c) => c.table === devices && 'deviceRole' in c.args);
      expect(roleUpdate).toBeDefined();

      const value = renderSqlQuery(roleUpdate!.args.deviceRole);
      // Reads the asset's settled type (schema is mocked, so the column renders
      // as a bound param carrying its mock identity)...
      expect(value.sql).toContain('select');
      expect(value.params).toContain('discoveredAssets.assetType');
      // ...and never carries the guess this scan proposed.
      expect(value.params).not.toContain('access_point');

      // Sanity check the harness actually exercised the auto-link branch (so a
      // vacuously-empty updateCalls list — e.g. from a wiring mistake — would
      // fail loudly here instead of the assertions above passing for the wrong
      // reason).
      const assetTableUpdates = updateCalls.filter((c) => c.table === discoveredAssets);
      expect(assetTableUpdates.length).toBeGreaterThan(0);
    });

    it('propagates device_role for a classified host, scoped to the asset this scan just wrote', async () => {
      // The negative tests above only prove the guard is in the predicate.
      // Nothing proved the happy path actually fires, stamps the right source,
      // and scopes the value subquery to THIS asset — a regression that dropped
      // the id binding would silently read some other row's type.
      const updateCalls: Array<{ table: unknown; args: Record<string, unknown> }> = [];
      vi.mocked(mockDb.update).mockImplementation((table: unknown) => {
        const chain: Record<string, unknown> = {};
        chain.set = (args: Record<string, unknown>) => {
          updateCalls.push({ table, args });
          return chain;
        };
        chain.where = () => updateResult();
        return chain;
      });

      selectQueue = [
        ...baseSelectQueue(),
        [{ id: 'asset-1', typeSource: 'auto', detectedTypeSource: null }], // [6] existing — nothing has claimed it
        [{ linkedDeviceId: null }],                                          // [7] not yet linked
        [{ deviceId: 'device-1' }],                                          // [8] auto-link match found
      ];

      await processResults(makeData([
        {
          ip: '192.168.1.65',
          mac: 'aa:bb:cc:44:55:66', // required for auto-link to run
          assetType: 'printer',     // agent-classified
          methods: [],
        },
      ]));

      const roleUpdate = updateCalls.find((c) => c.table === devices && 'deviceRole' in c.args);
      expect(roleUpdate).toBeDefined();
      expect(roleUpdate!.args.deviceRoleSource).toBe('discovery');

      const value = renderSqlQuery(roleUpdate!.args.deviceRole);
      expect(value.sql).toContain('select');
      expect(value.params).toContain('discoveredAssets.assetType');
      // Bound to the asset row this iteration upserted, not an unscoped read.
      expect(value.params).toContain('discoveredAssets.id');
      expect(value.params).toContain('asset-1');
    });
  });
});

describe('cleanupSpeculativeTopologyLinks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deletes speculative discovered-asset topology links for a site', async () => {
    vi.mocked(db.delete).mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'edge-1' }, { id: 'edge-2' }])
      })
    } as any);

    const deleted = await cleanupSpeculativeTopologyLinks('org-1', 'site-1');

    expect(deleted).toBe(2);
    expect(vi.mocked(db.delete)).toHaveBeenCalledWith(expect.anything());
    // M2 D5: tagged as legacy collector absence around the DELETE, then cleared.
    const settings = vi.mocked(mockDb.execute).mock.calls.map(([query]) => new PgDialect().sqlToQuery(query as never).sql);
    expect(settings).toEqual([expect.stringContaining("'breeze.topology_delete_cause', 'collector_absence', true"), expect.stringContaining("'breeze.topology_delete_cause', '', true")]);
    expect(vi.mocked(mockDb.execute).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(db.delete).mock.invocationCallOrder[0]!);
    expect(vi.mocked(mockDb.execute).mock.invocationCallOrder[1]).toBeGreaterThan(vi.mocked(db.delete).mock.invocationCallOrder[0]!);
  });
});

describe('processDispatchScan (wave 3.5b #4084 — dispatch via facade)', () => {
  // Requested-agent path: profile select, then validateRequestedAgentForDiscovery's
  // devices select. Supplying data.agentId means the `if (!agentId)` site-auto
  // devices lookup never runs, keeping the select queue to exactly these two.
  const DATA = {
    type: 'dispatch-scan' as const,
    jobId: 'job-1',
    profileId: 'profile-1',
    orgId: 'org-1',
    siteId: 'site-1',
    agentId: 'agent-1',
  };
  const JOB_ROW_SCHEDULED = { status: 'scheduled', orgId: 'org-1', siteId: 'site-1' };
  const PROFILE_ROW = { id: 'profile-1', orgId: DATA.orgId, siteId: DATA.siteId };
  const VALID_AGENT_ROW = { agentId: 'agent-1', orgId: 'org-1', siteId: 'site-1', status: 'online' };

  let selectQueue: unknown[][];
  let selectCallIndex: number;
  let updateLog: Array<{ payload: Record<string, unknown> }>;

  beforeEach(() => {
    vi.clearAllMocks();
    selectQueue = [[JOB_ROW_SCHEDULED], [PROFILE_ROW], [VALID_AGENT_ROW]];
    selectCallIndex = 0;
    updateLog = [];

    vi.mocked(mockDb.select).mockImplementation(() =>
      makeSelectChain(selectQueue[selectCallIndex++] ?? [])
    );
    vi.mocked(mockDb.update).mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.set = (payload: Record<string, unknown>) => {
        updateLog.push({ payload });
        return chain;
      };
      chain.where = () => Promise.resolve([]);
      return chain;
    });

    agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(true);
    agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'sent', via: 'local' });
  });

  it('marks the job failed with "No online agent available for this site" (byte-identical to today) when no agent is connected anywhere, without calling dispatch', async () => {
    agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await __testables.processDispatchScan(DATA);

    expect(result).toEqual({ dispatched: false, agentId: null, durationMs: expect.any(Number) });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(updateLog.some((u) => (u.payload.errors as { message: string } | undefined)?.message === 'No online agent available for this site')).toBe(true);
    warn.mockRestore();
  });

  it('flips the job to running when the outcome is sent', async () => {
    const result = await __testables.processDispatchScan(DATA);

    expect(result).toEqual({ dispatched: true, agentId: 'agent-1', durationMs: expect.any(Number) });
    expect(updateLog.some((u) => u.payload.status === 'running')).toBe(true);
  });

  it('marks the job failed with "Failed to send command to agent" (today\'s message) when the outcome is offline', async () => {
    agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'offline' });

    const result = await __testables.processDispatchScan(DATA);

    expect(result).toEqual({ dispatched: false, agentId: 'agent-1', durationMs: expect.any(Number) });
    expect(updateLog.some((u) => (u.payload.errors as { message: string } | undefined)?.message === 'Failed to send command to agent')).toBe(true);
  });

  it('marks the job failed naming the outcome when indeterminate', async () => {
    agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'indeterminate' });

    const result = await __testables.processDispatchScan(DATA);

    expect(result).toEqual({ dispatched: false, agentId: 'agent-1', durationMs: expect.any(Number) });
    expect(updateLog.some((u) => {
      const message = (u.payload.errors as { message?: string } | undefined)?.message;
      return typeof message === 'string' && /dispatch outcome indeterminate/i.test(message);
    })).toBe(true);
  });

  // The cancel route can only best-effort remove the queued BullMQ dispatch;
  // a job already picked up for processing when cancel ran still reaches
  // here. The worker must not decrypt SNMP credentials, dispatch to the
  // agent, or overwrite the operator's 'cancelled' status.
  it('skips dispatch entirely when the job was cancelled before the worker picked it up', async () => {
    selectQueue = [[{ status: 'cancelled' }]];
    selectCallIndex = 0;

    const result = await __testables.processDispatchScan(DATA);

    expect(result).toEqual({ dispatched: false, agentId: null, durationMs: expect.any(Number) });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(agentRelayMock.isAgentConnectedAnywhere).not.toHaveBeenCalled();
    expect(updateLog).toEqual([]);
  });
});
