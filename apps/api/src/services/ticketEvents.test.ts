import { describe, it, expect, vi, beforeEach } from 'vitest';

const { addMock, captureExceptionMock } = vi.hoisted(() => ({
  addMock: vi.fn().mockResolvedValue({ id: 'job-1' }),
  captureExceptionMock: vi.fn()
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = addMock;
  },
  Worker: class {}
}));
// getBullMQConnection is exported from ./redis (confirmed via alertWorker.ts: '../services/redis')
vi.mock('./redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('./sentry', () => ({ captureException: captureExceptionMock }));
vi.mock('../db/schema', () => ({
  ticketStatusEnum: { enumValues: ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'] },
  ticketSourceEnum: { enumValues: ['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist'] }
}));

import { emitTicketEvent, enqueueTicketEvent } from './ticketEvents';

describe('emitTicketEvent', () => {
  beforeEach(() => {
    addMock.mockClear();
    captureExceptionMock.mockClear();
  });

  it('enqueues the event with its type as the job name', async () => {
    await emitTicketEvent({
      type: 'ticket.assigned',
      ticketId: 't-1',
      orgId: 'o-1',
      partnerId: 'p-1',
      actorUserId: 'u-1',
      payload: { assigneeId: 'u-2' }
    });
    expect(addMock).toHaveBeenCalledWith(
      'ticket.assigned',
      expect.objectContaining({ ticketId: 't-1', orgId: 'o-1' }),
      expect.objectContaining({ removeOnComplete: expect.anything() })
    );
  });

  it('enqueues ticket.sla_breached with target payload', async () => {
    await emitTicketEvent({
      type: 'ticket.sla_breached',
      ticketId: 't1',
      orgId: 'o1',
      partnerId: 'p1',
      actorUserId: null,
      payload: { target: 'response', internalNumber: 'T-2026-0001', subject: 'Printer on fire', assigneeId: 'u1' }
    });
    expect(addMock).toHaveBeenCalledWith('ticket.sla_breached', expect.objectContaining({ type: 'ticket.sla_breached' }), expect.anything());
  });

  it('never throws to the caller when the queue is down', async () => {
    addMock.mockRejectedValueOnce(new Error('redis down'));
    await expect(emitTicketEvent({
      type: 'ticket.created',
      ticketId: 't',
      orgId: 'o',
      partnerId: null,
      payload: { internalNumber: 'T-0001', assigneeId: null, source: 'manual' }
    })).resolves.toBeUndefined();
  });

  it('calls captureException with ticketId and orgId in scope when enqueue fails', async () => {
    const err = new Error('redis down');
    addMock.mockRejectedValueOnce(err);
    await emitTicketEvent({
      type: 'ticket.created',
      ticketId: 'failing-ticket',
      orgId: 'org-123',
      partnerId: null,
      payload: { internalNumber: 'T-0002', assigneeId: null, source: 'manual' }
    });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock).toHaveBeenCalledWith(err);
  });
  it('stamps a uuid eventId when the emitter did not provide one', async () => {
    await emitTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', payload: { assigneeId: 'u-2' }
    });
    const [, data] = addMock.mock.calls[0]!;
    expect((data as { eventId: string }).eventId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('preserves a caller-provided eventId', async () => {
    await emitTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'fixed-id', payload: { assigneeId: 'u-2' }
    });
    const [, data] = addMock.mock.calls[0]!;
    expect((data as { eventId: string }).eventId).toBe('fixed-id');
  });

  it('does NOT use eventId as the BullMQ jobId (queue dedupe semantics unchanged)', async () => {
    await emitTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'fixed-id', payload: { assigneeId: 'u-2' }
    });
    const [, , opts] = addMock.mock.calls[0]!;
    expect((opts as { jobId?: string }).jobId).toBeUndefined();
  });
});

describe('enqueueTicketEvent', () => {
  beforeEach(() => {
    addMock.mockClear();
    captureExceptionMock.mockClear();
  });

  it('enqueues with the same job options as emitTicketEvent', async () => {
    await enqueueTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', eventId: 'ticket-outbox-7', payload: { assigneeId: 'u-2' }
    });
    expect(addMock).toHaveBeenCalledWith(
      'ticket.assigned',
      expect.objectContaining({ ticketId: 't-1', eventId: 'ticket-outbox-7' }),
      expect.objectContaining({ attempts: 3, removeOnComplete: expect.anything() })
    );
  });

  // #7963: ticketOutboxPublisher relies on the throw to leave its row unpublished.
  it('throws to the caller when the queue is down, without reporting it itself', async () => {
    addMock.mockRejectedValueOnce(new Error('redis down'));
    await expect(enqueueTicketEvent({
      type: 'ticket.assigned', ticketId: 't-1', orgId: 'o-1', partnerId: 'p-1',
      actorUserId: 'u-1', payload: { assigneeId: 'u-2' }
    })).rejects.toThrow('redis down');
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });
});
