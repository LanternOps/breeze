/**
 * #12956 W03b (plan D7, B22; wave map C7 "Suspension (derived)"): an attempt
 * Wisp could not confirm is listed and acknowledged with kind `unconfirmed`,
 * at its terminal time. The rows on a live database are in
 * __tests__/integration/wispUnconfirmed.integration.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

vi.mock('../../db', () => ({
  db: {},
  assertInTransaction: vi.fn(),
  getCurrentDbAccessContext: () => ({ scope: 'organization' }),
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  withDbAccessContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
}));

import { acknowledgeWispAttempts, pageWispSuspensions } from './operationSuspension';
import type { Database } from '../../db';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '99999999-9999-4999-8999-999999999999';
const ID = '44444444-4444-4444-8444-444444444444';
const OP = 'manage_services:restart';
const AT = '2026-12-01T10:00:00.123456Z';
const dialect = new PgDialect();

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

/** The row the acknowledgement locks: a keyed Wisp row of the operation, kind and time as computed now. */
function lockedRow(kind: string | null, adverseAt = AT, acknowledged = false) {
  return {
    id: ID, org_id: ORG, trigger_kind: 'wisp_assessment', wisp_op_key: OP, action_name: 'manage_services',
    args: null, kind, adverse_at: adverseAt, acknowledged,
  };
}

const input = (kind: 'failed' | 'did_not_hold' | 'unconfirmed', adverseAt = AT) => ({
  orgId: ORG, opKey: OP, attempts: [{ intentId: ID, kind, adverseAt }], userId: USER, reason: 'Checked by hand',
});

describe('acknowledgeWispAttempts: kind unconfirmed', () => {
  it('an attempt shown as unconfirmed that is unconfirmed now, at the same time → acknowledged', async () => {
    // The operation lock, the row lock, the row read, the stamp, then the two suspension reads.
    const { db, texts } = executor([[], [], [lockedRow('unconfirmed')], [{ id: ID }], [], []]);
    const ok = await acknowledgeWispAttempts(input('unconfirmed'), db);
    expect(texts[1]).toMatch(/^ SELECT a\.id FROM action_intents a WHERE a\.id IN \(.*\) ORDER BY a\.id FOR UPDATE$/);
    expect(ok).toEqual({ acknowledged: [ID], alreadyAcknowledged: [], stillSuspended: false });
  });

  it('the row read computes the kind adverse first, then unconfirmed', async () => {
    const { db, texts } = executor([[], [], [lockedRow('unconfirmed')], [{ id: ID }], [], []]);
    expect(await acknowledgeWispAttempts(input('unconfirmed'), db)).toEqual({
      acknowledged: [ID], alreadyAcknowledged: [], stillSuspended: false,
    });
    // The kind is computed in the row read, adverse first, then unconfirmed.
    const read = texts[2]!;
    expect(read).toContain("THEN 'unconfirmed'");
    expect(read).toContain("a.decided_via = 'policy'");
    expect(read).toContain("a.wisp_unattended_reason = 'authorized'");
    expect(read).toContain("a.wisp_dispatch = 'indeterminate'");
    expect(read.indexOf("THEN 'failed'")).toBeLessThan(read.indexOf("THEN 'unconfirmed'"));
    expect(texts[3]).toContain('UPDATE action_intents');
  });

  it('shown as unconfirmed, but it has since become adverse → not_as_shown, nothing written', async () => {
    const { db, texts } = executor([[], [], [lockedRow('failed')]]);
    expect(await acknowledgeWispAttempts(input('unconfirmed'), db)).toEqual({ refused: 'not_as_shown' });
    expect(texts.some((t) => t.startsWith('UPDATE'))).toBe(false);
  });

  it('shown as unconfirmed, but it is neither adverse nor unconfirmed (a person-approved attempt) → not_as_shown', async () => {
    const { db, texts } = executor([[], [], [lockedRow(null)]]);
    expect(await acknowledgeWispAttempts(input('unconfirmed'), db)).toEqual({ refused: 'not_as_shown' });
    expect(texts.some((t) => t.startsWith('UPDATE'))).toBe(false);
  });

  it('an unconfirmed attempt shown as failed → not_as_shown', async () => {
    const { db } = executor([[], [], [lockedRow('unconfirmed')]]);
    expect(await acknowledgeWispAttempts(input('failed'), db)).toEqual({ refused: 'not_as_shown' });
  });

  it('shown at another time → not_as_shown', async () => {
    const { db } = executor([[], [], [lockedRow('unconfirmed')]]);
    expect(await acknowledgeWispAttempts(input('unconfirmed', '2026-12-01T10:00:00.123457Z'), db)).toEqual({ refused: 'not_as_shown' });
  });
});

describe('pageWispSuspensions lists unacknowledged unconfirmed attempts beside the adverse ones', () => {
  it('kind and time come from the one shown-kind and shown-time expressions', async () => {
    const row = { id: ID, kind: 'unconfirmed', adverse_at: AT, scope_device_id: null, wisp_op_key: OP, action_name: 'manage_services', args: null };
    const { db, texts } = executor([[row]]);
    const page = await pageWispSuspensions(ORG, null, db);
    expect(page.items).toEqual([{ intentId: ID, opKey: OP, kind: 'unconfirmed', adverseAt: AT, deviceId: null }]);
    const text = texts[0]!;
    expect(text).toContain("THEN 'unconfirmed'");
    expect(text).toContain("a.wisp_dispatch = 'indeterminate'");
    expect(text).toContain('a.wisp_ack_at IS NULL');
  });
});
