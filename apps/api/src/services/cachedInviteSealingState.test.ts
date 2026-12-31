/**
 * How the invite readers decide whether unsealed invites are still honoured:
 * from the database record, cached briefly, never past the time limit, and
 * refused on a database error. Real Postgres:
 * __tests__/integration/cachedInviteSealing.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const record = vi.hoisted(() => ({
  row: null as { completed: boolean; remainingMs: number } | null,
  selects: 0,
  inserts: 0,
  fail: false,
  /** Task keys inserted so far (the primary key). */
  keys: new Set<string>(),
}));

vi.mock('../db', () => {
  const select = () => {
    const chain: any = {
      from: () => chain,
      where: () => chain,
      limit: async () => {
        record.selects += 1;
        if (record.fail) throw new Error('connection terminated unexpectedly');
        return record.row ? [{ ...record.row }] : [];
      },
    };
    return chain;
  };
  const insert = () => ({
    values: (v: { taskKey: string }) => {
      const conflictDoNothing = async () => {
        record.inserts += 1;
        if (record.fail) throw new Error('connection terminated unexpectedly');
        const isNew = !record.keys.has(v.taskKey);
        record.keys.add(v.taskKey);
        if (!record.row) record.row = { completed: false, remainingMs: 60 * 60 * 1000 };
        return isNew ? [{ taskKey: v.taskKey }] : [];
      };
      return {
        onConflictDoNothing: () => {
          const p: any = conflictDoNothing();
          p.returning = () => p;
          return p;
        },
      };
    },
  });
  return {
    db: { select, insert },
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    runOutsideDbContext: (fn: () => unknown) => fn(),
  };
});

import * as state from './cachedInviteSealingState';
import { __testOnly, UNSEALED_INVITE_ANSWER_CACHE_MS, unsealedInvitesRefused } from './cachedInviteSealingState';

let clock = 1_900_000_000_000;
/** The wall clock, which a host can step; `clock` drives the monotonic clock. */
let wallOffset = 0;

beforeEach(() => {
  record.row = null;
  record.selects = 0;
  record.inserts = 0;
  record.fail = false;
  record.keys = new Set();
  __testOnly.reset();
  wallOffset = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => clock + wallOffset);
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('whether unsealed invites are still honoured', () => {
  it('the first reader records when this version started if no instance has yet, and honours them', async () => {
    expect(await unsealedInvitesRefused()).toBe(false);
    expect(record.inserts).toBe(1);
  });

  it('refuses once completion is recorded, and keeps refusing without asking again', async () => {
    record.row = { completed: true, remainingMs: 0 };
    expect(await unsealedInvitesRefused()).toBe(true);
    const reads = record.selects;
    record.row = { completed: false, remainingMs: 60_000 };
    expect(await unsealedInvitesRefused()).toBe(true);
    expect(record.selects).toBe(reads);
  });

  it('refuses once the time limit has passed, with the step never completing', async () => {
    record.row = { completed: false, remainingMs: 0 };
    expect(await unsealedInvitesRefused()).toBe(true);
  });

  it('refuses on a database error, and does not cache that answer', async () => {
    record.fail = true;
    expect(await unsealedInvitesRefused()).toBe(true);
    record.fail = false;
    record.row = { completed: false, remainingMs: 60_000 };
    expect(await unsealedInvitesRefused()).toBe(false);
  });

  it('the throwing reader reports a database error to its caller instead of answering', async () => {
    const read = (state as Record<string, unknown>).readUnsealedInvitesRefused as () => Promise<boolean>;
    expect(typeof read).toBe('function');
    record.fail = true;
    await expect(read()).rejects.toThrow('connection terminated unexpectedly');
    record.fail = false;
    record.row = { completed: true, remainingMs: 0 };
    expect(await read()).toBe(true);
    expect(await unsealedInvitesRefused()).toBe(true);
  });

  it('keeps a "still honoured" answer only briefly, then asks the database again', async () => {
    record.row = { completed: false, remainingMs: 60 * 60 * 1000 };
    expect(await unsealedInvitesRefused()).toBe(false);
    const reads = record.selects;
    record.row = { completed: true, remainingMs: 0 };
    clock += UNSEALED_INVITE_ANSWER_CACHE_MS - 1;
    expect(await unsealedInvitesRefused()).toBe(false);
    expect(record.selects).toBe(reads);
    clock += 2;
    expect(await unsealedInvitesRefused()).toBe(true);
  });

  it('never keeps a "still honoured" answer past the time limit', async () => {
    record.row = { completed: false, remainingMs: 2_000 };
    expect(await unsealedInvitesRefused()).toBe(false);
    record.row = { completed: false, remainingMs: 0 };
    clock += 2_001;
    expect(await unsealedInvitesRefused()).toBe(true);
  });

  it('a backward step of the wall clock does not keep a "still honoured" answer past the time limit', async () => {
    record.row = { completed: false, remainingMs: 2_000 };
    expect(await unsealedInvitesRefused()).toBe(false);
    record.row = { completed: false, remainingMs: 0 };
    wallOffset = -60 * 60 * 1000;
    clock += 2_001;
    expect(await unsealedInvitesRefused()).toBe(true);
  });
});

describe('reporting that the time limit passed without completion', () => {
  it('only the first claim wins, across boots, and it is kept apart from the start record', async () => {
    const claim = (state as Record<string, unknown>).claimInviteSealingLimitReport as () => Promise<boolean>;
    expect(typeof claim).toBe('function');
    expect(await unsealedInvitesRefused()).toBe(false);
    expect(await claim()).toBe(true);
    expect(await claim()).toBe(false);
  });
});
