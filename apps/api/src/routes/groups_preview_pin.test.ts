import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { groupRoutes } from './groups';

const GROUP_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GROUP_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID_2 = '22222222-2222-2222-2222-222222222222';
const PARTNER_ID = '33333333-3333-3333-3333-333333333333';
const DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const DEVICE_ID_2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SITE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

vi.mock('../services', () => ({}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

vi.mock('../services/filterEngine', () => ({
  evaluateFilterWithPreview: vi.fn().mockResolvedValue({
    totalCount: 1,
    devices: [{
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      hostname: 'host-1',
      displayName: 'Host One',
      osType: 'windows',
      status: 'online',
      lastSeenAt: new Date('2026-01-01')
    }],
    evaluatedAt: new Date('2026-01-01')
  }),
  extractFieldsFromFilter: vi.fn().mockReturnValue(['osType']),
  validateFilter: vi.fn().mockReturnValue({ valid: true, errors: [] }),
  // Same class identity the route imports, so its `instanceof` check is real.
  FilterQueryTimeoutError: class FilterQueryTimeoutError extends Error {
    readonly errorCode = 'filter_query_timeout';
  },
  FilterValueError: class FilterValueError extends Error {}
}));

const { captureMessageMock } = vi.hoisted(() => ({ captureMessageMock: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureMessage: captureMessageMock }));

vi.mock('../services/groupMembership', () => ({
  evaluateGroupMembership: vi.fn().mockResolvedValue(undefined),
  pinDeviceToGroup: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  }
,
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  deviceGroups: {
    id: 'id',
    orgId: 'orgId',
    siteId: 'siteId',
    name: 'name',
    type: 'type',
    rules: 'rules',
    filterConditions: 'filterConditions',
    filterFieldsUsed: 'filterFieldsUsed',
    parentId: 'parentId',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt'
  },
  deviceGroupMemberships: {
    deviceId: 'deviceId',
    groupId: 'groupId',
    isPinned: 'isPinned',
    addedAt: 'addedAt',
    addedBy: 'addedBy'
  },
  devices: {
    id: 'id',
    orgId: 'orgId',
    siteId: 'siteId',
    hostname: 'hostname',
    displayName: 'displayName',
    status: 'status',
    osType: 'osType'
  },
  groupMembershipLog: {
    id: 'id',
    groupId: 'groupId',
    deviceId: 'deviceId',
    action: 'action',
    reason: 'reason',
    createdAt: 'createdAt'
  }
}));

vi.mock('../middleware/auth', () => ({
  requireInteractiveSession: vi.fn(() => (_c: any, next: any) => next()),
  isInteractiveUserSession: vi.fn(() => true),
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: '11111111-1111-1111-1111-111111111111',
      partnerId: null,
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111'
    });
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next())
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { evaluateFilterWithPreview, validateFilter, FilterQueryTimeoutError, FilterValueError } from '../services/filterEngine';
import { pinDeviceToGroup } from '../services/groupMembership';

function makeGroup(overrides: Record<string, unknown> = {}) {
  return {
    id: GROUP_ID,
    orgId: ORG_ID,
    siteId: null,
    name: 'Test Group',
    type: 'static',
    rules: null,
    filterConditions: null,
    filterFieldsUsed: [],
    parentId: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides
  };
}


describe('groups routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization',
        orgId: ORG_ID,
        partnerId: null,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID
      });
      return next();
    });
    app = new Hono();
    app.route('/groups', groupRoutes);
  });

  function restrictToSite() {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization',
        orgId: ORG_ID,
        partnerId: null,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID
      });
      c.set('permissions', { allowedSiteIds: [SITE_ID] });
      return next();
    });
  }

  // ----------------------------------------------------------------
  // POST /:id/preview - Preview dynamic group
  // ----------------------------------------------------------------
  describe('POST /groups/:id/preview', () => {
    it('constrains preview to the persisted group site', async () => {
      restrictToSite();
      const filter = {
        operator: 'AND' as const,
        conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }]
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({
              siteId: SITE_ID,
              type: 'dynamic',
              filterConditions: filter
            })])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      // #9933: a group preview leaves out removed devices, like membership does.
      expect(evaluateFilterWithPreview).toHaveBeenCalledWith(filter, {
        orgId: ORG_ID,
        allowedSiteIds: [SITE_ID],
        previewLimit: 10,
        excludeDecommissioned: true,
        machineSoftwareOnly: true
      });
    });

    it('rejects previewing a sibling-site dynamic group', async () => {
      restrictToSite();
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({
              siteId: DEVICE_ID_2,
              type: 'dynamic',
              filterConditions: { operator: 'AND', conditions: [] }
            })])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      expect(evaluateFilterWithPreview).not.toHaveBeenCalled();
    });
    it('should preview devices matching dynamic group filter', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({
              type: 'dynamic',
              filterConditions: {
                operator: 'AND',
                conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }]
              }
            })])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.totalCount).toBe(1);
      expect(body.data.devices).toHaveLength(1);
    });

    /**
     * #5181 / BREEZE-2C. A dynamic group's stored filter runs against the whole
     * org and is never typed interactively, so this is the preview most likely
     * to hit the 500ms bound — and it was the endpoint left answering an
     * anonymous 500 when the three in routes/filters.ts were fixed.
     */
    it('answers 422 with the shared timeout body when the group preview hits its statement_timeout', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({
              type: 'dynamic',
              filterConditions: {
                operator: 'AND',
                conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }]
              }
            })])
          })
        })
      } as any);
      vi.mocked(evaluateFilterWithPreview).mockRejectedValueOnce(new FilterQueryTimeoutError());

      const res = await app.request(`/groups/${GROUP_ID}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({
        error: 'Filter preview took too long to run. Narrow the filter and try again.',
        code: 'filter_query_timeout'
      });
      expect(captureMessageMock).toHaveBeenCalledWith(expect.any(String), {
        eventCode: 'filter_preview_statement_timeout',
        level: 'warning',
        tags: { pg_code: '57014' }
      });
    });

    it('answers a stored value its column cannot read with a 400 naming the field (#14387)', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({
              type: 'dynamic',
              filterConditions: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: '' }] }
            })])
          })
        })
      } as any);
      vi.mocked(evaluateFilterWithPreview).mockRejectedValueOnce(new FilterValueError('siteId equals takes an id; "" is not one'));

      const res = await app.request(`/groups/${GROUP_ID}/preview`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid filter conditions', details: ['siteId equals takes an id; "" is not one'] });
    });

    it('keeps a non-timeout engine failure on the existing 500 path', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({
              type: 'dynamic',
              filterConditions: {
                operator: 'AND',
                conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }]
              }
            })])
          })
        })
      } as any);
      vi.mocked(evaluateFilterWithPreview).mockRejectedValueOnce(new Error('relation does not exist'));

      const res = await app.request(`/groups/${GROUP_ID}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(500);
      expect(captureMessageMock).not.toHaveBeenCalled();
    });

    it('should reject preview for static group', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({ type: 'static' })])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('dynamic groups');
    });

    it('should reject preview when no filter conditions', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({ type: 'dynamic', filterConditions: null })])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('no filter conditions');
    });
  });

  // ----------------------------------------------------------------
  // POST /:id/devices/:deviceId/pin - Pin device
  // ----------------------------------------------------------------
  describe('POST /groups/:id/devices/:deviceId/pin', () => {
    it('rejects pinning a device outside the persisted group site', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeGroup({ siteId: SITE_ID, type: 'dynamic' })])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: DEVICE_ID, orgId: ORG_ID, siteId: DEVICE_ID_2 }])
            })
          })
        } as any);

      const res = await app.request(`/groups/${GROUP_ID}/devices/${DEVICE_ID}/pin`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      expect(pinDeviceToGroup).not.toHaveBeenCalled();
    });
    it('should pin a device in a dynamic group', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeGroup({ type: 'dynamic' })])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: DEVICE_ID, orgId: ORG_ID }])
            })
          })
        } as any);

      const res = await app.request(`/groups/${GROUP_ID}/devices/${DEVICE_ID}/pin`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data.isPinned).toBe(true);
    });

    it('should reject pinning in a static group', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({ type: 'static' })])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}/devices/${DEVICE_ID}/pin`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('dynamic groups');
    });

    it('should return 404 for device from different org', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeGroup({ type: 'dynamic' })])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: DEVICE_ID, orgId: ORG_ID_2 }])
            })
          })
        } as any);

      const res = await app.request(`/groups/${GROUP_ID}/devices/${DEVICE_ID}/pin`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });
  });

  // ----------------------------------------------------------------
  // DELETE /:id/devices/:deviceId/pin - Unpin device
  // ----------------------------------------------------------------
  describe('DELETE /groups/:id/devices/:deviceId/pin', () => {
    it('should unpin a device from a dynamic group', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeGroup({ type: 'dynamic' })])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ deviceId: DEVICE_ID, isPinned: true }])
            })
          })
        } as any);

      const res = await app.request(`/groups/${GROUP_ID}/devices/${DEVICE_ID}/pin`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.isPinned).toBe(false);
    });

    it('should reject unpinning in a static group', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({ type: 'static' })])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}/devices/${DEVICE_ID}/pin`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
    });

    it('should return 404 when device is not a member', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeGroup({ type: 'dynamic' })])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any);

      const res = await app.request(`/groups/${GROUP_ID}/devices/${DEVICE_ID}/pin`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });

    it('should reject unpinning device that is not pinned', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeGroup({ type: 'dynamic' })])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ deviceId: DEVICE_ID, isPinned: false }])
            })
          })
        } as any);

      const res = await app.request(`/groups/${GROUP_ID}/devices/${DEVICE_ID}/pin`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('not pinned');
    });
  });

});
