/**
 * The scheduled sweep commits each batch on its own.
 *
 * A cleared pending device gets one audit row, written after the commit that
 * cleared it. When the whole sweep ran in one system context, every batch was a
 * savepoint of one transaction: all of a large backlog's audit writes were
 * released together when it committed, and its row locks were held across
 * every batch. This drives the real worker processor and the real sweep over
 * a fake DB context that records what each commit releases.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  /** Pending after-commit tasks of the open top-level context, or null when none is open. */
  open: null as Array<() => unknown> | null,
  /** Per top-level commit: how many after-commit tasks it released. */
  released: [] as number[],
  /** Rows each successive batch's delete returns. */
  batches: [] as Array<Array<{ id: string; deviceId: string; credentials: unknown; consumedAt: Date | null }>>,
  audits: [] as Array<{ resourceId: string }>,
  capturedProcessor: null as null | ((job: unknown) => Promise<unknown>),
}));

vi.mock('bullmq', () => ({
  Queue: class { add = vi.fn(); getRepeatableJobs = vi.fn(async () => []); removeRepeatableByKey = vi.fn(); close = vi.fn(); },
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) {
      state.capturedProcessor = processor;
    }
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));

vi.mock('../db', () => {
  const withSystemDbAccessContext = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (state.open) return fn();
    const pending: Array<() => unknown> = [];
    state.open = pending;
    try {
      const result = await fn();
      state.open = null;
      state.released.push(pending.length);
      for (const task of pending) await task();
      return result;
    } finally {
      state.open = null;
    }
  };
  const withDbTransaction = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!state.open) throw new Error('withDbTransaction must run inside withDbAccessContext / withSystemDbAccessContext');
    return fn();
  };
  const chain = (result: () => unknown) => {
    const node: Record<string, unknown> = {};
    for (const key of ['from', 'where', 'orderBy', 'limit', 'for', 'set']) node[key] = () => node;
    node.returning = async () => result();
    return node;
  };
  return {
    db: {
      select: () => chain(() => []),
      delete: () => chain(() => state.batches.shift() ?? []),
      // Every pending device still carries the minted credentials, so each clearing changes a row.
      update: () => chain(() => [{ id: 'device-cleared', orgId: 'org-1', hostname: 'host' }]),
    },
    hasDbAccessContext: () => state.open !== null,
    withDbTransaction,
    withSystemDbAccessContext,
    runAfterDbContextCommit: (_label: string, work: () => unknown) => {
      if (!state.open) throw new Error('runAfterDbContextCommit outside a context');
      state.open.push(work);
    },
  };
});

vi.mock('../services/auditService', () => ({
  createAuditLogAsync: vi.fn(async (params: { resourceId: string }) => {
    state.audits.push({ resourceId: params.resourceId });
  }),
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));

import { __testOnly, createProvisionCredentialHandleSweepWorker } from './provisionCredentialHandleSweep';

const handle = (n: number) => ({
  id: `handle-${n}`,
  deviceId: `device-${n}`,
  credentials: { auth_token: `token-${n}` },
  consumedAt: null,
});

describe('provision credential handle sweep: one commit per batch', () => {
  beforeEach(() => {
    state.open = null;
    state.released = [];
    state.audits = [];
    state.capturedProcessor = null;
  });

  it('releases each batch\'s audit writes when that batch commits, not all at the end of the run', async () => {
    // A full batch (200), another full batch, then a short one that ends the run.
    state.batches = [
      Array.from({ length: 200 }, (_, i) => handle(i)),
      Array.from({ length: 200 }, (_, i) => handle(200 + i)),
      [handle(400)],
    ];
    createProvisionCredentialHandleSweepWorker();

    const result = await state.capturedProcessor!({ name: __testOnly.JOB_NAME, id: 'j1' });

    expect(result).toMatchObject({ handlesDeleted: 401, deviceCredentialsCleared: 401 });
    expect(state.released).toEqual([200, 200, 1]);
    expect(state.audits).toHaveLength(401);
  });
});
