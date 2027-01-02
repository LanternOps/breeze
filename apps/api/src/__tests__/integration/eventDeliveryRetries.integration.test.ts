/**
 * A handler that fails runs again, and only that one (services/eventOutbox.ts).
 *
 * Real Postgres and Redis: the claim, the wait and the takeover are SQL, and the
 * ticket outbox publisher is the real publisher in front of the bus.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { eventDeliveryReceipts, ticketOutbox, tickets } from '../../db/schema';
import { publishOutboxRows } from '../../jobs/ticketOutboxPublisher';
import {
  finishOwedDeliveriesPass, recordFailedDeliveries, runOwedDeliveries, settleLateSuccess, stageEvents, startOwedDeliveriesPass, HANDLER_RETRY_WAIT_SECONDS,
} from '../../services/eventOutbox';
import { getEventBus, type BreezeEvent } from '../../services/eventBus';
import { stableEventId } from '../../services/eventIds';
import { _resetEventSubscriberRegistryForTests, registerEventSubscriber } from '../../services/eventSubscriberRegistry';
import { createOrganization, createPartner } from './db-utils';

const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);

// Any two registered ids do; the handlers are the test's own.
const GOOD = 'webhook-delivery' as const;
const BAD = 'fix-memory-attach' as const;

type Handler = (event: BreezeEvent) => Promise<void>;
let good: Mock<Handler>;
let bad: Mock<Handler>;
let orgId: string;
let ticketId: string;

async function seedTicket(): Promise<void> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  orgId = org.id;
  ticketId = await sys(async () => {
    const [ticket] = await db.insert(tickets).values({
      orgId, partnerId: partner.id, ticketNumber: `EV-${randomUUID().slice(0, 12)}`, subject: 'Printer', source: 'portal',
    }).returning({ id: tickets.id });
    return ticket!.id;
  });
}

async function addOutboxRow(eventType: 'ticket.created' | 'ticket.status_changed' = 'ticket.created', values: Record<string, unknown> = {}): Promise<number> {
  return sys(async () => {
    const [row] = await db.insert(ticketOutbox).values({ orgId, ticketId, eventType, payload: {}, ...values }).returning({ id: ticketOutbox.id });
    return Number(row!.id);
  });
}

const outboxRow = (id: number) => sys(async () => (await db.select().from(ticketOutbox).where(eq(ticketOutbox.id, id)))[0]!);
const receipts = () => sys(() => db.select().from(eventDeliveryReceipts).where(eq(eventDeliveryReceipts.orgId, orgId)));
const makeDue = () => sys(() => db.update(eventDeliveryReceipts).set({ nextAttemptAt: sql`now()` })
  .where(sql`${eventDeliveryReceipts.orgId} = ${orgId} AND ${eventDeliveryReceipts.nextAttemptAt} IS NOT NULL`));
const waitSeconds = (at: Date | null) => Math.round((at!.getTime() - Date.now()) / 1000);

beforeEach(async () => {
  await sys(() => db.delete(eventDeliveryReceipts));
  await seedTicket();
  good = vi.fn<Handler>().mockResolvedValue(undefined);
  bad = vi.fn<Handler>().mockRejectedValue(new Error('handler failed'));
  _resetEventSubscriberRegistryForTests();
  registerEventSubscriber({ id: GOOD, eventTypes: '*', handler: (event) => good(event) });
  registerEventSubscriber({ id: BAD, eventTypes: '*', handler: (event) => bad(event) });
});

afterAll(() => _resetEventSubscriberRegistryForTests());

describe('a handler that failed', () => {
  it('runs again on its own; the handlers that succeeded do not', async () => {
    const id = await addOutboxRow();
    await publishOutboxRows();

    expect(good).toHaveBeenCalledTimes(1);
    expect(bad).toHaveBeenCalledTimes(1);
    const [owed, ...rest] = await receipts();
    expect(rest).toHaveLength(0);
    expect(owed).toMatchObject({ subscriberId: BAD, status: 'failed', attempts: 1, lastError: 'handler failed', mode: 'local' });
    expect((owed!.event as unknown as BreezeEvent).id).toBe(owed!.eventId);
    expect(waitSeconds(owed!.nextAttemptAt)).toBeGreaterThan(50);
    // What is left to do has its own row, so the outbox row is done.
    expect((await outboxRow(id)).publishedAt).not.toBeNull();

    // Not due yet: nothing runs.
    expect(await runOwedDeliveries()).toEqual({ delivered: 0, failed: 0, givenUp: 0 });

    await makeDue();
    bad.mockResolvedValue(undefined);
    expect(await runOwedDeliveries()).toEqual({ delivered: 1, failed: 0, givenUp: 0 });
    expect(bad).toHaveBeenCalledTimes(2);
    expect(bad.mock.calls[1]![0]).toEqual(bad.mock.calls[0]![0]);
    expect(good).toHaveBeenCalledTimes(1);
    const [done] = await receipts();
    expect(done).toMatchObject({ status: 'delivered', attempts: 2, nextAttemptAt: null, event: null, lastError: null });
  });

  it('waits longer each time, is given up after the last run, and blocks nothing', async () => {
    await addOutboxRow();
    await publishOutboxRows();

    for (let i = 1; i < HANDLER_RETRY_WAIT_SECONDS.length; i++) {
      await makeDue();
      expect(await runOwedDeliveries()).toMatchObject({ failed: 1 });
      const [row] = await receipts();
      const expected = HANDLER_RETRY_WAIT_SECONDS[i]!;
      expect(waitSeconds(row!.nextAttemptAt)).toBeGreaterThan(expected - 15);
      expect(waitSeconds(row!.nextAttemptAt)).toBeLessThanOrEqual(expected);
      // The events behind it still arrive, in order.
      await addOutboxRow('ticket.status_changed', { payload: { from: 'open', to: `s${i}` } });
      await publishOutboxRows();
      expect(good.mock.lastCall![0].payload.to).toBe(`s${i}`);
      await sys(() => db.delete(eventDeliveryReceipts).where(eq(eventDeliveryReceipts.eventType, 'ticket.status_changed')));
    }

    await makeDue();
    const callsBefore = bad.mock.calls.length;
    expect(await runOwedDeliveries()).toEqual({ delivered: 0, failed: 0, givenUp: 1 });
    expect(bad).toHaveBeenCalledTimes(callsBefore + 1);
    const [row] = await receipts();
    expect(row).toMatchObject({ status: 'failed', attempts: 5, lastError: 'handler failed', nextAttemptAt: null, event: null });
    expect(await runOwedDeliveries()).toEqual({ delivered: 0, failed: 0, givenUp: 0 });
  });

  it('is not run when it would be more than an hour late', async () => {
    await addOutboxRow();
    await publishOutboxRows();
    await sys(() => db.update(eventDeliveryReceipts).set({ createdAt: sql`now() - interval '61 minutes'`, nextAttemptAt: sql`now()` }));
    expect(await runOwedDeliveries()).toEqual({ delivered: 0, failed: 0, givenUp: 1 });
    expect(bad).toHaveBeenCalledTimes(1);
    expect((await receipts())[0]).toMatchObject({ status: 'failed', lastError: 'not repeated: older than 1 h' });
  });

  it('that hangs holds up only itself, also over several passes', async () => {
    good.mockRejectedValueOnce(new Error('once'));
    await addOutboxRow();
    await publishOutboxRows();
    good.mockRejectedValueOnce(new Error('once'));
    await addOutboxRow('ticket.status_changed');
    await publishOutboxRows();
    expect([good.mock.calls.length, bad.mock.calls.length]).toEqual([2, 2]);
    let release!: () => void;
    bad.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    await makeDue();
    startOwedDeliveriesPass();
    await vi.waitFor(() => expect(good).toHaveBeenCalledTimes(4), { timeout: 5_000 });
    expect(bad).toHaveBeenCalledTimes(3);

    good.mockRejectedValueOnce(new Error('once'));
    await addOutboxRow();
    await publishOutboxRows();
    await makeDue();
    startOwedDeliveriesPass();
    await vi.waitFor(() => expect(good).toHaveBeenCalledTimes(6), { timeout: 5_000 });
    // Its second delivery waits behind the first; the direct call is the third event.
    expect(bad).toHaveBeenCalledTimes(4);
    release();
    await finishOwedDeliveriesPass();
    expect((await receipts()).filter((row) => row.subscriberId === GOOD).map((row) => row.status)).toEqual(['delivered', 'delivered', 'delivered']);
  });

  it('is run once when two workers pass at the same time', async () => {
    await addOutboxRow();
    await publishOutboxRows();
    await makeDue();
    bad.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 100)));
    const results = await Promise.all([runOwedDeliveries(), runOwedDeliveries()]);
    expect(results[0]!.delivered + results[1]!.delivered).toBe(1);
    expect(bad).toHaveBeenCalledTimes(2); // the first, failed run and one repeat
  });

  it('is taken over from a worker that ended, and the late worker writes nothing', async () => {
    await addOutboxRow();
    await publishOutboxRows();
    await makeDue();
    let finishFirst!: () => void;
    bad.mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve; }));
    const first = runOwedDeliveries();
    await vi.waitFor(() => expect(bad).toHaveBeenCalledTimes(2));
    // Its claim has run out; another worker takes the row and fails.
    await makeDue();
    expect(await runOwedDeliveries()).toMatchObject({ failed: 1 });
    finishFirst();
    await first;
    expect((await receipts())[0]).toMatchObject({ status: 'failed', attempts: 3 });
  });

  it('that finishes after nobody waited for it any longer does not run again', async () => {
    await addOutboxRow();
    await publishOutboxRows();
    const [owed] = await receipts();
    await settleLateSuccess(owed!.eventId, BAD, 2); // another run
    expect((await receipts())[0]).toMatchObject({ status: 'failed' });
    await settleLateSuccess(owed!.eventId, BAD, 1);
    expect((await receipts())[0]).toMatchObject({ status: 'delivered', nextAttemptAt: null, event: null, lastError: null });
    expect(await runOwedDeliveries()).toEqual({ delivered: 0, failed: 0, givenUp: 0 });
  });

  it('is owed in shadow mode too, where the router has written its own row before', async () => {
    const event = {
      id: randomUUID(), type: 'ticket.created', orgId, source: 'test', priority: 'normal', payload: {}, metadata: { timestamp: new Date().toISOString() },
    } as BreezeEvent;
    const mirror = (subscriberId: string, status: 'planned' | 'delivered') => ({
      eventId: event.id, subscriberId, orgId, eventType: event.type, mode: 'shadow' as const, status,
    });
    await sys(() => db.insert(eventDeliveryReceipts).values([mirror(BAD, 'planned'), mirror(GOOD, 'delivered')]));
    await recordFailedDeliveries(event, [{ subscriberId: BAD, error: new Error('handler failed') }, { subscriberId: GOOD, error: new Error('again') }]);
    const rows = new Map((await receipts()).map((row) => [row.subscriberId, row]));
    expect(rows.get(BAD)).toMatchObject({ status: 'failed', attempts: 1, nextAttemptAt: expect.any(Date), event: expect.objectContaining({ id: event.id }) });
    // One that is done stays done.
    expect(rows.get(GOOD)).toMatchObject({ status: 'delivered', nextAttemptAt: null });
  });

  it('an event without a fixed id is not stored', async () => {
    await getEventBus().publish('device.online', orgId, { deviceId: randomUUID() }, 'test');
    expect(bad).toHaveBeenCalledTimes(1);
    expect(await receipts()).toHaveLength(0);
  });

  it('a subscriber with an age limit does not get an old event; the others do', async () => {
    _resetEventSubscriberRegistryForTests();
    registerEventSubscriber({ id: GOOD, eventTypes: '*', handler: (event) => good(event) });
    registerEventSubscriber({ id: 'automation-worker', eventTypes: '*', handler: (event) => bad(event), maxEventAgeMs: 3_600_000 });
    await addOutboxRow('ticket.created', { createdAt: new Date(Date.now() - 2 * 3_600_000) });
    await publishOutboxRows();
    expect(good).toHaveBeenCalledTimes(1);
    expect(bad).not.toHaveBeenCalled();
    expect(await receipts()).toHaveLength(0);
  });
});

describe('the ticket outbox', () => {
  it('keeps the row and waits longer each time when the event could not be handed over', async () => {
    const id = await addOutboxRow();
    const publish = vi.spyOn(getEventBus(), 'publish').mockRejectedValue(new Error('no transport'));
    try {
      await publishOutboxRows();
      let row = await outboxRow(id);
      expect(row).toMatchObject({ publishedAt: null, publishAttempts: 1 });
      expect(waitSeconds(row.nextAttemptAt)).toBeLessThanOrEqual(10);
      await publishOutboxRows(); // not due
      expect(publish).toHaveBeenCalledTimes(1);
      await sys(() => db.update(ticketOutbox).set({ nextAttemptAt: sql`now()` }).where(eq(ticketOutbox.id, id)));
      await publishOutboxRows();
      row = await outboxRow(id);
      expect(row).toMatchObject({ publishedAt: null, publishAttempts: 2 });
      expect(waitSeconds(row.nextAttemptAt)).toBeGreaterThan(45);
      expect(publish.mock.calls[0]![4]).toEqual(publish.mock.calls[1]![4]);
    } finally {
      publish.mockRestore();
    }
  });

  it('gives the rest of a slow pass back, uncounted, before another worker could take it over', async () => {
    const ids = [await addOutboxRow(), await addOutboxRow(), await addOutboxRow()];
    const realNow = Date.now;
    let ahead = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
    good.mockImplementationOnce(async () => { ahead = 160_000; });
    try {
      expect(await publishOutboxRows()).toMatchObject({ published: 1 });
    } finally {
      clock.mockRestore();
    }
    expect((await outboxRow(ids[0]!)).publishedAt).not.toBeNull();
    for (const id of ids.slice(1)) {
      const row = await outboxRow(id);
      expect(row).toMatchObject({ publishedAt: null, publishAttempts: 0 });
      expect(waitSeconds(row.nextAttemptAt)).toBeLessThanOrEqual(10);
    }
  });

  it('holds a row for as long as its publish takes', async () => {
    const id = await addOutboxRow();
    // An error in the handler would only be stored; the checks are made outside.
    let held = 0;
    let secondWorker: Awaited<ReturnType<typeof publishOutboxRows>> | undefined;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      good.mockImplementationOnce(async () => {
        // The claim is about to end, and the handler is not done.
        await sys(() => db.update(ticketOutbox).set({ nextAttemptAt: sql`now() - interval '1 second'` }).where(eq(ticketOutbox.id, id)));
        await vi.advanceTimersByTimeAsync(60_000);
        await new Promise((resolve) => setTimeout(resolve, 300));
        held = waitSeconds((await outboxRow(id)).nextAttemptAt);
        secondWorker = await publishOutboxRows();
      });
      expect(await publishOutboxRows()).toEqual({ published: 1, skipped: 0 });
    } finally {
      vi.useRealTimers();
    }
    expect(held).toBeGreaterThan(250);
    expect(secondWorker).toEqual({ published: 0, skipped: 0 });
    expect(good).toHaveBeenCalledTimes(1);
  });

  it('does not let a second worker take a row that is being published', async () => {
    await addOutboxRow();
    bad.mockResolvedValue(undefined);
    let release!: () => void;
    good.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const first = publishOutboxRows();
    await vi.waitFor(() => expect(good).toHaveBeenCalledTimes(1));
    expect(await publishOutboxRows()).toMatchObject({ published: 0 });
    release();
    expect(await first).toMatchObject({ published: 1 });
    expect(good).toHaveBeenCalledTimes(1);
  });

  it('does not publish a row that is older than a day, nor one that had run out of tries before', async () => {
    const old = await addOutboxRow('ticket.created', { createdAt: new Date(Date.now() - 25 * 3_600_000) });
    const stuck = await addOutboxRow('ticket.created', { publishAttempts: 6 });
    await publishOutboxRows();
    await publishOutboxRows();
    expect(good).not.toHaveBeenCalled();
    expect(await outboxRow(old)).toMatchObject({ publishedAt: null, publishAttempts: 6 });
    expect(await outboxRow(stuck)).toMatchObject({ publishedAt: null, publishAttempts: 6 });
  });
});

describe('an event stored with the rows it announces', () => {
  const staged = (key: string) => ({
    type: 'device.online' as const, orgId, payload: { deviceId: 'd', key }, source: 'test',
    options: { eventId: stableEventId('test', orgId, key) },
  });

  beforeEach(() => bad.mockResolvedValue(undefined));

  it('is published after the commit, once, also when the same data is stored again', async () => {
    let duringTransaction = -1;
    await sys(async () => { await stageEvents([staged('a')]); duringTransaction = good.mock.calls.length; });
    expect(duringTransaction).toBe(0);
    await vi.waitFor(async () => expect((await receipts())[0]).toMatchObject({ subscriberId: '*', status: 'delivered', event: null }));
    expect(good).toHaveBeenCalledTimes(1);
    expect(good.mock.calls[0]![0].id).toBe(stableEventId('test', orgId, 'a'));

    await sys(() => stageEvents([staged('a')]));
    await makeDue();
    await runOwedDeliveries();
    expect(good).toHaveBeenCalledTimes(1);
  });

  it('is gone with a rollback', async () => {
    await expect(sys(async () => { await stageEvents([staged('b')]); throw new Error('rollback'); })).rejects.toThrow('rollback');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await receipts()).toHaveLength(0);
    expect(good).not.toHaveBeenCalled();
  });

  it('is published by the next pass when the process ended first, with its original time', async () => {
    // What the ended process left: the stored row, and nobody publishing it.
    const event = { ...staged('c'), options: { ...staged('c').options, occurredAt: '2027-03-01T10:00:00.000Z' } };
    await sys(() => db.insert(eventDeliveryReceipts).values({
      eventId: event.options.eventId, subscriberId: '*', orgId, eventType: event.type, mode: 'local', status: 'planned',
      event, nextAttemptAt: sql`now()`,
    }));
    expect(await runOwedDeliveries()).toMatchObject({ delivered: 1 });
    expect(good).toHaveBeenCalledTimes(1);
    expect(good.mock.calls[0]![0]).toMatchObject({
      id: event.options.eventId, orgId, metadata: { timestamp: '2027-03-01T10:00:00.000Z' },
    });
    expect(await runOwedDeliveries()).toMatchObject({ delivered: 0 });
  });
});
