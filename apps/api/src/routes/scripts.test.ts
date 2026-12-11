import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { scriptRoutes } from './scripts';

// Valid UUID constants for tests
const SCRIPT_ID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SCRIPT_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ORG_ID_2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const PARTNER_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const OTHER_PARTNER_ID = 'abababab-abab-4bab-8bab-abababababab';
const EXECUTION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

// Mock all services
vi.mock('../services', () => ({}));

const { executeScriptOnDevicesMock, withAuthDbAccessContextMock } = vi.hoisted(() => ({
  executeScriptOnDevicesMock: vi.fn(),
  withAuthDbAccessContextMock: vi.fn((_auth: unknown, fn: () => Promise<unknown>) => fn()),
}));

const { applyAutomationActionTerminalMock } = vi.hoisted(() => ({
  applyAutomationActionTerminalMock: vi.fn().mockResolvedValue(true),
}));

vi.mock('../services/scriptExecution', () => ({
  executeScriptOnDevices: executeScriptOnDevicesMock,
}));

vi.mock('../services/automationActionResults', () => ({
  applyAutomationActionTerminal: (...args: unknown[]) =>
    applyAutomationActionTerminalMock(...(args as [])),
}));

// #3525 W02b — the cancel route is a thin delegation to this service, so the
// route tests assert what it is HANDED and what is done with the outcome; the
// state machine itself is covered by scriptCancellation.request.test.ts.
const { cancelScriptExecutionMock, deliverCancelCommandMock } = vi.hoisted(() => ({
  cancelScriptExecutionMock: vi.fn(),
  deliverCancelCommandMock: vi.fn(),
}));

vi.mock('../services/scriptCancellation', async (importOriginal) => {
  // The clamp and the bound are pure and are the contract the OpenAPI body
  // schema is derived from — keep the real ones so a drift there is caught
  // here rather than only in the service's own suite.
  const actual = await importOriginal<typeof import('../services/scriptCancellation')>();
  return {
    MAX_GRACE_SECONDS: actual.MAX_GRACE_SECONDS,
    clampGraceSeconds: actual.clampGraceSeconds,
    cancelScriptExecution: (...args: unknown[]) => cancelScriptExecutionMock(...(args as [])),
    deliverCancelCommand: (...args: unknown[]) => deliverCancelCommandMock(...(args as [])),
  };
});

// services/scriptVersions.ts is the sole writer of script_versions; the routes
// only have to hand it the right scriptId and provenance, which is what these
// recorded calls assert. The helper's own behaviour (FOR UPDATE, digest,
// version arithmetic) is covered by services/scriptVersions.test.ts.
const scriptVersionsH = vi.hoisted(() => ({
  cuts: [] as Array<{ scriptId: string; provenance: Record<string, unknown> }>,
  nextVersion: 2,
}));

vi.mock('../services/scriptVersions', () => ({
  cutScriptVersion: vi.fn((_tx: unknown, args: { scriptId: string; provenance: Record<string, unknown> }) => {
    scriptVersionsH.cuts.push(args);
    return Promise.resolve({ id: 'version-row', scriptId: args.scriptId, version: scriptVersionsH.nextVersion });
  }),
}));

vi.mock('../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeRouteAudit: vi.fn()
}));

vi.mock('../db', () => {
  const db: any = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([]))
      }))
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => Promise.resolve())
    })),
    // POST /scripts/:id/clone (#4887) runs its insert + tag copy inside
    // db.transaction — the mock `tx` handed to the callback is just `db`
    // itself, so every existing db.select/db.insert mockReturnValueOnce
    // queue works unchanged whether a given call goes through `db` or `tx`.
    transaction: vi.fn((fn: (tx: any) => unknown) => fn(db))
  };
  return {
    db,
    runOutsideDbContext: vi.fn((fn: () => any) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn())
  };
});

vi.mock('../db/schema', () => ({
  scripts: { id: 'scripts.id', updatedAt: 'scripts.updatedAt', orgId: 'scripts.orgId', partnerId: 'scripts.partnerId', name: 'scripts.name', deletedAt: 'scripts.deletedAt' },
  // POST /scripts/:id/clone (#4887) reads/writes tags via scriptBundle's
  // ensureTagIds/linkTags helpers, which key off these two column refs.
  scriptTags: { id: 'stg.id', name: 'stg.name', orgId: 'stg.orgId', partnerId: 'stg.partnerId' },
  scriptToTags: { scriptId: 'stt.scriptId', tagId: 'stt.tagId' },
  // Column sentinels the #5040 projection assertions key off; the rest of this
  // file only needs the object to exist.
  scriptExecutions: { cancelState: 'se.cancelState', outputPurgedAt: 'se.outputPurgedAt' },
  scriptExecutionBatches: {},
  // #9563 — sentinel for the deviceStatus projection on the execution reads.
  devices: { status: 'd.status' },
  deviceCommands: {},
  organizations: { id: 'o.id', partnerId: 'o.partnerId' },
  patchPolicies: {},
  configPolicyComplianceRules: {},
  configPolicyFeatureLinks: {},
  configurationPolicies: {},
  alertRules: {},
  backupConfigs: {},
  securityPolicies: {},
  automationPolicies: {},
  maintenanceWindows: {},
  softwarePolicies: {},
  sensitiveDataPolicies: {},
  peripheralPolicies: {},
  // tenantVariableResolution.ts's scope query (#3409 PR2, via
  // findSecretVariableReferences) joins these two.
  tenantVariables: {
    id: 'tv.id',
    key: 'tv.key',
    value: 'tv.value',
    isSecret: 'tv.isSecret',
    version: 'tv.version',
    orgId: 'tv.orgId',
    partnerId: 'tv.partnerId'
  },
  discoveredAssetTypeEnum: { enumValues: ['workstation', 'server', 'printer', 'unknown'] }
}));

// Spy on `desc` while keeping the real implementation, so the pagination
// tiebreaker test can assert exactly which columns were passed to it without
// changing behavior for the rest of the file's tests.
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return { ...actual, desc: vi.fn(actual.desc) };
});

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      token: {
        sub: 'user-123',
        email: 'test@example.com',
        roleId: 'role-123',
        orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        partnerId: null,
        scope: 'organization',
        type: 'access',
        mfa: true,
      },
      accessibleOrgIds: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
      canAccessOrg: (orgId: string) => orgId === 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (c.req.header('x-site-restricted') === 'true') {
      c.set('permissions', {
        permissions: [{ resource, action }],
        partnerId: null,
        orgId: ORG_ID,
        roleId: 'role-123',
        scope: 'organization',
        allowedSiteIds: ['site-allowed']
      });
    }
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  withAuthDbAccessContext: withAuthDbAccessContextMock,
}));

import { desc } from 'drizzle-orm';
import { db } from '../db';
import { scripts } from '../db/schema';
import { writeRouteAudit } from '../services/auditEvents';

describe('scripts routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    deliverCancelCommandMock.mockResolvedValue(true);
    app = new Hono();
    app.route('/scripts', scriptRoutes);
  });

  it('should list scripts with pagination', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 2 }])
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockResolvedValue([
                  { id: SCRIPT_ID_1, name: 'Script One' },
                  { id: SCRIPT_ID_2, name: 'Script Two' }
                ])
              })
            })
          })
        })
      } as any);

    const res = await app.request('/scripts?limit=10&page=1', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(2);
    expect(body.pagination.total).toBe(2);
  });

  // #3462: apps/web/src/lib/scriptsFetch.ts pages through GET /scripts with
  // LIMIT/OFFSET. `updated_at` defaults to the TRANSACTION timestamp, so a
  // bundle import writes many scripts with a byte-identical value — ordering
  // on that alone leaves row order undefined between two page fetches, and
  // the walk would silently drop a script and duplicate another. The unique
  // `id` tiebreaker is what makes the walk a true enumeration.
  it('appends a unique id tiebreaker to the sort so paging is stable', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 0 }])
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockResolvedValue([])
              })
            })
          })
        })
      } as any);

    const res = await app.request('/scripts?limit=10&page=1', {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    expect(desc).toHaveBeenNthCalledWith(1, scripts.updatedAt);
    expect(desc).toHaveBeenNthCalledWith(2, scripts.id);
  });

  // #9563 — the Script Library's LAST RUN column read `lastRun`, which the list
  // endpoint never returned, so every script showed "Never". The list now
  // projects the newest execution timestamp per script as a correlated
  // subquery in the same SELECT (no N+1, pagination untouched), scoped to the
  // executions the caller could see in GET /scripts/:id/executions.
  describe('GET /scripts lastRunAt (#9563)', () => {
    function mockListSelects(rows: Array<Record<string, unknown>>) {
      const fieldsSeen: Array<Record<string, unknown>> = [];
      vi.mocked(db.select)
        .mockImplementationOnce(((fields: Record<string, unknown>) => {
          fieldsSeen.push(fields);
          return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: rows.length }]) }) };
        }) as any)
        .mockImplementationOnce(((fields: Record<string, unknown>) => {
          fieldsSeen.push(fields);
          return {
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue(rows) })
                })
              })
            })
          };
        }) as any);
      return fieldsSeen;
    }

    function renderLastRunSql(fieldsSeen: Array<Record<string, unknown>>) {
      const listFields = fieldsSeen[1]!;
      expect(listFields).toHaveProperty('lastRunAt');
      return new PgDialect().sqlToQuery(listFields.lastRunAt as any);
    }

    it('returns lastRunAt for each script and null for a script that never ran', async () => {
      const ranAt = new Date('2026-10-20T08:30:00.000Z');
      mockListSelects([
        { id: SCRIPT_ID_1, name: 'Ran twice', lastRunAt: ranAt },
        { id: SCRIPT_ID_2, name: 'Never ran', lastRunAt: null }
      ]);

      const res = await app.request('/scripts?limit=10&page=1', {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].lastRunAt).toBe('2026-10-20T08:30:00.000Z');
      expect(body.data[1].lastRunAt).toBeNull();
    });

    it('defaults lastRunAt to null when a row lacks the field', async () => {
      mockListSelects([{ id: SCRIPT_ID_1, name: 'Legacy row' }]);
      const res = await app.request('/scripts', { method: 'GET', headers: { Authorization: 'Bearer valid-token' } });
      expect(res.status).toBe(200);
      expect((await res.json()).data[0].lastRunAt).toBeNull();
    });

    it('reads the newest script_executions row for the outer script, scoped to the caller org', async () => {
      const fieldsSeen = mockListSelects([]);
      await app.request('/scripts', { method: 'GET', headers: { Authorization: 'Bearer valid-token' } });

      const query = renderLastRunSql(fieldsSeen);
      expect(query.sql).toContain('script_executions');
      expect(query.sql).toMatch(/max\(se\.created_at\)/i);
      expect(query.sql).toContain('se.script_id = "scripts"."id"');
      expect(query.sql).toContain('se.org_id = $1');
      expect(query.params).toEqual([ORG_ID]);
    });

    it('limits lastRunAt to the caller\'s allowed sites when the role is site-restricted', async () => {
      const fieldsSeen = mockListSelects([]);
      await app.request('/scripts', {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-token', 'x-site-restricted': 'true' }
      });

      const query = renderLastRunSql(fieldsSeen);
      expect(query.sql).toMatch(/d\.site_id in \(\$2\)/i);
      expect(query.params).toEqual([ORG_ID, 'site-allowed']);
    });

    it('scopes a partner caller without an org filter to its accessible orgs', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123' }, scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'selected',
          accessibleOrgIds: [ORG_ID, ORG_ID_2],
          canAccessOrg: (id: string) => [ORG_ID, ORG_ID_2].includes(id)
        });
        return next();
      });
      const fieldsSeen = mockListSelects([]);
      await app.request('/scripts', { method: 'GET', headers: { Authorization: 'Bearer valid-token' } });

      const query = renderLastRunSql(fieldsSeen);
      expect(query.sql).toMatch(/se\.org_id in \(\$1, \$2\)/i);
      expect(query.params).toEqual([ORG_ID, ORG_ID_2]);
    });

    it('scopes a partner caller filtering by one org to that org only', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123' }, scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all',
          accessibleOrgIds: [ORG_ID, ORG_ID_2],
          canAccessOrg: (id: string) => [ORG_ID, ORG_ID_2].includes(id)
        });
        return next();
      });
      const fieldsSeen = mockListSelects([]);
      await app.request(`/scripts?orgId=${ORG_ID_2}`, { method: 'GET', headers: { Authorization: 'Bearer valid-token' } });

      const query = renderLastRunSql(fieldsSeen);
      expect(query.sql).toContain('se.org_id = $1');
      expect(query.params).toEqual([ORG_ID_2]);
    });
  });

  describe('GET /scripts partner-wide branch', () => {
    function captureListWhere() {
      const wheres: unknown[] = [];
      vi.mocked(db.select)
        .mockImplementationOnce((() => ({
          from: vi.fn().mockReturnValue({
            where: vi.fn((w: unknown) => { wheres.push(w); return Promise.resolve([{ count: 0 }]); })
          })
        })) as any)
        .mockImplementationOnce((() => ({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue([]) }) })
            })
          })
        })) as any);
      return wheres;
    }
    // An org-owned script records its partner too, so `partner_id = P` alone
    // would match every organization's scripts. The partner branch must be
    // limited to partner-wide scripts (org_id IS NULL).
    // The schema is mocked to plain strings here, so columns render as
    // parameters; inline them to read the predicate.
    const PARTNER_WIDE_ONLY = new RegExp(`scripts\\.orgId is null and scripts\\.partnerId = ${PARTNER_ID}`);
    const BARE_PARTNER = /(?<!is null and )scripts\.partnerId = /;

    async function listWhereSql(authValue: Record<string, unknown>, url: string) {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => { c.set('auth', authValue); return next(); });
      const wheres = captureListWhere();
      const res = await app.request(url, { method: 'GET', headers: { Authorization: 'Bearer valid-token' } });
      expect(res.status).toBe(200);
      const q = new PgDialect().sqlToQuery(wheres[0] as any);
      return q.sql.replace(/\$(\d+)/g, (_m, n) => String(q.params[Number(n) - 1]));
    }

    it('a partner caller without an org filter lists its orgs\' scripts and partner-wide scripts only', async () => {
      const sqlText = await listWhereSql({
        user: { id: 'user-123' }, scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'selected',
        accessibleOrgIds: [ORG_ID], canAccessOrg: (id: string) => id === ORG_ID
      }, '/scripts');
      expect(sqlText).toMatch(PARTNER_WIDE_ONLY);
      expect(sqlText).not.toMatch(BARE_PARTNER);
    });

    it('a partner caller filtering by one org gets that org\'s scripts and partner-wide scripts only', async () => {
      const sqlText = await listWhereSql({
        user: { id: 'user-123' }, scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all',
        accessibleOrgIds: [ORG_ID, ORG_ID_2], canAccessOrg: (id: string) => [ORG_ID, ORG_ID_2].includes(id)
      }, `/scripts?orgId=${ORG_ID_2}`);
      expect(sqlText).toMatch(PARTNER_WIDE_ONLY);
      expect(sqlText).not.toMatch(BARE_PARTNER);
    });

    it('an organization caller gets its own scripts and its partner\'s partner-wide scripts only', async () => {
      const sqlText = await listWhereSql({
        user: { id: 'user-123' }, scope: 'organization', orgId: ORG_ID, partnerId: PARTNER_ID,
        accessibleOrgIds: [ORG_ID], canAccessOrg: (id: string) => id === ORG_ID
      }, '/scripts');
      expect(sqlText).toMatch(PARTNER_WIDE_ONLY);
      expect(sqlText).not.toMatch(BARE_PARTNER);
    });
  });

  it('should get a script by id', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: SCRIPT_ID_1,
            name: 'Script One',
            isSystem: false,
            orgId: ORG_ID
          }])
        })
      })
    } as any);

    const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(SCRIPT_ID_1);
  });

  it('should create a script', async () => {
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{
          id: SCRIPT_ID_1,
          name: 'Install Agent',
          orgId: ORG_ID
        }])
      })
    } as any);

    const res = await app.request('/scripts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        name: 'Install Agent',
        description: 'Installs the agent',
        category: 'setup',
        osTypes: ['linux'],
        language: 'bash',
        content: 'echo hello',
        timeoutSeconds: 300,
        runAs: 'system'
      })
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBe(SCRIPT_ID_1);
  });

  it('should accept timeoutSeconds at the 3600 executor cap on create', async () => {
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{
          id: SCRIPT_ID_1,
          name: 'Long Script',
          orgId: ORG_ID
        }])
      })
    } as any);

    const res = await app.request('/scripts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        name: 'Long Script',
        osTypes: ['linux'],
        language: 'bash',
        content: 'echo hello',
        timeoutSeconds: 3600
      })
    });

    expect(res.status).toBe(201);
  });

  it('should reject timeoutSeconds above 3600 on create (#2398 — agent clamps at 1h)', async () => {
    for (const tooLong of [3601, 7200, 86400]) {
      const res = await app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({
          name: 'Too Long',
          osTypes: ['linux'],
          language: 'bash',
          content: 'echo hello',
          timeoutSeconds: tooLong
        })
      });
      expect(res.status).toBe(400);
    }
  });

  it('should reject timeoutSeconds above 3600 on update (#2398)', async () => {
    const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ timeoutSeconds: 7200 })
    });
    expect(res.status).toBe(400);
  });

  it('should accept timeoutSeconds at the 3600 cap on update', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: SCRIPT_ID_1,
            name: 'Script One',
            content: 'echo hi',
            version: 1,
            isSystem: false,
            orgId: ORG_ID
          }])
        })
      })
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{
            id: SCRIPT_ID_1,
            timeoutSeconds: 3600,
            version: 2
          }])
        })
      })
    } as any);

    const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ timeoutSeconds: 3600 })
    });
    expect(res.status).toBe(200);
  });

  it('should update a script and return updated record', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: SCRIPT_ID_1,
            name: 'Old Script',
            content: 'old',
            version: 1,
            isSystem: false,
            orgId: ORG_ID
          }])
        })
      })
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          // Deliberately carries a STALE version: the response must come from
          // the cut, not from the pre-cut row. Matching the two would let a
          // regression to `row.version` pass unnoticed.
          returning: vi.fn().mockResolvedValue([{
            id: SCRIPT_ID_1,
            name: 'Updated Script',
            version: 1
          }])
        })
      })
    } as any);

    const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        name: 'Updated Script',
        content: 'new'
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.version).toBe(scriptVersionsH.nextVersion);
  });

  // -------------------------------------------------------------------
  // Save-time {{var.<secret>}} rejection (#3409 PR2)
  // -------------------------------------------------------------------
  // The default auth mock is org scope, orgId ORG_ID — findSecretVariableReferences
  // resolves through loadTenantVariableScope([ORG_ID]) / resolveForOrg, which
  // issues db.select({...}).from(organizations).innerJoin(tenantVariables, ...).where(...).
  function mockTenantVariableScopeRows(rows: unknown[]): void {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(rows)
        })
      })
    } as any);
  }

  describe('save-time {{var.<secret>}} rejection', () => {
    it('400s a script whose content references a secret variable (create)', async () => {
      mockTenantVariableScopeRows([
        { id: 'tv-1', key: 's1_token', value: 'shh', isSecret: true, version: 1, ownerOrgId: ORG_ID, forOrgId: ORG_ID }
      ]);

      const res = await app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({
          name: 'Uses secret',
          osTypes: ['linux'],
          language: 'bash',
          content: 'echo {{var.s1_token}}'
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe(
        'Script content references secret variable(s): {{var.s1_token}}. Secret variables cannot be substituted into script content.'
      );
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('accepts a script referencing a non-secret variable (create)', async () => {
      mockTenantVariableScopeRows([
        { id: 'tv-1', key: 'repo_url', value: 'https://dl.example', isSecret: false, version: 1, ownerOrgId: ORG_ID, forOrgId: ORG_ID }
      ]);
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Uses non-secret var', orgId: ORG_ID }])
        })
      } as any);

      const res = await app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({
          name: 'Uses non-secret var',
          osTypes: ['linux'],
          language: 'bash',
          content: 'curl {{var.repo_url}}'
        })
      });

      expect(res.status).toBe(201);
    });

    // The non-obvious half of the rule: a key with no matching row at all
    // (not yet created, or simply never defined) must NOT block — a tech may
    // legitimately write the script before creating the variable, and the
    // dispatch path fails that device loudly per #3409's fail-loud contract.
    it('accepts a script referencing an UNKNOWN variable key — warn-only, not a block (create)', async () => {
      mockTenantVariableScopeRows([]); // no tenant_variables rows at all
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Uses unknown var', orgId: ORG_ID }])
        })
      } as any);

      const res = await app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({
          name: 'Uses unknown var',
          osTypes: ['linux'],
          language: 'bash',
          content: 'echo {{var.not_yet_created}}'
        })
      });

      expect(res.status).toBe(201);
    });

    it('400s an UPDATE whose new content references a secret variable, and never writes it', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'Existing',
              content: 'echo hi',
              version: 1,
              isSystem: false,
              orgId: ORG_ID
            }])
          })
        })
      } as any);
      mockTenantVariableScopeRows([
        { id: 'tv-1', key: 's1_token', value: 'shh', isSecret: true, version: 1, ownerOrgId: ORG_ID, forOrgId: ORG_ID }
      ]);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ content: 'echo {{var.s1_token}}' })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('s1_token');
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------
  // Save-time parameter-binding secret mismatch (#3409 PR4c-2, Task 6)
  // -------------------------------------------------------------------
  // Symmetric to the content check above: a `tenantVariable` binding whose
  // target is a secret, or a `tenantSecret` binding whose target is NOT a
  // secret, is rejected when the definitions are stored — the web warning
  // already promises "the save will be rejected". Unknown keys pass (a
  // partner-wide script resolves per org later).
  describe('save-time parameter-binding secret mismatch', () => {
    const mockExistingScript = () =>
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'Existing',
              content: 'echo hi',
              version: 1,
              isSystem: false,
              orgId: ORG_ID,
              parameters: []
            }])
          })
        })
      } as any);

    const createWith = (parameters: unknown[]) =>
      app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({
          name: 'Bound params',
          osTypes: ['linux'],
          language: 'bash',
          content: 'echo "$BREEZE_PARAM_P"',
          parameters
        })
      });

    const updateWith = (parameters: unknown[]) =>
      app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ parameters })
      });

    const secretRow = { id: 'tv-1', key: 's1_token', value: 'shh', isSecret: true, version: 1, ownerOrgId: ORG_ID, forOrgId: ORG_ID };
    const plainRow = { id: 'tv-2', key: 'repo_url', value: 'https://dl.example', isSecret: false, version: 1, ownerOrgId: ORG_ID, forOrgId: ORG_ID };

    it('400s a create whose tenantVariable parameter binds a SECRET variable', async () => {
      mockTenantVariableScopeRows([secretRow]);
      const res = await createWith([{ name: 'p', type: 'string', source: 'tenantVariable', variableKey: 's1_token' }]);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe(
        'Parameter "p" binds secret variable "s1_token" with source "From a variable"; use a secret parameter instead'
      );
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('400s a create whose tenantSecret parameter binds a NON-secret variable', async () => {
      mockTenantVariableScopeRows([plainRow]);
      const res = await createWith([{ name: 'p', type: 'string', source: 'tenantSecret', variableKey: 'repo_url' }]);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe('Parameter "p" is a secret parameter but variable "repo_url" is not a secret');
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('accepts a create whose bindings target UNKNOWN keys (either source) — resolved per org at dispatch', async () => {
      mockTenantVariableScopeRows([]);
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Bound params', orgId: ORG_ID }])
        })
      } as any);
      const res = await createWith([
        { name: 'p', type: 'string', source: 'tenantVariable', variableKey: 'not_yet_created' },
        { name: 'q', type: 'string', source: 'tenantSecret', variableKey: 'also_not_yet' }
      ]);
      expect(res.status).toBe(201);
    });

    it('accepts a create whose bindings match their targets (plain→tenantVariable, secret→tenantSecret)', async () => {
      mockTenantVariableScopeRows([secretRow, plainRow]);
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Bound params', orgId: ORG_ID }])
        })
      } as any);
      const res = await createWith([
        { name: 'p', type: 'string', source: 'tenantVariable', variableKey: 'repo_url' },
        { name: 'q', type: 'string', source: 'tenantSecret', variableKey: 's1_token' }
      ]);
      expect(res.status).toBe(201);
    });

    it('400s an UPDATE whose new tenantVariable parameter binds a SECRET variable, and never writes it', async () => {
      mockExistingScript();
      mockTenantVariableScopeRows([secretRow]);
      const res = await updateWith([{ name: 'p', type: 'string', source: 'tenantVariable', variableKey: 's1_token' }]);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe(
        'Parameter "p" binds secret variable "s1_token" with source "From a variable"; use a secret parameter instead'
      );
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('400s an UPDATE whose new tenantSecret parameter binds a NON-secret variable, and never writes it', async () => {
      mockExistingScript();
      mockTenantVariableScopeRows([plainRow]);
      const res = await updateWith([{ name: 'p', type: 'string', source: 'tenantSecret', variableKey: 'repo_url' }]);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe('Parameter "p" is a secret parameter but variable "repo_url" is not a secret');
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('accepts an UPDATE whose new bindings target UNKNOWN keys', async () => {
      mockExistingScript();
      mockTenantVariableScopeRows([]);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Existing', orgId: ORG_ID, version: 2 }])
          })
        })
      } as any);
      const res = await updateWith([{ name: 'p', type: 'string', source: 'tenantSecret', variableKey: 'not_yet_created' }]);
      expect(res.status).toBe(200);
    });
  });

  // -------------------------------------------------------------------
  // Ownership TIER of the secret vs. the SCRIPT (#3409 PR4c-2 review).
  // -------------------------------------------------------------------
  // A script may resolve a secret at or below its own ownership tier, never
  // above: a partner-wide script (org_id NULL) may bind a partner-owned OR an
  // org-owned secret; an ORG-scoped script may bind only an org-owned one.
  //
  // It is deliberately NOT a caller-capability check. `tenantVariableRead-
  // Condition` widens partner-wide variable KEYS to organization-scope
  // sessions and `resolveForOrg` inherits the ROWS into every org, so an org
  // admin who could bind the MSP's partner-wide secret into an org-scoped
  // script could base64 it out through script output (both redactors are
  // exact-substring). Gating on the caller instead of the script does not
  // stop that: a full-partner admin's org-scoped script is editable and
  // runnable by that org's own admins afterwards.
  //
  // Dispatch is the authority (services/sourcedParameters.ts, `tenantSecret`
  // arm); these cases pin the save-time FAST FAIL.
  describe('secret ownership tier vs. script scope', () => {
    // org_id IS NULL on the tenant_variables row -> ownerScope 'partner'.
    const partnerSecretRow = {
      id: 'tv-3', key: 'psa_api_token', value: 'shh', isSecret: true, version: 1,
      ownerOrgId: null, forOrgId: ORG_ID
    };
    const orgSecretRow = {
      id: 'tv-1', key: 's1_token', value: 'shh', isSecret: true, version: 1,
      ownerOrgId: ORG_ID, forOrgId: ORG_ID
    };
    const DENIED =
      'Parameter "psa" binds partner-wide secret variable "psa_api_token"; an organization-scoped script cannot use one — make the script partner-wide, or use an organization-owned secret.';

    // The partner-wide branch of the save-time lookup reads tenant_variables
    // directly (org_id IS NULL AND partner_id = ...) — no resolver join, so
    // the chain shape differs from mockTenantVariableScopeRows above.
    function mockPartnerWideVariableRows(rows: unknown[]): void {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(rows)
        })
      } as any);
    }

    const secretParam = (variableKey: string) => ({
      name: 'psa', type: 'string', source: 'tenantSecret', variableKey
    });

    async function usePartnerAuth(partnerOrgAccess: 'all' | 'selected') {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'partner' as const,
          partnerId: PARTNER_ID,
          partnerOrgAccess,
          orgId: null,
          token: {
            sub: 'user-123', email: 'test@example.com', roleId: 'role-123',
            orgId: null, partnerId: PARTNER_ID, scope: 'partner', type: 'access', mfa: true,
          },
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (id: string) => id === ORG_ID,
        });
        return next();
      });
    }

    const createWithParams = (parameters: unknown[], extra: Record<string, unknown> = {}) =>
      app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({
          name: 'Binds PSA token',
          osTypes: ['linux'],
          language: 'bash',
          content: 'echo hi',
          parameters,
          ...extra
        })
      });

    it('400s a create by an ORG-scope caller binding a partner-wide secret, and never inserts', async () => {
      mockTenantVariableScopeRows([partnerSecretRow]);
      const res = await createWithParams([secretParam('psa_api_token')]);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(DENIED);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    // The tier is the SCRIPT's, not the caller's: a full-partner admin creating
    // a script for ONE org is creating an org-scoped script, which that org's
    // admins can edit and run afterwards.
    it('400s a full-partner admin binding a partner-wide secret into an ORG-scoped script', async () => {
      await usePartnerAuth('all');
      mockTenantVariableScopeRows([partnerSecretRow]);
      const res = await createWithParams([secretParam('psa_api_token')], { orgId: ORG_ID, availability: 'org' });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(DENIED);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('400s a SELECTED-access partner user binding a partner-wide secret into an ORG-scoped script', async () => {
      await usePartnerAuth('selected');
      mockTenantVariableScopeRows([partnerSecretRow]);
      const res = await createWithParams([secretParam('psa_api_token')], { orgId: ORG_ID, availability: 'org' });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(DENIED);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it("ALLOWS a PARTNER-WIDE create binding the partner's own secret", async () => {
      await usePartnerAuth('all');
      mockPartnerWideVariableRows([{ key: 'psa_api_token', isSecret: true }]);
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Binds PSA token', orgId: null }])
        })
      } as any);
      const res = await createWithParams([secretParam('psa_api_token')], { availability: 'partner' });
      expect(res.status).toBe(201);
    });

    // The PRIMARY use case: one partner-wide script, each target org's OWN
    // value resolved per device at dispatch. The key is simply not visible to
    // the partner-wide lookup at save time, and must not be rejected for that.
    it('ALLOWS a PARTNER-WIDE create binding a key that only exists as an ORG-owned secret', async () => {
      await usePartnerAuth('all');
      mockPartnerWideVariableRows([]); // no partner-wide row named s1_token
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Binds PSA token', orgId: null }])
        })
      } as any);
      const res = await createWithParams([secretParam('s1_token')], { availability: 'partner' });
      expect(res.status).toBe(201);
    });

    it('leaves an ORG-owned secret binding unaffected for the same org-scope caller', async () => {
      mockTenantVariableScopeRows([orgSecretRow]);
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Binds PSA token', orgId: ORG_ID }])
        })
      } as any);
      const res = await createWithParams([
        { name: 'psa', type: 'string', source: 'tenantSecret', variableKey: 's1_token' }
      ]);
      expect(res.status).toBe(201);
    });

    it('400s an UPDATE by an ORG-scope caller binding a partner-wide secret, and never writes it', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1, name: 'Existing', content: 'echo hi', version: 1,
              isSystem: false, orgId: ORG_ID, parameters: []
            }])
          })
        })
      } as any);
      mockTenantVariableScopeRows([partnerSecretRow]);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ parameters: [secretParam('psa_api_token')] })
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(DENIED);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it("ALLOWS an UPDATE of an already PARTNER-WIDE script binding the partner's own secret", async () => {
      await usePartnerAuth('all');
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1, name: 'Existing', content: 'echo hi', version: 1,
              isSystem: false, orgId: null, partnerId: PARTNER_ID, parameters: []
            }])
          })
        })
      } as any);
      mockPartnerWideVariableRows([{ key: 'psa_api_token', isSecret: true }]);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Existing', orgId: null }])
          })
        })
      } as any);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ parameters: [secretParam('psa_api_token')] })
      });

      expect(res.status).toBe(200);
    });
  });

  // -------------------------------------------------------------------
  // POST /scripts/import/:id — the fourth write ingress (#3409 PR4c-2).
  // -------------------------------------------------------------------
  // Cloning a system script copies `source.parameters` verbatim. Before this
  // change the clone ran NEITHER save-time secret check, so it was a straight
  // bypass of both the content gate and the partner-wide binding gate above.
  describe('clone a system script — save-time secret checks', () => {
    const systemSource = (overrides: Record<string, unknown> = {}) => ({
      id: SCRIPT_ID_2,
      name: 'System Script',
      description: null,
      category: null,
      osTypes: ['linux'],
      language: 'bash',
      content: 'echo hi',
      parameters: null,
      timeoutSeconds: 300,
      runAs: 'system',
      isSystem: true,
      ...overrides
    });

    function mockClonePreamble(source: Record<string, unknown>, existing: unknown[] = []) {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([source]) })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(existing) })
          })
        } as any);
    }

    const clone = () =>
      app.request(`/scripts/import/${SCRIPT_ID_2}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({})
      });

    it('400s a clone whose copied parameters bind a partner-wide secret, and never inserts', async () => {
      mockClonePreamble(
        systemSource({
          parameters: [{ name: 'psa', type: 'string', source: 'tenantSecret', variableKey: 'psa_api_token' }]
        })
      );
      mockTenantVariableScopeRows([
        { id: 'tv-3', key: 'psa_api_token', value: 'shh', isSecret: true, version: 1, ownerOrgId: null, forOrgId: ORG_ID }
      ]);

      const res = await clone();
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(
        'Parameter "psa" binds partner-wide secret variable "psa_api_token"; an organization-scoped script cannot use one — make the script partner-wide, or use an organization-owned secret.'
      );
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('400s a clone whose copied parameters bind an ORG secret with the plain tenantVariable source', async () => {
      mockClonePreamble(
        systemSource({
          parameters: [{ name: 'p', type: 'string', source: 'tenantVariable', variableKey: 's1_token' }]
        })
      );
      mockTenantVariableScopeRows([
        { id: 'tv-1', key: 's1_token', value: 'shh', isSecret: true, version: 1, ownerOrgId: ORG_ID, forOrgId: ORG_ID }
      ]);

      const res = await clone();
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(
        'Parameter "p" binds secret variable "s1_token" with source "From a variable"; use a secret parameter instead'
      );
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('400s a clone whose copied CONTENT references a secret variable', async () => {
      mockClonePreamble(systemSource({ content: 'echo {{var.s1_token}}' }));
      mockTenantVariableScopeRows([
        { id: 'tv-1', key: 's1_token', value: 'shh', isSecret: true, version: 1, ownerOrgId: ORG_ID, forOrgId: ORG_ID }
      ]);

      const res = await clone();
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain('s1_token');
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('does NOT copy the system script\u2019s security acknowledgements (#5129)', async () => {
      // The import lands in a different org under a different owner. An
      // acknowledgement is one named human accepting one risk on one script,
      // so the copy starts unacknowledged and its first Strict match is
      // refused until someone signs off on it here. Pinned because this insert
      // is a hand-maintained column list.
      mockClonePreamble(
        systemSource({
          content: "Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Contoso' -Name Enabled -Value 1",
          acknowledgedSecurityPatterns: ['PowerShell HKLM modification'],
          securityAcknowledgedBy: 'someone-else'
        })
      );
      let inserted: Record<string, unknown> | undefined;
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockImplementation((vals: Record<string, unknown>) => {
          inserted = vals;
          return { returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, orgId: ORG_ID }]) };
        })
      } as any);

      expect((await clone()).status).toBe(201);
      expect(inserted).not.toHaveProperty('acknowledgedSecurityPatterns');
      expect(inserted).not.toHaveProperty('securityAcknowledgedBy');
      // Guards the guard: the risky content really was copied, so the
      // assertions above describe a declined approval rather than a script
      // that had nothing to acknowledge.
      expect(inserted!.content).toContain('HKLM');
    });

    it('clones a clean system script unchanged', async () => {
      mockClonePreamble(systemSource());
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'System Script', orgId: ORG_ID }])
        })
      } as any);

      const res = await clone();
      expect(res.status).toBe(201);
      expect(vi.mocked(db.insert)).toHaveBeenCalled();
    });

    // W01a: the clone is a script in its own right and needs its own v1 row,
    // or headScriptVersion() is null for a live script — unrepairable, since
    // script_versions is append-only.
    it('cuts version 1 for the cloned script with a human origin', async () => {
      scriptVersionsH.cuts = [];
      let inserted: Record<string, unknown> | undefined;
      mockClonePreamble(systemSource());
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockImplementation((vals: Record<string, unknown>) => {
          inserted = vals;
          return { returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'System Script', orgId: ORG_ID, ...vals }]) };
        })
      } as any);

      const res = await clone();
      expect(res.status).toBe(201);
      // Inserted at 0 so the cut produces 1; 0 never escapes the transaction.
      expect(inserted).toMatchObject({ version: 0 });
      expect(scriptVersionsH.cuts).toHaveLength(1);
      expect(scriptVersionsH.cuts[0]!.scriptId).toBe(SCRIPT_ID_1);
      expect(scriptVersionsH.cuts[0]!.provenance).toMatchObject({
        origin: 'human',
        changelog: 'Imported from the system library'
      });
      expect((await res.json()).version).toBe(scriptVersionsH.nextVersion);
    });
  });

  describe('system library import ownership (#5002)', () => {
    let inserted: Record<string, unknown> | undefined;
    let duplicateWhere: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      inserted = undefined;
      duplicateWhere = vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) });
      vi.mocked(db.select).mockImplementation((() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{
            id: SCRIPT_ID_2, name: 'System Script', content: 'echo hi', parameters: null,
            language: 'bash', osTypes: ['linux'], isSystem: true
          }]) })
        })
      })) as any);
      vi.mocked(db.insert).mockImplementation((() => ({
        values: vi.fn().mockImplementation((values: Record<string, unknown>) => {
          inserted = values;
          return { returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, ...values }]) };
        })
      })) as any);
    });

    async function usePartner(partnerOrgAccess: 'all' | 'selected' = 'all', partnerId: string | null = PARTNER_ID) {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123' }, scope: 'partner', orgId: null, partnerId, partnerOrgAccess,
          accessibleOrgIds: [ORG_ID, ORG_ID_2],
          canAccessOrg: (id: string) => [ORG_ID, ORG_ID_2].includes(id)
        });
        return next();
      });
    }

    async function importScript(body: Record<string, unknown>) {
      // Use a per-call implementation so early denials leave no queued mocks.
      const sourceSelect = vi.mocked(db.select).getMockImplementation()!;
      let selects = 0;
      vi.mocked(db.select).mockImplementation(((...args: any[]) => {
        selects++;
        return selects === 2
          ? { from: vi.fn().mockReturnValue({ where: duplicateWhere }) }
          : (sourceSelect as any)(...args);
      }) as any);
      return app.request(`/scripts/import/${SCRIPT_ID_2}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
    }

    it('imports partner-wide with exclusive ownership and checks duplicates within that partner', async () => {
      await usePartner();
      const res = await importScript({ ownerScope: 'partner' });
      expect(res.status).toBe(201);
      expect(inserted).toMatchObject({ orgId: null, partnerId: PARTNER_ID, isSystem: false });
      const query = new PgDialect().sqlToQuery(duplicateWhere.mock.calls[0]![0]);
      expect(query.params).toEqual(['scripts.orgId', 'scripts.partnerId', PARTNER_ID, 'scripts.name', 'System Script', 'scripts.deletedAt']);
      expect(query.sql).toContain('is null');
    });

    it.each(['selected', 'organization', 'missing-partner'])('denies partner-wide import for %s callers with a friendly error', async (caller) => {
      if (caller !== 'organization') await usePartner(caller === 'selected' ? 'selected' : 'all', caller === 'missing-partner' ? null : PARTNER_ID);
      const res = await importScript({ ownerScope: 'partner' });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toContain('Choose an organization');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it.each([{}, { ownerScope: 'organization' }])('keeps organization imports unchanged for %j', async (body) => {
      const res = await importScript(body);
      expect(res.status).toBe(201);
      expect(inserted).toMatchObject({ orgId: ORG_ID, partnerId: null });
    });

    it('allows a selected-access partner to import into an accessible organization', async () => {
      await usePartner('selected');
      expect((await importScript({ ownerScope: 'organization', orgId: ORG_ID_2 })).status).toBe(201);
      expect(inserted).toMatchObject({ orgId: ORG_ID_2, partnerId: null });
    });

    it('rejects an organization outside the partner grant', async () => {
      await usePartner();
      expect((await importScript({ orgId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' })).status).toBe(403);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects a duplicate under the selected partner owner', async () => {
      await usePartner();
      duplicateWhere.mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1 }]) });
      expect((await importScript({ ownerScope: 'partner' })).status).toBe(409);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('asks multi-org callers to choose an organization when no target is supplied', async () => {
      await usePartner('selected');
      const res = await importScript({});
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('Choose an organization to import this script into.');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects an invalid owner scope', async () => {
      expect((await importScript({ ownerScope: 'system' })).status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------
  // POST /scripts/:id/clone (#4887) — the general "Duplicate" action.
  // Tenancy resolution lives in resolveScriptCloneScope (services/scriptWrite.ts);
  // these tests exercise it end to end through the route, including the
  // cross-org/cross-partner negative cases that must be rejected.
  //
  // Every helper below queues EXACTLY the db.select/db.insert calls a given
  // test path will make and no more — vi.clearAllMocks() in beforeEach does
  // NOT clear a queued mockReturnValueOnce/mockImplementationOnce that a prior
  // test left unconsumed (only mockReset does), so an over-queued mock here
  // would leak into and corrupt an unrelated LATER test in this file.
  // -------------------------------------------------------------------
  describe('POST /scripts/:id/clone', () => {
    function orgSource(overrides: Record<string, unknown> = {}) {
      return {
        id: SCRIPT_ID_2,
        name: 'Original Script',
        description: 'desc',
        category: 'Maintenance',
        osTypes: ['windows'],
        language: 'powershell',
        content: 'Write-Host hi',
        parameters: null,
        timeoutSeconds: 300,
        runAs: 'system',
        isSystem: false,
        orgId: ORG_ID,
        partnerId: null,
        exitCodeSeverityMapping: null,
        ...overrides
      };
    }

    // The ONE db.select the route always makes first: the source lookup.
    function mockCloneSource(source: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([source]) })
        })
      } as any);
    }

    // The post-insert tag lookup on the SOURCE (scriptToTags join scriptTags)
    // — only reached once the clone actually succeeds. Callers on an
    // early-exit path (403/404/400) must NOT call this.
    function mockTagLookup(tagRows: unknown[] = []) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(tagRows) })
        })
      } as any);
    }

    function mockInsertOnce(returned: Record<string, unknown>) {
      let insertedValues: any;
      vi.mocked(db.insert).mockImplementationOnce((() => ({
        values: vi.fn().mockImplementation((vals: any) => {
          insertedValues = vals;
          return { returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, ...returned }]) };
        })
      })) as any);
      return () => insertedValues;
    }

    function makePartnerAuth(partnerOrgAccess: 'all' | 'selected', accessibleOrgIds = [ORG_ID, ORG_ID_2]) {
      return {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'partner' as const,
        partnerId: PARTNER_ID,
        partnerOrgAccess,
        orgId: null,
        token: {
          sub: 'user-123', email: 'test@example.com', roleId: 'role-123',
          orgId: null, partnerId: PARTNER_ID, scope: 'partner', type: 'access', mfa: true,
        },
        accessibleOrgIds,
        canAccessOrg: (id: string) => accessibleOrgIds.includes(id),
      };
    }

    async function useAuth(auth: Record<string, unknown>) {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', auth);
        return next();
      });
    }

    const clone = (body?: Record<string, unknown>) =>
      app.request(`/scripts/${SCRIPT_ID_2}/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify(body ?? {})
      });

    it('org-scope caller clones its own script, defaulting the name to "<name> (copy)"', async () => {
      mockCloneSource(orgSource());
      mockTagLookup();
      const getInserted = mockInsertOnce({ name: 'Original Script (copy)', orgId: ORG_ID });

      const res = await clone();

      expect(res.status).toBe(201);
      expect(getInserted().name).toBe('Original Script (copy)');
      expect(getInserted().orgId).toBe(ORG_ID);
      expect(getInserted().partnerId).toBeNull();
      expect(getInserted().isSystem).toBe(false);
      expect(getInserted().createdBy).toBe('user-123');
      // Every copied field lands byte-for-byte on the insert — a regression
      // that dropped or truncated any of these would otherwise pass every
      // other assertion in this suite (they only check name/orgId/isSystem).
      expect(getInserted().description).toBe('desc');
      expect(getInserted().category).toBe('Maintenance');
      expect(getInserted().osTypes).toEqual(['windows']);
      expect(getInserted().language).toBe('powershell');
      expect(getInserted().content).toBe('Write-Host hi');
      expect(getInserted().parameters).toBeNull();
      expect(getInserted().timeoutSeconds).toBe(300);
      expect(getInserted().runAs).toBe('system');
      expect(getInserted().exitCodeSeverityMapping).toBeNull();
      // Fresh row: never copied from a source that may have accumulated
      // versions via prior edits. Inserted at 0 and moved to 1 by
      // cutScriptVersion inside the same transaction (W01a), so 0 is never
      // observable outside it.
      expect(getInserted().version).toBe(0);
    });

    it('does NOT copy the source script\u2019s security acknowledgements (#5129)', async () => {
      // An acknowledgement records a named human accepting a specific risk on
      // a specific script. The person cloning may not be that person, and a
      // clone is usually the starting point for edits \u2014 so the copy starts
      // unacknowledged and its first Strict match is refused until someone
      // signs off on it. Asserted here because the clone insert is a
      // hand-maintained column list: "completing" it would silently transfer
      // the approval.
      mockCloneSource(
        orgSource({
          content: "Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Contoso' -Name Enabled -Value 1",
          acknowledgedSecurityPatterns: ['PowerShell HKLM modification'],
          securityAcknowledgedBy: 'user-999',
        })
      );
      mockTagLookup();
      const getInserted = mockInsertOnce({ orgId: ORG_ID });

      expect((await clone()).status).toBe(201);
      expect(getInserted()).not.toHaveProperty('acknowledgedSecurityPatterns');
      expect(getInserted()).not.toHaveProperty('securityAcknowledgedBy');
      expect(getInserted()).not.toHaveProperty('securityAcknowledgedAt');
      // Guards the guard: the source really did carry an acknowledgement, so
      // the assertions above are about a copy that was declined rather than a
      // field that never existed.
      expect(getInserted().content).toContain('HKLM');
    });

    it.each([248, 249, 255])('bounds the default clone name for a %i-character source', async (length) => {
      mockCloneSource(orgSource({ name: 'a'.repeat(length) }));
      mockTagLookup();
      const getInserted = mockInsertOnce({ orgId: ORG_ID });

      const res = await clone();

      expect(res.status).toBe(201);
      expect(getInserted().name).toBe(`${'a'.repeat(248)} (copy)`);
    });

    it('does not split a Unicode character at the default clone name boundary', async () => {
      mockCloneSource(orgSource({ name: `${'a'.repeat(247)}😀${'b'.repeat(6)}` }));
      mockTagLookup();
      const getInserted = mockInsertOnce({ orgId: ORG_ID });

      const res = await clone();

      expect(res.status).toBe(201);
      expect(getInserted().name).toBe(`${'a'.repeat(247)} (copy)`);
    });

    it('honors an explicit name override in the body', async () => {
      mockCloneSource(orgSource());
      mockTagLookup();
      const getInserted = mockInsertOnce({ name: 'My Copy', orgId: ORG_ID });

      const res = await clone({ name: 'My Copy' });

      expect(res.status).toBe(201);
      expect(getInserted().name).toBe('My Copy');
    });

    it('a partner-scope caller may explicitly clone into another org within their partner (cross-org copy)', async () => {
      await useAuth(makePartnerAuth('all'));
      mockCloneSource(orgSource({ orgId: ORG_ID }));
      mockTagLookup();
      const getInserted = mockInsertOnce({ name: 'Original Script (copy)', orgId: ORG_ID_2 });

      const res = await clone({ orgId: ORG_ID_2 });

      expect(res.status).toBe(201);
      expect(getInserted().orgId).toBe(ORG_ID_2);
    });

    it('rejects an inaccessible sibling-org source even when its partnerId matches', async () => {
      await useAuth(makePartnerAuth('selected', [ORG_ID]));
      mockCloneSource(orgSource({ orgId: ORG_ID_2, partnerId: PARTNER_ID }));

      const res = await clone({ orgId: ORG_ID });

      expect(res.status).toBe(404);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('rejects an explicit orgId the caller cannot access (cross-org negative)', async () => {
      // accessibleOrgIds excludes ORG_ID_2 — the requested target is outside
      // this partner user's own org grant, even though they're partner scope.
      await useAuth(makePartnerAuth('all', [ORG_ID]));
      mockCloneSource(orgSource({ orgId: ORG_ID }));

      const res = await clone({ orgId: ORG_ID_2 });

      expect(res.status).toBe(403);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('rejects cloning a script owned by a DIFFERENT partner entirely (cross-partner negative)', async () => {
      // Source is partner-wide under OTHER_PARTNER_ID — invisible to this
      // caller under both RLS and the app-layer canReadScript check, since
      // neither its org nor its partner match. Must 404, never leak via a
      // successful clone or a 403 that confirms the id exists.
      await useAuth(makePartnerAuth('all', [ORG_ID, ORG_ID_2]));
      mockCloneSource(orgSource({ orgId: null, partnerId: OTHER_PARTNER_ID }));

      const res = await clone({ orgId: ORG_ID_2 });

      expect(res.status).toBe(404);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('preserves partner-wide scope by default when the source is partner-wide and the caller has the capability', async () => {
      await useAuth(makePartnerAuth('all'));
      mockCloneSource(orgSource({ orgId: null, partnerId: PARTNER_ID }));
      mockTagLookup();
      const getInserted = mockInsertOnce({ name: 'Original Script (copy)', orgId: null, partnerId: PARTNER_ID });

      const res = await clone();

      expect(res.status).toBe(201);
      expect(getInserted().orgId).toBeNull();
      expect(getInserted().partnerId).toBe(PARTNER_ID);
    });

    // #3262-style guard: omitting orgId on a partner-wide source must NEVER
    // silently downgrade to an org-owned clone for a caller who couldn't have
    // created a partner-wide script in the first place.
    it('refuses (never silently downgrades) a partner-wide clone for a selected-access caller with no orgId', async () => {
      await useAuth(makePartnerAuth('selected'));
      mockCloneSource(orgSource({ orgId: null, partnerId: PARTNER_ID }));

      const res = await clone();

      expect(res.status).toBe(403);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('clones a system-library script into the org-scope caller\'s own org as an editable, non-system copy', async () => {
      mockCloneSource(orgSource({ orgId: null, partnerId: null, isSystem: true, name: 'System Script' }));
      mockTagLookup();
      const getInserted = mockInsertOnce({ name: 'System Script (copy)', orgId: ORG_ID, isSystem: false });

      const res = await clone();

      expect(res.status).toBe(201);
      expect(getInserted().orgId).toBe(ORG_ID);
      expect(getInserted().isSystem).toBe(false);
    });

    it('an org-scope caller cannot clone a script owned by a DIFFERENT org (org-scope negative)', async () => {
      // Default org-scope auth: canAccessOrg is true ONLY for ORG_ID. A
      // source owned by ORG_ID_2 fails BOTH canReadScript branches (no org
      // access, and no partnerId on the row to fall back to), so this never
      // even reaches resolveScriptCloneScope.
      mockCloneSource(orgSource({ orgId: ORG_ID_2 }));

      const res = await clone();

      expect(res.status).toBe(404);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    // #4897 design note: an org-scope caller can already READ a partner-wide
    // script belonging to their own partner (see "Task 7: list union" below,
    // and canReadScript's `auth.partnerId === script.partnerId` branch).
    // Cloning one is NOT a capability downgrade — org scope can never create
    // OR hold a partner-wide script through ANY path in this system
    // (canManagePartnerWidePolicies is unconditionally false for it), so
    // landing in the caller's own org is the only sensible, non-surprising
    // outcome. This locks that decision in with a test rather than leaving
    // it as an untested side effect of resolveScriptCloneScope's org branch.
    it('an org-scope caller clones a partner-wide script of their own partner into their own org', async () => {
      await useAuth({
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization' as const,
        partnerId: PARTNER_ID,
        orgId: ORG_ID,
        token: {
          sub: 'user-123', email: 'test@example.com', roleId: 'role-123',
          orgId: ORG_ID, partnerId: PARTNER_ID, scope: 'organization', type: 'access', mfa: true,
        },
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (id: string) => id === ORG_ID,
      });
      mockCloneSource(orgSource({ orgId: null, partnerId: PARTNER_ID, name: 'Partner Script' }));
      mockTagLookup();
      const getInserted = mockInsertOnce({ name: 'Partner Script (copy)', orgId: ORG_ID, partnerId: null });

      const res = await clone();

      expect(res.status).toBe(201);
      expect(getInserted().orgId).toBe(ORG_ID);
    });

    it('a system-scope caller must name an explicit orgId to clone (never an orphan org_id=null/partner_id=null row)', async () => {
      await useAuth({
        user: { id: 'sys-1', email: 'sys@example.com', name: 'System' },
        scope: 'system' as const,
        partnerId: null,
        orgId: null,
        token: { sub: 'sys-1', email: 'sys@example.com', roleId: 'role-1', orgId: null, partnerId: null, scope: 'system', type: 'access', mfa: true },
        accessibleOrgIds: null,
        canAccessOrg: () => true,
      });
      mockCloneSource(orgSource({ orgId: null, partnerId: null, isSystem: true, name: 'System Script' }));

      const res = await clone();

      expect(res.status).toBe(400);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('a system-scope caller clones into an explicitly named org', async () => {
      await useAuth({
        user: { id: 'sys-1', email: 'sys@example.com', name: 'System' },
        scope: 'system' as const,
        partnerId: null,
        orgId: null,
        token: { sub: 'sys-1', email: 'sys@example.com', roleId: 'role-1', orgId: null, partnerId: null, scope: 'system', type: 'access', mfa: true },
        accessibleOrgIds: null,
        canAccessOrg: () => true,
      });
      mockCloneSource(orgSource());
      mockTagLookup();
      const getInserted = mockInsertOnce({ name: 'Original Script (copy)', orgId: ORG_ID_2 });

      const res = await clone({ orgId: ORG_ID_2 });

      expect(res.status).toBe(201);
      expect(getInserted().orgId).toBe(ORG_ID_2);
    });

    it('404s cloning a script that does not exist', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
        })
      } as any);

      const res = await clone();

      expect(res.status).toBe(404);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('400s a clone whose copied parameters bind a partner-wide secret at a narrower (org) target scope', async () => {
      // NOT mockCloneSource + mockTagLookup: a bound parameter makes
      // findParameterSecretMismatches issue its own select BEFORE the
      // (never-reached) post-insert tag lookup — queue exactly the two
      // selects that actually run, in order.
      mockCloneSource(orgSource({
        parameters: [{ name: 'psa', type: 'string', source: 'tenantSecret', variableKey: 'psa_api_token' }]
      }));
      mockTenantVariableScopeRows([
        { id: 'tv-3', key: 'psa_api_token', value: 'shh', isSecret: true, version: 1, ownerOrgId: null, forOrgId: ORG_ID }
      ]);

      const res = await clone();

      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain('psa_api_token');
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('copies the source script\'s tags onto the clone', async () => {
      mockCloneSource(orgSource());
      mockTagLookup([{ name: 'prod' }, { name: 'critical' }]);
      // ensureTagIds -> look up existing tags in the target scope by name.
      // linkTags is called with isExistingScript=false for a brand-new clone,
      // so it skips its own "existing links" select entirely — only one
      // extra select (this one) happens beyond the source/tag-lookup pair.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: 'tag-1', name: 'prod' }, { id: 'tag-2', name: 'critical' }])
        })
      } as any);
      let linkedTagIds: string[] = [];
      // Two chained mockImplementationOnce calls, in the exact order the two
      // db.insert calls happen: the script row first, the scriptToTags link
      // second — no need to branch on the `table` argument.
      const insertScriptRowOnce = () => ({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Original Script (copy)', orgId: ORG_ID }])
        })
      });
      const insertTagLinksOnce = () => ({
        values: vi.fn().mockImplementation((rows: any) => {
          linkedTagIds = rows.map((r: any) => r.tagId);
          return Promise.resolve();
        })
      });
      vi.mocked(db.insert)
        .mockImplementationOnce(insertScriptRowOnce as any)
        .mockImplementationOnce(insertTagLinksOnce as any);

      const res = await clone();

      expect(res.status).toBe(201);
      expect(linkedTagIds.sort()).toEqual(['tag-1', 'tag-2']);
    });
  });


  it('should prevent deleting scripts with active executions', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'Script One',
              isSystem: false,
              orgId: ORG_ID
            }])
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 1 }])
        })
      } as any);

    const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('active executions');
  });

  // Mocks the script-found SELECT then the zero-active-executions count SELECT
  // that the DELETE handler runs before deleting.
  function mockDeletePreflight(): void {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'Script One',
              isSystem: false,
              orgId: ORG_ID
            }])
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 0 }])
        })
      } as any);
  }

  // Builds the db.update mock chain (set -> where -> returning) used by the
  // soft-delete handler, resolving the returning() call with `returnedRows`.
  function mockSoftDeleteUpdate(returnedRows: Array<{ id: string }>) {
    const setMock = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue(returnedRows)
      })
    });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as any);
    return setMock;
  }

  it('should soft-delete (not hard-delete) so scripts with execution history can be removed', async () => {
    // Script exists, and the active-execution guard sees zero ACTIVE executions
    // (completed/failed executions may still exist and hold FK references).
    mockDeletePreflight();
    const setMock = mockSoftDeleteUpdate([{ id: SCRIPT_ID_1 }]);

    const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    // Must be a soft delete: UPDATE the row (set deletedAt), never a hard DELETE
    // — a hard DELETE throws an FK violation when execution history exists.
    expect(db.update).toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({ deletedAt: expect.any(Date) })
    );
  });

  it('should return 404 (not a false success) when the soft-delete UPDATE matches zero rows', async () => {
    // Simulates losing a race with a concurrent delete: the row is gone/already
    // soft-deleted by the time the UPDATE runs, so returning() yields no rows.
    mockDeletePreflight();
    mockSoftDeleteUpdate([]);

    const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.success).toBeUndefined();
    // No audit entry should be written for a delete that changed nothing.
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it.skip('should execute a script against multiple devices', async () => {
    // Skipped: Complex mock chain requires e2e testing
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'Script One',
              content: 'echo hello',
              language: 'bash',
              osTypes: ['linux'],
              timeoutSeconds: 300,
              runAs: 'system',
              isSystem: false,
              orgId: ORG_ID
            }])
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: 'device-1', orgId: ORG_ID, osType: 'linux', status: 'online' },
            { id: 'device-2', orgId: ORG_ID, osType: 'linux', status: 'online' }
          ])
        })
      } as any);
    vi.mocked(db.insert)
      .mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'batch-1' }])
        })
      } as any)
      .mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'exec-1' }])
        })
      } as any)
      .mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'cmd-1' }])
        })
      } as any)
      .mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'exec-2' }])
        })
      } as any)
      .mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'cmd-2' }])
        })
      } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined)
      })
    } as any);

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        deviceIds: ['device-1', 'device-2'],
        parameters: { flag: true }
      })
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.batchId).toBe('batch-1');
    expect(body.executions).toHaveLength(2);
  });

  it.skip('should list executions for a script', async () => {
    // Skipped: Requires leftJoin mock - better suited for e2e testing
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'Script One',
              isSystem: false,
              orgId: ORG_ID
            }])
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 1 }])
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([{
                    id: 'exec-1',
                    scriptId: SCRIPT_ID_1,
                    deviceId: 'device-1',
                    status: 'completed'
                  }])
                })
              })
            })
          })
        })
      } as any);

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/executions`, {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.pagination.total).toBe(1);
  });

  it('denies execution details when the device is outside the caller site restriction', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: EXECUTION_ID,
                scriptId: SCRIPT_ID_1,
                deviceId: 'device-1',
                status: 'completed',
                deviceOrgId: ORG_ID,
                deviceSiteId: 'site-denied'
              }])
            })
          })
        })
      })
    } as any);

    const res = await app.request(`/scripts/executions/${EXECUTION_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer valid-token', 'x-site-restricted': 'true' }
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe('Access to this site denied');
  });

  // ==========================================================================
  // cancelState on the execution READ endpoints (#5040)
  //
  // The web UI qualifies a terminal status with the cancel outcome
  // (resolveExecutionStatusLabel(status, cancelState)); if these two SELECTs
  // omit the column, that copy is unreachable against real data. The db mock
  // returns whatever it is handed, so asserting on the response body alone
  // would be vacuous — these assert the PROJECTION the route passes to
  // db.select(), which is the thing that was missing.
  // ==========================================================================
  describe('cancelState is returned by the execution read endpoints (#5040)', () => {
    it('GET /scripts/:id/executions selects cancelState', async () => {
      vi.mocked(db.select)
        // getScriptWithOrgCheck
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'Script One', isSystem: false, orgId: ORG_ID }])
            })
          })
        } as any)
        // count
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: 1 }])
            })
          })
        } as any)
        // the execution page itself
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockReturnValue({
                    offset: vi.fn().mockResolvedValue([{
                      id: EXECUTION_ID,
                      scriptId: SCRIPT_ID_1,
                      deviceId: 'device-1',
                      status: 'completed',
                      cancelState: 'unconfirmed'
                    }])
                  })
                })
              })
            })
          })
        } as any);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}/executions`, {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-token' }
      });

      expect(res.status).toBe(200);
      const projection = vi.mocked(db.select).mock.calls[2]?.[0] as Record<string, unknown>;
      expect(projection).toHaveProperty('cancelState', 'se.cancelState');
      // #9563 — Execution Details needs the device's real status to tell a
      // queued run on an offline device from one awaiting agent pickup.
      expect(projection).toHaveProperty('deviceStatus', 'd.status');
      // #4342 W2 — the UI says "output removed" only if the list carries it.
      expect(projection).toHaveProperty('outputPurgedAt', 'se.outputPurgedAt');
      const body = await res.json();
      expect(body.data[0].cancelState).toBe('unconfirmed');
    });

    it('GET /scripts/executions/:id selects cancelState', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{
                  id: EXECUTION_ID,
                  scriptId: SCRIPT_ID_1,
                  deviceId: 'device-1',
                  status: 'cancelled',
                  cancelState: 'confirmed',
                  deviceOrgId: ORG_ID,
                  deviceSiteId: 'site-allowed'
                }])
              })
            })
          })
        })
      } as any);

      const res = await app.request(`/scripts/executions/${EXECUTION_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-token' }
      });

      expect(res.status).toBe(200);
      const projection = vi.mocked(db.select).mock.calls[0]?.[0] as Record<string, unknown>;
      expect(projection).toHaveProperty('cancelState', 'se.cancelState');
      expect(projection).toHaveProperty('deviceStatus', 'd.status');
      // #4342 W2 — the detail view renders the retention note from this.
      expect(projection).toHaveProperty('outputPurgedAt', 'se.outputPurgedAt');
      const body = await res.json();
      expect(body.cancelState).toBe('confirmed');
    });
  });

  // ==========================================================================
  // POST /scripts/executions/:id/cancel (#3525 W02b)
  //
  // The route is now a thin delegation to services/scriptCancellation: it owns
  // the org / site / permission / MFA gates and the audit row, and NOTHING
  // else. It must never stamp a terminal status itself — only a proven stop
  // may write `cancelled`, and the proof lives in the service.
  // ==========================================================================

  /** The execution the org/site gate reads, before the service is consulted. */
  function mockCancelPreflight(overrides: Record<string, unknown> = {}) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: EXECUTION_ID,
              status: 'running',
              deviceId: 'device-1',
              deviceOrgId: ORG_ID,
              deviceSiteId: 'site-allowed',
              ...overrides,
            }]),
          }),
        }),
      }),
    } as any);
  }

  /** The post-cancel re-read the route returns to the caller. */
  function mockCancelReread(row: Record<string, unknown>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    } as any);
  }

  it('denies cancelling an execution when the device is outside the caller site restriction', async () => {
    mockCancelPreflight({ deviceSiteId: 'site-denied' });

    const res = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token', 'x-site-restricted': 'true' }
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe('Access to this site denied');
    // Must reject before asking the service to do anything.
    expect(cancelScriptExecutionMock).not.toHaveBeenCalled();
  });

  it('denies cancelling an execution outside the caller org', async () => {
    mockCancelPreflight({ deviceOrgId: ORG_ID_2 });

    const res = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(403);
    expect(cancelScriptExecutionMock).not.toHaveBeenCalled();
  });

  it('keeps the MFA gate on the cancel route', () => {
    // requireMfa is a pass-through in this file's auth mock, so behaviour
    // cannot prove it; assert the route declaration still carries it, which is
    // what the W02b rewrite could plausibly have dropped.
    const source = readFileSync(join(__dirname, 'scripts.ts'), 'utf8');
    const routeStart = source.indexOf("'/executions/:id/cancel'");
    expect(routeStart).toBeGreaterThan(-1);
    const declaration = source.slice(routeStart, source.indexOf('async (c)', routeStart));
    expect(declaration).toContain('requireMfa()');
    expect(declaration).toContain('SCRIPTS_EXECUTE');
  });

  it('returns 404 when the execution does not exist', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
        }),
      }),
    } as any);

    const res = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(404);
  });

  it('returns 409 (not 400) when the execution is already terminal', async () => {
    mockCancelPreflight({ status: 'completed' });
    cancelScriptExecutionMock.mockResolvedValue({ kind: 'already_terminal', status: 'completed' });

    const res = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(409);
    expect(deliverCancelCommandMock).not.toHaveBeenCalled();
  });

  it('returns 200 and does not queue a second command when already cancelling', async () => {
    mockCancelPreflight({ status: 'cancelling' });
    cancelScriptExecutionMock.mockResolvedValue({ kind: 'idempotent', status: 'cancelling' });
    mockCancelReread({ id: EXECUTION_ID, status: 'cancelling', cancelState: 'requested', completedAt: null });

    const res = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, execution: { status: 'cancelling' } });
    expect(deliverCancelCommandMock).not.toHaveBeenCalled();
  });

  it('delivers the cancel command only after the service transaction has committed', async () => {
    mockCancelPreflight();
    const order: string[] = [];
    cancelScriptExecutionMock.mockImplementation(async () => {
      order.push('cancelScriptExecution');
      return {
        kind: 'cancelling',
        executionId: EXECUTION_ID,
        cancelCommandId: 'cancel-cmd-1',
        deviceId: 'device-1',
        alreadyQueued: false,
      };
    });
    deliverCancelCommandMock.mockImplementation(async () => { order.push('deliverCancelCommand'); return true; });
    mockCancelReread({ id: EXECUTION_ID, status: 'cancelling', cancelState: 'requested', completedAt: null });

    const res = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    // A send from inside the cancel transaction lets a fast ack land against a
    // snapshot that cannot see the command row, and it is routed as orphaned.
    expect(order).toEqual(['cancelScriptExecution', 'deliverCancelCommand']);
    expect(deliverCancelCommandMock).toHaveBeenCalledWith('cancel-cmd-1', 'device-1');
    // The route never writes the execution row itself any more.
    expect(db.update).not.toHaveBeenCalled();
  });

  it('does not re-deliver a cancel that was already queued and delivered', async () => {
    mockCancelPreflight();
    cancelScriptExecutionMock.mockResolvedValue({
      kind: 'cancelling',
      executionId: EXECUTION_ID,
      cancelCommandId: 'cancel-cmd-existing',
      deviceId: 'device-1',
      alreadyQueued: true,
    });
    mockCancelReread({ id: EXECUTION_ID, status: 'cancelling', cancelState: 'requested', completedAt: null });

    const res = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    expect(deliverCancelCommandMock).not.toHaveBeenCalled();
  });

  it('returns 500 and does not mark the row cancelled when the paired command is absent', async () => {
    mockCancelPreflight();
    cancelScriptExecutionMock.mockResolvedValue({ kind: 'inconsistent' });

    const res = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(500);
    expect(db.update).not.toHaveBeenCalled();
    expect(deliverCancelCommandMock).not.toHaveBeenCalled();
  });

  it('reports a retracted cancel as cancelled', async () => {
    mockCancelPreflight({ status: 'pending' });
    cancelScriptExecutionMock.mockResolvedValue({
      kind: 'retracted', executionId: EXECUTION_ID, completedAt: new Date(),
    });
    mockCancelReread({ id: EXECUTION_ID, status: 'cancelled', cancelState: 'confirmed', completedAt: new Date().toISOString() });

    const res = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ execution: { status: 'cancelled', cancelState: 'confirmed' } });
    expect(deliverCancelCommandMock).not.toHaveBeenCalled();
  });

  it('accepts and forwards a graceSeconds body field, and rejects an out-of-range one', async () => {
    mockCancelPreflight();
    cancelScriptExecutionMock.mockResolvedValue({
      kind: 'cancelling', executionId: EXECUTION_ID, cancelCommandId: 'c1', deviceId: 'device-1', alreadyQueued: false,
    });
    mockCancelReread({ id: EXECUTION_ID, status: 'cancelling', cancelState: 'requested', completedAt: null });

    await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ graceSeconds: 0 }),
    });
    expect(cancelScriptExecutionMock).toHaveBeenCalledWith(expect.objectContaining({ graceSeconds: 0 }));

    // Deliberately no preflight mock queued: the validation must reject before
    // the handler reads anything, and a leftover once-mock would leak into the
    // next test in this file.
    const bad = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ graceSeconds: 999 }),
    });
    // The service clamps too, but a caller asking for something the agent will
    // not honour deserves to be told rather than silently reinterpreted.
    expect(bad.status).toBe(400);
  });

  it('rejects a malformed JSON body instead of silently defaulting the grace', async () => {
    // No preflight mock queued: this must reject before the handler reads
    // anything. `c.req.json()` throws the same error for "empty" and
    // "truncated", so swallowing it would turn a requested 30s into 5s.
    const res = await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
      body: '{"graceSeconds":30',
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Malformed JSON body');
    expect(cancelScriptExecutionMock).not.toHaveBeenCalled();
  });

  it('audits the refused inconsistent case so the device history records the attempt', async () => {
    mockCancelPreflight();
    cancelScriptExecutionMock.mockResolvedValue({ kind: 'inconsistent' });

    await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'script.execution.cancel',
      details: expect.objectContaining({ outcome: 'inconsistent' }),
    }));
  });

  it('audits the request with the outcome, not with an assumed cancellation', async () => {
    mockCancelPreflight();
    cancelScriptExecutionMock.mockResolvedValue({
      kind: 'cancelling', executionId: EXECUTION_ID, cancelCommandId: 'cancel-cmd-1', deviceId: 'device-1', alreadyQueued: false,
    });
    mockCancelReread({ id: EXECUTION_ID, status: 'cancelling', cancelState: 'requested', completedAt: null });

    await app.request(`/scripts/executions/${EXECUTION_ID}/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-token' }
    });

    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'script.execution.cancel',
      resourceId: EXECUTION_ID,
      details: expect.objectContaining({ outcome: 'cancelling', previousStatus: 'running' }),
    }));
  });

  it('should validate create payload', async () => {
    const res = await app.request('/scripts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        description: 'missing required fields'
      })
    });

    expect(res.status).toBe(400);
  });

  it('should validate update payload when empty', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: SCRIPT_ID_1,
            name: 'Script One',
            content: 'echo',
            version: 1,
            isSystem: false,
            orgId: ORG_ID
          }])
        })
      })
    } as any);

    const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({})
    });

    expect(res.status).toBe(400);
  });

  it('should validate execute payload', async () => {
    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        deviceIds: []
      })
    });

    expect(res.status).toBe(400);
  });

  it('rejects more than 500 device ids on execute (#3409 PR0 Wave B — audit fan-out cap)', async () => {
    const deviceIds = Array.from({ length: 501 }, (_, i) => {
      const hex = i.toString(16).padStart(12, '0');
      return `11111111-1111-4111-8111-${hex}`;
    });

    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ deviceIds })
    });

    expect(res.status).toBe(400);
  });

  it('rejects a nested-object parameter value on execute (#3409 PR2 Task 7 — one script-parameter schema)', async () => {
    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        deviceIds: ['11111111-1111-1111-1111-111111111111'],
        parameters: { nested: { bad: true } }
      })
    });

    expect(res.status).toBe(400);
  });

  it('rejects a parameter key the agent could not turn into an env var name on execute', async () => {
    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        deviceIds: ['11111111-1111-1111-1111-111111111111'],
        parameters: { 'has space': 'v' }
      })
    });

    expect(res.status).toBe(400);
  });

  it('should reject unsupported runAs override on execute', async () => {
    const res = await app.request(`/scripts/${SCRIPT_ID_1}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        deviceIds: ['11111111-1111-1111-1111-111111111111'],
        runAs: 'elevated'
      })
    });

    expect(res.status).toBe(400);
  });

  describe('canonical per-target admission on execute', () => {
    const executeBody = (deviceIds: string[]) => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({ deviceIds }),
    });

    // #7103 — the route is self-managed; it must hand the service a runner that
    // opens the caller's own committed context, or the rows would be created
    // contextless (and the send would no longer wait for any commit).
    it('passes a runner that opens the caller\'s own DB access context', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce({
        ok: true,
        admission: { requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'rejected', targets: [] },
        script: { id: SCRIPT_ID_1, name: 'Script One' },
        triggerType: 'manual',
        runAs: 'system',
        ignoredParameters: [],
        auditOrgId: ORG_ID,
        deviceOrgIds: { '11111111-1111-1111-1111-111111111111': ORG_ID },
      });

      await app.request(`/scripts/${SCRIPT_ID_1}/execute`, executeBody(['11111111-1111-1111-1111-111111111111']));

      const input = executeScriptOnDevicesMock.mock.calls[0]![0];
      expect(typeof input.runInDbContext).toBe('function');
      const inner = vi.fn(async () => 'ran');
      await expect(input.runInDbContext(inner)).resolves.toBe('ran');
      expect(withAuthDbAccessContextMock).toHaveBeenCalledWith(input.auth, inner);
    });

    it('returns an exact rejected 201 body and writes no success audit', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce({
        ok: true,
        admission: {
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'rejected',
          targets: [{
            requestedDeviceId: '11111111-1111-1111-1111-111111111111',
            admission: 'excluded',
            reasonCode: 'unresolved_variables',
          }],
        },
        script: { id: SCRIPT_ID_1, name: 'Script One' },
        triggerType: 'manual',
        runAs: 'system',
        ignoredParameters: [],
        auditOrgId: ORG_ID,
        deviceOrgIds: { '11111111-1111-1111-1111-111111111111': ORG_ID },
      });

      const res = await app.request(
        `/scripts/${SCRIPT_ID_1}/execute`,
        executeBody(['11111111-1111-1111-1111-111111111111']),
      );

      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({
        requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'rejected',
        targets: [{
          requestedDeviceId: '11111111-1111-1111-1111-111111111111',
          admission: 'excluded',
          reasonCode: 'unresolved_variables',
        }],
      });
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('returns the exact partial admission body and audits safe correlation data once', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce({
        ok: true,
        admission: {
          requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          status: 'partially_queued',
          targets: [{
            requestedDeviceId: '11111111-1111-1111-1111-111111111111',
            admission: 'admitted',
            executionId: 'exec-1',
            commandId: 'cmd-1',
            batchId: 'batch-1',
          }, {
            requestedDeviceId: '22222222-2222-2222-2222-222222222222',
            admission: 'denied',
            reasonCode: 'not_found_or_inaccessible',
          }],
        },
        script: { id: SCRIPT_ID_1, name: 'Script One' },
        ignoredParameters: [],
        triggerType: 'manual',
        runAs: 'system',
        auditOrgId: ORG_ID,
        deviceOrgIds: { '11111111-1111-1111-1111-111111111111': ORG_ID },
      });

      const res = await app.request(
        `/scripts/${SCRIPT_ID_1}/execute`,
        executeBody([
          '11111111-1111-1111-1111-111111111111',
          '22222222-2222-2222-2222-222222222222',
        ]),
      );

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(Object.keys(body).sort()).toEqual(['requestId', 'status', 'targets']);
      expect(body.targets).toHaveLength(2);
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        details: expect.objectContaining({
          requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          admissionStatus: 'partially_queued',
          batchIds: ['batch-1'],
        }),
      }));
    });
  });

  // #3409 PR3 §2.2: a caller-supplied value for a parameter BOUND to a source
  // (tenantVariable / deviceCustomField / builtin) is ignored — the binding
  // wins — rather than 400'd, so a stored automation cannot be broken by a
  // script author flipping a parameter to bound. That makes the ignore
  // otherwise SILENT, which is why it has to reach both the response body and
  // the audit trail.
  describe('ignored bound parameters on execute (#3409 PR3)', () => {
    const executeWithParameters = (parameters: Record<string, unknown>) => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
      body: JSON.stringify({
        deviceIds: ['11111111-1111-1111-1111-111111111111'],
        parameters,
      }),
    });

    const okResultWithIgnored = (ignoredParameters: string[]) => ({
      ok: true,
      admission: {
        requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        status: 'queued' as const,
        targets: [{
          requestedDeviceId: '11111111-1111-1111-1111-111111111111',
          admission: 'admitted' as const,
          executionId: 'exec-1',
          commandId: 'cmd-1',
        }],
      },
      script: { id: SCRIPT_ID_1, name: 'Script One' },
      ignoredParameters,
      triggerType: 'manual' as const,
      runAs: 'system',
      auditOrgId: ORG_ID,
      deviceOrgIds: { '11111111-1111-1111-1111-111111111111': ORG_ID },
    });

    it('keeps ignored bound keys out of the exact admission response', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(okResultWithIgnored(['api_key', 'site_code']));

      const res = await app.request(
        `/scripts/${SCRIPT_ID_1}/execute`,
        executeWithParameters({ api_key: 'caller-supplied', site_code: 'caller-supplied' }),
      );

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(Object.keys(body).sort()).toEqual(['requestId', 'status', 'targets']);
      expect(JSON.stringify(body)).not.toContain('api_key');
      expect(JSON.stringify(body)).not.toContain('site_code');
    });

    it('audits the ignored KEYS (and no values) under a dedicated details field', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(okResultWithIgnored(['api_key']));

      const res = await app.request(
        `/scripts/${SCRIPT_ID_1}/execute`,
        executeWithParameters({ api_key: 's3cret-value-the-caller-sent' }),
      );

      expect(res.status).toBe(201);
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'script.execute',
          details: expect.objectContaining({ ignoredParameterKeys: ['api_key'] }),
        }),
      );
      // Keys only: whatever the caller sent under a bound key must never land
      // in an audit row, which is long-lived and widely readable.
      const auditDetails = vi.mocked(writeRouteAudit).mock.calls.at(-1)?.[1].details ?? {};
      expect(JSON.stringify(auditDetails)).not.toContain('s3cret-value-the-caller-sent');
    });

    it('returns the same exact response shape when nothing was ignored', async () => {
      executeScriptOnDevicesMock.mockResolvedValueOnce(okResultWithIgnored([]));

      const res = await app.request(
        `/scripts/${SCRIPT_ID_1}/execute`,
        executeWithParameters({ runtime_param: 'value' }),
      );

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(Object.keys(body).sort()).toEqual(['requestId', 'status', 'targets']);
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          details: expect.objectContaining({ ignoredParameterKeys: [] }),
        }),
      );
    });
  });

  // ── Task 7: List union (org ∪ partner-wide ∪ system) ─────────────────────
  describe('Task 7: list union — partner-wide + org + system rows', () => {
    function makePartnerAuth(overrides?: {
      accessibleOrgIds?: string[];
      noPartnerId?: boolean;
    }) {
      const partnerId = overrides?.noPartnerId ? null : PARTNER_ID;
      const accessibleOrgIds = overrides?.accessibleOrgIds ?? [ORG_ID, ORG_ID_2];
      return {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'partner' as const,
        partnerId,
        orgId: null,
        token: {
          sub: 'user-123', email: 'test@example.com', roleId: 'role-123',
          orgId: null, partnerId, scope: 'partner', type: 'access', mfa: true,
        },
        accessibleOrgIds,
        canAccessOrg: (id: string) => accessibleOrgIds.includes(id),
      };
    }

    function makeOrgAuth() {
      return {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization' as const,
        partnerId: PARTNER_ID,
        orgId: ORG_ID,
        token: {
          sub: 'user-123', email: 'test@example.com', roleId: 'role-123',
          orgId: ORG_ID, partnerId: PARTNER_ID, scope: 'organization', type: 'access', mfa: true,
        },
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (id: string) => id === ORG_ID,
      };
    }

    it('partner user list returns scripts including partner-wide rows (org_id NULL, partner_id set)', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', makePartnerAuth());
        return next();
      });

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 3 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([
                    { id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID, isSystem: false },
                    { id: SCRIPT_ID_2, name: 'Partner-wide Script', orgId: null, partnerId: PARTNER_ID, isSystem: false },
                    { id: '11111111-1111-4111-8111-111111111111', name: 'System Script', orgId: null, partnerId: null, isSystem: true },
                  ])
                })
              })
            })
          })
        } as any);

      const res = await app.request('/scripts?includeSystem=true', {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(3);
      const names = body.data.map((s: any) => s.name);
      expect(names).toContain('Partner-wide Script');
      expect(names).toContain('System Script');
    });

    it('org user list includes own org + partner-wide rows + system', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', makeOrgAuth());
        return next();
      });

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 2 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([
                    { id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID, isSystem: false },
                    { id: SCRIPT_ID_2, name: 'Partner-wide Script', orgId: null, partnerId: PARTNER_ID, isSystem: false },
                  ])
                })
              })
            })
          })
        } as any);

      const res = await app.request('/scripts?includeSystem=true', {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.data.some((s: any) => s.orgId === null && s.partnerId === PARTNER_ID)).toBe(true);
    });

    it('partner user list returns empty page when no accessible orgs and no partnerId', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', makePartnerAuth({ accessibleOrgIds: [], noPartnerId: true }));
        return next();
      });

      const res = await app.request('/scripts', {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
      expect(body.pagination.total).toBe(0);
    });
  });

  // ── Task 8: Partner-wide create + edit/delete guard ───────────────────────
  describe('Task 8: partner-wide create + org-user read-only guard', () => {
    // #3262: partner-wide writes need the CAPABILITY (org_access = 'all'), not
    // just partner scope. These helpers default to a full-partner admin so the
    // existing positive cases keep describing the user they always meant; pass
    // 'selected' to exercise the denial.
    function makePartnerAuth(partnerOrgAccess: 'all' | 'selected' = 'all') {
      return {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'partner' as const,
        partnerId: PARTNER_ID,
        partnerOrgAccess,
        orgId: null,
        token: {
          sub: 'user-123', email: 'test@example.com', roleId: 'role-123',
          orgId: null, partnerId: PARTNER_ID, scope: 'partner', type: 'access', mfa: true,
        },
        accessibleOrgIds: [ORG_ID, ORG_ID_2],
        canAccessOrg: (id: string) => [ORG_ID, ORG_ID_2].includes(id),
      };
    }

    function makeOrgAuth() {
      return {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization' as const,
        partnerId: PARTNER_ID,
        orgId: ORG_ID,
        token: {
          sub: 'user-123', email: 'test@example.com', roleId: 'role-123',
          orgId: ORG_ID, partnerId: PARTNER_ID, scope: 'organization', type: 'access', mfa: true,
        },
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (id: string) => id === ORG_ID,
      };
    }

    it('partner user with availability=partner creates a script with org_id=null and partner_id set', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', makePartnerAuth());
        return next();
      });

      let insertedValues: any;
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockImplementation((vals: any) => {
          insertedValues = vals;
          return {
            returning: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'Partner Script',
              orgId: null,
              partnerId: PARTNER_ID,
              isSystem: false
            }])
          };
        })
      } as any);

      const res = await app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({
          name: 'Partner Script',
          osTypes: ['windows'],
          language: 'powershell',
          content: 'echo hi',
          availability: 'partner'
        })
      });

      expect(res.status).toBe(201);
      expect(insertedValues?.orgId).toBeNull();
      expect(insertedValues?.partnerId).toBe(PARTNER_ID);
    });

    // #3262: the reported vector — partner scope alone was enough to create a
    // script that runs as SYSTEM across every org under the partner.
    it('#3262: a selected-access partner user cannot create a partner-wide script', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', makePartnerAuth('selected'));
        return next();
      });

      const res = await app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({
          name: 'Partner Script',
          osTypes: ['windows'],
          language: 'powershell',
          content: 'echo hi',
          availability: 'partner'
        })
      });

      expect(res.status).toBe(403);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('partner user with availability=org + orgId creates an org-specific script', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', makePartnerAuth());
        return next();
      });

      let insertedValues: any;
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockImplementation((vals: any) => {
          insertedValues = vals;
          return {
            returning: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'Org Script',
              orgId: ORG_ID,
              partnerId: PARTNER_ID,
              isSystem: false
            }])
          };
        })
      } as any);

      const res = await app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({
          name: 'Org Script',
          osTypes: ['windows'],
          language: 'powershell',
          content: 'echo hi',
          orgId: ORG_ID,
          availability: 'org'
        })
      });

      expect(res.status).toBe(201);
      expect(insertedValues?.orgId).toBe(ORG_ID);
      expect(insertedValues?.partnerId).toBe(PARTNER_ID);
    });

    // #3262 control: the capability gate covers ONLY partner-wide writes. A
    // selected-access user must keep every org-scoped ability — without this,
    // a refactor that hoists the gate above the availability branch (denying
    // ALL partner-scope writes) would pass the suite green.
    it('#3262: a selected-access partner user still creates an org-scoped script', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', makePartnerAuth('selected'));
        return next();
      });

      let insertedValues: any;
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockImplementation((vals: any) => {
          insertedValues = vals;
          return {
            returning: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'Org Script',
              orgId: ORG_ID,
              partnerId: PARTNER_ID,
              isSystem: false
            }])
          };
        })
      } as any);

      const res = await app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({
          name: 'Org Script',
          osTypes: ['windows'],
          language: 'powershell',
          content: 'echo hi',
          orgId: ORG_ID,
          availability: 'org'
        })
      });

      expect(res.status).toBe(201);
      expect(insertedValues?.orgId).toBe(ORG_ID);
      expect(insertedValues?.partnerId).toBe(PARTNER_ID);
    });

    it('org user editing a partner-wide script (org_id=null, partner_id set) → 403', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', makeOrgAuth());
        return next();
      });

      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'Partner-wide Script',
              orgId: null,
              partnerId: PARTNER_ID,
              isSystem: false,
              content: 'echo hi',
              version: 1
            }])
          })
        })
      } as any);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ name: 'Hacked' })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/shared across your organization/i);
    });

    it('org user deleting a partner-wide script (org_id=null, partner_id set) → 403', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', makeOrgAuth());
        return next();
      });

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: SCRIPT_ID_1,
                name: 'Partner-wide Script',
                orgId: null,
                partnerId: PARTNER_ID,
                isSystem: false
              }])
            })
          })
        } as any);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer valid-token' }
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/shared across your organization/i);
    });

    it('org user editing a system script → 403', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', makeOrgAuth());
        return next();
      });

      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: SCRIPT_ID_1,
              name: 'System Script',
              orgId: null,
              partnerId: null,
              isSystem: true,
              content: 'echo hi',
              version: 1
            }])
          })
        })
      } as any);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ name: 'Hacked' })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/system scripts are read-only/i);
    });
  });

  describe('Task 9: re-scope on edit (issue #1734)', () => {
    // #3262: partner-wide writes need the CAPABILITY (org_access = 'all'), not
    // just partner scope. These helpers default to a full-partner admin so the
    // existing positive cases keep describing the user they always meant; pass
    // 'selected' to exercise the denial.
    function makePartnerAuth(partnerOrgAccess: 'all' | 'selected' = 'all') {
      return {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'partner' as const,
        partnerId: PARTNER_ID,
        partnerOrgAccess,
        orgId: null,
        token: {
          sub: 'user-123', email: 'test@example.com', roleId: 'role-123',
          orgId: null, partnerId: PARTNER_ID, scope: 'partner', type: 'access', mfa: true,
        },
        accessibleOrgIds: [ORG_ID, ORG_ID_2],
        canAccessOrg: (id: string) => [ORG_ID, ORG_ID_2].includes(id),
      };
    }

    function makeOrgAuth() {
      return {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization' as const,
        partnerId: PARTNER_ID,
        orgId: ORG_ID,
        token: {
          sub: 'user-123', email: 'test@example.com', roleId: 'role-123',
          orgId: ORG_ID, partnerId: PARTNER_ID, scope: 'organization', type: 'access', mfa: true,
        },
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (id: string) => id === ORG_ID,
      };
    }

    async function withAuth(auth: any) {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', auth);
        return next();
      });
    }

    // The PUT handler's getScriptWithOrgCheck uses .from().where().limit();
    // the reference-count checks use .from().where() (no .limit()). This mock
    // serves the existing script for the lookup (.where().limit()) and a count
    // for each reference-check query. Reference queries take two shapes:
    // direct `.from().where()` (automation/patch policies) and the
    // join-chained `.from().innerJoin().innerJoin().where()` (compliance
    // rules). `refCount` is the per-query count (use 0 for "no references").
    function mockScriptLookup(script: any, refCount = 0) {
      const countResult = {
        // count-query path (no .limit) — a thenable resolving to a count row.
        then: (resolve: (v: any) => void) => resolve([{ count: refCount }]),
        limit: vi.fn().mockResolvedValue([script]),
      };
      const whereMock = vi.fn().mockReturnValue(countResult);
      const joinable: any = {
        where: whereMock,
        innerJoin: vi.fn(() => joinable),
      };
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn().mockReturnValue(joinable),
      }) as any);
    }

    function captureUpdate(returnedRow: any) {
      let setValues: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((vals: any) => {
          setValues = vals;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([returnedRow]),
            }),
          };
        }),
      } as any);
      return () => setValues;
    }

    it('partner user promotes an org script to All Orgs (org_id→null)', async () => {
      await withAuth(makePartnerAuth());
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      });
      const getSet = captureUpdate({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: null, partnerId: PARTNER_ID, version: 1,
      });

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'partner' }),
      });

      expect(res.status).toBe(200);
      expect(getSet().orgId).toBeNull();
      expect(getSet().partnerId).toBe(PARTNER_ID);
    });

    // ── #3262: partner-wide writes require org_access = 'all' ───────────────
    // Scripts run as SYSTEM on every endpoint, and a partner-wide script covers
    // every org under the partner including ones onboarded later. Partner SCOPE
    // is not the capability; `partnerOrgAccess: 'all'` is.
    it('#3262: a selected-access partner user cannot widen a script to partner-wide', async () => {
      await withAuth(makePartnerAuth('selected'));
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      }, 0);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'partner' }),
      });

      expect(res.status).toBe(403);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('#3262: a selected-access partner user cannot edit an existing partner-wide script', async () => {
      await withAuth(makePartnerAuth('selected'));
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Partner Script', orgId: null, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      }, 0);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        // A plain content edit — no re-scope. The script is already partner-wide,
        // so rewriting its body is rewriting code that runs everywhere.
        body: JSON.stringify({ content: 'echo pwned' }),
      });

      expect(res.status).toBe(403);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('#3262: a selected-access partner user cannot delete an existing partner-wide script', async () => {
      await withAuth(makePartnerAuth('selected'));
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Partner Script', orgId: null, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      }, 0);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(403);
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    // Control: the gate denies on capability, not on partner scope generally —
    // without this, all three assertions above would pass on a handler that
    // simply rejected every partner write.
    it('#3262: a full-partner admin still can widen a script to partner-wide', async () => {
      await withAuth(makePartnerAuth('all'));
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      }, 0);
      const getSet = captureUpdate({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: null, partnerId: PARTNER_ID, version: 1,
      });

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'partner' }),
      });

      expect(res.status).toBe(200);
      expect(getSet().orgId).toBeNull();
    });

    // Control for the DELETE gate: it must deny on capability, not on partner
    // scope generally — a gate that 403'd every partner delete of a
    // partner-wide script would pass the denial tests above.
    it('#3262: a full-partner admin still deletes a partner-wide script', async () => {
      await withAuth(makePartnerAuth('all'));
      // Serves the script lookup AND the active-executions count (0 = none).
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Partner Script', orgId: null, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      }, 0);
      const getSet = captureUpdate({ id: SCRIPT_ID_1 });

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(200);
      // Soft delete: the handler stamps deletedAt rather than issuing a DELETE.
      expect(getSet().deletedAt).toBeInstanceOf(Date);
    });

    // ── #3262 review: same-partner ownership enforced in the APP layer ──────
    // In production, RLS makes another partner's row invisible and the read
    // 404s first. These tests bypass RLS (mocked db serves partner A's row to
    // a partner-B admin) to prove the app layer alone still rejects the write
    // — with 404, not 403, so the response doesn't leak that the id exists.
    it('#3262: an admin of another partner cannot edit a partner-wide script (app-layer 404)', async () => {
      await withAuth({ ...makePartnerAuth('all'), partnerId: OTHER_PARTNER_ID });
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Partner Script', orgId: null, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      }, 0);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ content: 'echo pwned' }),
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Script not found');
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('#3262: an admin of another partner cannot delete a partner-wide script (app-layer 404)', async () => {
      await withAuth({ ...makePartnerAuth('all'), partnerId: OTHER_PARTNER_ID });
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Partner Script', orgId: null, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      }, 0);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Script not found');
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('partner user moves a script org→org (when no references exist)', async () => {
      await withAuth(makePartnerAuth());
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      }, 0);
      const getSet = captureUpdate({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID_2, partnerId: PARTNER_ID, version: 1,
      });

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'org', orgId: ORG_ID_2 }),
      });

      expect(res.status).toBe(200);
      expect(getSet().orgId).toBe(ORG_ID_2);
      expect(getSet().partnerId).toBe(PARTNER_ID);
    });

    it('blocks a narrowing re-scope (partner-wide→org) when policy references exist → 409', async () => {
      await withAuth(makePartnerAuth());
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Shared Script', orgId: null, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      }, 2); // 2 referencing policies

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'org', orgId: ORG_ID }),
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toMatch(/referenced by automation, patch, or configuration policies/i);
    });

    it('org-scope user cannot re-scope → 403', async () => {
      await withAuth(makeOrgAuth());
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      });

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'partner' }),
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/only partner-scope users/i);
    });

    it('partner user cannot move a script to an org they cannot access → 403', async () => {
      await withAuth(makePartnerAuth());
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      });

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'org', orgId: 'a0000000-0000-4000-8000-000000000000' }),
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/access to this organization denied/i);
    });

    it('a plain metadata edit (no availability) never touches scope', async () => {
      await withAuth(makePartnerAuth());
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      });
      const getSet = captureUpdate({
        id: SCRIPT_ID_1, name: 'Renamed', orgId: ORG_ID, partnerId: PARTNER_ID, version: 1,
      });

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ name: 'Renamed' }),
      });

      expect(res.status).toBe(200);
      expect(getSet().orgId).toBeUndefined();
      expect(getSet().partnerId).toBeUndefined();
    });

    it('partner user cannot re-scope a script owned by a different partner → 404 (cross-partner forge guard)', async () => {
      await withAuth(makePartnerAuth());
      // Script belongs to a DIFFERENT partner (and would be unreachable via RLS
      // in prod, but this asserts the route-level ownership guard explicitly).
      // #3262 review: the partner-wide ownership guard now fires before the
      // re-scope path and answers 404, not 403 — a cross-partner probe must
      // not learn that the script id exists.
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Other Partner Script', orgId: null,
        partnerId: 'b0000000-0000-4000-8000-000000000000',
        isSystem: false, content: 'echo hi', version: 1,
      });

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'org', orgId: ORG_ID }),
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Script not found');
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('partner user choosing availability=org without an orgId → 400', async () => {
      await withAuth(makePartnerAuth());
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Partner-wide Script', orgId: null, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      });

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'org' }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/orgId is required/i);
    });

    it('blocks an org→org narrowing re-scope when policy references exist → 409', async () => {
      await withAuth(makePartnerAuth());
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      }, 1); // 1 referencing policy

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'org', orgId: ORG_ID_2 }),
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toMatch(/referenced by automation, patch, or configuration policies/i);
    });

    it('records the old→new scope in the script.update audit on a re-scope', async () => {
      await withAuth(makePartnerAuth());
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      });
      captureUpdate({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: null, partnerId: PARTNER_ID, version: 1,
      });

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'partner' }),
      });

      expect(res.status).toBe(200);
      const auditCall = vi.mocked(writeRouteAudit).mock.calls.at(-1)?.[1] as any;
      expect(auditCall?.details?.scopeChange).toEqual({
        from: { orgId: ORG_ID, partnerId: PARTNER_ID },
        to: { orgId: null, partnerId: PARTNER_ID },
      });
    });

    it('a 0-row UPDATE (RLS reject / concurrent delete) → 404, no fabricated audit', async () => {
      await withAuth(makePartnerAuth());
      mockScriptLookup({
        id: SCRIPT_ID_1, name: 'Org Script', orgId: ORG_ID, partnerId: PARTNER_ID,
        isSystem: false, content: 'echo hi', version: 1,
      });
      // UPDATE matches no rows (e.g. the RLS USING clause rejects between read
      // and write) → returning() is empty.
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ availability: 'partner' }),
      });

      expect(res.status).toBe(404);
      // No audit row written for a write that didn't happen.
      expect(vi.mocked(writeRouteAudit)).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------
  // Parameter DEFINITION validation + version bump (#3409 PR3)
  // -------------------------------------------------------------------
  // `parameters` was `z.any()` on both create and update, so definitions
  // reached jsonb entirely unchecked; and `version` only tracked content, so
  // a parameter rename or a source rebinding was invisible to anything
  // pinning the version.
  describe('parameter definitions + version bump', () => {
    beforeEach(() => {
      scriptVersionsH.cuts = [];
    });

    function mockCreateInsert(): void {
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'P', orgId: ORG_ID }]),
        }),
      } as any);
    }

    /** Mock the PUT read + capture what `.set()` receives. */
    function mockUpdate(stored: Record<string, unknown>): { set: ReturnType<typeof vi.fn> } {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              { id: SCRIPT_ID_1, name: 'S', content: 'echo hi', version: 7, isSystem: false, orgId: ORG_ID, ...stored },
            ]),
          }),
          // A tenantVariable/tenantSecret binding triggers the save-time
          // mismatch lookup (loadTenantVariableScope: innerJoin + where).
          // No rows → unknown key → allowed.
          innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        }),
      } as any);
      const set = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'S' }]),
        }),
      });
      vi.mocked(db.update).mockReturnValue({ set } as any);
      return { set };
    }

    const put = (body: unknown) =>
      app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify(body),
      });

    const post = (parameters: unknown) =>
      app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ name: 'P', osTypes: ['linux'], language: 'bash', content: 'echo hi', parameters }),
      });

    it('accepts a legacy definition with no source on create', async () => {
      mockCreateInsert();
      expect((await post([{ name: 'target', type: 'string' }])).status).toBe(201);
    });

    it('accepts every bound source on create', async () => {
      mockCreateInsert();
      // The tenantVariable binding triggers the save-time mismatch lookup
      // (#3409 PR4c-2); no rows → unknown key → allowed.
      mockTenantVariableScopeRows([]);
      const res = await post([
        { name: 'apiKey', type: 'string', source: 'tenantVariable', variableKey: 'vendor_api_key' },
        { name: 'assetTag', type: 'string', source: 'deviceCustomField', fieldKey: 'asset_tag' },
        { name: 'orgName', type: 'string', source: 'builtin', builtinKey: 'org.name' },
      ]);
      expect(res.status).toBe(201);
    });

    it('rejects a definition whose name could not become an env var', async () => {
      expect((await post([{ name: 'has space', type: 'string' }])).status).toBe(400);
    });

    it('rejects a bound definition missing its binding key', async () => {
      expect((await post([{ name: 'x', type: 'string', source: 'tenantVariable' }])).status).toBe(400);
    });

    it('rejects two names that collide as one BREEZE_PARAM_* env var', async () => {
      // Previously accepted, with a nondeterministic winner per run.
      expect((await post([{ name: 'log-level', type: 'string' }, { name: 'log_level', type: 'string' }])).status).toBe(400);
    });

    it('rejects a non-array parameters value', async () => {
      expect((await post({ notAnArray: true })).status).toBe(400);
    });

    it('bumps version when a parameter definition changes', async () => {
      const { set } = mockUpdate({ parameters: [{ name: 'a', type: 'string' }] });
      expect((await put({ parameters: [{ name: 'a', type: 'number' }] })).status).toBe(200);
      expect(set.mock.calls[0]![0]).not.toHaveProperty('version'); // cutScriptVersion owns the bump
      expect(scriptVersionsH.cuts).toHaveLength(1);
    });

    it('bumps version when a parameter is rebound to a tenant variable', async () => {
      const { set } = mockUpdate({ parameters: [{ name: 'a', type: 'string' }] });
      await put({ parameters: [{ name: 'a', type: 'string', source: 'tenantVariable', variableKey: 'api_key' }] });
      expect(set.mock.calls[0]![0]).not.toHaveProperty('version'); // cutScriptVersion owns the bump
      expect(scriptVersionsH.cuts).toHaveLength(1);
    });

    it('bumps version when a parameter is added', async () => {
      const { set } = mockUpdate({ parameters: [] });
      await put({ parameters: [{ name: 'a', type: 'string' }] });
      expect(set.mock.calls[0]![0]).not.toHaveProperty('version'); // cutScriptVersion owns the bump
      expect(scriptVersionsH.cuts).toHaveLength(1);
    });

    it('does NOT bump version when the definitions are unchanged', async () => {
      // The stored row is in the LEGACY shape (no `source`, no `required`)
      // while the request carries the schema's materialized defaults. Comparing
      // raw would report a change on every save of an untouched script.
      const { set } = mockUpdate({ parameters: [{ name: 'a', type: 'string' }] });
      await put({ parameters: [{ name: 'a', type: 'string', required: false, source: 'runtime' }] });
      expect(set.mock.calls[0]![0]).not.toHaveProperty('version');
    });

    it('does NOT bump version when parameters are omitted entirely', async () => {
      const { set } = mockUpdate({ parameters: [{ name: 'a', type: 'string' }] });
      await put({ name: 'Renamed' });
      expect(set.mock.calls[0]![0]).not.toHaveProperty('version');
    });

    it('bumps version exactly once when content and parameters both change', async () => {
      const { set } = mockUpdate({ parameters: [{ name: 'a', type: 'string' }] });
      await put({ content: 'echo bye', parameters: [{ name: 'b', type: 'string' }] });
      expect(set.mock.calls[0]![0]).not.toHaveProperty('version'); // cutScriptVersion owns the bump
      expect(scriptVersionsH.cuts).toHaveLength(1);
    });

    it('still bumps version for a content-only change', async () => {
      const { set } = mockUpdate({});
      await put({ content: 'echo bye' });
      expect(set.mock.calls[0]![0]).not.toHaveProperty('version'); // cutScriptVersion owns the bump
      expect(scriptVersionsH.cuts).toHaveLength(1);
    });

    it('rejects a colliding definition on update', async () => {
      mockUpdate({});
      const res = await put({ parameters: [{ name: 'logLevel', type: 'string' }, { name: 'LOGLEVEL', type: 'string' }] });
      expect(res.status).toBe(400);
    });

    // W01a: language / timeoutSeconds / runAs are part of what a run consumes,
    // so they move the version too. Before this wave they changed under a
    // pinned version and a pinned effect digest.
    it.each([
      ['language', { language: 'powershell' }, { language: 'bash' }],
      ['timeoutSeconds', { timeoutSeconds: 300 }, { timeoutSeconds: 900 }],
      ['runAs', { runAs: 'system' }, { runAs: 'user' }],
    ])('cuts exactly one human-origin version when %s changes', async (_field, stored, body) => {
      const { set } = mockUpdate(stored);
      expect((await put(body)).status).toBe(200);
      expect(scriptVersionsH.cuts).toHaveLength(1);
      expect(scriptVersionsH.cuts[0]!.provenance).toMatchObject({ origin: 'human' });
      expect(set.mock.calls[0]![0]).not.toHaveProperty('version');
    });

    it.each([
      ['language', { language: 'bash' }, { language: 'bash' }],
      ['timeoutSeconds', { timeoutSeconds: 900 }, { timeoutSeconds: 900 }],
      ['runAs', { runAs: 'user' }, { runAs: 'user' }],
    ])('cuts nothing when %s is resubmitted unchanged', async (_field, stored, body) => {
      mockUpdate(stored);
      expect((await put(body)).status).toBe(200);
      expect(scriptVersionsH.cuts).toEqual([]);
    });

    it('does not cut a version for a metadata-only edit', async () => {
      mockUpdate({});
      expect((await put({ description: 'new description' })).status).toBe(200);
      expect(scriptVersionsH.cuts).toEqual([]);
    });

    // #8590 — `null` = clear the mapping, absent = leave it alone.
    it('writes an explicit null exitCodeSeverityMapping (clears the mapping)', async () => {
      const { set } = mockUpdate({ exitCodeSeverityMapping: { '1': 'high' } });
      expect((await put({ exitCodeSeverityMapping: null })).status).toBe(200);
      expect(set.mock.calls[0]![0]).toHaveProperty('exitCodeSeverityMapping', null);
    });

    it('leaves exitCodeSeverityMapping untouched when the field is absent', async () => {
      const { set } = mockUpdate({ exitCodeSeverityMapping: { '1': 'high' } });
      expect((await put({ description: 'd' })).status).toBe(200);
      expect(set.mock.calls[0]![0]).not.toHaveProperty('exitCodeSeverityMapping');
    });

    it('sets exitCodeSeverityMapping when a mapping is supplied', async () => {
      const { set } = mockUpdate({});
      expect((await put({ exitCodeSeverityMapping: { '2': 'critical', '0': null } })).status).toBe(200);
      expect(set.mock.calls[0]![0]).toHaveProperty('exitCodeSeverityMapping', { '2': 'critical', '0': null });
    });

    it('returns the post-cut version number in the response body', async () => {
      mockUpdate({});
      const res = await put({ content: 'echo bye' });
      const body = (await res.json()) as { version: number };
      expect(body.version).toBe(scriptVersionsH.nextVersion);
    });
  });

  // #5129 — Strict security-pattern acknowledgement on save.
  describe('security pattern acknowledgement (#5129)', () => {
    const HKLM = 'PowerShell HKLM modification';
    const SCHTASKS = 'scheduled task creation';
    const hklmLine = "Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Contoso' -Name Enabled -Value 1";
    const schtasksLine = 'schtasks /create /tn Nightly /tr C:\\x.exe /sc daily';

    /** Mock the POST insert and hand back the captured `.values()` mock. */
    function mockCreateInsert(): { values: ReturnType<typeof vi.fn> } {
      const values = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'P', orgId: ORG_ID }]),
      });
      vi.mocked(db.insert).mockReturnValue({ values } as any);
      return { values };
    }

    /** Mock the PUT read + capture what `.set()` receives. */
    function mockUpdate(stored: Record<string, unknown>): { set: ReturnType<typeof vi.fn> } {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                id: SCRIPT_ID_1,
                name: 'S',
                content: hklmLine,
                version: 7,
                isSystem: false,
                orgId: ORG_ID,
                acknowledgedSecurityPatterns: [],
                ...stored,
              },
            ]),
          }),
          innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        }),
      } as any);
      const set = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: SCRIPT_ID_1, name: 'S', orgId: ORG_ID }]),
        }),
      });
      vi.mocked(db.update).mockReturnValue({ set } as any);
      return { set };
    }

    const post = (body: Record<string, unknown>) =>
      app.request('/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify({ name: 'P', osTypes: ['linux'], language: 'bash', ...body }),
      });

    const put = (body: unknown) =>
      app.request(`/scripts/${SCRIPT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-token' },
        body: JSON.stringify(body),
      });

    /** The details of the `script.security_acknowledgement` audit, if one was written. */
    function ackAuditDetails(): Record<string, unknown> | undefined {
      const call = vi
        .mocked(writeRouteAudit)
        .mock.calls.find((c) => (c[1] as { action?: string }).action === 'script.security_acknowledgement');
      return call ? ((call[1] as { details?: Record<string, unknown> }).details ?? {}) : undefined;
    }

    it('stores an acknowledgement the content actually matches on create', async () => {
      const { values } = mockCreateInsert();
      const res = await post({ content: hklmLine, acknowledgedSecurityPatterns: [HKLM] });

      expect(res.status).toBe(201);
      expect(values.mock.calls[0]![0]).toMatchObject({
        acknowledgedSecurityPatterns: [HKLM],
        securityAcknowledgedBy: expect.any(String),
      });
      expect(values.mock.calls[0]![0].securityAcknowledgedAt).toBeInstanceOf(Date);
    });

    it('audits the acknowledgement as its own action on create', async () => {
      mockCreateInsert();
      await post({ content: hklmLine, acknowledgedSecurityPatterns: [HKLM] });

      expect(ackAuditDetails()).toMatchObject({ acknowledged: [HKLM], added: [HKLM] });
    });

    it('rejects a description outside the agent vocabulary', async () => {
      mockCreateInsert();
      const res = await post({ content: hklmLine, acknowledgedSecurityPatterns: ['allow everything'] });

      // A typo or a probe must be a 400, never a silently-dropped approval the
      // admin believes they granted.
      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects a BASIC-level description — those are never acknowledgeable', async () => {
      mockCreateInsert();
      const res = await post({ content: 'rm -rf /', acknowledgedSecurityPatterns: ['recursive delete on root directory'] });

      expect(res.status).toBe(400);
    });

    it('drops an acknowledgement for a pattern the content does not contain', async () => {
      // The rule that stops anyone pre-acknowledging the whole vocabulary
      // once and permanently disarming Strict checking for the script.
      const { values } = mockCreateInsert();
      await post({ content: 'echo hi', acknowledgedSecurityPatterns: [HKLM, SCHTASKS] });

      expect(values.mock.calls[0]![0]).toMatchObject({
        acknowledgedSecurityPatterns: [],
        securityAcknowledgedBy: null,
        securityAcknowledgedAt: null,
      });
      expect(ackAuditDetails()).toBeUndefined();
    });

    it('stores nothing and audits nothing for an ordinary script', async () => {
      const { values } = mockCreateInsert();
      await post({ content: 'echo hi' });

      expect(values.mock.calls[0]![0]).toMatchObject({ acknowledgedSecurityPatterns: [] });
      expect(ackAuditDetails()).toBeUndefined();
    });

    it('grants an acknowledgement on update and stamps who and when', async () => {
      const { set } = mockUpdate({});
      const res = await put({ acknowledgedSecurityPatterns: [HKLM] });

      expect(res.status).toBe(200);
      expect(set.mock.calls[0]![0]).toMatchObject({
        acknowledgedSecurityPatterns: [HKLM],
        securityAcknowledgedBy: expect.any(String),
      });
      expect(ackAuditDetails()).toMatchObject({ added: [HKLM], removed: [] });
    });

    it('leaves the acknowledgement untouched on a metadata-only edit', async () => {
      // A rename must not silently revoke an approval.
      const { set } = mockUpdate({ acknowledgedSecurityPatterns: [HKLM] });
      await put({ name: 'Renamed' });

      expect(set.mock.calls[0]![0]).not.toHaveProperty('acknowledgedSecurityPatterns');
      expect(ackAuditDetails()).toBeUndefined();
    });

    it('keeps the existing approval and refuses a newly-introduced pattern on edit', async () => {
      // THE security property this design exists for. A boolean flag would
      // have let the new pattern inherit the old approval silently.
      const { set } = mockUpdate({ acknowledgedSecurityPatterns: [HKLM] });
      await put({ content: `${hklmLine}\n${schtasksLine}` });

      expect(set.mock.calls[0]![0]).not.toHaveProperty('acknowledgedSecurityPatterns');
      expect(ackAuditDetails()).toBeUndefined();
    });

    it('stores both when an edit adds a pattern and acknowledges it', async () => {
      // The positive twin of the test above: the same code path DOES record a
      // newly-introduced pattern once a human actually signs off on it, so
      // the "still blocked" result above is a real refusal and not a dead
      // branch.
      const { set } = mockUpdate({ acknowledgedSecurityPatterns: [HKLM] });
      await put({
        content: `${hklmLine}\n${schtasksLine}`,
        acknowledgedSecurityPatterns: [HKLM, SCHTASKS],
      });

      expect(set.mock.calls[0]![0]).toMatchObject({
        acknowledgedSecurityPatterns: [SCHTASKS, HKLM],
        securityAcknowledgedBy: expect.any(String),
      });
      expect(ackAuditDetails()).toMatchObject({ added: [SCHTASKS] });
    });

    it('drops a stored approval once the edit removes the risky line', async () => {
      const { set } = mockUpdate({ acknowledgedSecurityPatterns: [HKLM] });
      await put({ content: 'echo nothing risky' });

      expect(set.mock.calls[0]![0]).toMatchObject({
        acknowledgedSecurityPatterns: [],
        securityAcknowledgedBy: null,
        securityAcknowledgedAt: null,
      });
      expect(ackAuditDetails()).toMatchObject({ removed: [HKLM] });
    });

    it('treats an explicit empty array as a revoke', async () => {
      const { set } = mockUpdate({ acknowledgedSecurityPatterns: [HKLM] });
      await put({ acknowledgedSecurityPatterns: [] });

      expect(set.mock.calls[0]![0]).toMatchObject({
        acknowledgedSecurityPatterns: [],
        securityAcknowledgedBy: null,
        securityAcknowledgedAt: null,
      });
      expect(ackAuditDetails()).toMatchObject({ removed: [HKLM] });
    });

    it('rejects an unknown description on update without writing anything', async () => {
      const { set } = mockUpdate({});
      const res = await put({ acknowledgedSecurityPatterns: ['allow everything'] });

      expect(res.status).toBe(400);
      expect(set).not.toHaveBeenCalled();
    });
  });
});
