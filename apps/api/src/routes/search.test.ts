import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { searchRoutes } from './search';

// Partial-mock drizzle-orm so `inArray` is a spy while every other operator
// (and/or/ilike/isNull/sql) stays real. This lets the site-narrowing tests
// prove that the device branch actually calls inArray(devices.siteId,
// allowedSiteIds) — deleting that production line makes the assertion fail.
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    inArray: vi.fn((...args: Parameters<typeof actual.inArray>) => actual.inArray(...args)),
    // Spied for the scripts dual-axis assertions: the partner-wide branch is
    // the only thing in this route that pairs isNull(orgId) with eq(partnerId).
    eq: vi.fn((...args: Parameters<typeof actual.eq>) => actual.eq(...args)),
    isNull: vi.fn((...args: Parameters<typeof actual.isNull>) => actual.isNull(...args)),
  };
});

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn()
  }
}));

vi.mock('../db/schema', () => ({
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    hostname: 'devices.hostname',
    displayName: 'devices.displayName',
    status: 'devices.status'
  },
  scripts: {
    id: 'scripts.id',
    orgId: 'scripts.orgId',
    partnerId: 'scripts.partnerId',
    name: 'scripts.name',
    description: 'scripts.description'
  },
  alerts: {
    id: 'alerts.id',
    orgId: 'alerts.orgId',
    deviceId: 'alerts.deviceId',
    title: 'alerts.title',
    message: 'alerts.message',
    severity: 'alerts.severity',
    triggeredAt: 'alerts.triggeredAt'
  },
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partnerId',
    name: 'organizations.name',
    type: 'organizations.type',
    deletedAt: 'organizations.deletedAt'
  },
  sites: {
    id: 'sites.id',
    orgId: 'sites.orgId',
    name: 'sites.name'
  },
  tickets: {
    id: 'tickets.id',
    orgId: 'tickets.orgId',
    partnerId: 'tickets.partnerId',
    deviceId: 'tickets.deviceId',
    ticketNumber: 'tickets.ticketNumber',
    internalNumber: 'tickets.internalNumber',
    subject: 'tickets.subject',
    status: 'tickets.status',
    statusId: 'tickets.statusId',
    deletedAt: 'tickets.deletedAt',
    mergedIntoTicketId: 'tickets.mergedIntoTicketId',
    updatedAt: 'tickets.updatedAt'
  },
  ticketStatuses: {
    id: 'ticketStatuses.id',
    name: 'ticketStatuses.name'
  },
  ticketExternalRefs: {
    ticketId: 'ticketExternalRefs.ticketId',
    orgId: 'ticketExternalRefs.orgId',
    externalNumber: 'ticketExternalRefs.externalNumber'
  }
}));

// The flow list has its own schema imports; searchFlows.test.ts covers it.
vi.mock('../services/flows/service', () => ({ listFlows: vi.fn() }));

const authState = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authState.current ?? {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: 'org-1',
      partnerId: null,
      accessibleOrgIds: ['org-1'],
      canAccessOrg: (id: string) => id === 'org-1',
      orgCondition: () => undefined
    });
    return next();
  })
}));

vi.mock('../services/permissions', () => ({
  getUserPermissions: vi.fn(async () => ({
    permissions: [
      { resource: 'devices', action: 'read' },
      { resource: 'scripts', action: 'read' },
      { resource: 'alerts', action: 'read' },
      { resource: 'users', action: 'read' },
    ],
    partnerId: null,
    orgId: 'org-1',
    roleId: 'role-1',
    scope: 'organization',
  })),
  hasPermission: vi.fn((userPerms: any, resource: string, action: string) =>
    userPerms.permissions.some((p: any) => p.resource === resource && p.action === action)
  ),
  PERMISSIONS: {
    DEVICES_READ: { resource: 'devices', action: 'read' },
    SCRIPTS_READ: { resource: 'scripts', action: 'read' },
    ALERTS_READ: { resource: 'alerts', action: 'read' },
    USERS_READ: { resource: 'users', action: 'read' },
    SITES_READ: { resource: 'sites', action: 'read' },
    ORGS_READ: { resource: 'organizations', action: 'read' },
    TICKETS_READ: { resource: 'tickets', action: 'read' },
  }
}));

import { db } from '../db';
import { eq, inArray, isNull } from 'drizzle-orm';
import { getUserPermissions } from '../services/permissions';

describe('search routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    authState.current = null;
    app = new Hono();
    app.route('/search', searchRoutes);
  });

  it('returns aggregated search results', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([
              { id: 'dev-1', title: 'Workstation 01', hostname: 'ws-01', status: 'online', lastUser: null }
            ]) })
          })
        })
      } as never)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([
              { id: 'script-1', title: 'Patch Audit', description: 'Audit patch state' }
            ]) })
          })
        })
      } as never)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([
              { id: 'alert-1', title: 'CPU high', message: 'CPU above threshold', severity: 'high' }
            ]) })
          })
        })
      } as never);

    const res = await app.request('/search?q=patch');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.results)).toBe(true);
    expect(body.results.some((row: { type?: string }) => row.type === 'devices')).toBe(true);
    expect(body.results.some((row: { type?: string }) => row.type === 'scripts')).toBe(true);
    expect(body.results.some((row: { type?: string }) => row.type === 'alerts')).toBe(true);
  });

  it('includes hostname in device result descriptions when display name is the title', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([
              {
                id: 'dev-1',
                title: 'Alek 2019 MBP',
                hostname: 'Aleksey-16-MacBook-Pro.decom-09cb5eb9',
                status: 'online',
                lastUser: 'admitriev'
              }
            ]) })
          })
        })
      } as never)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
          })
        })
      } as never)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
          })
        })
      } as never);

    const res = await app.request('/search?q=16');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toContainEqual({
      id: 'dev-1',
      type: 'devices',
      title: 'Alek 2019 MBP',
      description: 'Aleksey-16-MacBook-Pro.decom-09cb5eb9 · online · admitriev',
      orgName: null
    });
  });

  it('does not duplicate hostname in device result descriptions when hostname is the title', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([
              { id: 'dev-1', title: null, hostname: 'host-16', status: 'online', lastUser: null }
            ]) })
          })
        })
      } as never)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
          })
        })
      } as never)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
          })
        })
      } as never);

    const res = await app.request('/search?q=16');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toContainEqual({
      id: 'dev-1',
      type: 'devices',
      title: 'host-16',
      description: 'online',
      orgName: null
    });
  });

  describe('settings results (#8365)', () => {
    it('returns no settings rows: the web palette serves them from its settings catalogue', async () => {
      const empty = {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
        }),
      };
      vi.mocked(db.select).mockReturnValue(empty as never);
      for (const q of ['profile', 'mfa', 'user', 'billing']) {
        const res = await app.request(`/search?q=${encodeURIComponent(q)}`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.results.filter((r: { type?: string }) => r.type === 'settings')).toEqual([]);
      }
    });
  });

  it('validates required query parameter', async () => {
    const res = await app.request('/search');
    expect(res.status).toBe(400);
  });

  describe('site-axis narrowing for device search', () => {
    it('narrows device-bound alert search with the canonical device-site predicate', async () => {
      vi.mocked(inArray).mockClear();
      vi.mocked(getUserPermissions).mockResolvedValueOnce({
        permissions: [
          { resource: 'devices', action: 'read' },
          { resource: 'scripts', action: 'read' },
          { resource: 'alerts', action: 'read' },
        ],
        allowedSiteIds: ['site-abc'],
        partnerId: null,
        orgId: 'org-1',
        roleId: 'role-1',
        scope: 'organization',
      } as any);

      const alertWhere = vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
          }),
        } as never)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
          }),
        } as never)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: alertWhere,
            leftJoin: vi.fn().mockReturnValue({ where: alertWhere }),
          }),
        } as never);

      const res = await app.request('/search?q=site-b-alert');

      expect(res.status).toBe(200);
      expect(inArray).toHaveBeenCalledWith('devices.siteId', ['site-abc']);
      expect(vi.mocked(inArray).mock.calls.filter(([column]) => String(column) === 'devices.siteId')).toHaveLength(2);
    });

    it('returns empty device results when site-restricted caller has empty allowedSiteIds (fail-closed)', async () => {
      // Override getUserPermissions to simulate a site-restricted caller with no in-scope sites.
      vi.mocked(getUserPermissions).mockResolvedValueOnce({
        permissions: [
          { resource: 'devices', action: 'read' },
          { resource: 'scripts', action: 'read' },
          { resource: 'alerts', action: 'read' },
          { resource: 'users', action: 'read' },
        ],
        allowedSiteIds: [],
        partnerId: null,
        orgId: 'org-1',
        roleId: 'role-1',
        scope: 'organization',
      } as any);

      // scripts and alerts return empty; device query must include sql`false` site condition
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
            })
          })
        } as never)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
            })
          })
        } as never)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
              })
            })
          })
        } as never);

      const res = await app.request('/search?q=host');
      expect(res.status).toBe(200);
      const body = await res.json();
      // No device results — site filter is sql`false` for empty allowedSiteIds
      expect(body.results.filter((r: { type?: string }) => r.type === 'devices')).toHaveLength(0);
    });

    it('narrows the device query with inArray(devices.siteId, allowedSiteIds) for site-restricted callers', async () => {
      vi.mocked(inArray).mockClear();
      // Override getUserPermissions to simulate a site-restricted caller with one allowed site.
      vi.mocked(getUserPermissions).mockResolvedValueOnce({
        permissions: [
          { resource: 'devices', action: 'read' },
          { resource: 'scripts', action: 'read' },
          { resource: 'alerts', action: 'read' },
        ],
        allowedSiteIds: ['site-abc'],
        partnerId: null,
        orgId: 'org-1',
        roleId: 'role-1',
        scope: 'organization',
      } as any);

      const selectSpy = vi.mocked(db.select);
      let capturedDeviceWhere: unknown;
      selectSpy
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation((condition: unknown) => {
              capturedDeviceWhere = condition;
              return { orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) };
            })
          })
        } as never)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) })
          })
        } as never)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) })
            })
          })
        } as never);

      const res = await app.request('/search?q=anything');
      expect(res.status).toBe(200);
      // A non-null where condition was passed (includes the site inArray filter)
      expect(capturedDeviceWhere).toBeDefined();
      // Load-bearing: the device branch MUST narrow on the site column. If the
      // production `inArray(devices.siteId, allowedSiteIds)` line were removed,
      // this assertion fails (inArray would never be called with the site column).
      expect(inArray).toHaveBeenCalledWith('devices.siteId', ['site-abc']);
    });

    it('unrestricted caller (no allowedSiteIds) returns device results normally', async () => {
      // Default mock has no allowedSiteIds — no site restriction.
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([
                { id: 'dev-1', title: 'Workstation', hostname: 'ws-01', status: 'online', lastUser: null }
              ]) })
            })
          })
        } as never)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) })
          })
        } as never)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) })
          })
        } as never);

      const res = await app.request('/search?q=ws');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results.some((r: { type?: string }) => r.type === 'devices')).toBe(true);
    });
  });

  describe('scripts dual-axis visibility', () => {
    // Scripts are org_id XOR partner_id. A strict org condition hides every
    // partner-wide script from global search, so a tech could see a script on
    // /scripts and get zero Cmd+K results for its exact name.
    function stubThreeSelects() {
      const empty = () => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) }),
          }),
        }),
      });
      vi.mocked(db.select)
        .mockReturnValueOnce(empty() as never)
        .mockReturnValueOnce(empty() as never)
        .mockReturnValueOnce(empty() as never);
    }

    it('widens the scripts filter to partner-wide rows for a partner-scoped caller', async () => {
      authState.current = {
        user: { id: 'user-1', email: 'p@example.com', name: 'Partner User' },
        scope: 'partner',
        orgId: null,
        partnerId: 'partner-9',
        accessibleOrgIds: ['org-1'],
        canAccessOrg: () => true,
        orgCondition: (col: unknown) => inArray(col as never, ['org-1'] as never),
      };
      stubThreeSelects();

      const res = await app.request('/search?q=cleanup');

      expect(res.status).toBe(200);
      expect(vi.mocked(isNull)).toHaveBeenCalledWith('scripts.orgId');
      expect(vi.mocked(eq)).toHaveBeenCalledWith('scripts.partnerId', 'partner-9');
    });

    it('does NOT widen for an org-scoped caller, even though it carries a partnerId', async () => {
      // RLS is stricter than the app layer here: an org token never passes
      // breeze_has_partner_access, so widening would ask for rows the database
      // refuses to return and the two layers would disagree.
      authState.current = {
        user: { id: 'user-1', email: 'o@example.com', name: 'Org User' },
        scope: 'organization',
        orgId: 'org-1',
        partnerId: 'partner-9',
        accessibleOrgIds: ['org-1'],
        canAccessOrg: () => true,
        orgCondition: (col: unknown) => inArray(col as never, ['org-1'] as never),
      };
      stubThreeSelects();

      const res = await app.request('/search?q=cleanup');

      expect(res.status).toBe(200);
      expect(vi.mocked(eq)).not.toHaveBeenCalledWith('scripts.partnerId', expect.anything());
    });
  });

  // #9612: Cmd+K sent ?orgId=<selected> but the route ignored it, so a client's
  // search listed other clients' devices; every category was also an
  // unordered LIMIT 5, so the selected org's exact match could be cut.
  describe('selected-org narrowing and ordering (#9612)', () => {
    const ORG_A = '11111111-1111-4111-8111-111111111111';
    const ORG_B = '22222222-2222-4222-8222-222222222222';
    const FOREIGN = '33333333-3333-4333-8333-333333333333';

    type Captured = { where: unknown[]; orderBy: unknown[][] };
    function stubCapturingSelects(): Captured {
      const captured: Captured = { where: [], orderBy: [] };
      const chain = () => {
        const where = vi.fn((condition: unknown) => {
          captured.where.push(condition);
          return {
            orderBy: vi.fn((...args: unknown[]) => {
              captured.orderBy.push(args);
              return { limit: vi.fn().mockResolvedValue([]) };
            }),
          };
        });
        return { from: vi.fn().mockReturnValue({ where, leftJoin: vi.fn().mockReturnValue({ where }) }) };
      };
      vi.mocked(db.select)
        .mockReturnValueOnce(chain() as never)
        .mockReturnValueOnce(chain() as never)
        .mockReturnValueOnce(chain() as never);
      return captured;
    }

    const text = (value: unknown) =>
      JSON.stringify(value, (_k, v) => (typeof v === 'function' ? '[function]' : v));

    function partnerCaller() {
      authState.current = {
        user: { id: 'user-1', email: 'p@example.com', name: 'Partner User' },
        scope: 'partner',
        orgId: null,
        partnerId: 'partner-9',
        accessibleOrgIds: [ORG_A, ORG_B],
        canAccessOrg: (id: string) => id === ORG_A || id === ORG_B,
        orgCondition: (col: unknown) => inArray(col as never, [ORG_A, ORG_B] as never),
      };
    }

    it('narrows every category to the selected org while keeping the access condition', async () => {
      partnerCaller();
      const captured = stubCapturingSelects();

      const res = await app.request(`/search?q=srv-02&orgId=${ORG_A}`);

      expect(res.status).toBe(200);
      expect(captured.where).toHaveLength(3);
      for (const column of ['devices.orgId', 'scripts.orgId', 'alerts.orgId']) {
        expect(vi.mocked(eq)).toHaveBeenCalledWith(column, ORG_A);
      }
      const [deviceWhere, scriptWhere, alertWhere] = captured.where.map(text);
      // Narrowing is an AND on top of the caller's access list, never a replacement.
      for (const where of [deviceWhere, alertWhere]) {
        expect(where).toContain(ORG_A);
        expect(where).toContain(ORG_B); // the inArray access condition is still there
      }
      // Partner-wide scripts stay visible inside a selected org.
      expect(vi.mocked(eq)).toHaveBeenCalledWith('scripts.partnerId', 'partner-9');
      expect(scriptWhere).toContain(ORG_A);
    });

    it.each([
      ['%', '%\\%%'],
      ['50%_a\\b', '%50\\%\\_a\\\\b%'],
    ])('looks for the typed text %s itself, not for a wildcard', async (typed, pattern) => {
      partnerCaller();
      const captured = stubCapturingSelects();

      const res = await app.request(`/search?q=${encodeURIComponent(typed)}`);

      expect(res.status).toBe(200);
      expect(captured.where).toHaveLength(3);
      for (const where of captured.where.map(text)) expect(where).toContain(JSON.stringify(pattern));
    });

    it('does not narrow when no org is selected', async () => {
      partnerCaller();
      stubCapturingSelects();

      const res = await app.request('/search?q=srv-02');

      expect(res.status).toBe(200);
      expect(vi.mocked(eq)).not.toHaveBeenCalledWith('devices.orgId', expect.anything());
    });

    it('rejects an orgId outside the caller access list with 403 and runs no query', async () => {
      partnerCaller();

      const res = await app.request(`/search?q=srv-02&orgId=${FOREIGN}`);

      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('rejects a malformed orgId with 400', async () => {
      partnerCaller();

      const res = await app.request('/search?q=srv-02&orgId=not-a-uuid');

      expect(res.status).toBe(400);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('narrows a system-scope caller and keeps that org partner-wide scripts', async () => {
      authState.current = {
        user: { id: 'user-1', email: 's@example.com', name: 'System User' },
        scope: 'system',
        orgId: null,
        partnerId: null,
        accessibleOrgIds: null,
        canAccessOrg: () => true,
        orgCondition: () => undefined,
      };
      const captured = stubCapturingSelects();

      const res = await app.request(`/search?q=srv-02&orgId=${ORG_A}`);

      expect(res.status).toBe(200);
      expect(vi.mocked(eq)).toHaveBeenCalledWith('devices.orgId', ORG_A);
      expect(vi.mocked(eq)).toHaveBeenCalledWith('alerts.orgId', ORG_A);
      const scriptWhere = text(captured.where[1]);
      expect(scriptWhere).toContain('scripts.partnerId');
      expect(scriptWhere).toContain('organizations.partnerId');
      expect(scriptWhere).toContain(ORG_A);
    });

    it('passes the token scope to the permission resolver so a platform admin is not empty-handed', async () => {
      // #5733 class: getUserPermissions takes its platform-admin branch only
      // when told the scope; without it a system token resolved to null and
      // every Cmd+K category came back empty.
      authState.current = {
        user: { id: 'user-1', email: 's@example.com', name: 'System User' },
        scope: 'system',
        orgId: null,
        partnerId: null,
        accessibleOrgIds: null,
        canAccessOrg: () => true,
        orgCondition: () => undefined,
      };
      stubCapturingSelects();

      const res = await app.request('/search?q=srv-02');

      expect(res.status).toBe(200);
      expect(getUserPermissions).toHaveBeenCalledWith('user-1', expect.objectContaining({ scope: 'system' }));
    });

    it('keeps the site narrowing when an org is selected', async () => {
      partnerCaller();
      vi.mocked(inArray).mockClear();
      vi.mocked(getUserPermissions).mockResolvedValueOnce({
        permissions: [
          { resource: 'devices', action: 'read' },
          { resource: 'scripts', action: 'read' },
          { resource: 'alerts', action: 'read' },
        ],
        allowedSiteIds: ['site-abc'],
        partnerId: 'partner-9',
        orgId: null,
        roleId: 'role-1',
        scope: 'partner',
      } as any);
      const captured = stubCapturingSelects();

      const res = await app.request(`/search?q=srv-02&orgId=${ORG_A}`);

      expect(res.status).toBe(200);
      expect(inArray).toHaveBeenCalledWith('devices.siteId', ['site-abc']);
      expect(text(captured.where[0])).toContain('site-abc');
      expect(text(captured.where[0])).toContain(ORG_A);
    });

    it('orders every category before limiting: relevance then name for devices and scripts, recency for alerts', async () => {
      const captured = stubCapturingSelects();

      const res = await app.request('/search?q=srv-02');

      expect(res.status).toBe(200);
      expect(captured.orderBy).toHaveLength(3);
      const [deviceOrder, scriptOrder, alertOrder] = captured.orderBy.map(text);
      // Exact match ranks above prefix above substring.
      expect(deviceOrder).toMatch(/CASE WHEN/);
      expect(deviceOrder).toContain('devices.hostname');
      expect(deviceOrder).toContain('devices.displayName');
      expect(deviceOrder).toContain('srv-02');
      expect(deviceOrder).toContain('devices.id'); // stable tiebreak
      expect(scriptOrder).toContain('scripts.name');
      expect(scriptOrder).toContain('scripts.id');
      expect(alertOrder).toContain('alerts.triggeredAt');
      expect(alertOrder).toContain('desc');
    });
  });

  // #11803: the palette searches every accessible customer; the header's
  // customer is only a ranking hint, and each result names its customer.
  describe('preferOrgId ranking and customer labels (#11803)', () => {
    const ORG_A = '11111111-1111-4111-8111-111111111111';
    const ORG_B = '22222222-2222-4222-8222-222222222222';
    const FOREIGN = '33333333-3333-4333-8333-333333333333';

    const text = (value: unknown) =>
      JSON.stringify(value, (_k, v) => (typeof v === 'function' ? '[function]' : v));

    function partnerCaller() {
      authState.current = {
        user: { id: 'user-1', email: 'p@example.com', name: 'Partner User' },
        scope: 'partner',
        orgId: null,
        partnerId: 'partner-9',
        accessibleOrgIds: [ORG_A, ORG_B],
        canAccessOrg: (id: string) => id === ORG_A || id === ORG_B,
        orgCondition: (col: unknown) => inArray(col as never, [ORG_A, ORG_B] as never),
      };
    }

    type Captured = { where: unknown[]; orderBy: unknown[][] };
    function stubCategorySelects(rows: unknown[][] = [[], [], []]): Captured {
      const captured: Captured = { where: [], orderBy: [] };
      for (const result of rows) {
        const where = vi.fn((condition: unknown) => {
          captured.where.push(condition);
          return {
            orderBy: vi.fn((...args: unknown[]) => {
              captured.orderBy.push(args);
              return { limit: vi.fn().mockResolvedValue(result) };
            }),
          };
        });
        vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where, leftJoin: vi.fn().mockReturnValue({ where }) }) } as never);
      }
      return captured;
    }

    it('refuses a preferOrgId outside the caller access with 403 and runs no query', async () => {
      partnerCaller();

      const res = await app.request(`/search?q=srv-02&preferOrgId=${FOREIGN}`);

      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('rejects a malformed preferOrgId with 400', async () => {
      partnerCaller();

      const res = await app.request('/search?q=srv-02&preferOrgId=not-a-uuid');

      expect(res.status).toBe(400);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('ranks the preferred org first in every category without filtering to it', async () => {
      partnerCaller();
      const captured = stubCategorySelects();

      const res = await app.request(`/search?q=srv-02&preferOrgId=${ORG_B}`);

      expect(res.status).toBe(200);
      expect(captured.orderBy).toHaveLength(3);
      for (const [column, order] of [['devices.orgId', captured.orderBy[0]], ['scripts.orgId', captured.orderBy[1]], ['alerts.orgId', captured.orderBy[2]]] as const) {
        const leading = text(order![0]);
        expect(leading).toMatch(/CASE WHEN/);
        expect(leading).toContain(column);
        expect(leading).toContain(ORG_B);
      }
      // A partner-wide script counts as the preferred org's own.
      expect(text(captured.orderBy[1]![0])).toContain('organizations.partnerId');
      // A hint, not a filter: each where clause is exactly what it is with no
      // preference (the access list), never a pin on the preferred org.
      const hintedWhere = captured.where.map(text);
      vi.mocked(db.select).mockReset();
      const baseline = stubCategorySelects();
      await app.request('/search?q=srv-02');
      expect(hintedWhere).toEqual(baseline.where.map(text));
    });

    it('adds no ranking term when there is no preference', async () => {
      partnerCaller();
      const captured = stubCategorySelects();

      await app.request('/search?q=srv-02');

      expect(text(captured.orderBy[0]![0])).not.toContain('devices.orgId');
    });

    it('labels each result with its customer from one name lookup, partner-wide scripts with none', async () => {
      partnerCaller();
      stubCategorySelects([
        [{ id: 'dev-1', orgId: ORG_A, title: 'srv-02', hostname: 'srv-02', status: 'online', lastUser: null }],
        [{ id: 'script-1', orgId: null, title: 'srv-02 cleanup', description: null }],
        [{ id: 'alert-1', orgId: ORG_B, title: 'srv-02 down', message: 'x', severity: 'high' }],
      ]);
      const orgWhere = vi.fn().mockResolvedValue([
        { id: ORG_A, name: 'Acme' },
        { id: ORG_B, name: 'Vega Corp' },
      ]);
      vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: orgWhere }) } as never);

      const res = await app.request('/search?q=srv-02');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toEqual([
        expect.objectContaining({ id: 'dev-1', orgId: ORG_A, orgName: 'Acme' }),
        expect.objectContaining({ id: 'script-1', orgId: null, orgName: null }),
        expect.objectContaining({ id: 'alert-1', orgId: ORG_B, orgName: 'Vega Corp' }),
      ]);
      expect(db.select).toHaveBeenCalledTimes(4);
      expect(inArray).toHaveBeenCalledWith('organizations.id', [ORG_A, ORG_B]);
    });

    it('skips the name lookup when nothing matched', async () => {
      partnerCaller();
      stubCategorySelects();

      await app.request('/search?q=srv-02');

      expect(db.select).toHaveBeenCalledTimes(3);
    });
  });

  // #14526: a site is a search result, labelled with its customer, for a
  // caller who may read sites; the site allowlist is the app-layer gate.
  describe('sites as results (#14526)', () => {
    const ORG_A = '11111111-1111-4111-8111-111111111111';
    const ORG_B = '22222222-2222-4222-8222-222222222222';

    const text = (value: unknown) =>
      JSON.stringify(value, (_k, v) => (typeof v === 'function' ? '[function]' : v));

    // An unconsumed mockReturnValueOnce from one test would answer the next
    // test's first query; start each with an empty queue.
    beforeEach(() => {
      vi.mocked(db.select).mockReset();
    });

    function partnerCaller() {
      authState.current = {
        user: { id: 'user-1', email: 'p@example.com', name: 'Partner User' },
        scope: 'partner',
        orgId: null,
        partnerId: 'partner-9',
        accessibleOrgIds: [ORG_A, ORG_B],
        canAccessOrg: (id: string) => id === ORG_A || id === ORG_B,
        orgCondition: (col: unknown) => inArray(col as never, [ORG_A, ORG_B] as never),
      };
    }

    function permsWith(extra: { allowedSiteIds?: string[]; sites?: boolean } = {}) {
      const { sites = true, allowedSiteIds } = extra;
      vi.mocked(getUserPermissions).mockResolvedValueOnce({
        permissions: [
          { resource: 'devices', action: 'read' },
          { resource: 'scripts', action: 'read' },
          { resource: 'alerts', action: 'read' },
          ...(sites ? [{ resource: 'sites', action: 'read' }] : []),
        ],
        partnerId: 'partner-9',
        orgId: null,
        roleId: 'role-1',
        scope: 'partner',
        ...(allowedSiteIds ? { allowedSiteIds } : {}),
      } as never);
    }

    type Captured = { where: unknown[]; orderBy: unknown[][]; from: unknown[] };
    function stubSelects(rows: unknown[][]): Captured {
      const captured: Captured = { where: [], orderBy: [], from: [] };
      for (const result of rows) {
        const where = vi.fn((condition: unknown) => {
          captured.where.push(condition);
          return {
            orderBy: vi.fn((...args: unknown[]) => {
              captured.orderBy.push(args);
              return { limit: vi.fn().mockResolvedValue(result) };
            }),
          };
        });
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn((table: unknown) => {
            captured.from.push(table);
            return { where, leftJoin: vi.fn().mockReturnValue({ where }) };
          }),
        } as never);
      }
      return captured;
    }

    function stubOrgNames(rows: Array<{ id: string; name: string }>) {
      vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }) } as never);
    }

    const siteSelectIndex = (captured: Captured) => captured.from.findIndex((t) => text(t).includes('sites.id'));

    it('returns matching sites with orgName', async () => {
      partnerCaller();
      permsWith();
      // devices, sites, scripts, alerts — in that order.
      const captured = stubSelects([[], [{ id: 'site-1', orgId: ORG_B, title: 'Main Office' }], [], []]);
      stubOrgNames([{ id: ORG_B, name: 'Vega Corp' }]);

      const res = await app.request(`/search?q=main&preferOrgId=${ORG_B}`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toEqual([
        {
          type: 'sites',
          id: 'site-1',
          title: 'Main Office',
          orgId: ORG_B,
          orgName: 'Vega Corp',
          href: '/sites/site-1',
        },
      ]);
      const index = siteSelectIndex(captured);
      expect(index).toBe(1);
      const where = text(captured.where[index]);
      // The caller's organization condition, as every other category.
      expect(where).toContain('sites.orgId');
      expect(where).toContain(ORG_A);
      // Hidden organizations' sites (Quick Support, the holding org) stay out.
      expect(where).toContain('NOT EXISTS');
      expect(where).toContain('sites.name');
      // The header's organization ranks first, as devices do.
      const leading = text(captured.orderBy[index]![0]);
      expect(leading).toMatch(/CASE WHEN/);
      expect(leading).toContain('sites.orgId');
      expect(leading).toContain(ORG_B);
    });

    it('narrows to the selected organization when "This customer only" is on', async () => {
      partnerCaller();
      permsWith();
      const captured = stubSelects([[], [], [], []]);

      await app.request(`/search?q=main&orgId=${ORG_A}`);

      expect(eq).toHaveBeenCalledWith('sites.orgId', ORG_A);
      expect(siteSelectIndex(captured)).toBe(1);
    });

    it('a restricted user gets only allowed sites', async () => {
      partnerCaller();
      permsWith({ allowedSiteIds: ['site-abc'] });
      const captured = stubSelects([[], [{ id: 'site-abc', orgId: ORG_A, title: 'Main Office' }], [], []]);
      stubOrgNames([{ id: ORG_A, name: 'Acme' }]);

      const res = await app.request('/search?q=main');

      expect(res.status).toBe(200);
      expect(inArray).toHaveBeenCalledWith('sites.id', ['site-abc']);
      const index = siteSelectIndex(captured);
      expect(text(captured.where[index])).toContain('site-abc');
      const body = await res.json();
      expect(body.results.filter((r: { type: string }) => r.type === 'sites').map((r: { id: string }) => r.id)).toEqual(['site-abc']);
    });

    it('an empty allowlist returns no sites', async () => {
      partnerCaller();
      permsWith({ allowedSiteIds: [] });
      const captured = stubSelects([[], [], []]);

      const res = await app.request('/search?q=main');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results.filter((r: { type: string }) => r.type === 'sites')).toEqual([]);
      // No site query runs at all: the empty allowlist is decided before SQL.
      expect(siteSelectIndex(captured)).toBe(-1);
      expect(db.select).toHaveBeenCalledTimes(3);
    });

    it('a caller without sites:read gets no site results and no error', async () => {
      partnerCaller();
      permsWith({ sites: false });
      const captured = stubSelects([[], [], []]);

      const res = await app.request('/search?q=main');

      expect(res.status).toBe(200);
      expect(siteSelectIndex(captured)).toBe(-1);
      expect(db.select).toHaveBeenCalledTimes(3);
    });
  });
  // #14527: organizations are results for callers who can open the
  // organization record: partner or system scope with organizations:read.
  describe('organizations as results (#14527)', () => {
    const ORG_A = '11111111-1111-4111-8111-111111111111';
    const ORG_B = '22222222-2222-4222-8222-222222222222';

    const text = (value: unknown) =>
      JSON.stringify(value, (_k, v) => (typeof v === 'function' ? '[function]' : v));

    beforeEach(() => {
      vi.mocked(db.select).mockReset();
    });

    function partnerCaller(orgIds: string[] = [ORG_A, ORG_B]) {
      authState.current = {
        user: { id: 'user-1', email: 'p@example.com', name: 'Partner User' },
        scope: 'partner',
        orgId: null,
        partnerId: 'partner-9',
        accessibleOrgIds: orgIds,
        canAccessOrg: (id: string) => orgIds.includes(id),
        orgCondition: (col: unknown) => inArray(col as never, orgIds as never),
      };
    }

    function systemCaller() {
      authState.current = {
        user: { id: 'user-1', email: 's@example.com', name: 'System User' },
        scope: 'system',
        orgId: null,
        partnerId: null,
        accessibleOrgIds: null,
        canAccessOrg: () => true,
        orgCondition: () => undefined,
      };
    }

    function orgCaller() {
      authState.current = {
        user: { id: 'user-1', email: 'o@example.com', name: 'Org User' },
        scope: 'organization',
        orgId: ORG_A,
        partnerId: 'partner-9',
        accessibleOrgIds: [ORG_A],
        canAccessOrg: (id: string) => id === ORG_A,
        orgCondition: (col: unknown) => eq(col as never, ORG_A as never),
      };
    }

    function permsWith(extra: { organizations?: boolean; categories?: boolean; scope?: string } = {}) {
      const { organizations = true, categories = true, scope = 'partner' } = extra;
      vi.mocked(getUserPermissions).mockResolvedValueOnce({
        permissions: [
          ...(categories
            ? [
                { resource: 'devices', action: 'read' },
                { resource: 'sites', action: 'read' },
                { resource: 'scripts', action: 'read' },
                { resource: 'alerts', action: 'read' },
              ]
            : []),
          ...(organizations ? [{ resource: 'organizations', action: 'read' }] : []),
        ],
        partnerId: scope === 'system' ? null : 'partner-9',
        orgId: scope === 'organization' ? ORG_A : null,
        roleId: 'role-1',
        scope,
      } as never);
    }

    type Captured = { where: unknown[]; orderBy: unknown[][]; from: unknown[]; limit: unknown[] };
    function stubSelects(rows: unknown[][]): Captured {
      const captured: Captured = { where: [], orderBy: [], from: [], limit: [] };
      for (const result of rows) {
        const where = vi.fn((condition: unknown) => {
          captured.where.push(condition);
          return {
            orderBy: vi.fn((...args: unknown[]) => {
              captured.orderBy.push(args);
              return {
                limit: vi.fn((n: unknown) => {
                  captured.limit.push(n);
                  return Promise.resolve(result);
                }),
              };
            }),
          };
        });
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn((table: unknown) => {
            captured.from.push(table);
            return { where, leftJoin: vi.fn().mockReturnValue({ where }) };
          }),
        } as never);
      }
      return captured;
    }

    function stubOrgNames(rows: Array<{ id: string; name: string }>) {
      vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }) } as never);
    }

    // The organization query is the only one that selects FROM organizations
    // with a `title` column (the label lookup has no ORDER BY / LIMIT).
    const orgSelectIndex = (captured: Captured) =>
      captured.from.findIndex((t) => text(t).includes('organizations.id'));

    it('partner scope gets organizations, linking to the record', async () => {
      partnerCaller();
      permsWith();
      // devices, sites, scripts, alerts, organizations — in that order.
      const captured = stubSelects([[], [], [], [], [{ id: ORG_B, title: 'Vega Corp' }]]);

      const res = await app.request(`/search?q=vega&preferOrgId=${ORG_B}`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toEqual([
        { type: 'organizations', id: ORG_B, title: 'Vega Corp', href: `/organizations/${ORG_B}` },
      ]);
      const index = orgSelectIndex(captured);
      expect(index).toBe(4);
      const where = text(captured.where[index]);
      // The caller's organization condition, as every other category.
      expect(inArray).toHaveBeenCalledWith('organizations.id', [ORG_A, ORG_B]);
      expect(where).toContain(ORG_A);
      // Hidden organizations (Quick Support, the holding org) and deleted ones stay out.
      expect(where).toContain('organizations.type');
      expect(where).toContain('quick_support');
      expect(isNull).toHaveBeenCalledWith('organizations.deletedAt');
      expect(where).toContain('organizations.name');
      // The header's organization ranks first, then relevance and name.
      const leading = text(captured.orderBy[index]![0]);
      expect(leading).toMatch(/CASE WHEN/);
      expect(leading).toContain('organizations.id');
      expect(leading).toContain(ORG_B);
      expect(text(captured.orderBy[index])).toContain('vega');
    });

    it('system scope gets organizations, still without hidden or deleted ones', async () => {
      systemCaller();
      permsWith({ scope: 'system' });
      const captured = stubSelects([[], [], [], [], [{ id: ORG_A, title: 'Acme' }]]);

      const res = await app.request('/search?q=acme');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toEqual([{ type: 'organizations', id: ORG_A, title: 'Acme', href: `/organizations/${ORG_A}` }]);
      const where = text(captured.where[orgSelectIndex(captured)]);
      expect(where).toContain('quick_support');
      expect(isNull).toHaveBeenCalledWith('organizations.deletedAt');
    });

    it('organization scope gets none and no error: the record refuses that scope', async () => {
      orgCaller();
      permsWith({ scope: 'organization' });
      const captured = stubSelects([[], [], [], []]);

      const res = await app.request('/search?q=acme');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results.filter((r: { type: string }) => r.type === 'organizations')).toEqual([]);
      // No organization query runs at all.
      expect(orgSelectIndex(captured)).toBe(-1);
      expect(db.select).toHaveBeenCalledTimes(4);
    });

    it('a partner user with restricted organization access sees only those', async () => {
      partnerCaller([ORG_A]);
      permsWith();
      const captured = stubSelects([[], [], [], [], [{ id: ORG_A, title: 'Acme' }]]);

      const res = await app.request('/search?q=a');

      expect(res.status).toBe(200);
      expect(inArray).toHaveBeenCalledWith('organizations.id', [ORG_A]);
      const where = text(captured.where[orgSelectIndex(captured)]);
      expect(where).toContain(ORG_A);
      expect(where).not.toContain(ORG_B);
    });

    it('narrows to the selected organization when "This customer only" is on', async () => {
      partnerCaller();
      permsWith();
      stubSelects([[], [], [], [], []]);

      await app.request(`/search?q=acme&orgId=${ORG_A}`);

      expect(eq).toHaveBeenCalledWith('organizations.id', ORG_A);
    });

    it('a caller without organizations:read gets no organization results and no error', async () => {
      partnerCaller();
      permsWith({ organizations: false });
      const captured = stubSelects([[], [], [], []]);

      const res = await app.request('/search?q=acme');

      expect(res.status).toBe(200);
      expect(orgSelectIndex(captured)).toBe(-1);
      expect(db.select).toHaveBeenCalledTimes(4);
    });

    it('the default request keeps five of each existing category and adds organizations beside them', async () => {
      partnerCaller();
      permsWith();
      const five = (type: string) =>
        Array.from({ length: 5 }, (_, i) => ({ id: `${type}-${i}`, orgId: ORG_A, title: `${type} ${i}` }));
      const captured = stubSelects([
        five('device'),
        five('site'),
        five('script'),
        five('alert'),
        five('org').map(({ id, title }) => ({ id, title })),
      ]);
      stubOrgNames([{ id: ORG_A, name: 'Acme' }]);

      const res = await app.request('/search?q=x');

      expect(res.status).toBe(200);
      // Every category, organizations included, gives ceil(20 / 4) = 5 and reads one more to know whether there is one.
      expect(captured.limit).toEqual([6, 6, 6, 6, 6]);
      const body = await res.json();
      // Exactly five of each: nothing was left out, and the answer has no new field.
      expect(Object.keys(body)).toEqual(['results']);
      const count = (type: string) => body.results.filter((r: { type: string }) => r.type === type).length;
      expect(count('devices')).toBe(5);
      expect(count('sites')).toBe(5);
      expect(count('scripts')).toBe(5);
      expect(count('alerts')).toBe(5);
      expect(count('organizations')).toBe(5);
    });

    it('an explicit limit still caps the existing categories as before; organizations keep their own share', async () => {
      partnerCaller();
      permsWith();
      const rows = (type: string, n: number) =>
        Array.from({ length: n }, (_, i) => ({ id: `${type}-${i}`, orgId: ORG_A, title: `${type} ${i}` }));
      const captured = stubSelects([
        rows('device', 3),
        rows('site', 3),
        rows('script', 3),
        rows('alert', 3),
        rows('org', 3).map(({ id, title }) => ({ id, title })),
      ]);
      stubOrgNames([{ id: ORG_A, name: 'Acme' }]);

      const res = await app.request('/search?q=x&limit=10');

      expect(res.status).toBe(200);
      expect(captured.limit).toEqual([4, 4, 4, 4, 4]);
      const body = await res.json();
      const types = body.results.map((r: { type: string }) => r.type);
      // The four record categories: 12 rows cut to 10, as before (alerts lose two).
      expect(types.filter((t: string) => t !== 'organizations')).toHaveLength(10);
      expect(types.filter((t: string) => t === 'alerts')).toHaveLength(1);
      expect(types.filter((t: string) => t === 'organizations')).toHaveLength(3);
      // Two alerts that were read are not in the answer, and it says so.
      expect(body.more).toEqual(['alerts']);
    });

    it('names each kind of which there is more than it gives, and never gives the row it read for that', async () => {
      partnerCaller();
      permsWith();
      const rows = (type: string, n: number) =>
        Array.from({ length: n }, (_, i) => ({ id: `${type}-${i}`, orgId: ORG_A, title: `${type} ${i}` }));
      stubSelects([
        rows('device', 6),
        rows('site', 5),
        rows('script', 6),
        rows('alert', 0),
        rows('org', 6).map(({ id, title }) => ({ id, title })),
      ]);
      stubOrgNames([{ id: ORG_A, name: 'Acme' }]);

      const body = await (await app.request('/search?q=x')).json();

      expect(body.more).toEqual(['devices', 'scripts', 'organizations']);
      const ids = body.results.map((r: { id: string }) => r.id);
      expect(ids).toHaveLength(20);
      expect(ids.filter((id: string) => id.endsWith('-5'))).toEqual([]);
    });
  });

  describe('tickets as results (#12752)', () => {
    const ORG_A = '11111111-1111-4111-8111-111111111111';
    const ORG_B = '22222222-2222-4222-8222-222222222222';
    const PARTNER = '99999999-9999-4999-8999-999999999999';

    const text = (value: unknown) =>
      JSON.stringify(value, (_k, v) => (typeof v === 'function' ? '[function]' : v));

    beforeEach(() => {
      vi.mocked(db.select).mockReset();
    });

    function caller(overrides: Record<string, unknown> = {}) {
      authState.current = {
        user: { id: 'user-1', email: 'p@example.com', name: 'Partner User' },
        scope: 'partner',
        orgId: null,
        partnerId: PARTNER,
        accessibleOrgIds: [ORG_A, ORG_B],
        canAccessOrg: (id: string) => id === ORG_A || id === ORG_B,
        orgCondition: (col: unknown) => inArray(col as never, [ORG_A, ORG_B] as never),
        ...overrides,
      };
    }

    // Only tickets:read by default, so the ticket query is the only category.
    function permsWith(...resources: string[]) {
      vi.mocked(getUserPermissions).mockResolvedValueOnce({
        permissions: resources.map((resource) => ({ resource, action: 'read' })),
        partnerId: PARTNER,
        orgId: null,
        roleId: 'role-1',
        scope: 'partner',
      } as never);
    }

    type Captured = { where: unknown[]; orderBy: unknown[][]; from: unknown[]; limit: unknown[] };
    function stubSelects(rows: unknown[][]): Captured {
      const captured: Captured = { where: [], orderBy: [], from: [], limit: [] };
      for (const result of rows) {
        const where = vi.fn((condition: unknown) => {
          captured.where.push(condition);
          return {
            orderBy: vi.fn((...args: unknown[]) => {
              captured.orderBy.push(args);
              return {
                limit: vi.fn((n: unknown) => {
                  captured.limit.push(n);
                  return Promise.resolve(result);
                }),
              };
            }),
          };
        });
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn((table: unknown) => {
            captured.from.push(table);
            return { where, leftJoin: vi.fn().mockReturnValue({ where }) };
          }),
        } as never);
      }
      return captured;
    }

    function stubOrgNames(rows: Array<{ id: string; name: string }>) {
      vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }) } as never);
    }

    const ticket = (n: number, extra: Record<string, unknown> = {}) => ({
      id: `ticket-${n}`,
      orgId: ORG_A,
      internalNumber: `T-2026-000${n}`,
      ticketNumber: `CODE00000${n}`,
      subject: `Printer ${n}`,
      status: 'on_hold',
      statusName: null,
      ...extra,
    });

    it('returns number and subject, status, organization label and the link to the ticket', async () => {
      caller();
      permsWith('tickets');
      stubSelects([[
        ticket(1, { statusName: 'Waiting on vendor' }),
        ticket(2),
        // A ticket with no Breeze number falls back to the older code.
        ticket(3, { internalNumber: null }),
      ]]);
      stubOrgNames([{ id: ORG_A, name: 'Acme' }]);

      const res = await app.request('/search?q=printer');

      expect(res.status).toBe(200);
      const row = { type: 'tickets', orgId: ORG_A, orgName: 'Acme' };
      expect((await res.json()).results).toEqual([
        { ...row, id: 'ticket-1', title: 'T-2026-0001 · Printer 1', description: 'Waiting on vendor', href: '/tickets/ticket-1' },
        { ...row, id: 'ticket-2', title: 'T-2026-0002 · Printer 2', description: 'on_hold', href: '/tickets/ticket-2' },
        { ...row, id: 'ticket-3', title: 'CODE000003 · Printer 3', description: 'on_hold', href: '/tickets/ticket-3' },
      ]);
    });

    it('without tickets:read runs no ticket query and answers 200', async () => {
      caller();
      permsWith('devices');
      const captured = stubSelects([[]]);

      const res = await app.request('/search?q=printer');

      expect(res.status).toBe(200);
      expect((await res.json()).results).toEqual([]);
      expect(db.select).toHaveBeenCalledTimes(1);
      expect(text(captured.from)).not.toContain('tickets.id');
    });

    it('reaches what the ticket list reaches by default: tenant, not deleted, not merged', async () => {
      caller();
      permsWith('tickets');
      const captured = stubSelects([[]]);

      await app.request('/search?q=printer');

      expect(eq).toHaveBeenCalledWith('tickets.partnerId', PARTNER);
      expect(inArray).toHaveBeenCalledWith('tickets.orgId', [ORG_A, ORG_B]);
      expect(inArray).toHaveBeenCalledWith('ticketExternalRefs.orgId', [ORG_A, ORG_B]);
      expect(isNull).toHaveBeenCalledWith('tickets.deletedAt');
      expect(isNull).toHaveBeenCalledWith('tickets.mergedIntoTicketId');
      const where = text(captured.where[0]);
      for (const part of [PARTNER, 'tickets.deletedAt', 'tickets.mergedIntoTicketId', 'tickets.subject', 'tickets.internalNumber', 'tickets.ticketNumber']) {
        expect(where).toContain(part);
      }
    });

    it('applies the site rule of a site-limited caller, an empty list included', async () => {
      caller({ scope: 'organization', orgId: ORG_A, accessibleOrgIds: [ORG_A], allowedSiteIds: [] });
      permsWith('tickets');
      const captured = stubSelects([[]]);

      await app.request('/search?q=printer');

      expect(isNull).toHaveBeenCalledWith('tickets.deviceId');
      expect(text(captured.where[0])).toContain('tickets.deviceId');
    });

    it('narrows the tickets and the source-number lookup to orgId', async () => {
      caller();
      permsWith('tickets');
      const captured = stubSelects([[]]);

      await app.request(`/search?q=printer&orgId=${ORG_A}`);

      const narrowing = vi.mocked(eq).mock.calls.findIndex(([col, value]) => String(col) === 'tickets.orgId' && value === ORG_A);
      expect(narrowing).toBeGreaterThanOrEqual(0);
      expect(text(captured.where[0])).toContain(text(vi.mocked(eq).mock.results[narrowing]!.value));
      expect(inArray).toHaveBeenCalledWith('ticketExternalRefs.orgId', [ORG_A]);
      expect(text(captured.where[0])).toContain('tickets.partnerId');
    });

    it.each([
      ['organization scope without an organization', { scope: 'organization', orgId: null, accessibleOrgIds: [] }],
      ['partner scope without a partner', { scope: 'partner', partnerId: null }],
    ])('%s gets no tickets and no error', async (_name, overrides) => {
      caller(overrides);
      permsWith('tickets');

      const res = await app.request('/search?q=printer');

      expect(res.status).toBe(200);
      expect((await res.json()).results).toEqual([]);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('orders by preferred organization, relevance, recency, id; only the numbers drop the leading #', async () => {
      caller();
      permsWith('tickets');
      const captured = stubSelects([[]]);

      await app.request(`/search?q=${encodeURIComponent('#T-2026-0001')}&preferOrgId=${ORG_B}`);

      const order = captured.orderBy[0]!;
      expect(order).toHaveLength(4);
      expect(text(order[0])).toContain(ORG_B);
      const rank = text(order[1]);
      expect(rank).toContain('tickets.internalNumber');
      expect(rank).toContain('tickets.ticketNumber');
      expect(rank).toContain('tickets.subject');
      // Exact and prefix on the two numbers, without the #.
      expect(rank.split('"T-2026-0001"')).toHaveLength(5);
      // Exact and prefix on the subject, and the source number, with it.
      expect(rank.split('"#T-2026-0001"')).toHaveLength(4);
      // The whole source number ranks as exact, in the caller's organizations only.
      expect(rank).toContain('ticketExternalRefs.externalNumber');
      expect(rank).toContain('ticketExternalRefs.orgId');
      expect(rank).toContain(ORG_A);
      expect(text(order[2])).toContain('tickets.updatedAt');
      expect(text(order[2])).toContain('desc');
      expect(text(order[3])).toContain('tickets.id');
    });

    it('adds tickets beside the four record categories, at one category share', async () => {
      caller();
      permsWith('devices', 'sites', 'scripts', 'alerts', 'organizations', 'tickets');
      const rows = (type: string) =>
        Array.from({ length: 3 }, (_, i) => ({ id: `${type}-${i}`, orgId: ORG_A, title: `${type} ${i}` }));
      const captured = stubSelects([
        rows('device'), rows('site'), rows('script'), rows('alert'),
        rows('org').map(({ id, title }) => ({ id, title })),
        [ticket(1), ticket(2), ticket(3)],
      ]);
      stubOrgNames([{ id: ORG_A, name: 'Acme' }]);

      const res = await app.request('/search?q=x&limit=10');

      expect(res.status).toBe(200);
      expect(captured.limit).toEqual([4, 4, 4, 4, 4, 4]);
      const types = (await res.json()).results.map((r: { type: string }) => r.type);
      const count = (type: string) => types.filter((t: string) => t === type).length;
      expect(count('tickets')).toBe(3);
      expect(count('organizations')).toBe(3);
      // The four record categories stay cut to `limit`, exactly as before.
      expect(types.length - 6).toBe(10);
      expect(count('alerts')).toBe(1);
    });
  });
});
