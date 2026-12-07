/**
 * #12956 W03b (plan D7 "Two predicates"): `readWispOperationBlocked` — what
 * blocks unattended work is W02's suspension plus unacknowledged
 * policy-authorised attempts that could not be confirmed. The rows on a live
 * database are in __tests__/integration/unattendedEligibility.integration.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

vi.mock('../../db', () => ({
  db: {},
  assertInTransaction: vi.fn(),
  getCurrentDbAccessContext: () => undefined,
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  withDbAccessContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
}));

import { readWispOperationBlocked } from './operationSuspension';
import type { Database } from '../../db';

const ORG = '11111111-1111-4111-8111-111111111111';
const OP = 'manage_services:restart';
const dialect = new PgDialect();

/** An executor that answers the reads in order and keeps their SQL text. */
function executor(answers: unknown[][]): { db: Database; texts: string[] } {
  const texts: string[] = [];
  const queue = [...answers];
  const db = {
    execute: async (statement: SQL) => {
      texts.push(dialect.sqlToQuery(statement).sql.replace(/\s+/g, ' '));
      return queue.shift() ?? [];
    },
  } as unknown as Database;
  return { db, texts };
}

describe('readWispOperationBlocked', () => {
  it('nothing adverse and nothing unconfirmed → not blocked', async () => {
    const { db } = executor([[], [], []]);
    expect(await readWispOperationBlocked(ORG, OP, db)).toEqual({ blocked: false, adverse: [], unconfirmed: [] });
  });

  it('an unacknowledged adverse attempt → blocked', async () => {
    const adverse = { id: 'a1', kind: 'failed', adverse_at: '2026-12-01T10:00:00.000000Z', scope_device_id: 'd1' };
    const { db } = executor([[adverse], [], []]);
    const read = await readWispOperationBlocked(ORG, OP, db);
    expect(read.blocked).toBe(true);
    expect(read.adverse).toEqual([{ intentId: 'a1', kind: 'failed', adverseAt: adverse.adverse_at, deviceId: 'd1' }]);
  });

  it('an unacknowledged policy-authorised attempt that could not be confirmed → blocked', async () => {
    const { db, texts } = executor([[], [], [{ id: 'u1', scope_device_id: 'd2' }]]);
    const read = await readWispOperationBlocked(ORG, OP, db);
    expect(read).toEqual({ blocked: true, adverse: [], unconfirmed: [{ intentId: 'u1', deviceId: 'd2' }] });
    const unconfirmed = texts[2]!;
    for (const predicate of [
      "a.trigger_kind = 'wisp_assessment'",
      "a.decided_via = 'policy'",
      "a.wisp_unattended_reason = 'authorized'",
      "a.wisp_dispatch = 'indeterminate'",
      'a.wisp_ack_at IS NULL',
    ]) {
      expect(unconfirmed).toContain(predicate);
    }
  });

  it('a read fault propagates (never "not blocked")', async () => {
    const db = { execute: async () => { throw new Error('connection lost'); } } as unknown as Database;
    await expect(readWispOperationBlocked(ORG, OP, db)).rejects.toThrow('connection lost');
  });
});
