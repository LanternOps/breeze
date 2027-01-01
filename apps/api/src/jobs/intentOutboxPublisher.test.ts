import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executeMock, updateMock, addMock, pamAddMock, closeMock, linkMock } = vi.hoisted(() => ({
  linkMock: vi.fn(),
  executeMock: vi.fn(),
  updateMock: vi.fn(),
  addMock: vi.fn(),
  pamAddMock: vi.fn(),
  closeMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class {},
  Job: class {},
}));

// Real AsyncLocalStorage-backed context tracking — NOT a bare identity
// pass-through. This is the #1105 regression the new test below exists to
// catch: an identity `withSystemDbAccessContext: fn => fn()` mock would make
// `hasDbAccessContext()` always report false and could never prove the
// enqueue loop runs outside a held DB context. Self-contained inside the
// factory (no outer-scope references) so vi.mock hoisting can't reorder it
// ahead of its dependencies.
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

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/bullmqQueue', () => ({
  createInstrumentedQueue: vi.fn((name: string) => ({
    add: name === 'pam-actuation' ? pamAddMock : addMock,
    close: closeMock,
  })),
}));

vi.mock('../services/callerVerification/incidentLinks', () => ({
  linkCallerIntentTerminal: (...args: unknown[]) => linkMock(...(args as [])),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

import {
  ACTION_INTENT_JOB_ATTEMPTS,
  ACTION_INTENT_JOB_BACKOFF_MS,
  publishOutboxRows,
} from './intentOutboxPublisher';
import { captureException } from '../services/sentry';
import * as dbModule from '../db';

function makeUpdateChain(returningValue: unknown = undefined) {
  const where = vi.fn(() => Promise.resolve(returningValue));
  const set = vi.fn(() => ({ where }));
  return { set, where };
}

describe('intentOutboxPublisher.publishOutboxRows', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    addMock.mockResolvedValue({ id: 'bullmq-job-1' });
    pamAddMock.mockResolvedValue({ id: 'pam-job-1' });
  });

  it('enqueues claimed rows with hyphenated jobId, marks published, and increments attempts', async () => {
    // Call 1: stuck-row alarm scan — nothing stuck.
    executeMock.mockResolvedValueOnce({ rows: [] });
    // Call 2: claim query — one live row, attempts already bumped to 1 by the SQL.
    executeMock.mockResolvedValueOnce({
      rows: [
        {
          id: 1,
          intent_id: 'intent-1',
          event_type: 'intent_created',
          publish_attempts: 1,
        },
      ],
    });

    const chain = makeUpdateChain();
    updateMock.mockReturnValue({ set: chain.set });

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 1, skipped: 0 });
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(addMock).toHaveBeenCalledWith(
      'intent_created',
      { intentId: 'intent-1', eventType: 'intent_created' },
      expect.objectContaining({ jobId: 'intent-intent_created-intent-1' }),
    );
    // jobId has no colons — BullMQ jobId rule.
    const jobId = (addMock.mock.calls[0] as unknown[])[2] as { jobId: string };
    expect(jobId.jobId).not.toContain(':');

    // published_at marked for the enqueued row.
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(chain.set).toHaveBeenCalledTimes(1);
    expect(chain.where).toHaveBeenCalledTimes(1);
  });

  it('skips rows with publish_attempts > 5: logs, captures, does not enqueue', async () => {
    // Call 1: stuck-row alarm scan finds one poisoned row.
    executeMock.mockResolvedValueOnce({
      rows: [
        {
          id: 2,
          intent_id: 'intent-2',
          event_type: 'intent_approved',
          publish_attempts: 6,
        },
      ],
    });
    // Call 2: claim query — nothing else live.
    executeMock.mockResolvedValueOnce({ rows: [] });

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 0, skipped: 1 });
    expect(addMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
    const captured = (captureException as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Error;
    expect(captured.message).toContain('intent-2');
    expect(captured.message).toContain('6 publish attempts');
  });

  it('re-run does not double-enqueue already-published rows', async () => {
    // First run: one row claimed and published.
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({
      rows: [
        {
          id: 3,
          intent_id: 'intent-3',
          event_type: 'intent_created',
          publish_attempts: 1,
        },
      ],
    });
    const chain = makeUpdateChain();
    updateMock.mockReturnValue({ set: chain.set });

    const first = await publishOutboxRows();
    expect(first.published).toBe(1);
    expect(addMock).toHaveBeenCalledTimes(1);

    // Second run: the DB-level `published_at IS NULL` filter now excludes the
    // row, so both queries come back empty.
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({ rows: [] });

    const second = await publishOutboxRows();
    expect(second).toEqual({ published: 0, skipped: 0 });
    // Still only the one call from the first run.
    expect(addMock).toHaveBeenCalledTimes(1);
  });

  it('leaves published_at unset and does not crash when enqueue fails', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({
      rows: [
        {
          id: 4,
          intent_id: 'intent-4',
          event_type: 'intent_created',
          publish_attempts: 2,
        },
      ],
    });
    addMock.mockRejectedValueOnce(new Error('redis unavailable'));

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 0, skipped: 0 });
    expect(updateMock).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  // #1105 regression: publishOutboxRows must release its DB access context
  // before calling queue.add(). Previously the whole function (claim +
  // enqueue + mark-published) ran inside a single caller-provided
  // withSystemDbAccessContext, so this Redis round-trip pinned a pooled
  // Postgres connection idle-in-transaction on every claimed row, every 5s.
  // The `../db` mock above is a REAL AsyncLocalStorage-backed context
  // tracker (not an identity pass-through), so `hasDbAccessContext()` here
  // reflects the actual context boundary `publishOutboxRows` establishes —
  // a mock that stubbed `withSystemDbAccessContext` as `fn => fn()` could
  // never have caught this, because `hasDbAccessContext()` would report
  // false unconditionally regardless of where the enqueue actually ran.
  it('releases the DB access context before enqueueing — #1105', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({
      rows: [
        {
          id: 5,
          intent_id: 'intent-5',
          event_type: 'intent_created',
          publish_attempts: 1,
        },
      ],
    });
    const chain = makeUpdateChain();
    updateMock.mockReturnValue({ set: chain.set });

    let sawContextDuringEnqueue: boolean | undefined;
    addMock.mockImplementation(async () => {
      sawContextDuringEnqueue = dbModule.hasDbAccessContext();
      return { id: 'bullmq-job-5' };
    });

    const result = await publishOutboxRows();

    expect(result).toEqual({ published: 1, skipped: 0 });
    expect(addMock).toHaveBeenCalledTimes(1);
    // The load-bearing assertion: queue.add() ran with NO DB access context
    // held. `false` here (not `undefined`) also proves the callback actually
    // ran and made the check, not just that it was skipped.
    expect(sawContextDuringEnqueue).toBe(false);
    // Sanity: the DB context helper itself is not held after the full pass
    // either — the claim and mark-published contexts both closed cleanly.
    expect(dbModule.hasDbAccessContext()).toBe(false);
  });

  it('routes PAM rows to the dedicated queue outside the DB context', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({
      rows: [{
        id: 6,
        intent_id: null,
        pam_actuation_id: '50000000-0000-4000-8000-000000000001',
        event_type: 'pam.desired_state_changed',
        payload: { generation: 3 },
        publish_attempts: 1,
      }],
    });
    const chain = makeUpdateChain();
    updateMock.mockReturnValue({ set: chain.set });
    let contextDuringAdd: boolean | undefined;
    pamAddMock.mockImplementation(async () => {
      contextDuringAdd = dbModule.hasDbAccessContext();
      return { id: 'pam-job-3' };
    });

    await expect(publishOutboxRows()).resolves.toEqual({ published: 1, skipped: 0 });
    expect(pamAddMock).toHaveBeenCalledWith(
      'pam.desired_state_changed',
      { actuationId: '50000000-0000-4000-8000-000000000001', generation: 3 },
      expect.objectContaining({
        jobId: 'pam-50000000-0000-4000-8000-000000000001-3',
        attempts: ACTION_INTENT_JOB_ATTEMPTS,
        backoff: { type: 'exponential', delay: ACTION_INTENT_JOB_BACKOFF_MS },
      }),
    );
    expect(addMock).not.toHaveBeenCalled();
    expect(contextDuringAdd).toBe(false);
  });

  // #4156 — the action-intents consumer rethrows transient failures
  // (PolicyDecisionTransientError from the intent_created branch, a DB fault
  // before the release claim) expecting BullMQ to redeliver. With BullMQ's
  // default attempts: 1 nothing ever did.
  it('enqueues action-intent jobs with retry attempts and exponential backoff — #4156', async () => {
    executeMock.mockResolvedValueOnce({ rows: [] });
    executeMock.mockResolvedValueOnce({
      rows: [{
        id: 7,
        intent_id: 'intent-7',
        pam_actuation_id: null,
        event_type: 'intent_created',
        payload: {},
        publish_attempts: 1,
      }],
    });
    const chain = makeUpdateChain();
    updateMock.mockReturnValue({ set: chain.set });

    await publishOutboxRows();

    expect(addMock).toHaveBeenCalledTimes(1);
    const opts = (addMock.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
    expect(opts.attempts).toBe(ACTION_INTENT_JOB_ATTEMPTS);
    expect(opts.backoff).toEqual({ type: 'exponential', delay: ACTION_INTENT_JOB_BACKOFF_MS });
    // Retries must actually be retries, not a single delivery.
    expect(ACTION_INTENT_JOB_ATTEMPTS).toBeGreaterThan(1);
  });

  it('keeps the whole retry span well inside the shortest intent window — #4156', () => {
    // BullMQ exponential backoff: retry n (1-based) waits delay * 2^(n-1).
    let spanMs = 0;
    for (let retry = 1; retry < ACTION_INTENT_JOB_ATTEMPTS; retry++) {
      spanMs += ACTION_INTENT_JOB_BACKOFF_MS * 2 ** (retry - 1);
    }
    // The shortest window a retried job must land inside is a supervised chat
    // intent's approval window (floor 5 min, intentService.ts
    // clampChatApprovalWindowMs); the release lease is 10 min
    // (RELEASE_LEASE_MS). A retry that lands after either is a fail-safe
    // no-op, not recovery — so keep the span under 2 minutes.
    expect(spanMs).toBeGreaterThan(0);
    expect(spanMs).toBeLessThanOrEqual(2 * 60 * 1000);
  });

  describe('caller-verification incident linkage (W05)', () => {
    function claim(eventType: string, intentId = 'intent-9') {
      executeMock.mockResolvedValueOnce({ rows: [] });
      executeMock.mockResolvedValueOnce({
        rows: [{ id: 9, intent_id: intentId, event_type: eventType, publish_attempts: 1 }],
      });
      updateMock.mockReturnValue({ set: makeUpdateChain().set });
    }

    it.each([
      'intent_completed',
      'intent_failed',
      'intent_cancelled',
      'intent_expired',
      'intent_rejected',
    ])('links the incident before enqueueing a %s row', async (eventType) => {
      claim(eventType);
      const order: string[] = [];
      linkMock.mockImplementation(async () => { order.push('link'); });
      addMock.mockImplementation(async () => { order.push('add'); return { id: 'j' }; });

      const result = await publishOutboxRows();

      expect(linkMock).toHaveBeenCalledWith('intent-9');
      expect(order).toEqual(['link', 'add']);
      expect(result.published).toBe(1);
    });

    it('still publishes the terminal event (and reports) when the informational link fails', async () => {
      claim('intent_cancelled');
      linkMock.mockRejectedValueOnce(new Error('db down'));

      const result = await publishOutboxRows();

      expect(result).toEqual({ published: 1, skipped: 0 });
      expect(addMock).toHaveBeenCalledTimes(1);
      expect(captureException).toHaveBeenCalled();
    });

    it('does not link non-terminal events', async () => {
      claim('intent_created');

      const result = await publishOutboxRows();

      expect(linkMock).not.toHaveBeenCalled();
      expect(result.published).toBe(1);
    });
  });
});
