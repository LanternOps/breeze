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
vi.mock('../services/groupExecutionSummary', () => ({
  summarizeGroupExecution: vi.fn(async () => new Map()),
  UNAVAILABLE_EXECUTION: { source: 'unavailable' },
}));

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
  validateFilter: vi.fn().mockReturnValue({ valid: true, errors: [] })
}));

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
    orgId: 'membershipOrgId',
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
  configPolicyAssignments: {
    id: 'id',
    configPolicyId: 'configPolicyId',
    level: 'level',
    targetId: 'targetId',
    priority: 'priority',
    createdAt: 'createdAt',
  },
  configurationPolicies: {
    id: 'id',
    name: 'name',
    status: 'status',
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
import { summarizeGroupExecution } from '../services/groupExecutionSummary';
import { authMiddleware } from '../middleware/auth';
import { validateFilter } from '../services/filterEngine';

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

const mockPolicySelect = (rows: any[] = []) => ({
  from: vi.fn().mockReturnValue({
    innerJoin: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockResolvedValue(rows)
      })
    })
  })
});

/**
 * Flattens a drizzle condition to its static text, same approach as
 * jobs/enrollmentKeyCleanup.test.ts's `sqlText` / enrollmentKeys_get_rotate_delete.test.ts's
 * — needed because `deviceGroups`/`inArray` build a real drizzle SQL object
 * even though the table itself is mocked to plain string column refs.
 */
function sqlText(q: unknown): string {
  if (q == null) return '';
  if (typeof q === 'string') return q;
  if (typeof q === 'number') return String(q);
  if (q instanceof Date) return q.toISOString();
  if (Array.isArray(q)) return q.map(sqlText).join(' ');
  const obj = q as { queryChunks?: unknown[]; value?: unknown; getSQL?: () => unknown };
  if (Array.isArray(obj.queryChunks)) return obj.queryChunks.map(sqlText).join(' ');
  if (Array.isArray(obj.value)) return (obj.value as unknown[]).map(sqlText).join('');
  if (obj.value instanceof Date) return obj.value.toISOString();
  if (typeof obj.value === 'string' || typeof obj.value === 'number') return String(obj.value);
  if (typeof obj.getSQL === 'function') return sqlText(obj.getSQL());
  return '';
}

/** Captures the condition handed to `db.select().from().where(...)` for the
 *  groups list query, so a test can inspect which org ids actually made it
 *  into the WHERE clause. */
function mockGroupsSelectCaptureWhere(rows: any[]): () => unknown {
  let captured: unknown;
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn((cond: unknown) => {
        captured = cond;
        return { orderBy: vi.fn().mockResolvedValue(rows) };
      })
    })
  } as any);
  return () => captured;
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

  // ----------------------------------------------------------------
  // GET / - List groups
  // ----------------------------------------------------------------
  describe('GET /groups', () => {
    it('should list groups for the org', async () => {
      const groups = [makeGroup(), makeGroup({ id: GROUP_ID_2, name: 'Second Group' })];
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue(groups)
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([
                { groupId: GROUP_ID, count: 3 },
                { groupId: GROUP_ID_2, count: 1 }
              ])
            })
          })
        } as any)
        .mockReturnValueOnce(mockPolicySelect([]) as any);

      const res = await app.request('/groups', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.total).toBe(2);
    });

    describe('createdByMe (#13184 W3b)', () => {
      const OTHER_USER = 'user-456';
      const PARTNER_GROUP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

      function signIn(userId: string, principal: Record<string, unknown> = { kind: 'user_session' }) {
        vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
          c.set('auth', {
            principal,
            user: { id: userId, email: 'test@example.com', name: 'Test User' },
            scope: 'organization',
            orgId: ORG_ID,
            partnerId: null,
            accessibleOrgIds: [ORG_ID],
            canAccessOrg: (orgId: string) => orgId === ORG_ID
          });
          return next();
        });
      }

      async function listAs(userId: string, principal?: Record<string, unknown>) {
        signIn(userId, principal);
        const groups = [
          makeGroup({ createdBy: 'user-123' }),
          makeGroup({ id: GROUP_ID_2, name: 'Second Group', createdBy: OTHER_USER }),
          makeGroup({ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd01', name: 'No creator', createdBy: null }),
          // A partner group the org session sees redacted, created by this user's id.
          makeGroup({ id: PARTNER_GROUP_ID, orgId: null, partnerId: PARTNER_ID, name: 'Partner', createdBy: 'user-123' }),
        ];
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue(groups) })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ groupBy: vi.fn().mockResolvedValue([]) })
            })
          } as any)
          .mockReturnValueOnce(mockPolicySelect([]) as any);
        const res = await app.request('/groups', { method: 'GET', headers: { Authorization: 'Bearer token' } });
        expect(res.status).toBe(200);
        const body = await res.json();
        return Object.fromEntries(body.data.map((g: any) => [g.name, g]));
      }

      it('is true only for the groups the signed-in user created', async () => {
        const byName = await listAs('user-123');
        expect(byName['Test Group'].createdByMe).toBe(true);
        expect(byName['Second Group'].createdByMe).toBe(false);
        expect(byName['No creator'].createdByMe).toBe(false);
      });

      it('flips for a second user reading the same groups', async () => {
        const byName = await listAs(OTHER_USER);
        expect(byName['Test Group'].createdByMe).toBe(false);
        expect(byName['Second Group'].createdByMe).toBe(true);
      });

      it('is false for a redacted partner group, and never returns the creator id', async () => {
        const byName = await listAs('user-123');
        expect(byName['Partner'].createdByMe).toBe(false);
        for (const group of Object.values(byName) as any[]) {
          expect(group).not.toHaveProperty('createdBy');
        }
      });

      it('carries each group\'s execution summary, from one call over the unredacted page; a redacted group gets null', async () => {
        const reviewed = { source: 'admissions', fields: ['hostname'], causeGroupId: GROUP_ID, memberCount: 9, admitted: 2, proposed: 6, removalProposed: 1 };
        vi.mocked(summarizeGroupExecution).mockResolvedValueOnce(new Map<string, unknown>([[GROUP_ID, reviewed], [GROUP_ID_2, { source: "members" }]]) as never);
        const byName = await listAs('user-123');
        expect(summarizeGroupExecution).toHaveBeenCalledTimes(1);
        expect(vi.mocked(summarizeGroupExecution).mock.calls[0]![0]).toEqual([GROUP_ID, GROUP_ID_2, 'dddddddd-dddd-4ddd-8ddd-dddddddddd01']);
        expect(byName['Test Group'].execution).toEqual(reviewed);
        expect(byName['Second Group'].execution).toEqual({ source: 'members' });
        // No answer for it (the summary could not be read): unavailable, never a guess.
        expect(byName['No creator'].execution).toEqual({ source: 'unavailable' });
        expect(byName['Partner'].execution).toBeNull();
      });

      it('is false for an API-key caller whose key was minted by the creator', async () => {
        const byName = await listAs('user-123', { kind: 'api_key', apiKeyId: 'key-1' });
        expect(byName['Test Group'].createdByMe).toBe(false);
      });
    });

    it('should include policy information when group has policy assigned', async () => {
      const groups = [makeGroup()];
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue(groups)
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([{ groupId: GROUP_ID, count: 1 }])
            })
          })
        } as any)
        .mockReturnValueOnce(mockPolicySelect([
          { groupId: GROUP_ID, policyId: 'policy-123', policyName: 'Server Baseline' }
        ]) as any);

      const res = await app.request('/groups', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].policy).toEqual({ id: 'policy-123', name: 'Server Baseline' });
    });

    it('should filter groups by type', async () => {
      const groups = [makeGroup({ type: 'dynamic' })];
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue(groups)
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        .mockReturnValueOnce(mockPolicySelect([]) as any);

      const res = await app.request('/groups?type=dynamic', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
    });

    it('should filter groups by search term', async () => {
      const groups = [
        makeGroup({ name: 'Production Servers' }),
        makeGroup({ id: GROUP_ID_2, name: 'Dev Machines' })
      ];
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue(groups)
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        .mockReturnValueOnce(mockPolicySelect([]) as any);

      const res = await app.request('/groups?search=prod', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].name).toBe('Production Servers');
    });

    it('should return empty for org user with no orgId', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: null,
          partnerId: null,
          accessibleOrgIds: [],
          canAccessOrg: () => false
        });
        return next();
      });

      const res = await app.request('/groups', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
      expect(body.total).toBe(0);
    });

    it('should return deviceIds when includeMemberships=true', async () => {
      const groups = [makeGroup(), makeGroup({ id: GROUP_ID_2, name: 'Second Group' })];
      vi.mocked(db.select)
        // First call: fetch groups
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue(groups)
            })
          })
        } as any)
        // Second call: device counts
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([
                { groupId: GROUP_ID, count: 2 },
                { groupId: GROUP_ID_2, count: 1 }
              ])
            })
          })
        } as any)
        // Third call: membership deviceIds
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { groupId: GROUP_ID, deviceId: DEVICE_ID },
              { groupId: GROUP_ID, deviceId: DEVICE_ID_2 },
              { groupId: GROUP_ID_2, deviceId: DEVICE_ID }
            ])
          })
        } as any)
        // Fourth call: policy assignments
        .mockReturnValueOnce(mockPolicySelect([]) as any);

      const res = await app.request('/groups?includeMemberships=true', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.data[0].deviceIds).toEqual([DEVICE_ID, DEVICE_ID_2]);
      expect(body.data[1].deviceIds).toEqual([DEVICE_ID]);
    });

    it('should not return deviceIds when includeMemberships is not set', async () => {
      const groups = [makeGroup()];
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue(groups)
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([{ groupId: GROUP_ID, count: 3 }])
            })
          })
        } as any)
        .mockReturnValueOnce(mockPolicySelect([]) as any);

      const res = await app.request('/groups', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].deviceIds).toBeUndefined();
    });

    it('should not return deviceIds when includeMemberships=false', async () => {
      const groups = [makeGroup()];
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue(groups)
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([{ groupId: GROUP_ID, count: 3 }])
            })
          })
        } as any)
        .mockReturnValueOnce(mockPolicySelect([]) as any);

      const res = await app.request('/groups?includeMemberships=false', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].deviceIds).toBeUndefined();
    });

    it('should return empty data when includeMemberships=true and no groups exist', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([])
            })
          })
        } as any);

      const res = await app.request('/groups?includeMemberships=true', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(0);
      expect(body.total).toBe(0);
    });

    describe('partner-wide group match count (#14316)', () => {
      const PARTNER_GROUP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

      function signInPartner(accessibleOrgIds: string[]) {
        vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
          c.set('auth', {
            user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
            scope: 'partner',
            orgId: null,
            partnerId: PARTNER_ID,
            partnerOrgAccess: accessibleOrgIds.length > 1 ? 'all' : 'selected',
            accessibleOrgIds,
            canAccessOrg: (orgId: string) => accessibleOrgIds.includes(orgId)
          });
          return next();
        });
      }

      /** Lists `groups` with `?orgId=ORG_ID`, returning the membership count's WHERE as text and the body. */
      async function listCounting(groups: any[], counts: Array<{ groupId: string; count: number }>) {
        let countWhere: unknown;
        vi.mocked(db.select).mockReset();
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue(groups) })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn((cond: unknown) => {
                countWhere = cond;
                return { groupBy: vi.fn().mockResolvedValue(counts) };
              })
            })
          } as any)
          .mockReturnValueOnce(mockPolicySelect([]) as any);
        const res = await app.request(`/groups?orgId=${ORG_ID}&ownerScope=all`, {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });
        expect(res.status).toBe(200);
        return { where: sqlText(countWhere).replace(/\s+/g, ' '), body: await res.json() };
      }

      const narrowedTo = (orgId: string) => new RegExp(`membershipOrgId = ${orgId}`);
      const partnerGroup = () => makeGroup({ id: PARTNER_GROUP_ID, orgId: null, partnerId: PARTNER_ID, name: 'Partner wide' });

      it('counts a partner-wide group over every accessible organization, whatever ?orgId the header sends', async () => {
        signInPartner([ORG_ID, ORG_ID_2]);
        const { where, body } = await listCounting([partnerGroup()], [{ groupId: PARTNER_GROUP_ID, count: 10 }]);
        expect(where).toContain(PARTNER_GROUP_ID);
        expect(where).toContain(ORG_ID);
        expect(where).toContain(ORG_ID_2);
        expect(where).not.toMatch(narrowedTo(ORG_ID));
        expect(body.data[0]).toMatchObject({ id: PARTNER_GROUP_ID, deviceCount: 10 });
      });

      it('never counts an organization the caller cannot access', async () => {
        signInPartner([ORG_ID]);
        const { where } = await listCounting([partnerGroup()], []);
        expect(where).toContain(ORG_ID);
        expect(where).not.toContain(ORG_ID_2);
      });

      it('an organization-owned group on the same page still honours ?orgId', async () => {
        signInPartner([ORG_ID, ORG_ID_2]);
        const { where } = await listCounting([makeGroup(), partnerGroup()], []);
        // One branch per owner kind, each starting at its group-id list; find each by its group id.
        const branches = where.split('groupId in');
        const branchOf = (groupId: string) => branches.filter((branch) => branch.includes(groupId));
        expect(branchOf(GROUP_ID)).toHaveLength(1);
        expect(branchOf(PARTNER_GROUP_ID)).toHaveLength(1);
        // The organization's group is narrowed to the requested organization...
        expect(branchOf(GROUP_ID)[0]).toMatch(narrowedTo(ORG_ID));
        // ...and the partner-wide group is not.
        expect(branchOf(PARTNER_GROUP_ID)[0]).not.toMatch(narrowedTo(ORG_ID));
        expect(branchOf(PARTNER_GROUP_ID)[0]).toContain(ORG_ID_2);
      });
    });

    it('paper cut #10: a partner-scoped ?orgId= narrows the WHERE to that org only, not every accessible org', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID, ORG_ID_2],
          canAccessOrg: (orgId: string) => orgId === ORG_ID || orgId === ORG_ID_2
        });
        return next();
      });

      vi.mocked(db.select).mockReset();
      const getWhereArg = mockGroupsSelectCaptureWhere([makeGroup()]);
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              groupBy: vi.fn().mockResolvedValue([{ groupId: GROUP_ID, count: 1 }])
            })
          })
        } as any)
        .mockReturnValueOnce(mockPolicySelect([]) as any);

      const res = await app.request(`/groups?orgId=${ORG_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const where = sqlText(getWhereArg());
      expect(where).toContain(ORG_ID);
      expect(where).not.toContain(ORG_ID_2);
    });

    it('paper cut #10: a partner-scoped ?orgId= outside the accessible set returns empty, never a 403', async () => {
      const OUTSIDE_ORG_ID = '99999999-9999-4999-8999-999999999999';
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID, ORG_ID_2],
          canAccessOrg: (orgId: string) => orgId === ORG_ID || orgId === ORG_ID_2
        });
        return next();
      });

      const res = await app.request(`/groups?orgId=${OUTSIDE_ORG_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
      expect(body.total).toBe(0);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

});
