import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executeMock, updateMock, publishEventMock, closeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  updateMock: vi.fn(),
  publishEventMock: vi.fn(),
  closeMock: vi.fn(),
}));

// The WHERE of a phase 3 write becomes the row id it names, so a test can read
// which rows were marked published and which were released after a failure.
vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  eq: (column: unknown, value: unknown) => ({ [String(column)]: value }),
  isNull: (column: unknown) => ({ [String(column)]: null }),
  and: (...conditions: Array<Record<string, unknown>>) => Object.assign({}, ...conditions),
}));

const workerProcessor = vi.hoisted(() => ({ current: undefined as undefined | ((job: unknown) => Promise<unknown>) }));
vi.mock('bullmq', () => ({
  Queue: class {
    getRepeatableJobs = async () => [];
    add = async () => ({});
    close = async () => undefined;
  },
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) { workerProcessor.current = processor; }
    on = () => this;
    close = async () => undefined;
  },
  Job: class {},
}));

// Real AsyncLocalStorage-backed context tracking — NOT a bare identity
// pass-through. Same #1105 regression pattern as intentOutboxPublisher.test.ts:
// an identity `withSystemDbAccessContext: fn => fn()` mock would make
// `hasDbAccessContext()` always report false and could never prove the
// publish loop runs outside a held DB context.
vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const contextStorage = new AsyncLocalStorage<true>();

  const hasDbAccessContext = (): boolean => contextStorage.getStore() !== undefined;

  const withSystemDbAccessContext = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (contextStorage.getStore()) return fn();
    return contextStorage.run(true, fn);
  };

  const runOutsideDbContext = <T>(fn: () => T): T => contextStorage.exit(fn);

  return {
    ...actual,
    db: {
      ...actual.db,
      execute: (...args: unknown[]) => executeMock(...(args as [])),
      update: (...args: unknown[]) => updateMock(...(args as [])),
    },
    hasDbAccessContext,
    withSystemDbAccessContext,
    runOutsideDbContext,
  };
});

vi.mock('../db/schema/ticketOutbox', () => ({
  ticketOutbox: {
    id: 'id',
    orgId: 'org_id',
    ticketId: 'ticket_id',
    eventType: 'event_type',
    payload: 'payload',
    createdAt: 'created_at',
    publishedAt: 'published_at',
    publishAttempts: 'publish_attempts',
    nextAttemptAt: 'next_attempt_at',
  },
}));

vi.mock('../services/eventOutbox', () => ({
  startOwedDeliveriesPass: vi.fn(),
  finishOwedDeliveriesPass: vi.fn(),
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/eventBus', () => ({
  publishEvent: publishEventMock,
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

const { emitTicketEventMock, enqueueTicketEventMock } = vi.hoisted(() => ({
  emitTicketEventMock: vi.fn(),
  enqueueTicketEventMock: vi.fn(),
}));
vi.mock('../services/ticketEvents', () => ({
  emitTicketEvent: emitTicketEventMock,
  enqueueTicketEvent: enqueueTicketEventMock,
}));

import { initializeTicketOutboxPublisher, publishOutboxRows, requesterReplyNotificationFromOutboxRow, TICKET_OUTBOX_EVENT_BUS_TYPES, ticketOutboxEventIdentity } from './ticketOutboxPublisher';
import { captureException } from '../services/sentry';
import { RedisUnavailableError } from '../services/redisWait';
import { startOwedDeliveriesPass } from '../services/eventOutbox';
import * as dbModule from '../db';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Records the phase 3 writes: ids marked published, and ids released for a later try. */
function makeUpdateChain() {
  const published: number[] = [];
  const released: number[] = [];
  const attempts: unknown[] = [];
  const set = vi.fn((values: Record<string, unknown>) => ({
    where: vi.fn(async (where: Record<string, unknown>) => {
      attempts.push(where.publish_attempts);
      if ('publishedAt' in values) published.push(where.id as number);
      else released.push(where.id as number);
    }),
  }));
  return { set, published, released, attempts };
}
const CREATED_AT = '2027-03-01T08:00:00.000Z';

function claimedRow(overrides: Partial<{
  id: number;
  org_id: string;
  ticket_id: string;
  event_type: string;
  payload: Record<string, unknown> | null;
  publish_attempts: number;
  created_at: string;
  too_old: boolean;
}> = {}) {
  return {
    id: 1,
    org_id: 'org-1',
    ticket_id: 'ticket-1',
    event_type: 'ticket.created',
    payload: {},
    publish_attempts: 1,
    created_at: CREATED_AT,
    too_old: false,
    ...overrides,
  };
}

describe('ticketOutboxPublisher.publishOutboxRows', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    publishEventMock.mockResolvedValue('event-id-1');
    closeMock.mockResolvedValue(undefined);
  });

  it('queues a requester reply once and drains it without publishing to subscribers', async () => {
    const payload = { commentId: 'c', previousTicketId: null, channel: 'assist', liveUserId: 'u' };
    const row = claimedRow({ id: 9, event_type: 'ticket.requester_replied', payload });
    executeMock.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
    const chain = makeUpdateChain();
    updateMock.mockReturnValue(chain);
    expect(await publishOutboxRows()).toEqual({ published: 1, skipped: 0 });
    expect(enqueueTicketEventMock).toHaveBeenCalledTimes(1);
    expect(enqueueTicketEventMock).toHaveBeenCalledWith({
      type: row.event_type, ticketId: 'ticket-1', orgId: 'org-1', actorUserId: null,
      partnerId: null, eventId: 'ticket-outbox-9', payload,
    });
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(Object.keys(TICKET_OUTBOX_EVENT_BUS_TYPES)).not.toContain(row.event_type);
    expect(chain.published).toEqual([9]);
  });

  it('drains invalid channels but retries a failed reply enqueue', async () => {
    const event_type = 'ticket.requester_replied';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = claimedRow({ event_type, payload: { channel: 'console' } });
    const good = claimedRow({ id: 2, event_type, payload: { channel: 'email', commentId: 3 } });
    expect(requesterReplyNotificationFromOutboxRow(claimedRow())).toBeNull();
    expect(requesterReplyNotificationFromOutboxRow(good)?.payload).toEqual({
      channel: 'email', commentId: null, previousTicketId: null, liveUserId: null,
    });
    executeMock.mockResolvedValueOnce([]).mockResolvedValueOnce([bad, good]);
    enqueueTicketEventMock.mockRejectedValueOnce(new Error('queue unavailable'));
    const chain = makeUpdateChain();
    updateMock.mockReturnValue(chain);
    try {
      await publishOutboxRows();
      const message = '[TicketOutboxPublisher] Invalid outbox row 1 (ticket.requester_replied)';
      expect(log).toHaveBeenNthCalledWith(1, message);
      expect(captureException).toHaveBeenNthCalledWith(1, new Error(message));
    } finally {
      log.mockRestore();
    }
    expect(enqueueTicketEventMock).toHaveBeenCalledTimes(1);
    expect(chain.published).toEqual([1]);
    expect(chain.released).toEqual([2]);
  });

  it('publishes a claimed ticket.created row onto the eventBus, id-only payload, marks published', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] }); // stuck scan
    executeMock.mockResolvedValueOnce({ rows: [claimedRow()] }); // claim

    const chain = makeUpdateChain();
    updateMock.mockReturnValue({ set: chain.set });

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 1, skipped: 0 });
    expect(publishEventMock).toHaveBeenCalledTimes(1);
    expect(publishEventMock).toHaveBeenCalledWith(
      'ticket.created',
      'org-1',
      { ticketId: 'ticket-1' },
      'ticket-outbox-publisher',
      ticketOutboxEventIdentity(claimedRow()),
    );

    expect(chain.published).toEqual([1]);
    // Only while this claim still holds the row.
    expect(chain.attempts).toEqual([1]);
  });

  it('forwards row.payload id-only fields (commentId, assigneeId, from/to) alongside ticketId — never subject/description/resolutionNote/content', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({
      rows: [
        claimedRow({ id: 2, event_type: 'ticket.commented', payload: { commentId: 'c-1', isPublic: true } }),
      ],
    });
    updateMock.mockReturnValue({ set: makeUpdateChain().set });

    await publishOutboxRows();

    const [, , payloadArg] = publishEventMock.mock.calls[0] as [string, string, Record<string, unknown>, string];
    expect(payloadArg).toEqual({ ticketId: 'ticket-1', commentId: 'c-1', isPublic: true });
    for (const forbidden of ['subject', 'description', 'resolutionNote', 'content']) {
      expect(payloadArg).not.toHaveProperty(forbidden);
    }
  });

  // Caller verification (#6354): a system comment carrying verificationId is
  // additionally emitted to the ticket-events queue post-commit, with a
  // deterministic eventId; ordinary comments are not.
  it('emits a caller-verification ticket.commented event only for verification-tagged comments', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({
      rows: [
        claimedRow({ id: 8, event_type: 'ticket.commented', payload: { commentId: 'c-8', isPublic: false, verificationId: 'v-8', event: 'rejected', partnerId: 'p-1' } }),
        claimedRow({ id: 9, event_type: 'ticket.commented', payload: { commentId: 'c-9', isPublic: true } }),
      ],
    });
    updateMock.mockReturnValue({ set: makeUpdateChain().set });

    await publishOutboxRows();

    expect(emitTicketEventMock).toHaveBeenCalledTimes(1);
    expect(emitTicketEventMock).toHaveBeenCalledWith({
      type: 'ticket.commented', ticketId: 'ticket-1', orgId: 'org-1', partnerId: 'p-1', eventId: 'caller-v-8-rejected',
      payload: { commentId: 'c-8', isPublic: false, verificationId: 'v-8' },
    });
    expect(publishEventMock).toHaveBeenCalledTimes(2);
  });

  it('status_changed row forwards from/to enum labels only', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({
      rows: [
        claimedRow({ id: 3, event_type: 'ticket.status_changed', payload: { from: 'open', to: 'resolved' } }),
      ],
    });
    updateMock.mockReturnValue({ set: makeUpdateChain().set });

    await publishOutboxRows();

    const [type, , payloadArg] = publishEventMock.mock.calls[0] as [string, string, Record<string, unknown>, string];
    expect(type).toBe('ticket.status_changed');
    expect(payloadArg).toEqual({ ticketId: 'ticket-1', from: 'open', to: 'resolved' });
  });

  it('publishes ticket.updated (field names only) and ticket.assigned (assignee id) onto the bus', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({
      rows: [
        claimedRow({ id: 4, event_type: 'ticket.updated', payload: { changed: ['subject', 'priority'] } }),
        claimedRow({ id: 5, event_type: 'ticket.assigned', payload: { assigneeId: 'u-1' } }),
      ],
    });
    const chain = makeUpdateChain();
    updateMock.mockReturnValue({ set: chain.set });

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 2, skipped: 0 });
    expect(publishEventMock).toHaveBeenCalledTimes(2);
    expect(publishEventMock).toHaveBeenCalledWith(
      'ticket.updated', 'org-1', { ticketId: 'ticket-1', changed: ['subject', 'priority'] }, 'ticket-outbox-publisher', expect.anything(),
    );
    expect(publishEventMock).toHaveBeenCalledWith(
      'ticket.assigned', 'org-1', { ticketId: 'ticket-1', assigneeId: 'u-1' }, 'ticket-outbox-publisher', expect.anything(),
    );
    expect(chain.published).toEqual([4, 5]);
  });

  it('#8972: bridges ticket.merged onto the bus as ticket.merged (ids and numbers only)', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    const payload = { sourceTicketId: 's-1', targetTicketId: 'ticket-1', sourceInternalNumber: 'T-2026-0009', targetInternalNumber: 'T-2026-0002' };
    executeMock.mockResolvedValueOnce({ rows: [claimedRow({ id: 7, event_type: 'ticket.merged', payload })] });
    updateMock.mockReturnValue({ set: makeUpdateChain().set });

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 1, skipped: 0 });
    expect(publishEventMock).toHaveBeenCalledWith('ticket.merged', 'org-1', { ticketId: 'ticket-1', ...payload }, 'ticket-outbox-publisher', expect.anything());
  });

  it('drains the unmapped ticket.restored — marks published WITHOUT calling publishEvent', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({
      rows: [claimedRow({ id: 6, event_type: 'ticket.restored', payload: {} })],
    });
    updateMock.mockReturnValue({ set: makeUpdateChain().set });

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 1, skipped: 0 });
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(enqueueTicketEventMock).not.toHaveBeenCalled();
    // Still drained: the row is marked published even with no bus target.
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  // #7963: the assignee notification is queued from the COMMITTED outbox row,
  // never from inside the assignment transaction.
  describe('ticket.assigned → assignee notification job', () => {
    const assignedPayload = {
      assigneeId: 'u-2', actorUserId: 'u-1', actorPrincipalId: null, partnerId: 'p-1',
    };

    it('queues ticket.assigned with a deterministic eventId and the recorded actor, publishes it, then marks published', async () => {
      executeMock.mockResolvedValueOnce({ rows: [] });
      executeMock.mockResolvedValueOnce({
        rows: [claimedRow({ id: 5, event_type: 'ticket.assigned', payload: assignedPayload })],
      });
      const chain = makeUpdateChain();
      updateMock.mockReturnValue({ set: chain.set });

      const result = await publishOutboxRows();

      expect(result).toEqual({ published: 1, skipped: 0 });
      expect(enqueueTicketEventMock).toHaveBeenCalledTimes(1);
      expect(enqueueTicketEventMock).toHaveBeenCalledWith({
        type: 'ticket.assigned',
        ticketId: 'ticket-1',
        orgId: 'org-1',
        partnerId: 'p-1',
        actorUserId: 'u-1',
        actorPrincipalId: null,
        eventId: 'ticket-outbox-5',
        payload: { assigneeId: 'u-2' },
      });
      // Also bridged onto the eventBus (webhooks, automations), but never
      // through the swallow-errors emitter.
      expect(publishEventMock).toHaveBeenCalledTimes(1);
      expect(publishEventMock).toHaveBeenCalledWith(
        'ticket.assigned', 'org-1', { ticketId: 'ticket-1', ...assignedPayload }, 'ticket-outbox-publisher', expect.anything(),
      );
      expect(enqueueTicketEventMock.mock.invocationCallOrder[0]!)
        .toBeLessThan(publishEventMock.mock.invocationCallOrder[0]!);
      expect(emitTicketEventMock).not.toHaveBeenCalled();
      expect(updateMock).toHaveBeenCalledTimes(1);
    });

    it('queues outside any held DB context (#1105)', async () => {
      executeMock.mockResolvedValueOnce({ rows: [] });
      executeMock.mockResolvedValueOnce({
        rows: [claimedRow({ id: 5, event_type: 'ticket.assigned', payload: assignedPayload })],
      });
      updateMock.mockReturnValue({ set: makeUpdateChain().set });
      let heldDuringEnqueue: boolean | undefined;
      enqueueTicketEventMock.mockImplementationOnce(async () => {
        heldDuringEnqueue = dbModule.hasDbAccessContext();
      });

      await publishOutboxRows();

      expect(heldDuringEnqueue).toBe(false);
    });

    it('leaves the row unpublished when the job cannot be queued, so the next pass retries', async () => {
      executeMock.mockResolvedValueOnce({ rows: [] });
      executeMock.mockResolvedValueOnce({
        rows: [
          claimedRow({ id: 5, event_type: 'ticket.assigned', payload: assignedPayload }),
          claimedRow({ id: 6, event_type: 'ticket.restored', payload: {} }),
        ],
      });
      const chain = makeUpdateChain();
      updateMock.mockReturnValue({ set: chain.set });
      enqueueTicketEventMock.mockRejectedValueOnce(new Error('redis down'));

      const result = await publishOutboxRows();

      expect(result).toEqual({ published: 1, skipped: 0 });
      expect(captureException).toHaveBeenCalledTimes(1);
      // Nothing reached the bus for row 5 either: the queue runs first.
      expect(publishEventMock).not.toHaveBeenCalled();
      // Only row 6 is marked published; row 5 stays NULL for the next pass.
      expect(chain.published).toEqual([6]);
      expect(chain.released).toEqual([5]);
    });

    it('drains without queuing when there is nobody to notify, or for a row written before #7963', async () => {
      executeMock.mockResolvedValueOnce({ rows: [] });
      executeMock.mockResolvedValueOnce({
        rows: [
          // unassign
          claimedRow({ id: 10, event_type: 'ticket.assigned', payload: { ...assignedPayload, assigneeId: null } }),
          // revalidateTicketAssignee's eligibility clear
          claimedRow({ id: 11, event_type: 'ticket.assigned', payload: { assigneeId: null } }),
          // pre-#7963 row: assignTicket already queued its own job
          claimedRow({ id: 12, event_type: 'ticket.assigned', payload: { assigneeId: 'u-2' } }),
        ],
      });
      updateMock.mockReturnValue({ set: makeUpdateChain().set });

      const result = await publishOutboxRows();

      expect(result).toEqual({ published: 3, skipped: 0 });
      expect(enqueueTicketEventMock).not.toHaveBeenCalled();
      // The bus still hears about all three (an unassign is a change too).
      expect(publishEventMock).toHaveBeenCalledTimes(3);
    });

    it('leaves the row unpublished when the bus publish fails after the job was queued', async () => {
      executeMock.mockResolvedValueOnce({ rows: [] });
      executeMock.mockResolvedValueOnce({
        rows: [claimedRow({ id: 5, event_type: 'ticket.assigned', payload: assignedPayload })],
      });
      const chain = makeUpdateChain();
      updateMock.mockReturnValue({ set: chain.set });
      publishEventMock.mockRejectedValueOnce(new Error('redis down'));

      const result = await publishOutboxRows();

      // The next pass queues the job again under the same eventId
      // (ticket-outbox-5), which the worker's dedupe key suppresses.
      expect(enqueueTicketEventMock).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ published: 0, skipped: 0 });
      expect(captureException).toHaveBeenCalledTimes(1);
      expect(chain.published).toEqual([]);
      expect(chain.released).toEqual([5]);
    });
  });

  // A rolled-back create must notify nobody, so ticket.created's job is queued
  // from the COMMITTED row too (#7963's rule, applied to creates).
  describe('ticket.created → assignee notification job', () => {
    const createdPayload = {
      internalNumber: 'T-2026-0042', source: 'api', assigneeId: 'u-2',
      actorUserId: null, actorPrincipalId: 'sp-1', partnerId: 'p-1',
    };

    it('queues ticket.created with a deterministic eventId and the recorded actor, then publishes it', async () => {
      executeMock.mockResolvedValueOnce({ rows: [] });
      executeMock.mockResolvedValueOnce({
        rows: [claimedRow({ id: 7, event_type: 'ticket.created', payload: createdPayload })],
      });
      updateMock.mockReturnValue({ set: makeUpdateChain().set });

      const result = await publishOutboxRows();

      expect(result).toEqual({ published: 1, skipped: 0 });
      expect(enqueueTicketEventMock).toHaveBeenCalledTimes(1);
      expect(enqueueTicketEventMock).toHaveBeenCalledWith({
        type: 'ticket.created',
        ticketId: 'ticket-1',
        orgId: 'org-1',
        partnerId: 'p-1',
        actorUserId: null,
        actorPrincipalId: 'sp-1',
        eventId: 'ticket-outbox-7',
        payload: { internalNumber: 'T-2026-0042', assigneeId: 'u-2', source: 'api' },
      });
      expect(publishEventMock).toHaveBeenCalledWith(
        'ticket.created', 'org-1', { ticketId: 'ticket-1', ...createdPayload }, 'ticket-outbox-publisher', expect.anything(),
      );
      expect(enqueueTicketEventMock.mock.invocationCallOrder[0]!)
        .toBeLessThan(publishEventMock.mock.invocationCallOrder[0]!);
      expect(emitTicketEventMock).not.toHaveBeenCalled();
    });

    it('queues nothing for an unassigned create, or for a row written before the change, but still publishes both', async () => {
      executeMock.mockResolvedValueOnce({ rows: [] });
      executeMock.mockResolvedValueOnce({
        rows: [
          claimedRow({ id: 8, event_type: 'ticket.created', payload: { ...createdPayload, assigneeId: null } }),
          // pre-change rows: createTicket already queued their job itself
          claimedRow({ id: 9, event_type: 'ticket.created', payload: {} }),
          claimedRow({ id: 10, event_type: 'ticket.created', payload: { internalNumber: 'T-1', source: 'manual', assigneeId: 'u-2' } }),
        ],
      });
      updateMock.mockReturnValue({ set: makeUpdateChain().set });

      const result = await publishOutboxRows();

      expect(result).toEqual({ published: 3, skipped: 0 });
      expect(enqueueTicketEventMock).not.toHaveBeenCalled();
      expect(publishEventMock).toHaveBeenCalledTimes(3);
    });
  });

  it('skips rows with publish_attempts > 5: logs, captures, does not publish', async () => {
    executeMock.mockResolvedValueOnce({
      rows: [{ id: 7, ticket_id: 'ticket-7', event_type: 'ticket.created', publish_attempts: 6 }],
    });
    executeMock.mockResolvedValueOnce({ rows: [] });

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 0, skipped: 1 });
    expect(publishEventMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
    const captured = (captureException as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Error;
    expect(captured.message).toContain('ticket-7');
    expect(captured.message).toContain('6 publish attempts');
  });

  it('re-run does not double-publish already-published rows', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({ rows: [claimedRow({ id: 8 })] });
    updateMock.mockReturnValue({ set: makeUpdateChain().set });

    const first = await publishOutboxRows();
    expect(first.published).toBe(1);
    expect(publishEventMock).toHaveBeenCalledTimes(1);

    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({ rows: [] });

    const second = await publishOutboxRows();
    expect(second).toEqual({ published: 0, skipped: 0 });
    expect(publishEventMock).toHaveBeenCalledTimes(1);
  });

  it('leaves published_at unset and does not crash when publishEvent rejects', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({ rows: [claimedRow({ id: 9 })] });
    publishEventMock.mockRejectedValueOnce(new Error('redis unavailable'));
    const chain = makeUpdateChain();
    updateMock.mockReturnValue({ set: chain.set });

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 0, skipped: 0 });
    expect(chain.published).toEqual([]);
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('gives a row the same event id and time every time, and every row its own id', () => {
    const row = claimedRow({ id: 20 });
    expect(ticketOutboxEventIdentity(row)).toEqual(ticketOutboxEventIdentity({ ...row, created_at: '2027-03-01 08:00:00+00' }));
    expect(ticketOutboxEventIdentity(row)).toMatchObject({ occurredAt: CREATED_AT, eventId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/) });
    // The same ticket changes its status twice: two rows, two events.
    const ids = [
      ticketOutboxEventIdentity(row), ticketOutboxEventIdentity({ ...row, id: 21 }),
      // Row ids handed out again after a restore name another event.
      ticketOutboxEventIdentity({ ...row, created_at: '2027-03-01T08:00:00.001Z' }),
    ].map((identity) => identity.eventId);
    expect(new Set(ids).size).toBe(3);
  });

  it('claims batch after batch, and reports a stuck row once', async () => {
    const stuckRow = { id: 70, ticket_id: 'ticket-70', event_type: 'ticket.created', publish_attempts: 6 };
    const rows = Array.from({ length: 26 }, (_, i) => claimedRow({ id: 100 + i }));
    executeMock.mockResolvedValueOnce([stuckRow]).mockResolvedValueOnce(rows.slice(0, 25).reverse()).mockResolvedValueOnce(rows.slice(25));
    const chain = makeUpdateChain();
    updateMock.mockReturnValue({ set: chain.set });
    expect(await publishOutboxRows()).toEqual({ published: 26, skipped: 1 });
    // In the order the rows were written, whatever order the claim returned.
    expect(chain.published).toEqual(rows.map((row) => row.id));
    executeMock.mockResolvedValueOnce([stuckRow]).mockResolvedValueOnce([]);
    expect(await publishOutboxRows()).toEqual({ published: 0, skipped: 1 });
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('stops and gives its rows back, uncounted, while Redis is away', async () => {
    executeMock.mockResolvedValueOnce([]).mockResolvedValueOnce([1, 2, 3].map((id) => claimedRow({ id, publish_attempts: 2 })));
    publishEventMock.mockResolvedValueOnce('ok').mockRejectedValueOnce(new RedisUnavailableError('publishing'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const chain = makeUpdateChain();
    updateMock.mockReturnValue({ set: chain.set });
    expect(await publishOutboxRows()).toEqual({ published: 1, skipped: 0 });
    expect(publishEventMock).toHaveBeenCalledTimes(2);
    expect(chain.published).toEqual([1]);
    expect(chain.released).toEqual([2, 3]);
    expect(chain.set.mock.calls.slice(1).map(([values]) => values.publishAttempts)).toEqual([1, 1]);
    expect(captureException).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // #1105 regression: publishOutboxRows must release its DB access context
  // before calling publishEvent(). See intentOutboxPublisher.test.ts's
  // identical assertion for the full rationale.
  it('releases the DB access context before publishing — #1105', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({ rows: [claimedRow({ id: 10 })] });
    updateMock.mockReturnValue({ set: makeUpdateChain().set });

    let sawContextDuringPublish: boolean | undefined;
    publishEventMock.mockImplementation(async () => {
      sawContextDuringPublish = dbModule.hasDbAccessContext();
      return 'event-id';
    });

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 1, skipped: 0 });
    expect(publishEventMock).toHaveBeenCalledTimes(1);
    expect(sawContextDuringPublish).toBe(false);
    expect(dbModule.hasDbAccessContext()).toBe(false);
  });
});

// #3828 wave-6-3 task 2 plan bullet: "comment payloads id-only asserted by
// test (no subject/description/content field ever on the bus — regression
// test greps the publish sites' payload types)". The runtime tests above
// prove the actual behavior; this is the literal source-level guard the plan
// calls for — the publisher's payload-construction site must never even
// reference these identifiers, so a future edit that starts threading ticket
// free-text through this file fails here before it fails anywhere else.
describe('ticketOutboxPublisher — source-level id-only guard', () => {
  it('never references subject/description/resolutionNote/content in its payload construction', () => {
    const src = fs.readFileSync(path.join(__dirname, 'ticketOutboxPublisher.ts'), 'utf8');
    for (const forbidden of ['.subject', '.description', '.resolutionNote', 'row.content', 'comment.content']) {
      expect(src).not.toContain(forbidden);
    }
  });
});

// #3828 wave-6-3 review follow-up: `ticket_outbox_unpublished_idx` is keyed
// on (published_at, id) — see the migration
// (2026-09-19-ai-agents-ticket-shadow.sql)'s comment on that index, which
// says the claim "orders by id". Both the stuck-scan and the FOR UPDATE SKIP
// LOCKED claim CTE must actually order by `id` (bigserial, monotonic) to
// match that index and to give a stable walk order across repeated polling
// passes — ordering by `created_at` instead (same-millisecond inserts are not
// distinguishable, and it does not match the index at all) is the bug this
// guards against. A literal source grep, not a mocked-`db.execute` call-arg
// assertion, because `scanAndClaimOutboxRows`'s two statements are raw `sql`
// template literals (`db.execute(sql\`...\`)`), not a Drizzle query-builder
// chain — there is no `.where()`/`.orderBy()` call to intercept, only a
// compiled string, and the string IS the source text below.
describe('ticketOutboxPublisher — claim order matches the (published_at, id) index', () => {
  it('orders both the stuck scan and the claim CTE by id, never created_at', () => {
    const src = fs.readFileSync(path.join(__dirname, 'ticketOutboxPublisher.ts'), 'utf8');
    const orderByClauses = [...src.matchAll(/ORDER BY \$\{[^}]+\}/g)].map((m) => m[0]);
    expect(orderByClauses.length).toBe(2);
    for (const clause of orderByClauses) {
      expect(clause).toContain('ticketOutbox.id');
      expect(clause).not.toContain('createdAt');
    }
    expect(src).not.toContain('ORDER BY ${ticketOutbox.createdAt}');
  });
});

describe('ticketOutboxPublisher — the tick', () => {
  it('starts the pass over owed deliveries, also when the ticket outbox itself fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await initializeTicketOutboxPublisher();
    vi.mocked(startOwedDeliveriesPass).mockClear();
    executeMock.mockRejectedValue(new Error('outbox broken'));
    try {
      await expect(workerProcessor.current!({ data: {} })).rejects.toThrow('outbox broken');
    } finally {
      executeMock.mockReset();
      log.mockRestore();
    }
    expect(startOwedDeliveriesPass).toHaveBeenCalledTimes(1);
  });
});
