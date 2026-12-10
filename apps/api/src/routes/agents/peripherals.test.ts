import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../db/schema', () => ({
  devices: { id: 'id', orgId: 'orgId', hostname: 'hostname', agentId: 'agentId' },
  organizations: { id: 'id', partnerId: 'partnerId' },
  peripheralEventTypeEnum: { enumValues: ['connected', 'disconnected', 'blocked', 'mounted_read_only', 'policy_override'] },
  peripheralEvents: { id: 'id', orgId: 'orgId', deviceId: 'deviceId', sourceEventId: 'sourceEventId' },
  peripheralPolicies: { id: 'id', orgId: 'orgId', partnerId: 'partnerId' }
}));

vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: vi.fn()
}));

vi.mock('../../services/eventBus', () => ({
  publishEvent: vi.fn()
}));

// Daily ingest budget counters. Null (no Redis) by default: the budget fails
// open, so the suites above see the route exactly as before.
const quota = vi.hoisted(() => ({ client: null as unknown, counters: new Map<string, number>() }));
vi.mock('../../services/redis', () => ({
  getRedis: vi.fn(() => quota.client),
}));

function quotaRedis() {
  return {
    multi: vi.fn(() => {
      const ops: Array<() => unknown> = [];
      const chain: Record<string, unknown> = {
        incrby: (key: string, by: number) => {
          ops.push(() => {
            const next = (quota.counters.get(key) ?? 0) + by;
            quota.counters.set(key, next);
            return next;
          });
          return chain;
        },
        expire: () => {
          ops.push(() => 1);
          return chain;
        },
        exec: async () => ops.map((op) => [null, op()]),
      };
      return chain;
    }),
    mget: vi.fn(async (...keys: string[]) => keys.flat().map((k) => {
      const v = quota.counters.get(k);
      return v === undefined ? null : String(v);
    })),
  };
}

import { db } from '../../db';
import { writeAuditEvent } from '../../services/auditEvents';
import { publishEvent } from '../../services/eventBus';
import { peripheralRoutes } from './peripherals';

function mockDeviceLookup(device: { id: string; orgId: string; hostname: string }) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([device])
      })
    })
  } as any);
}

function mockDeviceNotFound() {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([])
      })
    })
  } as any);
}

// The policy-id validation (#2131) first resolves the device org's partner
// (select ... limit 1), then runs the dual-axis policy lookup.
function mockPolicyLookup(validPolicies: { id: string }[], partnerId: string | null = 'partner-1') {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([{ partnerId }])
      })
    })
  } as any);
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(validPolicies)
    })
  } as any);
}

function mockInsert(insertedRows: Array<{ id: string; sourceEventId?: string | null }>) {
  vi.mocked(db.insert).mockReturnValue({
    values: vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue(insertedRows)
      })
    })
  } as any);
}

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    eventId: 'evt-1',
    eventType: 'connected',
    peripheralType: 'storage',
    occurredAt: '2026-02-26T12:00:00.000Z',
    ...overrides,
  };
}

describe('agent peripheral ingest', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.use('*', async (c: any, next: any) => {
      c.set('agent', { orgId: 'org-1', agentId: 'agent-1', role: 'agent' });
      await next();
    });
    app.route('/agents', peripheralRoutes);
  });

  it('rejects policy IDs outside device org scope', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    mockPolicyLookup([]);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          {
            eventId: 'evt-1',
            policyId: '11111111-1111-1111-1111-111111111111',
            eventType: 'blocked',
            peripheralType: 'storage',
            occurredAt: '2026-02-26T12:00:00.000Z'
          }
        ]
      })
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.invalidPolicyIds).toHaveLength(1);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('reports deduplicated count when onConflictDoNothing skips duplicates', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    mockPolicyLookup([{ id: '11111111-1111-1111-1111-111111111111' }]);

    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'inserted-1' }])
        })
      })
    } as any);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          {
            eventId: 'evt-1',
            policyId: '11111111-1111-1111-1111-111111111111',
            eventType: 'connected',
            peripheralType: 'storage',
            occurredAt: '2026-02-26T12:00:00.000Z'
          },
          {
            eventId: 'evt-1',
            policyId: '11111111-1111-1111-1111-111111111111',
            eventType: 'connected',
            peripheralType: 'storage',
            occurredAt: '2026-02-26T12:00:01.000Z'
          }
        ]
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(1);
    expect(body.deduplicatedCount).toBe(1);
  });

  it('returns 404 when device is not found', async () => {
    mockDeviceNotFound();

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [makeEvent()]
      })
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toEqual({ error: 'Device not found' });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('returns 403 on organization mismatch', async () => {
    // Agent has orgId 'org-A' but device belongs to 'org-B'
    const orgMismatchApp = new Hono();
    orgMismatchApp.use('*', async (c: any, next: any) => {
      c.set('agent', { orgId: 'org-A', agentId: 'agent-1', role: 'agent' });
      await next();
    });
    orgMismatchApp.route('/agents', peripheralRoutes);

    mockDeviceLookup({ id: 'device-1', orgId: 'org-B', hostname: 'host-1' });

    const res = await orgMismatchApp.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [makeEvent()]
      })
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toEqual({ error: 'Organization mismatch' });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('reports blockedPublishFailures when publishEvent rejects', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    mockInsert([{ id: 'inserted-1' }, { id: 'inserted-2' }]);

    vi.mocked(publishEvent).mockRejectedValue(new Error('Redis connection lost'));

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          makeEvent({ eventId: 'evt-1', eventType: 'blocked' }),
          makeEvent({ eventId: 'evt-2', eventType: 'blocked' }),
        ]
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.blockedPublishFailures).toBe(2);
    expect(body.blockedCount).toBe(2);
    expect(publishEvent).toHaveBeenCalledTimes(2);
  });

  it('returns a correct happy-path success response for non-blocked events', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    mockInsert([{ id: 'inserted-1' }, { id: 'inserted-2' }]);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          makeEvent({ eventId: 'evt-1', eventType: 'connected' }),
          makeEvent({ eventId: 'evt-2', eventType: 'disconnected' }),
        ]
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      success: true,
      count: 2,
      deduplicatedCount: 0,
      blockedCount: 0,
    });
    // publishEvent should NOT be called for non-blocked events
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('writes an audit event with correct arguments', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    mockInsert([{ id: 'inserted-1' }]);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          makeEvent({ eventId: 'evt-1', eventType: 'connected' }),
        ]
      })
    });

    expect(res.status).toBe(200);
    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    const [, auditPayload] = vi.mocked(writeAuditEvent).mock.calls[0]!;
    expect(auditPayload).toMatchObject({
      orgId: 'org-1',
      actorType: 'agent',
      actorId: 'agent-1',
      action: 'agent.peripheral_events.submit',
      resourceType: 'device',
      resourceId: 'device-1',
      resourceName: 'host-1',
      details: {
        submittedCount: 1,
        insertedCount: 1,
        deduplicatedCount: 0,
        blockedCount: 0,
        blockedPublishFailures: 0,
      },
    });
  });
});

describe('peripheral-event ingest — daily budget per device', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    quota.counters.clear();
    quota.client = quotaRedis();
    vi.mocked(db.select).mockReturnValue(storedEventsLookup([]));
    app = new Hono();
    app.use('*', async (c: any, next: any) => {
      c.set('agent', { orgId: 'org-1', agentId: 'agent-1', role: 'agent' });
      await next();
    });
    app.route('/agents', peripheralRoutes);
  });

  // Lookup of a cut batch's events already stored for the device.
  function storedEventsLookup(sourceEventIds: string[]) {
    return {
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(sourceEventIds.map((sourceEventId) => ({ sourceEventId }))),
      }),
    } as any;
  }

  function deviceRowsKey(): string {
    const day = new Date().toISOString().slice(0, 10);
    return `ingest_quota:peripheral_events:rows:device:device-1:${day}`;
  }

  it('counts accepted events against the device budget', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    mockInsert([{ id: 'inserted-1' }, { id: 'inserted-2' }]);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [makeEvent({ eventId: 'evt-1' }), makeEvent({ eventId: 'evt-2' })] }),
    });

    expect(res.status).toBe(200);
    expect(quota.counters.get(deviceRowsKey())).toBe(2);
  });

  it('refuses a batch once the device has used its daily budget, before any insert or event', async () => {
    const mod = await import('./peripherals');
    const limit = (mod as Record<string, unknown>).PERIPHERAL_EVENTS_MAX_ROWS_PER_DEVICE_PER_DAY;
    expect(typeof limit).toBe('number');
    quota.counters.set(deviceRowsKey(), limit as number);
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    mockInsert([{ id: 'inserted-1' }]);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [makeEvent({ eventId: 'evt-9', eventType: 'blocked' })] }),
    });

    expect(res.status).toBe(429);
    expect(db.insert).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('does not charge a refused batch against the budget', async () => {
    const mod = await import('./peripherals');
    const limit = (mod as Record<string, unknown>).PERIPHERAL_EVENTS_MAX_ROWS_PER_DEVICE_PER_DAY as number;
    quota.counters.set(deviceRowsKey(), limit);
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    mockInsert([]);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [makeEvent({ eventId: 'evt-a' }), makeEvent({ eventId: 'evt-b' })] }),
    });

    expect(res.status).toBe(429);
    expect(quota.counters.get(deviceRowsKey())).toBe(limit);
  });

  it('admits only the events that fit the rows left in the daily budget, and drops the rest', async () => {
    const mod = await import('./peripherals');
    const limit = (mod as Record<string, unknown>).PERIPHERAL_EVENTS_MAX_ROWS_PER_DEVICE_PER_DAY as number;
    quota.counters.set(deviceRowsKey(), limit - 1);
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    const values = vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'inserted-1', sourceEventId: 'evt-1' }]),
      }),
    });
    vi.mocked(db.insert).mockReturnValue({ values } as any);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          makeEvent({ eventId: 'evt-1' }),
          makeEvent({ eventId: 'evt-2', eventType: 'blocked' }),
          makeEvent({ eventId: 'evt-3' }),
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ count: 1, dropped: 2 });
    expect(values).toHaveBeenCalledTimes(1);
    expect((values.mock.calls[0]![0] as Array<{ sourceEventId: string }>).map((r) => r.sourceEventId)).toEqual(['evt-1']);
    // A dropped event is not published either.
    expect(publishEvent).not.toHaveBeenCalled();
    expect(quota.counters.get(deviceRowsKey())).toBe(limit);
  });

  it('does not let a duplicate of a stored event take the last budget slot from a new event', async () => {
    const mod = await import('./peripherals');
    const limit = (mod as Record<string, unknown>).PERIPHERAL_EVENTS_MAX_ROWS_PER_DEVICE_PER_DAY as number;
    quota.counters.set(deviceRowsKey(), limit - 1);
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    // evt-1 was stored by an earlier upload; evt-2 is new.
    vi.mocked(db.select).mockReturnValueOnce(storedEventsLookup(['evt-1']));
    const values = vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'inserted-2', sourceEventId: 'evt-2' }]),
      }),
    });
    vi.mocked(db.insert).mockReturnValue({ values } as any);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [makeEvent({ eventId: 'evt-1' }), makeEvent({ eventId: 'evt-2', eventType: 'blocked' })],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { count: number; dropped?: number };
    expect(body.count).toBe(1);
    expect(body.dropped ?? 0).toBe(0);
    const sent = (values.mock.calls[0]![0] as Array<{ sourceEventId: string }>).map((r) => r.sourceEventId);
    expect(sent).toContain('evt-2');
    expect(publishEvent).toHaveBeenCalledWith('peripheral.blocked', 'org-1', expect.anything(), expect.anything(), expect.anything());
    expect(quota.counters.get(deviceRowsKey())).toBe(limit);
  });

  it('admits only the events that fit the bytes left in the daily budget', async () => {
    const mod = await import('./peripherals');
    const maxBytes = (mod as Record<string, unknown>).PERIPHERAL_EVENTS_MAX_BYTES_PER_DEVICE_PER_DAY as number;
    const day = new Date().toISOString().slice(0, 10);
    // Room for one small event, not two.
    quota.counters.set(`ingest_quota:peripheral_events:bytes:device:device-1:${day}`, maxBytes - 400);
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    const values = vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'inserted-1', sourceEventId: 'evt-1' }]),
      }),
    });
    vi.mocked(db.insert).mockReturnValue({ values } as any);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [makeEvent({ eventId: 'evt-1' }), makeEvent({ eventId: 'evt-2' })] }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ count: 1, dropped: 1 });
    expect((values.mock.calls[0]![0] as unknown[]).length).toBe(1);
  });

  it('charges only the events actually stored, not duplicates of events already kept', async () => {
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    // evt-1 and evt-2 were stored by an earlier upload; only evt-3 is new.
    mockInsert([{ id: 'inserted-3', sourceEventId: 'evt-3' }]);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [makeEvent({ eventId: 'evt-1' }), makeEvent({ eventId: 'evt-2' }), makeEvent({ eventId: 'evt-3' })],
      }),
    });

    expect(res.status).toBe(200);
    expect(quota.counters.get(deviceRowsKey())).toBe(1);
    const day = new Date().toISOString().slice(0, 10);
    const bytes = quota.counters.get(`ingest_quota:peripheral_events:bytes:device:device-1:${day}`) ?? 0;
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(400);
  });

  function captureInsertedRows(): Array<Record<string, unknown>> {
    const stored: Array<Record<string, unknown>> = [];
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn((batch: Array<Record<string, unknown>>) => {
        stored.push(...batch);
        return {
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn(async () => batch.map((row, i) => ({ id: `inserted-${stored.length + i}`, sourceEventId: row.sourceEventId ?? null }))),
          }),
        };
      }),
    } as any);
    return stored;
  }

  it('stores no more events than the budget has left, in the order sent, and reports the rest as dropped', async () => {
    const mod = await import('./peripherals');
    const limit = (mod as Record<string, unknown>).PERIPHERAL_EVENTS_MAX_ROWS_PER_DEVICE_PER_DAY as number;
    quota.counters.set(deviceRowsKey(), limit - 2);
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    const stored = captureInsertedRows();

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: ['evt-1', 'evt-2', 'evt-3', 'evt-4', 'evt-5'].map((eventId) => makeEvent({ eventId, eventType: 'blocked' })),
      }),
    });

    expect(res.status).toBe(200);
    expect(stored.map((row) => row.sourceEventId)).toEqual(['evt-1', 'evt-2']);
    expect(await res.json()).toMatchObject({ count: 2, dropped: 3 });
    expect(quota.counters.get(deviceRowsKey())).toBe(limit);
    expect(publishEvent).toHaveBeenCalledTimes(2);
  });

  it('refuses a batch whose first event does not fit in the bytes the budget has left', async () => {
    const mod = await import('./peripherals');
    const maxBytes = (mod as Record<string, unknown>).PERIPHERAL_EVENTS_MAX_BYTES_PER_DEVICE_PER_DAY as number;
    const day = new Date().toISOString().slice(0, 10);
    quota.counters.set(`ingest_quota:peripheral_events:bytes:device:device-1:${day}`, maxBytes - 10);
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    const stored = captureInsertedRows();

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [makeEvent({ eventId: 'evt-1' })] }),
    });

    expect(res.status).toBe(429);
    expect(stored).toHaveLength(0);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('admits events when the budget store is unavailable', async () => {
    quota.client = null;
    mockDeviceLookup({ id: 'device-1', orgId: 'org-1', hostname: 'host-1' });
    mockInsert([{ id: 'inserted-1' }]);

    const res = await app.request('/agents/agent-1/peripherals/events', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [makeEvent()] }),
    });

    expect(res.status).toBe(200);
  });
});

describe('peripheral-event ingest — requireAgentRole gate (F8)', () => {
  it('rejects a watchdog-role token with 403', async () => {
    const app = new Hono();
    app.use('*', async (c: any, next: any) => {
      c.set('agent', { deviceId: 'dev-1', agentId: 'agent-1', orgId: 'org-1', siteId: 'site-1', role: 'watchdog' });
      await next();
    });
    app.route('/agents', peripheralRoutes);
    const res = await app.request('/agents/dev-1/peripherals/events', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
  });
});
