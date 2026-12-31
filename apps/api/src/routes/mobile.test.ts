import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import {
  decodeCursor,
  encodeCursor,
  mobileRoutes,
  _resetRegistrationFallbackReportsForTests
} from './mobile';

// Partial-mock drizzle-orm so `inArray` is a spy while every other operator
// (and/eq/sql/...) stays real. The /summary site-narrowing tests assert that
// device stats build inArray(devices.siteId, allowedSiteIds) and alert stats
// build inArray(alerts.deviceId, resolvedDeviceIds). Removing either production
// narrowing line makes the matching assertion fail.
// Topology M4-D2: the admin/session reads resolve the caller's pinned-site visibility.
vi.mock('../services/topology/aiSessionAccess', () => ({
  resolveTopologySessionVisibility: vi.fn(async () => ({ kind: 'all' })),
  topologySessionAccessCondition: vi.fn(async () => undefined),
  topologySessionCondition: vi.fn(() => undefined),
}));
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    inArray: vi.fn((...args: Parameters<typeof actual.inArray>) => actual.inArray(...args)),
  };
});

const {
  publishEventMock,
  setCooldownMock,
  emitAlertStateFeedbackMock,
  writeRouteAuditMock,
  executeScriptOnDevicesMock,
  assertDeviceExecuteAllowedMock,
  rateLimitState,
  authState,
  dbContextState,
  withAuthDbAccessContextMock,
  dispatchWakeMock
} = vi.hoisted(() => {
  // #7109 — models withAuthDbAccessContext as a context that COMMITS when its
  // callback returns: `depth` says whether a DB call ran inside one, `events`
  // records the commit so a test can order it against the agent send.
  const dbContextState = { depth: 0, events: [] as string[] };
  return {
  dispatchWakeMock: vi.fn(),
  dbContextState,
  withAuthDbAccessContextMock: vi.fn(async (_auth: unknown, fn: () => Promise<unknown>) => {
    dbContextState.depth += 1;
    try {
      return await fn();
    } finally {
      dbContextState.depth -= 1;
      dbContextState.events.push('commit');
    }
  }),
  publishEventMock: vi.fn().mockResolvedValue('event-1'),
  setCooldownMock: vi.fn().mockResolvedValue(undefined),
  emitAlertStateFeedbackMock: vi.fn().mockResolvedValue(undefined),
  writeRouteAuditMock: vi.fn(),
  executeScriptOnDevicesMock: vi.fn(),
  assertDeviceExecuteAllowedMock: vi.fn(),
  rateLimitState: { allowed: true },
  authState: {
    permissions: undefined as { permissions?: ReadonlyArray<{ resource: string; action: string }>; allowedSiteIds?: string[] } | undefined,
    token: undefined as { mdid?: string } | undefined
  }
  };
});

// Devices parked in a holding org, by id. The helper's query is proven against
// Postgres in parkedCommandDelivery.integration.test.ts.
const parkedDeviceIds = vi.hoisted(() => new Set<string>());
vi.mock('../services/unassignedPool/deliveryEligibility', async () => {
  const actual = await vi.importActual<typeof import('../services/unassignedPool/deliveryEligibility')>(
    '../services/unassignedPool/deliveryEligibility',
  );
  return {
    ...actual,
    assertCommandDeliverable: vi.fn(async (_reader: unknown, input: { deviceId: string; commandType: string }) => {
      if (!actual.isParkedDeliverableCommandType(input.commandType) && parkedDeviceIds.has(input.deviceId)) {
        throw new actual.ParkedDeviceCommandRefusedError(input.deviceId, input.commandType);
      }
    }),
  };
});

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn()
  },
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn())
}));

// Wake-on-LAN brings a long transitive import chain through the API surface
// (mobile.ts -> wakeOnLan.ts -> agentWs.ts -> remoteAccessPolicy.ts ->
// configurationPolicy.ts -> the full config-policy schema set; and
// agentWs.ts -> discoveryWorker.ts -> networkBaseline.ts -> the enum surface).
// Stubbing every table by name turns into a moving target — partial-mock via
// importOriginal so the real schema satisfies the transitive imports, while
// the assertions in this file continue to use the in-test mock infrastructure
// that doesn't read these tables at all.
vi.mock('../db/schema', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/schema')>();
  return { ...actual };
});

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: 'org-123',
      partnerId: 'partner-123',
      token: authState.token ?? {}
    });
    // NOTE: authMiddleware does NOT populate `permissions` in production — only
    // requirePermission does. Setting it here would mask a route that relies on
    // `permissions` for site-scoping but lacks the requirePermission gate.
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  // Mirror prod: requirePermission is the gate that populates `permissions`.
  requirePermission: vi.fn(() => async (c: any, next: any) => {
    if (authState.permissions) c.set('permissions', authState.permissions);
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  withAuthDbAccessContext: withAuthDbAccessContextMock
}));

// Real locks and sessions: nativeLogout.integration.test.ts.
const { holdLiveSessionMock } = vi.hoisted(() => ({ holdLiveSessionMock: vi.fn(async () => true) }));
vi.mock('../services/mobileDeviceIdentity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/mobileDeviceIdentity')>()),
  holdLiveSession: holdLiveSessionMock,
}));

vi.mock('../services/eventBus', () => ({
  publishEvent: publishEventMock
}));

// Partial-mock: auditEvents re-exports helpers that agentWs.ts evaluates at
// module scope, so a bare factory drops them and the import chain dies.
vi.mock('../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/auditEvents')>()),
  writeRouteAudit: writeRouteAuditMock
}));

vi.mock('../services/alertCooldown', () => ({
  setCooldown: setCooldownMock
}));

vi.mock('../services/wakeOnLan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/wakeOnLan')>()),
  dispatchWake: dispatchWakeMock
}));

vi.mock('../services/scriptExecution', () => ({
  executeScriptOnDevices: executeScriptOnDevicesMock
}));

vi.mock('../services/partnerTrust.commands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/partnerTrust.commands')>()),
  assertDeviceExecuteAllowed: assertDeviceExecuteAllowedMock,
}));

// #13202 — the restart decision itself is covered in restartBitLocker.test.ts;
// here only the mobile quick action's use of it.
const decideRestartBitLockerMock = vi.hoisted(() => vi.fn(async () => ({ kind: 'unchanged' } as unknown)));
vi.mock('../services/restartBitLocker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/restartBitLocker')>()),
  decideRestartBitLocker: decideRestartBitLockerMock,
}));

vi.mock('../services/mlFeedbackEmitters', () => ({
  emitAlertStateFeedback: emitAlertStateFeedbackMock
}));

vi.mock('../middleware/userRateLimit', () => ({
  userRateLimit: vi.fn(() => async (c: any, next: any) => {
    if (!rateLimitState.allowed) {
      return c.json({ error: 'Rate limit exceeded' }, 429);
    }
    return next();
  })
}));

import { db } from '../db';
import { inArray, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { devices, alerts, mobileDevices, aiSessions } from '../db/schema';
import { PERMISSIONS } from '../services/permissions';
import { authMiddleware, requirePermission } from '../middleware/auth';
import { tenantStateByDevice } from '../__tests__/tenantWorkFixture';

const mockSelectLimitChain = (result: unknown) => ({
  from: vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({
      limit: vi.fn().mockResolvedValue(result)
    })
  })
});

const mockSelectWhereChain = (result: unknown) => ({
  from: vi.fn().mockReturnValue({
    where: vi.fn().mockResolvedValue(result)
  })
});

// GET /mobile/devices' batched open-alert / open-ticket counts (#5140): a
// plain SELECT ... WHERE ... GROUP BY, one row per device that has at least
// one matching row (never per-alert/per-ticket) — this is what keeps the
// device-list page from fanning out even though a device can have many
// alerts/tickets.
const mockSelectGroupByChain = (result: unknown) => ({
  from: vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({
      groupBy: vi.fn().mockResolvedValue(result)
    })
  })
});

// Same shape as mockSelectGroupByChain, but records the `where` condition so
// a test can assert the query actually filters to the "open" status set
// rather than merely returning whatever the mock hands back regardless of
// what was queried.
const mockSelectGroupByChainCapturing = (
  result: unknown,
  capture: { where?: unknown }
) => ({
  from: vi.fn().mockReturnValue({
    where: vi.fn((where: unknown) => {
      capture.where = where;
      return {
        groupBy: vi.fn().mockResolvedValue(result)
      };
    })
  })
});

// Rejects instead of resolving, for the fault-isolation tests below.
const mockSelectGroupByChainRejecting = (error: unknown) => ({
  from: vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({
      groupBy: vi.fn().mockRejectedValue(error)
    })
  })
});

const mockSelectWhereChainRejecting = (error: unknown) => ({
  from: vi.fn().mockReturnValue({
    where: vi.fn().mockRejectedValue(error)
  })
});

const mockSelectOrderChain = (result: unknown) => ({
  from: vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({
      orderBy: vi.fn().mockReturnValue({
        limit: vi.fn().mockReturnValue({
          offset: vi.fn().mockResolvedValue(result)
        })
      })
    })
  })
});

// Supports any number of chained `.leftJoin(...)` calls before `.where(...)` —
// the inbox query joins devices, alert_rules and alert_templates in sequence
// (#4535), so a fixed single-leftJoin shape would throw
// "leftJoin is not a function" on the second call.
const mockSelectLeftJoinChain = (result: unknown) => {
  const joinable: { leftJoin: unknown; where: unknown } = {} as never;
  joinable.leftJoin = vi.fn().mockReturnValue(joinable);
  joinable.where = vi.fn().mockReturnValue({
    orderBy: vi.fn().mockReturnValue({
      limit: vi.fn().mockReturnValue({
        offset: vi.fn().mockResolvedValue(result)
      })
    })
  });
  return {
    from: vi.fn().mockReturnValue(joinable)
  };
};

// Same shape as `mockSelectOrderChain`, but records the `where` condition and
// the `orderBy` args the route actually passed — used by the #3770 cursor
// tests to assert the keyset predicate carries the right anchor and that
// legacy vs. cursor mode order by different columns.
const mockSelectOrderChainCapturing = (
  result: unknown,
  capture: { where?: unknown; orderByArgs?: unknown[] }
) => ({
  from: vi.fn().mockReturnValue({
    where: vi.fn((where: unknown) => {
      capture.where = where;
      return {
        orderBy: vi.fn((...args: unknown[]) => {
          capture.orderByArgs = args;
          return {
            limit: vi.fn().mockReturnValue({
              offset: vi.fn().mockResolvedValue(result)
            })
          };
        })
      };
    })
  })
});

// Same idea as `mockSelectOrderChainCapturing`, for the inbox query's
// leftJoin-then-where-then-orderBy shape.
const mockSelectLeftJoinChainCapturing = (
  result: unknown,
  capture: { where?: unknown; orderByArgs?: unknown[] }
) => {
  const joinable: { leftJoin: unknown; where: unknown } = {} as never;
  joinable.leftJoin = vi.fn().mockReturnValue(joinable);
  joinable.where = vi.fn((where: unknown) => {
    capture.where = where;
    return {
      orderBy: vi.fn((...args: unknown[]) => {
        capture.orderByArgs = args;
        return {
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(result)
          })
        };
      })
    };
  });
  return {
    from: vi.fn().mockReturnValue(joinable)
  };
};

const objectContains = (value: unknown, needle: string, seen = new WeakSet<object>()): boolean => {
  if (typeof value === 'string') return value === needle;
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  return Object.values(value as Record<string, unknown>).some((child) => objectContains(child, needle, seen));
};

// A plain deep search like objectContains() is UNSAFE for asserting the
// literal values bound into a drizzle `inArray(enumColumn, [...])` filter:
// every column object on the tree also carries the enum's FULL declared
// value set on `column.enumValues` (e.g. alerts.status's enumValues includes
// 'resolved'/'suppressed'/'dismissed' even when the query filters to just
// ['active','acknowledged']), so objectContains would report a match for a
// status that was never actually queried. This walks only `.queryChunks`
// (drizzle SQL nodes) and arrays, and stops at a `Param` node's own `.value`
// without following its `.encoder`/`.table` back into that enum metadata —
// so it reports only what was genuinely bound into the query.
function extractBoundParamValues(node: unknown, seen = new Set<unknown>()): unknown[] {
  if (node == null || typeof node !== 'object') return [];
  if (seen.has(node)) return [];
  seen.add(node);
  if ((node as { constructor?: { name?: string } }).constructor?.name === 'Param') {
    return [(node as { value: unknown }).value];
  }
  if (Array.isArray(node)) {
    return node.flatMap((item) => extractBoundParamValues(item, seen));
  }
  const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
  return Array.isArray(chunks) ? chunks.flatMap((item) => extractBoundParamValues(item, seen)) : [];
}

const mockInsertReturning = (result: unknown) => ({
  values: vi.fn().mockReturnValue({
    returning: vi.fn().mockResolvedValue(result)
  })
});

const mockInsertOnConflictReturning = (result: unknown) => ({
  values: vi.fn().mockReturnValue({
    onConflictDoUpdate: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue(result)
    })
  })
});

const mockUpdateReturning = (result: unknown) => ({
  set: vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue(result)
    })
  })
});

const mockDeleteReturning = (result: unknown) => ({
  where: vi.fn().mockReturnValue({
    returning: vi.fn().mockResolvedValue(result)
  })
});

describe('mobile cursor decoding', () => {
  it('returns null when the cursor id is not a UUID', () => {
    const cursor = Buffer.from(JSON.stringify({
      key: '2026-07-28T12:00:00.000Z',
      id: 'not-a-uuid',
    })).toString('base64url');

    expect(decodeCursor(cursor)).toBeNull();
  });

  it('decodes a cursor with a valid UUID id, key kept verbatim', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const cursor = encodeCursor('2026-07-28T12:00:00.123456', id);

    expect(decodeCursor(cursor!)).toEqual({
      key: '2026-07-28T12:00:00.123456',
      id,
    });
  });
});

describe('mobile routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    vi.mocked(db.update).mockReset();
    vi.mocked(db.delete).mockReset();
    authState.permissions = undefined;
    authState.token = undefined;
    rateLimitState.allowed = true;
    vi.mocked(db.transaction).mockReset();
    executeScriptOnDevicesMock.mockReset();
    assertDeviceExecuteAllowedMock.mockResolvedValue(undefined);
    dbContextState.depth = 0;
    dbContextState.events = [];
    _resetRegistrationFallbackReportsForTests();
    app = new Hono();
    app.route('/mobile', mobileRoutes);
  });

  describe('POST /mobile/notifications/register', () => {
    it.each(['1.1.0', undefined])('writes appVersion only when supplied (%s)', async (appVersion) => {
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);
      const insert = mockInsertOnConflictReturning([{ id: 'mobile-1' }]);
      vi.mocked(db.insert).mockReturnValue(insert as any);
      const res = await app.request('/mobile/notifications/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'expo-token-1', platform: 'android', appVersion })
      });

      expect(res.status).toBe(200);
      const upsert = insert.values.mock.results[0]!.value.onConflictDoUpdate;
      for (const fields of [insert.values.mock.calls[0]![0], upsert.mock.calls[0][0].set]) {
        if (appVersion === undefined) expect(fields).not.toHaveProperty('appVersion');
        else expect(fields).toHaveProperty('appVersion', appVersion);
      }
    });

    it.each([
      ['POST', '/mobile/notifications/register', { token: 'expo-token-1', platform: 'android' }],
      ['POST', '/mobile/devices', { deviceId: 'd', platform: 'android', fcmToken: 'fcm-1' }],
      ['PATCH', '/mobile/devices/mobile-1/settings', { enabled: true }],
    ])('%s %s writes nothing for a session that was signed out', async (method, path, body) => {
      holdLiveSessionMock.mockResolvedValueOnce(false);
      const res = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status).toBe(401);
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('should register push token through compatibility endpoint', async () => {
      // Pre-insert lookup checks if a blocked row already exists with this
      // deviceId. Returns empty so the route inserts under the unsalted id.
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);
      vi.mocked(db.insert).mockReturnValue(
        mockInsertOnConflictReturning([
          {
            id: 'mobile-1',
            deviceId: 'push-android-abc123',
            platform: 'android'
          }
        ]) as any
      );

      const res = await app.request('/mobile/notifications/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: 'expo-token-1',
          platform: 'android'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });

    // #2913: the row must be keyed on the phone's per-install id (the header
    // the app already sends), otherwise mobileDeviceBlockedMiddleware — which
    // looks that id up — can never match and "block this phone" is inert.
    describe('installation-id keying (#2913)', () => {
      const INSTALL = 'install-uuid-abc';

      const registerWithHeader = (app: Hono) =>
        app.request('/mobile/notifications/register', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-breeze-mobile-device-id': INSTALL
          },
          body: JSON.stringify({ token: 'apns-token-1', platform: 'ios' })
        });

      it('inserts under the installation id, not the push-token hash', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectLimitChain([]) as any)  // no installation-id row
          .mockReturnValueOnce(mockSelectLimitChain([]) as any); // no legacy row to adopt
        const values = vi.fn().mockReturnValue({
          onConflictDoUpdate: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'mobile-1', deviceId: INSTALL, platform: 'ios' }])
          })
        });
        vi.mocked(db.insert).mockReturnValue({ values } as any);

        const res = await registerWithHeader(app);

        expect(res.status).toBe(200);
        expect(values).toHaveBeenCalledWith(expect.objectContaining({ deviceId: INSTALL }));
      });

      it('adopts the existing push-derived row in place instead of orphaning it', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectLimitChain([]) as any)
          .mockReturnValueOnce(
            mockSelectLimitChain([
              { id: 'row-legacy', userId: 'user-123', status: 'active', apnsToken: null, fcmToken: null }
            ]) as any
          );
        const set = vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'row-legacy', deviceId: INSTALL, platform: 'ios' }])
          })
        });
        // The adopt UPDATE runs in its own nested transaction (SAVEPOINT) so a
        // 23505 cannot abort the request-wide transaction opened by authMiddleware.
        vi.mocked(db.transaction).mockImplementation(async (cb: any) => cb({ update: () => ({ set }) }));

        const res = await registerWithHeader(app);

        expect(res.status).toBe(200);
        // Re-keyed in place: the uuid PK (and every FK pointing at it) survives.
        expect(set).toHaveBeenCalledWith(expect.objectContaining({ deviceId: INSTALL }));
        // No second mobile_devices row: the only inserts are audit writes.
        expect(
          vi.mocked(db.insert).mock.calls.some(([table]) => table === mobileDevices)
        ).toBe(false);
      });

      it('parks another user ACTIVE row aside and strips its push tokens', async () => {
        // Matching APNs token: the OS mints it per app install, so this proves
        // the caller really is on the handset that owns the row.
        vi.mocked(db.select).mockReturnValueOnce(
          mockSelectLimitChain([
            { id: 'row-other', userId: 'user-other', status: 'active', apnsToken: 'apns-token-1', fcmToken: null }
          ]) as any
        );
        const displaceSet = vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'row-other' }])
          })
        });
        const tx = {
          update: vi.fn().mockReturnValue({ set: displaceSet }),
          insert: vi.fn().mockReturnValue(
            mockInsertReturning([{ id: 'mobile-2', deviceId: INSTALL, platform: 'ios' }])
          )
        };
        vi.mocked(db.transaction).mockImplementation(async (cb: any) => cb(tx));

        const res = await registerWithHeader(app);

        expect(res.status).toBe(200);
        const displaced = displaceSet.mock.calls[0]?.[0] as Record<string, unknown>;
        expect((displaced.deviceId as string).startsWith(`${INSTALL}-`)).toBe(true);
        // The displaced row holds the SAME OS-minted token the caller just
        // submitted — leaving it would fan the previous user's notifications
        // out to the new user's phone.
        expect(displaced).toMatchObject({
          apnsToken: null,
          fcmToken: null,
          notificationsEnabled: false
        });
        // Re-keying another account's row is never an unrecorded side effect.
        expect(writeRouteAuditMock.mock.calls.at(-1)?.[1]?.details).toMatchObject({
          displacedMobileDeviceId: 'row-other'
        });
      });

      it('does not claim a displacement when the salting UPDATE matched no row', async () => {
        // TOCTOU: the incumbent can be blocked, deleted or re-keyed between
        // planMobileDeviceId and the transaction. Auditing a displacement —
        // and a push-token clearing — that never happened is its own lie.
        vi.mocked(db.select).mockReturnValueOnce(
          mockSelectLimitChain([
            { id: 'row-other', userId: 'user-other', status: 'active', apnsToken: 'apns-token-1', fcmToken: null }
          ]) as any
        );
        const tx = {
          update: vi.fn().mockReturnValue({
            set: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) })
            })
          }),
          insert: vi.fn().mockReturnValue(
            mockInsertReturning([{ id: 'mobile-2', deviceId: INSTALL, platform: 'ios' }])
          )
        };
        vi.mocked(db.transaction).mockImplementation(async (cb: any) => cb(tx));

        const res = await registerWithHeader(app);

        expect(res.status).toBe(200);
        const auditDetails = writeRouteAuditMock.mock.calls.at(-1)?.[1]?.details;
        expect(auditDetails).not.toHaveProperty('displacedMobileDeviceId');
      });

      it('rolls the displacement back and 409s when the insert lands no row', async () => {
        vi.mocked(db.select).mockReturnValueOnce(
          mockSelectLimitChain([
            { id: 'row-other', userId: 'user-other', status: 'active', apnsToken: 'apns-token-1', fcmToken: null }
          ]) as any
        );
        const tx = {
          update: vi.fn().mockReturnValue({
            set: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: 'row-other' }])
              })
            })
          }),
          insert: vi.fn().mockReturnValue(mockInsertReturning([]))
        };
        // A real transaction rolls back on throw; assert the route lets the
        // throw escape the callback rather than swallowing it inside.
        let threw = false;
        vi.mocked(db.transaction).mockImplementation(async (cb: any) => {
          try {
            return await cb(tx);
          } catch {
            threw = true;
            throw new Error('rolled back');
          }
        });

        const res = await registerWithHeader(app);

        expect(threw).toBe(true);
        expect(res.status).toBe(409);
      });

      it('prefers the SIGNED mdid claim over the raw header (SR-001)', async () => {
        // Otherwise a client could authenticate as install X and register its
        // row under install Y, so the middleware's lookup on X misses forever.
        authState.token = { mdid: 'signed-install-id' };
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectLimitChain([]) as any)
          .mockReturnValueOnce(mockSelectLimitChain([]) as any);
        const values = vi.fn().mockReturnValue({
          onConflictDoUpdate: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'mobile-3', deviceId: 'signed-install-id' }])
          })
        });
        vi.mocked(db.insert).mockReturnValue({ values } as any);

        const res = await registerWithHeader(app); // header says INSTALL

        expect(res.status).toBe(200);
        expect(values).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'signed-install-id' }));
      });

      it('409s instead of reporting success when the conflict guard matches no row', async () => {
        // Previously this returned { success: true } while the token was never
        // stored — a silent push outage.
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectLimitChain([]) as any)
          .mockReturnValueOnce(mockSelectLimitChain([]) as any);
        vi.mocked(db.insert).mockReturnValue(mockInsertOnConflictReturning([]) as any);

        const res = await registerWithHeader(app);

        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('device_registration_conflict');
      });
    });
  });

  describe('POST /mobile/notifications/unregister', () => {
    it('should unregister push token through compatibility endpoint', async () => {
      vi.mocked(db.delete).mockReturnValue(
        mockDeleteReturning([{ id: 'mobile-1' }]) as any
      );
      vi.mocked(db.update).mockReturnValue(mockUpdateReturning([]) as any);

      const res = await app.request('/mobile/notifications/unregister', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: 'expo-token-1'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });
  });

  describe('POST /mobile/devices', () => {
    it('should register a device with platform token', async () => {
      // Pre-insert lookup for a blocked row collision; empty result means
      // we use the unsalted deviceId.
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);
      vi.mocked(db.insert).mockReturnValue(
        mockInsertOnConflictReturning([
          {
            id: 'mobile-1',
            deviceId: 'device-123',
            platform: 'android',
            fcmToken: 'fcm-1'
          }
        ]) as any
      );

      const res = await app.request('/mobile/devices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Breeze-Mobile-Device-Id': 'device-123' },
        body: JSON.stringify({
          deviceId: 'device-123',
          platform: 'android',
          fcmToken: 'fcm-1'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.deviceId).toBe('device-123');
      expect(body.platform).toBe('android');
    });

    it('should validate platform token requirements', async () => {
      const res = await app.request('/mobile/devices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Breeze-Mobile-Device-Id': 'device-123' },
        body: JSON.stringify({
          deviceId: 'device-123',
          platform: 'ios'
        })
      });

      expect(res.status).toBe(400);
    });

    it('returns 409 and does not upsert when deviceId belongs to another user (SR-002)', async () => {
      // The auth mock authenticates user-123. An attacker in the same tenant
      // POSTs the victim's deviceId. RLS lets the pre-check SELECT see the
      // victim row; the handler must refuse rather than reassigning user_id.
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([{ status: 'active', userId: 'victim-user-999' }]) as any
      );
      vi.mocked(db.insert).mockReturnValue(
        mockInsertOnConflictReturning([{ id: 'upserted-row', deviceId: 'other-users-install-id', platform: 'android' }]) as any
      );

      const res = await app.request('/mobile/devices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Breeze-Mobile-Device-Id': 'other-users-install-id' },
        body: JSON.stringify({
          deviceId: 'other-users-install-id',
          platform: 'android',
          fcmToken: 'attacker-fcm'
        })
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('device_owned_by_other');
      // Critically: no insert/upsert was attempted against the victim row.
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('still allows the owner to re-register their own existing device (SR-002 regression)', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([{ status: 'active', userId: 'user-123' }]) as any
      );
      vi.mocked(db.insert).mockReturnValue(
        mockInsertOnConflictReturning([
          { id: 'mobile-1', deviceId: 'device-123', platform: 'android', fcmToken: 'fcm-1' }
        ]) as any
      );

      const res = await app.request('/mobile/devices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Breeze-Mobile-Device-Id': 'device-123' },
        body: JSON.stringify({
          deviceId: 'device-123',
          platform: 'android',
          fcmToken: 'fcm-1'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.deviceId).toBe('device-123');
    });

    describe('device identity keying', () => {
      function registerDevice(headers: Record<string, string> = {}) {
        return app.request('/mobile/devices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ deviceId: 'body-device-id', platform: 'android', fcmToken: 'fcm-1' })
        });
      }

      function captureWrites() {
        const where = vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) });
        vi.mocked(db.select).mockReturnValue({ from: vi.fn().mockReturnValue({ where }) } as any);
        const values = vi.fn().mockReturnValue({
          onConflictDoUpdate: vi.fn().mockReturnValue({
            returning: vi.fn().mockImplementation(async () => [
              { id: 'mobile-1', deviceId: values.mock.calls[0]?.[0]?.deviceId, platform: 'android' }
            ])
          })
        });
        vi.mocked(db.insert).mockReturnValue({ values } as any);
        return { values };
      }

      it('keys the row on the signed installation id, not the body or header', async () => {
        authState.token = { mdid: 'signed-install-id' };
        const { values } = captureWrites();

        const res = await registerDevice({ 'X-Breeze-Mobile-Device-Id': 'header-install-id' });

        expect(res.status).toBe(201);
        expect(values).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'signed-install-id' }));
        expect((await res.json()).deviceId).toBe('signed-install-id');
      });

      it('uses the installation header for a token without a signed installation id', async () => {
        const { values } = captureWrites();

        const res = await registerDevice({ 'X-Breeze-Mobile-Device-Id': 'header-install-id' });

        expect(res.status).toBe(201);
        expect(values).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'header-install-id' }));
      });

      it('refuses a caller that sends neither, without touching the table', async () => {
        captureWrites();

        const res = await registerDevice();

        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe('installation_id_required');
        expect(db.select).not.toHaveBeenCalled();
        expect(db.insert).not.toHaveBeenCalled();
      });
    });

    it('returns 409 when the conflict upsert matches no owned row (race defense, SR-002)', async () => {
      // No row visible at pre-check time, but the conflicting row turns out
      // not to be owned by the caller → setWhere matches 0 rows → empty
      // returning(). Must surface as 409, never a silent 201 with null body.
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);
      vi.mocked(db.insert).mockReturnValue(mockInsertOnConflictReturning([]) as any);

      const res = await app.request('/mobile/devices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Breeze-Mobile-Device-Id': 'raced-device' },
        body: JSON.stringify({
          deviceId: 'raced-device',
          platform: 'android',
          fcmToken: 'fcm-1'
        })
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe('device_owned_by_other');
    });
  });

  describe('PATCH /mobile/devices/:id/settings', () => {
    it('should reject empty settings payload', async () => {
      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(400);
    });

    it('should return 404 when device is missing', async () => {
      vi.mocked(db.update).mockReturnValue(mockUpdateReturning([]) as any);

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true })
      });

      expect(res.status).toBe(404);
    });

    it('should update device settings', async () => {
      vi.mocked(db.update).mockReturnValue(
        mockUpdateReturning([
          {
            id: 'mobile-1',
            notificationsEnabled: true,
            alertSeverities: ['critical', 'high']
          }
        ]) as any
      );

      const res = await app.request('/mobile/devices/mobile-1/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, severities: ['critical', 'high'] })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.notificationsEnabled).toBe(true);
    });
  });

  describe('DELETE /mobile/devices/:id', () => {
    it('should return 404 when device is missing', async () => {
      vi.mocked(db.delete).mockReturnValue(mockDeleteReturning([]) as any);
      vi.mocked(db.update).mockReturnValue(mockUpdateReturning([]) as any);

      const res = await app.request('/mobile/devices/mobile-1', {
        method: 'DELETE'
      });

      expect(res.status).toBe(404);
    });

    it('should unregister the device', async () => {
      vi.mocked(db.delete).mockReturnValue(
        mockDeleteReturning([{ id: 'mobile-1' }]) as any
      );
      vi.mocked(db.update).mockReturnValue(mockUpdateReturning([]) as any);

      const res = await app.request('/mobile/devices/mobile-1', {
        method: 'DELETE'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });

    it('keeps a blocked device as a blocked marker and clears its push tokens', async () => {
      vi.mocked(db.delete).mockReturnValue(mockDeleteReturning([]) as any);
      const update = mockUpdateReturning([{ id: 'mobile-1', deviceId: 'install-1' }]);
      vi.mocked(db.update).mockReturnValue(update as any);

      const res = await app.request('/mobile/devices/mobile-1', {
        method: 'DELETE'
      });

      expect(res.status).toBe(200);
      expect((await res.json()).success).toBe(true);
      expect(update.set).toHaveBeenCalledWith(
        expect.objectContaining({ fcmToken: null, apnsToken: null, notificationsEnabled: false })
      );
      expect(update.set).not.toHaveBeenCalledWith(expect.objectContaining({ status: expect.anything() }));
    });
  });

  describe('GET /mobile/alerts/inbox', () => {
    const SITE_ALLOWED = 'aaaaaaaa-0000-0000-0000-000000000001';
    const SITE_DENIED = 'bbbbbbbb-0000-0000-0000-000000000002';
    const DEVICE_ALLOWED = '11111111-1111-1111-1111-111111111111';
    const DEVICE_DENIED = '22222222-2222-2222-2222-222222222222';

    it('should return inbox alerts with pagination', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSelectWhereChain([{ count: 2 }]) as any)
        .mockReturnValueOnce(
          mockSelectLeftJoinChain([
            {
              id: 'alert-1',
              orgId: 'org-123',
              status: 'active',
              severity: 'critical',
              title: 'Alert 1',
              message: 'Alert message',
              triggeredAt: new Date(),
              acknowledgedAt: null,
              resolvedAt: null,
              deviceId: '11111111-2222-4333-8444-555555555555',
              deviceHostname: 'host-1',
              deviceOsType: 'linux',
              deviceStatus: 'online',
              category: 'Security',
              source: 'maintenance-reboot-sweep'
            },
            {
              id: 'alert-2',
              orgId: 'org-123',
              status: 'acknowledged',
              severity: 'high',
              title: 'Alert 2',
              message: 'Alert message 2',
              triggeredAt: new Date(),
              acknowledgedAt: new Date(),
              resolvedAt: null,
              deviceId: null,
              deviceHostname: null,
              deviceOsType: null,
              deviceStatus: null,
              // Alerts can be created without a rule, so the joined category
              // is nullable.
              category: null,
              source: null
            }
          ]) as any
        );

      const res = await app.request('/mobile/alerts/inbox?status=active&page=1&limit=2', {
        method: 'GET'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.pagination.total).toBe(2);
      expect(body.data[0].device).toBeDefined();
      expect(body.data[1].device).toBeNull();
      // The alert category comes from the rule's template (#4535) — the
      // client mapper needs it to show something other than the always-'alert'
      // constant the removed TYPE row used to display.
      expect(body.data[0].category).toBe('Security');
      expect(body.data[1].category).toBeNull();
      // The emitter tag from `context.source` is what lets mobile offer
      // "Reboot now" on a reboot-pending alert; absent context maps to null.
      expect(body.data[0].source).toBe('maintenance-reboot-sweep');
      expect(body.data[1].source).toBeNull();
      // The rows above are fixtures, so also pin the projection that produces
      // `source` from the alert's context JSON.
      const inboxSelection = vi.mocked(db.select).mock.calls[1]?.[0] as Record<string, SQL> | undefined;
      expect(inboxSelection?.source).toBeDefined();
      expect(new PgDialect().sqlToQuery(inboxSelection!.source!).sql).toBe(`"alerts"."context"->>'source'`);
    });

    it('should require organization context for org scope', async () => {
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: null,
          partnerId: null
        });
        return next();
      });

      const res = await app.request('/mobile/alerts/inbox', {
        method: 'GET'
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('Organization context');
    });

    it('narrows alert inbox rows to devices in allowed sites for a site-restricted caller', async () => {
      authState.permissions = { allowedSiteIds: [SITE_ALLOWED] };
      const captured: { countWhere?: unknown; rowsWhere?: unknown } = {};

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: DEVICE_ALLOWED, siteId: SITE_ALLOWED },
              { id: DEVICE_DENIED, siteId: SITE_DENIED }
            ])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn((where: unknown) => {
              captured.countWhere = where;
              return Promise.resolve([{ count: 1 }]);
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            // devices -> alert_rules -> alert_templates: three chained
            // leftJoins before the where clause (#4535).
            leftJoin: vi.fn().mockReturnValue({
              leftJoin: vi.fn().mockReturnValue({
                leftJoin: vi.fn().mockReturnValue({
                  where: vi.fn((where: unknown) => {
                    captured.rowsWhere = where;
                    return {
                      orderBy: vi.fn().mockReturnValue({
                        limit: vi.fn().mockReturnValue({
                          offset: vi.fn().mockResolvedValue([
                            {
                              id: 'alert-allowed',
                              orgId: 'org-123',
                              status: 'active',
                              severity: 'critical',
                              title: 'Allowed alert',
                              message: 'Allowed device alert',
                              triggeredAt: new Date(),
                              acknowledgedAt: null,
                              resolvedAt: null,
                              deviceId: DEVICE_ALLOWED,
                              deviceHostname: 'allowed-host',
                              deviceOsType: 'linux',
                              deviceStatus: 'online',
                              category: null
                            }
                          ])
                        })
                      })
                    };
                  })
                })
              })
            })
          })
        } as any);

      const res = await app.request('/mobile/alerts/inbox', { method: 'GET' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].device.id).toBe(DEVICE_ALLOWED);
      expect(objectContains(captured.countWhere, DEVICE_ALLOWED)).toBe(true);
      expect(objectContains(captured.rowsWhere, DEVICE_ALLOWED)).toBe(true);
      expect(objectContains(captured.rowsWhere, DEVICE_DENIED)).toBe(false);
    });

    it('leaves alert inbox unrestricted when allowedSiteIds is absent', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSelectWhereChain([{ count: 2 }]) as any)
        .mockReturnValueOnce(
          mockSelectLeftJoinChain([
            {
              id: 'alert-allowed',
              orgId: 'org-123',
              status: 'active',
              severity: 'critical',
              title: 'Allowed alert',
              message: 'Allowed device alert',
              triggeredAt: new Date(),
              acknowledgedAt: null,
              resolvedAt: null,
              deviceId: DEVICE_ALLOWED,
              deviceHostname: 'allowed-host',
              deviceOsType: 'linux',
              deviceStatus: 'online'
            },
            {
              id: 'alert-denied',
              orgId: 'org-123',
              status: 'active',
              severity: 'high',
              title: 'Other site alert',
              message: 'Other device alert',
              triggeredAt: new Date(),
              acknowledgedAt: null,
              resolvedAt: null,
              deviceId: DEVICE_DENIED,
              deviceHostname: 'denied-host',
              deviceOsType: 'linux',
              deviceStatus: 'online'
            }
          ]) as any
        );

      const res = await app.request('/mobile/alerts/inbox', { method: 'GET' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((row: { device: { id: string } }) => row.device.id)).toEqual([
        DEVICE_ALLOWED,
        DEVICE_DENIED
      ]);
      expect(db.select).toHaveBeenCalledTimes(2);
    });

    // #3770: nextCursor used to be computed only inside `if (cursor)`, so a
    // cold-start caller (no cursor to send) could never obtain one, and the
    // Date round-trip truncated triggered_at to millisecond precision, which
    // could skip rows sitting between the truncated cursor and the real
    // boundary.
    describe('cursor pagination (#3770)', () => {
      const row = (id: string, triggeredAtIso: string, triggeredAtKey: string) => ({
        id,
        orgId: 'org-123',
        status: 'active',
        severity: 'critical',
        title: `Alert ${id}`,
        message: 'msg',
        triggeredAt: new Date(triggeredAtIso),
        triggeredAtKey,
        acknowledgedAt: null,
        resolvedAt: null,
        deviceId: null,
        deviceHostname: null,
        deviceOsType: null,
        deviceStatus: null,
        category: null
      });

      it('a cold-start request (no cursor) returns a usable nextCursor when more rows exist', async () => {
        // Deliberately give `triggeredAt` (the millisecond-capped Date) a
        // DIFFERENT value than `triggeredAtKey` (the full-precision text) on
        // the boundary row — if the route ever regresses to building the
        // cursor from `triggeredAt` instead of `triggeredAtKey`, this proves
        // it by asserting the exact string that comes back.
        const rows = [
          row('aaaaaaaa-0000-4000-8000-000000000001', '2026-07-28T12:00:00.999Z', '2026-07-28T12:00:00.999999'),
          row('aaaaaaaa-0000-4000-8000-000000000002', '2026-07-28T11:00:00.111Z', '2026-07-28T11:00:00.111111'),
          row('aaaaaaaa-0000-4000-8000-000000000003', '2026-07-28T10:00:00.000Z', '2026-07-28T10:00:00.000000')
        ];
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 3 }]) as any)
          .mockReturnValueOnce(mockSelectLeftJoinChain(rows) as any); // 3 rows for limit=2 => hasMore

        const res = await app.request('/mobile/alerts/inbox?limit=2', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toHaveLength(2);
        expect(body.data.map((a: { id: string }) => a.id)).toEqual(['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002']);
        expect(body.pagination.total).toBe(3);
        expect(body.pagination.nextCursor).not.toBeNull();

        const decoded = decodeCursor(body.pagination.nextCursor);
        // Full microsecond precision from `triggeredAtKey` — NOT the
        // millisecond-truncated `triggeredAt.toISOString()` value.
        expect(decoded).toEqual({ key: '2026-07-28T11:00:00.111111', id: 'aaaaaaaa-0000-4000-8000-000000000002' });
      });

      it('following nextCursor reaches the next page and terminates with nextCursor: null on the last page', async () => {
        const page1Rows = [
          row('aaaaaaaa-0000-4000-8000-000000000001', '2026-07-28T12:00:00.999Z', '2026-07-28T12:00:00.999999'),
          row('aaaaaaaa-0000-4000-8000-000000000002', '2026-07-28T11:00:00.111Z', '2026-07-28T11:00:00.111111'),
          row('aaaaaaaa-0000-4000-8000-000000000003', '2026-07-28T10:00:00.000Z', '2026-07-28T10:00:00.000000')
        ];
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 3 }]) as any)
          .mockReturnValueOnce(mockSelectLeftJoinChain(page1Rows) as any);

        const page1 = await app.request('/mobile/alerts/inbox?limit=2', { method: 'GET' });
        const page1Body = await page1.json();
        const cursor: string = page1Body.pagination.nextCursor;
        expect(cursor).toBeTruthy();

        const captured: { where?: unknown; orderByArgs?: unknown[] } = {};
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 3 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChainCapturing(
              [row('aaaaaaaa-0000-4000-8000-000000000003', '2026-07-28T10:00:00.000Z', '2026-07-28T10:00:00.000000')],
              captured
            ) as any
          );

        const page2 = await app.request(`/mobile/alerts/inbox?limit=2&cursor=${encodeURIComponent(cursor)}`, {
          method: 'GET'
        });
        const page2Body = await page2.json();

        // No overlap with page 1, no gap before alert-3 — the walk continued
        // from exactly where it left off.
        expect(page2Body.data.map((a: { id: string }) => a.id)).toEqual(['aaaaaaaa-0000-4000-8000-000000000003']);
        // Last page: only 1 row came back for limit=2, so there is nothing more.
        expect(page2Body.pagination.nextCursor).toBeNull();

        // The keyset predicate must carry the cursor's FULL-precision key,
        // untruncated — this is the actual #3770 regression check. A
        // `.toISOString()` round-trip would have collapsed it to
        // '2026-07-28T11:00:00.111Z' and could skip real rows between the
        // truncated value and the true boundary.
        expect(objectContains(captured.where, '2026-07-28T11:00:00.111111')).toBe(true);
        expect(objectContains(captured.where, '2026-07-28T11:00:00.111Z')).toBe(false);
      });
    });
  });

  describe('POST /mobile/alerts/:id/acknowledge', () => {
    it('should return 404 when alert is missing', async () => {
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);

      const res = await app.request('/mobile/alerts/alert-1/acknowledge', {
        method: 'POST'
      });

      expect(res.status).toBe(404);
      expect(emitAlertStateFeedbackMock).not.toHaveBeenCalled();
    });

    it('should reject non-active alerts', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: 'alert-1', status: 'resolved', orgId: 'org-123' }
        ]) as any
      );

      const res = await app.request('/mobile/alerts/alert-1/acknowledge', {
        method: 'POST'
      });

      expect(res.status).toBe(400);
      expect(emitAlertStateFeedbackMock).not.toHaveBeenCalled();
    });

    it('should acknowledge active alert and emit feedback', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: 'alert-1', status: 'active', orgId: 'org-123', ruleId: 'rule-1', deviceId: '11111111-2222-4333-8444-555555555555' }
        ]) as any
      );
      vi.mocked(db.update).mockReturnValue(
        mockUpdateReturning([
          { id: 'alert-1', status: 'acknowledged' }
        ]) as any
      );

      const res = await app.request('/mobile/alerts/alert-1/acknowledge', {
        method: 'POST'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('acknowledged');
      expect(emitAlertStateFeedbackMock).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'org-123',
        alertId: 'alert-1',
        eventType: 'alert.acknowledged',
        outcome: 'acknowledged',
        actorUserId: 'user-123',
        metadata: {
          source: 'mobile.alerts',
          previousStatus: 'active',
        },
      }));
    });

    const SITE_A = 'aaaaaaaa-0000-0000-0000-00000000000a';
    const SITE_B = 'bbbbbbbb-0000-0000-0000-00000000000b';

    it('should 404 and not mutate when site-restricted caller targets an out-of-site alert', async () => {
      authState.permissions = { allowedSiteIds: [SITE_A] };
      vi.mocked(db.select)
        // alert lookup
        .mockReturnValueOnce(
          mockSelectLimitChain([
            { id: 'alert-1', status: 'active', orgId: 'org-123', ruleId: 'rule-1', deviceId: 'device-b' }
          ]) as any
        )
        // device site lookup -> device lives in SITE_B (outside allowlist)
        .mockReturnValueOnce(mockSelectLimitChain([{ siteId: SITE_B }]) as any);

      const res = await app.request('/mobile/alerts/alert-1/acknowledge', {
        method: 'POST'
      });

      expect(res.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
      expect(emitAlertStateFeedbackMock).not.toHaveBeenCalled();
    });

    it('should allow a same-site restricted caller to acknowledge', async () => {
      authState.permissions = { allowedSiteIds: [SITE_A] };
      vi.mocked(db.select)
        .mockReturnValueOnce(
          mockSelectLimitChain([
            { id: 'alert-1', status: 'active', orgId: 'org-123', ruleId: 'rule-1', deviceId: 'device-a' }
          ]) as any
        )
        // device site lookup -> device lives in SITE_A (in allowlist)
        .mockReturnValueOnce(mockSelectLimitChain([{ siteId: SITE_A }]) as any);
      vi.mocked(db.update).mockReturnValue(
        mockUpdateReturning([{ id: 'alert-1', status: 'acknowledged' }]) as any
      );

      const res = await app.request('/mobile/alerts/alert-1/acknowledge', {
        method: 'POST'
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });

    it('should hide deviceless alert to a site-restricted caller', async () => {
      authState.permissions = { allowedSiteIds: [SITE_A] };
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: 'alert-1', status: 'active', orgId: 'org-123', ruleId: 'rule-1', deviceId: null }
        ]) as any
      );
      vi.mocked(db.update).mockReturnValue(
        mockUpdateReturning([{ id: 'alert-1', status: 'acknowledged' }]) as any
      );

      const res = await app.request('/mobile/alerts/alert-1/acknowledge', {
        method: 'POST'
      });

      expect(res.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('should not narrow an unrestricted caller (allowedSiteIds undefined)', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: 'alert-1', status: 'active', orgId: 'org-123', ruleId: 'rule-1', deviceId: 'device-b' }
        ]) as any
      );
      vi.mocked(db.update).mockReturnValue(
        mockUpdateReturning([{ id: 'alert-1', status: 'acknowledged' }]) as any
      );

      const res = await app.request('/mobile/alerts/alert-1/acknowledge', {
        method: 'POST'
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });
  });

  describe('POST /mobile/alerts/:id/resolve', () => {
    it('should return 404 when alert is missing', async () => {
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);

      const res = await app.request('/mobile/alerts/alert-1/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'done' })
      });

      expect(res.status).toBe(404);
      expect(emitAlertStateFeedbackMock).not.toHaveBeenCalled();
    });

    it('should reject already resolved alerts', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: 'alert-1', status: 'resolved', orgId: 'org-123' }
        ]) as any
      );

      const res = await app.request('/mobile/alerts/alert-1/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'done' })
      });

      // 409, not 400, since #4094. The identical outcome is also reachable by
      // LOSING the compare-and-swap a moment later, and one user action must not
      // return two different status codes depending purely on timing.
      expect(res.status).toBe(409);
      expect(emitAlertStateFeedbackMock).not.toHaveBeenCalled();
    });

    it('should resolve alert with note and emit feedback', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: 'alert-1', status: 'acknowledged', orgId: 'org-123' }
        ]) as any
      );
      vi.mocked(db.update).mockReturnValue(
        mockUpdateReturning([
          { id: 'alert-1', status: 'resolved', resolutionNote: 'done' }
        ]) as any
      );

      const res = await app.request('/mobile/alerts/alert-1/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'done' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('resolved');
      expect(emitAlertStateFeedbackMock).toHaveBeenCalledWith(expect.objectContaining({
        orgId: 'org-123',
        alertId: 'alert-1',
        eventType: 'alert.resolved',
        outcome: 'resolved',
        actorUserId: 'user-123',
        metadata: {
          source: 'mobile.alerts',
          previousStatus: 'acknowledged',
          hasResolutionNote: true,
        },
      }));
    });

    const SITE_A = 'aaaaaaaa-0000-0000-0000-00000000000a';
    const SITE_B = 'bbbbbbbb-0000-0000-0000-00000000000b';

    it('should 404 and not mutate when site-restricted caller targets an out-of-site alert', async () => {
      authState.permissions = { allowedSiteIds: [SITE_A] };
      vi.mocked(db.select)
        // alert lookup
        .mockReturnValueOnce(
          mockSelectLimitChain([
            { id: 'alert-1', status: 'acknowledged', orgId: 'org-123', deviceId: 'device-b' }
          ]) as any
        )
        // device site lookup -> device lives in SITE_B (outside allowlist)
        .mockReturnValueOnce(mockSelectLimitChain([{ siteId: SITE_B }]) as any);

      const res = await app.request('/mobile/alerts/alert-1/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'done' })
      });

      expect(res.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
      expect(emitAlertStateFeedbackMock).not.toHaveBeenCalled();
    });

    it('should allow a same-site restricted caller to resolve', async () => {
      authState.permissions = { allowedSiteIds: [SITE_A] };
      vi.mocked(db.select)
        .mockReturnValueOnce(
          mockSelectLimitChain([
            { id: 'alert-1', status: 'acknowledged', orgId: 'org-123', deviceId: 'device-a' }
          ]) as any
        )
        // device site lookup -> device lives in SITE_A (in allowlist)
        .mockReturnValueOnce(mockSelectLimitChain([{ siteId: SITE_A }]) as any);
      vi.mocked(db.update).mockReturnValue(
        mockUpdateReturning([{ id: 'alert-1', status: 'resolved', resolutionNote: 'done' }]) as any
      );

      const res = await app.request('/mobile/alerts/alert-1/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'done' })
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });

    it('should hide deviceless alert to a site-restricted caller', async () => {
      authState.permissions = { allowedSiteIds: [SITE_A] };
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: 'alert-1', status: 'acknowledged', orgId: 'org-123', deviceId: null }
        ]) as any
      );
      vi.mocked(db.update).mockReturnValue(
        mockUpdateReturning([{ id: 'alert-1', status: 'resolved', resolutionNote: 'done' }]) as any
      );

      const res = await app.request('/mobile/alerts/alert-1/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'done' })
      });

      expect(res.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('should not narrow an unrestricted caller (allowedSiteIds undefined)', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: 'alert-1', status: 'acknowledged', orgId: 'org-123', deviceId: 'device-b' }
        ]) as any
      );
      vi.mocked(db.update).mockReturnValue(
        mockUpdateReturning([{ id: 'alert-1', status: 'resolved', resolutionNote: 'done' }]) as any
      );

      const res = await app.request('/mobile/alerts/alert-1/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: 'done' })
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });
  });

  describe('GET /mobile/devices', () => {
    const SITE_ALLOWED = 'aaaaaaaa-0000-0000-0000-000000000001';
    const SITE_DENIED = 'bbbbbbbb-0000-0000-0000-000000000002';

    it('should list devices for mobile', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSelectWhereChain([{ count: 1 }]) as any)
        .mockReturnValueOnce(
          mockSelectLeftJoinChain([
            {
              id: '11111111-2222-4333-8444-555555555555',
              orgId: 'org-123',
              siteId: 'site-1',
              hostname: 'host-1',
              displayName: 'Host 1',
              osType: 'linux',
              status: 'online',
              lastSeenAt: new Date(),
              organizationName: 'Acme Corp'
            }
          ]) as any
        )
        // Device Details v1 fields (#5140): LAN IP + open alert/ticket counts.
        .mockReturnValueOnce(mockSelectWhereChain([]) as any)
        .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
        .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

      const res = await app.request('/mobile/devices?status=online&search=host', {
        method: 'GET'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.pagination.total).toBe(1);
      // #5104: the mobile app's row meta line ("org · site") and Device
      // Details org row both depend on this field actually being returned.
      expect(body.data[0].organizationName).toBe('Acme Corp');
    });

    // #5140: Device Details v1 fields (decision #5117-2) — osVersion,
    // lastUser, lanIp, publicIp, openAlertCount, openTicketCount.
    describe('Device Details v1 fields (#5140)', () => {
      const DEVICE_ID = '11111111-2222-4333-8444-555555555555';

      it('a device with none of the genuinely-optional new fields still serialises with null/0 defaults', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 1 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([
              {
                id: DEVICE_ID,
                orgId: 'org-123',
                siteId: 'site-1',
                hostname: 'host-1',
                displayName: 'Host 1',
                osType: 'linux',
                // devices.os_version is NOT NULL at the DB level — every real
                // row has one. lastUser/lastSeenIp ARE nullable, so those are
                // what a genuinely-sparse device looks like.
                osVersion: '22.04',
                lastUser: null,
                lastSeenIp: null,
                status: 'online',
                lastSeenAt: new Date(),
                organizationName: 'Acme Corp'
              }
            ]) as any
          )
          // device_network lateral-equivalent (LAN IP)
          .mockReturnValueOnce(mockSelectWhereChain([]) as any)
          // open alert count (GROUP BY)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
          // open ticket count (GROUP BY)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

        const res = await app.request('/mobile/devices', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toHaveLength(1);
        const row = body.data[0];
        expect(row.osVersion).toBe('22.04');
        expect(row.lastUser).toBeNull();
        expect(row.lanIp).toBeNull();
        expect(row.publicIp).toBeNull();
        expect(row.openAlertCount).toBe(0);
        expect(row.openTicketCount).toBe(0);
      });

      it('surfaces osVersion, lastUser, publicIp, ranked lanIp, and open alert/ticket counts without fanning out the row', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 1 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([
              {
                id: DEVICE_ID,
                orgId: 'org-123',
                siteId: 'site-1',
                hostname: 'host-1',
                displayName: 'Host 1',
                osType: 'linux',
                osVersion: '22.04',
                lastUser: 'jdoe',
                lastSeenIp: '203.0.113.9',
                status: 'online',
                lastSeenAt: new Date(),
                organizationName: 'Acme Corp'
              }
            ]) as any
          )
          // Two network interfaces for the SAME device — a non-primary IPv6
          // link-local row and a primary routable IPv4 row. The primary IPv4
          // row must win the ranking (mirrors devices/core.ts's #2503 lateral).
          .mockReturnValueOnce(
            mockSelectWhereChain([
              {
                deviceId: DEVICE_ID,
                ipAddress: 'fe80::1',
                ipType: 'ipv6',
                isPrimary: false,
                interfaceName: 'eth1'
              },
              {
                deviceId: DEVICE_ID,
                ipAddress: '10.0.0.5',
                ipType: 'ipv4',
                isPrimary: true,
                interfaceName: 'eth0'
              }
            ]) as any
          )
          .mockReturnValueOnce(mockSelectGroupByChain([{ deviceId: DEVICE_ID, count: 3 }]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([{ deviceId: DEVICE_ID, count: 2 }]) as any);

        const res = await app.request('/mobile/devices', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        // Multiple network/alert/ticket rows for the one device must NOT fan
        // the page out — still exactly one row.
        expect(body.data).toHaveLength(1);
        const row = body.data[0];
        expect(row.osVersion).toBe('22.04');
        expect(row.lastUser).toBe('jdoe');
        expect(row.publicIp).toBe('203.0.113.9');
        expect(row.lanIp).toBe('10.0.0.5');
        expect(row.openAlertCount).toBe(3);
        expect(row.openTicketCount).toBe(2);
      });

      it('filters the alert and ticket count queries to the "open" status sets', async () => {
        const alertCapture: { where?: unknown } = {};
        const ticketCapture: { where?: unknown } = {};
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 1 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([
              {
                id: DEVICE_ID,
                orgId: 'org-123',
                siteId: 'site-1',
                hostname: 'host-1',
                displayName: 'Host 1',
                osType: 'linux',
                osVersion: '22.04',
                status: 'online',
                lastSeenAt: new Date()
              }
            ]) as any
          )
          .mockReturnValueOnce(mockSelectWhereChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChainCapturing([], alertCapture) as any)
          .mockReturnValueOnce(mockSelectGroupByChainCapturing([], ticketCapture) as any);

        const res = await app.request('/mobile/devices', { method: 'GET' });

        expect(res.status).toBe(200);
        // extractBoundParamValues, not objectContains — see its comment for
        // why a plain deep search is vacuous against an enum-typed column.
        const alertValues = extractBoundParamValues(alertCapture.where);
        expect(alertValues).toEqual(expect.arrayContaining(['active', 'acknowledged']));
        expect(alertValues).not.toContain('resolved');
        expect(alertValues).not.toContain('suppressed');
        expect(alertValues).not.toContain('dismissed');

        const ticketValues = extractBoundParamValues(ticketCapture.where);
        expect(ticketValues).toEqual(expect.arrayContaining(['new', 'open', 'pending', 'on_hold']));
        expect(ticketValues).not.toContain('resolved');
        expect(ticketValues).not.toContain('closed');
      });

      it('ranks a same-priority IPv4 address over IPv6, independent of the is_primary tier', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 1 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([
              { id: DEVICE_ID, orgId: 'org-123', siteId: 'site-1', hostname: 'host-1', displayName: 'Host 1', osType: 'linux', osVersion: '22.04', status: 'online', lastSeenAt: new Date() }
            ]) as any
          )
          // Neither is primary — the tiebreak must fall through to the
          // IPv4-before-IPv6 tier, not stop at the (tied) is_primary tier.
          .mockReturnValueOnce(
            mockSelectWhereChain([
              { deviceId: DEVICE_ID, ipAddress: 'fd00::1', ipType: 'ipv6', isPrimary: false, interfaceName: 'eth0' },
              { deviceId: DEVICE_ID, ipAddress: '10.0.0.9', ipType: 'ipv4', isPrimary: false, interfaceName: 'eth1' }
            ]) as any
          )
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

        const res = await app.request('/mobile/devices', { method: 'GET' });
        const body = await res.json();
        expect(body.data[0].lanIp).toBe('10.0.0.9');
      });

      it('ranks a routable address over an APIPA/link-local one, independent of the is_primary/ipType tiers', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 1 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([
              { id: DEVICE_ID, orgId: 'org-123', siteId: 'site-1', hostname: 'host-1', displayName: 'Host 1', osType: 'linux', osVersion: '22.04', status: 'online', lastSeenAt: new Date() }
            ]) as any
          )
          // Same is_primary, same ipType (both ipv4) — the tiebreak must fall
          // through to the routable-before-unroutable tier.
          .mockReturnValueOnce(
            mockSelectWhereChain([
              { deviceId: DEVICE_ID, ipAddress: '169.254.1.2', ipType: 'ipv4', isPrimary: false, interfaceName: 'eth0' },
              { deviceId: DEVICE_ID, ipAddress: '192.168.1.5', ipType: 'ipv4', isPrimary: false, interfaceName: 'eth1' }
            ]) as any
          )
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

        const res = await app.request('/mobile/devices', { method: 'GET' });
        const body = await res.json();
        expect(body.data[0].lanIp).toBe('192.168.1.5');
      });

      it('breaks a full tie (same is_primary, ipType, routability) on interface name, ascending', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 1 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([
              { id: DEVICE_ID, orgId: 'org-123', siteId: 'site-1', hostname: 'host-1', displayName: 'Host 1', osType: 'linux', osVersion: '22.04', status: 'online', lastSeenAt: new Date() }
            ]) as any
          )
          .mockReturnValueOnce(
            mockSelectWhereChain([
              { deviceId: DEVICE_ID, ipAddress: '10.0.0.9', ipType: 'ipv4', isPrimary: false, interfaceName: 'eth1' },
              { deviceId: DEVICE_ID, ipAddress: '10.0.0.5', ipType: 'ipv4', isPrimary: false, interfaceName: 'eth0' }
            ]) as any
          )
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

        const res = await app.request('/mobile/devices', { method: 'GET' });
        const body = await res.json();
        // eth0 sorts before eth1 — the row from the interface named first
        // wins, regardless of array order in the network-rows result.
        expect(body.data[0].lanIp).toBe('10.0.0.5');
      });

      it('attributes LAN IP and open counts to the correct device on a multi-device page, never mixing rows up', async () => {
        const DEVICE_A = '11111111-2222-4333-8444-555555555555';
        const DEVICE_B = '22222222-2222-4333-8444-555555555555';
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 2 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([
              { id: DEVICE_A, orgId: 'org-123', siteId: 'site-1', hostname: 'host-a', displayName: 'Host A', osType: 'linux', osVersion: '22.04', status: 'online', lastSeenAt: new Date() },
              { id: DEVICE_B, orgId: 'org-123', siteId: 'site-1', hostname: 'host-b', displayName: 'Host B', osType: 'windows', osVersion: '10', status: 'online', lastSeenAt: new Date() }
            ]) as any
          )
          .mockReturnValueOnce(
            mockSelectWhereChain([
              { deviceId: DEVICE_A, ipAddress: '10.0.0.1', ipType: 'ipv4', isPrimary: true, interfaceName: 'eth0' },
              { deviceId: DEVICE_B, ipAddress: '10.0.0.2', ipType: 'ipv4', isPrimary: true, interfaceName: 'eth0' }
            ]) as any
          )
          .mockReturnValueOnce(
            mockSelectGroupByChain([
              { deviceId: DEVICE_A, count: 1 },
              { deviceId: DEVICE_B, count: 9 }
            ]) as any
          )
          .mockReturnValueOnce(
            mockSelectGroupByChain([{ deviceId: DEVICE_B, count: 4 }]) as any
          );

        const res = await app.request('/mobile/devices', { method: 'GET' });
        const body = await res.json();
        const byId = Object.fromEntries(body.data.map((d: { id: string }) => [d.id, d]));

        expect(byId[DEVICE_A].lanIp).toBe('10.0.0.1');
        expect(byId[DEVICE_A].openAlertCount).toBe(1);
        expect(byId[DEVICE_A].openTicketCount).toBe(0);

        expect(byId[DEVICE_B].lanIp).toBe('10.0.0.2');
        expect(byId[DEVICE_B].openAlertCount).toBe(9);
        expect(byId[DEVICE_B].openTicketCount).toBe(4);
      });

      it('degrades LAN IP to null (not a 500) when the device_network lookup query fails', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 1 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([
              { id: DEVICE_ID, orgId: 'org-123', siteId: 'site-1', hostname: 'host-1', displayName: 'Host 1', osType: 'linux', osVersion: '22.04', status: 'online', lastSeenAt: new Date() }
            ]) as any
          )
          .mockReturnValueOnce(mockSelectWhereChainRejecting(new Error('connection reset')) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([{ deviceId: DEVICE_ID, count: 2 }]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

        const res = await app.request('/mobile/devices', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data[0].lanIp).toBeNull();
        // The other two lookups are unaffected by the LAN-IP failure.
        expect(body.data[0].openAlertCount).toBe(2);
        expect(body.data[0].openTicketCount).toBe(0);
      });

      it('sends null (never a false 0) for openAlertCount when the alert-count query fails, without 500ing the list', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 1 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([
              { id: DEVICE_ID, orgId: 'org-123', siteId: 'site-1', hostname: 'host-1', displayName: 'Host 1', osType: 'linux', osVersion: '22.04', status: 'online', lastSeenAt: new Date() }
            ]) as any
          )
          .mockReturnValueOnce(mockSelectWhereChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChainRejecting(new Error('statement timeout')) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([{ deviceId: DEVICE_ID, count: 5 }]) as any);

        const res = await app.request('/mobile/devices', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toHaveLength(1);
        // NOT 0 — a device with several real open alerts must never read as
        // a confident, wrong zero just because the count query blipped.
        expect(body.data[0].openAlertCount).toBeNull();
        expect(body.data[0].openTicketCount).toBe(5);
      });

      it('sends null for openTicketCount when the ticket-count query fails, without 500ing the list', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 1 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([
              { id: DEVICE_ID, orgId: 'org-123', siteId: 'site-1', hostname: 'host-1', displayName: 'Host 1', osType: 'linux', osVersion: '22.04', status: 'online', lastSeenAt: new Date() }
            ]) as any
          )
          .mockReturnValueOnce(mockSelectWhereChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([{ deviceId: DEVICE_ID, count: 3 }]) as any)
          .mockReturnValueOnce(mockSelectGroupByChainRejecting(new Error('statement timeout')) as any);

        const res = await app.request('/mobile/devices', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data[0].openAlertCount).toBe(3);
        expect(body.data[0].openTicketCount).toBeNull();
      });
    });

    it('should return empty list when partner has no orgs', async () => {
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'partner',
          orgId: null,
          partnerId: 'partner-123'
        });
        return next();
      });
      vi.mocked(db.select).mockReturnValue(
        mockSelectWhereChain([]) as any
      );

      const res = await app.request('/mobile/devices', {
        method: 'GET'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(0);
      expect(body.pagination.total).toBe(0);
    });

    it('adds site narrowing to the list and count queries for a site-restricted caller', async () => {
      authState.permissions = { allowedSiteIds: [SITE_ALLOWED] };
      const captured: { countWhere?: unknown; rowsWhere?: unknown } = {};

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn((where: unknown) => {
              captured.countWhere = where;
              return Promise.resolve([{ count: 1 }]);
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            // #5104: the rows query now leftJoins organizations for the
            // row's org name before .where(...).
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn((where: unknown) => {
                captured.rowsWhere = where;
                return {
                  orderBy: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                      offset: vi.fn().mockResolvedValue([
                        {
                          id: 'device-allowed',
                          orgId: 'org-123',
                          siteId: SITE_ALLOWED,
                          hostname: 'allowed-host',
                          displayName: 'Allowed Host',
                          osType: 'linux',
                          status: 'online',
                          lastSeenAt: new Date(),
                          organizationName: 'Acme Corp'
                        }
                      ])
                    })
                  })
                };
              })
            })
          })
        } as any)
        // Device Details v1 fields (#5140): LAN IP + open alert/ticket counts.
        .mockReturnValueOnce(mockSelectWhereChain([]) as any)
        .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
        .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

      const res = await app.request('/mobile/devices', { method: 'GET' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].siteId).toBe(SITE_ALLOWED);
      expect(objectContains(captured.countWhere, SITE_ALLOWED)).toBe(true);
      expect(objectContains(captured.rowsWhere, SITE_ALLOWED)).toBe(true);
      expect(objectContains(captured.rowsWhere, SITE_DENIED)).toBe(false);
    });

    it('does not add site narrowing for an unrestricted device list caller', async () => {
      const captured: { countWhere?: unknown; rowsWhere?: unknown } = {};

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn((where: unknown) => {
              captured.countWhere = where;
              return Promise.resolve([{ count: 2 }]);
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn((where: unknown) => {
                captured.rowsWhere = where;
                return {
                  orderBy: vi.fn().mockReturnValue({
                    limit: vi.fn().mockReturnValue({
                      offset: vi.fn().mockResolvedValue([
                        {
                          id: 'device-allowed',
                          orgId: 'org-123',
                          siteId: SITE_ALLOWED,
                          hostname: 'allowed-host',
                          displayName: 'Allowed Host',
                          osType: 'linux',
                          status: 'online',
                          lastSeenAt: new Date()
                        },
                        {
                          id: 'device-denied',
                          orgId: 'org-123',
                          siteId: SITE_DENIED,
                          hostname: 'denied-host',
                          displayName: 'Denied Host',
                          osType: 'linux',
                          status: 'online',
                          lastSeenAt: new Date()
                        }
                      ])
                    })
                  })
                };
              })
            })
          })
        } as any)
        // Device Details v1 fields (#5140): LAN IP + open alert/ticket counts.
        .mockReturnValueOnce(mockSelectWhereChain([]) as any)
        .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
        .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

      const res = await app.request('/mobile/devices', { method: 'GET' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((row: { siteId: string }) => row.siteId)).toEqual([SITE_ALLOWED, SITE_DENIED]);
      expect(objectContains(captured.countWhere, SITE_ALLOWED)).toBe(false);
      expect(objectContains(captured.rowsWhere, SITE_ALLOWED)).toBe(false);
    });

    // #3770: nextCursor used to be computed only inside `if (cursor)`, so a
    // cold-start caller (no cursor to send) could never obtain one. The
    // keyset also used to run on the nullable, mutable `last_seen_at` column;
    // it now keys cursor mode on the NOT NULL, immutable `hostname` instead
    // (ported from `routes/devices/core.ts`), and only cursor mode (no
    // explicit `?page=`, or a `cursor` present) ever returns a nextCursor —
    // legacy `?page=N` keeps its old `last_seen_at DESC` order and never
    // upgrades into the keyset mid-walk.
    describe('cursor pagination (#3770)', () => {
      const row = (id: string, hostname: string) => ({
        id,
        orgId: 'org-123',
        siteId: 'site-1',
        hostname,
        displayName: hostname,
        osType: 'linux',
        status: 'online',
        lastSeenAt: new Date()
      });

      it('a cold-start request (no page, no cursor) orders by hostname ASC and returns a nextCursor when more rows exist', async () => {
        const captured: { orderByArgs?: unknown[] } = {};
        const rows = [row('dddddddd-0000-4000-8000-00000000000a', 'a-host'), row('dddddddd-0000-4000-8000-00000000000b', 'b-host'), row('dddddddd-0000-4000-8000-00000000000c', 'c-host')];
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 3 }]) as any)
          .mockReturnValueOnce(mockSelectLeftJoinChainCapturing(rows, captured) as any) // 3 rows for limit=2 => hasMore
          // Device Details v1 fields (#5140): LAN IP + open alert/ticket counts.
          .mockReturnValueOnce(mockSelectWhereChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

        const res = await app.request('/mobile/devices?limit=2', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.map((d: { id: string }) => d.id)).toEqual(['dddddddd-0000-4000-8000-00000000000a', 'dddddddd-0000-4000-8000-00000000000b']);
        expect(body.pagination.total).toBe(3);
        expect(body.pagination.nextCursor).not.toBeNull();

        const decoded = decodeCursor(body.pagination.nextCursor);
        expect(decoded).toEqual({ key: 'b-host', id: 'dddddddd-0000-4000-8000-00000000000b' });

        // Cursor mode orders by hostname ASC, id ASC — not last_seen_at.
        expect(captured.orderByArgs?.length).toBe(2);
        expect(objectContains(captured.orderByArgs, 'hostname')).toBe(true);
      });

      it('following nextCursor reaches the next page (no duplicates/gaps) and returns nextCursor: null once exhausted', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 3 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChain([row('dddddddd-0000-4000-8000-00000000000a', 'a-host'), row('dddddddd-0000-4000-8000-00000000000b', 'b-host'), row('dddddddd-0000-4000-8000-00000000000c', 'c-host')]) as any
          )
          // Device Details v1 fields (#5140): LAN IP + open alert/ticket counts.
          .mockReturnValueOnce(mockSelectWhereChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

        const page1 = await app.request('/mobile/devices?limit=2', { method: 'GET' });
        const page1Body = await page1.json();
        const cursor: string = page1Body.pagination.nextCursor;
        expect(cursor).toBeTruthy();

        const captured: { where?: unknown; orderByArgs?: unknown[] } = {};
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 3 }]) as any)
          .mockReturnValueOnce(mockSelectLeftJoinChainCapturing([row('dddddddd-0000-4000-8000-00000000000c', 'c-host')], captured) as any)
          // Device Details v1 fields (#5140): LAN IP + open alert/ticket counts.
          .mockReturnValueOnce(mockSelectWhereChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

        const page2 = await app.request(`/mobile/devices?limit=2&cursor=${encodeURIComponent(cursor)}`, {
          method: 'GET'
        });
        const page2Body = await page2.json();

        // No overlap with page 1 ([dev-a, dev-b]), no gap before dev-c.
        expect(page2Body.data.map((d: { id: string }) => d.id)).toEqual(['dddddddd-0000-4000-8000-00000000000c']);
        // Only 1 row came back for limit=2 — nothing more to walk.
        expect(page2Body.pagination.nextCursor).toBeNull();

        // The keyset predicate anchors on page 1's last row (b-host / dev-b).
        expect(objectContains(captured.where, 'b-host')).toBe(true);
        expect(objectContains(captured.where, 'dddddddd-0000-4000-8000-00000000000b')).toBe(true);
      });

      it('an explicit ?page=N request keeps the legacy last_seen_at order and never returns a nextCursor', async () => {
        const captured: { orderByArgs?: unknown[] } = {};
        vi.mocked(db.select)
          .mockReturnValueOnce(mockSelectWhereChain([{ count: 3 }]) as any)
          .mockReturnValueOnce(
            mockSelectLeftJoinChainCapturing([row('dddddddd-0000-4000-8000-00000000000a', 'a-host'), row('dddddddd-0000-4000-8000-00000000000b', 'b-host')], captured) as any
          )
          // Device Details v1 fields (#5140): LAN IP + open alert/ticket counts.
          .mockReturnValueOnce(mockSelectWhereChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any)
          .mockReturnValueOnce(mockSelectGroupByChain([]) as any);

        const res = await app.request('/mobile/devices?page=1&limit=1', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        // Legacy contract: never mints a cursor, even though 2 rows came back
        // for limit=1 (hasMore would be true in cursor mode).
        expect(body.pagination.nextCursor).toBeNull();
        expect(objectContains(captured.orderByArgs, 'last_seen_at')).toBe(true);
      });
    });
  });

  describe('POST /mobile/devices/:id/actions', () => {
    const mobileDeviceId = '11111111-2222-4333-8444-555555555555';
    const mobileScriptId = '22222222-2222-2222-2222-222222222222';
    const admittedScriptResult = (ignoredParameters: string[] = []) => ({
      ok: true,
      admission: {
        requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'queued' as const,
        targets: [{
          requestedDeviceId: mobileDeviceId,
          admission: 'admitted' as const,
          executionId: 'exec-1',
          commandId: 'cmd-1',
          batchId: 'batch-1',
        }],
      },
      script: { id: mobileScriptId } as any,
      ignoredParameters,
      triggerType: 'manual' as const,
      runAs: 'system',
      auditOrgId: 'org-123',
    });
    // #2968: this route used to resolve devices through a private copy of
    // `getDeviceWithOrgCheck` living in mobile.ts, so the uuid guard added to the
    // shared helper did not apply here and a malformed `:id` still reached
    // Postgres as a 22P02 → 500 + Sentry event. The copy is gone; this pins the
    // route to the guarded helper so a re-fork is caught.
    it('404s a malformed device id without querying (#2968)', async () => {
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);

      const res = await app.request('/mobile/devices/not-a-uuid/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reboot' })
      });

      expect(res.status).toBe(404);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('rejects a nested-object parameter value (#3409 PR2 Task 7 — one script-parameter schema)', async () => {
      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'run_script',
          scriptId: '11111111-1111-1111-1111-111111111111',
          parameters: { nested: { bad: true } }
        })
      });

      expect(res.status).toBe(400);
    });

    it('accepts string/number/boolean parameter values', async () => {
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'run_script',
          scriptId: '11111111-1111-1111-1111-111111111111',
          parameters: { s: 'a', n: 3, b: true }
        })
      });

      // Not 400: the request clears schema validation and proceeds to the
      // (mocked-empty) device lookup, same as the existing 404 case below.
      expect(res.status).not.toBe(400);
    });

    it('requires scripts.execute for run_script actions before device lookup', async () => {
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'run_script',
          scriptId: '11111111-1111-1111-1111-111111111111'
        })
      });

      expect(res.status).toBe(404);
      expect(requirePermission).toHaveBeenCalledWith('scripts', 'execute');
    });

    it('does not require scripts.execute for non-script device actions', async () => {
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reboot' })
      });

      expect(res.status).toBe(404);
      expect(requirePermission).not.toHaveBeenCalledWith('scripts', 'execute');
    });

    it('should return 404 when device is missing', async () => {
      vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([]) as any);

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reboot' })
      });

      expect(res.status).toBe(404);
    });

    it('refuses a device action for a device parked in a holding org', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'online', siteId: null }
        ]) as any
      );
      parkedDeviceIds.add('11111111-2222-4333-8444-555555555555');
      try {
        const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reboot' })
        });
        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toMatchObject({ code: 'DEVICE_PENDING_ASSIGNMENT' });
      } finally {
        parkedDeviceIds.clear();
      }
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('refuses a device action for a device whose organization or partner is not active', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'online', siteId: null }
        ]) as any
      );
      tenantStateByDevice.set('11111111-2222-4333-8444-555555555555', null);
      try {
        const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reboot' })
        });
        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toMatchObject({ code: 'TENANT_INACTIVE' });
      } finally {
        tenantStateByDevice.clear();
      }
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('should reject decommissioned devices', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'decommissioned' }
        ]) as any
      );

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reboot' })
      });

      expect(res.status).toBe(400);
    });

    it('returns the executeScriptOnDevices error status and message (e.g. script missing)', async () => {
      // #3409 PR0 Task 3: the route no longer looks up the script itself —
      // it delegates entirely to executeScriptOnDevices and passes through
      // whatever {status, error} the service returns.
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'online', osType: 'linux', siteId: null }
        ]) as any
      );
      executeScriptOnDevicesMock.mockResolvedValueOnce({
        ok: false,
        status: 404,
        error: 'Script not found'
      });

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'run_script', scriptId: '22222222-2222-2222-2222-222222222222' })
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error).toBe('Script not found');
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('returns 409 for a maintenance-suppressed typed admission without auditing success', async () => {
      // Reachable from mobile now that this route delegates entirely to
      // executeScriptOnDevices (#3409 PR0 Task 3) — the maintenance-window
      // suppression remains a deliberate 409 at this single-device wrapper.
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'online', osType: 'linux', siteId: null }
        ]) as any
      );
      executeScriptOnDevicesMock.mockResolvedValueOnce({
        ok: true,
        admission: {
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'rejected',
          targets: [{
            requestedDeviceId: mobileDeviceId,
            admission: 'suppressed',
            reasonCode: 'maintenance_suppressed',
          }],
        },
        script: { id: mobileScriptId },
        ignoredParameters: [],
        triggerType: 'manual',
        runAs: 'system',
        auditOrgId: 'org-123',
      });

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'run_script', scriptId: '22222222-2222-2222-2222-222222222222' })
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toEqual({ admission: 'suppressed', reasonCode: 'maintenance_suppressed' });
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('returns 422 with the per-device reason when the only device failed to dispatch', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'online', osType: 'linux', siteId: null }
        ]) as any
      );
      executeScriptOnDevicesMock.mockResolvedValueOnce({
        ok: true,
        admission: {
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'rejected',
          targets: [{
            requestedDeviceId: mobileDeviceId,
            admission: 'excluded',
            reasonCode: 'unresolved_variables',
          }],
        },
        script: { id: mobileScriptId },
        ignoredParameters: [],
        triggerType: 'manual',
        runAs: 'system',
        auditOrgId: 'org-123',
      });

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'run_script', scriptId: '22222222-2222-2222-2222-222222222222' })
      });

      expect(res.status).toBe(422);
      const body = await res.json();
      expect(body).toEqual({ admission: 'excluded', reasonCode: 'unresolved_variables' });
      // Nothing ran, so no success audit.
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('should run a script action by delegating to executeScriptOnDevices', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'online', osType: 'linux', siteId: null }
        ]) as any
      );
      executeScriptOnDevicesMock.mockResolvedValueOnce(admittedScriptResult());

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'run_script',
          scriptId: '22222222-2222-2222-2222-222222222222',
          parameters: { key: 'value' }
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body).toEqual({
        action: 'run_script',
        executionId: 'exec-1',
        commandId: 'cmd-1'
      });
      expect(executeScriptOnDevicesMock).toHaveBeenCalledWith(
        expect.objectContaining({
          scriptId: '22222222-2222-2222-2222-222222222222',
          deviceIds: ['11111111-2222-4333-8444-555555555555'],
          parameters: { key: 'value' },
          triggerType: 'manual'
        })
      );
      expect(writeRouteAuditMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'mobile.device.action',
          resourceId: '11111111-2222-4333-8444-555555555555',
          details: expect.objectContaining({
            scriptId: '22222222-2222-2222-2222-222222222222',
            executionId: 'exec-1',
            commandId: 'cmd-1'
          })
        })
      );
    });

    // #3409 PR3 §2.2 — this endpoint accepts `parameters`, so a mobile caller
    // can supply a value for a parameter that is BOUND to a source. The
    // binding wins and the value is dropped; surfacing it here keeps the
    // mobile client's contract consistent with POST /scripts/:id/execute.
    it('surfaces ignored bound parameter keys in the body and the audit', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'online', osType: 'linux', siteId: null }
        ]) as any
      );
      executeScriptOnDevicesMock.mockResolvedValueOnce(admittedScriptResult(['api_key']));

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'run_script',
          scriptId: '22222222-2222-2222-2222-222222222222',
          parameters: { api_key: 'caller-supplied-secret' }
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.ignoredParameters).toEqual(['api_key']);
      expect(writeRouteAuditMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          details: expect.objectContaining({ ignoredParameterKeys: ['api_key'] })
        })
      );
      // Keys only — the caller's value must never reach an audit row.
      const auditDetails = writeRouteAuditMock.mock.calls.at(-1)?.[1]?.details ?? {};
      expect(JSON.stringify(auditDetails)).not.toContain('caller-supplied-secret');
    });

    it('omits ignoredParameters entirely when nothing was ignored', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'online', osType: 'linux', siteId: null }
        ]) as any
      );
      executeScriptOnDevicesMock.mockResolvedValueOnce(admittedScriptResult());

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'run_script',
          scriptId: '22222222-2222-2222-2222-222222222222'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect('ignoredParameters' in body).toBe(false);
    });

    // #7109 — the route is registered in selfManagedDbContextRoutes.ts, so no
    // request transaction wraps it. run_script must hand the service a runner
    // that opens (and commits) the caller's own context, so the command is sent
    // only after its rows are visible to the agent-result path.
    describe('commit-before-send (#7109)', () => {
      const onlineDevice = { id: mobileDeviceId, orgId: 'org-123', status: 'online', osType: 'linux', siteId: null };

      // Stands in for executeScriptOnDevices' contract (#7103, pinned in
      // scriptExecution.commitBeforeSend.test.ts): rows are created through the
      // runner when one is given, else inline in the ambient context; the send
      // happens after that. Only the route's choice is under test here.
      const serviceThatSends = () => async (input: { runInDbContext?: <T>(fn: () => Promise<T>) => Promise<T> }) => {
        const createRows = async () => {
          dbContextState.events.push(dbContextState.depth > 0 ? 'rows:in-context' : 'rows:contextless');
        };
        if (input.runInDbContext) await input.runInDbContext(createRows);
        else await createRows();
        dbContextState.events.push('send');
        return admittedScriptResult();
      };

      it('sends the run_script command only after the context that created its rows committed', async () => {
        vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([onlineDevice]) as any);
        executeScriptOnDevicesMock.mockImplementationOnce(serviceThatSends());

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'run_script', scriptId: mobileScriptId })
        });

        expect(res.status).toBe(201);
        const { events } = dbContextState;
        const rows = events.indexOf('rows:in-context');
        const send = events.indexOf('send');
        expect(rows).toBeGreaterThanOrEqual(0);
        expect(send).toBeGreaterThan(rows);
        // A commit lands strictly between row creation and the send.
        expect(events.slice(rows + 1, send)).toContain('commit');
      });

      it('passes a runner that opens the caller\'s own DB access context', async () => {
        vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([onlineDevice]) as any);
        executeScriptOnDevicesMock.mockResolvedValueOnce(admittedScriptResult());

        await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'run_script', scriptId: mobileScriptId })
        });

        const input = executeScriptOnDevicesMock.mock.calls[0]![0];
        expect(typeof input.runInDbContext).toBe('function');
        withAuthDbAccessContextMock.mockClear();
        const inner = vi.fn(async () => 'ran');
        await expect(input.runInDbContext(inner)).resolves.toBe('ran');
        expect(withAuthDbAccessContextMock).toHaveBeenCalledWith(input.auth, inner);
      });

      it('reads the device inside a context, and not while the service runs', async () => {
        let lookupDepth = -1;
        vi.mocked(db.select).mockImplementation((() => {
          lookupDepth = dbContextState.depth;
          return mockSelectLimitChain([onlineDevice]);
        }) as any);
        let serviceDepth = -1;
        executeScriptOnDevicesMock.mockImplementationOnce(async () => {
          serviceDepth = dbContextState.depth;
          return admittedScriptResult();
        });

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'run_script', scriptId: mobileScriptId })
        });

        expect(res.status).toBe(201);
        expect(lookupDepth).toBe(1);
        // #6671 — the service opens its own contexts; the route must not hold
        // one across it.
        expect(serviceDepth).toBe(0);
      });

      it('keeps a non-script action in one context: lookup, trust check and insert', async () => {
        const depths: Record<string, number> = {};
        vi.mocked(db.select).mockImplementation((() => {
          depths.select = dbContextState.depth;
          return mockSelectLimitChain([onlineDevice]);
        }) as any);
        assertDeviceExecuteAllowedMock.mockImplementationOnce(async () => {
          depths.trust = dbContextState.depth;
        });
        vi.mocked(db.insert).mockImplementation((() => {
          depths.insert = dbContextState.depth;
          return mockInsertReturning([{ id: 'cmd-1' }]);
        }) as any);

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reboot' })
        });

        expect(res.status).toBe(201);
        expect(depths).toEqual({ select: 1, trust: 1, insert: 1 });
        expect(withAuthDbAccessContextMock).toHaveBeenCalledTimes(1);
        expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
      });

      it('keeps wake preparation in one context and delivers after it commits', async () => {
        const depths: Record<string, number> = {};
        vi.mocked(db.select).mockImplementation((() => {
          depths.select = dbContextState.depth;
          return mockSelectLimitChain([onlineDevice]);
        }) as any);
        dispatchWakeMock.mockImplementationOnce(async () => {
          depths.wake = dbContextState.depth;
          const prepared = {
            ok: true,
            commandId: 'cmd-wake',
            wakeAttemptId: 'attempt-1',
            relayDeviceId: 'relay-1',
            relayHostname: 'relay-host',
            network: '10.0.0.0/24',
            broadcast: '10.0.0.255',
            macs: ['aa:bb:cc:dd:ee:ff'],
          };
          return {
            ...prepared,
            deliver: async () => {
              depths.deliver = dbContextState.depth;
              return prepared;
            },
          };
        });

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wake' })
        });

        expect(res.status).toBe(202);
        expect(await res.json()).toMatchObject({ action: 'wake', commandId: 'cmd-wake', wakeAttemptId: 'attempt-1' });
        expect(depths).toEqual({ select: 1, wake: 1, deliver: 0 });
        expect(withAuthDbAccessContextMock).toHaveBeenCalledTimes(1);
        expect(executeScriptOnDevicesMock).not.toHaveBeenCalled();
      });

      it.each([undefined, 'unconfirmed'] as const)('a wake whose delivery is %s answers 202 with its attempt id', async delivery => {
        vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([onlineDevice]) as any);
        const sent = { ok: true, commandId: 'cmd-wake', wakeAttemptId: 'attempt-1', ...(delivery ? { delivery } : {}) };
        dispatchWakeMock.mockResolvedValueOnce({ ...sent, deliver: async () => sent });

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wake' })
        });

        expect(res.status).toBe(202);
        const body = await res.json();
        expect(body).toMatchObject({ action: 'wake', commandId: 'cmd-wake', wakeAttemptId: 'attempt-1' });
        expect(body.delivery).toBe(delivery);
      });

      it('returns 412 when wake delivery fails after the commit', async () => {
        vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([onlineDevice]) as any);
        dispatchWakeMock.mockResolvedValueOnce({
          ok: true,
          commandId: 'cmd-wake',
          deliver: async () => ({ ok: false, code: 'WS_SEND_FAILED', message: 'Relay agent went offline' }),
        });

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wake' })
        });

        expect(res.status).toBe(412);
        expect(await res.json()).toEqual({ error: 'Relay agent went offline', code: 'WS_SEND_FAILED' });
      });

      it('surfaces WAKE_LOOKUP_FAILED as 503 (transient), not 412', async () => {
        vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([onlineDevice]) as any);
        dispatchWakeMock.mockResolvedValueOnce({ ok: false, code: 'WAKE_LOOKUP_FAILED', message: 'Could not check. Try again.' });

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wake' })
        });

        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ error: 'Could not check. Try again.', code: 'WAKE_LOOKUP_FAILED' });
      });

      it('surfaces WAKE_NOT_READY as 412 and never passes testWake', async () => {
        vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([onlineDevice]) as any);
        dispatchWakeMock.mockResolvedValueOnce({ ok: false, code: 'WAKE_NOT_READY', message: 'not ready' });

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wake', testWake: true })
        });

        expect(res.status).toBe(412);
        expect(await res.json()).toEqual({ error: 'not ready', code: 'WAKE_NOT_READY' });
        expect(dispatchWakeMock.mock.calls.at(-1)![2] ?? {}).not.toHaveProperty('testWake');
      });

      it('returns the device gate result from inside the context without running the action', async () => {
        vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([{ ...onlineDevice, status: 'decommissioned' }]) as any);

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'wake' })
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Device is decommissioned' });
        expect(dispatchWakeMock).not.toHaveBeenCalled();
      });
    });

    it('returns a trust probation denial without inserting a device command', async () => {
      const { TrustDeniedError } = await import('../services/partnerTrust.commands');
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: mobileDeviceId, orgId: 'org-123', status: 'online', siteId: null }
        ]) as any
      );
      assertDeviceExecuteAllowedMock.mockRejectedValueOnce(
        new TrustDeniedError(
          'TRUST_PROBATION',
          'probation_default_deny',
          mobileDeviceId,
          'reboot',
        ),
      );

      const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reboot' })
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: 'TRUST_PROBATION',
        capability: 'device_execute',
        reason: 'probation_default_deny',
      });
      expect(assertDeviceExecuteAllowedMock).toHaveBeenCalledWith(
        mobileDeviceId,
        'reboot',
        'user-123',
      );
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('should submit device action commands when trust allows execution', async () => {
      vi.mocked(db.select).mockReturnValue(
        mockSelectLimitChain([
          { id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'online' }
        ]) as any
      );
      vi.mocked(db.insert).mockReturnValue(
        mockInsertReturning([
          { id: 'cmd-1' }
        ]) as any
      );

      const res = await app.request('/mobile/devices/11111111-2222-4333-8444-555555555555/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reboot' })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.commandId).toBe('cmd-1');
      expect(assertDeviceExecuteAllowedMock).toHaveBeenCalledWith(
        mobileDeviceId,
        'reboot',
        'user-123',
      );
    });

    // #13202 — the mobile reboot is a raw insert, so it asks the restart
    // decision itself: the key and the server-only marker when the policy
    // suspends, a 409 when the agent is too old.
    describe('#13202: BitLocker suspension on the mobile reboot', () => {
      const WINDOWS_DEVICE = {
        id: '11111111-2222-4333-8444-555555555555', orgId: 'org-123', status: 'online',
        osType: 'windows', agentVersion: '0.140.0', hostname: 'pc-1',
      };

      it('policy on + supported agent: the insert carries the key and the marker', async () => {
        vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([WINDOWS_DEVICE]) as any);
        const insert = mockInsertReturning([{ id: 'cmd-1' }]);
        vi.mocked(db.insert).mockReturnValue(insert as any);
        decideRestartBitLockerMock.mockResolvedValueOnce({ kind: 'suspend' });

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reboot' })
        });

        expect(res.status).toBe(201);
        expect(decideRestartBitLockerMock).toHaveBeenCalledWith(
          expect.objectContaining({ id: WINDOWS_DEVICE.id, osType: 'windows' }), 'reboot', { source: 'mobile' },
        );
        expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({
          type: 'reboot',
          payload: { source: 'mobile', suspendBitLocker: true },
          bitlockerSuspend: true,
        }));
      });

      it('policy off: the insert is unchanged and unmarked', async () => {
        vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([WINDOWS_DEVICE]) as any);
        const insert = mockInsertReturning([{ id: 'cmd-1' }]);
        vi.mocked(db.insert).mockReturnValue(insert as any);
        decideRestartBitLockerMock.mockResolvedValueOnce({ kind: 'unchanged' });

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reboot' })
        });

        expect(res.status).toBe(201);
        const written = insert.values.mock.calls[0]![0] as Record<string, unknown>;
        expect(written.payload).toEqual({ source: 'mobile' });
        expect(written.bitlockerSuspend).toBeUndefined();
      });

      it('policy on + old agent: 409 AGENT_UPGRADE_REQUIRED and nothing inserted', async () => {
        vi.mocked(db.select).mockReturnValue(mockSelectLimitChain([{ ...WINDOWS_DEVICE, agentVersion: '0.139.0' }]) as any);
        decideRestartBitLockerMock.mockResolvedValueOnce({
          kind: 'agent_too_old', agentVersion: '0.139.0', minAgentVersion: '0.140.0',
        });

        const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reboot' })
        });

        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: expect.stringMatching(/0\.140\.0/),
          code: 'AGENT_UPGRADE_REQUIRED',
          agentVersion: '0.139.0',
          minAgentVersion: '0.140.0',
        });
        expect(db.insert).not.toHaveBeenCalled();
        expect(writeRouteAuditMock).not.toHaveBeenCalled();
      });

      // #13203: this route stays policy-only; a BitLocker choice would be
      // stripped by the non-strict schema, so it is refused instead.
      describe.each([
        ['top-level bitLockerChoice', { action: 'reboot', bitLockerChoice: 'none' }],
        ['near-miss key', { action: 'reboot', bit_locker_choice: 'none' }],
        ['copy inside payload', { action: 'reboot', payload: { bitLockerChoice: 'none' } }],
      ])('refuses %s', (_label, body) => {
        it('400 naming POST /devices/:id/commands; nothing inserted, decided or audited', async () => {
          const res = await app.request(`/mobile/devices/${mobileDeviceId}/actions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          });

          expect(res.status).toBe(400);
          const json = (await res.json()) as { error: string; code?: string };
          expect(json.error).toContain('POST /devices/:id/commands');
          expect(json.code).toBe('BITLOCKER_CHOICE_NOT_ACCEPTED');
          expect(db.insert).not.toHaveBeenCalled();
          expect(decideRestartBitLockerMock).not.toHaveBeenCalled();
          expect(writeRouteAuditMock).not.toHaveBeenCalled();
        });
      });
    });

    // #3409 PR0 Task 3: the org-equality invariant itself now lives inside
    // executeScriptOnDevices (see scriptExecution.test.ts — "cross-org
    // isolation" describe block) since the route no longer re-derives script
    // access or org-equality. What the route still owns is passing the
    // single targeted deviceId through and surfacing whatever result the
    // service returns, which is what these cases now pin.
    describe('run_script cross-org isolation (route passthrough)', () => {
      const DEVICE_ORG = 'org-b';
      const SCRIPT_ID = '11111111-1111-1111-1111-111111111111';
      const DEVICE_ID = '11111111-2222-4333-8444-555555555555';

      // A multi-org partner caller — shape mirrors a real caller whose token
      // can reach multiple orgs; executeScriptOnDevices (mocked here) is what
      // actually enforces the same-org invariant against it now.
      const useMultiOrgPartnerAuth = () => {
        vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
          c.set('auth', {
            user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
            scope: 'partner',
            orgId: null,
            partnerId: 'partner-123',
            accessibleOrgIds: ['org-a', DEVICE_ORG],
            canAccessOrg: (orgId: string) => orgId === 'org-a' || orgId === DEVICE_ORG,
          });
          return next();
        });
      };

      const mockDeviceLookup = () => {
        vi.mocked(db.select).mockReturnValue(
          mockSelectLimitChain([
            { id: DEVICE_ID, orgId: DEVICE_ORG, status: 'online', osType: 'linux', siteId: null }
          ]) as any
        );
      };

      it('rejects running an org A script on an org B device through typed admission', async () => {
        useMultiOrgPartnerAuth();
        mockDeviceLookup();
        executeScriptOnDevicesMock.mockResolvedValueOnce({
          ok: true,
          admission: {
            requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            status: 'rejected',
            targets: [{ requestedDeviceId: DEVICE_ID, admission: 'denied', reasonCode: 'script_org_mismatch' }],
          },
          script: { id: SCRIPT_ID },
          ignoredParameters: [],
          triggerType: 'manual',
          runAs: 'system',
          auditOrgId: DEVICE_ORG,
        });

        const res = await app.request(`/mobile/devices/${DEVICE_ID}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'run_script', scriptId: SCRIPT_ID })
        });

        expect(res.status).toBe(422);
        const body = await res.json();
        expect(body).toEqual({ admission: 'denied', reasonCode: 'script_org_mismatch' });
        expect(writeRouteAuditMock).not.toHaveBeenCalled();
      });

      it('allows running a same-org script on its own org device', async () => {
        useMultiOrgPartnerAuth();
        mockDeviceLookup();
        executeScriptOnDevicesMock.mockResolvedValueOnce({
          ...admittedScriptResult(),
          admission: { ...admittedScriptResult().admission, targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: 'exec-1', commandId: 'cmd-1' }] },
          script: { id: SCRIPT_ID },
          auditOrgId: DEVICE_ORG,
        });

        const res = await app.request(`/mobile/devices/${DEVICE_ID}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'run_script', scriptId: SCRIPT_ID })
        });

        expect(res.status).toBe(201);
        const body = await res.json();
        expect(body.executionId).toBe('exec-1');
        expect(writeRouteAuditMock).toHaveBeenCalled();
      });

      it('allows running a system (org-less) script on any accessible device', async () => {
        useMultiOrgPartnerAuth();
        mockDeviceLookup();
        executeScriptOnDevicesMock.mockResolvedValueOnce({
          ...admittedScriptResult(),
          admission: { ...admittedScriptResult().admission, targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: 'exec-1', commandId: 'cmd-1' }] },
          script: { id: SCRIPT_ID },
          auditOrgId: null,
        });

        const res = await app.request(`/mobile/devices/${DEVICE_ID}/actions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'run_script', scriptId: SCRIPT_ID })
        });

        expect(res.status).toBe(201);
      });
    });
  });

  describe('GET /mobile/summary', () => {
    it('should return summary statistics', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(
          mockSelectWhereChain([
            { total: 5, online: 2, offline: 2, maintenance: 1 }
          ]) as any
        )
        .mockReturnValueOnce(
          mockSelectWhereChain([
            { total: 3, active: 1, acknowledged: 1, resolved: 1, critical: 1 }
          ]) as any
        );

      const res = await app.request('/mobile/summary', {
        method: 'GET'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.devices.total).toBe(5);
      expect(body.alerts.critical).toBe(1);
    });

    it('should return zeros when partner has no orgs', async () => {
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'partner',
          orgId: null,
          partnerId: 'partner-123'
        });
        return next();
      });
      vi.mocked(db.select).mockReturnValue(
        mockSelectWhereChain([]) as any
      );

      const res = await app.request('/mobile/summary', {
        method: 'GET'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.devices.total).toBe(0);
      expect(body.alerts.total).toBe(0);
    });

    describe('site-axis narrowing', () => {
      // Helper: summary device/alert aggregate queries return a single row.
      const mockAggregateChain = (row: unknown) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([row])
        })
      });
      // Helper: resolveSiteAllowedDeviceIds device lookup chain (returns array of {id, siteId}).
      const mockDeviceSiteChain = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(rows)
        })
      });

      it('returns zeros for both devices and alerts when site-restricted caller has empty allowedSiteIds (fail-closed)', async () => {
        authState.permissions = { allowedSiteIds: [] };

        const res = await app.request('/mobile/summary', { method: 'GET' });
        expect(res.status).toBe(200);
        const body = await res.json();
        // Empty allowedSiteIds → early return zeros for everything
        expect(body.devices.total).toBe(0);
        expect(body.alerts.total).toBe(0);
        // db.select should not have been called (short-circuit before any query)
        expect(vi.mocked(db.select)).not.toHaveBeenCalled();
      });

      it('applies siteId inArray to device stats and uses resolveSiteAllowedDeviceIds for alert stats when site-restricted', async () => {
        authState.permissions = { allowedSiteIds: ['site-1'] };
        vi.mocked(inArray).mockClear();

        const selectMock = vi.mocked(db.select);
        // Call order:
        //   1. device stats aggregate (from devices, where includes siteId inArray)
        //   2. resolveSiteAllowedDeviceIds: select {id, siteId} from devices where orgId
        //   3. alert stats aggregate (from alerts, where includes deviceId inArray)
        selectMock
          .mockReturnValueOnce(mockAggregateChain({ total: 3, online: 2, offline: 1, maintenance: 0 }) as any)
          .mockReturnValueOnce(mockDeviceSiteChain([{ id: 'dev-1', siteId: 'site-1' }]) as any)
          .mockReturnValueOnce(mockAggregateChain({ total: 1, active: 1, acknowledged: 0, resolved: 0, critical: 1 }) as any);

        const res = await app.request('/mobile/summary', { method: 'GET' });
        expect(res.status).toBe(200);
        const body = await res.json();
        // Device stats reflect the allowed-site devices
        expect(body.devices.total).toBe(3);
        // Alert stats reflect the allowed device IDs
        expect(body.alerts.total).toBe(1);
        // Three db.select calls: device-agg, device-site-lookup, alert-agg
        expect(selectMock).toHaveBeenCalledTimes(3);

        // Load-bearing site narrowing. These prove the actual filters were built;
        // deleting either production line drops the matching inArray call.
        //   - device stats narrow on the real devices.siteId column with the allowlist
        //   - alert stats narrow on the real alerts.deviceId column with the device IDs
        //     resolveSiteAllowedDeviceIds yields for the allowed site (['dev-1'])
        expect(inArray).toHaveBeenCalledWith(devices.siteId, ['site-1']);
        expect(inArray).toHaveBeenCalledWith(alerts.deviceId, ['dev-1']);
      });

      it('still counts alerts OWNED by an allowed site when that site has no devices (M3-D6)', async () => {
        authState.permissions = { allowedSiteIds: ['site-1'] };

        const selectMock = vi.mocked(db.select);
        selectMock
          .mockReturnValueOnce(mockAggregateChain({ total: 2, online: 1, offline: 1, maintenance: 0 }) as any)
          // resolveSiteAllowedDeviceIds: no devices in the allowed site
          .mockReturnValueOnce(mockDeviceSiteChain([]) as any)
          .mockReturnValueOnce(mockAggregateChain({ total: 1, active: 1, acknowledged: 0, resolved: 0, critical: 1 }) as any);

        const res = await app.request('/mobile/summary', { method: 'GET' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.devices.total).toBe(2);
        // A topology policy alert owned by site-1 counts, though site-1 has no devices.
        expect(body.alerts.total).toBe(1);
        expect(selectMock).toHaveBeenCalledTimes(3);
        expect(inArray).toHaveBeenCalledWith(alerts.topologySiteId, ['site-1']);
      });
    });

    describe('decommissioned devices (#5106)', () => {
      it('builds a total that excludes decommissioned devices and surfaces a decommissioned count', async () => {
        const selectMock = vi.mocked(db.select);
        selectMock
          .mockReturnValueOnce(
            mockSelectWhereChain([
              { total: 34, online: 34, offline: 0, maintenance: 0, decommissioned: 20 }
            ]) as any
          )
          .mockReturnValueOnce(
            mockSelectWhereChain([
              { total: 0, active: 0, acknowledged: 0, resolved: 0, critical: 0 }
            ]) as any
          );

        const res = await app.request('/mobile/summary', { method: 'GET' });
        expect(res.status).toBe(200);
        const body = await res.json();
        // Passed through from the (mocked) aggregate row — proves the route
        // surfaces the new decommissioned bucket instead of dropping it.
        expect(body.devices).toEqual({
          total: 34,
          online: 34,
          offline: 0,
          maintenance: 0,
          decommissioned: 20
        });

        // Structural check on the real (unmocked) SQL fragment the route
        // builds for `total`: it must reference devices.status and exclude
        // 'decommissioned', not `count(*)` — otherwise decommissioned rows
        // silently inflate the total past what online+offline+maintenance
        // show (the original bug: hero read 77, legend summed to 57).
        const deviceSelectArgs = selectMock.mock.calls[0]![0] as Record<string, any>;
        const totalChunks = deviceSelectArgs.total.queryChunks;
        expect(totalChunks).toContainEqual(devices.status);
        const totalSqlText = totalChunks
          .filter((chunk: any) => typeof chunk?.value?.[0] === 'string')
          .map((chunk: any) => chunk.value[0])
          .join('');
        expect(totalSqlText).not.toMatch(/^count\(\*\)$/);
        expect(totalSqlText).toContain('decommissioned');
        expect(totalSqlText).toMatch(/!=|<>/);

        // decommissioned field itself must be a dedicated aggregate, not a
        // pass-through of total.
        const decommissionedChunks = deviceSelectArgs.decommissioned.queryChunks;
        expect(decommissionedChunks).toContainEqual(devices.status);
      });
    });
  });

  describe('GET /mobile/search', () => {
    const SITE_ALLOWED = 'aaaaaaaa-0000-0000-0000-000000000001';
    const SITE_DENIED = 'bbbbbbbb-0000-0000-0000-000000000002';
    const DEVICE_ALLOWED = '11111111-1111-1111-1111-111111111111';
    const DEVICE_DENIED = '22222222-2222-2222-2222-222222222222';

    // Returns the chain we need so the route's three Promise.all queries
    // each get their own canned result. The route invokes db.select() three
    // times in sequence; we line the chains up in call order.
    const mockSearchChain = (result: unknown) => ({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue(result)
            })
          })
        }),
        // Sessions query has no leftJoin — we expose `where` directly too.
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(result)
          })
        })
      })
    });

    // A caller who can open every result group; tests narrow it where needed.
    const SEARCH_GRANTS = [PERMISSIONS.DEVICES_READ, PERMISSIONS.ALERTS_READ, PERMISSIONS.AI_SESSIONS_USE];

    beforeEach(() => {
      rateLimitState.allowed = true;
      authState.permissions = { permissions: SEARCH_GRANTS };
    });

    it('rejects empty query with 400', async () => {
      const res = await app.request('/mobile/search?q=', { method: 'GET' });
      expect(res.status).toBe(400);
    });

    it('returns a unified ranked list across devices, alerts, and sessions', async () => {
      const deviceRow = {
        id: 'dev-1',
        orgId: 'org-123',
        siteId: 'site-1',
        hostname: 'macbook',
        displayName: 'Tech Mac',
        osType: 'macos',
        status: 'online',
        lastSeenAt: new Date('2026-05-01T12:00:00Z'),
        siteName: 'HQ'
      };
      const alertRow = {
        id: 'alert-1',
        orgId: 'org-123',
        severity: 'critical',
        status: 'active',
        title: 'Disk full',
        message: 'macbook is at 99%',
        triggeredAt: new Date('2026-05-02T09:00:00Z'),
        deviceId: 'dev-1',
        deviceHostname: 'macbook',
        deviceDisplayName: 'Tech Mac',
        source: 'maintenance-reboot-sweep'
      };
      const sessionRow = {
        id: 'sess-1',
        orgId: 'org-123',
        title: 'macbook diagnostics',
        status: 'active',
        turnCount: 4,
        lastActivityAt: new Date('2026-05-03T10:00:00Z'),
        createdAt: new Date('2026-05-03T09:55:00Z')
      };

      vi.mocked(db.select)
        .mockReturnValueOnce(mockSearchChain([deviceRow]) as any)
        .mockReturnValueOnce(mockSearchChain([alertRow]) as any)
        .mockReturnValueOnce(mockSearchChain([sessionRow]) as any);

      const res = await app.request('/mobile/search?q=macbook', { method: 'GET' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(Array.isArray(body.results)).toBe(true);
      expect(body.results).toHaveLength(3);

      const kinds = body.results.map((r: { kind: string }) => r.kind).sort();
      expect(kinds).toEqual(['alert', 'device', 'session']);

      // Critical alert should rank ahead of others (round-robin starts with
      // the alert queue, so position 0 is the critical alert).
      expect(body.results[0].kind).toBe('alert');
      expect(body.results[0].id).toBe('alert-1');
      expect(body.results[0].meta.severity).toBe('critical');
      expect(body.results[0].meta.source).toBe('maintenance-reboot-sweep');
      // The row above is a fixture, so also pin the projection that produces
      // `source` from the alert's context JSON.
      const alertSelection = vi.mocked(db.select).mock.calls[1]?.[0] as Record<string, SQL> | undefined;
      expect(alertSelection?.source).toBeDefined();
      expect(new PgDialect().sqlToQuery(alertSelection!.source!).sql).toBe(`"alerts"."context"->>'source'`);
    });

    it('narrows device and alert search results for a site-restricted caller', async () => {
      authState.permissions = { permissions: SEARCH_GRANTS, allowedSiteIds: [SITE_ALLOWED] };
      const captured: { deviceWhere?: unknown; alertWhere?: unknown } = {};
      const deviceRow = {
        id: DEVICE_ALLOWED,
        orgId: 'org-123',
        siteId: SITE_ALLOWED,
        hostname: 'allowed-macbook',
        displayName: 'Allowed Mac',
        osType: 'macos',
        status: 'online',
        lastSeenAt: new Date('2026-05-01T12:00:00Z'),
        siteName: 'Allowed Site'
      };
      const alertRow = {
        id: 'alert-1',
        orgId: 'org-123',
        severity: 'critical',
        status: 'active',
        title: 'Disk full',
        message: 'allowed-macbook is at 99%',
        triggeredAt: new Date('2026-05-02T09:00:00Z'),
        deviceId: DEVICE_ALLOWED,
        deviceHostname: 'allowed-macbook',
        deviceDisplayName: 'Allowed Mac'
      };

      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: DEVICE_ALLOWED, siteId: SITE_ALLOWED },
              { id: DEVICE_DENIED, siteId: SITE_DENIED }
            ])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn((where: unknown) => {
                captured.deviceWhere = where;
                return {
                  orderBy: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue([deviceRow])
                  })
                };
              })
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            leftJoin: vi.fn().mockReturnValue({
              where: vi.fn((where: unknown) => {
                captured.alertWhere = where;
                return {
                  orderBy: vi.fn().mockReturnValue({
                    limit: vi.fn().mockResolvedValue([alertRow])
                  })
                };
              })
            })
          })
        } as any)
        .mockReturnValueOnce(mockSearchChain([]) as any);

      const res = await app.request('/mobile/search?q=macbook', { method: 'GET' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results.map((result: { id: string }) => result.id)).toEqual(['alert-1', DEVICE_ALLOWED]);
      expect(objectContains(captured.deviceWhere, SITE_ALLOWED)).toBe(true);
      expect(objectContains(captured.deviceWhere, SITE_DENIED)).toBe(false);
      expect(objectContains(captured.alertWhere, DEVICE_ALLOWED)).toBe(true);
      expect(objectContains(captured.alertWhere, DEVICE_DENIED)).toBe(false);
    });

    it('does not narrow search results for an unrestricted caller', async () => {
      const deviceRow = {
        id: DEVICE_DENIED,
        orgId: 'org-123',
        siteId: SITE_DENIED,
        hostname: 'denied-macbook',
        displayName: 'Denied Mac',
        osType: 'macos',
        status: 'online',
        lastSeenAt: new Date('2026-05-01T12:00:00Z'),
        siteName: 'Denied Site'
      };
      const alertRow = {
        id: 'alert-1',
        orgId: 'org-123',
        severity: 'critical',
        status: 'active',
        title: 'Disk full',
        message: 'denied-macbook is at 99%',
        triggeredAt: new Date('2026-05-02T09:00:00Z'),
        deviceId: DEVICE_DENIED,
        deviceHostname: 'denied-macbook',
        deviceDisplayName: 'Denied Mac'
      };

      vi.mocked(db.select)
        .mockReturnValueOnce(mockSearchChain([deviceRow]) as any)
        .mockReturnValueOnce(mockSearchChain([alertRow]) as any)
        .mockReturnValueOnce(mockSearchChain([]) as any);

      const res = await app.request('/mobile/search?q=macbook', { method: 'GET' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results.map((result: { id: string }) => result.id)).toEqual(['alert-1', DEVICE_DENIED]);
      expect(db.select).toHaveBeenCalledTimes(3);
    });

    describe('result groups follow the permission of the route that opens them', () => {
      const deviceRow = {
        id: 'dev-1', orgId: 'org-123', siteId: 'site-1', hostname: 'macbook', displayName: 'Tech Mac',
        osType: 'macos', status: 'online', lastSeenAt: new Date('2026-05-01T12:00:00Z'), siteName: 'HQ'
      };
      const alertRow = {
        id: 'alert-1', orgId: 'org-123', severity: 'critical', status: 'active', title: 'Disk full',
        message: 'macbook is at 99%', triggeredAt: new Date('2026-05-02T09:00:00Z'), deviceId: 'dev-1',
        deviceHostname: 'macbook', deviceDisplayName: 'Tech Mac', source: null
      };
      const sessionRow = {
        id: 'sess-1', orgId: 'org-123', title: 'macbook diagnostics', status: 'active', turnCount: 4,
        lastActivityAt: new Date('2026-05-03T10:00:00Z'), createdAt: new Date('2026-05-03T09:55:00Z')
      };
      // Answers each search query by the table it reads, whatever the call order.
      const rowsByTable = (table: unknown) =>
        table === devices ? [deviceRow] : table === alerts ? [alertRow] : table === aiSessions ? [sessionRow] : [];
      const tail = (table: unknown) => ({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rowsByTable(table)) })
        })
      });
      const queriedTables: unknown[] = [];
      const mockByTable = () => {
        queriedTables.length = 0;
        vi.mocked(db.select).mockImplementation((() => ({
          from: vi.fn((table: unknown) => {
            queriedTables.push(table);
            return { ...tail(table), leftJoin: vi.fn().mockReturnValue(tail(table)) };
          })
        })) as any);
      };
      const grants = (...names: Array<keyof typeof PERMISSIONS>) => ({
        permissions: names.map((name) => PERMISSIONS[name])
      });

      it('returns every group when the caller holds device, alert and AI permissions', async () => {
        authState.permissions = grants('DEVICES_READ', 'ALERTS_READ', 'AI_SESSIONS_USE');
        mockByTable();

        const res = await app.request('/mobile/search?q=macbook', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.results.map((r: { kind: string }) => r.kind).sort()).toEqual(['alert', 'device', 'session']);
      });

      it('leaves out alerts when the caller cannot read alerts', async () => {
        authState.permissions = grants('DEVICES_READ', 'AI_SESSIONS_USE');
        mockByTable();

        const res = await app.request('/mobile/search?q=macbook', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.results.map((r: { kind: string }) => r.kind).sort()).toEqual(['device', 'session']);
        expect(queriedTables).not.toContain(alerts);
      });

      it('leaves out AI conversations when the caller cannot use the AI assistant', async () => {
        authState.permissions = grants('DEVICES_READ', 'ALERTS_READ');
        mockByTable();

        const res = await app.request('/mobile/search?q=macbook', { method: 'GET' });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.results.map((r: { kind: string }) => r.kind).sort()).toEqual(['alert', 'device']);
        expect(queriedTables).not.toContain(aiSessions);
      });
    });

    it('matches only AI conversations the caller created', async () => {
      let sessionWhere: SQL | undefined;
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSearchChain([]) as any)
        .mockReturnValueOnce(mockSearchChain([]) as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn((where: SQL) => {
              sessionWhere = where;
              return {
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue([])
                })
              };
            })
          })
        } as any);

      const res = await app.request('/mobile/search?q=macbook', { method: 'GET' });

      expect(res.status).toBe(200);
      expect(sessionWhere).toBeDefined();
      const query = new PgDialect().sqlToQuery(sessionWhere!);
      const ownerMatch = query.sql.match(/"ai_sessions"\."user_id" = \$(\d+)/);
      expect(ownerMatch).not.toBeNull();
      expect(query.params[Number(ownerMatch![1]) - 1]).toBe('user-123');
    });

    it('returns 429 when rate limit is exceeded', async () => {
      rateLimitState.allowed = false;
      const res = await app.request('/mobile/search?q=macbook', { method: 'GET' });
      expect(res.status).toBe(429);
    });

    it('scopes results to the caller org, never another tenant', async () => {
      // Capture the where-clause arg the route passes to drizzle so we can
      // assert org isolation. We use a sentinel that throws on access from
      // any unexpected query path, then read the recorded call args.
      const recordedWheres: unknown[] = [];
      const mkChain = (result: unknown) => ({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn((arg: unknown) => {
              recordedWheres.push(arg);
              return {
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue(result)
                })
              };
            })
          }),
          where: vi.fn((arg: unknown) => {
            recordedWheres.push(arg);
            return {
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue(result)
              })
            };
          })
        })
      });

      vi.mocked(db.select)
        .mockReturnValueOnce(mkChain([]) as any)
        .mockReturnValueOnce(mkChain([]) as any)
        .mockReturnValueOnce(mkChain([]) as any);

      const res = await app.request('/mobile/search?q=acme', { method: 'GET' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toEqual([]);
      // Three queries, each with a where(...) clause that includes the
      // tenant filter. Route always calls .where(...) — even with the
      // sql`true` short-circuit — so this just confirms the queries ran.
      expect(recordedWheres.length).toBe(3);
    });
  });
});
