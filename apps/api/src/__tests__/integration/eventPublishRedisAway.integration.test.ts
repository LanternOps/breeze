/**
 * Publishing does not wait without a limit while Redis is away
 * (services/redisWait.ts).
 *
 * Real Postgres and a real Redis behind a small TCP relay that the test can
 * close (connection lost) or hold (connection open, no answer).
 */
import './setup';
import net from 'node:net';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { eventDeliveryReceipts, organizations, ticketOutbox, tickets } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';
import { recordPublishedEvents } from './helpers/publishedEvents';

class Relay {
  private server: net.Server | null = null;
  private readonly pairs = new Set<[net.Socket, net.Socket]>();
  private held = false;
  port = 0;
  constructor(private readonly target: URL) {}

  async open(): Promise<void> {
    this.server = net.createServer((client) => {
      const upstream = net.connect(Number(this.target.port), this.target.hostname);
      const pair: [net.Socket, net.Socket] = [client, upstream];
      this.pairs.add(pair);
      for (const [from, to] of [pair, [upstream, client] as const]) {
        from.on('data', (chunk) => { if (!this.held) to.write(chunk); });
        from.on('close', () => { this.pairs.delete(pair); to.destroy(); });
        from.on('error', () => undefined);
      }
    });
    await new Promise<void>((resolve) => this.server!.listen(this.port, '127.0.0.1', resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  async close(): Promise<void> {
    const closed = new Promise((resolve) => this.server?.close(resolve));
    for (const pair of this.pairs) for (const socket of pair) socket.destroy();
    await closed;
  }

  hold(value: boolean): void { this.held = value; }
}

let relay: Relay;
let originalUrl: string | undefined;
let modules: {
  redis: typeof import('../../services/redis');
  bus: typeof import('../../services/eventBus');
  events: typeof import('../../services/ticketEvents');
  publisher: typeof import('../../jobs/ticketOutboxPublisher');
  outbox: typeof import('../../services/eventOutbox');
  registry: typeof import('../../services/eventSubscriberRegistry');
};
let orgId: string;
let ticketId: string;
const elapsed = async (work: () => Promise<unknown>) => {
  const startedAt = Date.now();
  const outcome = await work().then(() => 'done', (error: Error) => error.name);
  return { outcome, ms: Date.now() - startedAt };
};
const inTransaction = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(async () => {
  await db.select({ id: tickets.id }).from(tickets).limit(1);
  return fn();
});
const publish = (deviceId: string = randomUUID()) => modules.bus.publishEvent('device.online', orgId, { deviceId }, 'test');
const owed = () => withSystemDbAccessContext(() => db.select().from(eventDeliveryReceipts).orderBy(eventDeliveryReceipts.nextAttemptAt));
const away = () => vi.waitFor(() => expect(modules.redis.getRedisConnection().status).not.toBe('ready'));
const back = () => vi.waitFor(() => expect(modules.redis.getRedisConnection().status).toBe('ready'), { timeout: 40_000, interval: 100 });
const NOTHING = { delivered: 0, failed: 0, givenUp: 0 };

beforeAll(async () => {
  originalUrl = process.env.REDIS_URL;
  const url = new URL(originalUrl!);
  relay = new Relay(url);
  await relay.open();
  const through = new URL(originalUrl!);
  through.hostname = '127.0.0.1';
  through.port = String(relay.port);
  process.env.REDIS_URL = through.toString();
  modules = {
    redis: await import('../../services/redis'), bus: await import('../../services/eventBus'),
    events: await import('../../services/ticketEvents'), publisher: await import('../../jobs/ticketOutboxPublisher'),
    outbox: await import('../../services/eventOutbox'), registry: await import('../../services/eventSubscriberRegistry'),
  };
});

afterAll(async () => {
  await modules.events.getTicketEventsQueue().obliterate({ force: true });
  await modules.redis.closeRedis();
  await relay.close();
  process.env.REDIS_URL = originalUrl;
});

async function seed(): Promise<void> {
  const partner = await createPartner();
  orgId = (await createOrganization({ partnerId: partner.id })).id;
  const [ticket] = await getTestDb().insert(tickets).values({
    orgId, partnerId: partner.id, ticketNumber: `RA-${randomUUID().slice(0, 12)}`, subject: 'Printer', source: 'portal',
  }).returning({ id: tickets.id });
  ticketId = ticket!.id;
}

describe('publishing while Redis is away', () => {
  let published: ReturnType<typeof recordPublishedEvents>;
  let listener: Redis;
  let live: Array<{ id: string; type: string }>;

  beforeEach(async () => {
    await seed();
    await getTestDb().delete(eventDeliveryReceipts);
    published = recordPublishedEvents();
    // Listens to Redis itself, not through the relay.
    listener = new Redis(originalUrl!);
    live = [];
    await listener.subscribe(`breeze:events:live:${orgId}`);
    listener.on('message', (_channel, message) => { live.push(JSON.parse(message) as { id: string; type: string }); });
    await back();
  });
  afterEach(async () => {
    published.stop();
    modules.registry._resetEventSubscriberRegistryForTests();
    await listener.quit();
  });

  it('an outage of 12 seconds: no caller fails or waits long, and every event arrives once, in order, when Redis is back', async () => {
    const before = await publish();
    const startedAt = Date.now();
    await relay.close();
    await away();

    // The first caller waits a few seconds, whoever comes later does not wait.
    const ids: string[] = [];
    const remember = async () => { ids.push(await publish()); };
    const first = await elapsed(() => inTransaction(remember));
    expect(first.outcome).toBe('done');
    expect(first.ms).toBeGreaterThan(4_000);
    expect(first.ms).toBeLessThan(8_000);
    const second = await elapsed(() => inTransaction(remember));
    expect(second.outcome).toBe('done');
    expect(second.ms).toBeLessThan(1_000);
    const alone = await elapsed(remember);
    expect(alone).toMatchObject({ outcome: 'done' });
    expect(alone.ms).toBeLessThan(1_000);

    // A change that is rolled back takes its event along.
    let undone = '';
    await expect(inTransaction(async () => { undone = await publish(); throw new Error('undo'); })).rejects.toThrow('undo');
    // A caller that does not wait for the publish, and whose transaction ends meanwhile.
    let unawaited: Promise<string> | undefined;
    await inTransaction(async () => { unawaited = publish(); });
    ids.push(await unawaited!);

    // A request that only wants a notice goes on; its ticket is saved.
    const eventId = randomUUID();
    const emitted = await elapsed(() => inTransaction(() => modules.events.emitTicketEvent({
      type: 'ticket.updated', ticketId, orgId, partnerId: null, eventId, payload: { changed: ['subject'] },
    })));
    expect(emitted.outcome).toBe('done');
    expect(emitted.ms).toBeLessThan(1_000);
    // A publisher with a row of its own hands the event over.
    const [row] = await getTestDb().insert(ticketOutbox).values({ orgId, ticketId, eventType: 'ticket.created', payload: {} }).returning();
    expect(await modules.publisher.publishOutboxRows()).toEqual({ published: 1, skipped: 0 });

    expect((await owed()).map((r) => [r.eventId, r.status, r.attempts])).toEqual([
      ...ids.map((id) => [id, 'planned', 0]), [modules.publisher.ticketOutboxEventIdentity({ ...row!, ticket_id: ticketId, event_type: 'ticket.created', created_at: row!.createdAt as never } as never).eventId, 'planned', 0],
    ]);
    // While Redis is away a pass changes nothing.
    expect(await modules.outbox.runOwedDeliveries()).toEqual(NOTHING);
    expect((await owed()).map((r) => r.attempts)).toEqual(Array(ids.length + 1).fill(0));

    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 12_000 - (Date.now() - startedAt))));
    await relay.open();
    await back();
    expect(await modules.outbox.runOwedDeliveries()).toEqual({ ...NOTHING, delivered: ids.length + 1 });
    expect(await modules.outbox.runOwedDeliveries()).toEqual(NOTHING);
    expect(published.of(orgId).map((event) => event.id).slice(0, -1)).toEqual([before, ...ids]);
    expect(published.of(orgId).at(-1)!.type).toBe('ticket.created');
    expect(published.of(orgId).map((event) => event.id)).not.toContain(undone);
    // The time of an event is when it happened.
    for (const event of published.of(orgId)) expect(Date.parse(event.metadata.timestamp)).toBeLessThan(startedAt + 11_000);
    await vi.waitFor(() => expect(live.map((event) => event.id)).toEqual(published.of(orgId).map((event) => event.id)));
    // The notice was handed over too.
    await vi.waitFor(async () => {
      const jobs = await modules.events.getTicketEventsQueue().getJobs();
      expect(jobs.map((job) => job.data.eventId)).toContain(eventId);
    }, { timeout: 10_000, interval: 200 });
    // Nothing is left of an id that nobody asks for again.
    expect((await owed()).map((r) => [r.eventType, r.status])).toEqual([['ticket.created', 'delivered']]);
  }, 90_000);

  it('the connection is open but nothing answers: the same', async () => {
    relay.hold(true);
    let id = '';
    try {
      const result = await elapsed(() => inTransaction(async () => { id = await publish(); }));
      expect(result.outcome).toBe('done');
      expect(result.ms).toBeGreaterThan(4_000);
      expect(result.ms).toBeLessThan(8_000);
    } finally {
      // A held stream has lost bytes; start from new connections.
      relay.hold(false);
      await relay.close();
      await relay.open();
      await back();
    }
    expect(await modules.outbox.runOwedDeliveries()).toEqual({ ...NOTHING, delivered: 1 });
    expect(published.of(orgId).map((event) => event.id)).toEqual([id]);
  }, 90_000);

  it('an organization that is locked does not hold up the others, and its event is not lost', async () => {
    const [org] = await getTestDb().select().from(organizations).where(eq(organizations.id, orgId));
    const other = await createOrganization({ partnerId: org!.partnerId });
    await relay.close();
    await away();
    await publish(); // from here on Redis is known to be away
    let unlock!: () => void;
    const locked = getTestDb().transaction(async (tx) => {
      await tx.select().from(organizations).where(eq(organizations.id, orgId)).for('update');
      await new Promise<void>((resolve) => { unlock = resolve; });
    });
    await vi.waitFor(() => expect(unlock).toBeDefined());
    const ids = await Promise.all([
      ...Array.from({ length: 20 }, () => publish()),
      modules.bus.publishEvent('device.online', other.id, { deviceId: randomUUID() }, 'test'),
    ]);
    unlock();
    await locked;
    expect((await owed()).filter((row) => row.orgId === other.id).map((row) => row.eventId)).toEqual([ids[20]]);
    await relay.open();
    await back();
    await modules.outbox.runOwedDeliveries();
    await vi.waitFor(() => expect(published.of(orgId)).toHaveLength(21), { timeout: 10_000 });
    expect(published.of(other.id).map((event) => event.id)).toEqual([ids[20]]);
  }, 90_000);

  it('a text that the database cannot store as it is does not spoil the change', async () => {
    await relay.close();
    await away();
    const payload = { deviceId: randomUUID(), ['na\u0000me\ud800']: { list: ['a\u0000b', '\udc00', 'fine \ud83d\ude00'] } };
    const [row] = await inTransaction(async () => {
      await modules.bus.publishEvent('device.updated', orgId, payload, 'test');
      return db.insert(ticketOutbox).values({ orgId, ticketId, eventType: 'ticket.updated', payload: {} }).returning();
    });
    expect(await getTestDb().$count(ticketOutbox, eq(ticketOutbox.id, row!.id))).toBe(1);
    await relay.open();
    await back();
    await modules.outbox.runOwedDeliveries();
    expect(published.of(orgId).at(-1)!.payload).toEqual({
      deviceId: payload.deviceId, ['name\ufffd']: { list: ['ab', '\ufffd', 'fine \ud83d\ude00'] },
    });
  }, 90_000);

  it('an event of a partner has no row: this process publishes it when Redis is back', async () => {
    const [org] = await getTestDb().select().from(organizations).where(eq(organizations.id, orgId));
    await relay.close();
    await away();
    await expect(modules.bus.publishEvent('patch.version_held', org!.partnerId, { holdId: 'h' }, 'test')).resolves.toEqual(expect.any(String));
    expect(await owed()).toEqual([]);
    await relay.open();
    await back();
    await vi.waitFor(() => expect(published.of(org!.partnerId)).toHaveLength(1), { timeout: 10_000 });
  }, 90_000);

  it('Redis goes away while a handler runs: the handler finishes once when it is back, or runs again if the process has ended', async () => {
    const queue = modules.events.getTicketEventsQueue();
    let finished = 0;
    modules.registry.registerEventSubscriber({
      id: 'webhook-delivery', eventTypes: '*',
      handler: async () => { await relay.close(); await queue.getJobCounts(); finished += 1; },
    });
    const id = await publish();
    expect(finished).toBe(0);
    expect(await owed()).toEqual([expect.objectContaining({ eventId: id, subscriberId: 'webhook-delivery', status: 'failed', attempts: 1 })]);
    await relay.open();
    await back();
    await vi.waitFor(async () => expect((await owed())[0]).toMatchObject({ status: 'delivered', nextAttemptAt: null }), { timeout: 10_000 });
    expect(finished).toBe(1);
  }, 90_000);

  it('2,000 devices come back while Redis is away: stored within seconds, and published at a steady pace afterwards', async () => {
    let running = 0;
    let most = 0;
    const seen: string[] = [];
    modules.registry.registerEventSubscriber({
      id: 'webhook-delivery', eventTypes: '*',
      handler: async (event) => {
        running += 1;
        most = Math.max(most, running);
        // The earlier event of each subject takes longer, so only a lane keeps the order.
        const n = event.payload.n as number | undefined;
        await new Promise((resolve) => setTimeout(resolve, n === undefined ? (event.type === 'device.online' ? 8 : 0) : 20 - n));
        seen.push(`${(event.payload.deviceId as string | undefined) ?? `org ${n}`}:${event.type}`);
        running -= 1;
      },
    });
    await relay.close();
    await away();
    const devices = Array.from({ length: 1_000 }, () => randomUUID());
    const storing = Date.now();
    await Promise.all(devices.flatMap((deviceId) => [
      publish(deviceId), modules.bus.publishEvent('device.updated', orgId, { deviceId }, 'test'),
    ]));
    expect(Date.now() - storing).toBeLessThan(15_000);
    for (let n = 0; n < 10; n++) await modules.bus.publishEvent('user.login', orgId, { n }, 'test');
    expect(await owed()).toHaveLength(2_010);
    await relay.open();
    await back();
    let delivered = 0;
    while (delivered < 2_010) {
      const pass = await modules.outbox.runOwedDeliveries();
      expect(pass.delivered).toBeGreaterThan(0);
      delivered += pass.delivered;
    }
    expect(most).toBeLessThanOrEqual(8);
    expect(new Set(seen).size).toBe(2_010);
    expect(seen.filter((entry) => entry.startsWith('org'))).toEqual(Array.from({ length: 10 }, (_, n) => `org ${n}:user.login`));
    for (const deviceId of devices.slice(0, 50)) {
      expect(seen.filter((entry) => entry.startsWith(deviceId))).toEqual([`${deviceId}:device.online`, `${deviceId}:device.updated`]);
    }
  }, 120_000);
});
