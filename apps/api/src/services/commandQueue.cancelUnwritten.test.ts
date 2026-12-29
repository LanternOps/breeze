/**
 * `cancelUnwrittenCommand` (#12956 W03b, D6): a claimed one-shot command that
 * was never written goes `sent → cancelled` with a server marker, on the
 * caller's ambient context (it holds a system transaction under the operation
 * lock). A row no longer `sent` (an agent result already arrived) is left
 * alone and reported as `not_sent_state`.
 *
 * The statement is captured and rendered by drizzle's own Postgres dialect;
 * the real Postgres behaviour is in wispOneShotDelivery.integration.test.ts.
 * Reads nothing from disk.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const { captured, returningRows } = vi.hoisted(() => ({
  captured: { set: undefined as Record<string, unknown> | undefined, where: undefined as unknown, table: undefined as unknown },
  returningRows: { rows: [] as Array<{ id: string }> },
}));

vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  return {
    ...actual,
    db: {
      update: vi.fn((table: unknown) => {
        captured.table = table;
        return {
          set: vi.fn((values: Record<string, unknown>) => {
            captured.set = values;
            return {
              where: vi.fn((cond: unknown) => {
                captured.where = cond;
                return { returning: vi.fn(async () => returningRows.rows) };
              }),
            };
          }),
        };
      }),
    },
  };
});

import { cancelUnwrittenCommand, terminalCommandProvenance } from './commandQueue';
import { __runInDbContextForTests } from '../db';
import { deviceCommands } from '../db/schema';

const dialect = new PgDialect();
const render = (fragment: unknown) => dialect.sqlToQuery(fragment as SQL);

beforeEach(() => {
  captured.set = undefined;
  captured.where = undefined;
  captured.table = undefined;
  returningRows.rows = [];
});

describe('cancelUnwrittenCommand', () => {
  it('outside a DB context → throws before any statement (it must join the caller\'s transaction)', async () => {
    await expect(cancelUnwrittenCommand('cmd-1')).rejects.toThrow(/must run inside withDbAccessContext/);
    expect(captured.set).toBeUndefined();
  });

  it('one UPDATE of device_commands, sent → cancelled, fenced on id AND status = sent', async () => {
    returningRows.rows = [{ id: 'cmd-1' }];
    await expect(__runInDbContextForTests(() => cancelUnwrittenCommand('cmd-1', { reason: 'wisp_not_delivered' })))
      .resolves.toBe('cancelled');

    expect(captured.table).toBe(deviceCommands);
    const where = render(captured.where);
    expect(where.sql).toBe('("device_commands"."id" = $1 and "device_commands"."status" = $2)');
    expect(where.params).toEqual(['cmd-1', 'sent']);

    expect(captured.set!.status).toBe('cancelled');
    expect(captured.set!.result).toEqual({
      status: 'cancelled',
      cancelledBy: 'server',
      notWritten: true,
      reason: 'wisp_not_delivered',
      error: 'Command cancelled before delivery (wisp_not_delivered)',
    });
    // Database time, never this process's clock.
    expect(render(captured.set!.completedAt).sql).toBe('clock_timestamp()');
    // The terminal payload erasure every terminal write applies.
    expect(captured.set!.payload).toBeDefined();
  });

  it('a default reason when none is given', async () => {
    returningRows.rows = [{ id: 'cmd-2' }];
    await __runInDbContextForTests(() => cancelUnwrittenCommand('cmd-2'));
    expect(captured.set!.result).toMatchObject({ reason: 'not_written', cancelledBy: 'server', notWritten: true });
  });

  it('no row matched (no longer sent: an agent result arrived, or another writer won) → not_sent_state', async () => {
    returningRows.rows = [];
    await expect(__runInDbContextForTests(() => cancelUnwrittenCommand('cmd-3'))).resolves.toBe('not_sent_state');
  });

  it('the marker reads as a server outcome, never as an agent result', () => {
    expect(terminalCommandProvenance({
      status: 'cancelled',
      result: { status: 'cancelled', cancelledBy: 'server', notWritten: true, reason: 'not_written', error: 'x' },
    })).toBe('server_outcome');
  });
});
