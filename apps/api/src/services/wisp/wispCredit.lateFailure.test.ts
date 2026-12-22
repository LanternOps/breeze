/**
 * #12956 W03b (plan D7, B24; wave map C10, C12 "Late failure"): the Wisp
 * lane's window also starts after the newest `late_failure` revocation of
 * (org, op), so credit earned at or before it never counts toward a new
 * promotion. The counts on a live database are in
 * __tests__/integration/wispUnconfirmed.integration.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const executed = vi.hoisted(() => ({ texts: [] as string[], params: [] as unknown[][] }));

vi.mock('../../db', () => ({
  db: {
    execute: async (statement: SQL) => {
      const { PgDialect: Dialect } = await import('drizzle-orm/pg-core');
      const query = new Dialect().sqlToQuery(statement);
      executed.texts.push(query.sql.replace(/\s+/g, ' '));
      executed.params.push(query.params);
      // readWispCreditNames, then the lane statement.
      return executed.texts.length === 1 ? [] : [{ lower_bound: '2026-12-01 00:00:00+00', counts: '{}', candidates: '[]' }];
    },
  },
  assertInTransaction: vi.fn(),
  getCurrentDbAccessContext: () => ({ scope: 'system' }),
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  withDbAccessContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
}));

import { AI_AGENT_GRADUATION_MIN_AGE_DAYS } from '@breeze/shared';
import {
  newestWispLateFailureAcceptedAtSql,
  newestWispLateFailureRevokedAtSql,
  readWispLane,
  WISP_LEDGER_CLOCK_MARGIN_HOURS,
  wispPromotionPredatesLateFailureSql,
} from './wispCredit';

const ORG = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const OP = 'manage_services:restart';

describe('the Wisp lane window starts after the newest late-failure revocation', () => {
  it('the cutoff reads the newest late_failure revocation of exactly (org, op)', () => {
    const query = new PgDialect().sqlToQuery(newestWispLateFailureRevokedAtSql(ORG, OP));
    const text = query.sql.replace(/\s+/g, ' ');
    expect(text).toContain('max(p.revoked_at)');
    expect(text).toContain('FROM wisp_operation_promotions p');
    expect(text).toContain("p.revoked_via = 'late_failure'");
    expect(query.params).toEqual([ORG, OP]);
  });

  it('readWispLane bounds the window by GREATEST(window start, newest adverse, newest late failure)', async () => {
    await readWispLane({ orgId: ORG, agentId: AGENT, opKey: OP, counts: (await import('drizzle-orm')).sql`count(*) AS n` });
    const lane = executed.texts[1]!;
    const bound = lane.slice(lane.indexOf('lane_bound AS MATERIALIZED'), lane.indexOf('lane_counts AS MATERIALIZED'));
    expect(bound).toContain('GREATEST(');
    expect(bound).toContain("p.revoked_via = 'late_failure'");
    expect(bound).toContain('max(p.revoked_at)');
    expect(bound, 'and the newest accepted late failure').toContain("dc.completed_at AT TIME ZONE 'UTC'");
  });

  it('the accepted-failure cutoff reads unconfirmed policy attempts of exactly (org, op) with an accepted device failure', () => {
    const query = new PgDialect().sqlToQuery(newestWispLateFailureAcceptedAtSql(ORG, OP));
    const text = query.sql.replace(/\s+/g, ' ');
    expect(text).toContain('JOIN device_commands dc ON dc.id = a.wisp_command_id');
    expect(text).toContain("a.wisp_dispatch = 'indeterminate'");
    expect(text).toContain("a.decided_via = 'policy'");
    expect(text).toContain("dc.result->>'status' = 'failed'");
    expect(query.params).toEqual([ORG, OP]);
  });

  // A promotion granted after an accepted failure needs its earliest credited
  // success, inside the window that failure starts, to be the minimum age old.
  // The clock margin a promotion is allowed before the failure must stay far
  // below that, or the same failure seen again could end a later promotion.
  it('the clock margin of "granted before the failure" stays below the lane\'s minimum age', () => {
    expect(WISP_LEDGER_CLOCK_MARGIN_HOURS).toBeLessThan(AI_AGENT_GRADUATION_MIN_AGE_DAYS * 24);
    const text = new PgDialect().sqlToQuery(wispPromotionPredatesLateFailureSql()).sql;
    expect(text).toContain('p.promoted_at <');
    expect(text).toContain('make_interval(hours =>');
  });
});
