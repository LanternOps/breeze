import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Redis } from 'ioredis';

vi.mock('./redis', () => ({
  getRedis: vi.fn(),
  getRedisConnection: vi.fn(),
  createBlockingRedisConnection: vi.fn()
}));

// Mock the db module so we can assert `runOutsideDbContext` is invoked
// from `publish()`. PR #815 added `runOutsideDbContext` to fix an
// `idle in transaction` leak (2026-05-21 prod login lockout); the
// regression test below makes a future "wrap publish in try/catch
// for resilience" refactor visibly fail if it deletes that call.
vi.mock('../db', () => {
  const runOutsideDbContext = vi.fn(<T>(fn: () => T): T => fn());
  return {
    runOutsideDbContext,
    // No other db exports are reached by eventBus.ts at module init,
    // but stub the surface so a stray import doesn't blow up.
    db: {},
  };
});

vi.mock('./sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

// eventDispatchQueue (wave 3.5c, #4085) is mocked wholesale so publish()'s
// wiring can be asserted (called / not called, with what args) without
// depending on a real BullMQ queue or Redis connection — matching the
// './redis' + '../db' mocking pattern already used in this file.
vi.mock('./eventDispatchQueue', () => ({
  enqueueRouteEvent: vi.fn().mockResolvedValue(true),
  recordShadowLocalInvocation: vi.fn().mockResolvedValue(undefined),
}));

const { recordFailedDeliveries, storeUnpublishedEvent, settleLateSuccess } = vi.hoisted(() => ({
  recordFailedDeliveries: vi.fn(), storeUnpublishedEvent: vi.fn(), settleLateSuccess: vi.fn(async () => undefined),
}));
vi.mock('./eventOutbox', () => ({ recordFailedDeliveries, storeUnpublishedEvent, settleLateSuccess }));

describe('eventBus service', () => {
  let mockRedis: Partial<Redis>;
  let eventBusModule: typeof import('./eventBus');
  let getRedis: (typeof import('./redis'))['getRedis'];
  let getRedisConnection: (typeof import('./redis'))['getRedisConnection'];
  let enqueueRouteEvent: (typeof import('./eventDispatchQueue'))['enqueueRouteEvent'];
  let recordShadowLocalInvocation: (typeof import('./eventDispatchQueue'))['recordShadowLocalInvocation'];

  /** What was broadcast on an organization's live channel, in order. */
  const liveEvents = () => vi.mocked(mockRedis.publish!).mock.calls
    .filter(([channel]) => String(channel).startsWith('breeze:events:live:'))
    .map(([, body]) => JSON.parse(body as string) as import('./eventBus').BreezeEvent);

  beforeEach(async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    storeUnpublishedEvent.mockReset().mockResolvedValue(undefined);
    mockRedis = {
      publish: vi.fn().mockResolvedValue(1),
      xack: vi.fn().mockResolvedValue(1),
      lpush: vi.fn().mockResolvedValue(1),
      quit: vi.fn().mockResolvedValue('OK'),
      status: 'ready'
    };

    eventBusModule = await import('./eventBus');
    ({ getRedis, getRedisConnection } = await import('./redis'));
    vi.mocked(getRedis).mockReturnValue(mockRedis as Redis);
    vi.mocked(getRedisConnection).mockReturnValue(mockRedis as Redis);

    ({ enqueueRouteEvent, recordShadowLocalInvocation } = await import('./eventDispatchQueue'));
    vi.mocked(enqueueRouteEvent).mockClear().mockResolvedValue(true);
    vi.mocked(recordShadowLocalInvocation).mockClear().mockResolvedValue(undefined);

    const { _resetEventSubscriberRegistryForTests } = await import('./eventSubscriberRegistry');
    _resetEventSubscriberRegistryForTests();
  });

  it('broadcasts every ordinary backup breach independently, and keeps no event log', async () => {
    const bus = eventBusModule.getEventBus();
    const payload = { deviceId: 'd1', eventType: 'rpo_breach' };
    for (let i = 0; i < 2; i++) {
      const id = await bus.publish('backup.sla_breach', 'org-1', payload, 'backup-sla-worker', { priority: 'high' });
      const body = vi.mocked(mockRedis.publish!).mock.calls[2 * i]![1] as string;
      expect(JSON.parse(body)).toMatchObject({ id, type: 'backup.sla_breach', orgId: 'org-1', payload, priority: 'high' });
      expect(mockRedis.publish).toHaveBeenCalledWith('breeze:events:live:org-1', body);
      expect(mockRedis.publish).toHaveBeenCalledWith('breeze:events:global', body);
    }
    expect(mockRedis.publish).toHaveBeenCalledTimes(4);
  });

  it('preserves an outbox event identity and timestamp on every publication attempt', async () => {
    const eventId = '88888888-8888-4888-8888-888888888888';
    const occurredAt = '2026-09-05T00:00:00.000Z';
    const options = { eventId, occurredAt };
    await eventBusModule.publishEvent('device.offline', 'org-1', { deviceId: 'd1' }, 'test', options);
    await eventBusModule.publishEvent('device.offline', 'org-1', { deviceId: 'd1' }, 'test', options);
    const entries = liveEvents();
    expect(entries).toHaveLength(2); // at-least-once attempts, one logical identity
    expect(entries[0]!.id).toBe(eventId);
    expect(entries[1]).toEqual(entries[0]);
    expect(entries[0]!.metadata.timestamp).toBe(occurredAt);
  });

  it('future occurredAt is reported', async () => {
    // #5221 Decision 6 residual (b): a publisher-supplied instant more than 60 s
    // ahead can land after a conversion's switch_at. Reported, never refused or altered.
    const { captureMessage } = await import('./sentry');
    vi.mocked(captureMessage).mockClear();
    const occurredAt = new Date(Date.now() + 61_000).toISOString();
    await eventBusModule.publishEvent('device.offline', 'org-1', { deviceId: 'd1' }, 'test', { occurredAt });
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureMessage).mock.calls[0]![1]).toMatchObject({ eventCode: 'event_occurred_at_future' });
    const entry = liveEvents().at(-1)!;
    expect(entry.metadata.timestamp).toBe(occurredAt);

    // Within the 60 s allowance (and the default "now") nothing is reported.
    await eventBusModule.publishEvent('device.offline', 'org-1', { deviceId: 'd1' }, 'test', { occurredAt: new Date(Date.now() + 30_000).toISOString() });
    await eventBusModule.publishEvent('device.offline', 'org-1', { deviceId: 'd1' }, 'test');
    expect(captureMessage).toHaveBeenCalledTimes(1);
  });

  describe('publishUserEvent — addressed to one user', () => {
    it('writes ONLY the live channel, not the global one', async () => {
      // This is the containment property. publish() also writes the GLOBAL
      // cross-org channel and runs every local wildcard handler. A private
      // notification taking that path could be forwarded to a customer's
      // webhook endpoint.
      const { getEventBus } = eventBusModule;

      const eventId = await getEventBus().publishUserEvent(
        'notification.created',
        'org-1',
        'user-alice',
        { notificationId: 'n-1' },
        'unit-test',
      );

      const publishMock = mockRedis.publish as ReturnType<typeof vi.fn>;
      expect(publishMock).toHaveBeenCalledTimes(1);
      const [channel, body] = publishMock.mock.calls[0]!;
      expect(channel).toBe('breeze:events:live:org-1');
      expect(channel).not.toContain('global');

      const event = JSON.parse(body as string) as Record<string, unknown>;
      expect(event.id).toBe(eventId);
      expect(event.audienceUserId).toBe('user-alice');
      // Content-free by design: the WS transport fans out per ORG, so this id
      // is all that crosses it and the client refetches behind RLS.
      expect(event.payload).toEqual({ notificationId: 'n-1' });
    });

    it('does not invoke local wildcard handlers', async () => {
      // webhookDelivery and automationWorker both subscribe to '*'. An
      // addressed notification must not trigger an automation or a webhook.
      const { getEventBus } = eventBusModule;
      const bus = getEventBus();
      const wildcard = vi.fn();
      bus.subscribe('*', wildcard);

      await bus.publishUserEvent(
        'notification.created', 'org-1', 'user-alice', { notificationId: 'n-1' }, 'unit-test',
      );

      expect(wildcard).not.toHaveBeenCalled();
    });

    it('escapes the DB transaction context before touching Redis', async () => {
      // Same #815 reason as publish(): never hold a Postgres connection
      // idle-in-transaction across Redis-bound work.
      const { getEventBus } = eventBusModule;
      const { runOutsideDbContext } = await import('../db');

      await getEventBus().publishUserEvent(
        'notification.created', 'org-1', 'user-alice', { notificationId: 'n-1' }, 'unit-test',
      );

      expect(runOutsideDbContext).toHaveBeenCalled();
    });
  });

  it('should publish events to the pubsub channels', async () => {
    const { publishEvent, EVENT_TYPES } = eventBusModule;

    const eventId = await publishEvent(
      EVENT_TYPES.DEVICE_ENROLLED,
      'org-1',
      { deviceId: 'dev-1' },
      'unit-test'
    );

    const eventJson = vi.mocked(mockRedis.publish!).mock.calls[0]![1] as string;
    const event = JSON.parse(eventJson) as Record<string, unknown> & { metadata: Record<string, unknown> };

    expect(event.id).toBe(eventId);
    expect(event.metadata.correlationId).toBe(eventId);
    expect(event.type).toBe(EVENT_TYPES.DEVICE_ENROLLED);
    expect(event.orgId).toBe('org-1');
    expect(event.source).toBe('unit-test');
    expect(event.priority).toBe('normal');
    expect(event.payload).toEqual({ deviceId: 'dev-1' });
    expect(event.metadata.timestamp).toEqual(expect.any(String));

    expect(mockRedis.publish).toHaveBeenCalledWith(
      'breeze:events:live:org-1',
      eventJson
    );
    expect(mockRedis.publish).toHaveBeenCalledWith(
      'breeze:events:global',
      eventJson
    );
  });

  it('should invoke subscribed handlers on publish (local in-process delivery)', async () => {
    const { getEventBus, publishEvent, EVENT_TYPES } = eventBusModule;
    const bus = getEventBus();
    const handler = vi.fn().mockResolvedValue(undefined);

    bus.subscribe(EVENT_TYPES.DEVICE_ENROLLED, handler);

    const eventId = await publishEvent(
      EVENT_TYPES.DEVICE_ENROLLED,
      'org-1',
      { deviceId: 'dev-1' },
      'unit-test'
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]![0]).toMatchObject({
      id: eventId,
      type: EVENT_TYPES.DEVICE_ENROLLED,
      orgId: 'org-1',
      payload: { deviceId: 'dev-1' },
    });
  });

  // ---------------------------------------------------------------------
  // Regression coverage for PR #815 + #820.
  // ---------------------------------------------------------------------

  it('publish() leaves the DB context for the broadcast and for the handlers (regression for #815)', async () => {
    const { publishEvent, EVENT_TYPES } = eventBusModule;
    const { runOutsideDbContext } = await import('../db');
    vi.mocked(runOutsideDbContext).mockClear();

    await publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');

    expect(runOutsideDbContext).toHaveBeenCalledTimes(2);
    // Redis ops must run INSIDE the wrapped block, not before / after.
    const callOrder = (runOutsideDbContext as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    const redisOrder = (mockRedis.publish as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(redisOrder).toBeGreaterThan(callOrder);
  });

  describe('when the event cannot be broadcast', () => {
    const publish = (options?: import('./eventBus').PublishOptions) =>
      eventBusModule.publishEvent('device.enrolled', 'org-1', { deviceId: 'dev-1' }, 'unit-test', options);

    it('stores it under its id, returns the id, and runs no handler', async () => {
      const handler = vi.fn(async () => undefined);
      eventBusModule.getEventBus().subscribe('*', handler);
      vi.mocked(mockRedis.publish!).mockRejectedValue(new Error('redis down'));
      const generated = await publish();
      const eventId = '88888888-8888-4888-8888-888888888888';
      expect(await publish({ eventId, siteId: 'site-1' })).toBe(eventId);
      expect(storeUnpublishedEvent.mock.calls).toEqual([
        [expect.objectContaining({ id: generated, type: 'device.enrolled', payload: { deviceId: 'dev-1' } }), { generatedId: true }, expect.any(Error)],
        [expect.objectContaining({ id: eventId, siteId: 'site-1' }), { generatedId: false }, expect.any(Error)],
      ]);
      expect(handler).not.toHaveBeenCalled();
    });

    it('rejects only when it cannot be stored either', async () => {
      vi.mocked(mockRedis.publish!).mockRejectedValue(new Error('redis down'));
      storeUnpublishedEvent.mockRejectedValue(new Error('no database'));
      await expect(publish()).rejects.toMatchObject({ name: 'EventNotStoredError', cause: new Error('no database') });
    });

    it('does not store a stored event again: its publisher keeps the row', async () => {
      vi.mocked(mockRedis.publish!).mockRejectedValue(new Error('redis down'));
      await expect(eventBusModule.getEventBus().publishStored('device.enrolled', 'org-1', {}, 'unit-test', {
        eventId: '88888888-8888-4888-8888-888888888888',
      })).rejects.toThrow('redis down');
      expect(storeUnpublishedEvent).not.toHaveBeenCalled();
    });
  });

  it('local-handler failure emits structured log + does NOT stop subsequent handlers (issue #820)', async () => {
    const { getEventBus, publishEvent, EVENT_TYPES } = eventBusModule;
    const bus = getEventBus();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const failingHandler = vi.fn().mockRejectedValue(new Error('boom'));
    const survivingHandler = vi.fn().mockResolvedValue(undefined);

    bus.subscribe(EVENT_TYPES.DEVICE_ENROLLED, failingHandler);
    bus.subscribe(EVENT_TYPES.DEVICE_ENROLLED, survivingHandler);

    await publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');

    // Both handlers were given a turn — one failure doesn't stop the loop.
    expect(failingHandler).toHaveBeenCalledTimes(1);
    expect(survivingHandler).toHaveBeenCalledTimes(1);

    // The failure is logged structurally (JSON in the second console.error arg)
    // so ops can grep / forward / aggregate.
    const localFailLogs = errorSpy.mock.calls.filter((c) =>
      typeof c[0] === 'string' && c[0].includes('local-handler-failed'),
    );
    expect(localFailLogs).toHaveLength(1);
    const payload = JSON.parse(localFailLogs[0]![1] as string);
    expect(payload.errorId).toBe('EVENT_BUS_LOCAL_HANDLER_FAILED');
    expect(payload.eventType).toBe(EVENT_TYPES.DEVICE_ENROLLED);
    expect(payload.orgId).toBe('org-1');
    expect(payload.source).toBe('unit-test');
    expect(payload.eventId).toEqual(expect.any(String));
    expect(payload.handlerIndex).toBe(0);
    expect(payload.error.message).toBe('boom');

    errorSpy.mockRestore();
  });

  it('exports DNS_THREAT_BLOCKED = "dns.threat.blocked" so dnsSyncJob can emit and consumers can subscribe (#829)', async () => {
    const { EVENT_TYPES, publishEvent } = eventBusModule;
    expect(EVENT_TYPES.DNS_THREAT_BLOCKED).toBe('dns.threat.blocked');

    // Smoke-check the new event type is wired into the EventType union too
    // (publishEvent's signature would reject a string not in the union).
    const eventId = await publishEvent(
      EVENT_TYPES.DNS_THREAT_BLOCKED,
      'org-1',
      {
        deviceId: 'dev-1',
        domain: 'malware.example.com',
        category: 'malware',
        integrationId: 'int-1',
        timestamp: new Date().toISOString(),
      },
      'dns-sync-job',
      { priority: 'high' }
    );
    expect(eventId).toEqual(expect.any(String));

    const event = liveEvents().at(-1)!;
    expect(event.type).toBe('dns.threat.blocked');
    expect(event.priority).toBe('high');
    expect(event.payload).toMatchObject({ domain: 'malware.example.com' });
  });

  // ---------------------------------------------------------------------
  // siteId attribution on the published event (#1280 — eventWs follow-up).
  // The events-WS site filter (routes/eventWs.ts) delivers in-site live
  // events to site-restricted users by reading the TOP-LEVEL `siteId` off the
  // published BreezeEvent. These assert publish() puts it there from options.
  // ---------------------------------------------------------------------

  function lastPublishedEvent(): Record<string, unknown> {
    return liveEvents().at(-1) as unknown as Record<string, unknown>;
  }

  it('puts options.siteId on the published event as a top-level field (#1280)', async () => {
    const { publishEvent, EVENT_TYPES } = eventBusModule;

    await publishEvent(
      EVENT_TYPES.ALERT_TRIGGERED,
      'org-1',
      { deviceId: 'dev-1', alertId: 'a-1' },
      'unit-test',
      { siteId: 'site-a' },
    );

    const event = lastPublishedEvent();
    expect(event.siteId).toBe('site-a');
    // payload is left untouched — siteId lives at the top level where the
    // WS filter reads it first.
    expect((event.payload as Record<string, unknown>).siteId).toBeUndefined();
  });

  it('omits siteId entirely when no site context is provided (org-level event)', async () => {
    const { publishEvent, EVENT_TYPES } = eventBusModule;

    await publishEvent(EVENT_TYPES.USER_LOGIN, 'org-1', { userId: 'u-1' }, 'unit-test');

    const event = lastPublishedEvent();
    expect('siteId' in event).toBe(false);
  });

  it('normalises an empty-string siteId to "no attribution" (never matches a blank id)', async () => {
    const { publishEvent, EVENT_TYPES } = eventBusModule;

    await publishEvent(
      EVENT_TYPES.DEVICE_OFFLINE,
      'org-1',
      { deviceId: 'dev-1' },
      'unit-test',
      { siteId: '' },
    );

    const event = lastPublishedEvent();
    expect('siteId' in event).toBe(false);
  });

  it('treats a null siteId option as no attribution', async () => {
    const { publishEvent, EVENT_TYPES } = eventBusModule;

    await publishEvent(
      EVENT_TYPES.DEVICE_OFFLINE,
      'org-1',
      { deviceId: 'dev-1' },
      'unit-test',
      { siteId: null },
    );

    const event = lastPublishedEvent();
    expect('siteId' in event).toBe(false);
  });

  it('should unsubscribe handlers', async () => {
    const { getEventBus, publishEvent, EVENT_TYPES } = eventBusModule;
    const bus = getEventBus();
    const handler = vi.fn().mockResolvedValue(undefined);

    const unsubscribe = bus.subscribe(EVENT_TYPES.DEVICE_ENROLLED, handler);
    unsubscribe();

    await publishEvent(
      EVENT_TYPES.DEVICE_ENROLLED,
      'org-1',
      { deviceId: 'dev-2' },
      'unit-test'
    );

    expect(handler).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------
  // Registry-aware local delivery (wave 3.5c, #4085).
  // ---------------------------------------------------------------------

  describe('registry-aware local delivery', () => {
    it('a registered local subscriber receives published events', async () => {
      const { publishEvent, EVENT_TYPES } = eventBusModule;
      const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
      const handler = vi.fn().mockResolvedValue(undefined);

      registerEventSubscriber({
        id: 'webhook-delivery',
        eventTypes: [EVENT_TYPES.DEVICE_ENROLLED],
        handler,
      });

      await publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0]![0]).toMatchObject({
        type: EVENT_TYPES.DEVICE_ENROLLED,
        orgId: 'org-1',
      });
    });

    it('a queue-partitioned subscriber (enforce + csv) is NOT invoked locally', async () => {
      vi.stubEnv('EVENT_DISPATCH_MODE', 'enforce');
      vi.stubEnv('EVENT_DISPATCH_QUEUE_SUBSCRIBERS', 'webhook-delivery');

      const { publishEvent, EVENT_TYPES } = eventBusModule;
      const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
      const queuedHandler = vi.fn().mockResolvedValue(undefined);
      const localHandler = vi.fn().mockResolvedValue(undefined);

      registerEventSubscriber({
        id: 'webhook-delivery',
        eventTypes: [EVENT_TYPES.DEVICE_ENROLLED],
        handler: queuedHandler,
      });
      registerEventSubscriber({
        id: 'automation-worker',
        eventTypes: [EVENT_TYPES.DEVICE_ENROLLED],
        handler: localHandler,
      });

      await publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');

      expect(queuedHandler).not.toHaveBeenCalled();
      expect(localHandler).toHaveBeenCalledTimes(1);

      vi.unstubAllEnvs();
    });

    it('a throwing registered subscriber logs EVENT_BUS_LOCAL_HANDLER_FAILED with its subscriberId and does not affect later subscribers', async () => {
      const { publishEvent, EVENT_TYPES } = eventBusModule;
      const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
      const { captureException } = await import('./sentry');
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const failingHandler = vi.fn().mockRejectedValue(new Error('registry subscriber boom'));
      const survivingHandler = vi.fn().mockResolvedValue(undefined);

      // 'automation-worker' sorts before 'webhook-delivery' by localeCompare,
      // so this also proves the failure doesn't halt the sorted iteration.
      registerEventSubscriber({
        id: 'automation-worker',
        eventTypes: [EVENT_TYPES.DEVICE_ENROLLED],
        handler: failingHandler,
      });
      registerEventSubscriber({
        id: 'webhook-delivery',
        eventTypes: [EVENT_TYPES.DEVICE_ENROLLED],
        handler: survivingHandler,
      });

      await publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');

      expect(failingHandler).toHaveBeenCalledTimes(1);
      expect(survivingHandler).toHaveBeenCalledTimes(1);

      const localFailLogs = errorSpy.mock.calls.filter((c) =>
        typeof c[0] === 'string' && c[0].includes('local-handler-failed'),
      );
      expect(localFailLogs).toHaveLength(1);
      const payload = JSON.parse(localFailLogs[0]![1] as string);
      expect(payload.errorId).toBe('EVENT_BUS_LOCAL_HANDLER_FAILED');
      expect(payload.subscriberId).toBe('automation-worker');
      expect(payload.error.message).toBe('registry subscriber boom');

      expect(captureException).toHaveBeenCalledTimes(1);

      errorSpy.mockRestore();
    });
  });

  // ---------------------------------------------------------------------
  // Dispatch-queue ingress wiring (wave 3.5c, #4085 task 5).
  // ---------------------------------------------------------------------

  describe('dispatch-queue ingress wiring', () => {
    it('does NOT call enqueueRouteEvent when EVENT_DISPATCH_MODE is off (default)', async () => {
      const { publishEvent, EVENT_TYPES } = eventBusModule;

      await publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');

      expect(enqueueRouteEvent).not.toHaveBeenCalled();
    });

    it('calls enqueueRouteEvent with the published event when mode is shadow', async () => {
      vi.stubEnv('EVENT_DISPATCH_MODE', 'shadow');
      const { publishEvent, EVENT_TYPES } = eventBusModule;

      const eventId = await publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');

      expect(enqueueRouteEvent).toHaveBeenCalledTimes(1);
      expect(vi.mocked(enqueueRouteEvent).mock.calls[0]![0]).toMatchObject({ id: eventId, type: EVENT_TYPES.DEVICE_ENROLLED });

      vi.unstubAllEnvs();
    });

    it('calls enqueueRouteEvent when mode is enforce', async () => {
      vi.stubEnv('EVENT_DISPATCH_MODE', 'enforce');
      const { publishEvent, EVENT_TYPES } = eventBusModule;

      await publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');

      expect(enqueueRouteEvent).toHaveBeenCalledTimes(1);

      vi.unstubAllEnvs();
    });

    it('runs enqueueRouteEvent BEFORE invokeLocalHandlers (registry subscribers)', async () => {
      vi.stubEnv('EVENT_DISPATCH_MODE', 'shadow');
      const { publishEvent, EVENT_TYPES } = eventBusModule;
      const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
      const handler = vi.fn().mockResolvedValue(undefined);
      registerEventSubscriber({ id: 'webhook-delivery', eventTypes: [EVENT_TYPES.DEVICE_ENROLLED], handler });

      await publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');

      const enqueueOrder = vi.mocked(enqueueRouteEvent).mock.invocationCallOrder[0]!;
      const handlerOrder = handler.mock.invocationCallOrder[0]!;
      expect(enqueueOrder).toBeLessThan(handlerOrder);

      vi.unstubAllEnvs();
    });

    it('publishUserEvent NEVER calls enqueueRouteEvent, even in shadow/enforce mode', async () => {
      vi.stubEnv('EVENT_DISPATCH_MODE', 'enforce');
      const { getEventBus } = eventBusModule;

      await getEventBus().publishUserEvent(
        'notification.created', 'org-1', 'user-alice', { notificationId: 'n-1' }, 'unit-test',
      );

      expect(enqueueRouteEvent).not.toHaveBeenCalled();

      vi.unstubAllEnvs();
    });
  });

  describe('shadow-mode local-invocation bookkeeping wiring', () => {
    it('records "ok" for a successful local subscriber', async () => {
      vi.stubEnv('EVENT_DISPATCH_MODE', 'shadow');
      const { publishEvent, EVENT_TYPES } = eventBusModule;
      const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
      registerEventSubscriber({
        id: 'webhook-delivery',
        eventTypes: [EVENT_TYPES.DEVICE_ENROLLED],
        handler: vi.fn().mockResolvedValue(undefined),
      });

      await publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');

      expect(recordShadowLocalInvocation).toHaveBeenCalledWith(
        expect.objectContaining({ type: EVENT_TYPES.DEVICE_ENROLLED }),
        'webhook-delivery',
        'ok',
      );

      vi.unstubAllEnvs();
    });

    it('records "error" for a failing local subscriber, and does not let a rejected bookkeeping call escape', async () => {
      vi.stubEnv('EVENT_DISPATCH_MODE', 'shadow');
      vi.mocked(recordShadowLocalInvocation).mockRejectedValueOnce(new Error('redis down'));
      const { publishEvent, EVENT_TYPES } = eventBusModule;
      const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
      registerEventSubscriber({
        id: 'webhook-delivery',
        eventTypes: [EVENT_TYPES.DEVICE_ENROLLED],
        handler: vi.fn().mockRejectedValue(new Error('handler boom')),
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(
        publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test'),
      ).resolves.toEqual(expect.any(String));

      expect(recordShadowLocalInvocation).toHaveBeenCalledWith(
        expect.objectContaining({ type: EVENT_TYPES.DEVICE_ENROLLED }),
        'webhook-delivery',
        'error',
      );

      // Fire-and-forget: publish() must not reject just because the shadow
      // bookkeeping call rejected. Flush microtasks so the .catch() runs.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(warnSpy).toHaveBeenCalledWith('[EventBus] shadow-record-failed', expect.any(Error));

      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
  });

  describe('a handler that failed is handed to the event outbox', () => {
    const eventId = '88888888-8888-4888-8888-888888888888';
    const failure = new Error('handler boom');

    beforeEach(async () => {
      recordFailedDeliveries.mockReset().mockResolvedValue(undefined);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
      registerEventSubscriber({ id: 'automation-worker', eventTypes: '*', handler: vi.fn().mockRejectedValue(failure) });
      registerEventSubscriber({ id: 'webhook-delivery', eventTypes: '*', handler: vi.fn().mockResolvedValue(undefined) });
    });

    it('for an event with a fixed id: only the failed subscriber, with the event', async () => {
      await eventBusModule.publishEvent('device.offline', 'org-1', { deviceId: 'd1' }, 'test', { eventId });
      expect(recordFailedDeliveries).toHaveBeenCalledTimes(1);
      expect(recordFailedDeliveries).toHaveBeenCalledWith(
        expect.objectContaining({ id: eventId, type: 'device.offline', payload: { deviceId: 'd1' } }),
        [{ subscriberId: 'automation-worker', error: failure }],
      );
    });

    it('and the publish fails when it cannot be stored', async () => {
      recordFailedDeliveries.mockRejectedValue(new Error('no database'));
      await expect(eventBusModule.publishEvent('device.offline', 'org-1', {}, 'test', { eventId })).rejects.toThrow('no database');
    });

    it('not for an event without one, unless it was Redis that was missing', async () => {
      await eventBusModule.publishEvent('device.offline', 'org-1', {}, 'test');
      expect(recordFailedDeliveries).not.toHaveBeenCalled();
      const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
      const { RedisUnavailableError } = await import('./redisWait');
      const missing = new RedisUnavailableError('queueing');
      registerEventSubscriber({ id: 'fix-memory-attach', eventTypes: '*', handler: vi.fn().mockRejectedValue(missing) });
      const id = await eventBusModule.publishEvent('device.offline', 'org-1', {}, 'test');
      expect(recordFailedDeliveries).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id }), [{ subscriberId: 'fix-memory-attach', error: missing }],
      );
    });
  });

  it('enforce: an event that could not be queued for its subscribers is stored, before any handler runs', async () => {
    vi.stubEnv('EVENT_DISPATCH_MODE', 'enforce');
    vi.mocked(enqueueRouteEvent).mockResolvedValue(false);
    const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
    const handler = vi.fn().mockResolvedValue(undefined);
    registerEventSubscriber({ id: 'webhook-delivery', eventTypes: '*', handler });
    const eventId = '88888888-8888-4888-8888-888888888888';
    await eventBusModule.publishEvent('device.offline', 'org-1', {}, 'test', { eventId });
    await eventBusModule.publishEvent('device.offline', 'org-1', {}, 'test');
    expect(handler).not.toHaveBeenCalled();
    expect(storeUnpublishedEvent.mock.calls.map(([, about]) => about)).toEqual([{ generatedId: false }, { generatedId: true }]);
    expect(String(storeUnpublishedEvent.mock.calls[0]![2])).toMatch(/could not be queued/);
    vi.unstubAllEnvs();
  });

  it('skips a subscriber whose age limit the event has passed, and no other', async () => {
    const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
    const limited = vi.fn().mockResolvedValue(undefined);
    const other = vi.fn().mockResolvedValue(undefined);
    registerEventSubscriber({ id: 'automation-worker', eventTypes: '*', handler: limited, maxEventAgeMs: 3_600_000 });
    registerEventSubscriber({ id: 'webhook-delivery', eventTypes: '*', handler: other });
    const at = (minutes: number) => ({ occurredAt: new Date(Date.now() - minutes * 60_000).toISOString() });
    await eventBusModule.publishEvent('device.offline', 'org-1', {}, 'test', at(61));
    expect(limited).not.toHaveBeenCalled();
    await eventBusModule.publishEvent('device.offline', 'org-1', {}, 'test', at(59));
    expect(limited).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(2);
  });

  // ---------------------------------------------------------------------
  // Carried fix from the Task 2 review (#4085): a throwing captureException
  // must not escape invokeLocalHandlers and reject publish().
  // ---------------------------------------------------------------------

  it('a throwing captureException does not reject publish() (carried fix, #4085 task 5)', async () => {
    const { publishEvent, EVENT_TYPES } = eventBusModule;
    const { registerEventSubscriber } = await import('./eventSubscriberRegistry');
    const { captureException } = await import('./sentry');
    vi.mocked(captureException).mockImplementationOnce(() => {
      throw new Error('sentry sdk misconfigured');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    registerEventSubscriber({
      id: 'webhook-delivery',
      eventTypes: [EVENT_TYPES.DEVICE_ENROLLED],
      handler: vi.fn().mockRejectedValue(new Error('handler boom')),
    });

    await expect(
      publishEvent(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test'),
    ).resolves.toEqual(expect.any(String));

    vi.restoreAllMocks();
  });

  describe('EventBus.close() — must not quit the shared connection (#4086)', () => {
    it('does not call .quit() on the borrowed getRedisConnection() singleton', async () => {
      const { getEventBus, EVENT_TYPES } = eventBusModule;
      const bus = getEventBus();

      // Drive getOrCreateRedis() so the bus holds a reference to the shared
      // connection before closing it.
      await bus.publish(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');
      expect(mockRedis.publish as ReturnType<typeof vi.fn>).toHaveBeenCalled();

      await bus.close();

      // closeRedis() is the sole owner of the shared connection's .quit() —
      // EventBus.close() only releases its own reference.
      expect(mockRedis.quit).not.toHaveBeenCalled();
    });

    it('re-acquires the connection via getRedisConnection() on the next publish after close()', async () => {
      const { getEventBus, EVENT_TYPES } = eventBusModule;
      const bus = getEventBus();

      await bus.publish(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-1' }, 'unit-test');
      const callsBeforeClose = (getRedisConnection as ReturnType<typeof vi.fn>).mock.calls.length;

      await bus.close();
      await bus.publish(EVENT_TYPES.DEVICE_ENROLLED, 'org-1', { deviceId: 'dev-2' }, 'unit-test');

      expect((getRedisConnection as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(callsBeforeClose);
    });
  });

  // Tool catalog W04 (#5219), Decision 14: an event published while a flow
  // step executes carries the run's ancestry, stamped from the ALS frame.
  describe('flow ancestry stamping (flowExecutionContext)', () => {
    const RUN_ID = '0b5b3f0e-6a55-4a59-9d8e-3c2b1a000001';

    const lastLiveEvent = () => liveEvents().at(-1)!;

    it('an event published inside withFlowExecutionContext carries flowRunId and flowChainDepth', async () => {
      const { withFlowExecutionContext } = await import('./flows/flowExecutionContext');
      await withFlowExecutionContext({ runId: RUN_ID, chainDepth: 2 }, () =>
        eventBusModule.publishEvent('alert.resolved', 'org-1', { alertId: 'a1' }, 'test'));
      const event = lastLiveEvent();
      expect(event.metadata.flowRunId).toBe(RUN_ID);
      expect(event.metadata.flowChainDepth).toBe(2);
    });

    it('a caller-supplied flowChainDepth 0 inside a frame of depth 2 is overwritten by the frame', async () => {
      const { withFlowExecutionContext } = await import('./flows/flowExecutionContext');
      await withFlowExecutionContext({ runId: RUN_ID, chainDepth: 2 }, () =>
        eventBusModule.publishEvent('alert.resolved', 'org-1', {}, 'test', {
          flowChainDepth: 0,
          flowRunId: '0b5b3f0e-6a55-4a59-9d8e-3c2b1a0000ff',
        }));
      const event = lastLiveEvent();
      expect(event.metadata.flowChainDepth).toBe(2);
      expect(event.metadata.flowRunId).toBe(RUN_ID);
    });

    it('outside a frame nothing is added', async () => {
      await eventBusModule.publishEvent('alert.resolved', 'org-1', {}, 'test');
      const event = lastLiveEvent();
      expect(Object.keys(event.metadata).sort()).toEqual(['correlationId', 'timestamp']);
    });

    it('outside a frame an explicit ancestry option (the runner publishing flow.run.*) is carried', async () => {
      await eventBusModule.publishEvent('alert.resolved', 'org-1', {}, 'test', { flowRunId: RUN_ID, flowChainDepth: 1 });
      const event = lastLiveEvent();
      expect(event.metadata.flowRunId).toBe(RUN_ID);
      expect(event.metadata.flowChainDepth).toBe(1);
    });
  });
});
