import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { alertRoutes } from './alerts';

const { sendSmsNotificationMock } = vi.hoisted(() => ({
  sendSmsNotificationMock: vi.fn()
}));

const { createTicketFromAlertMock } = vi.hoisted(() => ({
  createTicketFromAlertMock: vi.fn()
}));

vi.mock('../services/ticketService', () => ({
  createTicketFromAlert: createTicketFromAlertMock,
  TicketServiceError: class TicketServiceError extends Error {
    constructor(message: string, public status: number = 400) {
      super(message);
      this.name = 'TicketServiceError';
    }
  }
}));
const { publishEventMock } = vi.hoisted(() => ({
  publishEventMock: vi.fn().mockResolvedValue('event-1')
}));
const { permissionGate, mfaGate } = vi.hoisted(() => ({
  permissionGate: { deny: false },
  mfaGate: { deny: false }
}));

vi.mock('../services', () => ({}));

vi.mock('../services/notificationSenders/smsSender', async () => {
  const actual = await vi.importActual<typeof import('../services/notificationSenders/smsSender')>('../services/notificationSenders/smsSender');
  return {
    ...actual,
    sendSmsNotification: sendSmsNotificationMock
  };
});

vi.mock('../services/notificationSenders', async () => {
  const actual = await vi.importActual<typeof import('../services/notificationSenders')>('../services/notificationSenders');
  return {
    ...actual,
    sendSmsNotification: sendSmsNotificationMock,
    sendEmailNotification: vi.fn().mockResolvedValue({ success: true }),
    sendWebhookNotification: vi.fn().mockResolvedValue({ success: true }),
    sendPagerDutyNotification: vi.fn().mockResolvedValue({ success: true }),
    testWebhook: vi.fn().mockResolvedValue({ success: true })
  };
});

vi.mock('../services/eventBus', () => ({
  publishEvent: publishEventMock
}));

vi.mock('../services/mlFeedbackEmitters', () => ({
  emitAlertStateFeedback: vi.fn(),
  emitCorrelationFeedback: vi.fn(),
}));

vi.mock('../services/alertCooldown', () => ({
  setCooldown: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

vi.mock('../db', () => {
  const dbMock: any = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        // The channel insert chains .returning(); writeNotificationChannelConfig's
        // insert (#6379) chains .onConflictDoUpdate() instead — support both.
        returning: vi.fn(() => Promise.resolve([])),
        onConflictDoUpdate: vi.fn(() => Promise.resolve(undefined))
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
    // Channel row + config row (#6379) commit together inside db.transaction.
    // The tests run everything against the same mocked db, so the callback
    // just runs against `dbMock` itself — there is no real tx to isolate.
    transaction: vi.fn((fn: (tx: unknown) => unknown) => fn(dbMock))
  };
  return {
    db: dbMock,
    runOutsideDbContext: vi.fn((fn: () => any) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => any) => fn())
  };
});

// Phase 2 wave P2-1 (alert verdicts), Task 14 — `alerts.ts` and
// `correlations.ts` (both mounted under `alertRoutes`, ./alerts/index.ts)
// now import from `services/aiAgents/alertVerdicts`. Unmocked, the real
// module drags in `createActionIntent` (services/actionIntents/
// intentService.ts) and its own transitive graph (aiTools/aiToolSchemas,
// commandQueue, …), which this file's other partial mocks were never built
// to cover. Mocked here purely to sever that transitive chain — this suite
// doesn't exercise aiVerdict at all.
vi.mock('../services/aiAgents/alertVerdicts', () => ({
  latestVerdictsForAlerts: vi.fn(async () => new Map()),
  latestVerdictForGroup: vi.fn(async () => null),
  projectAlertAiVerdictSummary: vi.fn(),
}));

// #13532 — the stale predicate needs the real schema; alertStaleness.test.ts
// compiles it and staleAlerts.integration.test.ts runs it. Here only the wiring counts.
vi.mock('../services/alertStaleness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/alertStaleness')>()),
  staleAlertCondition: () => ({ op: 'stale' }),
  staleAlertFilter: (stale: boolean) => ({ op: stale ? 'stale' : 'notStale' }),
  staleAlertColumn: () => ({ op: 'staleColumn' }),
  isAlertStale: vi.fn(async () => false),
}));
vi.mock('../db/schema', () => ({
  alertCorrelationGroups: {
    id: 'alertCorrelationGroups.id',
    status: 'alertCorrelationGroups.status',
    memberCount: 'alertCorrelationGroups.memberCount',
    noiseReductionPercent: 'alertCorrelationGroups.noiseReductionPercent',
  },
  alertCorrelationMembers: {
    alertId: 'alertCorrelationMembers.alertId',
    groupId: 'alertCorrelationMembers.groupId',
    role: 'alertCorrelationMembers.role',
  },
  alertRules: {},
  alertTemplates: {},
  alerts: {},
  notificationChannels: {},
  notificationChannelConfigs: {},
  escalationPolicies: {},
  alertNotifications: {},
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    hostname: 'devices.hostname',
  },
  organizations: {},
  partners: {},
  users: {
    id: 'users.id',
    name: 'users.name',
  }
}));

vi.mock('../middleware/auth', async () => ({
  // Real implementation (single source of truth for site-allowlist semantics) —
  // the create-ticket site gate resolves through it via tickets/siteScope.ts.
  siteAccessCheck: (await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')).siteAccessCheck,
  // The channel-test route wraps its writes in withAuthDbAccessContext, which
  // derives the DB access context from auth via dbAccessContextFromAuth. The
  // db mock's withDbAccessContext ignores the context, so a passthrough stub
  // is enough to keep the import from failing.
  dbAccessContextFromAuth: (auth: any) => auth,
  withAuthDbAccessContext: (_auth: any, fn: () => Promise<unknown>) => fn(),
  authMiddleware: vi.fn((c: any, next: any) => {
    // Opt-in site restriction on the AUTH context (deviceInSiteScope reads
    // auth.allowedSiteIds, unlike the list narrowing which reads permissions).
    const restrictAuth = c.req.header('x-auth-allowed-sites');
    c.set('auth', {
      scope: 'organization',
      orgId: '11111111-1111-1111-1111-111111111111',
      partnerId: null,
      user: { id: 'user-123', email: 'test@example.com' },
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111',
      allowedSiteIds: restrictAuth === undefined
        ? undefined
        : (restrictAuth === '__empty__' ? [] : restrictAuth.split(','))
    });
    // NOTE: authMiddleware does NOT populate `permissions` in production — only
    // requirePermission does. Keep it out here so a route relying on permissions
    // for site-scoping but lacking a permission gate fails its tests (not masks).
    return next();
  }),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => {
    if (permissionGate.deny) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    const restrict = c.req.header('x-restrict-site');
    c.set('permissions', restrict ? {
      permissions: [{ resource: 'devices', action: 'read' }],
      partnerId: null,
      orgId: '11111111-1111-1111-1111-111111111111',
      roleId: 'role-1',
      scope: 'organization',
      allowedSiteIds: restrict === '__empty__' ? [] : [restrict],
    } : {});
    return next();
  }),
  requireMfa: vi.fn(() => (c: any, next: any) => {
    if (mfaGate.deny) {
      return c.json({ error: 'MFA required' }, 403);
    }
    return next();
  })
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';

// getNotificationChannelWithOrgCheck (routes/alerts/helpers.ts) now resolves
// through getNotificationChannelWithConfig / selectNotificationChannelsWithConfig
// (services/notificationChannelConfig.ts, #6379), which chains
// .from().leftJoin().where().orderBy().$dynamic().limit(1) instead of the old
// bare .from().where().limit(1). This builds a db.select() mockReturnValueOnce
// payload with that shape so single-channel lookups keep working; `rows` is
// what the terminal .limit() resolves to.
function channelLookupChain(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      leftJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            $dynamic: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue(rows)
            })
          })
        })
      })
    })
  } as any;
}

describe('alert routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks resets call history but NOT queued mockReturnValueOnce
    // values. Tests set precise per-call db.select/insert/update/delete queues;
    // if a prior test queues a different number of calls than its code consumes
    // (e.g. after a dispatcher refactor changes the call count), the leftover
    // queue leaks into the next test. mockReset() flushes the once-queue, then
    // we re-install the chainable defaults from the vi.mock factory.
    vi.mocked(db.select).mockReset().mockImplementation((() => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve([]) }),
        // getNotificationChannelWithConfig / the channel list route (#6379)
        // chain .leftJoin() right after .from() when not otherwise queued.
        leftJoin: () => ({
          where: () => ({
            orderBy: () => ({ $dynamic: () => ({ limit: () => Promise.resolve([]) }) }),
          }),
        }),
      })
    })) as any);
    vi.mocked(db.insert).mockReset().mockImplementation((() => ({
      values: () => ({
        returning: () => Promise.resolve([]),
        // writeNotificationChannelConfig's insert (#6379) chains this instead.
        onConflictDoUpdate: () => Promise.resolve(undefined)
      })
    })) as any);
    vi.mocked(db.update).mockReset().mockImplementation((() => ({
      set: () => ({ where: () => ({ returning: () => Promise.resolve([]) }) })
    })) as any);
    vi.mocked(db.delete).mockReset().mockImplementation((() => ({
      where: () => Promise.resolve()
    })) as any);
    permissionGate.deny = false;
    mfaGate.deny = false;
    sendSmsNotificationMock.mockResolvedValue({
      success: true,
      sentCount: 1,
      failedCount: 0
    });
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      // Opt-in site restriction on the AUTH context (deviceInSiteScope reads
      // auth.allowedSiteIds, unlike the list narrowing which reads permissions).
      const restrictAuth = c.req.header('x-auth-allowed-sites');
      c.set('auth', {
        scope: 'organization',
        orgId: '11111111-1111-1111-1111-111111111111',
        partnerId: null,
        user: { id: 'user-123', email: 'test@example.com' },
        accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
        canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111',
        allowedSiteIds: restrictAuth === undefined
          ? undefined
          : (restrictAuth === '__empty__' ? [] : restrictAuth.split(','))
      });
      // permissions is populated by requirePermission (mirrors prod), not here.
      return next();
    });
    app = new Hono();
    app.route('/alerts', alertRoutes);
  });

  describe('GET /alerts', () => {
    it('should list alerts with pagination', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              leftJoin: vi.fn().mockReturnValue({
                // organizations join (org column in fleet view) chains onto the same object
                leftJoin: vi.fn().mockImplementation(function (this: unknown) { return this; }),
                where: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                      offset: vi.fn().mockResolvedValue([
                        {
                          id: 'alert-1',
                          status: 'active',
                          severity: 'high',
                          title: 'CPU usage high',
                          message: 'CPU over threshold',
                          context: {
                            source: 'metric_anomaly',
                            anomalyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                            metricName: 'cpu.usage',
                            metricType: 'gauge',
                            anomalyType: 'spike',
                            observedValue: 97.3,
                            baselineValue: 42.1,
                            confidence: 0.92,
                            score: 8.4,
                            modelVersion: 'rollup-v0',
                          },
                          deviceHostname: 'device-1',
                          ruleName: 'CPU Alert',
                          orgName: 'Acme Corp'
                        }
                      ])
                    })
                  })
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{
                alertId: 'alert-1',
                groupId: 'group-1',
                role: 'root',
                groupStatus: 'open',
                memberCount: 3,
                noiseReductionPercent: 67
              }])
            })
          })
        } as any);

      const res = await app.request('/alerts', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].severity).toBe('high');
      expect(body.data[0].contextData).toEqual(expect.objectContaining({
        source: 'metric_anomaly',
        anomalyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        metricName: 'cpu.usage',
      }));
      expect(body.data[0].anomalyContext).toEqual(expect.objectContaining({
        source: 'metric_anomaly',
        anomalyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        metricName: 'cpu.usage',
        anomalyType: 'spike',
        confidence: 0.92,
      }));
      expect(body.data[0]).toEqual(expect.objectContaining({
        correlationGroupId: 'group-1',
        correlationChildCount: 2,
        noiseReductionPercent: 67
      }));
      // The organizations join surfaces orgName for the fleet-view org column.
      expect(body.data[0].orgName).toBe('Acme Corp');
      expect(body.pagination.total).toBe(1);
    });

    it('resolves acknowledgedBy/resolvedBy to display names (#3966)', async () => {
      // The drawer used to print the raw user UUID because the list response
      // carried only the id. The list must now carry a name alongside it, and
      // the users lookup must run under system scope — `users` RLS hides
      // partner-level staff (org_id NULL) from org-scoped callers.
      const dbModule = await import('../db');
      const withSystemSpy = vi.mocked(dbModule.withSystemDbAccessContext);
      withSystemSpy.mockClear();

      const ackUserId = '9cea2f85-2da1-445d-88cc-7c404d7504c4';
      const resolveUserId = '1f0e3f2c-9a2b-4c7d-9f10-8f6a2b3c4d5e';
      let usersWhere: any;

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              leftJoin: vi.fn().mockReturnValue({
                leftJoin: vi.fn().mockImplementation(function (this: unknown) { return this; }),
                where: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                      offset: vi.fn().mockResolvedValue([
                        {
                          id: 'alert-1',
                          status: 'resolved',
                          severity: 'high',
                          title: 'CPU usage high',
                          acknowledgedBy: ackUserId,
                          resolvedBy: resolveUserId,
                          deviceHostname: 'device-1'
                        }
                      ])
                    })
                  })
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation((where: unknown) => {
              usersWhere = where;
              return Promise.resolve([
                { id: ackUserId, name: 'Breeze Admin' },
                { id: resolveUserId, name: 'Dana Tech' }
              ]);
            })
          })
        } as any);

      const res = await app.request('/alerts', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0]).toEqual(expect.objectContaining({
        acknowledgedBy: ackUserId,
        acknowledgedByName: 'Breeze Admin',
        resolvedBy: resolveUserId,
        resolvedByName: 'Dana Tech'
      }));
      // Both ids go out in ONE batched lookup, not per-row. This file stubs
      // db/schema with plain strings, so the column renders as a bind param —
      // the `"users"."id" in (...)` column assertion lives in
      // routes/alerts/actorNames.test.ts, which uses the real schema.
      const compiled = new PgDialect().sqlToQuery(usersWhere);
      expect(compiled.sql).toMatch(/in \(/);
      expect(compiled.params).toEqual(expect.arrayContaining([ackUserId, resolveUserId]));
      expect(withSystemSpy).toHaveBeenCalledTimes(1);
    });

    it('omits the actor-name lookup entirely when no alert has an actor id', async () => {
      // A page of untouched alerts must not pay for a users round trip.
      const usersSelect = vi.fn();
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              leftJoin: vi.fn().mockReturnValue({
                leftJoin: vi.fn().mockImplementation(function (this: unknown) { return this; }),
                where: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                      offset: vi.fn().mockResolvedValue([
                        {
                          id: 'alert-1',
                          status: 'active',
                          severity: 'low',
                          title: 'Disk warning',
                          acknowledgedBy: null,
                          resolvedBy: null
                        }
                      ])
                    })
                  })
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        .mockImplementationOnce(usersSelect as any);

      const res = await app.request('/alerts', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(usersSelect).not.toHaveBeenCalled();
      expect(body.data[0]).toEqual(expect.objectContaining({
        acknowledgedByName: null,
        resolvedByName: null
      }));
    });

    it('should filter alerts by status and severity', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              leftJoin: vi.fn().mockReturnValue({
                // organizations join (org column in fleet view) chains onto the same object
                leftJoin: vi.fn().mockImplementation(function (this: unknown) { return this; }),
                where: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                      offset: vi.fn().mockResolvedValue([
                        {
                          id: 'alert-2',
                          status: 'acknowledged',
                          severity: 'critical',
                          title: 'Disk failure',
                          message: 'Disk error',
                          deviceHostname: 'device-2',
                          ruleName: 'Disk Alert'
                        }
                      ])
                    })
                  })
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([])
            })
          })
        } as any);

      const res = await app.request('/alerts?status=acknowledged&severity=critical', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].status).toBe('acknowledged');
      expect(body.data[0].severity).toBe('critical');
    });

    it('returns 403 when a site-restricted caller filters to an out-of-scope device', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '22222222-2222-2222-2222-222222222222',
              siteId: '33333333-3333-3333-3333-333333333333'
            }])
          })
        })
      } as any);

      const res = await app.request('/alerts?deviceId=22222222-2222-2222-2222-222222222222', {
        method: 'GET',
        headers: {
          Authorization: 'Bearer token',
          'x-restrict-site': '11111111-1111-1111-1111-111111111111'
        }
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Device not found or access denied' });
    });

    it('excludes org-wide alerts from site-restricted list queries', async () => {
      let listWhere: any;
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: 0 }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              leftJoin: vi.fn().mockReturnValue({
                // organizations join (org column in fleet view) chains onto the same object
                leftJoin: vi.fn().mockImplementation(function (this: unknown) { return this; }),
                where: vi.fn().mockImplementation((cond: any) => {
                  listWhere = cond;
                  return {
                    orderBy: vi.fn().mockReturnValue({
                      limit: vi.fn().mockReturnValue({
                        offset: vi.fn().mockResolvedValue([])
                      })
                    })
                  };
                })
              })
            })
          })
        } as any);

      const res = await app.request('/alerts', {
        method: 'GET',
        headers: {
          Authorization: 'Bearer token',
          'x-restrict-site': '11111111-1111-1111-1111-111111111111'
        }
      });

      expect(res.status).toBe(200);
      const sqlText = new PgDialect().sqlToQuery(listWhere).sql.toLowerCase();
      expect(sqlText).toMatch(/is null and\s+is not null and/);
      expect(sqlText).toMatch(/in \(/); // still narrows device-bound alerts by site
    });

    it('returns no alerts to a caller restricted to zero sites', async () => {
      let listWhere: any;
      let listQueried = false;
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: 0 }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              leftJoin: vi.fn().mockReturnValue({
                // organizations join (org column in fleet view) chains onto the same object
                leftJoin: vi.fn().mockImplementation(function (this: unknown) { return this; }),
                where: vi.fn().mockImplementation((cond: any) => {
                  listWhere = cond;
                  listQueried = true;
                  return {
                    orderBy: vi.fn().mockReturnValue({
                      limit: vi.fn().mockReturnValue({
                        offset: vi.fn().mockResolvedValue([])
                      })
                    })
                  };
                })
              })
            })
          })
        } as any);

      const res = await app.request('/alerts', {
        method: 'GET',
        headers: {
          Authorization: 'Bearer token',
          'x-restrict-site': '__empty__'
        }
      });

      expect(res.status).toBe(200);
      expect(listQueried).toBe(true); // did NOT short-circuit to an empty list
      const sqlText = new PgDialect().sqlToQuery(listWhere).sql.toLowerCase();
      expect(sqlText).toContain('false'); // empty site ceiling denies every owner
    });

    it('excludes dismissed alerts by default when no status filter is given', async () => {
      // Dismissed alerts are permanently closed; an unfiltered list must not
      // surface them (the dashboard + main Alerts page rely on this).
      let listWhere: any;
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 0 }]) })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              leftJoin: vi.fn().mockReturnValue({
                // organizations join (org column in fleet view) chains onto the same object
                leftJoin: vi.fn().mockImplementation(function (this: unknown) { return this; }),
                where: vi.fn().mockImplementation((cond: any) => {
                  listWhere = cond;
                  return { orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue([]) }) }) };
                })
              })
            })
          })
        } as any);

      const res = await app.request('/alerts', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const query = new PgDialect().sqlToQuery(listWhere);
      // Rendered as a parameterized `status <> $n`; the value lives in params.
      expect(query.sql.toLowerCase()).toContain('<>');
      expect(query.params).toContain('dismissed'); // default exclusion present
    });

    it('accepts a comma-separated status list and filters to exactly those statuses', async () => {
      // The dashboard Recent Alerts widget requests ?status=active,acknowledged.
      let listWhere: any;
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 0 }]) })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              leftJoin: vi.fn().mockReturnValue({
                // organizations join (org column in fleet view) chains onto the same object
                leftJoin: vi.fn().mockImplementation(function (this: unknown) { return this; }),
                where: vi.fn().mockImplementation((cond: any) => {
                  listWhere = cond;
                  return { orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ offset: vi.fn().mockResolvedValue([]) }) }) };
                })
              })
            })
          })
        } as any);

      const res = await app.request('/alerts?status=active,acknowledged', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const query = new PgDialect().sqlToQuery(listWhere);
      expect(query.sql.toLowerCase()).toMatch(/in \(/); // inArray over the two statuses
      expect(query.params).toEqual(expect.arrayContaining(['active', 'acknowledged']));
      expect(query.params).not.toContain('dismissed'); // explicit filter replaces the default exclusion
    });

    it('rejects a status list containing an unknown value (400)', async () => {
      const res = await app.request('/alerts?status=active,bogus', { method: 'GET', headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /alerts/:id/acknowledge', () => {
    it('should acknowledge an active alert', async () => {
      const alertId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                id: alertId,
                orgId: '11111111-1111-1111-1111-111111111111',
                status: 'active'
              }
            ])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([
              {
                id: alertId,
                status: 'acknowledged',
                acknowledgedBy: 'user-123'
              }
            ])
          })
        })
      } as any);

      const res = await app.request(`/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('acknowledged');
      expect(body.acknowledgedBy).toBe('user-123');
    });
  });

  describe('POST /alerts/:id/resolve', () => {
    it('should resolve an alert with a note', async () => {
      const alertId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                id: alertId,
                orgId: '11111111-1111-1111-1111-111111111111',
                status: 'active'
              }
            ])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([
              {
                id: alertId,
                status: 'resolved',
                resolvedBy: 'user-123',
                resolutionNote: 'Issue fixed'
              }
            ])
          })
        })
      } as any);

      const res = await app.request(`/alerts/${alertId}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ note: 'Issue fixed' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('resolved');
      expect(body.resolutionNote).toBe('Issue fixed');
    });
  });

  describe('GET /alerts/summary', () => {
    it('should return severity and status breakdowns', async () => {
      const groupByMock1 = vi.fn().mockResolvedValue([
        { severity: 'critical', count: 2 },
        { severity: 'high', count: 1 }
      ]);
      const whereMock1 = vi.fn().mockReturnValue({ groupBy: groupByMock1 });
      const groupByMock2 = vi.fn().mockResolvedValue([
        { status: 'active', count: 2 },
        { status: 'resolved', count: 1 }
      ]);
      const whereMock2 = vi.fn().mockReturnValue({ groupBy: groupByMock2 });

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({ where: whereMock1 })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({ where: whereMock2 })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 3 }]) })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                groupBy: vi.fn().mockResolvedValue([{ severity: 'critical', count: 3 }])
              })
            })
          })
        } as any);

      const res = await app.request('/alerts/summary', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.bySeverity.critical).toBe(2);
      expect(body.bySeverity.high).toBe(1);
      expect(body.bySeverity.medium).toBe(0);
      expect(body.byStatus.active).toBe(2);
      expect(body.byStatus.resolved).toBe(1);
      expect(body.byStatus.acknowledged).toBe(0);
      expect(body.openBySeverity).toEqual({ critical: 3, high: 0, medium: 0, low: 0, info: 0 });
      expect(body.total).toBe(3);
    });
  });

  describe('retired alert rule writes', () => {
    it.each([
      ['POST', '/alerts/rules'],
      ['PUT', '/alerts/rules/55555555-5555-5555-5555-555555555555'],
    ])('returns 410 for %s even with cross-org notification bindings', async (method, path) => {
      const res = await app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          templateId: '44444444-4444-4444-4444-444444444444',
          notificationChannelIds: ['22222222-2222-2222-2222-222222222222']
        })
      });

      expect(res.status).toBe(410);
      const body = await res.json();
      expect(body.error).toContain('retired');
      expect(body.message).toContain('/api/v1/monitor-definitions');
      expect(db.select).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
    });
  });

  describe('notification channel webhook validation', () => {
    it('encrypts and redacts credential-bearing channel config on create', async () => {
      // Channel row and its config row (#6379) commit inside db.transaction:
      // .insert(notificationChannels).values(...).returning() first, then
      // writeNotificationChannelConfig's .insert(notificationChannelConfigs)
      // .values({channelId, config}).onConflictDoUpdate(...).
      const configValuesFn = vi.fn((_vals: any) => ({
        onConflictDoUpdate: vi.fn(() => Promise.resolve(undefined))
      }));
      vi.mocked(db.insert)
        .mockReturnValueOnce({
          values: vi.fn((_values: any) => ({
            returning: vi.fn(() => Promise.resolve([{
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              orgId: '11111111-1111-1111-1111-111111111111',
              name: 'PagerDuty',
              type: 'pagerduty',
              enabled: true,
              createdAt: new Date(),
              updatedAt: new Date()
            }]))
          }))
        } as any)
        .mockReturnValueOnce({ values: configValuesFn } as any);

      const res = await app.request('/alerts/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'PagerDuty',
          type: 'pagerduty',
          config: { routingKey: 'pd-routing-key' },
          enabled: true
        })
      });

      expect(res.status).toBe(201);
      const configValues = configValuesFn.mock.calls[0]?.[0];
      expect(configValues.channelId).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
      expect(configValues.config.routingKey).not.toBe('pd-routing-key');
      expect(String(configValues.config.routingKey)).toMatch(/^enc:v1:/);
      const body = await res.json();
      expect(JSON.stringify(body)).not.toContain('pd-routing-key');
      expect(body.config.routingKey).toEqual({
        redacted: true,
        hasSecret: true,
        masked: '********'
      });
    });

    it('requires permission and MFA for channel mutations', async () => {
      permissionGate.deny = true;
      const deniedPermission = await app.request('/alerts/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'PagerDuty',
          type: 'pagerduty',
          config: { routingKey: 'pd-routing-key' },
          enabled: true
        })
      });
      expect(deniedPermission.status).toBe(403);

      permissionGate.deny = false;
      mfaGate.deny = true;
      const deniedMfa = await app.request('/alerts/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'PagerDuty',
          type: 'pagerduty',
          config: { routingKey: 'pd-routing-key' },
          enabled: true
        })
      });
      expect(deniedMfa.status).toBe(403);
    });

    it('rejects creating a webhook channel with an unsafe URL', async () => {
      const res = await app.request('/alerts/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Unsafe webhook',
          type: 'webhook',
          config: { url: 'http://127.0.0.1/webhook' },
          enabled: true
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('Invalid webhook channel configuration');
    });

    it('rejects updating a webhook channel with an unsafe URL', async () => {
      const channelId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      vi.mocked(db.select).mockReturnValueOnce(channelLookupChain([{
        id: channelId,
        orgId: '11111111-1111-1111-1111-111111111111',
        type: 'webhook',
        config: { url: 'https://hooks.example.com/existing' }
      }]));

      const res = await app.request(`/alerts/channels/${channelId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          config: { url: 'http://169.254.169.254/latest/meta-data' }
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('Invalid webhook channel configuration');
    });

    it('does not return decrypted webhook URLs from channel test details', async () => {
      const channelId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      vi.mocked(db.select).mockReturnValueOnce(channelLookupChain([{
        id: channelId,
        orgId: '11111111-1111-1111-1111-111111111111',
        name: 'Webhook',
        type: 'webhook',
        config: { url: 'https://hooks.example.com/token/secret-token' }
      }]));

      const res = await app.request(`/alerts/channels/${channelId}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(JSON.stringify(body)).not.toContain('secret-token');
      expect(body.testResult.details.url).toEqual({
        redacted: true,
        hasSecret: true,
        masked: '********'
      });
    });
  });

  describe('notification channel pushover inheritance', () => {
    it('runs partner lookup under system scope when testing a pushover channel with blank tokens', async () => {
      const dbModule = await import('../db');
      const withSystemSpy = vi.mocked(dbModule.withSystemDbAccessContext);
      const runOutsideSpy = vi.mocked(dbModule.runOutsideDbContext);
      withSystemSpy.mockClear();
      runOutsideSpy.mockClear();

      const channelId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      const orgId = '11111111-1111-1111-1111-111111111111';
      // 1) Channel lookup (request scope, returns the saved channel with blank token/user)
      // 2) Org lookup (under system scope, returns partnerId)
      // 3) Partner lookup (under system scope, returns notifications settings)
      vi.mocked(db.select)
        .mockReturnValueOnce(channelLookupChain([{
          id: channelId,
          orgId,
          name: 'Pushover',
          type: 'pushover',
          config: { token: '', user: '' }
        }]))
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-1' }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                settings: {
                  notifications: {
                    pushoverAppToken: 'inherited-app-token',
                    pushoverDefaultUser: 'inherited-user-key'
                  }
                }
              }])
            })
          })
        } as any);

      const sendersModule = await import('../services/notificationSenders');
      const sendPushoverMock = vi.spyOn(sendersModule, 'sendPushoverNotification')
        .mockResolvedValue({ success: true, statusCode: 200, request: 'req-1' } as any);

      const res = await app.request(`/alerts/channels/${channelId}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.testResult.success).toBe(true);
      // Partner lookup must have escaped the request DB context and used system scope.
      expect(runOutsideSpy).toHaveBeenCalled();
      expect(withSystemSpy).toHaveBeenCalled();
      // Inherited token + user reached the sender (would have been blank without
      // the system-scope lookup for an org-tier caller without partner-read RLS).
      expect(sendPushoverMock).toHaveBeenCalledWith(
        expect.objectContaining({ token: 'inherited-app-token', user: 'inherited-user-key' }),
        expect.anything()
      );

      sendPushoverMock.mockRestore();
    });

    it('decrypts the partner Pushover defaults before a channel test sends with them', async () => {
      const priorKey = process.env.APP_ENCRYPTION_KEY;
      process.env.APP_ENCRYPTION_KEY = 'alerts-route-test-key-material';
      try {
        const { encryptSecret } = await import('../services/secretCrypto');
        const channelId = 'ffffffff-ffff-4fff-8fff-fffffffffffe';
        vi.mocked(db.select)
          .mockReturnValueOnce(channelLookupChain([{
            id: channelId,
            orgId: '11111111-1111-1111-1111-111111111111',
            name: 'Pushover',
            type: 'pushover',
            config: { token: '', user: '' }
          }]))
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-1' }])
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{
                  settings: {
                    notifications: {
                      pushoverAppToken: encryptSecret('sealed-app-token', { aad: 'partners.settings' }),
                      pushoverDefaultUser: encryptSecret('sealed-user-key'),
                    }
                  }
                }])
              })
            })
          } as any);

        const sendersModule = await import('../services/notificationSenders');
        const sendPushoverMock = vi.spyOn(sendersModule, 'sendPushoverNotification')
          .mockResolvedValue({ success: true, statusCode: 200, request: 'req-1' } as any);

        const res = await app.request(`/alerts/channels/${channelId}/test`, {
          method: 'POST',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        expect(sendPushoverMock).toHaveBeenCalledWith(
          expect.objectContaining({ token: 'sealed-app-token', user: 'sealed-user-key' }),
          expect.anything()
        );
        sendPushoverMock.mockRestore();
      } finally {
        if (priorKey === undefined) delete process.env.APP_ENCRYPTION_KEY;
        else process.env.APP_ENCRYPTION_KEY = priorKey;
      }
    });

    it('rejects creating a pushover channel when both channel and partner have no token', async () => {
      // partner lookup returns no notifications config
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-1' }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ settings: { notifications: {} } }])
            })
          })
        } as any);

      const res = await app.request('/alerts/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Blank Pushover',
          type: 'pushover',
          config: { token: '', user: '' },
          enabled: true
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('Invalid pushover channel configuration');
      expect(body.details.join(' ')).toMatch(/pushoverAppToken|no token/);
    });
  });

  describe('notification channel sms behavior', () => {
    it('rejects creating an sms channel with invalid phone numbers', async () => {
      const res = await app.request('/alerts/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Invalid SMS',
          type: 'sms',
          config: { phoneNumbers: ['12345'] },
          enabled: true
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('Invalid sms channel configuration');
    });

    it('uses sms sender when testing an sms channel', async () => {
      const smsChannelId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      vi.mocked(db.select).mockReturnValueOnce(channelLookupChain([{
        id: smsChannelId,
        orgId: '11111111-1111-1111-1111-111111111111',
        name: 'Primary SMS',
        type: 'sms',
        config: { phoneNumbers: ['+15551234567'] }
      }]));

      sendSmsNotificationMock.mockResolvedValueOnce({
        success: true,
        sentCount: 1,
        failedCount: 0
      });

      const res = await app.request(`/alerts/channels/${smsChannelId}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(sendSmsNotificationMock).toHaveBeenCalledTimes(1);
      const body = await res.json();
      expect(body.testResult.success).toBe(true);
      expect(body.testResult.message).toContain('Test SMS sent');
    });
  });

  describe('notification channel test endpoint — unsupported types', () => {
    it('returns 501 with a renderable error when channel.type has no handler', async () => {
      const unsupportedChannelId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      // Simulate deploy drift: DB row has a `type` value the switch does not handle.
      vi.mocked(db.select).mockReturnValueOnce(channelLookupChain([{
        id: unsupportedChannelId,
        orgId: '11111111-1111-1111-1111-111111111111',
        name: 'Future channel type',
        // Cast through unknown: this value isn't in the TS enum on purpose.
        type: 'discord' as unknown as 'email',
        config: {}
      }]));

      const res = await app.request(`/alerts/channels/${unsupportedChannelId}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(501);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(typeof body.error).toBe('string');
      expect(body.error).toContain('discord');
    });
  });

  describe('notification channel test endpoint — persists last_tested_at/status (#720)', () => {
    it('persists lastTestedAt and lastTestStatus after a successful test', async () => {
      const channelId = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';

      // Channel lookup via getNotificationChannelWithOrgCheck
      vi.mocked(db.select).mockReturnValueOnce(channelLookupChain([{
        id: channelId,
        orgId: '11111111-1111-1111-1111-111111111111',
        name: 'Email Test',
        type: 'email',
        config: { recipients: ['test@example.com'] }
      }]));

      // Capture what .set() receives so we can assert on it
      let capturedSetPayload: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn((payload: Record<string, unknown>) => {
          capturedSetPayload = payload;
          return {
            where: vi.fn(() => Promise.resolve())
          };
        })
      } as any);

      const res = await app.request(`/alerts/channels/${channelId}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.testResult.success).toBe(true);

      // update() must have been called to persist the test outcome
      expect(db.update).toHaveBeenCalledTimes(1);
      expect(capturedSetPayload).toBeDefined();
      expect(capturedSetPayload!.lastTestedAt).toBeInstanceOf(Date);
      expect(capturedSetPayload!.lastTestStatus).toBe('success');
    });

    it('persists lastTestStatus as "failed" when the test notification fails', async () => {
      const channelId = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';

      // Channel lookup — email channel with no recipients configured
      vi.mocked(db.select).mockReturnValueOnce(channelLookupChain([{
        id: channelId,
        orgId: '11111111-1111-1111-1111-111111111111',
        name: 'Empty Email',
        type: 'email',
        config: {}
      }]));

      let capturedSetPayload: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn((payload: Record<string, unknown>) => {
          capturedSetPayload = payload;
          return {
            where: vi.fn(() => Promise.resolve())
          };
        })
      } as any);

      const res = await app.request(`/alerts/channels/${channelId}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.testResult.success).toBe(false);

      expect(db.update).toHaveBeenCalledTimes(1);
      expect(capturedSetPayload).toBeDefined();
      expect(capturedSetPayload!.lastTestedAt).toBeInstanceOf(Date);
      expect(capturedSetPayload!.lastTestStatus).toBe('failed');
    });

    it('does not surface a DB persist failure to the client — test result is still HTTP 200', async () => {
      const channelId = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4';

      // Channel lookup via getNotificationChannelWithOrgCheck
      vi.mocked(db.select).mockReturnValueOnce(channelLookupChain([{
        id: channelId,
        orgId: '11111111-1111-1111-1111-111111111111',
        name: 'Email Test',
        type: 'email',
        config: { recipients: ['test@example.com'] }
      }]));

      // Make the persist update throw a transient DB error
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn(() => ({
          where: vi.fn(() => Promise.reject(new Error('connection timeout')))
        }))
      } as any);

      const res = await app.request(`/alerts/channels/${channelId}/test`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      // The persist failure must not surface to the client — response is still 200
      // with the correct testResult reflecting the successful send.
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.testResult.success).toBe(true);
    });

    it('includes lastTestedAt and lastTestStatus in the channel list response', async () => {
      const testedAt = new Date('2026-05-15T10:00:00.000Z');

      // Count query
      vi.mocked(db.select)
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
                      id: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3',
                      orgId: '11111111-1111-1111-1111-111111111111',
                      name: 'Email',
                      type: 'email',
                      config: { recipients: ['ops@example.com'] },
                      enabled: true,
                      lastTestedAt: testedAt,
                      lastTestStatus: 'success',
                      createdAt: testedAt,
                      updatedAt: testedAt
                    }])
                  })
                })
              })
            })
          })
        } as any);

      const res = await app.request('/alerts/channels', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      const ch = body.data[0];
      expect(ch.lastTestedAt).toBe(testedAt.toISOString());
      expect(ch.lastTestStatus).toBe('success');
    });
  });

  describe('POST /alerts/:id/create-ticket', () => {
    const ALERT_ID = '3f2f1d8e-1111-4222-8333-444455556666';

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('creates a linked ticket via ticketService', async () => {
      // Alert visibility check (getAlertWithOrgCheck) returns a visible alert
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: ALERT_ID,
              orgId: '11111111-1111-1111-1111-111111111111',
              status: 'active',
              title: 'High CPU',
              severity: 'high'
            }])
          })
        })
      } as any);
      createTicketFromAlertMock.mockResolvedValue({ id: 't-9', internalNumber: 'T-2026-0042' });

      const res = await app.request(`/alerts/${ALERT_ID}/create-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data.internalNumber).toBe('T-2026-0042');
      expect(createTicketFromAlertMock).toHaveBeenCalledWith(
        ALERT_ID,
        expect.objectContaining({ userId: 'user-123' }),
        expect.any(Object)
      );
    });

    it('returns 404 when the alert is not visible to the caller', async () => {
      // Alert visibility check returns nothing (out of scope)
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/alerts/${ALERT_ID}/create-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Alert not found');
      expect(createTicketFromAlertMock).not.toHaveBeenCalled();
    });

    it('passes optional overrides through to the service', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: ALERT_ID,
              orgId: '11111111-1111-1111-1111-111111111111',
              status: 'active'
            }])
          })
        })
      } as any);
      createTicketFromAlertMock.mockResolvedValue({ id: 't-10', internalNumber: 'T-2026-0043' });

      const res = await app.request(`/alerts/${ALERT_ID}/create-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject: 'Custom subject', description: 'RCA note draft', priority: 'urgent' })
      });

      expect(res.status).toBe(201);
      expect(createTicketFromAlertMock).toHaveBeenCalledWith(
        ALERT_ID,
        expect.objectContaining({ userId: 'user-123' }),
        expect.objectContaining({ subject: 'Custom subject', description: 'RCA note draft', priority: 'urgent' })
      );
    });

    it('rejects overlong ticket descriptions', async () => {
      const res = await app.request(`/alerts/${ALERT_ID}/create-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'x'.repeat(5001) })
      });

      expect(res.status).toBe(400);
      expect(createTicketFromAlertMock).not.toHaveBeenCalled();
    });

    it('returns 404 for out-of-site alert devices (site-restricted caller)', async () => {
      // Alert visibility check returns an alert bound to a device...
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: ALERT_ID,
              orgId: '11111111-1111-1111-1111-111111111111',
              deviceId: 'device-1',
              status: 'active'
            }])
          })
        })
      } as any);
      // ...whose site is outside the caller's allowlist.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ siteId: 'site-OTHER' }])
          })
        })
      } as any);

      const res = await app.request(`/alerts/${ALERT_ID}/create-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-auth-allowed-sites': 'site-1' },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Alert not found');
      expect(createTicketFromAlertMock).not.toHaveBeenCalled();
    });

    it('creates the ticket when the alert device is inside the caller site scope', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: ALERT_ID,
              orgId: '11111111-1111-1111-1111-111111111111',
              deviceId: 'device-1',
              status: 'active'
            }])
          })
        })
      } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ siteId: 'site-1' }])
          })
        })
      } as any);
      createTicketFromAlertMock.mockResolvedValue({ id: 't-11', internalNumber: 'T-2026-0044' });

      const res = await app.request(`/alerts/${ALERT_ID}/create-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-auth-allowed-sites': 'site-1' },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(201);
      expect(createTicketFromAlertMock).toHaveBeenCalledWith(
        ALERT_ID,
        expect.objectContaining({ userId: 'user-123' }),
        expect.any(Object)
      );
    });

    it('maps TicketServiceError status through (e.g. 404 alert not found in service)', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: ALERT_ID,
              orgId: '11111111-1111-1111-1111-111111111111',
              status: 'active'
            }])
          })
        })
      } as any);

      const { TicketServiceError } = await import('../services/ticketService');
      createTicketFromAlertMock.mockRejectedValue(new TicketServiceError('Organization not found', 404));

      const res = await app.request(`/alerts/${ALERT_ID}/create-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Organization not found');
    });
  });
});
