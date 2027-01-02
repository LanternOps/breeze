import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm';
import { updateRingRoutes } from './updateRings';

const RING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTNER_ID = '33333333-3333-3333-3333-333333333333';
const PARTNER_ID_2 = '44444444-4444-4444-4444-444444444444';
const PATCH_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

// The stored evaluation is read by its own query; ringCompliance.integration.test.ts covers it.
vi.mock('../services/patchCompliance/standings', () => ({ loadDeviceRingFacts: vi.fn(async () => []) }));

vi.mock('../services', () => ({}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

vi.mock('./updateRingsHelpers', () => ({
  resolveRingDeviceCounts: vi.fn().mockResolvedValue(new Map()),
  resolveRingDeviceIds: vi.fn().mockResolvedValue([]),
  resolveRingDeviceCountsWithWarnings: vi.fn().mockResolvedValue(new Map()),
  resolveRingDeviceIdsWithWarnings: vi.fn().mockResolvedValue({ deviceIds: [], warnings: [] }),
  resolveRingDevicesByPolicy: vi.fn().mockResolvedValue(new Map()),
}));
// What a ring approves by itself is judged on real Postgres (ringApprovedPatches.integration.test.ts).
vi.mock('../services/ringApprovedPatches', () => ({ loadRingApprovedPatchIds: vi.fn(async () => new Set()) }));

// The ring patch list narrows to catalog rows the caller's own devices
// reported; the device scope itself is covered by its own tests.
vi.mock('../services/patchOutstandingDevices', () => ({
  outstandingDeviceRow: vi.fn(() => ({})),
  resolveOutstandingDeviceScope: vi.fn(() => []),
  loadOutstandingDeviceCounts: vi.fn(async () => new Map()),
}));

vi.mock('./updateRingLinkedPolicies', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./updateRingLinkedPolicies')>()),
  getRingIdsUsedByPolicies: vi.fn(async () => new Set()),
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(async () => [{ nestloop: 'on', jit: 'on' }])
  }
,
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  patchPolicies: {
    id: 'id',
    partnerId: 'partnerId',
    name: 'name',
    description: 'description',
    enabled: 'enabled',
    ringOrder: 'ringOrder',
    deferralDays: 'deferralDays',
    deadlineDays: 'deadlineDays',
    gracePeriodHours: 'gracePeriodHours',
    categories: 'categories',
    excludeCategories: 'excludeCategories',
    sources: 'sources',
    autoApprove: 'autoApprove',
    categoryRules: 'categoryRules',
    targets: 'targets',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt',
    createdBy: 'createdBy',
    kind: 'kind',
  },
  patchApprovals: {
    partnerId: 'partnerId',
    ringId: 'ringId',
    patchId: 'patchId',
    status: 'status'
  },
  patchJobs: {
    id: 'id',
    name: 'name',
    ringId: 'ringId',
    status: 'status',
    devicesTotal: 'devicesTotal',
    devicesCompleted: 'devicesCompleted',
    devicesFailed: 'devicesFailed',
    createdAt: 'createdAt'
  },
  patches: {
    id: 'id',
    title: 'title',
    description: 'description',
    source: 'source',
    severity: 'severity',
    category: 'category',
    osTypes: 'osTypes',
    externalId: 'externalId',
    version: 'version',
    releaseDate: 'releaseDate',
    requiresReboot: 'requiresReboot',
    downloadSizeMb: 'downloadSizeMb',
    createdAt: 'createdAt'
  },
  devicePatches: {
    deviceId: 'deviceId',
    patchId: 'patchId',
    status: 'status'
  },
  devices: {
    id: 'id',
    orgId: 'orgId'
  }
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'partner@example.com', name: 'Partner User' },
      scope: 'partner',
      orgId: null,
      partnerId: PARTNER_ID,
      accessibleOrgIds: [],
      canAccessOrg: () => false,
      orgCondition: () => undefined
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next())
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { resolveRingDeviceIdsWithWarnings } from './updateRingsHelpers';
import { resolveOutstandingDeviceScope } from '../services/patchOutstandingDevices';

function makeRing(overrides: Record<string, unknown> = {}) {
  return {
    id: RING_ID,
    partnerId: PARTNER_ID,
    name: 'Test Ring',
    description: 'A test update ring',
    enabled: true,
    ringOrder: 1,
    deferralDays: 7,
    deadlineDays: 14,
    gracePeriodHours: 4,
    categories: [],
    excludeCategories: [],
    sources: null,
    autoApprove: {},
    categoryRules: [],
    targets: {},
    createdBy: 'user-123',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides
  };
}


describe('updateRings routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveRingDeviceIdsWithWarnings).mockResolvedValue({ deviceIds: [], warnings: [] });
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-123', email: 'partner@example.com', name: 'Partner User' },
        scope: 'partner',
        orgId: null,
        partnerId: PARTNER_ID,
        accessibleOrgIds: [],
        canAccessOrg: () => false,
        orgCondition: () => undefined
      });
      return next();
    });
    app = new Hono();
    app.route('/update-rings', updateRingRoutes);
  });

  // ----------------------------------------------------------------
  // GET /:id/patches - Ring-scoped patches
  // ----------------------------------------------------------------
  describe('GET /update-rings/:id/patches', () => {
    it('should list patches with approval status for a ring', async () => {
      vi.mocked(db.select)
        // ring lookup
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
            })
          })
        } as any)
        // patches list
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([
                    {
                      id: PATCH_ID,
                      title: 'Security Update',
                      description: 'Important fix',
                      source: 'microsoft',
                      severity: 'critical',
                      category: 'Security',
                      osTypes: ['windows'],
                      releaseDate: new Date('2026-01-01'),
                      requiresReboot: true,
                      downloadSizeMb: 50,
                      createdAt: new Date('2026-01-01')
                    }
                  ])
                })
              })
            })
          })
        } as any)
        // count
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        // per-source counts (#2215)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([
                { source: 'microsoft', count: 1 }
              ])
            })
          })
        } as any)
        // approval statuses (partner-scoped)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { patchId: PATCH_ID, status: 'approved', ringId: RING_ID, updatedAt: new Date('2026-02-01') }
            ])
          })
        } as any);

      const res = await app.request(`/update-rings/${RING_ID}/patches`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].approvalStatus).toBe('approved');
      // Ring endpoint must return the same shape as GET /patches (#2215):
      // a derived scalar `os` per patch and a per-source `counts` aggregate.
      expect(body.data[0].os).toBe('windows');
      expect(body.counts).toEqual({
        microsoft: 1,
        apple: 0,
        linux: 0,
        third_party: 0,
        custom: 0,
      });
      expect(body.pagination).toBeDefined();
    });

    // #9387 gap 2: the ring list says where each fallback severity came from,
    // so the web can mark a derived Windows rating as derived. The provenance
    // must come from the SAME device row as the severity: same predicate, same
    // ORDER BY with a unique tiebreaker.
    it('projects severitySource from the same device row as the fallback severity (#9387)', async () => {
      const flatten = (node: unknown): string => {
        if (node === null || node === undefined) return '';
        if (typeof node === 'string') return node;
        if (Array.isArray(node)) return node.map(flatten).join('');
        const n = node as { queryChunks?: unknown[]; value?: unknown };
        if (Array.isArray(n.queryChunks)) return n.queryChunks.map(flatten).join('');
        if (Array.isArray(n.value)) return (n.value as unknown[]).map(flatten).join('');
        return '';
      };
      vi.mocked(resolveRingDeviceIdsWithWarnings).mockResolvedValueOnce({ deviceIds: ['d1'], warnings: [] } as any);
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([
                    {
                      id: PATCH_ID,
                      title: 'Cumulative Update',
                      source: 'microsoft',
                      severity: 'important',
                      severitySource: 'derived',
                      osTypes: ['windows'],
                      createdAt: new Date('2026-01-01')
                    }
                  ])
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 1 }]) })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ groupBy: vi.fn().mockResolvedValue([]) })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) })
        } as any);

      const res = await app.request(`/update-rings/${RING_ID}/patches`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].severitySource).toBe('derived');

      const projection = vi.mocked(db.select).mock.calls[1]?.[0] as Record<string, unknown>;
      expect(projection).toHaveProperty('severitySource');
      const sourceSql = flatten(projection.severitySource);
      const severitySql = flatten(projection.severity);
      expect(sourceSql).toContain('"device_patches"."reported_severity_source"');
      const orderBy = 'ORDER BY "device_patches"."last_checked_at" DESC NULLS LAST, "device_patches"."id" DESC';
      expect(severitySql).toContain(orderBy);
      expect(sourceSql).toContain(orderBy);
      expect(sourceSql).toContain('"device_patches"."reported_severity" IS NOT NULL');
      // A trusted shared severity is not a device report: no provenance.
      expect(sourceSql).toMatch(/CASE\s+WHEN \(CASE WHEN source::text IN \('microsoft', 'apple', 'linux', 'custom'\) THEN NULL ELSE NULLIF\(severity::text, 'unknown'\) END\) IS NOT NULL THEN NULL/s);
    });

    it('derives os from source when osTypes is empty (#2215)', async () => {
      vi.mocked(db.select)
        // ring lookup
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
            })
          })
        } as any)
        // patches list — no osTypes, no device-derived hint → source fallback
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([
                    {
                      id: PATCH_ID,
                      title: 'macOS Sequoia Update',
                      source: 'apple',
                      severity: 'important',
                      osTypes: [],
                      inferredOs: null,
                      createdAt: new Date('2026-01-01')
                    }
                  ])
                })
              })
            })
          })
        } as any)
        // count
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        // per-source counts
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([{ source: 'apple', count: 1 }])
            })
          })
        } as any)
        // approval statuses
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([])
          })
        } as any);

      const res = await app.request(`/update-rings/${RING_ID}/patches`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].os).toBe('macos');
      expect(body.counts.apple).toBe(1);
    });

    it('derives os from the device-derived inferredOs hint when osTypes is empty (#2215)', async () => {
      vi.mocked(db.select)
        // ring lookup
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
            })
          })
        } as any)
        // patches list — third_party (no source mapping) but a device reported it
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([
                    {
                      id: PATCH_ID,
                      title: 'Chrome 130 Update',
                      source: 'third_party',
                      severity: 'moderate',
                      osTypes: [],
                      inferredOs: 'windows',
                      createdAt: new Date('2026-01-01')
                    }
                  ])
                })
              })
            })
          })
        } as any)
        // count
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        // per-source counts
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([{ source: 'third_party', count: 1 }])
            })
          })
        } as any)
        // approval statuses
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([])
          })
        } as any);

      const res = await app.request(`/update-rings/${RING_ID}/patches`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // Proves the route threads the inferredOs SELECT column into inferPatchOs.
      expect(body.data[0].os).toBe('windows');
    });

    it('counts ignore the active source filter so chips show the full breakdown (#2215)', async () => {
      // where() spy for the per-source counts query: with only ?source= set,
      // the source predicate must be excluded, leaving NO conditions at all —
      // i.e. where(undefined). Reusing the filtered whereClause here would
      // reintroduce the #2215 bug class (chips collapsing under a filter).
      const sourceCountsWhere = vi.fn().mockReturnValue({
        groupBy: vi.fn().mockResolvedValue([
          { source: 'apple', count: 2 },
          { source: 'microsoft', count: 3 }
        ])
      });
      vi.mocked(db.select)
        // ring lookup
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
            })
          })
        } as any)
        // patches list (source-filtered)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([
                    {
                      id: PATCH_ID,
                      title: 'macOS Update',
                      source: 'apple',
                      severity: 'important',
                      osTypes: ['macos'],
                      inferredOs: null,
                      createdAt: new Date('2026-01-01')
                    }
                  ])
                })
              })
            })
          })
        } as any)
        // count (source-filtered)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 2 }])
          })
        } as any)
        // per-source counts (must NOT be source-filtered)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: sourceCountsWhere })
        } as any)
        // approval statuses
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([])
          })
        } as any);

      const res = await app.request(`/update-rings/${RING_ID}/patches?source=apple`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      // The source condition must be dropped from the counts query; only the
      // catalog visibility condition (rows the partner's devices reported)
      // remains.
      expect(sourceCountsWhere).toHaveBeenCalledTimes(1);
      const countsWhere = sourceCountsWhere.mock.calls[0]![0];
      expect(countsWhere).toBeDefined();
      expect(new PgDialect().sqlToQuery(countsWhere).params).not.toContain('apple');
      const body = await res.json();
      expect(body.counts).toEqual({
        microsoft: 3,
        apple: 2,
        linux: 0,
        third_party: 0,
        custom: 0,
      });
      expect(body.data).toHaveLength(1);
      expect(body.data[0].source).toBe('apple');
    });

    // Pagination regression (#1316 follow-up): the ring endpoint must share the
    // /patches getPagination — default 50, capped at 200 (not the old local 100).
    // Selecting a ring previously collapsed the visible list because the web sent
    // no `limit` and this endpoint defaulted to 50. The web now sends ?limit=200.
    function mockRingPatchesQuery() {
      const limitSpy = vi.fn().mockReturnValue({
        offset: vi.fn().mockResolvedValue([]) // empty page → skips approval lookup
      });
      vi.mocked(db.select)
        // ring lookup
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
            })
          })
        } as any)
        // patches list
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: limitSpy })
            })
          })
        } as any)
        // count
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 0 }])
          })
        } as any)
        // per-source counts (#2215)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([])
            })
          })
        } as any);
      return limitSpy;
    }

    it('honors an explicit ?limit=200 (matches the web ring fetch)', async () => {
      const limitSpy = mockRingPatchesQuery();

      const res = await app.request(`/update-rings/${RING_ID}/patches?limit=200`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(limitSpy).toHaveBeenCalledWith(200);
      const body = await res.json();
      expect(body.pagination.limit).toBe(200);
    });

    it('caps ?limit at the shared 200, not the old local 100', async () => {
      const limitSpy = mockRingPatchesQuery();

      const res = await app.request(`/update-rings/${RING_ID}/patches?limit=500`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(limitSpy).toHaveBeenCalledWith(200);
      const body = await res.json();
      expect(body.pagination.limit).toBe(200);
    });

    it('defaults to a 50-row page when no ?limit is given', async () => {
      const limitSpy = mockRingPatchesQuery();

      const res = await app.request(`/update-rings/${RING_ID}/patches`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(limitSpy).toHaveBeenCalledWith(50);
      const body = await res.json();
      expect(body.pagination.limit).toBe(50);
    });

    it('should return 404 for non-existent ring', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}/patches`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });

    it('should return 403 for ring from a different partner', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID_2 }])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}/patches`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
    });
    // #9930: the shared PatchList renders `version` / `externalId` as the
    // disambiguator for colliding titles (#9533); the ring list must project
    // them from the catalog row exactly as GET /patches does.
    describe('catalog identity and empty-ring severity (#9930)', () => {
      // Flattens a Drizzle SQL tree to text; interpolated values appear inline, so a
      // partner-id predicate is visible.
      const flattenWithParams = (node: unknown): string => {
        if (node === null || node === undefined) return '';
        if (typeof node === 'string') return node;
        if (Array.isArray(node)) return node.map(flattenWithParams).join('');
        const n = node as { queryChunks?: unknown[]; value?: unknown };
        if (Array.isArray(n.queryChunks)) return n.queryChunks.map(flattenWithParams).join('');
        if (Array.isArray(n.value)) return (n.value as unknown[]).map(flattenWithParams).join('');
        if (typeof n.value === 'string') return `<${n.value}>`;
        return '';
      };

      function mockRingPatchesQueries(rows: Record<string, unknown>[]) {
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue(rows) })
                })
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: rows.length }]) })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ groupBy: vi.fn().mockResolvedValue([]) })
            })
          } as any);
        // The approvals read only runs when the page has rows; an unconsumed
        // once-mock would leak into the next test.
        if (rows.length > 0) {
          vi.mocked(db.select).mockReturnValueOnce({
            from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) })
          } as any);
        }
      }

      it('projects externalId and version from the patch catalog and returns them', async () => {
        mockRingPatchesQueries([
          {
            id: PATCH_ID,
            title: 'Google Chrome',
            source: 'third_party',
            severity: 'moderate',
            osTypes: ['windows'],
            externalId: 'Google.Chrome',
            version: '130.0.6723.70',
            createdAt: new Date('2026-01-01')
          }
        ]);

        const res = await app.request(`/update-rings/${RING_ID}/patches`, {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        const projection = vi.mocked(db.select).mock.calls[1]?.[0] as Record<string, unknown>;
        expect(projection.externalId).toBe('externalId');
        // The version is the ring's (or the caller's) own devices' report,
        // falling back to the catalog (patchReportedAttributes.ts), so it is an
        // expression rather than the bare catalog column.
        expect(projection.version).toBeDefined();
        expect(projection.version).not.toBe('version');
        const body = await res.json();
        expect(body.data[0].externalId).toBe('Google.Chrome');
        expect(body.data[0].version).toBe('130.0.6723.70');
      });

      it('reads no device-reported severity/category when the ring has no devices', async () => {
        // Default mock: the ring resolves zero devices. An empty ring has no
        // evidence of its own, so device-derived severity stays Unrated; it
        // must neither borrow the partner fleet's reports nor emit the
        // broken `IN (NULL)` predicate.
        mockRingPatchesQueries([]);

        const res = await app.request(`/update-rings/${RING_ID}/patches`, {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });
        expect(res.status).toBe(200);

        const projection = vi.mocked(db.select).mock.calls[1]?.[0] as Record<string, unknown>;
        for (const key of ['severity', 'severitySource', 'category']) {
          const text = flattenWithParams(projection[key]);
          expect(text, key).not.toContain('IN (NULL)');
          expect(text, key).not.toContain('device_patches');
          expect(text, key).not.toContain('"organizations"');
        }
        // The trusted shared classification still drives the value; it is
        // never read on sources each device classifies.
        const severityText = flattenWithParams(projection.severity);
        expect(severityText).toBe(`COALESCE((CASE WHEN source::text IN ('microsoft', 'apple', 'linux', 'custom') THEN NULL ELSE NULLIF(severity::text, 'unknown') END), NULL::text, 'unknown')::patch_severity`);
        expect(flattenWithParams(projection.category)).toBe("COALESCE((CASE WHEN source::text IN ('microsoft', 'apple', 'linux', 'custom') THEN NULL ELSE category END), NULL::text)");
      });

      it('keeps the ring-device scope (no partner fallback) when the ring has devices', async () => {
        vi.mocked(resolveRingDeviceIdsWithWarnings).mockResolvedValueOnce({ deviceIds: ['d1', 'd2'], warnings: [] } as any);
        mockRingPatchesQueries([]);

        const res = await app.request(`/update-rings/${RING_ID}/patches`, {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });
        expect(res.status).toBe(200);

        const projection = vi.mocked(db.select).mock.calls[1]?.[0] as Record<string, unknown>;
        const text = flattenWithParams(projection.severity);
        expect(text).toContain('"device_patches"."device_id" = ANY(');
        expect(text).toContain('d1');
        expect(text).toContain('d2');
        expect(text).not.toContain('"organizations"."partner_id"');
      });

      // Identity fields read the ring's own devices' reports first, then the
      // caller's own devices' reports, and only then the shared catalog value,
      // so a visible row no ring device reported still shows a label one of
      // the caller's devices chose.
      it('falls back from the ring devices to the caller devices before the shared identity', async () => {
        vi.mocked(resolveRingDeviceIdsWithWarnings).mockResolvedValueOnce({ deviceIds: ['ring-device-1'], warnings: [] } as any);
        vi.mocked(resolveOutstandingDeviceScope).mockReturnValueOnce([sql`caller_device_scope`] as any);
        mockRingPatchesQueries([]);

        const res = await app.request(`/update-rings/${RING_ID}/patches`, {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });
        expect(res.status).toBe(200);

        const projection = vi.mocked(db.select).mock.calls[1]?.[0] as Record<string, unknown>;
        for (const key of ['title', 'version', 'releaseDate']) {
          const text = flattenWithParams(projection[key]);
          const ringAt = text.indexOf('ring-device-1');
          const callerAt = text.indexOf('caller_device_scope');
          expect(ringAt, key).toBeGreaterThanOrEqual(0);
          expect(callerAt, key).toBeGreaterThan(ringAt);
        }
      });

      // The ring's device ids are read by several correlated subqueries
      // (severity, its source, category, and each identity/description/reboot
      // field). Each must bind the whole set as one array parameter, so the
      // statement's parameter count does not grow with the ring's size and a
      // large ring stays well under PostgreSQL's 65,535 bind-parameter limit.
      async function ringPatchListParams(deviceCount: number): Promise<unknown[]> {
        const deviceIds = Array.from(
          { length: deviceCount },
          (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        );
        vi.mocked(resolveRingDeviceIdsWithWarnings).mockResolvedValueOnce({ deviceIds, warnings: [] } as any);
        const firstCall = vi.mocked(db.select).mock.calls.length;
        const listWhere = vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue([]) })
          })
        });
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID }])
              })
            })
          } as any)
          .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: listWhere }) } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 0 }]) })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ groupBy: vi.fn().mockResolvedValue([]) })
            })
          } as any);

        const res = await app.request(`/update-rings/${RING_ID}/patches?severity=critical`, {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });
        expect(res.status).toBe(200);

        const projection = vi.mocked(db.select).mock.calls[firstCall + 1]?.[0] as Record<string, unknown>;
        const parts = Object.values(projection).filter(
          (v): v is SQL => typeof v === 'object' && v !== null && 'queryChunks' in v,
        );
        parts.push(listWhere.mock.calls[0]![0] as SQL);
        return new PgDialect().sqlToQuery(sql.join(parts, sql`, `)).params;
      }

      it('binds the ring device ids as one array parameter per use, not one per device', async () => {
        const small = await ringPatchListParams(3);
        const large = await ringPatchListParams(400);
        expect(large.length).toBe(small.length);
        // No device id is bound as a scalar parameter of its own.
        expect(large.filter((p) => typeof p === 'string' && p.startsWith('00000000-0000-4000-8000-'))).toEqual([]);
        // The array parameters carry the full set.
        const arrays = large.filter((p): p is string[] => Array.isArray(p));
        expect(arrays.length).toBeGreaterThan(0);
        for (const arr of arrays) expect(arr).toHaveLength(400);
      });
    });
  });

  // ----------------------------------------------------------------
  // GET /:id/compliance - Ring compliance
  // ----------------------------------------------------------------
  describe('GET /update-rings/:id/compliance', () => {
    it('should return compliance data for a ring with assigned devices', async () => {
      // Ring has devices assigned via config-policy assignments
      vi.mocked(resolveRingDeviceIdsWithWarnings).mockResolvedValueOnce({ deviceIds: ['device-1', 'device-2'], warnings: [] });

      vi.mocked(db.select)
        // ring lookup
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID, name: 'Test Ring' }])
            })
          })
        } as any)
        // approved patches (partner-scoped)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { patchId: PATCH_ID, status: 'approved', ringId: RING_ID, updatedAt: new Date('2026-02-01') }
            ])
          })
        } as any)
        // device patch status
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([
                { status: 'installed', count: 1 },
                { status: 'pending', count: 1 }
              ])
            })
          })
        } as any);

      const res = await app.request(`/update-rings/${RING_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.ringId).toBe(RING_ID);
      expect(body.data.summary).toBeDefined();
      expect(body.data.compliancePercent).toBeDefined();
      // Confirm device resolution used the helper, not a direct org-scoped query
      expect(vi.mocked(resolveRingDeviceIdsWithWarnings)).toHaveBeenCalledWith(RING_ID);
    });

    it('should return 100% compliance when no devices assigned to ring', async () => {
      // resolveRingDeviceIdsWithWarnings returns { deviceIds: [], warnings: [] } by default in beforeEach
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID, name: 'Test Ring' }])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.compliancePercent).toBe(100);
    });

    it('should return 404 for non-existent ring', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });

    it('should return 403 for ring from a different partner', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID_2, name: 'Other Ring' }])
          })
        })
      } as any);

      const res = await app.request(`/update-rings/${RING_ID}/compliance`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
    });
  });

  // ----------------------------------------------------------------
  // #9633 — partner-wide (ring_id NULL) approvals resolved latest-wins,
  // exactly like patchEligibility, in patches / summary / compliance.
  // ----------------------------------------------------------------
  describe('partner-wide approvals (#9633)', () => {
    const OTHER_RING = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const P2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const ringLookup = () => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: RING_ID, partnerId: PARTNER_ID, name: 'Test Ring' }])
        })
      })
    }) as any;
    const rowsQuery = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) })
    }) as any;

    async function getPatches(approvalRows: unknown[]) {
      vi.mocked(db.select)
        .mockReturnValueOnce(ringLookup())
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([
                    { id: PATCH_ID, title: 'P', source: 'microsoft', osTypes: ['windows'] }
                  ])
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 1 }]) }) } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ groupBy: vi.fn().mockResolvedValue([]) })
          })
        } as any)
        .mockReturnValueOnce(rowsQuery(approvalRows));
      const res = await app.request(`/update-rings/${RING_ID}/patches`, { method: 'GET', headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
      return (await res.json()).data[0];
    }

    it('patch list: partner-wide approve reads approved with approvalScope partner', async () => {
      const row = await getPatches([
        { patchId: PATCH_ID, status: 'approved', ringId: null, updatedAt: new Date('2026-02-01') }
      ]);
      expect(row.approvalStatus).toBe('approved');
      expect(row.approvalScope).toBe('partner');
    });

    it('patch list: newer ring-level reject beats older partner-wide approve', async () => {
      const row = await getPatches([
        { patchId: PATCH_ID, status: 'approved', ringId: null, updatedAt: new Date('2026-02-01') },
        { patchId: PATCH_ID, status: 'rejected', ringId: RING_ID, updatedAt: new Date('2026-03-01') }
      ]);
      expect(row.approvalStatus).toBe('rejected');
      expect(row.approvalScope).toBe('ring');
    });

    it('patch list: older ring approve + newer partner-wide approve attributes scope to partner', async () => {
      const row = await getPatches([
        { patchId: PATCH_ID, status: 'approved', ringId: RING_ID, updatedAt: new Date('2026-02-01') },
        { patchId: PATCH_ID, status: 'approved', ringId: null, updatedAt: new Date('2026-03-01') }
      ]);
      expect(row.approvalStatus).toBe('approved');
      expect(row.approvalScope).toBe('partner');
    });

    it('patch list: another ring’s decision is ignored; no decision stays pending', async () => {
      const row = await getPatches([
        { patchId: PATCH_ID, status: 'approved', ringId: OTHER_RING, updatedAt: new Date('2026-02-01') }
      ]);
      expect(row.approvalStatus).toBe('pending');
      expect(row.approvalScope).toBeNull();
    });

    it('summary: counts include partner-wide approvals and latest-wins rejects', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(ringLookup())
        .mockReturnValueOnce(rowsQuery([
          { patchId: PATCH_ID, status: 'approved', ringId: null, updatedAt: new Date('2026-02-01') },
          { patchId: P2, status: 'approved', ringId: null, updatedAt: new Date('2026-02-01') },
          { patchId: P2, status: 'rejected', ringId: RING_ID, updatedAt: new Date('2026-03-01') },
        ]))
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
            })
          })
        } as any);
      const res = await app.request(`/update-rings/${RING_ID}`, { method: 'GET', headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
      expect((await res.json()).approvalSummary).toEqual({ approved: 1, rejected: 1 });
    });

    it('summary: other rings’ rows are ignored; pending is counted only when undecided', async () => {
      const P3 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      vi.mocked(db.select)
        .mockReturnValueOnce(ringLookup())
        .mockReturnValueOnce(rowsQuery([
          { patchId: PATCH_ID, status: 'approved', ringId: OTHER_RING, updatedAt: new Date('2026-02-01') },
          { patchId: P2, status: 'pending', ringId: RING_ID, updatedAt: new Date('2026-02-01') },
          { patchId: P2, status: 'approved', ringId: null, updatedAt: new Date('2026-03-01') },
          { patchId: P3, status: 'pending', ringId: RING_ID, updatedAt: new Date('2026-02-01') },
        ]))
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
            })
          })
        } as any);
      const res = await app.request(`/update-rings/${RING_ID}`, { method: 'GET', headers: { Authorization: 'Bearer token' } });
      expect((await res.json()).approvalSummary).toEqual({ approved: 1, pending: 1 });
    });

    it('compliance: partner-wide approved patches are included, declined ones excluded', async () => {
      vi.mocked(resolveRingDeviceIdsWithWarnings).mockResolvedValueOnce({ deviceIds: ['device-1'], warnings: [] });
      vi.mocked(db.select)
        .mockReturnValueOnce(ringLookup())
        .mockReturnValueOnce(rowsQuery([
          { patchId: PATCH_ID, status: 'approved', ringId: null, updatedAt: new Date('2026-02-01') },
          { patchId: P2, status: 'approved', ringId: null, updatedAt: new Date('2026-02-01') },
          { patchId: P2, status: 'rejected', ringId: RING_ID, updatedAt: new Date('2026-03-01') },
        ]))
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([{ status: 'installed', count: 1 }])
            })
          })
        } as any);
      const res = await app.request(`/update-rings/${RING_ID}/compliance`, { method: 'GET', headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.approvedPatches).toBe(1);
      expect(body.data.summary.installed).toBe(1);
    });
  });

  // ----------------------------------------------------------------
  // Partner/System scope tests
  // ----------------------------------------------------------------
  describe('system scope', () => {
    beforeEach(() => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'admin-1', email: 'admin@example.com', name: 'Admin' },
          scope: 'system',
          orgId: null,
          partnerId: null,
          accessibleOrgIds: null,
          canAccessOrg: () => true,
          orgCondition: () => undefined
        });
        return next();
      });
    });

    it('should list rings without partnerId for system scope', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([makeRing()])
          })
        })
      } as any);

      const res = await app.request('/update-rings', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
    });

    it('should allow system scope to access any ring', async () => {
      // Ring belongs to a different partner, but system can see it
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeRing({ partnerId: PARTNER_ID_2 })])
            })
          })
        } as any)
        // approval rows
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([])
          })
        } as any)
        // recent jobs
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([])
              })
            })
          })
        } as any);

      const res = await app.request(`/update-rings/${RING_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
    });
  });

});
