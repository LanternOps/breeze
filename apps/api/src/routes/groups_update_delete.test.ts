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

// Group admissions (#13824) are deleted and audited against real Postgres in
// deviceGroupAdmissionsLifecycle.integration.test.ts; stubbed here.
vi.mock('../services/deviceGroupAdmissionEnd', () => ({
  deleteDeviceAdmissions: vi.fn(async () => []),
  deleteDeviceAdmissionsOutsideSite: vi.fn(async () => []),
  deleteGroupAdmissionsOutsideSite: vi.fn(async () => []),
  auditEndedAdmissions: vi.fn(),
}));

vi.mock('../services', () => ({}));
vi.mock('../services/groupExecutionSummary', () => ({
  summarizeGroupExecution: vi.fn(async () => new Map()),
  UNAVAILABLE_EXECUTION: { source: 'unavailable' },
}));

// These org-only route regressions do not enter the separate OD5 read view.
// Keep cross-owner lookups and the save's membership lock out of the queued
// Drizzle responses. deviceGroupSave.membershipKeys.test.ts checks lock order.
vi.mock('../services/deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/deviceGroupOwnership')>(),
  acquireGroupOrgMembershipLocks: vi.fn(async () => {}),
  resolveOrgSessionPartnerId: vi.fn().mockResolvedValue(null),
  readPartnerGroupsForOrgSession: vi.fn().mockResolvedValue([]),
  findPartnerOwnedGroupIds: vi.fn().mockResolvedValue([]),
}));


vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

const { schedulePeripheralPolicyDevice } = vi.hoisted(() => ({
  schedulePeripheralPolicyDevice: vi.fn().mockResolvedValue('job-id'),
}));
vi.mock('../jobs/peripheralJobs', () => ({
  schedulePeripheralPolicyDevice,
}));

const { deleteDeviceGroup } = vi.hoisted(() => ({ deleteDeviceGroup: vi.fn() }));
vi.mock('../services/deviceGroupDelete', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/deviceGroupDelete')>();
  return { ...actual, deleteDeviceGroup };
});

vi.mock('../services/filterEngine', () => ({
  // Read by the request-rule check (requestRule.ts): no column kind here, so
  // every value is kept as sent.
  columnValueKind: vi.fn(() => null),
  COLUMN_VALUE_PATTERNS: {},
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
  FilterQueryTimeoutError: class FilterQueryTimeoutError extends Error {}
}));

vi.mock('../services/groupMembership', () => ({
  evaluateGroupMembership: vi.fn().mockResolvedValue(undefined),
  pinDeviceToGroup: vi.fn().mockResolvedValue(undefined),
  pruneGroupMembershipsOutsideSite: vi.fn().mockResolvedValue({ removed: 0 })
}));

vi.mock('../db', () => {
  const mockDb: Record<string, unknown> = {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  };
  mockDb.transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(mockDb));
  return {
    db: mockDb,
    getCurrentDbAccessContext: vi.fn(() => ({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' })),
    runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    // The save path runs the write and its membership in a savepoint when a
    // context is held; there is none here, so it runs directly.
    withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});

// Review-change reads and row locks hit the database, which this unit test mocks
// with ordered queues; stub them so they consume nothing.
vi.mock('../services/deviceGroupRowLocks', () => ({ lockGroupRows: vi.fn(async () => []) }));
vi.mock('../services/deviceGroupReviewChange', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/deviceGroupReviewChange')>(),
  readReviewSnapshot: vi.fn(async () => ({ kinds: new Map(), revisions: new Map(), members: new Map(), admitted: new Map() })),
  clearGroupAdmissions: vi.fn(async () => new Map()),
  auditAppliedReviewChanges: vi.fn(),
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
    hostname: 'hostname',
    displayName: 'displayName',
    status: 'status',
    osType: 'osType'
  },
  sites: {
    id: 'id',
    orgId: 'orgId'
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
  hasSatisfiedMfa: vi.fn(() => true),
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
  // A session without satisfied MFA is refused the way the real gate refuses it.
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    const a = c.get('auth') as { mfaUnsatisfied?: boolean } | undefined;
    if (a?.mfaUnsatisfied) return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    return next();
  }),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next())
}));

const { queueGroupRefresh } = vi.hoisted(() => ({
  queueGroupRefresh: vi.fn().mockResolvedValue({ kind: 'queued' }),
}));
vi.mock('../services/groupEvaluationRequests', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/groupEvaluationRequests')>(),
  queueGroupRefresh,
}));
vi.mock('../services/redis', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/redis')>(),
  getRedis: vi.fn(() => null),
}));

import { db } from '../db';
import { summarizeGroupExecution } from '../services/groupExecutionSummary';

const SAVED_EXECUTION = { source: 'admissions', fields: ['hostname'], memberCount: 4, admitted: 1, proposed: 3, removalProposed: 0 };
import { authMiddleware } from '../middleware/auth';
import { validateFilter } from '../services/filterEngine';
import { evaluateGroupMembership, pruneGroupMembershipsOutsideSite } from '../services/groupMembership';
import { writeRouteAudit } from '../services/auditEvents';
import { DeviceGroupDeleteError } from '../services/deviceGroupDelete';
import { ConfigPolicyCodeAuthoringError } from '../services/configPolicyCodeAuthoring';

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
  // PATCH /:id - Update group
  // ----------------------------------------------------------------
  describe('PATCH /groups/:id', () => {
    it('rejects mutating an org-wide group for a site-restricted caller', async () => {
      restrictToSite();
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({ siteId: null })])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Denied' })
      });

      expect(res.status).toBe(403);
      expect(db.update).not.toHaveBeenCalled();
    });
    it('should update a group name', async () => {
      vi.mocked(summarizeGroupExecution).mockResolvedValueOnce(new Map<string, unknown>([[GROUP_ID, SAVED_EXECUTION]]) as never);
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeGroup()])
            })
          })
        } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([makeGroup({ name: 'Updated Name' })])
          })
        })
      } as any);
      vi.mocked(pruneGroupMembershipsOutsideSite).mockResolvedValueOnce({
        removed: 1,
        deviceIds: [DEVICE_ID],
      });
      // getDeviceCountForGroup
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 2 }])
        })
      } as any);
      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Updated Name' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.name).toBe('Updated Name');
      // The save answer carries the saved group's execution summary.
      expect(vi.mocked(summarizeGroupExecution).mock.calls[0]![0]).toEqual([GROUP_ID]);
      expect(body.data.execution).toEqual(SAVED_EXECUTION);
    });

    it('returns 400 and updates nothing when the name is only spaces', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup()])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: '   ' })
      });

      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('stores the trimmed name on update', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup()])
          })
        })
      } as any);
      const set = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeGroup({ name: 'Name' })])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 2 }])
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: '  Name  ' })
      });

      expect(res.status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ name: 'Name' }));
    });

    describe('expectedUpdatedAt (#13450)', () => {
      const patch = (body: Record<string, unknown>) => app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(body),
      });
      const readGroup = () => vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({ updatedAt: new Date('2026-01-01T00:00:00.123Z') })])
          })
        })
      } as any);

      it('answers 409 GROUP_CHANGED and writes nothing when the group read is newer than expected', async () => {
        readGroup();
        const res = await patch({ name: 'Mine', expectedUpdatedAt: '2025-12-31T00:00:00.000Z' });
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('GROUP_CHANGED');
        expect(db.update).not.toHaveBeenCalled();
      });

      it('answers 409 GROUP_CHANGED when the conditional UPDATE matches no row', async () => {
        readGroup();
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) })
          })
        } as any);
        const res = await patch({ name: 'Mine', expectedUpdatedAt: '2026-01-01T00:00:00.123Z' });
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('GROUP_CHANGED');
      });

      it('accepts the same instant written with an offset', async () => {
        readGroup();
        const set = vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([makeGroup({ name: 'Mine' })]) })
        });
        vi.mocked(db.update).mockReturnValueOnce({ set } as any);
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 0 }]) })
        } as any);
        const res = await patch({ name: 'Mine', expectedUpdatedAt: '2026-01-01T01:00:00.123+01:00' });
        expect(res.status).toBe(200);
        // The precondition is not a stored field.
        expect(set.mock.calls[0]![0]).not.toHaveProperty('expectedUpdatedAt');
      });

      // A caller outside the group's site gets the answer they get without the
      // precondition, so the timestamp tells them nothing about the group.
      it.each([
        { siteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', expectedUpdatedAt: '2025-12-31T00:00:00.000Z' },
        { siteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', expectedUpdatedAt: '2026-01-01T00:00:00.123Z' },
        { siteId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', expectedUpdatedAt: undefined },
        { siteId: null, expectedUpdatedAt: '2025-12-31T00:00:00.000Z' },
        { siteId: null, expectedUpdatedAt: '2026-01-01T00:00:00.123Z' },
      ])('refuses a caller outside site $siteId with 403 before comparing expectedUpdatedAt $expectedUpdatedAt', async ({ siteId, expectedUpdatedAt }) => {
        restrictToSite();
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeGroup({ siteId, updatedAt: new Date('2026-01-01T00:00:00.123Z') })])
            })
          })
        } as any);
        const res = await patch({ name: 'Mine', ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }) });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'Access to this site denied' });
        expect(db.update).not.toHaveBeenCalled();
      });

      it('refuses a malformed expectedUpdatedAt with 400 and writes nothing', async () => {
        readGroup();
        const res = await patch({ name: 'Mine', expectedUpdatedAt: 'yesterday' });
        expect(res.status).toBe(400);
        expect(db.update).not.toHaveBeenCalled();
      });
    });

    it('should return 404 for non-existent group', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Updated' })
      });

      expect(res.status).toBe(404);
    });

    it('should reject self-referential parentId', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup()])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ parentId: GROUP_ID })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('its own parent');
    });

    describe('group exclusion cycles (#9179)', () => {
      const patch = (filterConditions: unknown) => app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ filterConditions })
      });
      const dynamic = () => makeGroup({ type: 'dynamic' });
      const mockGroupLookup = () => vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([dynamic()]) })
        })
      } as any);

      it('rejects a dynamic group that excludes itself', async () => {
        mockGroupLookup();
        const res = await patch({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'notEquals', value: GROUP_ID }] });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.details[0]).toContain('reference itself');
      });

      it('rejects flipping a static group with a stored self-referencing filter to dynamic', async () => {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeGroup({
                type: 'static',
                filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'notEquals', value: GROUP_ID }] }
              })])
            })
          })
        } as any);
        const res = await app.request(`/groups/${GROUP_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ type: 'dynamic' })
        });
        expect(res.status).toBe(400);
      });

      it('rejects a two-group cycle', async () => {
        mockGroupLookup();
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: GROUP_ID_2, filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'notIn', value: [GROUP_ID] }] } }
            ])
          })
        } as any);
        const res = await patch({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'notEquals', value: GROUP_ID_2 }] });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.details[0]).toContain('cycle');
      });
    });

    it('should return 404 when user cannot edit group from different org', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({ orgId: ORG_ID_2 })])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Hack' })
      });

      expect(res.status).toBe(404);
    });

    it('should reject siteId outside the existing group organization', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeGroup()])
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

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ siteId: SITE_ID })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('Site not found');
      expect(db.update).not.toHaveBeenCalled();
    });

    it('prunes old-site memberships and re-evaluates a dynamic group when its site changes', async () => {
      const filterConditions = { operator: 'AND', conditions: [] };
      const oldSiteId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
      const group = makeGroup({
        siteId: oldSiteId,
        type: 'dynamic',
        filterConditions
      });
      const updated = makeGroup({
        siteId: SITE_ID,
        type: 'dynamic',
        filterConditions
      });

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([group])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: SITE_ID }])
            })
          })
        } as any)
        // The org's dynamic groups, read to re-evaluate those that reference
        // this one: none here.
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([])
          })
        } as any)
        // The same read under the save's row locks: still none.
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([])
          })
        } as any)
        // readSavedGroup: the row as the evaluation stamped it.
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([updated])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 0 }])
          })
        } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([updated])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ siteId: SITE_ID })
      });

      expect(res.status).toBe(200);
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(pruneGroupMembershipsOutsideSite).toHaveBeenCalledWith(
        GROUP_ID,
        SITE_ID,
        ORG_ID,
        expect.anything(),
        { deferPeripheralReconciliation: true, group: expect.objectContaining({ id: GROUP_ID, orgId: ORG_ID }) },
      );
      expect(schedulePeripheralPolicyDevice).toHaveBeenCalledWith(
        DEVICE_ID,
        'dynamic_membership_changed',
      );
      expect(evaluateGroupMembership).toHaveBeenCalledWith(GROUP_ID);
    });

    it('rolls back a site reassignment when membership pruning fails', async () => {
      const oldSiteId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
      const group = makeGroup({ siteId: oldSiteId });
      const updated = makeGroup({ siteId: SITE_ID });
      let transactionCommitted = false;

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([group])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: SITE_ID }])
            })
          })
        } as any);
      // The org's dynamic groups with a rule, read once for the referencing groups.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) })
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([updated])
          })
        })
      } as any);
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => {
        const tx = {
          select: db.select,
          insert: db.insert,
          update: db.update,
          delete: db.delete,
        };
        try {
          const result = await fn(tx);
          transactionCommitted = true;
          return result;
        } catch (error) {
          transactionCommitted = false;
          throw error;
        }
      });
      vi.mocked(pruneGroupMembershipsOutsideSite).mockRejectedValueOnce(new Error('prune failed'));

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ siteId: SITE_ID })
      });

      expect(res.status).toBe(500);
      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(transactionCommitted).toBe(false);
    });
  });

  // ----------------------------------------------------------------
  // DELETE /:id - Delete group
  // ----------------------------------------------------------------
  describe('DELETE /groups/:id', () => {
    it('rejects deleting an org-wide group for a site-restricted caller', async () => {
      restrictToSite();
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({ siteId: null })])
          })
        })
      } as any);
      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      expect(db.delete).not.toHaveBeenCalled();
    });
    it('should delete a group', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup()])
          })
        })
      } as any);
      deleteDeviceGroup.mockResolvedValueOnce({
        group: { id: GROUP_ID, name: 'Test Group', orgId: ORG_ID },
        affectedDeviceIds: [DEVICE_ID, DEVICE_ID_2],
      });

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.id).toBe(GROUP_ID);

      expect(deleteDeviceGroup).toHaveBeenCalledWith(GROUP_ID, { orgId: ORG_ID }, { codeAuthority: expect.objectContaining({ mfaSatisfied: true }) });
      expect(schedulePeripheralPolicyDevice.mock.calls).toEqual([
        [DEVICE_ID, 'group_deleted'],
        [DEVICE_ID_2, 'group_deleted'],
      ]);
    });

    it('should return 404 when deleting non-existent group', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });

    it('should reject deleting group with child groups', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup()])
          })
        })
      } as any);
      deleteDeviceGroup.mockRejectedValueOnce(
        new DeviceGroupDeleteError('HAS_CHILDREN', 'Cannot delete group with child groups')
      );

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('child groups');
      expect(deleteDeviceGroup).toHaveBeenCalledWith(GROUP_ID, { orgId: ORG_ID }, { codeAuthority: expect.objectContaining({ mfaSatisfied: true }) });
    });

    it('answers a refusal of the caller\'s authority as it came, and audits nothing', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([makeGroup()]) }) })
      } as any);
      const refusal = new ConfigPolicyCodeAuthoringError('ARM_REMOVE_EXECUTE_DENIED');
      deleteDeviceGroup.mockRejectedValueOnce(refusal);
      vi.mocked(writeRouteAudit).mockClear();

      const res = await app.request(`/groups/${GROUP_ID}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(refusal.body);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('returns 409 with contractCount only when the caller lacks contracts:read', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup()])
          })
        })
      } as any);
      deleteDeviceGroup.mockRejectedValueOnce(
        new DeviceGroupDeleteError('BILLED_BY_CONTRACTS', 'billed', [{ id: 'c1', name: 'Acme', status: 'active' }])
      );

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'billed',
        code: 'GROUP_IN_USE_BY_CONTRACTS',
        contractCount: 1,
      });
    });

    it('includes the contracts when the caller has contracts:read', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: ORG_ID,
          partnerId: null,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (orgId: string) => orgId === ORG_ID
        });
        c.set('permissions', {
          permissions: [{ resource: 'contracts', action: 'read' }],
          scope: 'organization',
          orgId: ORG_ID,
          partnerId: null,
        });
        return next();
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup()])
          })
        })
      } as any);
      const contracts = [{ id: 'c1', name: 'Acme', status: 'active' }];
      deleteDeviceGroup.mockRejectedValueOnce(
        new DeviceGroupDeleteError('BILLED_BY_CONTRACTS', 'billed', contracts)
      );

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'billed',
        code: 'GROUP_IN_USE_BY_CONTRACTS',
        contractCount: 1,
        contracts,
      });
    });

    it('returns quoteCount but omits quotes when the caller lacks quotes:read', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup()])
          })
        })
      } as any);
      const quotes = [{ id: 'q1', quoteNumber: 'Q-42', status: 'sent' }];
      deleteDeviceGroup.mockRejectedValueOnce(
        new DeviceGroupDeleteError('QUOTED_BY_QUOTES', 'quoted', undefined, quotes)
      );

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'quoted',
        code: 'GROUP_IN_USE_BY_QUOTES',
        quoteCount: 1,
      });
    });

    it('includes quotes for a quotes reader and both counts for both refusals', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: ORG_ID,
          partnerId: null,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (orgId: string) => orgId === ORG_ID
        });
        c.set('permissions', {
          permissions: [
            { resource: 'contracts', action: 'read' },
            { resource: 'quotes', action: 'read' },
          ],
          scope: 'organization',
          orgId: ORG_ID,
          partnerId: null,
        });
        return next();
      });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup()])
          })
        })
      } as any);
      const contracts = [{ id: 'c1', name: 'Acme', status: 'active' }];
      const quotes = [{ id: 'q1', quoteNumber: 'Q-42', status: 'sent' }];
      deleteDeviceGroup.mockRejectedValueOnce(
        new DeviceGroupDeleteError('BILLED_BY_CONTRACTS', 'billed and quoted', contracts, quotes)
      );

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'billed and quoted',
        code: 'GROUP_IN_USE_BY_CONTRACTS',
        contractCount: 1,
        quoteCount: 1,
        contracts,
        quotes,
      });
    });

    it('should reject deleting group from another org (multi-tenant isolation)', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeGroup({ orgId: ORG_ID_2 })])
          })
        })
      } as any);

      const res = await app.request(`/groups/${GROUP_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });
  });

  // ----------------------------------------------------------------
  // POST /:id/evaluate - Refresh
  // ----------------------------------------------------------------
  describe('POST /groups/:id/evaluate', () => {
    const dynamicGroup = () => makeGroup({
      type: 'dynamic',
      filterConditions: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] },
    });

    function selectGroupOnce(group: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([group])
          })
        })
      } as any);
    }

    it('queues a refresh for a session with satisfied MFA', async () => {
      selectGroupOnce(dynamicGroup());

      const res = await app.request(`/groups/${GROUP_ID}/evaluate`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(202);
      expect(queueGroupRefresh).toHaveBeenCalledTimes(1);
    });

    it('403s MFA_REQUIRED for a session without satisfied MFA and queues nothing', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: ORG_ID,
          partnerId: null,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (orgId: string) => orgId === ORG_ID,
          mfaUnsatisfied: true,
        });
        return next();
      });
      selectGroupOnce(dynamicGroup());

      const res = await app.request(`/groups/${GROUP_ID}/evaluate`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
      expect(queueGroupRefresh).not.toHaveBeenCalled();
    });
  });

});
