import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { discoveryRoutes } from './discovery';
import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { isRedisAvailable } from '../services/redis';
import { decryptSecret, isEncryptedSecret } from '../services/secretCrypto';
import { writeRouteAudit } from '../services/auditEvents';
import { enqueueDiscoveryScanAfterCommit, getDiscoveryQueue } from '../jobs/discoveryWorker';
import { createDiscoveryJobIfIdle } from '../services/discoveryJobCreation';
import { networkTopology, topologyLayout, discoveredAssets, sites } from '../db/schema';
import { moveDiscoveredAssetsToSite } from '../services/discoveredAssetSiteMove';
import { withHostTimeZone } from '../testUtils/hostTimeZone';
import {
  findLinkPlacementConflict,
  PlacementConcurrentUpdateError,
  PlacementLinkConflictError,
  reconcilePlacementOnLinkOrThrow,
} from '../services/assetPlacement';
import { lockSitesForNetworkGate } from '../services/learnedNetworks/siteLock';
import { lockProfileForSave } from '../services/learnedNetworks/profileSaveLock';
import {
  applySnmpGrantRulesOnSave,
  assertProfileNetworkAssignable,
  ProfileNetworkNotAssignableError,
} from '../services/learnedNetworks/snmpGrants';

// W01 (spec §4.4): the route now derives `reachability` through the batched
// loader. The derivation is pinned by services/assetReachability.test.ts; this
// suite owns the WIRING, so the loader is mocked and driven per-test rather
// than teaching this file's db chain rig three more query shapes.
const reachabilityByAsset = new Map<string, unknown>();
vi.mock('../services/assetReachabilityLoader', () => ({
  loadReachability: vi.fn(async () => reachabilityByAsset),
  loadReachabilityInputs: vi.fn(async () => new Map()),
}));

vi.mock('../services', () => ({}));

// The site-move service is pinned by services/discoveredAssetSiteMove.test.ts;
// this suite owns the route gate (org + site allowlist) and the wiring.
vi.mock('../services/discoveredAssetSiteMove', () => ({
  moveDiscoveredAssetsToSite: vi.fn(),
  DiscoveredAssetSiteMoveError: class DiscoveredAssetSiteMoveError extends Error {
    constructor(public code: string, message: string) { super(message); }
  },
}));

// Learned networks W03b: the lock order and the grant rules are proven on real Postgres
// (discoverySnmpGrants.integration.test.ts). Here the site lock and the grant writers resolve, the pure
// predicates and the error class stay real, and lockProfileForSave returns the row the handler's unlocked
// profile read just returned (the last `limit()` a describe's limitSelect resolved), unless a test overrides it.
const profileSaveRig = vi.hoisted(() => ({ lastLimitRows: [] as unknown[] }));
vi.mock('../services/learnedNetworks/siteLock', () => ({
  lockSitesForNetworkGate: vi.fn(async () => {}),
}));
vi.mock('../services/learnedNetworks/snmpGrants', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/learnedNetworks/snmpGrants')>(),
  applySnmpGrantRulesOnSave: vi.fn(async () => {}),
  assertProfileNetworkAssignable: vi.fn(async () => {}),
}));
vi.mock('../services/learnedNetworks/profileSaveLock', () => ({
  lockProfileForSave: vi.fn(async () => profileSaveRig.lastLimitRows[0] ?? null),
}));

// The service's authorization, real transaction/replay and cross-site node
// checks are exercised in topology-compatible-writes.integration.test.ts.
// Here preserve each legacy handler's payload and SQL-contract assertions.
vi.mock('../services/topology/writes', async (importOriginal) => ({ ...await importOriginal<typeof import('../services/topology/writes')>(), lockLegacyTopologySourceRows: vi.fn(async () => {}) }));
vi.mock('../services/topology/legacyWrites', () => ({
  withLegacyTopologyWrite: vi.fn(async (auth: any, permissions: any, scope: any, work: any) => work({ auth, permissions, scope })),
  requireLegacyLayoutNodes: vi.fn(async () => {}),
}));

vi.mock('../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeAuditEvent: vi.fn(),
  writeRouteAudit: vi.fn()
}));

vi.mock('../services/redis', () => ({
  isRedisAvailable: vi.fn(() => false),
  getRedisConnection: vi.fn(),
}));

vi.mock('../jobs/discoveryWorker', () => ({
  enqueueDiscoveryScanAfterCommit: vi.fn(),
  getDiscoveryQueue: vi.fn(() => null),
}));

// Placement reconciliation on link is covered by services/assetPlacement.test.ts;
// here it is a no-op so the link route's own contract stays under test.
vi.mock('../services/assetPlacement', () => ({
  findLinkPlacementConflict: vi.fn(async () => null),
  reconcilePlacementOnLinkOrThrow: vi.fn(async () => 'noop'),
  PlacementLinkConflictError: class PlacementLinkConflictError extends Error {
    constructor(public conflict: unknown = null) { super('placement_link_conflict'); }
  },
  PlacementConcurrentUpdateError: class PlacementConcurrentUpdateError extends Error {},
}));

vi.mock('../services/discoveryJobCreation', () => ({
  createDiscoveryJobIfIdle: vi.fn(async ({ profileId, orgId, siteId, agentId }: any) => ({
    job: {
      id: 'job-001',
      profileId,
      orgId,
      siteId,
      agentId: agentId ?? null,
      status: 'scheduled',
      scheduledAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    created: true,
  })),
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => Object.assign(Promise.resolve([]), {
          limit: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([{
          id: 'profile-001',
          orgId: '00000000-0000-0000-0000-000000000000',
          name: 'Nightly Scan',
          subnets: ['10.0.2.0/24'],
          methods: ['ping', 'arp'],
          schedule: { type: 'interval', intervalMinutes: 30 }
        }]))
      }))
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve())
      }))
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => Promise.resolve())
    })),
    transaction: vi.fn(async (fn: any) => fn({
      // The link write runs inside the savepoint transaction; route its UPDATE
      // through the same db.update mock the pre-savepoint tests configure.
      update: (...args: any[]) => (db as any).update(...args),
      select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) })),
      delete: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          onConflictDoUpdate: vi.fn(() => Promise.resolve()),
        })),
      })),
    }))
  },
  withDbAccessContext: vi.fn(async (_ctx: any, fn: any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: any) => fn()),
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  SYSTEM_DB_ACCESS_CONTEXT: { scope: 'system', orgId: null, accessibleOrgIds: null }
}));

vi.mock('../db/schema', () => ({
  discoveryProfiles: { id: 'discoveryProfiles.id', orgId: 'discoveryProfiles.orgId', siteId: 'discoveryProfiles.siteId' },
  discoveryJobs: {
    id: 'discoveryJobs.id',
    orgId: 'discoveryJobs.orgId',
    siteId: 'discoveryJobs.siteId',
    profileId: 'discoveryJobs.profileId',
  },
  discoveredAssets: {
    id: 'discoveredAssets.id',
    orgId: 'discoveredAssets.orgId',
    siteId: 'discoveredAssets.siteId',
    linkedDeviceId: 'discoveredAssets.linkedDeviceId',
    lastJobId: 'discoveredAssets.lastJobId',
  },
  networkTopology: { orgId: 'orgId' },
  topologyLayout: {
    orgId: 'topologyLayout.orgId',
    siteId: 'topologyLayout.siteId',
    nodeType: 'topologyLayout.nodeType',
    nodeId: 'topologyLayout.nodeId',
  },
  topologyManualNodes: {
    id: 'topologyManualNodes.id',
    orgId: 'topologyManualNodes.orgId',
    siteId: 'topologyManualNodes.siteId',
    label: 'topologyManualNodes.label',
    role: 'topologyManualNodes.role',
  },
  sites: {
    id: 'sites.id',
    orgId: 'sites.orgId',
  },
  networkMonitors: {
    id: 'networkMonitors.id',
    orgId: 'networkMonitors.orgId',
    assetId: 'networkMonitors.assetId',
    managedByMonitorId: 'networkMonitors.managedByMonitorId',
  },
  snmpDevices: {},
  snmpAlertThresholds: {},
  snmpMetrics: {},
  discoveredAssetTypeEnum: {
    enumValues: ['unknown', 'router', 'switch', 'firewall', 'access_point', 'workstation', 'server']
  },
  networkEventTypeEnum: {
    enumValues: ['new_device', 'device_disappeared', 'device_changed', 'rogue_device']
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    agentId: 'devices.agentId',
    status: 'devices.status',
    hostname: 'devices.hostname',
    displayName: 'devices.displayName',
  },
  patchPolicies: {},
  alertRules: {},
  backupConfigs: {},
  securityPolicies: {},
  automationPolicies: {},
  maintenanceWindows: {},
  softwarePolicies: {},
  sensitiveDataPolicies: {},
  peripheralPolicies: {}
}));

// Persistent record of requirePermission(resource, action) wiring. Lives in a
// vi.hoisted block so it survives vi.clearAllMocks() — the discovery route module
// creates its gates at import time (module top-level), before any test/beforeEach
// runs, so the import-time call would otherwise be cleared away.
const { requirePermissionWiring } = vi.hoisted(() => ({
  requirePermissionWiring: [] as Array<[string, string]>,
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    const restrict = c.req.header('x-restrict-site');
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: '00000000-0000-0000-0000-000000000000',
      partnerId: null,
      canAccessOrg: (orgId: string) => orgId === '00000000-0000-0000-0000-000000000000'
    });
    c.set('permissions', restrict ? {
      permissions: [{ resource: 'devices', action: 'read' }],
      partnerId: null,
      orgId: '00000000-0000-0000-0000-000000000000',
      roleId: 'role-1',
      scope: 'organization',
      allowedSiteIds: restrict === '__empty__' ? [] : [restrict],
    } : undefined);
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => {
    requirePermissionWiring.push([resource, action]);
    return async (_c: any, next: any) => next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next())
}));

/** A `limit()` that records what it resolved, for the lockProfileForSave rig above. */
function recordingLimit(rows: unknown[]) {
  return vi.fn(async () => {
    profileSaveRig.lastLimitRows = rows;
    return rows;
  });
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

describe('discovery routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    reachabilityByAsset.clear();
    profileSaveRig.lastLimitRows = [];
    app = new Hono();
    app.route('/discovery', discoveryRoutes);
  });

  describe('joined profile and bridge details stay within the record site', () => {
    it.each([
      ['/discovery/jobs', 200, 'discoveryJobs'],
      ['/discovery/assets', 200, 'discoveredAssets'],
      ['/discovery/assets/00000000-0000-4000-8000-000000000001', 404, 'discoveredAssets'],
    ])('joins the profile on the record org and site for %s', async (path, status, parent) => {
      const joins: unknown[] = [];
      const chain: any = {};
      for (const method of ['from', 'where', 'orderBy', 'limit']) chain[method] = () => chain;
      chain.leftJoin = (_table: unknown, condition: unknown) => { joins.push(condition); return chain; };
      chain.then = (resolve: any, reject: any) => Promise.resolve([]).then(resolve, reject);
      vi.mocked(db.select).mockReturnValueOnce(chain);
      if (parent === 'discoveryJobs') vi.mocked(db.select).mockReturnValueOnce(chain);
      const res = await app.request(path, { headers: { 'x-restrict-site': 'site-a' } });
      expect(res.status).toBe(status);
      const profileJoin = joins.find((condition) => collectSqlLeafStrings(condition).includes('discoveryProfiles.siteId'));
      expect(profileJoin).toBeDefined();
      expect(collectSqlLeafStrings(profileJoin)).toEqual(expect.arrayContaining([
        'discoveryProfiles.orgId', `${parent}.orgId`, 'discoveryProfiles.siteId', `${parent}.siteId`,
      ]));
      if (parent === 'discoveryJobs') {
        // The returned profile id comes from the joined row, so it is null when the join drops.
        expect(vi.mocked(db.select).mock.calls[0]![0]).toMatchObject({ profileId: 'discoveryProfiles.id' });
      }
      if (path.includes('/assets/')) {
        const bridgeJoin = joins.find((condition) => collectSqlLeafStrings(condition).includes('devices.agentId'));
        expect(bridgeJoin).toBeDefined();
        expect(collectSqlLeafStrings(bridgeJoin)).toEqual(expect.arrayContaining([
          'devices.orgId', 'discoveredAssets.orgId', 'devices.siteId', 'discoveredAssets.siteId',
        ]));
      }
    });
  });

  describe('GET /discovery/topology', () => {
    it('is gated by requirePermission(topology, read) at the route module', () => {
      // topology:read is its own grant (no longer piggy-backed on devices:read).
      // The gate const is created at import time; assert the wiring was recorded.
      expect(requirePermissionWiring).toContainEqual(['topology', 'read']);
    });

    it('should return topology nodes and edges for the org', async () => {
      const res = await app.request('/discovery/topology', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.nodes).toEqual([]);
      expect(body.edges).toEqual([]);
      // Subnet definitions are surfaced so the client can group by the correct
      // mask instead of fabricating edges (issue #1325).
      expect(body.subnets).toEqual([]);
    });

    it('surfaces measured-edge provenance (method/confidence/interfaceName/vlan) on edges (#1728)', async () => {
      // The /topology handler issues several db.select() calls (assets, edges,
      // profiles). Branch on the table passed to .from() so only the
      // networkTopology query returns a measured row; everything else stays empty.
      const topologyRow = {
        id: 'edge-1',
        sourceId: 'asset-a',
        targetId: 'asset-b',
        connectionType: 'infra',
        sourceType: 'discovered_asset',
        targetType: 'discovered_asset',
        bandwidth: null,
        latency: null,
        lastVerifiedAt: new Date('2026-06-22T00:00:00.000Z'),
        method: 'lldp',
        confidence: 'high',
        interfaceName: 'Gi0/1',
        vlan: 10,
      };

      vi.mocked(db.select).mockImplementation(((...args: any[]) => {
        // db.select({ subnets: ... }) for the profile CIDRs — return empty.
        if (args.length > 0) {
          return {
            from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })),
          } as any;
        }
        // db.select().from(table).where(...) — branch on the table identity.
        return {
          from: vi.fn((table: any) => ({
            where: vi.fn(() =>
              Promise.resolve(table === networkTopology ? [topologyRow] : [])
            ),
          })),
        } as any;
      }) as any);

      const res = await app.request('/discovery/topology', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.edges).toHaveLength(1);
      expect(body.edges[0]).toMatchObject({
        id: 'edge-1',
        method: 'lldp',
        confidence: 'high',
        interfaceName: 'Gi0/1',
        vlan: 10,
      });
    });

    it('returns saved node positions in a `layout` array mapped from topology_layout (#1728)', async () => {
      const layoutRow = {
        id: 'layout-1',
        orgId: 'org-1',
        siteId: 'site-1',
        nodeType: 'discovered_asset',
        nodeId: 'asset-a',
        x: 120.5,
        y: 240.25,
        pinned: true,
        updatedBy: 'user-1',
        updatedAt: new Date('2026-06-22T00:00:00.000Z'),
      };

      vi.mocked(db.select).mockImplementation(((...args: any[]) => {
        // db.select({ subnets: ... }) for the profile CIDRs — return empty.
        if (args.length > 0) {
          return {
            from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })),
          } as any;
        }
        // db.select().from(table).where(...) — branch on the table identity.
        return {
          from: vi.fn((table: any) => ({
            where: vi.fn(() =>
              Promise.resolve(table === topologyLayout ? [layoutRow] : [])
            ),
          })),
        } as any;
      }) as any);

      const res = await app.request('/discovery/topology', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.layout).toHaveLength(1);
      expect(body.layout[0]).toEqual({
        nodeType: 'discovered_asset',
        nodeId: 'asset-a',
        x: 120.5,
        y: 240.25,
        pinned: true,
      });
    });

    it('includes each node\'s siteId so the client can scope the layout PATCH (#1728)', async () => {
      const assetRow = {
        id: 'asset-a',
        orgId: 'org-1',
        siteId: 'site-1',
        assetType: 'switch',
        label: 'Core Switch',
        hostname: 'sw-core',
        ipAddress: '10.0.0.1',
        macAddress: 'aa:bb:cc:dd:ee:ff',
        isOnline: true,
        approvalStatus: 'approved',
      };

      vi.mocked(db.select).mockImplementation(((...args: any[]) => {
        // db.select({ subnets: ... }) for the profile CIDRs — return empty.
        if (args.length > 0) {
          return {
            from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })),
          } as any;
        }
        // db.select().from(table).where(...) — branch on the table identity.
        return {
          from: vi.fn((table: any) => ({
            where: vi.fn(() =>
              Promise.resolve(table === discoveredAssets ? [assetRow] : [])
            ),
          })),
        } as any;
      }) as any);

      const res = await app.request('/discovery/topology', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.nodes).toHaveLength(1);
      expect(body.nodes[0].siteId).toBe('site-1');
    });
  });

  describe('PATCH /discovery/topology/layout', () => {
    const validBody = {
      siteId: '00000000-0000-0000-0000-000000000001',
      positions: [
        {
          nodeType: 'discovered_asset' as const,
          nodeId: '00000000-0000-0000-0000-000000000020',
          x: 100.5,
          y: 200.25,
        },
        {
          nodeType: 'discovered_asset' as const,
          nodeId: '00000000-0000-0000-0000-000000000021',
          x: 300,
          y: 400,
        },
      ],
    };

    it('is gated by requirePermission(topology, write) at the route module', () => {
      // The gate const is created at import time; assert the wiring was recorded.
      expect(requirePermissionWiring).toContainEqual(['topology', 'write']);
    });

    // The layout handler looks up the target site (sites.id = siteId AND
    // sites.org_id = resolvedOrg) before writing — RLS scopes by org, not site,
    // so this app-layer check is what blocks a cross-org siteId. Make that lookup
    // resolve to a row so the happy-path upsert proceeds.
    function mockSiteLookupFound() {
      vi.mocked(db.select).mockImplementation(((...args: any[]) => ({
        from: vi.fn((table: any) => ({
          where: vi.fn(() => {
            const rows = table === sites ? [{ id: '00000000-0000-0000-0000-000000000001' }] : [];
            return Object.assign(Promise.resolve(rows), {
              limit: vi.fn(() => Promise.resolve(rows)),
            });
          }),
        })),
      })) as any);
    }

    it('upserts positions keyed on (site_id, node_type, node_id) with pinned=true and updated_by=auth.user.id', async () => {
      mockSiteLookupFound();
      const insertValues: any[] = [];
      const conflictArgs: any[] = [];
      (db.transaction as any).mockImplementationOnce(async (fn: any) =>
        fn({
          insert: vi.fn(() => ({
            values: vi.fn((v: any) => {
              insertValues.push(v);
              return {
                onConflictDoUpdate: vi.fn((args: any) => {
                  conflictArgs.push(args);
                  return Promise.resolve();
                }),
              };
            }),
          })),
        }),
      );

      const res = await app.request('/discovery/topology/layout', {
        method: 'PATCH',
        headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ upserted: 2 });

      expect(insertValues).toHaveLength(2);
      expect(insertValues[0]).toMatchObject({
        orgId: '00000000-0000-0000-0000-000000000000',
        siteId: '00000000-0000-0000-0000-000000000001',
        nodeType: 'discovered_asset',
        nodeId: '00000000-0000-0000-0000-000000000020',
        x: 100.5,
        y: 200.25,
        pinned: true,
        updatedBy: 'user-123',
      });

      // upsert keyed on (site_id, node_type, node_id), sets pinned=true + updatedBy
      expect(conflictArgs[0].target).toEqual([
        topologyLayout.siteId,
        topologyLayout.nodeType,
        topologyLayout.nodeId,
      ]);
      expect(conflictArgs[0].set).toMatchObject({
        x: 100.5,
        y: 200.25,
        pinned: true,
        updatedBy: 'user-123',
      });
    });

    it('returns 403 when a site-restricted caller targets an out-of-scope site', async () => {
      // Site exists in the org (passes the belongs-to-org 404 gate) but the
      // caller's allowlist excludes it → 403 from canAccessSite.
      mockSiteLookupFound();
      const res = await app.request('/discovery/topology/layout', {
        method: 'PATCH',
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json',
          'x-restrict-site': '00000000-0000-0000-0000-000000000099',
        },
        body: JSON.stringify(validBody),
      });

      expect(res.status).toBe(403);
    });

    it('returns 404 when the target site does not belong to the resolved org', async () => {
      // Site lookup returns no row (cross-org / nonexistent siteId). Without this
      // gate a partner caller could persist layout against another org's site as a
      // silent 0-row "success" — RLS scopes by org, not site.
      vi.mocked(db.select).mockImplementation(((...args: any[]) => ({
        from: vi.fn(() => ({
          where: vi.fn(() =>
            Object.assign(Promise.resolve([]), { limit: vi.fn(() => Promise.resolve([])) }),
          ),
        })),
      })) as any);

      const transactionSpy = db.transaction as any;
      const res = await app.request('/discovery/topology/layout', {
        method: 'PATCH',
        headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify(validBody),
      });

      expect(res.status).toBe(404);
      // Never reached the write — no transaction opened.
      expect(transactionSpy).not.toHaveBeenCalled();
    });

    it('rejects an empty positions array (min 1)', async () => {
      const res = await app.request('/discovery/topology/layout', {
        method: 'PATCH',
        headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteId: validBody.siteId, positions: [] }),
      });

      expect(res.status).toBe(400);
    });
  });

  describe('GET /discovery/assets site-scope', () => {
    it('returns 403 when a site-restricted caller filters to an out-of-scope site', async () => {
      const res = await app.request('/discovery/assets?siteId=00000000-0000-0000-0000-000000000099', {
        headers: { 'x-restrict-site': '00000000-0000-0000-0000-000000000001' },
      });

      expect(res.status).toBe(403);
    });

    it('returns an empty asset list when the site allowlist is empty', async () => {
      const res = await app.request('/discovery/assets', {
        headers: { 'x-restrict-site': '__empty__' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });

    // Regression: GET /discovery/assets must project snmp_data so the detail
    // modal can render it. It was collected + stored but dropped here (#1731).
    it('projects snmpData in the asset list response', async () => {
      const now = new Date();
      reachabilityByAsset.set('asset-001', {
        state: 'responding', source: 'snmp', observedAt: '2026-09-16T11:58:00.000Z', lastKnown: null, detail: {},
      });
      const snmp = { sysName: 'core-sw-01', sysDescr: 'Cisco IOS', sysObjectId: '1.3.6.1.4.1.9.1.1' };
      const row = {
        asset: {
          id: 'asset-001',
          orgId: '00000000-0000-0000-0000-000000000000',
          assetType: 'switch',
          approvalStatus: 'pending',
          isOnline: true,
          hostname: 'core-sw-01',
          label: null,
          ipAddress: '10.0.2.1',
          macAddress: 'aa:bb:cc:dd:ee:ff',
          manufacturer: 'Cisco',
          model: 'C9300',
          openPorts: [],
          snmpData: snmp,
          responseTimeMs: 2,
          linkedDeviceId: null,
          discoveryMethods: ['ping', 'snmp'],
          notes: null,
          tags: [],
          firstSeenAt: now,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        },
        snmpMonitoringEnabled: false,
        networkMonitoringEnabled: false,
        linkedDeviceHostname: null,
        linkedDeviceDisplayName: null,
        profileId: null,
        profileName: null,
        profileSubnets: null,
      };

      (db.select as any).mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              leftJoin: () => ({
                where: () => ({
                  orderBy: () => Promise.resolve([row]),
                }),
              }),
            }),
          }),
        }),
      });

      const res = await app.request('/discovery/assets', {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].snmpData).toEqual(snmp);
      expect(body.data[0].discoveryMethods).toEqual(['ping', 'snmp']);
      // W01 (spec §4.4) — the list route carries the derived reachability.
      expect(body.data[0].reachability).toEqual({
        state: 'responding', source: 'snmp', observedAt: '2026-09-16T11:58:00.000Z', lastKnown: null, detail: {},
      });
    });

    it('projects a normalized osFingerprint in the asset list response', async () => {
      const now = new Date();
      const mk = (id: string, osFingerprint: unknown) => ({
        asset: {
          id, orgId: '00000000-0000-0000-0000-000000000000', assetType: 'workstation',
          approvalStatus: 'pending', isOnline: true, hostname: id, label: null,
          ipAddress: '10.0.2.9', macAddress: null, manufacturer: null, model: null,
          openPorts: [], snmpData: null, responseTimeMs: 2, linkedDeviceId: null,
          osFingerprint, discoveryMethods: ['ping'], notes: null, tags: [],
          firstSeenAt: now, lastSeenAt: now, createdAt: now, updatedAt: now,
        },
        snmpMonitoringEnabled: false, networkMonitoringEnabled: false,
        linkedDeviceHostname: null, linkedDeviceDisplayName: null,
        profileId: null, profileName: null, profileSubnets: null,
      });
      (db.select as any).mockReturnValueOnce({
        from: () => ({ leftJoin: () => ({ leftJoin: () => ({ leftJoin: () => ({
          where: () => ({ orderBy: () => Promise.resolve([mk('a-obj', { os: 'Windows 11' }), mk('a-null', null)]) }),
        }) }) }) }),
      });
      const res = await app.request('/discovery/assets', { headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].osFingerprint).toBe('Windows 11');
      expect(body.data[1].osFingerprint).toBeNull();
    });

    // Regression guard: the list serializer must forward typeSource and
    // detectedAssetType so the frontend can show the override badge without
    // fetching individual asset detail pages.
    it('projects typeSource and detectedAssetType in the asset list response', async () => {
      const now = new Date();
      const row = {
        asset: {
          id: 'asset-002',
          orgId: '00000000-0000-0000-0000-000000000000',
          assetType: 'router',
          approvalStatus: 'approved',
          isOnline: true,
          hostname: 'router-01',
          label: null,
          ipAddress: '10.0.2.1',
          macAddress: null,
          manufacturer: null,
          model: null,
          openPorts: [],
          snmpData: null,
          responseTimeMs: null,
          linkedDeviceId: null,
          discoveryMethods: [],
          notes: null,
          tags: [],
          typeSource: 'manual',
          detectedAssetType: 'switch',
          firstSeenAt: now,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        },
        snmpMonitoringEnabled: false,
        networkMonitoringEnabled: false,
        linkedDeviceHostname: null,
        linkedDeviceDisplayName: null,
        profileId: null,
        profileName: null,
        profileSubnets: null,
      };

      (db.select as any).mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              leftJoin: () => ({
                where: () => ({
                  orderBy: () => Promise.resolve([row]),
                }),
              }),
            }),
          }),
        }),
      });

      const res = await app.request('/discovery/assets', {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].typeSource).toBe('manual');
      expect(body.data[0].detectedAssetType).toBe('switch');
    });

    it('does not expose a stale linked device from a sibling site', async () => {
      const now = new Date();
      const staleDeviceId = '00000000-0000-0000-0000-000000000099';
      const row = {
        asset: {
          id: 'asset-stale-link',
          orgId: '00000000-0000-0000-0000-000000000000',
          siteId: '00000000-0000-0000-0000-000000000001',
          assetType: 'workstation',
          approvalStatus: 'approved',
          isOnline: true,
          hostname: 'site-a-host',
          label: null,
          ipAddress: '192.168.1.25',
          macAddress: 'aa:bb:cc:dd:ee:ff',
          manufacturer: null,
          model: null,
          openPorts: [],
          snmpData: null,
          responseTimeMs: null,
          linkedDeviceId: staleDeviceId,
          linkSource: 'auto',
          discoveryMethods: ['arp'],
          notes: null,
          tags: [],
          typeSource: 'auto',
          detectedAssetType: 'workstation',
          firstSeenAt: now,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        },
        linkedDeviceId: null,
        snmpMonitoringEnabled: false,
        networkMonitoringEnabled: false,
        linkedDeviceHostname: null,
        linkedDeviceDisplayName: null,
        profileId: null,
        profileName: null,
        profileSubnets: null,
      };
      let deviceJoinCondition: unknown;

      (db.select as any).mockReturnValueOnce({
        from: () => ({
          leftJoin: (_table: unknown, condition: unknown) => {
            deviceJoinCondition = condition;
            return {
              leftJoin: () => ({
                leftJoin: () => ({
                  where: () => ({ orderBy: () => Promise.resolve([row]) }),
                }),
              }),
            };
          },
        }),
      });

      const res = await app.request('/discovery/assets', {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0]).toMatchObject({
        linkedDeviceId: null,
        linkedDeviceName: null,
        linkSource: null,
      });
      const joinLeaves = collectSqlLeafStrings(deviceJoinCondition);
      expect(joinLeaves).toContain('devices.siteId');
      expect(joinLeaves).toContain('discoveredAssets.siteId');
    });

    it('scopes results with the linkedDeviceId filter, still org-scoped', async () => {
      const now = new Date();
      const linkedDeviceId = '00000000-0000-0000-0000-0000000000d1';
      const row = {
        asset: {
          id: 'asset-linked',
          orgId: '00000000-0000-0000-0000-000000000000',
          assetType: 'workstation',
          approvalStatus: 'approved',
          isOnline: true,
          hostname: 'host-1',
          label: null,
          ipAddress: '10.0.0.5',
          macAddress: null,
          manufacturer: null,
          model: null,
          openPorts: [],
          snmpData: null,
          responseTimeMs: null,
          linkedDeviceId,
          linkSource: 'manual',
          discoveryMethods: [],
          notes: null,
          tags: [],
          firstSeenAt: now,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        },
        linkedDeviceId,
        snmpMonitoringEnabled: false,
        networkMonitoringEnabled: false,
        linkedDeviceHostname: 'host-1',
        linkedDeviceDisplayName: null,
        profileId: null,
        profileName: null,
        profileSubnets: null,
      };
      let capturedWhere: unknown;

      (db.select as any).mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              leftJoin: () => ({
                where: (cond: unknown) => {
                  capturedWhere = cond;
                  return { orderBy: () => Promise.resolve([row]) };
                },
              }),
            }),
          }),
        }),
      });

      const res = await app.request(`/discovery/assets?linkedDeviceId=${linkedDeviceId}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].linkedDeviceId).toBe(linkedDeviceId);

      // The filter must combine with (not replace) the org-scope condition.
      const whereLeaves = collectSqlLeafStrings(capturedWhere);
      expect(whereLeaves).toContain('discoveredAssets.linkedDeviceId');
      expect(whereLeaves).toContain('discoveredAssets.orgId');
    });
  });

  describe('GET /discovery/assets/:id', () => {
    const ASSET_ID = '11111111-0000-0000-0000-000000000110';
    const buildRow = () => {
      const now = new Date();
      return {
        asset: {
          id: ASSET_ID,
          orgId: '00000000-0000-0000-0000-000000000000',
          siteId: '00000000-0000-0000-0000-000000000001',
          assetType: 'server',
          approvalStatus: 'approved',
          isOnline: true,
          hostname: 'srv-files',
          label: null,
          ipAddress: '10.0.20.10',
          macAddress: 'aa:bb:cc:00:02:10',
          manufacturer: null,
          model: null,
          openPorts: [],
          osFingerprint: null,
          snmpData: { sysName: 'srv-files' },
          responseTimeMs: 1,
          linkedDeviceId: null as string | null,
          linkSource: null as string | null,
          discoveryMethods: ['ping'],
          notes: null,
          tags: [],
          firstSeenAt: now,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        },
        snmpMonitoringEnabled: false,
        networkMonitoringEnabled: false,
        linkedDeviceHostname: null,
        linkedDeviceDisplayName: null,
        profileId: null,
        profileName: null,
        profileSubnets: null,
        suggestedBridgeDeviceId: null as string | null,
        siteName: 'Main Office' as string | null,
        siteTimezone: 'America/Chicago' as string | null,
      };
    };
    const mockSingleAsset = (rows: unknown[]) => {
      (db.select as any).mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              leftJoin: () => ({
                leftJoin: () => ({
                  leftJoin: () => ({
                    where: () => ({ limit: () => Promise.resolve(rows) }),
                  }),
                }),
              }),
            }),
          }),
        }),
      });
    };

    it('returns the site timezone alongside the site name', async () => {
      mockSingleAsset([buildRow()]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.siteTimezone).toBe('America/Chicago');
    });

    it.each([
      [{ os: 'Windows' }, 'Windows'],
      ['Cisco IOS', 'Cisco IOS'],
      [{ os: 42 }, null],
      [null, null],
      ['', null],
      [{ os: '' }, null],
    ])('returns osFingerprint %j as %j (#9645)', async (stored, expected) => {
      const row = buildRow();
      row.asset.osFingerprint = stored as any;
      mockSingleAsset([row]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.osFingerprint).toBe(expected);
    });

    it('returns a null site timezone when the asset has no site', async () => {
      const row = buildRow();
      row.asset.siteId = null as unknown as string;
      row.siteName = null;
      row.siteTimezone = null;
      mockSingleAsset([row]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // Null, not the string 'UTC': a site-less asset has no site zone, and
      // the page falls back to the browser's rather than guessing UTC.
      expect(body.data.siteTimezone).toBeNull();
    });

    it('returns the single asset detail (topology node click / deep link)', async () => {
      reachabilityByAsset.set(ASSET_ID, {
        state: 'responding', source: 'snmp', observedAt: '2026-09-16T11:58:00.000Z', lastKnown: null, detail: {},
      });
      mockSingleAsset([buildRow()]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.id).toBe(ASSET_ID);
      expect(body.data.ipAddress).toBe('10.0.20.10');
      expect(body.data.snmpData).toEqual({ sysName: 'srv-files' });
      // W01 (spec §4.4) — the detail route carries the derived reachability.
      expect(body.data.reachability).toEqual({
        state: 'responding', source: 'snmp', observedAt: '2026-09-16T11:58:00.000Z', lastKnown: null, detail: {},
      });
    });

    it.each([
      { state: 'pending', observedAt: '2026-09-16T11:59:00.000Z', responseMs: null },
      { state: 'ok', observedAt: '2026-09-16T11:59:00.000Z', responseMs: 3.2 },
      { state: 'failed', observedAt: '2026-09-16T11:59:00.000Z', responseMs: null },
    ])('returns the persisted $state probe alongside reachability', async (probe) => {
      const row = buildRow();
      mockSingleAsset([{
        ...row,
        asset: {
          ...row.asset,
          lastProbeStatus: probe.state,
          lastProbeAt: new Date(probe.observedAt),
          lastProbeResponseMs: probe.responseMs,
        },
      }]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).data.probe).toEqual(probe);
    });

    it('returns a null probe when the asset has never been probed', async () => {
      mockSingleAsset([buildRow()]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).data.probe).toBeNull();
    });

    it('returns siteName alongside siteId', async () => {
      mockSingleAsset([buildRow()]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.siteId).toBe('00000000-0000-0000-0000-000000000001');
      expect(body.data.siteName).toBe('Main Office');
    });

    it('returns null siteName when the asset has no site', async () => {
      const row = buildRow();
      row.siteName = null;
      mockSingleAsset([row]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.siteName).toBeNull();
    });

    it('GET /assets/:id includes linkSource', async () => {
      const row = buildRow();
      row.asset.linkedDeviceId = '00000000-0000-0000-0000-000000000021';
      row.asset.linkSource = 'manual';
      mockSingleAsset([{ ...row, linkedDeviceId: row.asset.linkedDeviceId }]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.linkSource).toBe('manual');
    });

    it('does not expose a stale linked device from a sibling site', async () => {
      const row = buildRow();
      row.asset.linkedDeviceId = '00000000-0000-0000-0000-000000000099';
      row.asset.linkSource = 'auto';
      mockSingleAsset([{ ...row, linkedDeviceId: null }]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toMatchObject({
        linkedDeviceId: null,
        linkedDeviceName: null,
        linkSource: null,
      });
    });

    it('returns 404 when the asset does not exist in the caller org', async () => {
      mockSingleAsset([]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(404);
    });

    // suggestedBridgeDeviceId (#3199, spec D.1): the agent device that ran the
    // asset's most recent discovery scan — derived via
    // discoveredAssets.lastJobId -> discoveryJobs.agentId -> devices.agentId.
    // Deliberately NOT linkedDeviceId (a same-device identity link, the wrong
    // default for a proxy bridge).
    it('returns suggestedBridgeDeviceId when the asset has a resolvable discovering agent', async () => {
      const row = buildRow();
      row.suggestedBridgeDeviceId = '00000000-0000-0000-0000-0000000000a1';
      mockSingleAsset([row]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.suggestedBridgeDeviceId).toBe('00000000-0000-0000-0000-0000000000a1');
    });

    it('returns null suggestedBridgeDeviceId when the discovering agent cannot be resolved to a device', async () => {
      mockSingleAsset([buildRow()]);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.suggestedBridgeDeviceId).toBeNull();
    });
  });

  describe('POST /discovery/scan', () => {
    it('should queue a discovery scan for a profile', async () => {
      const profileId = '00000000-0000-0000-0000-000000000099';

      // Mock profile lookup to return a valid profile
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: profileId,
              orgId: '00000000-0000-0000-0000-000000000000',
              siteId: '00000000-0000-0000-0000-000000000001',
              name: 'Test Profile',
              subnets: ['10.0.0.0/24'],
              methods: ['ping'],
            }]),
          }),
        }),
      } as any);

      // Enable Redis so enqueue path succeeds
      vi.mocked(isRedisAvailable).mockReturnValueOnce(true);

      const res = await app.request('/discovery/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ profileId })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe('job-001');
      expect(body.status).toBe('scheduled');
      // Dispatch is deferred until the request transaction commits (#7187 hazard).
      expect(enqueueDiscoveryScanAfterCommit).toHaveBeenCalledWith(expect.objectContaining({
        jobId: 'job-001',
        profileId,
        agentId: null,
      }));
    });

    it('rejects requested agents from a different site', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: '00000000-0000-0000-0000-000000000010',
                orgId: '00000000-0000-0000-0000-000000000000',
                siteId: '00000000-0000-0000-0000-000000000001',
              }]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: '00000000-0000-0000-0000-000000000011',
                orgId: '00000000-0000-0000-0000-000000000000',
                siteId: '00000000-0000-0000-0000-000000000099',
                agentId: '00000000-0000-0000-0000-000000000012',
                status: 'online'
              }]),
            }),
          }),
        } as any);

      const res = await app.request('/discovery/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          profileId: '00000000-0000-0000-0000-000000000010',
          agentId: '00000000-0000-0000-0000-000000000012'
        })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('same site');
    });

    it('rejects a requested agent that is a Quick Support session machine', async () => {
      const profileId = '00000000-0000-0000-0000-000000000010';
      const agentId = '00000000-0000-0000-0000-000000000012';
      const orgId = '00000000-0000-0000-0000-000000000000';
      const siteId = '00000000-0000-0000-0000-000000000001';
      const row = (value: Record<string, unknown>) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([value]) }),
        }),
      } as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(row({ id: profileId, orgId, siteId }))
        .mockReturnValueOnce(row({
          id: '00000000-0000-0000-0000-000000000011', orgId, siteId, agentId, status: 'online', isEphemeral: true,
        }));

      const res = await app.request('/discovery/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ profileId, agentId })
      });

      expect(res.status).toBe(404);
      expect((await res.json()).error).toBe('Requested agent not found');
      expect(enqueueDiscoveryScanAfterCommit).not.toHaveBeenCalled();
    });
  });

  describe('GET /discovery/jobs/:id asset link safety', () => {
    it('does not expose a stale cross-site link in the job asset collection', async () => {
      const jobId = '00000000-0000-0000-0000-000000000071';
      const orgId = '00000000-0000-0000-0000-000000000000';
      const siteId = '00000000-0000-0000-0000-000000000001';
      const now = new Date('2026-07-20T00:00:00.000Z');
      const staleAsset = {
        id: '00000000-0000-0000-0000-000000000072',
        orgId,
        siteId,
        lastJobId: jobId,
        linkedDeviceId: '00000000-0000-0000-0000-000000000099',
        linkSource: 'auto',
      };

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: jobId,
                orgId,
                siteId,
                status: 'completed',
                createdAt: now,
                scheduledAt: now,
                startedAt: now,
                completedAt: now,
              }]),
            }),
          }),
        } as any)
        .mockImplementationOnce((selection?: unknown) => {
          const rows = selection
            ? [{ asset: staleAsset, linkedDeviceId: null }]
            : [staleAsset];
          const chain: any = {};
          chain.from = vi.fn(() => chain);
          chain.leftJoin = vi.fn(() => chain);
          chain.where = vi.fn(() => Promise.resolve(rows));
          return chain;
        });

      const res = await app.request(`/discovery/jobs/${jobId}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.assets).toHaveLength(1);
      expect(body.assets[0]).toMatchObject({
        linkedDeviceId: null,
        linkSource: null,
      });
    });
  });

  describe('POST /discovery/assets/:id/link', () => {
    it('rejects linking an asset to a device from a different site', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: '00000000-0000-0000-0000-000000000020',
                orgId: '00000000-0000-0000-0000-000000000000',
                siteId: '00000000-0000-0000-0000-000000000001'
              }]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: '00000000-0000-0000-0000-000000000021',
                orgId: '00000000-0000-0000-0000-000000000000',
                siteId: '00000000-0000-0000-0000-000000000099'
              }]),
            }),
          }),
        } as any);

      const res = await app.request('/discovery/assets/00000000-0000-0000-0000-000000000020/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceId: '00000000-0000-0000-0000-000000000021' })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('same site');
    });
  });

  describe('GET /discovery/profiles', () => {
    // #9644: the last-run aggregate is a second, separately-qualified query
    // (a correlated subquery inside the single-table profile select lost its
    // table qualifiers and always evaluated to NULL).
    const mockLastRuns = (rows: Array<{ profileId: string; lastRunAt: unknown }>) => {
      (db.select as any).mockReturnValueOnce({
        from: () => ({
          where: () => ({
            groupBy: () => Promise.resolve(rows),
          }),
        }),
      });
    };

    // Regression: the Changes tab differentiates "Alerting disabled" from "no
    // changes yet" using each profile's alertSettings, so the list response must
    // project alertSettings (#1729).
    it('projects alertSettings in the profile list response', async () => {
      const now = new Date();
      const row = {
        profile: {
          id: 'profile-001',
          orgId: '00000000-0000-0000-0000-000000000000',
          siteId: '00000000-0000-0000-0000-000000000001',
          name: 'Nightly Scan',
          description: null,
          enabled: true,
          subnets: ['10.0.2.0/24'],
          methods: ['ping'],
          schedule: { type: 'manual' },
          deepScan: false,
          resolveHostnames: true,
          alertSettings: {
            enabled: false,
            alertOnNew: true,
            alertOnDisappeared: true,
            alertOnChanged: true,
            changeRetentionDays: 90
          },
          createdAt: now,
          updatedAt: now,
        },
      };

      (db.select as any).mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: () => Promise.resolve([row]),
          }),
        }),
      });
      mockLastRuns([]);

      const res = await app.request('/discovery/profiles', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].alertSettings).toEqual(row.profile.alertSettings);
    });

    it.each(['America/Denver', 'Asia/Tokyo'] as const)(
      'reads offsetless lastRunAt text as UTC on a %s host',
      async (zone) => {
        await withHostTimeZone(zone, async () => {
          const now = new Date();
          const row = {
            profile: {
              id: 'profile-003',
              orgId: '00000000-0000-0000-0000-000000000000',
              siteId: '00000000-0000-0000-0000-000000000001',
              name: 'Nightly Scan',
              description: null,
              enabled: true,
              subnets: ['10.0.2.0/24'],
              methods: ['ping'],
              schedule: { type: 'manual' },
              deepScan: false,
              resolveHostnames: true,
              alertSettings: null,
              createdAt: now,
              updatedAt: now,
            },
          };

          (db.select as any).mockReturnValueOnce({
            from: () => ({
              where: () => ({
                orderBy: () => Promise.resolve([row]),
              }),
            }),
          });
          mockLastRuns([{ profileId: 'profile-003', lastRunAt: '2026-08-25 18:34:15.123' }]);

          const res = await app.request('/discovery/profiles', {
            method: 'GET',
            headers: { Authorization: 'Bearer token' }
          });

          expect(res.status).toBe(200);
          const body = await res.json();
          expect(body.data[0].lastRunAt).toBe('2026-08-25T18:34:15.123Z');
        });
      }
    );

    it('returns alertSettings as null when a profile has none', async () => {
      const now = new Date();
      const row = {
        profile: {
          id: 'profile-002',
          orgId: '00000000-0000-0000-0000-000000000000',
          siteId: '00000000-0000-0000-0000-000000000001',
          name: 'Legacy Scan',
          description: null,
          enabled: true,
          subnets: ['10.0.3.0/24'],
          methods: ['ping'],
          schedule: { type: 'manual' },
          deepScan: false,
          resolveHostnames: true,
          alertSettings: null,
          createdAt: now,
          updatedAt: now,
        },
      };

      (db.select as any).mockReturnValueOnce({
        from: () => ({
          where: () => ({
            orderBy: () => Promise.resolve([row]),
          }),
        }),
      });
      mockLastRuns([]);

      const res = await app.request('/discovery/profiles', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].alertSettings).toBeNull();
    });

    it('skips the last-run lookup when no profile is visible (#9644)', async () => {
      (db.select as any).mockClear();
      (db.select as any).mockReturnValueOnce({
        from: () => ({ where: () => ({ orderBy: () => Promise.resolve([]) }) }),
      });

      const res = await app.request('/discovery/profiles', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it('returns each profile\'s own newest completed-job time, null when none (#9644)', async () => {
      const now = new Date();
      const mk = (id: string) => ({
        profile: {
          id, orgId: '00000000-0000-0000-0000-000000000000',
          siteId: '00000000-0000-0000-0000-000000000001',
          name: id, description: null, enabled: true, subnets: ['10.0.2.0/24'],
          methods: ['ping'], schedule: { type: 'manual' }, deepScan: false,
          resolveHostnames: true, alertSettings: null, createdAt: now, updatedAt: now,
        },
      });
      (db.select as any).mockReturnValueOnce({
        from: () => ({ where: () => ({ orderBy: () => Promise.resolve([mk('profile-a'), mk('profile-b')]) }) }),
      });
      mockLastRuns([{ profileId: 'profile-a', lastRunAt: new Date('2026-10-01T12:00:00.000Z') }]);

      const res = await app.request('/discovery/profiles', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((p: any) => [p.id, p.lastRunAt])).toEqual([
        ['profile-a', '2026-10-01T12:00:00.000Z'],
        ['profile-b', null],
      ]);
    });
  });

  describe('POST /discovery/profiles', () => {
    it('should create a discovery profile with schedule configuration', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: '00000000-0000-0000-0000-000000000001' }]),
          }),
        }),
      } as any);
      const res = await app.request('/discovery/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Nightly Scan',
          siteId: '00000000-0000-0000-0000-000000000001',
          subnets: ['10.0.2.0/24'],
          methods: ['ping', 'arp'],
          schedule: { type: 'interval', intervalMinutes: 30 }
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.name).toBe('Nightly Scan');
      expect(body.subnets).toEqual(['10.0.2.0/24']);
      expect(body.schedule.type).toBe('interval');
      expect(body.schedule.intervalMinutes).toBe(30);
    });

    it.each(['0.0.0.0/0', '10.0.0.0/15'])('rejects subnet %s that the agent would skip (> 65,536 hosts)', async (subnet) => {
      const res = await app.request('/discovery/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Too big',
          siteId: '00000000-0000-0000-0000-000000000001',
          subnets: ['192.168.1.0/24', subnet],
          methods: ['ping'],
          schedule: { type: 'interval', intervalMinutes: 30 },
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('65,536');
      expect(body.error).toContain(subnet);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('accepts a /16 (exactly 65,536 hosts) and an oversized subnet when deepScan is on', async () => {
      for (const body of [
        { subnets: ['10.1.0.0/16'] },
        { subnets: ['10.0.0.0/8'], deepScan: true },
      ]) {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: '00000000-0000-0000-0000-000000000001' }]),
            }),
          }),
        } as any);
        const res = await app.request('/discovery/profiles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ name: 'Big ok', siteId: '00000000-0000-0000-0000-000000000001', methods: ['ping'], schedule: { type: 'interval', intervalMinutes: 30 }, ...body })
        });
        expect(res.status).toBe(201);
      }
    });

    it('encrypts and masks SNMP profile secrets', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: '00000000-0000-0000-0000-000000000001' }]),
          }),
        }),
      } as any);
      const insertValues = vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([{
          id: 'profile-001',
          orgId: '00000000-0000-0000-0000-000000000000',
          siteId: '00000000-0000-0000-0000-000000000001',
          name: 'SNMP Scan',
          subnets: ['10.0.2.0/24'],
          methods: ['snmp'],
          snmpCommunities: ['enc:v1:mock'],
          snmpCredentials: { authPassphrase: 'enc:v1:mock-auth' },
          schedule: { type: 'interval', intervalMinutes: 30 },
          createdAt: new Date('2026-05-01T00:00:00.000Z'),
          updatedAt: new Date('2026-05-01T00:00:00.000Z'),
        }]))
      }));
      vi.mocked(db.insert).mockReturnValueOnce({
        values: insertValues,
      } as any);

      const res = await app.request('/discovery/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'SNMP Scan',
          siteId: '00000000-0000-0000-0000-000000000001',
          subnets: ['10.0.2.0/24'],
          methods: ['snmp'],
          snmpCommunities: ['private'],
          snmpCredentials: { version: 'v3', username: 'poller', authPassphrase: 'auth-secret' },
          schedule: { type: 'interval', intervalMinutes: 30 }
        })
      });

      expect(res.status).toBe(201);
      const saved = (insertValues.mock.calls as any)[0]?.[0];
      expect(saved).toBeDefined();
      expect(isEncryptedSecret(saved.snmpCommunities[0])).toBe(true);
      expect(decryptSecret(saved.snmpCommunities[0])).toBe('private');
      expect(decryptSecret(saved.snmpCredentials.authPassphrase)).toBe('auth-secret');
      const body = await res.json();
      expect(body.snmpCommunities).toEqual(['********']);
      expect(body.snmpCredentials.authPassphrase).toBe('********');
    });

    describe('alertSettings (#11901)', () => {
      const createWith = async (extra: Record<string, unknown>) => {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: '00000000-0000-0000-0000-000000000001' }]),
            }),
          }),
        } as any);
        const insertValues = vi.fn((v: any) => ({
          returning: vi.fn(() => Promise.resolve([{
            id: 'profile-001',
            orgId: '00000000-0000-0000-0000-000000000000',
            ...v,
            createdAt: new Date('2026-05-01T00:00:00.000Z'),
            updatedAt: new Date('2026-05-01T00:00:00.000Z'),
          }]))
        }));
        vi.mocked(db.insert).mockReturnValueOnce({ values: insertValues } as any);
        const res = await app.request('/discovery/profiles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({
            name: 'Alerts',
            siteId: '00000000-0000-0000-0000-000000000001',
            subnets: ['10.0.2.0/24'],
            methods: ['ping'],
            schedule: { type: 'interval', intervalMinutes: 30 },
            ...extra
          })
        });
        return { res, saved: (insertValues.mock.calls as any)[0]?.[0] };
      };

      it('stores alertSettings sent on create and returns them', async () => {
        const alertSettings = {
          enabled: true, alertOnNew: true, alertOnDisappeared: false, alertOnChanged: true, changeRetentionDays: 30
        };
        const { res, saved } = await createWith({ alertSettings });
        expect(res.status).toBe(201);
        expect(saved.alertSettings).toEqual(alertSettings);
        expect((await res.json()).alertSettings).toEqual(alertSettings);
      });

      it('stores an explicitly disabled configuration as sent', async () => {
        const alertSettings = {
          enabled: false, alertOnNew: false, alertOnDisappeared: false, alertOnChanged: false, changeRetentionDays: 7
        };
        const { res, saved } = await createWith({ alertSettings });
        expect(res.status).toBe(201);
        expect(saved.alertSettings).toEqual(alertSettings);
      });

      it('stores null when alertSettings is omitted', async () => {
        const { res, saved } = await createWith({});
        expect(res.status).toBe(201);
        expect(saved.alertSettings).toBeNull();
      });
    });

    it('rejects a profile site that does not belong to the resolved organization', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      } as any);

      const res = await app.request('/discovery/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Foreign Site',
          siteId: '00000000-0000-0000-0000-000000000099',
          subnets: ['10.0.2.0/24'],
          methods: ['ping'],
          schedule: { type: 'manual' },
        }),
      });

      expect(res.status).toBe(404);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('should validate schedule details', async () => {
      const res = await app.request('/discovery/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          subnets: ['10.0.3.0/24'],
          methods: ['ping'],
          schedule: { type: 'interval' }
        })
      });

      expect(res.status).toBe(400);
    });
  });

  describe('POST /discovery/jobs/:id/cancel — multi-org partner', () => {
    const ORG_A = '11111111-1111-1111-1111-111111111111';
    const ORG_B = '22222222-2222-2222-2222-222222222222';
    const JOB_ID = '33333333-3333-3333-3333-333333333333';
    const accessibleOrgIds = [ORG_A, ORG_B];

    const usePartnerAuth = () => {
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-partner', email: 'partner@example.com', name: 'Partner User' },
          scope: 'partner',
          orgId: null,
          partnerId: 'partner-1',
          accessibleOrgIds,
          canAccessOrg: (orgId: string) => accessibleOrgIds.includes(orgId)
        });
        return next();
      });
    };

    it('cancels a scheduled job when the selected orgId is supplied as a query param', async () => {
      usePartnerAuth();

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: JOB_ID, orgId: ORG_A, status: 'scheduled' }])
          })
        })
      } as any);

      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: JOB_ID,
              orgId: ORG_A,
              status: 'cancelled',
              createdAt: new Date('2026-05-18T00:00:00.000Z'),
              scheduledAt: null,
              startedAt: null,
              completedAt: new Date('2026-05-18T00:01:00.000Z')
            }])
          })
        })
      } as any);

      const res = await app.request(`/discovery/jobs/${JOB_ID}/cancel?orgId=${ORG_A}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      const body = await res.json();
      expect(body.error).not.toBe('orgId is required when partner has multiple organizations');
      expect(res.status).toBe(200);
      expect(body.status).toBe('cancelled');
    });

    // The worker enqueues the dispatch job under `discovery-dispatch-${jobId}`
    // (discoveryWorker.ts enqueueDiscoveryScan), never the bare row id. A
    // cancel that removes the bare id is always a no-op: the queued dispatch
    // still fires, and the worker's unconditional status write flips
    // 'cancelled' back to 'running'.
    it('removes the queued dispatch job under its prefixed BullMQ id, not the bare job id', async () => {
      usePartnerAuth();

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: JOB_ID, orgId: ORG_A, status: 'scheduled' }])
          })
        })
      } as any);

      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: JOB_ID,
              orgId: ORG_A,
              status: 'cancelled',
              createdAt: new Date('2026-05-18T00:00:00.000Z'),
              scheduledAt: null,
              startedAt: null,
              completedAt: new Date('2026-05-18T00:01:00.000Z')
            }])
          })
        })
      } as any);

      const removeSpy = vi.fn(async () => {});
      vi.mocked(getDiscoveryQueue).mockReturnValueOnce({ remove: removeSpy } as any);

      const res = await app.request(`/discovery/jobs/${JOB_ID}/cancel?orgId=${ORG_A}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(removeSpy).toHaveBeenCalledWith(`discovery-dispatch-${JOB_ID}`);
      expect(removeSpy).not.toHaveBeenCalledWith(JOB_ID);
    });

    it('denies cancelling against an org the partner cannot access', async () => {
      usePartnerAuth();

      const res = await app.request(
        `/discovery/jobs/${JOB_ID}/cancel?orgId=99999999-9999-9999-9999-999999999999`,
        { method: 'POST', headers: { Authorization: 'Bearer token' } }
      );

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('denied');
    });
  });

  describe('POST /discovery/assets/bulk-approve — multi-org partner', () => {
    const ORG_A = '11111111-1111-1111-1111-111111111111';
    const ORG_B = '22222222-2222-2222-2222-222222222222';
    const ASSET_ID = '44444444-4444-4444-4444-444444444444';
    const accessibleOrgIds = [ORG_A, ORG_B];

    const usePartnerAuth = () => {
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-partner', email: 'partner@example.com', name: 'Partner User' },
          scope: 'partner',
          orgId: null,
          partnerId: 'partner-1',
          accessibleOrgIds,
          canAccessOrg: (orgId: string) => accessibleOrgIds.includes(orgId)
        });
        return next();
      });
    };

    it('scopes the bulk approve to the supplied orgId for a multi-org partner', async () => {
      usePartnerAuth();

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: ASSET_ID, orgId: ORG_A, siteId: 'site-1' }]),
        }),
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: ASSET_ID }])
          })
        })
      } as any);

      const res = await app.request(`/discovery/assets/bulk-approve?orgId=${ORG_A}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ assetIds: [ASSET_ID] })
      });

      const body = await res.json();
      expect(body.error).not.toBe('orgId is required when partner has multiple organizations');
      expect(res.status).toBe(200);
      expect(body.approvedCount).toBe(1);
    });

    it('denies bulk approve against an org the partner cannot access', async () => {
      usePartnerAuth();

      const res = await app.request(
        '/discovery/assets/bulk-approve?orgId=99999999-9999-9999-9999-999999999999',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ assetIds: [ASSET_ID] })
        }
      );

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('denied');
    });
  });

  describe('POST /discovery/jobs/:id/cancel — org-scoped user (no regression)', () => {
    // The default mocked auth is scope:'organization', orgId 00000000-...-000000000000.
    const OWN_ORG = '00000000-0000-0000-0000-000000000000';
    const JOB_ID = '55555555-5555-5555-5555-555555555555';

    it('still cancels the org user’s own job when no orgId query param is sent', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: JOB_ID, orgId: OWN_ORG, status: 'scheduled' }])
          })
        })
      } as any);

      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: JOB_ID,
              orgId: OWN_ORG,
              status: 'cancelled',
              createdAt: new Date('2026-05-19T00:00:00.000Z'),
              scheduledAt: null,
              startedAt: null,
              completedAt: new Date('2026-05-19T00:01:00.000Z')
            }])
          })
        })
      } as any);

      const res = await app.request(`/discovery/jobs/${JOB_ID}/cancel`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('cancelled');
    });

    it('rejects an org user that forwards a mismatched orgId query param', async () => {
      const res = await app.request(
        `/discovery/jobs/${JOB_ID}/cancel?orgId=11111111-1111-1111-1111-111111111111`,
        { method: 'POST', headers: { Authorization: 'Bearer token' } }
      );

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('denied');
    });
  });

  describe('site-scope authz (app-layer, RLS does not defend)', () => {
    const ORG = '00000000-0000-0000-0000-000000000000';
    const ASSET_IN = '00000000-0000-0000-0000-0000000000a0';
    const SITE_IN = '00000000-0000-0000-0000-0000000000s1';
    const SITE_OUT = '00000000-0000-0000-0000-0000000000s9';
    const DEVICE_ID = '00000000-0000-0000-0000-0000000000d1';

    function setSiteRestrictedAuth(allowedSiteIds: string[] | undefined) {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: ORG,
          partnerId: null,
          canAccessOrg: (orgId: string) => orgId === ORG,
          accessibleOrgIds: null
        });
        c.set('permissions', allowedSiteIds ? { allowedSiteIds } : {});
        return next();
      });
    }

    function mockAssetThenDevice(asset: any, device: any) {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([asset]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([device]),
            }),
          }),
        } as any);
    }

    it('omits profiles outside the caller site allowlist', async () => {
      setSiteRestrictedAuth([SITE_IN]);
      const now = new Date('2026-07-20T00:00:00.000Z');
      const profile = (id: string, siteId: string | null) => ({
        profile: {
          id,
          orgId: ORG,
          siteId,
          name: id,
          description: null,
          enabled: true,
          subnets: ['10.0.0.0/24'],
          methods: ['ping'],
          schedule: { type: 'manual' },
          deepScan: false,
          resolveHostnames: true,
          alertSettings: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([
              profile('profile-in', SITE_IN),
              profile('profile-out', SITE_OUT),
              profile('profile-null', null),
            ]),
          }),
        }),
      } as any).mockReturnValueOnce({
        from: () => ({ where: () => ({ groupBy: () => Promise.resolve([]) }) }),
      } as any);

      const res = await app.request('/discovery/profiles', {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((entry: any) => entry.id)).toEqual(['profile-in']);
    });

    it('denies scanning a profile outside the caller site before job creation', async () => {
      setSiteRestrictedAuth([SITE_IN]);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '00000000-0000-0000-0000-000000000099',
              orgId: ORG,
              siteId: SITE_OUT,
            }]),
          }),
        }),
      } as any);

      const res = await app.request('/discovery/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ profileId: '00000000-0000-0000-0000-000000000099' }),
      });

      expect(res.status).toBe(403);
      expect(createDiscoveryJobIfIdle).not.toHaveBeenCalled();
      expect(enqueueDiscoveryScanAfterCommit).not.toHaveBeenCalled();
    });

    it('rejects a mixed-site bulk approve atomically before any update', async () => {
      setSiteRestrictedAuth([SITE_IN]);
      const allowedAssetId = '00000000-0000-0000-0000-0000000000a1';
      const deniedAssetId = '00000000-0000-0000-0000-0000000000a2';
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: allowedAssetId, orgId: ORG, siteId: SITE_IN },
            { id: deniedAssetId, orgId: ORG, siteId: SITE_OUT },
          ]),
        }),
      } as any);
      const res = await app.request('/discovery/assets/bulk-approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ assetIds: [allowedAssetId, deniedAssetId] }),
      });

      expect(res.status).toBe(403);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('fails closed for a null-site asset metadata update', async () => {
      setSiteRestrictedAuth([SITE_IN]);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: ASSET_IN, orgId: ORG, siteId: null }]),
          }),
        }),
      } as any);
      const res = await app.request(`/discovery/assets/${ASSET_IN}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ label: 'denied' }),
      });

      expect(res.status).toBe(403);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('denies cancelling a job outside the caller site before any update', async () => {
      setSiteRestrictedAuth([SITE_IN]);
      const jobId = '00000000-0000-0000-0000-0000000000b1';
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: jobId,
              orgId: ORG,
              siteId: SITE_OUT,
              status: 'scheduled',
            }]),
          }),
        }),
      } as any);

      const res = await app.request(`/discovery/jobs/${jobId}/cancel`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(403);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('omits sibling-site and null-site assets from an authorized job detail', async () => {
      setSiteRestrictedAuth([SITE_IN]);
      const jobId = '00000000-0000-0000-0000-0000000000b2';
      const now = new Date('2026-07-20T00:00:00.000Z');
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: jobId, orgId: ORG, siteId: SITE_IN, status: 'completed',
                createdAt: now, scheduledAt: null, startedAt: null, completedAt: now,
              }]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([
                { asset: { id: 'asset-in', orgId: ORG, siteId: SITE_IN, linkedDeviceId: null, linkSource: null }, linkedDeviceId: null },
                { asset: { id: 'asset-out', orgId: ORG, siteId: SITE_OUT, linkedDeviceId: null, linkSource: null }, linkedDeviceId: null },
                { asset: { id: 'asset-null', orgId: ORG, siteId: null, linkedDeviceId: null, linkSource: null }, linkedDeviceId: null },
              ]),
            }),
          }),
        } as any);

      const res = await app.request(`/discovery/jobs/${jobId}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.assets.map((asset: any) => asset.id)).toEqual(['asset-in']);
    });

    describe('POST /assets/:id/link', () => {
      it('rejects when the asset is in a site outside the caller allowlist', async () => {
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetThenDevice(
          { id: ASSET_IN, orgId: ORG, siteId: SITE_OUT },
          { id: DEVICE_ID, orgId: ORG, siteId: SITE_OUT }
        );

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ deviceId: DEVICE_ID })
        });

        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.error).toBe('Access to this site denied');
        expect(db.update).not.toHaveBeenCalled();
      });

      it('blocks linking when the target device site is outside the caller allowlist', async () => {
        // Asset and device share an out-of-scope site (the same-site invariant
        // holds), so the link must still be refused for a site-restricted caller.
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetThenDevice(
          { id: ASSET_IN, orgId: ORG, siteId: SITE_OUT },
          { id: DEVICE_ID, orgId: ORG, siteId: SITE_OUT }
        );

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ deviceId: DEVICE_ID })
        });

        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.error).toBe('Access to this site denied');
      });

      it('allows linking when both asset and device sites are in the allowlist', async () => {
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetThenDevice(
          { id: ASSET_IN, orgId: ORG, siteId: SITE_IN },
          { id: DEVICE_ID, orgId: ORG, siteId: SITE_IN }
        );
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: ASSET_IN, orgId: ORG, linkedDeviceId: DEVICE_ID }])
            })
          })
        } as any);

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ deviceId: DEVICE_ID })
        });

        expect(res.status).toBe(200);
      });

      it('manual link sets linkSource to manual', async () => {
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetThenDevice(
          { id: ASSET_IN, orgId: ORG, siteId: SITE_IN },
          { id: DEVICE_ID, orgId: ORG, siteId: SITE_IN }
        );
        let capturedSetPayload: any;
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn((payload) => {
            capturedSetPayload = payload;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: ASSET_IN, orgId: ORG, linkedDeviceId: DEVICE_ID }])
              })
            };
          })
        } as any);

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ deviceId: DEVICE_ID })
        });

        expect(res.status).toBe(200);
        expect(capturedSetPayload).toMatchObject({
          linkedDeviceId: expect.any(String),
          approvalStatus: 'approved',
          linkSource: 'manual'
        });
      });

      it('clears auto_link_suppressed_at on manual link (explicit human assertion outranks a past unlink)', async () => {
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetThenDevice(
          { id: ASSET_IN, orgId: ORG, siteId: SITE_IN },
          { id: DEVICE_ID, orgId: ORG, siteId: SITE_IN }
        );
        let capturedSetPayload: any;
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn((payload) => {
            capturedSetPayload = payload;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{
                  id: ASSET_IN,
                  orgId: ORG,
                  linkedDeviceId: DEVICE_ID,
                  autoLinkSuppressedAt: null
                }])
              })
            };
          })
        } as any);

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ deviceId: DEVICE_ID })
        });

        expect(res.status).toBe(200);
        expect(capturedSetPayload).toMatchObject({
          autoLinkSuppressedAt: null
        });
      });

      describe('placement authority on link (#8359)', () => {
        const linkReq = () => app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ deviceId: DEVICE_ID })
        });
        function arrangeLinkWrite() {
          setSiteRestrictedAuth([SITE_IN]);
          mockAssetThenDevice(
            { id: ASSET_IN, orgId: ORG, siteId: SITE_IN },
            { id: DEVICE_ID, orgId: ORG, siteId: SITE_IN }
          );
          vi.mocked(db.update).mockReturnValueOnce({
            set: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: ASSET_IN, orgId: ORG, linkedDeviceId: DEVICE_ID }])
              })
            })
          } as any);
        }

        it('409 PLACEMENT_CONFLICT from the pre-check, before any write', async () => {
          setSiteRestrictedAuth([SITE_IN]);
          mockAssetThenDevice(
            { id: ASSET_IN, orgId: ORG, siteId: SITE_IN },
            { id: DEVICE_ID, orgId: ORG, siteId: SITE_IN }
          );
          const conflict = { device: { room: 'A' }, discovered: { room: 'B' } };
          vi.mocked(findLinkPlacementConflict).mockResolvedValueOnce(conflict as any);

          const res = await linkReq();
          expect(res.status).toBe(409);
          expect(await res.json()).toMatchObject({ code: 'PLACEMENT_CONFLICT', conflict });
          expect(db.transaction).not.toHaveBeenCalled();
          expect(db.update).not.toHaveBeenCalled();
          expect(writeRouteAudit).not.toHaveBeenCalled();
        });

        it('409 and no link audit when a conflict appears after the pre-check (rollback path)', async () => {
          arrangeLinkWrite();
          const conflict = { device: { room: 'A' }, discovered: { room: 'B' } };
          vi.mocked(reconcilePlacementOnLinkOrThrow).mockRejectedValueOnce(new PlacementLinkConflictError(conflict as any));

          const res = await linkReq();
          expect(res.status).toBe(409);
          expect(await res.json()).toMatchObject({ code: 'PLACEMENT_CONFLICT', conflict });
          expect(writeRouteAudit).not.toHaveBeenCalled();
        });

        it('409 PLACEMENT_CONCURRENT_UPDATE (not 500) when a concurrent placement write wins the unique index', async () => {
          arrangeLinkWrite();
          vi.mocked(reconcilePlacementOnLinkOrThrow).mockRejectedValueOnce(new PlacementConcurrentUpdateError());

          const res = await linkReq();
          expect(res.status).toBe(409);
          expect(await res.json()).toMatchObject({ code: 'PLACEMENT_CONCURRENT_UPDATE' });
          expect(writeRouteAudit).not.toHaveBeenCalled();
        });

        it('unlink never reconciles or clones placement back onto the asset', async () => {
          setSiteRestrictedAuth([SITE_IN]);
          vi.mocked(db.select).mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{
                  id: ASSET_IN, orgId: ORG, siteId: SITE_IN, linkedDeviceId: DEVICE_ID, linkSource: 'manual'
                }]),
              }),
            }),
          } as any);
          vi.mocked(db.update).mockReturnValueOnce({
            set: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: ASSET_IN, orgId: ORG, linkedDeviceId: null }])
              })
            })
          } as any);

          const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
            method: 'DELETE',
            headers: { Authorization: 'Bearer token' }
          });
          expect(res.status).toBe(200);
          expect(reconcilePlacementOnLinkOrThrow).not.toHaveBeenCalled();
        });
      });

      it('does not gate when the caller is unrestricted (no allowedSiteIds)', async () => {
        setSiteRestrictedAuth(undefined);
        mockAssetThenDevice(
          { id: ASSET_IN, orgId: ORG, siteId: SITE_OUT },
          { id: DEVICE_ID, orgId: ORG, siteId: SITE_OUT }
        );
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: ASSET_IN, orgId: ORG, linkedDeviceId: DEVICE_ID }])
            })
          })
        } as any);

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ deviceId: DEVICE_ID })
        });

        expect(res.status).toBe(200);
      });
    });

    describe('DELETE /assets/:id/link (unlink)', () => {
      function mockAssetOnly(asset: any) {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue(asset ? [asset] : []),
            }),
          }),
        } as any);
      }

      it('clears a manual link, keeps approval_status approved, sets auto_link_suppressed_at, writes audit', async () => {
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetOnly({
          id: ASSET_IN,
          orgId: ORG,
          siteId: SITE_IN,
          hostname: 'printer-1',
          ipAddress: '10.0.0.50',
          linkedDeviceId: DEVICE_ID,
          linkSource: 'manual'
        });
        let capturedSetPayload: any;
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn((payload) => {
            capturedSetPayload = payload;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{
                  id: ASSET_IN,
                  orgId: ORG,
                  hostname: 'printer-1',
                  ipAddress: '10.0.0.50',
                  linkedDeviceId: null,
                  linkSource: null,
                  autoLinkSuppressedAt: new Date()
                }])
              })
            };
          })
        } as any);

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        expect(capturedSetPayload).toMatchObject({
          linkedDeviceId: null,
          linkSource: null,
          autoLinkSuppressedAt: expect.any(Date)
        });
        expect(capturedSetPayload).not.toHaveProperty('approvalStatus');
        expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          action: 'discovery.asset.unlink'
        }));
      });

      it('rejects when the asset is in a site outside the caller allowlist', async () => {
        // Site-scope is app-layer-only (RLS does not defend it), so this guard is
        // the sole backstop — mirror the POST link route's site-denial coverage.
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetOnly({
          id: ASSET_IN,
          orgId: ORG,
          siteId: SITE_OUT,
          linkedDeviceId: DEVICE_ID,
          linkSource: 'manual'
        });

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.error).toBe('Access to this site denied');
        expect(db.update).not.toHaveBeenCalled();
      });

      it('unlinks an auto-linked asset and sets auto_link_suppressed_at (regression: previously 403)', async () => {
        // 2026-06-27 restricted unlink to manual links only; the spec
        // (2026-08-08-asset-link-lifecycle-design.md §A2/A4) reverses that now
        // that suppression makes unlink durable for auto-links too.
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetOnly({
          id: ASSET_IN,
          orgId: ORG,
          siteId: SITE_IN,
          linkedDeviceId: DEVICE_ID,
          linkSource: 'auto'
        });
        let capturedSetPayload: any;
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn((payload) => {
            capturedSetPayload = payload;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{
                  id: ASSET_IN,
                  orgId: ORG,
                  linkedDeviceId: null,
                  linkSource: null,
                  autoLinkSuppressedAt: new Date()
                }])
              })
            };
          })
        } as any);

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        expect(capturedSetPayload).toMatchObject({
          linkedDeviceId: null,
          linkSource: null,
          autoLinkSuppressedAt: expect.any(Date)
        });
      });

      it('unlinks a NULL-source linked asset (guard removed entirely, not just for manual)', async () => {
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetOnly({
          id: ASSET_IN,
          orgId: ORG,
          siteId: SITE_IN,
          linkedDeviceId: DEVICE_ID,
          linkSource: null
        });
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{
                id: ASSET_IN,
                orgId: ORG,
                linkedDeviceId: null,
                linkSource: null,
                autoLinkSuppressedAt: new Date()
              }])
            })
          })
        } as any);

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
      });

      it('is a no-op for an already-unlinked asset', async () => {
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetOnly({
          id: ASSET_IN,
          orgId: ORG,
          siteId: SITE_IN,
          linkedDeviceId: null,
          linkSource: null
        });

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        expect(db.update).not.toHaveBeenCalled();
        const body = await res.json();
        expect(body.id).toBe(ASSET_IN);
      });

      it('returns 404 when the asset is not found', async () => {
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetOnly(null);

        const res = await app.request(`/discovery/assets/${ASSET_IN}/link`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(404);
      });
    });

    describe('DELETE /assets/:id', () => {
      function mockAssetOnly(asset: any) {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([asset]),
            }),
          }),
        } as any);
      }

      it('rejects deleting an asset in a site outside the caller allowlist', async () => {
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetOnly({ id: ASSET_IN, orgId: ORG, hostname: 'h', ipAddress: '10.0.0.1', siteId: SITE_OUT });

        const res = await app.request(`/discovery/assets/${ASSET_IN}`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.error).toBe('Access to this site denied');
        expect(db.select).toHaveBeenCalledTimes(1);
        expect(db.transaction).not.toHaveBeenCalled();
      });

      it.each([
        { kind: 'managed', monitorId: '00000000-0000-0000-0000-000000000101' },
        { kind: 'unmanaged', monitorId: null },
        { kind: 'retired', monitorId: null, retiredAt: new Date() },
      ])('preserves history for a $kind network check bound to the asset', async ({ monitorId, ...check }) => {
        vi.mocked(db.select).mockReset();
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetOnly({ id: ASSET_IN, orgId: ORG, hostname: 'h', ipAddress: '10.0.0.1', siteId: SITE_IN });
        const checkId = '00000000-0000-0000-0000-000000000102';
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ ...check, monitorId, checkId }]),
          }),
        } as any);

        const res = await app.request(`/discovery/assets/${ASSET_IN}`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: 'asset_has_retained_network_checks',
          monitorIds: monitorId ? [monitorId] : [],
          checkIds: [checkId],
        });
        expect(db.transaction).not.toHaveBeenCalled();
        expect(db.delete).not.toHaveBeenCalled();
      });

      it('allows deleting an asset whose site is in the allowlist', async () => {
        setSiteRestrictedAuth([SITE_IN]);
        mockAssetOnly({ id: ASSET_IN, orgId: ORG, hostname: 'h', ipAddress: '10.0.0.1', siteId: SITE_IN });
        vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({
          select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }),
          delete: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })
        }));

        const res = await app.request(`/discovery/assets/${ASSET_IN}`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
      });

      it('deletes saved topology_layout rows for the asset within the delete transaction (#1728)', async () => {
        setSiteRestrictedAuth(undefined);
        mockAssetOnly({ id: ASSET_IN, orgId: ORG, hostname: 'h', ipAddress: '10.0.0.1', siteId: SITE_OUT });
        const txDelete = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
        vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({
          select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }),
          delete: txDelete,
        }));

        const res = await app.request(`/discovery/assets/${ASSET_IN}`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        // The transaction must issue a delete against the topology_layout table.
        const deletedTables = txDelete.mock.calls.map((call) => call[0]);
        expect(deletedTables).toContain(topologyLayout);
      });

      it('does not gate deletion when the caller is unrestricted', async () => {
        setSiteRestrictedAuth(undefined);
        mockAssetOnly({ id: ASSET_IN, orgId: ORG, hostname: 'h', ipAddress: '10.0.0.1', siteId: SITE_OUT });
        vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({
          select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) }),
          delete: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })
        }));

        const res = await app.request(`/discovery/assets/${ASSET_IN}`, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
      });
    });
  });

  describe('PATCH /assets/:id type override', () => {
    const ASSET_ID = '00000000-0000-0000-0000-000000000010';
    const ORG = '00000000-0000-0000-0000-000000000000';

    it('sets assetType and marks typeSource=manual', async () => {
      let capturedSetPayload: any;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn((payload) => {
          capturedSetPayload = payload;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{
                id: ASSET_ID,
                orgId: ORG,
                assetType: 'router',
                typeSource: 'manual',
                detectedAssetType: null,
                hostname: null,
                label: null,
                ipAddress: '10.0.0.1',
              }])
            })
          };
        })
      } as any);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ assetType: 'router' })
      });

      expect(res.status).toBe(200);
      expect(capturedSetPayload).toMatchObject({ assetType: 'router', typeSource: 'manual' });
      const body = await res.json();
      expect(body.assetType).toBe('router');
      expect(body.typeSource).toBe('manual');
    });

    it('does not expose a stale cross-site link in the update response', async () => {
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: ASSET_ID,
              orgId: ORG,
              siteId: '00000000-0000-0000-0000-000000000001',
              assetType: 'workstation',
              typeSource: 'auto',
              hostname: 'site-a-host',
              label: 'updated label',
              ipAddress: '192.168.1.25',
              linkedDeviceId: '00000000-0000-0000-0000-000000000099',
              linkSource: 'auto',
            }]),
          }),
        }),
      } as any);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ label: 'updated label' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        linkedDeviceId: null,
        linkSource: null,
      });
    });

    it('accepts label:null (empty Display Name) and clears the label (#2198)', async () => {
      let capturedSetPayload: any;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn((payload) => {
          capturedSetPayload = payload;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{
                id: ASSET_ID,
                orgId: ORG,
                assetType: 'camera',
                typeSource: 'manual',
                detectedAssetType: null,
                hostname: null,
                label: null,
                ipAddress: '10.0.0.1',
              }])
            })
          };
        })
      } as any);

      // Exact body AssetDetailModal sends for an asset with an empty Display
      // Name — label must be nullable, not just optional.
      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ label: null, notes: null, tags: [], assetType: 'camera' })
      });

      expect(res.status).toBe(200);
      expect(capturedSetPayload).toMatchObject({ label: null, assetType: 'camera', typeSource: 'manual' });
    });

    it('rejects an invalid assetType value', async () => {
      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ assetType: 'gateway' })
      });

      expect(res.status).toBe(400);
    });

    it('rejects assetType and resetTypeToAuto together', async () => {
      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ assetType: 'router', resetTypeToAuto: true })
      });

      expect(res.status).toBe(400);
    });

    it('rejects a PATCH whose only field is a falsy no-op (resetTypeToAuto:false)', async () => {
      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ resetTypeToAuto: false })
      });

      expect(res.status).toBe(400);
    });

    it('resetTypeToAuto restores detectedAssetType and sets typeSource=auto', async () => {
      // DB resolves coalesce(detected_asset_type, asset_type) to 'workstation'
      let capturedSetPayload: any;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn((payload) => {
          capturedSetPayload = payload;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{
                id: ASSET_ID,
                orgId: ORG,
                assetType: 'workstation',
                typeSource: 'auto',
                detectedAssetType: 'workstation',
                hostname: null,
                label: null,
                ipAddress: '10.0.0.1',
              }])
            })
          };
        })
      } as any);

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ resetTypeToAuto: true })
      });

      expect(res.status).toBe(200);
      expect(capturedSetPayload).toMatchObject({ typeSource: 'auto' });
      // assetType must be a Drizzle sql`coalesce(...)` expression, not a plain
      // string — a plain 'workstation' would pass `.toBeDefined()` while masking
      // a regression where the coalesce was dropped.
      expect(typeof capturedSetPayload.assetType).toBe('object');
      expect(Array.isArray((capturedSetPayload.assetType as any).queryChunks)).toBe(true);
      const body = await res.json();
      expect(body.assetType).toBe('workstation');
      expect(body.typeSource).toBe('auto');
    });

    it('GET /assets/:id returns typeSource and detectedAssetType', async () => {
      const now = new Date();
      (db.select as any).mockReturnValueOnce({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              leftJoin: () => ({
                leftJoin: () => ({
                  leftJoin: () => ({
                    where: () => ({ limit: () => Promise.resolve([{
                      asset: {
                        id: ASSET_ID,
                        orgId: ORG,
                        siteId: '00000000-0000-0000-0000-000000000001',
                        assetType: 'router',
                        approvalStatus: 'approved',
                        isOnline: true,
                        hostname: null,
                        label: null,
                        ipAddress: '10.0.0.1',
                        macAddress: null,
                        manufacturer: null,
                        model: null,
                        openPorts: [],
                        osFingerprint: null,
                        snmpData: null,
                        responseTimeMs: null,
                        linkedDeviceId: null,
                        linkSource: null,
                        typeSource: 'manual',
                        detectedAssetType: 'workstation',
                        discoveryMethods: [],
                        notes: null,
                        tags: [],
                        firstSeenAt: now,
                        lastSeenAt: now,
                        createdAt: now,
                        updatedAt: now,
                      },
                      snmpMonitoringEnabled: false,
                      networkMonitoringEnabled: false,
                      linkedDeviceHostname: null,
                      linkedDeviceDisplayName: null,
                      profileId: null,
                      profileName: null,
                      profileSubnets: null,
                      suggestedBridgeDeviceId: null,
                      siteName: null,
                    }]) }),
                  }),
                }),
              }),
            }),
          }),
        }),
      });

      const res = await app.request(`/discovery/assets/${ASSET_ID}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.typeSource).toBe('manual');
      expect(body.data.detectedAssetType).toBe('workstation');
    });
  });
  describe('PATCH /assets/:id siteId (site move)', () => {
    const ORG = '00000000-0000-0000-0000-000000000000';
    const ASSET_ID = '00000000-0000-0000-0000-000000000010';
    const SITE_FROM = '00000000-0000-0000-0000-0000000000a1';
    const SITE_TO = '00000000-0000-0000-0000-0000000000a2';

    function setSiteRestrictedAuth(allowedSiteIds: string[] | undefined) {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: ORG,
          partnerId: null,
          canAccessOrg: (orgId: string) => orgId === ORG,
          accessibleOrgIds: null,
        });
        c.set('permissions', allowedSiteIds ? { allowedSiteIds } : {});
        return next();
      });
    }

    // mockImplementation survives vi.clearAllMocks(); start each case unrestricted.
    beforeEach(() => setSiteRestrictedAuth(undefined));

    /** Asset lookup (loadAuthorizedAsset) followed by the target-site lookup. */
    function mockAssetThenSite(asset: any, site: any) {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(asset ? [asset] : []) }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(site ? [site] : []) }),
          }),
        } as any);
    }

    const patch = (body: unknown) => app.request(`/discovery/assets/${ASSET_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body),
    });

    it('rejects a target site that belongs to another org without writing', async () => {
      mockAssetThenSite({ id: ASSET_ID, orgId: ORG, siteId: SITE_FROM }, null);

      const res = await patch({ siteId: SITE_TO });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Target site not found or belongs to a different organization' });
      expect(db.update).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(moveDiscoveredAssetsToSite).not.toHaveBeenCalled();
    });

    it('denies a site-restricted caller moving an asset into a site outside their allowlist', async () => {
      setSiteRestrictedAuth([SITE_FROM]);
      mockAssetThenSite({ id: ASSET_ID, orgId: ORG, siteId: SITE_FROM }, { id: SITE_TO });

      const res = await patch({ siteId: SITE_TO });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Access to this site denied' });
      expect(db.transaction).not.toHaveBeenCalled();
      expect(moveDiscoveredAssetsToSite).not.toHaveBeenCalled();
    });

    it('runs the move through the service inside one transaction and reports the summary', async () => {
      mockAssetThenSite({ id: ASSET_ID, orgId: ORG, siteId: SITE_FROM }, { id: SITE_TO });
      vi.mocked(moveDiscoveredAssetsToSite).mockResolvedValueOnce([{
        assetId: ASSET_ID,
        moved: true,
        previousSiteId: SITE_FROM,
        unlinkedDeviceId: '00000000-0000-0000-0000-0000000000d9',
        monitorsReattached: 2,
        topologyPoliciesDisabled: 1,
      }]);

      let capturedSetPayload: any;
      const tx = {
        update: vi.fn(() => ({
          set: vi.fn((payload: any) => {
            capturedSetPayload = payload;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{
                  id: ASSET_ID, orgId: ORG, siteId: SITE_TO, label: 'Core switch', hostname: null,
                  ipAddress: '10.0.0.1', linkedDeviceId: null, linkSource: null,
                }]),
              }),
            };
          }),
        })),
      };
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn(tx));

      const res = await patch({ siteId: SITE_TO, label: 'Core switch' });

      expect(res.status).toBe(200);
      expect(moveDiscoveredAssetsToSite).toHaveBeenCalledTimes(1);
      expect(moveDiscoveredAssetsToSite).toHaveBeenCalledWith({
        tx, orgId: ORG, assetIds: [ASSET_ID], targetSiteId: SITE_TO,
      });
      // The remaining field edits ride the same transaction, after the move.
      expect(capturedSetPayload).toMatchObject({ label: 'Core switch' });
      expect(capturedSetPayload).not.toHaveProperty('siteId');
      expect(db.update).not.toHaveBeenCalled();

      const body = await res.json();
      expect(body.siteId).toBe(SITE_TO);
      expect(body.siteMove).toEqual({ unlinkedDevice: true, monitorsReattached: 2, topologyPoliciesDisabled: 1 });
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'discovery.asset.update',
        details: expect.objectContaining({
          changedFields: expect.arrayContaining(['siteId', 'label']),
          siteMove: expect.objectContaining({ fromSiteId: SITE_FROM, toSiteId: SITE_TO }),
        }),
      }));
    });

    it('treats siteId equal to the current site as a no-op and still requires another change', async () => {
      mockAssetThenSite({ id: ASSET_ID, orgId: ORG, siteId: SITE_FROM }, null);

      const res = await patch({ siteId: SITE_FROM });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'No updates provided' });
      expect(db.transaction).not.toHaveBeenCalled();
      expect(moveDiscoveredAssetsToSite).not.toHaveBeenCalled();
    });

    it('404s when the asset does not exist in the caller org', async () => {
      mockAssetThenSite(null, null);

      const res = await patch({ siteId: SITE_TO });

      expect(res.status).toBe(404);
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });
  describe('PATCH /profiles/:id siteId (profile site move)', () => {
    const ORG = '00000000-0000-0000-0000-000000000000';
    const PROFILE_ID = '00000000-0000-0000-0000-000000000020';
    const SITE_FROM = '00000000-0000-0000-0000-0000000000a1';
    const SITE_TO = '00000000-0000-0000-0000-0000000000a2';
    const ASSET_A = '00000000-0000-0000-0000-0000000000e1';
    const ASSET_B = '00000000-0000-0000-0000-0000000000e2';
    const existingProfile = {
      id: PROFILE_ID, orgId: ORG, siteId: SITE_FROM, snmpCommunities: [], snmpCredentials: null,
    };

    function setSiteRestrictedAuth(allowedSiteIds: string[] | undefined) {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: ORG,
          partnerId: null,
          canAccessOrg: (orgId: string) => orgId === ORG,
          accessibleOrgIds: null,
        });
        c.set('permissions', allowedSiteIds ? { allowedSiteIds } : {});
        return next();
      });
    }

    beforeEach(() => {
      setSiteRestrictedAuth(undefined);
      // vi.clearAllMocks() keeps queued mockReturnValueOnce values; an earlier
      // block that queued more lookups than its route consumed would otherwise
      // feed this block's first select. mockReset restores the vi.fn default.
      vi.mocked(db.select).mockReset();
      vi.mocked(db.update).mockReset();
      vi.mocked(db.transaction).mockReset();
    });

    const limitSelect = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: recordingLimit(rows) }),
      }),
    } as any);

    /** Profile lookup followed by the target-site lookup. */
    function mockProfileThenSite(profile: any, site: any) {
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect(profile ? [profile] : []))
        .mockReturnValueOnce(limitSelect(site ? [site] : []));
    }

    /** A movable-asset selection: select({id}).from(assets).innerJoin(jobs).where(...). */
    const candidateSelect = (rows: Array<{ id: string }>) => ({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }),
      }),
    });

    function mockProfileUpdate(updatedRow: any) {
      const setSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([updatedRow]) }),
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setSpy } as any);
      return setSpy;
    }

    const patch = (body: unknown) => app.request(`/discovery/profiles/${PROFILE_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body),
    });

    it('rejects widening subnets past the agent limit without DeepScan, but allows it with DeepScan on the profile', async () => {
      vi.mocked(db.select).mockReturnValueOnce(limitSelect([{ ...existingProfile, subnets: ['10.0.0.0/24'], deepScan: false }]));
      const res = await patch({ subnets: ['10.0.0.0/8'] });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain('65,536');
      expect(db.update).not.toHaveBeenCalled();

      vi.mocked(db.select).mockReturnValueOnce(limitSelect([{ ...existingProfile, subnets: ['10.0.0.0/24'], deepScan: true }]));
      mockProfileUpdate({ ...existingProfile, subnets: ['10.0.0.0/8'], deepScan: true });
      const ok = await patch({ subnets: ['10.0.0.0/8'] });
      expect(ok.status).toBe(200);
    });

    it('rejects a target site that belongs to another org without writing', async () => {
      mockProfileThenSite(existingProfile, null);

      const res = await patch({ siteId: SITE_TO });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Target site not found or belongs to a different organization' });
      expect(db.update).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(moveDiscoveredAssetsToSite).not.toHaveBeenCalled();
    });

    it('denies a site-restricted caller moving the profile into a site outside their allowlist', async () => {
      setSiteRestrictedAuth([SITE_FROM]);
      mockProfileThenSite(existingProfile, { id: SITE_TO });

      const res = await patch({ siteId: SITE_TO });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Access to this site denied' });
      expect(db.update).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(moveDiscoveredAssetsToSite).not.toHaveBeenCalled();
    });

    it('changes the site without moving assets when moveDiscoveredAssets is not set', async () => {
      mockProfileThenSite(existingProfile, { id: SITE_TO });
      const setSpy = mockProfileUpdate({ ...existingProfile, siteId: SITE_TO, name: 'HQ' });

      const res = await patch({ siteId: SITE_TO, name: 'HQ' });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ siteId: SITE_TO, name: 'HQ' }));
      expect(moveDiscoveredAssetsToSite).not.toHaveBeenCalled();
      const body = await res.json();
      expect(body.siteId).toBe(SITE_TO);
      expect(body.assetMove).toBeUndefined();
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'discovery.profile.update',
        details: expect.objectContaining({
          siteMove: expect.objectContaining({ fromSiteId: SITE_FROM, toSiteId: SITE_TO, assetMove: null }),
        }),
      }));
    });

    it('moves exactly the candidate assets through the service inside one transaction and reports the summary', async () => {
      mockProfileThenSite(existingProfile, { id: SITE_TO });
      vi.mocked(moveDiscoveredAssetsToSite).mockResolvedValueOnce([
        { assetId: ASSET_A, moved: true, previousSiteId: SITE_FROM, unlinkedDeviceId: '00000000-0000-0000-0000-0000000000d9', monitorsReattached: 2, topologyPoliciesDisabled: 1 },
        { assetId: ASSET_B, moved: true, previousSiteId: SITE_FROM, unlinkedDeviceId: null, monitorsReattached: 0, topologyPoliciesDisabled: 1 },
      ]);

      let capturedSetPayload: any;
      const tx = {
        select: vi.fn().mockReturnValueOnce(candidateSelect([{ id: ASSET_A }, { id: ASSET_B }])),
        update: vi.fn(() => ({
          set: vi.fn((payload: any) => {
            capturedSetPayload = payload;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ ...existingProfile, siteId: SITE_TO, name: 'Nightly' }]),
              }),
            };
          }),
        })),
      };
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn(tx));

      const res = await patch({ siteId: SITE_TO, moveDiscoveredAssets: true });

      expect(res.status).toBe(200);
      expect(moveDiscoveredAssetsToSite).toHaveBeenCalledTimes(1);
      expect(moveDiscoveredAssetsToSite).toHaveBeenCalledWith({
        tx, orgId: ORG, assetIds: [ASSET_A, ASSET_B], targetSiteId: SITE_TO,
      });
      expect(capturedSetPayload).toMatchObject({ siteId: SITE_TO });
      expect(db.update).not.toHaveBeenCalled();

      const body = await res.json();
      expect(body.siteId).toBe(SITE_TO);
      expect(body.assetMove).toEqual({
        candidates: 2, moved: 2, unlinkedDevices: 1, monitorsReattached: 2, topologyPoliciesDisabled: 2,
      });
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'discovery.profile.update',
        details: expect.objectContaining({
          changedFields: expect.arrayContaining(['siteId', 'moveDiscoveredAssets']),
          siteMove: expect.objectContaining({
            fromSiteId: SITE_FROM, toSiteId: SITE_TO, assetMove: expect.objectContaining({ moved: 2 }),
          }),
        }),
      }));
    });

    it('treats siteId equal to the current site as a no-op for the site while other fields still apply', async () => {
      vi.mocked(db.select).mockReturnValueOnce(limitSelect([existingProfile]));
      const setSpy = mockProfileUpdate({ ...existingProfile, name: 'Renamed' });

      const res = await patch({ siteId: SITE_FROM, name: 'Renamed', moveDiscoveredAssets: true });

      expect(res.status).toBe(200);
      // Only one select ran (the profile lookup): no target-site gate for the same site.
      expect(db.select).toHaveBeenCalledTimes(1);
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ name: 'Renamed' }));
      expect(setSpy).not.toHaveBeenCalledWith(expect.objectContaining({ siteId: expect.anything() }));
      expect(db.transaction).not.toHaveBeenCalled();
      expect(moveDiscoveredAssetsToSite).not.toHaveBeenCalled();
      expect((await res.json()).assetMove).toBeUndefined();
    });

    it('GET /profiles/:id/movable-assets returns the candidate count and the current site', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([{ ...existingProfile, name: 'HQ' }]))
        .mockReturnValueOnce(candidateSelect([{ id: ASSET_A }, { id: ASSET_B }]) as any);

      const res = await app.request(`/discovery/profiles/${PROFILE_ID}/movable-assets`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ count: 2, siteId: SITE_FROM });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('GET /profiles/:id/movable-assets 404s for a profile outside the caller org', async () => {
      vi.mocked(db.select).mockReturnValueOnce(limitSelect([]));

      const res = await app.request(`/discovery/profiles/${PROFILE_ID}/movable-assets`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(404);
    });
  });

  describe('PATCH /profiles/:id SNMP credential origin binding', () => {
    const ORG = '00000000-0000-0000-0000-000000000000';
    const PROFILE_ID = '00000000-0000-0000-0000-000000000030';
    const SITE = '00000000-0000-0000-0000-0000000000b1';

    function setAuth() {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: ORG,
          partnerId: null,
          canAccessOrg: (orgId: string) => orgId === ORG,
          accessibleOrgIds: null,
        });
        c.set('permissions', {});
        return next();
      });
    }

    beforeEach(() => {
      setAuth();
      vi.mocked(db.select).mockReset();
      vi.mocked(db.update).mockReset();
      vi.mocked(db.transaction).mockReset();
    });

    const limitSelect = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: recordingLimit(rows) }),
      }),
    } as any);

    function mockProfileLookup(profile: any) {
      vi.mocked(db.select).mockReturnValueOnce(limitSelect(profile ? [profile] : []));
    }

    function mockProfileUpdate(updatedRow: any) {
      const setSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([updatedRow]) }),
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setSpy } as any);
      return setSpy;
    }

    const patch = (body: unknown) => app.request(`/discovery/profiles/${PROFILE_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body),
    });

    const existingProfileWithSecrets = {
      id: PROFILE_ID,
      orgId: ORG,
      siteId: SITE,
      subnets: ['10.0.1.0/24', '10.0.2.0/24'],
      snmpCommunities: ['enc:v1:mock-community'],
      snmpCredentials: { version: 'v3', username: 'poller', authPassphrase: 'enc:v1:mock-auth' },
    };

    it('refuses an added subnet that leaves stored SNMP communities untouched', async () => {
      mockProfileLookup(existingProfileWithSecrets);

      const res = await patch({ subnets: ['10.0.1.0/24', '10.0.2.0/24', '10.0.3.0/24'] });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Adding or changing subnets requires re-entering the SNMP credentials, or clearing them',
      });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('refuses a widened subnet set that echoes masked SNMP credentials back', async () => {
      mockProfileLookup(existingProfileWithSecrets);

      const res = await patch({
        subnets: ['10.0.1.0/24', '10.0.2.0/24', '10.0.3.0/24'],
        snmpCommunities: ['********'],
        snmpCredentials: { version: 'v3', username: 'poller', authPassphrase: '********' },
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Adding or changing subnets requires re-entering the SNMP credentials, or clearing them',
      });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('refuses a changed (not just added) subnet under the same widening rule', async () => {
      mockProfileLookup(existingProfileWithSecrets);

      // Drops 10.0.2.0/24 but ALSO introduces 10.0.5.0/24 — a net change, not
      // a pure narrowing, so it must still require fresh secrets.
      const res = await patch({ subnets: ['10.0.1.0/24', '10.0.5.0/24'] });

      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('allows a widened subnet set when fresh SNMP secrets are supplied', async () => {
      mockProfileLookup(existingProfileWithSecrets);
      const setSpy = mockProfileUpdate({ ...existingProfileWithSecrets, subnets: ['10.0.1.0/24', '10.0.2.0/24', '10.0.3.0/24'] });

      const res = await patch({
        subnets: ['10.0.1.0/24', '10.0.2.0/24', '10.0.3.0/24'],
        snmpCommunities: ['fresh-community'],
        snmpCredentials: { version: 'v3', username: 'poller', authPassphrase: 'fresh-secret' },
      });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalled();
    });

    it('allows a widened subnet set when the stored secrets are explicitly cleared', async () => {
      mockProfileLookup(existingProfileWithSecrets);
      const setSpy = mockProfileUpdate({ ...existingProfileWithSecrets, subnets: ['10.0.1.0/24', '10.0.2.0/24', '10.0.3.0/24'] });

      const res = await patch({
        subnets: ['10.0.1.0/24', '10.0.2.0/24', '10.0.3.0/24'],
        snmpCommunities: [],
        snmpCredentials: null,
      });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalled();
    });

    it('allows narrowing subnets (removal only) without touching stored secrets', async () => {
      mockProfileLookup(existingProfileWithSecrets);
      const setSpy = mockProfileUpdate({ ...existingProfileWithSecrets, subnets: ['10.0.1.0/24'] });

      const res = await patch({ subnets: ['10.0.1.0/24'] });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalled();
    });

    it('allows a profile update that never touches subnets, even with stored secrets present', async () => {
      mockProfileLookup(existingProfileWithSecrets);
      const setSpy = mockProfileUpdate({ ...existingProfileWithSecrets, name: 'Renamed' });

      const res = await patch({ name: 'Renamed' });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalled();
    });

    const existingProfileWithSecretsAndExclusions = {
      ...existingProfileWithSecrets,
      excludeIps: ['10.0.1.5', '10.0.1.6'],
    };

    it('refuses removing an excluded IP that un-walls a host inside an already-approved subnet', async () => {
      mockProfileLookup(existingProfileWithSecretsAndExclusions);

      const res = await patch({ excludeIps: ['10.0.1.6'] });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Adding or changing subnets requires re-entering the SNMP credentials, or clearing them',
      });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('refuses clearing excludeIps entirely while stored SNMP secrets are left untouched', async () => {
      mockProfileLookup(existingProfileWithSecretsAndExclusions);

      const res = await patch({ excludeIps: [] });

      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('allows removing an excluded IP when fresh SNMP secrets are supplied', async () => {
      mockProfileLookup(existingProfileWithSecretsAndExclusions);
      const setSpy = mockProfileUpdate({ ...existingProfileWithSecretsAndExclusions, excludeIps: ['10.0.1.6'] });

      const res = await patch({
        excludeIps: ['10.0.1.6'],
        snmpCommunities: ['fresh-community'],
        snmpCredentials: { version: 'v3', username: 'poller', authPassphrase: 'fresh-secret' },
      });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalled();
    });

    it('allows widening excludeIps (adding more exclusions) without touching stored secrets', async () => {
      mockProfileLookup(existingProfileWithSecretsAndExclusions);
      const setSpy = mockProfileUpdate({ ...existingProfileWithSecretsAndExclusions, excludeIps: ['10.0.1.5', '10.0.1.6', '10.0.1.7'] });

      const res = await patch({ excludeIps: ['10.0.1.5', '10.0.1.6', '10.0.1.7'] });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalled();
    });

    it('refuses a bare siteId move while stored SNMP secrets are left untouched', async () => {
      const OTHER_SITE = '00000000-0000-0000-0000-0000000000c2';
      vi.mocked(db.select).mockReturnValueOnce(limitSelect([existingProfileWithSecrets]));

      const res = await patch({ siteId: OTHER_SITE });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Adding or changing subnets requires re-entering the SNMP credentials, or clearing them',
      });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('allows a siteId move when fresh SNMP secrets are supplied', async () => {
      const OTHER_SITE = '00000000-0000-0000-0000-0000000000c2';
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([existingProfileWithSecrets]))
        .mockReturnValueOnce(limitSelect([{ id: OTHER_SITE }]));
      const setSpy = mockProfileUpdate({ ...existingProfileWithSecrets, siteId: OTHER_SITE });

      const res = await patch({
        siteId: OTHER_SITE,
        snmpCommunities: ['fresh-community'],
        snmpCredentials: { version: 'v3', username: 'poller', authPassphrase: 'fresh-secret' },
      });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalled();
    });

    it('allows a siteId move when stored secrets are explicitly cleared', async () => {
      const OTHER_SITE = '00000000-0000-0000-0000-0000000000c2';
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([existingProfileWithSecrets]))
        .mockReturnValueOnce(limitSelect([{ id: OTHER_SITE }]));
      const setSpy = mockProfileUpdate({ ...existingProfileWithSecrets, siteId: OTHER_SITE });

      const res = await patch({ siteId: OTHER_SITE, snmpCommunities: [], snmpCredentials: null });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalled();
    });

    it('allows a siteId move without stored secrets untouched when no secrets are stored', async () => {
      const OTHER_SITE = '00000000-0000-0000-0000-0000000000c2';
      const noSecretsProfile = { ...existingProfileWithSecrets, snmpCommunities: [], snmpCredentials: null };
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([noSecretsProfile]))
        .mockReturnValueOnce(limitSelect([{ id: OTHER_SITE }]));
      const setSpy = mockProfileUpdate({ ...noSecretsProfile, siteId: OTHER_SITE });

      const res = await patch({ siteId: OTHER_SITE });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalled();
    });
  });

  describe('pinned scan agent (#7969)', () => {
    const ORG = '00000000-0000-0000-0000-000000000000';
    const OTHER_ORG = '00000000-0000-0000-0000-0000000000ff';
    const PROFILE_ID = '00000000-0000-0000-0000-000000000020';
    const SITE = '00000000-0000-0000-0000-0000000000a1';
    const SITE_TO = '00000000-0000-0000-0000-0000000000a2';
    const DEVICE = '00000000-0000-0000-0000-0000000000d1';
    const pinnable = { id: DEVICE, orgId: ORG, siteId: SITE, agentId: 'agent-1', isEphemeral: false };
    const existingProfile = {
      id: PROFILE_ID, orgId: ORG, siteId: SITE, subnets: ['10.0.0.0/24'], excludeIps: [],
      snmpCommunities: [], snmpCredentials: null, deepScan: false, pinnedDeviceId: null,
    };

    const limitSelect = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: recordingLimit(rows) }),
      }),
    } as any);

    beforeEach(() => {
      vi.mocked(db.select).mockReset();
      vi.mocked(db.update).mockReset();
      vi.mocked(db.insert).mockClear();
    });

    const post = (extra: Record<string, unknown>) => app.request('/discovery/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        name: 'Pinned', siteId: SITE, subnets: ['10.0.0.0/24'], methods: ['ping'],
        schedule: { type: 'interval', intervalMinutes: 30 }, ...extra,
      }),
    });

    const patch = (body: unknown) => app.request(`/discovery/profiles/${PROFILE_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body),
    });

    function mockProfileUpdate(updatedRow: any) {
      const setSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([updatedRow]) }),
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setSpy } as any);
      return setSpy;
    }

    it('creates a profile pinned to a device in its own org and site', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([{ id: SITE }]))
        .mockReturnValueOnce(limitSelect([pinnable]));
      const values = vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: PROFILE_ID, orgId: ORG, pinnedDeviceId: DEVICE }])) }));
      vi.mocked(db.insert).mockReturnValueOnce({ values } as any);

      const res = await post({ pinnedDeviceId: DEVICE });

      expect(res.status).toBe(201);
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ pinnedDeviceId: DEVICE }));
    });

    it('cross-org forge: rejects pinning a device from another organization without writing', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([{ id: SITE }]))
        .mockReturnValueOnce(limitSelect([{ ...pinnable, orgId: OTHER_ORG }]));

      const res = await post({ pinnedDeviceId: DEVICE });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/organization/i);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects a device that is not visible (RLS-hidden / unknown), in another site, ephemeral, or agentless', async () => {
      for (const row of [null, { ...pinnable, siteId: SITE_TO }, { ...pinnable, isEphemeral: true }, { ...pinnable, agentId: null }]) {
        vi.mocked(db.select)
          .mockReturnValueOnce(limitSelect([{ id: SITE }]))
          .mockReturnValueOnce(limitSelect(row ? [row] : []));
        const res = await post({ pinnedDeviceId: DEVICE });
        expect(res.status).toBe(400);
      }
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects a malformed pinnedDeviceId at the schema', async () => {
      const res = await post({ pinnedDeviceId: 'agent-1' });
      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('PATCH pins, and null clears the pin without a device lookup', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([existingProfile]))
        .mockReturnValueOnce(limitSelect([pinnable]));
      const pinSpy = mockProfileUpdate({ ...existingProfile, pinnedDeviceId: DEVICE });
      const pinned = await patch({ pinnedDeviceId: DEVICE });
      expect(pinned.status).toBe(200);
      expect(pinSpy).toHaveBeenCalledWith(expect.objectContaining({ pinnedDeviceId: DEVICE }));

      vi.mocked(db.select).mockReturnValueOnce(limitSelect([{ ...existingProfile, pinnedDeviceId: DEVICE }]));
      const clearSpy = mockProfileUpdate({ ...existingProfile, pinnedDeviceId: null });
      const cleared = await patch({ pinnedDeviceId: null });
      expect(cleared.status).toBe(200);
      expect(clearSpy).toHaveBeenCalledWith(expect.objectContaining({ pinnedDeviceId: null }));
      expect(db.select).toHaveBeenCalledTimes(3);
    });

    it('PATCH cross-org forge: rejects pinning another org\'s device without writing', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([existingProfile]))
        .mockReturnValueOnce(limitSelect([{ ...pinnable, orgId: OTHER_ORG }]));

      const res = await patch({ pinnedDeviceId: DEVICE });

      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('PATCH site move re-validates a stored pin against the NEW site instead of carrying it silently', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([{ ...existingProfile, pinnedDeviceId: DEVICE }]))
        .mockReturnValueOnce(limitSelect([{ id: SITE_TO }]))
        .mockReturnValueOnce(limitSelect([pinnable]));

      const res = await patch({ siteId: SITE_TO });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/site/i);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('PATCH: an unrelated edit that re-sends an unchanged (now stale) pin saves without re-validating it', async () => {
      // The form always re-sends the current pin. A pin whose device has since
      // moved site must not lock renames/schedule edits; the scan fails at run time.
      vi.mocked(db.select).mockReturnValueOnce(limitSelect([{ ...existingProfile, pinnedDeviceId: DEVICE }]));
      const setSpy = mockProfileUpdate({ ...existingProfile, name: 'Renamed', pinnedDeviceId: DEVICE });

      const res = await patch({ name: 'Renamed', pinnedDeviceId: DEVICE });

      expect(res.status).toBe(200);
      expect(db.select).toHaveBeenCalledTimes(1); // no device lookup
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ name: 'Renamed' }));
    });

    it('PATCH site move carries a stored pin that is valid in the new site', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([{ ...existingProfile, pinnedDeviceId: DEVICE }]))
        .mockReturnValueOnce(limitSelect([{ id: SITE_TO }]))
        .mockReturnValueOnce(limitSelect([{ ...pinnable, siteId: SITE_TO }]));
      mockProfileUpdate({ ...existingProfile, siteId: SITE_TO, pinnedDeviceId: DEVICE });

      const res = await patch({ siteId: SITE_TO });

      expect(res.status).toBe(200);
      expect(db.select).toHaveBeenCalledTimes(3);
    });

    it('PATCH site move with pinnedDeviceId null clears the pin without a device lookup', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([{ ...existingProfile, pinnedDeviceId: DEVICE }]))
        .mockReturnValueOnce(limitSelect([{ id: SITE_TO }]));
      const setSpy = mockProfileUpdate({ ...existingProfile, siteId: SITE_TO, pinnedDeviceId: null });

      const res = await patch({ siteId: SITE_TO, pinnedDeviceId: null });

      expect(res.status).toBe(200);
      expect(db.select).toHaveBeenCalledTimes(2);
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ siteId: SITE_TO, pinnedDeviceId: null }));
    });

    it('GET /profiles projects pinnedDeviceId (a dropped field would make the form save null and silently unpin)', async () => {
      const now = new Date();
      const base = {
        orgId: ORG, siteId: SITE, name: 'p', description: null, enabled: true, subnets: [], methods: [],
        schedule: null, deepScan: false, resolveHostnames: false, alertSettings: null, createdAt: now, updatedAt: now,
      };
      (db.select as any).mockReturnValueOnce({
        from: () => ({ where: () => ({ orderBy: () => Promise.resolve([
          { profile: { ...base, id: 'p-pinned', pinnedDeviceId: DEVICE } },
          { profile: { ...base, id: 'p-auto', pinnedDeviceId: null } },
        ]) }) }),
      }).mockReturnValueOnce({
        from: () => ({ where: () => ({ groupBy: () => Promise.resolve([]) }) }),
      });

      const res = await app.request('/discovery/profiles', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((p: any) => [p.id, p.pinnedDeviceId])).toEqual([['p-pinned', DEVICE], ['p-auto', null]]);
    });

    it('PATCH site move with an explicit pin in the new site validates the NEW pin against the new site', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([{ ...existingProfile, pinnedDeviceId: DEVICE }]))
        .mockReturnValueOnce(limitSelect([{ id: SITE_TO }]))
        .mockReturnValueOnce(limitSelect([{ ...pinnable, siteId: SITE_TO }]));
      const setSpy = mockProfileUpdate({ ...existingProfile, siteId: SITE_TO, pinnedDeviceId: DEVICE });

      const res = await patch({ siteId: SITE_TO, pinnedDeviceId: DEVICE });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ siteId: SITE_TO, pinnedDeviceId: DEVICE }));
    });
  });

  describe('the time zone of a profile schedule', () => {
    const ORG = '00000000-0000-0000-0000-000000000000';
    const SITE = '00000000-0000-0000-0000-000000000001';
    const PROFILE_ID = '00000000-0000-0000-0000-000000000050';
    const UNKNOWN_ZONE = 'Not/A_Zone';
    const cron = (over: Record<string, unknown> = {}) => ({ type: 'cron', cron: '0 * * * *', timezone: 'UTC', ...over });
    const limitSelect = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: recordingLimit(rows) }) }),
    } as any);
    const request = (method: string, path: string, body: unknown) => app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body),
    });
    const expectZoneRefusal = async (res: Response) => {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { issues: unknown }).issues).toEqual([
        expect.objectContaining({ path: ['schedule', 'timezone'], message: 'Invalid IANA timezone' }),
      ]);
    };

    beforeEach(() => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization', orgId: ORG, partnerId: null,
          canAccessOrg: (orgId: string) => orgId === ORG, accessibleOrgIds: null,
        });
        c.set('permissions', {});
        return next();
      });
      vi.mocked(db.select).mockReset();
      vi.mocked(db.update).mockReset();
      vi.mocked(db.insert).mockReset();
    });

    it('the job list shows the next run of every profile, in UTC for one whose stored time zone is unknown', async () => {
      const profile = (id: string, schedule: unknown) => ({ id, orgId: ORG, siteId: SITE, name: id, schedule });
      const chain = (rows: unknown[]) => {
        const query: any = Object.assign(Promise.resolve(rows), {});
        for (const method of ['from', 'where', 'orderBy', 'leftJoin']) query[method] = () => query;
        return query;
      };
      vi.mocked(db.select).mockReturnValueOnce(chain([])).mockReturnValueOnce(chain([
        profile('p-a', cron()),
        profile('p-b', cron({ timezone: UNKNOWN_ZONE, cron: '15 3 * * *' })),
        profile('p-no-cron', cron({ cron: 'not a cron' })),
        profile('p-cron-number', cron({ cron: 5 })),
        profile('p-zone-number', cron({ timezone: 5, cron: '15 3 * * *' })),
        profile('p-padded-zone', cron({ timezone: ' Asia/Kolkata ', cron: '15 3 * * *' })),
        profile('p-text', 'cron'),
        profile('p-c', cron({ timezone: 'Asia/Kolkata' })),
      ]));

      const res = await app.request('/discovery/jobs', { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const { data } = (await res.json()) as { data: Array<{ profileId: string; scheduledAt: string }> };
      expect(data.map((row) => row.profileId)).toEqual(['p-a', 'p-b', 'p-zone-number', 'p-padded-zone', 'p-c']);
      expect(data[1]!.scheduledAt).toMatch(/T03:15:00\.000Z$/);
      expect(data[2]!.scheduledAt).toMatch(/T03:15:00\.000Z$/);
      expect(data[3]!.scheduledAt).toMatch(/T21:45:00\.000Z$/);
    });

    it('a new profile with a cron schedule in an unknown time zone is refused on the field', async () => {
      await expectZoneRefusal(await request('POST', '/discovery/profiles', {
        name: 'Nightly', siteId: SITE, subnets: ['10.0.2.0/24'], methods: ['ping'], schedule: cron({ timezone: UNKNOWN_ZONE }),
      }));
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('only a cron schedule runs by the zone: another type is saved with any, and is checked when it becomes one', async () => {
      const patch = (stored: unknown, schedule: unknown) => {
        vi.mocked(db.select).mockReturnValueOnce(limitSelect([{
          id: PROFILE_ID, orgId: ORG, siteId: SITE, snmpCommunities: [], snmpCredentials: null, enabled: true, schedule: stored,
        }]));
        vi.mocked(db.update).mockReset().mockReturnValueOnce({
          set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: PROFILE_ID, orgId: ORG }]) }) }),
        } as any);
        return request('PATCH', `/discovery/profiles/${PROFILE_ID}`, { schedule });
      };
      const unknown = cron({ timezone: UNKNOWN_ZONE });
      for (const other of [{ type: 'manual', timezone: UNKNOWN_ZONE }, { type: 'interval', intervalMinutes: 30, timezone: UNKNOWN_ZONE }]) {
        expect((await patch(unknown, other)).status).toBe(200);
        await expectZoneRefusal(await patch(other, unknown));
        expect(db.update).not.toHaveBeenCalled();
      }
    });

    it('an update may send the stored schedule back; a change to it must name a known time zone', async () => {
      const patch = (schedule: unknown) => {
        vi.mocked(db.select).mockReturnValueOnce(limitSelect([{
          id: PROFILE_ID, orgId: ORG, siteId: SITE, snmpCommunities: [], snmpCredentials: null, schedule: cron({ timezone: UNKNOWN_ZONE }),
        }]));
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: PROFILE_ID, orgId: ORG }]) }) }),
        } as any);
        return request('PATCH', `/discovery/profiles/${PROFILE_ID}`, { name: 'Renamed', ...(schedule ? { schedule } : {}) });
      };
      expect((await patch(undefined)).status).toBe(200);
      expect((await patch(cron({ timezone: UNKNOWN_ZONE }))).status).toBe(200);
      await expectZoneRefusal(await patch(cron({ timezone: UNKNOWN_ZONE, cron: '30 * * * *' })));
      await expectZoneRefusal(await patch(cron({ timezone: 'Other/Zone' })));
      vi.mocked(db.update).mockReset();
      expect((await patch(cron({ timezone: 'US/Mountain' }))).status).toBe(200);
    });

    it('spaces around the time zone are removed before the check and the save', async () => {
      const set = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: PROFILE_ID, orgId: ORG }]) }) });
      const patch = (schedule: unknown) => {
        vi.mocked(db.select).mockReturnValueOnce(limitSelect([{
          id: PROFILE_ID, orgId: ORG, siteId: SITE, snmpCommunities: [], snmpCredentials: null, enabled: true, schedule: cron(),
        }]));
        vi.mocked(db.update).mockReset().mockReturnValueOnce({ set } as any);
        return request('PATCH', `/discovery/profiles/${PROFILE_ID}`, { schedule });
      };
      expect((await patch(cron({ timezone: ' Asia/Kolkata ' }))).status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ schedule: cron({ timezone: 'Asia/Kolkata' }) }));
      expect((await patch({ type: 'interval', intervalMinutes: 30, timezone: 'UTC ' })).status).toBe(200);
      await expectZoneRefusal(await patch(cron({ timezone: ' Other/Zone ' })));
    });

    it('turning on a profile whose stored time zone is unknown is refused on the field', async () => {
      const patch = (stored: Record<string, unknown>, body: Record<string, unknown>) => {
        vi.mocked(db.select).mockReturnValueOnce(limitSelect([{
          id: PROFILE_ID, orgId: ORG, siteId: SITE, snmpCommunities: [], snmpCredentials: null, enabled: false, ...stored,
        }]));
        vi.mocked(db.update).mockReset().mockReturnValueOnce({
          set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: PROFILE_ID, orgId: ORG }]) }) }),
        } as any);
        return request('PATCH', `/discovery/profiles/${PROFILE_ID}`, body);
      };
      const unknown = cron({ timezone: UNKNOWN_ZONE });
      await expectZoneRefusal(await patch({ schedule: unknown }, { enabled: true }));
      await expectZoneRefusal(await patch({ schedule: unknown }, { enabled: true, schedule: unknown }));
      expect((await patch({ schedule: unknown }, { enabled: true, schedule: cron() })).status).toBe(200);
      expect((await patch({ schedule: unknown, enabled: true }, { enabled: true, name: 'Renamed' })).status).toBe(200);
      expect((await patch({ schedule: unknown }, { enabled: false })).status).toBe(200);
      for (const schedule of [cron({ timezone: ' UTC ' }), cron({ timezone: 5 }), { type: 'interval', intervalMinutes: 30, timezone: UNKNOWN_ZONE }, null]) {
        expect((await patch({ schedule }, { enabled: true })).status).toBe(200);
      }
    });
  });

  describe('W03b profile saves: lock order and SNMP grants', () => {
    const ORG = '00000000-0000-0000-0000-000000000000';
    const PROFILE_ID = '00000000-0000-0000-0000-000000000040';
    const SITE = '00000000-0000-0000-0000-0000000000c1';
    const SITE_B = '00000000-0000-0000-0000-0000000000c2';
    const NETWORK_ID = '00000000-0000-0000-0000-0000000000f1';
    const PROFILE = {
      id: PROFILE_ID, orgId: ORG, siteId: SITE, subnets: ['192.168.1.0/24'], excludeIps: [],
      snmpCommunities: [] as string[], snmpCredentials: null as unknown, deepScan: false, pinnedDeviceId: null,
      networkId: null as string | null, snmpGrantMode: 'unrestricted' as const, name: 'p',
    };
    const VALID_CREATE = {
      name: 'Grants', siteId: SITE, subnets: ['192.168.1.0/24'], methods: ['ping'], schedule: { type: 'manual' },
    };

    const limitSelect = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: recordingLimit(rows) }),
      }),
    } as any);

    beforeEach(() => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization', orgId: ORG, partnerId: null,
          canAccessOrg: (orgId: string) => orgId === ORG, accessibleOrgIds: null,
        });
        c.set('permissions', {});
        return next();
      });
      vi.mocked(db.select).mockReset();
      vi.mocked(db.update).mockReset();
      vi.mocked(db.insert).mockClear();
      vi.mocked(db.transaction).mockReset();
    });

    /** The handler's unlocked read, then (by default) the same row under the lock. */
    function mockUnlocked(row: unknown) {
      vi.mocked(db.select).mockReturnValueOnce(limitSelect([row]));
    }
    function mockLocked(row: unknown) {
      vi.mocked(lockProfileForSave).mockResolvedValueOnce(row as any);
    }
    /** Every later select (target site, pin) answers with a row that exists. */
    function mockTargetSite(siteId: string) {
      vi.mocked(db.select).mockReturnValueOnce(limitSelect([{ id: siteId }]));
    }
    function mockProfileUpdate(updatedRow: unknown) {
      const setSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([updatedRow]) }),
      });
      vi.mocked(db.update).mockReturnValueOnce({ set: setSpy } as any);
      return setSpy;
    }

    const patch = (body: unknown) => app.request(`/discovery/profiles/${PROFILE_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body),
    });
    const post = (body: unknown) => app.request('/discovery/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body),
    });

    it('reads retained secrets from the locked row, not the unlocked read', async () => {
      mockUnlocked({ ...PROFILE, snmpCommunities: [], snmpCredentials: null });
      mockLocked({ ...PROFILE, snmpCommunities: ['enc:v1:mock-community'] });

      const res = await patch({ siteId: SITE_B });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Adding or changing subnets requires re-entering the SNMP credentials, or clearing them',
      });
      expect(db.update).not.toHaveBeenCalled();
      expect(applySnmpGrantRulesOnSave).not.toHaveBeenCalled();
    });

    it('merges a masked community against the locked row', async () => {
      mockUnlocked({ ...PROFILE, snmpCommunities: ['enc:v1:unlocked'] });
      mockLocked({ ...PROFILE, snmpCommunities: ['enc:v1:locked'] });
      const setSpy = mockProfileUpdate({ ...PROFILE, snmpCommunities: ['enc:v1:locked'] });

      const res = await patch({ snmpCommunities: ['********'] });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ snmpCommunities: ['enc:v1:locked'] }));
    });

    it('locks both sites of a move before the profile row', async () => {
      mockUnlocked(PROFILE);
      mockTargetSite(SITE_B);
      mockProfileUpdate({ ...PROFILE, siteId: SITE_B, snmpCommunities: ['enc:new'] });

      const res = await patch({ siteId: SITE_B, snmpCommunities: ['public-b'] });

      expect(res.status).toBe(200);
      expect(lockProfileForSave).toHaveBeenCalledWith({ orgId: ORG, profileId: PROFILE_ID, siteIds: [SITE, SITE_B] });
      expect(vi.mocked(lockProfileForSave).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(db.update).mock.invocationCallOrder[0]!);
    });

    it('locks only the current site when the save does not move the profile', async () => {
      mockUnlocked(PROFILE);
      mockProfileUpdate({ ...PROFILE, name: 'renamed' });

      await patch({ name: 'renamed' });

      expect(lockProfileForSave).toHaveBeenCalledWith({ orgId: ORG, profileId: PROFILE_ID, siteIds: [SITE] });
    });

    it('returns 404 when the profile is gone by the time it is locked', async () => {
      mockUnlocked(PROFILE);
      mockLocked(null);

      const res = await patch({ name: 'renamed' });

      expect(res.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('returns 409 PROFILE_CHANGED when the locked row is on another site', async () => {
      mockUnlocked(PROFILE);
      mockLocked({ ...PROFILE, siteId: SITE_B });

      const res = await patch({ name: 'renamed' });

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('PROFILE_CHANGED');
      expect(db.update).not.toHaveBeenCalled();
      expect(applySnmpGrantRulesOnSave).not.toHaveBeenCalled();
    });

    describe('with the time the profile was read', () => {
      const READ_AT = '2026-12-01T08:00:00.123Z';

      it('returns 409 PROFILE_CHANGED before anything is written when the profile was changed since', async () => {
        mockUnlocked(PROFILE);
        mockLocked({ ...PROFILE, updatedAt: new Date('2026-12-01T08:00:01.000Z') });

        const res = await patch({ snmpCommunities: ['typed'], updatedAt: READ_AT });

        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('PROFILE_CHANGED');
        expect(db.update).not.toHaveBeenCalled();
        expect(applySnmpGrantRulesOnSave).not.toHaveBeenCalled();
      });

      it('saves when it was not, and writes no time from the request', async () => {
        mockUnlocked(PROFILE);
        mockLocked({ ...PROFILE, updatedAt: new Date(READ_AT) });
        const setSpy = mockProfileUpdate({ ...PROFILE, name: 'renamed' });

        const res = await patch({ name: 'renamed', updatedAt: READ_AT });

        expect(res.status).toBe(200);
        const written = setSpy.mock.calls[0]![0] as { updatedAt: Date };
        expect(written.updatedAt.getTime()).toBeGreaterThan(Date.parse(READ_AT));
        expect(vi.mocked(writeRouteAudit).mock.calls.at(-1)![1].details).toEqual({ changedFields: ['name'] });
      });

      it.each([
        ['alone is no update', { updatedAt: READ_AT }],
        ['must be a time', { name: 'renamed', updatedAt: 'yesterday' }],
      ])('%s', async (_name, body) => {
        mockUnlocked(PROFILE);
        expect((await patch(body)).status).toBe(400);
        expect(db.update).not.toHaveBeenCalled();
      });
    });

    it('maps a refused networkId to 400 NETWORK_NOT_ASSIGNABLE without writing', async () => {
      mockUnlocked(PROFILE);
      vi.mocked(assertProfileNetworkAssignable).mockRejectedValueOnce(new ProfileNetworkNotAssignableError('x'));

      const res = await patch({ networkId: NETWORK_ID });

      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('NETWORK_NOT_ASSIGNABLE');
      expect(db.update).not.toHaveBeenCalled();
      expect(applySnmpGrantRulesOnSave).not.toHaveBeenCalled();
    });

    it('rethrows any other error from the networkId check', async () => {
      mockUnlocked(PROFILE);
      vi.mocked(assertProfileNetworkAssignable).mockRejectedValueOnce(new Error('boom'));

      const res = await patch({ networkId: NETWORK_ID });

      expect(res.status).toBe(500);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('checks a stored networkId against the destination of a site move', async () => {
      mockUnlocked(PROFILE);
      mockLocked({ ...PROFILE, networkId: NETWORK_ID, snmpCommunities: [] });
      mockTargetSite(SITE_B);
      mockProfileUpdate({ ...PROFILE, siteId: SITE_B, networkId: NETWORK_ID });

      await patch({ siteId: SITE_B });

      expect(assertProfileNetworkAssignable).toHaveBeenCalledWith({ orgId: ORG, siteId: SITE_B, networkId: NETWORK_ID });
    });

    it('checks a stored networkId on a save that does not mention it, and writes networkId only when given', async () => {
      mockUnlocked(PROFILE);
      mockLocked({ ...PROFILE, networkId: NETWORK_ID });
      const setSpy = mockProfileUpdate({ ...PROFILE, networkId: NETWORK_ID, name: 'renamed' });

      await patch({ name: 'renamed' });

      expect(assertProfileNetworkAssignable).toHaveBeenCalledWith({ orgId: ORG, siteId: SITE, networkId: NETWORK_ID });
      expect(setSpy.mock.calls[0]![0]).not.toHaveProperty('networkId');

      mockUnlocked(PROFILE);
      const second = mockProfileUpdate({ ...PROFILE, networkId: null });
      await patch({ networkId: null });
      expect(second).toHaveBeenCalledWith(expect.objectContaining({ networkId: null }));
    });

    it('passes the save classification to applySnmpGrantRulesOnSave after the update', async () => {
      mockUnlocked(PROFILE);
      mockLocked({ ...PROFILE, snmpCommunities: ['enc:c1'], snmpCredentials: null });
      mockProfileUpdate({ ...PROFILE, snmpCommunities: ['enc:new'], networkId: null });

      const res = await patch({ snmpCommunities: ['public-b'] });

      expect(res.status).toBe(200);
      expect(applySnmpGrantRulesOnSave).toHaveBeenCalledWith(expect.objectContaining({
        orgId: ORG, profileId: PROFILE_ID, siteId: SITE, networkId: null,
        fullReentry: true, suppliedAnySecret: true, willHoldSecrets: true, actorUserId: 'user-123',
      }));
      expect(vi.mocked(db.update).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(applySnmpGrantRulesOnSave).mock.invocationCallOrder[0]!);
      expect(vi.mocked(applySnmpGrantRulesOnSave).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(writeRouteAudit).mock.invocationCallOrder[0]!);
    });

    it('classifies a masked rotation as not a full re-entry', async () => {
      mockUnlocked(PROFILE);
      mockLocked({ ...PROFILE, snmpCommunities: ['enc:c1', 'enc:c2'] });
      mockProfileUpdate({ ...PROFILE, snmpCommunities: ['enc:new', 'enc:c2'] });

      await patch({ snmpCommunities: ['public-b', '********'] });

      expect(applySnmpGrantRulesOnSave).toHaveBeenCalledWith(expect.objectContaining({
        fullReentry: false, suppliedAnySecret: true, willHoldSecrets: true,
      }));
    });

    it('does not apply grant rules when the update writes no row', async () => {
      mockUnlocked(PROFILE);
      mockProfileUpdate(undefined);

      const res = await patch({ name: 'renamed' });

      expect(res.status).toBe(500);
      expect(applySnmpGrantRulesOnSave).not.toHaveBeenCalled();
    });

    it('create takes the shared site lock and applies rule 1 for a create with secrets', async () => {
      mockTargetSite(SITE);
      const values = vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{
        ...PROFILE, id: PROFILE_ID, snmpCommunities: ['enc:new'],
      }])) }));
      vi.mocked(db.insert).mockReturnValueOnce({ values } as any);

      const res = await post({ ...VALID_CREATE, snmpCommunities: ['public-a'] });

      expect(res.status).toBe(201);
      expect(lockSitesForNetworkGate).toHaveBeenCalledWith([SITE], 'shared');
      expect(vi.mocked(lockSitesForNetworkGate).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(db.insert).mock.invocationCallOrder[0]!);
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ networkId: null }));
      expect(applySnmpGrantRulesOnSave).toHaveBeenCalledWith(expect.objectContaining({
        profileId: PROFILE_ID, siteId: SITE, networkId: null,
        fullReentry: true, suppliedAnySecret: true, willHoldSecrets: true, actorUserId: 'user-123',
      }));
    });

    it('create refuses a networkId not assigned to the site without inserting', async () => {
      mockTargetSite(SITE);
      vi.mocked(assertProfileNetworkAssignable).mockRejectedValueOnce(new ProfileNetworkNotAssignableError());

      const res = await post({ ...VALID_CREATE, networkId: NETWORK_ID });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "Choose a network that is assigned to this profile's site.", code: 'NETWORK_NOT_ASSIGNABLE',
      });
      expect(assertProfileNetworkAssignable).toHaveBeenCalledWith({ orgId: ORG, siteId: SITE, networkId: NETWORK_ID });
      expect(db.insert).not.toHaveBeenCalled();
      expect(applySnmpGrantRulesOnSave).not.toHaveBeenCalled();
    });
  });
});
