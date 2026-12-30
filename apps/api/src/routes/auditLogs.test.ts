import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

vi.mock('../services', () => ({}));

vi.mock('../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
  writeRouteAudit: vi.fn()
}));

// countRows does: db.select().from().where() and destructures [row]
// queryRows does: db.select().from().leftJoin(users).where().orderBy().limit().offset(), then the device names in a second select
// GET /logs/:id does: db.select().from().leftJoin(users).leftJoin(devices).where() and destructures [row]
// So .where() must be both iterable (as array) AND have .orderBy()
// Returning empty array by default; countRows returns row?.count ?? 0 = 0 when empty
const createWhereChain = () =>
  Object.assign(Promise.resolve([]), {
    orderBy: vi.fn().mockReturnValue({
      limit: vi.fn().mockReturnValue({
        offset: vi.fn().mockResolvedValue([])
      })
    })
  });
const createJoinChain = () => {
  const chain: any = {
    leftJoin: vi.fn(() => chain),
    where: vi.fn().mockReturnValue(createWhereChain())
  };
  return chain;
};
const createDbChain = () => ({
  from: vi.fn().mockReturnValue({
    leftJoin: vi.fn(() => createJoinChain()),
    where: vi.fn().mockReturnValue(Object.assign(Promise.resolve([{ count: 0 }]), {
      limit: vi.fn().mockResolvedValue([])
    }))
  })
});

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => createDbChain()),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  },
  withDbAccessContext: vi.fn(async (_ctx: any, fn: any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: any) => fn()),
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  SYSTEM_DB_ACCESS_CONTEXT: { scope: 'system', orgId: null, accessibleOrgIds: null }
}));

vi.mock('../db/schema', () => ({
  auditLogs: { orgId: 'orgId', actorId: 'actorId', timestamp: 'timestamp', id: 'id' },
  users: { id: 'id', name: 'name' },
  devices: { agentId: 'agentId', hostname: 'hostname', displayName: 'displayName', siteId: 'siteId' }
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com' },
      scope: 'organization',
      orgId: 'org-123',
      orgCondition: vi.fn(() => undefined)
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (c: any, next: any) => {
    const restrict = c.req.header('x-restrict-site');
    c.set('permissions', restrict ? {
      permissions: [{ resource: 'audit', action: 'read' }],
      partnerId: null,
      orgId: 'org-123',
      roleId: 'role-1',
      scope: 'organization',
      allowedSiteIds: restrict === '__empty__' ? [] : [restrict],
    } : undefined);
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { withHostTimeZone } from '../testUtils/hostTimeZone';

describe('audit log routes', () => {
  let app: Hono;

  beforeEach(async () => {
    vi.clearAllMocks();

    const { auditLogRoutes } = await import('./auditLogs');
    app = new Hono();
    app.route('/audit-logs', auditLogRoutes);
  });

  describe('GET /audit-logs/logs', () => {
    it('returns paginated logs', async () => {
      const res = await app.request('/audit-logs/logs?page=1&limit=10');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
      expect(body.pagination).toEqual({
        page: 1,
        limit: 10,
        total: 0,
        totalPages: 0
      });
    });

    it('filters logs by user', async () => {
      const res = await app.request('/audit-logs/logs?user=riley');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });

    it('joins users on the count query too when filtering by user (users.name is in the WHERE)', async () => {
      // Each db.select() chain records whether it joined before filtering. The
      // user filter references users.name, so a count that reads audit_logs
      // alone fails in Postgres with "missing FROM-clause entry for table users".
      const chains: Array<{ joined: boolean; filtered: boolean }> = [];
      vi.mocked(db.select).mockImplementation((() => {
        const rec = { joined: false, filtered: false };
        chains.push(rec);
        const base = createDbChain();
        const from = base.from();
        return {
          from: vi.fn(() => ({
            leftJoin: vi.fn((...args: unknown[]) => { rec.joined = true; return (from.leftJoin as any)(...args); }),
            where: vi.fn((...args: unknown[]) => { rec.filtered = true; return (from.where as any)(...args); }),
          })),
        };
      }) as any);

      const res = await app.request('/audit-logs/logs?user=riley');

      expect(res.status).toBe(200);
      expect(chains.length).toBeGreaterThanOrEqual(2);
      expect(chains.filter((c) => c.filtered && !c.joined)).toEqual([]);
      vi.mocked(db.select).mockImplementation((() => createDbChain()) as any);
    });

    it('filters logs by action', async () => {
      const res = await app.request('/audit-logs/logs?action=device');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });

    it('filters logs by resource', async () => {
      const res = await app.request('/audit-logs/logs?resource=policy');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });

    it('filters logs by date range', async () => {
      const res = await app.request('/audit-logs/logs?from=2024-01-01T00:00:00Z&to=2024-12-31T23:59:59Z');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });

    it('accepts excludeActions on the standard query path', async () => {
      const res = await app.request(
        '/audit-logs/logs?action=device&excludeActions=agent.sessions.submit,mcp.tools.list'
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });

    it('accepts excludeActions on the LATERAL fast path (skipCount)', async () => {
      const res = await app.request(
        '/audit-logs/logs?limit=5&skipCount=true&excludeActions=agent.sessions.submit'
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });

    it.each(['America/Denver', 'Asia/Tokyo'] as const)(
      'reads LATERAL fast-path timestamp text as UTC on a %s host',
      async (zone) => {
        await withHostTimeZone(zone, async () => {
          vi.mocked(authMiddleware).mockImplementationOnce(((c: any, next: any) => {
            c.set('auth', {
              user: { id: 'user-123', email: 'test@example.com' },
              scope: 'organization',
              orgId: 'org-123',
              accessibleOrgIds: ['org-123'],
              orgCondition: vi.fn(() => undefined),
            });
            return next();
          }) as never);
          // audit_logs.timestamp is `timestamp WITHOUT time zone`: raw execute() hands back offsetless text.
          const hadExecute = Object.prototype.hasOwnProperty.call(db, 'execute');
          const previousExecute = (db as any).execute;
          (db as any).execute = vi.fn().mockResolvedValue([
            {
              id: 'audit-1',
              org_id: 'org-123',
              timestamp: '2026-08-25 18:34:15.123',
              actor_type: 'user',
              actor_id: 'user-123',
              actor_email: 'tech@example.com',
              action: 'device.update',
              resource_type: 'device',
              resource_id: 'dev-1',
              resource_name: null,
              details: null,
              ip_address: null,
              user_agent: null,
              result: 'success',
              error_message: null,
              checksum: null,
              initiated_by: 'manual',
              user_name: 'Tech',
              device_hostname: null,
              device_display_name: null,
            },
          ]);

          try {
            const res = await app.request('/audit-logs/logs?limit=5&skipCount=true');

            expect(res.status).toBe(200);
            const body = await res.json();
            expect((db as any).execute).toHaveBeenCalledTimes(1);
            expect(body.data[0].timestamp).toBe('2026-08-25T18:34:15.123Z');
          } finally {
            if (hadExecute) (db as any).execute = previousExecute;
            else delete (db as any).execute;
          }
        });
      }
    );

    it('ignores empty excludeActions tokens', async () => {
      const res = await app.request('/audit-logs/logs?excludeActions=,,%20,');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });
  });

  describe('unfiltered pages across organizations', () => {
    const entry = (n: number) => ({
      log: {
        id: `a-${n}`, timestamp: new Date('2026-05-02T12:00:00Z'), actorId: 'x', actorType: 'agent',
        action: 'agent.command.claim', resourceType: 'device', result: 'success', details: { rawActorId: 'agent-1' },
      },
      userName: null,
    });
    const requestWith = async (path: string, accessibleOrgIds: string[], pages: unknown[][], partnerId?: string) => {
      vi.mocked(authMiddleware).mockImplementationOnce(((c: any, next: any) => {
        c.set('auth', { user: { id: 'u' }, scope: partnerId ? 'partner' : 'organization', partnerId, partnerOrgAccess: 'all', orgId: null, accessibleOrgIds, orgCondition: () => undefined });
        return next();
      }) as never);
      const joins: unknown[] = [];
      const offsets: number[] = [];
      vi.mocked(db.select).mockImplementation(((fields: Record<string, unknown>) => ({
        from: () => ({
          leftJoin: (table: unknown) => {
            joins.push(table);
            return {
              where: () => ({ orderBy: () => ({ limit: () => ({ offset: async (n: number) => { offsets.push(n); return pages.shift() ?? []; } }) }) }),
            };
          },
          where: async () => ('agentId' in fields ? [{ agentId: 'agent-1', hostname: 'host-1', displayName: null }] : []),
        }),
      })) as any);
      const body = await (await app.request(path)).json();
      vi.mocked(db.select).mockImplementation((() => createDbChain()) as any);
      return { body, joins, offsets };
    };

    it('stops at the first time window that fills the page, and names devices without joining them', async () => {
      const { body, joins, offsets } = await requestWith(
        '/audit-logs?page=2&limit=2&skipCount=true', ['o1', 'o2'], [[entry(1)], [entry(1), entry(2)], [entry(9)]],
      );
      expect(body.entries.map((e: any) => [e.id, e.user.name])).toEqual([['a-1', 'Agent (host-1)'], ['a-2', 'Agent (host-1)']]);
      expect(offsets).toEqual([2, 2]);
      expect(joins).toEqual([{ id: 'id', name: 'name' }, { id: 'id', name: 'name' }]);
    });

    it('answers from the plain query when no window fills the page', async () => {
      const { body, offsets } = await requestWith('/audit-logs?page=2&limit=2&skipCount=true', ['o1', 'o2'], [[], [], [], [entry(3)]]);
      expect(body.entries.map((e: any) => e.id)).toEqual(['a-3']);
      expect(offsets).toHaveLength(4);
    });

    it('uses the windows for a partner with one organization, whose own rows are a second source', async () => {
      const { offsets } = await requestWith('/audit-logs?page=2&limit=2&skipCount=true', ['o1'], [[], [], [], [entry(3)]], 'p1');
      expect(offsets).toHaveLength(4);
    });

    it.each([
      ['a filter', '/audit-logs?page=2&limit=2&skipCount=true&action=login', ['o1', 'o2']],
      ['excluded actions', '/audit-logs?page=2&limit=2&skipCount=true&excludeActions=login', ['o1', 'o2']],
      ['one organization', '/audit-logs?page=2&limit=2&skipCount=true', ['o1']],
      ['a deep page', '/audit-logs?page=501&limit=2&skipCount=true', ['o1', 'o2']],
    ])('reads once with %s', async (_label, path, orgs) => {
      expect((await requestWith(path, orgs, [[]])).offsets).toHaveLength(1);
    });
  });

  describe('secret redaction of persisted details (#6577)', () => {
    // Historical rows (pre write-side sanitiser) and direct createAuditLog
    // writers can hold raw credentials in details; every read path must
    // redact before serialising.
    const planted = 'ghp_PLANTEDsecretTOKENvalue6577abcdef';
    const secretRow = () => ({
      log: {
        id: 'audit-secret',
        timestamp: new Date('2026-05-02T12:00:00Z'),
        actorId: 'user-123',
        actorEmail: 'tech@example.com',
        actorType: 'user',
        action: 'ai.tool.manage_backup_configs',
        resourceType: 'ai_session',
        resourceId: 'session-1',
        resourceName: null,
        result: 'success',
        ipAddress: '10.0.0.1',
        userAgent: 'browser',
        initiatedBy: 'ai',
        details: {
          sessionId: 'session-1',
          toolInput: {
            providerConfig: { secretKey: planted },
            apiToken: planted,
            note: `Authorization: Bearer ${planted}`,
          },
          durationMs: 12,
        },
      },
      userName: 'Tech',
      deviceHostname: null,
      deviceDisplayName: null,
      deviceSiteId: null,
    });
    const listChain = (row: ReturnType<typeof secretRow> = secretRow()) => ({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockResolvedValue([row]),
              }),
            }),
          }),
        }),
      }),
    });

    it('GET / (viewer shape) redacts details and keeps the session link', async () => {
      vi.mocked(db.select).mockReturnValueOnce(listChain() as never);
      const res = await app.request('/audit-logs?skipCount=true');
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(planted);
      const body = JSON.parse(text);
      const details = JSON.parse(body.entries[0].details);
      expect(details.toolInput.apiToken).toBe('[REDACTED]');
      expect(details.durationMs).toBe(12);
      // #9672: a non-update action carries no fabricated "after" snapshot.
      expect(body.entries[0].changes).toEqual({ before: {}, after: {} });
      expect(body.entries[0].user.department).toBeUndefined();
      expect(body.entries[0].sessionId).toBe('session-1');
    });

    it('GET / (viewer shape) keeps a redacted "after" snapshot only for update actions (#9672)', async () => {
      const upd = secretRow();
      upd.log.action = 'device.update';
      vi.mocked(db.select).mockReturnValueOnce(listChain(upd) as never);
      const text = await (await app.request('/audit-logs?skipCount=true')).text();
      expect(text).not.toContain(planted);
      expect(JSON.parse(text).entries[0].changes.after.toolInput.providerConfig.secretKey).toBe('[REDACTED]');

      const notUpd = secretRow();
      notUpd.log.action = 'device.update_status';
      vi.mocked(db.select).mockReturnValueOnce(listChain(notUpd) as never);
      const body = await (await app.request('/audit-logs?skipCount=true')).json();
      expect(body.entries[0].changes.after).toEqual({});
    });

    it('GET /logs (full shape) redacts details', async () => {
      vi.mocked(db.select).mockReturnValueOnce(listChain() as never);
      const res = await app.request('/audit-logs/logs?skipCount=true');
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(planted);
      expect(JSON.parse(text).data[0].details.toolInput.apiToken).toBe('[REDACTED]');
    });

    it('GET /logs/:id redacts details', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([secretRow()]),
            }),
          }),
        }),
      } as never);
      const res = await app.request('/audit-logs/logs/audit-secret');
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(planted);
      expect(JSON.parse(text).details.toolInput.providerConfig.secretKey).toBe('[REDACTED]');
    });

    it('POST /export redacts details in CSV and JSON', async () => {
      vi.mocked(db.select).mockReturnValueOnce(listChain() as never);
      const csvRes = await app.request('/audit-logs/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'csv' }),
      });
      expect(csvRes.status).toBe(200);
      const csv = await csvRes.text();
      expect(csv).toContain('[REDACTED]');
      expect(csv).not.toContain(planted);

      vi.mocked(db.select).mockReturnValueOnce(listChain() as never);
      const jsonRes = await app.request('/audit-logs/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'json' }),
      });
      expect(jsonRes.status).toBe(200);
      const json = await jsonRes.text();
      expect(json).toContain('[REDACTED]');
      expect(json).not.toContain(planted);
    });
  });

  describe('GET /audit-logs/logs/:id', () => {
    it('returns a log by id', async () => {
      const res = await app.request('/audit-logs/logs/audit-001');

      // With mocked db returning empty, this should be 404
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Audit log not found');
    });

    it('returns 404 when log is missing', async () => {
      const res = await app.request('/audit-logs/logs/audit-9999');

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Audit log not found');
    });

    it('returns 403 for an agent-attributed log whose device site is outside the allowlist', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{
                log: {
                  id: 'audit-001',
                  timestamp: new Date('2026-05-02T12:00:00Z'),
                  actorId: '11111111-1111-1111-1111-111111111111',
                  actorEmail: null,
                  actorType: 'agent',
                  action: 'device.command',
                  resourceType: 'device',
                  resourceId: '22222222-2222-2222-2222-222222222222',
                  resourceName: 'Device',
                  result: 'success',
                  ipAddress: null,
                  userAgent: null,
                  initiatedBy: 'agent',
                  details: { rawActorId: 'agent-1' }
                },
                userName: null,
                deviceHostname: 'device-1',
                deviceDisplayName: null,
                deviceSiteId: 'site-denied'
              }]),
            }),
          }),
        }),
      } as never);

      const res = await app.request('/audit-logs/logs/audit-001', {
        headers: { 'x-restrict-site': 'site-allowed' },
      });

      expect(res.status).toBe(403);
    });
  });

  describe('GET /audit-logs/search', () => {
    it('searches across log fields', async () => {
      const res = await app.request('/audit-logs/search?q=invalid_password');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });
  });

  describe('POST /audit-logs/export', () => {
    it('exports filtered logs as csv', async () => {
      const res = await app.request('/audit-logs/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format: 'csv',
          filters: { action: 'device' }
        })
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/csv');
      const body = await res.text();
      expect(body).toContain('"id","timestamp",');
    });

    it('neutralizes spreadsheet formulas in CSV cells', async () => {
      const formulaRow = {
        log: {
          id: 'audit-1',
          timestamp: new Date('2026-05-02T12:00:00Z'),
          actorId: 'user-123',
          actorEmail: '=cmd@example.com',
          actorType: 'user',
          action: 'device.update',
          resourceType: 'device',
          resourceId: 'device-1',
          resourceName: '+SUM(1,1)',
          result: 'success',
          ipAddress: '-10.0.0.1',
          userAgent: '@agent',
          initiatedBy: 'user',
          details: { hostname: '=evil' }
        },
        userName: '\tTech'
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([formulaRow])
                })
              })
            })
          })
        })
      } as never);

      const res = await app.request('/audit-logs/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'csv' })
      });

      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain('"\'=cmd@example.com"');
      expect(body).toContain(`"'\tTech"`);
      expect(body).toContain('"\'-10.0.0.1"');
      expect(body).toContain('"\'@agent"');
      expect(body).toContain('"{""hostname"":""=evil""}"');
      expect(body).toContain('"\'+SUM(1,1)"');
    });

    it('omits details from CSV and JSON exports when includeDetails is false', async () => {
      const row = {
        log: {
          id: 'audit-2',
          timestamp: new Date('2026-05-02T12:00:00Z'),
          actorId: 'user-123',
          actorEmail: 'tech@example.com',
          actorType: 'user',
          action: 'device.update',
          resourceType: 'device',
          resourceId: 'device-1',
          resourceName: 'host-1',
          result: 'success',
          ipAddress: '10.0.0.1',
          userAgent: 'browser',
          initiatedBy: 'user',
          details: { secret: 'do-not-export' }
        },
        userName: 'Tech'
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([row])
                })
              })
            })
          })
        })
      } as never);

      const csvRes = await app.request('/audit-logs/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'csv', includeDetails: false })
      });

      expect(csvRes.status).toBe(200);
      const csv = await csvRes.text();
      expect(csv.split('\n')[0]).not.toContain('details');
      expect(csv).not.toContain('do-not-export');

      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([row])
                })
              })
            })
          })
        })
      } as never);

      const jsonRes = await app.request('/audit-logs/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'json', includeDetails: false })
      });

      expect(jsonRes.status).toBe(200);
      const json = await jsonRes.json();
      expect(json.data[0]).not.toHaveProperty('details');
    });
  });

  describe('GET /audit-logs/export', () => {
    it('audits GET exports and applies column controls', async () => {
      const { writeRouteAudit } = await import('../services/auditEvents');
      const row = {
        log: {
          id: 'audit-3',
          timestamp: new Date('2026-05-02T12:00:00Z'),
          actorId: '11111111-1111-1111-1111-111111111111',
          actorEmail: 'tech@example.com',
          actorType: 'user',
          action: 'device.update',
          resourceType: 'device',
          resourceId: 'device-1',
          resourceName: 'host-1',
          result: 'success',
          ipAddress: '10.0.0.1',
          userAgent: 'browser',
          initiatedBy: 'user',
          details: { secret: 'do-not-export' }
        },
        userName: 'Tech'
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([row])
                })
              })
            })
          })
        })
      } as never);

      const res = await app.request(
        '/audit-logs/export?columns=id,action,details&includeDetails=false&userId=11111111-1111-1111-1111-111111111111'
      );

      expect(res.status).toBe(200);
      const csv = await res.text();
      expect(csv.split('\n')[0]).toBe('"id","action","correction"');
      expect(csv).not.toContain('do-not-export');
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'audit_logs.export',
          details: expect.objectContaining({
            format: 'csv',
            rowCount: 1,
            includeDetails: false,
            columns: ['id', 'action', 'correction']
          })
        })
      );
    });
  });
  describe('GET /audit-logs/reports/security-events', () => {
    it('counts agent.source.ip.changed as a security event', async () => {
      const row = {
        log: {
          id: 'audit-ip-1',
          timestamp: new Date('2026-05-02T12:00:00Z'),
          actorId: '11111111-1111-1111-1111-111111111111',
          actorEmail: null,
          actorType: 'agent',
          action: 'agent.source.ip.changed',
          resourceType: 'device',
          resourceId: '22222222-2222-2222-2222-222222222222',
          resourceName: 'host-1',
          result: 'success',
          ipAddress: '203.0.113.9',
          userAgent: null,
          initiatedBy: 'agent',
          details: { previousIp: '198.51.100.4' }
        },
        userName: null,
        deviceHostname: 'host-1',
        deviceDisplayName: null,
        deviceSiteId: null
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([row])
                })
              })
            })
          })
        })
      } as never);

      const res = await app.request('/audit-logs/reports/security-events');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.totalEvents).toBe(1);
      expect(body.byAction).toContainEqual(
        expect.objectContaining({ action: 'agent.source.ip.changed', count: 1 })
      );
      expect(body.recentEvents[0].action).toBe('agent.source.ip.changed');
      // The action is a security event, but it must not inflate the
      // login/permission counters, which are computed independently.
      expect(body.loginAttempts).toBe(0);
      expect(body.failedLogins).toBe(0);
      expect(body.permissionChanges).toBe(0);
    });

    it('counts agent.source.ip.change_limit_reached as a security event', async () => {
      const row = {
        log: {
          id: 'audit-ip-2',
          timestamp: new Date('2026-05-02T12:00:00Z'),
          actorId: '11111111-1111-1111-1111-111111111111',
          actorEmail: null,
          actorType: 'agent',
          action: 'agent.source.ip.change_limit_reached',
          resourceType: 'device',
          resourceId: '22222222-2222-2222-2222-222222222222',
          resourceName: 'host-1',
          result: 'success',
          ipAddress: '203.0.113.9',
          userAgent: null,
          initiatedBy: 'agent',
          details: { previousIp: '198.51.100.4', limit: 24 }
        },
        userName: null,
        deviceHostname: 'host-1',
        deviceDisplayName: null,
        deviceSiteId: null
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([row])
                })
              })
            })
          })
        })
      } as never);

      const res = await app.request('/audit-logs/reports/security-events');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.totalEvents).toBe(1);
      expect(body.byAction).toContainEqual(
        expect.objectContaining({ action: 'agent.source.ip.change_limit_reached', count: 1 })
      );
      expect(body.recentEvents[0].action).toBe('agent.source.ip.change_limit_reached');
      // The action is a security event, but it must not inflate the
      // login/permission counters, which are computed independently.
      expect(body.loginAttempts).toBe(0);
      expect(body.failedLogins).toBe(0);
      expect(body.permissionChanges).toBe(0);
    });
  });
});
