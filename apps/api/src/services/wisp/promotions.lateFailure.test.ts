/**
 * #12956 W03b (plan D7, B24; wave map C12 "Late failure"):
 * `revokeWispPromotionForLateFailure` — the shape of the write and its
 * refusals. The rows on a live database are in
 * __tests__/integration/wispUnconfirmed.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const scope = vi.hoisted(() => ({ current: 'system' as string | undefined }));

vi.mock('../../db', () => ({
  db: {},
  assertInTransaction: vi.fn(),
  getCurrentDbAccessContext: () => (scope.current ? { scope: scope.current } : undefined),
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  withDbAccessContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
}));

import { revokeWispPromotionForLateFailure, WISP_LATE_FAILURE_REVOKE_REASON } from './promotions';

const ORG = '11111111-1111-4111-8111-111111111111';
const INTENT = '22222222-2222-4222-8222-222222222222';
const PROMOTION = '33333333-3333-4333-8333-333333333333';
const OP = 'manage_services:restart';
const dialect = new PgDialect();

interface Recorded { text: string; params: unknown[] }

/** An executor that answers the statements in order, keeps their SQL, and records audit inserts. */
function executor(answers: unknown[][]) {
  const statements: Recorded[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const queue = [...answers];
  const exec = {
    execute: async (statement: SQL) => {
      const query = dialect.sqlToQuery(statement);
      statements.push({ text: query.sql.replace(/\s+/g, ' '), params: query.params });
      return queue.shift() ?? [];
    },
    select: vi.fn(),
    insert: vi.fn(() => ({ values: async (row: Record<string, unknown>) => { audits.push(row); } })),
  };
  return { exec: exec as never, statements, audits };
}

const LOCK_HELD = [{ held: true }];
const QUALIFIES = [{ unconfirmed: true }];

beforeEach(() => {
  scope.current = 'system';
});

describe('revokeWispPromotionForLateFailure', () => {
  it('the reason is D7\'s sentence', () => {
    expect(WISP_LATE_FAILURE_REVOKE_REASON).toBe('A restart Wisp could not confirm later turned out to have failed.');
  });

  it('revokes the org\'s unrevoked promotion of the operation as late_failure, no person, and audits it as the system', async () => {
    const { exec, statements, audits } = executor([LOCK_HELD, QUALIFIES, [{ id: PROMOTION }]]);
    expect(await revokeWispPromotionForLateFailure({ orgId: ORG, opKey: OP, intentId: INTENT }, exec))
      .toEqual({ revoked: true, promotionId: PROMOTION });

    const update = statements[2]!;
    expect(update.text).toContain('UPDATE wisp_operation_promotions');
    // The SET clause itself.
    expect(update.text).toContain(
      "SET revoked_at = clock_timestamp(), revoked_via = 'late_failure', revoked_by_user_id = NULL, revoked_reason = $",
    );
    expect(update.text).toContain('revoked_at IS NULL');
    expect(update.params).toEqual(expect.arrayContaining([ORG, OP, WISP_LATE_FAILURE_REVOKE_REASON, INTENT]));
    // Only the attempt's accepted device failure, and only a promotion that was
    // in force when that failure was accepted (each failure is processed once).
    expect(update.text).toContain('JOIN device_commands dc ON dc.id = a.wisp_command_id');
    expect(update.text).toContain("dc.result->>'status' = 'failed'");
    expect(update.text).toContain("p.promoted_at < GREATEST( dc.completed_at AT TIME ZONE 'UTC'");

    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      orgId: ORG,
      actorType: 'system',
      action: 'ai_agent.wisp_promotion.revoke_late_failure',
      resourceType: 'wisp_operation_promotion',
      resourceId: PROMOTION,
      result: 'success',
      initiatedBy: 'automation',
      details: { promotionId: PROMOTION, opKey: OP, intentId: INTENT, revokedVia: 'late_failure' },
    });
  });

  it('nothing to revoke → { revoked: false }, no audit', async () => {
    const { exec, audits } = executor([LOCK_HELD, QUALIFIES, []]);
    expect(await revokeWispPromotionForLateFailure({ orgId: ORG, opKey: OP, intentId: INTENT }, exec))
      .toEqual({ revoked: false, promotionId: null });
    expect(audits).toEqual([]);
  });

  it('checks the caller holds this operation\'s lock (the exact key) and refuses before any write when not', async () => {
    const { exec, statements, audits } = executor([[{ held: false }]]);
    await expect(revokeWispPromotionForLateFailure({ orgId: ORG, opKey: OP, intentId: INTENT }, exec))
      .rejects.toThrow(/operation lock/);
    expect(statements).toHaveLength(1);
    expect(statements[0]!.text).toContain('pg_locks');
    expect(statements[0]!.params).toContain(`wisp-operation:${ORG}:${OP}`);
    expect(audits).toEqual([]);
  });

  it('refuses an attempt that is not a policy-authorised attempt that could not be confirmed', async () => {
    const { exec, statements } = executor([LOCK_HELD, [{ unconfirmed: false }]]);
    await expect(revokeWispPromotionForLateFailure({ orgId: ORG, opKey: OP, intentId: INTENT }, exec))
      .rejects.toThrow(/could not confirm/);
    expect(statements).toHaveLength(2);
    expect(statements[1]!.text).toContain("a.decided_via = 'policy'");
    expect(statements[1]!.text).toContain("a.wisp_dispatch = 'indeterminate'");
  });

  it('an unknown attempt is refused the same way', async () => {
    const { exec } = executor([LOCK_HELD, []]);
    await expect(revokeWispPromotionForLateFailure({ orgId: ORG, opKey: OP, intentId: INTENT }, exec))
      .rejects.toThrow(/could not confirm/);
  });

  it('refuses outside system scope, before any read', async () => {
    scope.current = 'organization';
    const { exec, statements } = executor([]);
    await expect(revokeWispPromotionForLateFailure({ orgId: ORG, opKey: OP, intentId: INTENT }, exec))
      .rejects.toThrow(/system/);
    expect(statements).toEqual([]);
  });
});
