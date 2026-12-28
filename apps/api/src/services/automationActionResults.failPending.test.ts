import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/**
 * `failPendingAutomationActions`: closes every still-pending action of a run in
 * one statement, after taking the run row lock (run before action rows), and
 * leaves reconciling (and so publishing) to the caller.
 */

const calls = vi.hoisted(() => [] as Array<{ op: string; table: string; lock?: string; patch?: Record<string, unknown>; where?: unknown }>);

function tableName(table: unknown): string {
  const candidate = table as Record<symbol, unknown> | null;
  if (!candidate) return '';
  for (const symbol of Object.getOwnPropertySymbols(candidate)) {
    if (String(symbol).includes('Name')) return String(candidate[symbol]);
  }
  return '';
}

const context = vi.hoisted(() => ({ scope: 'system' as string | undefined }));

vi.mock('../db', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: () => ({
            for: async (lock: string) => {
              calls.push({ op: 'select', table: tableName(table), lock });
              return [{ id: 'run-1' }];
            },
          }),
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: (where: unknown) => ({
          returning: async () => {
            calls.push({ op: 'update', table: tableName(table), patch, where });
            return [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }];
          },
        }),
      }),
    }),
  },
  getCurrentDbAccessContext: () => ({ scope: context.scope }),
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  withDbTransactionIfHeld: (fn: () => unknown) => fn(),
}));

const publishEventMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('./eventBus', () => ({ publishEvent: publishEventMock }));

import { failPendingAutomationActions, skipLaterAutomationActionsInDispatch } from './automationActionResults';

beforeEach(() => {
  calls.length = 0;
  publishEventMock.mockClear();
  context.scope = 'system';
});

describe('failPendingAutomationActions', () => {
  it('locks the run, then closes every pending action of it in one statement', async () => {
    const closed = await failPendingAutomationActions({ runId: 'run-1', message: 'stopped' });

    expect(closed).toBe(3);
    expect(calls.map((call) => [call.op, call.table, call.lock])).toEqual([
      ['select', 'automation_runs', 'update'],
      ['update', 'automation_action_results', undefined],
    ]);
    const update = calls[1]!;
    expect(update.patch).toMatchObject({
      status: 'failed',
      terminalSource: 'dispatch',
      message: 'stopped',
      completedAt: expect.any(Date),
    });
    const rendered = new PgDialect().sqlToQuery(update.where as SQL);
    expect(rendered.sql).toContain('"automation_action_results"."run_id" = $1');
    expect(rendered.sql).toContain('"automation_action_results"."status" = $2');
    expect(rendered.params).toEqual(['run-1', 'pending']);
    // Reconciling (and publishing the run's outcome) is the caller's single step.
    expect(publishEventMock).not.toHaveBeenCalled();
  });
});

/**
 * #15407 — closes a device's later actions inside the dispatch transaction that
 * recorded its offline skip. It must not take the run row FOR UPDATE: the claim
 * holds it FOR KEY SHARE, and two devices upgrading at once would deadlock.
 */
describe('skipLaterAutomationActionsInDispatch', () => {
  const input = { runId: 'run-1', deviceId: 'device-1', afterActionIndex: 2, message: 'left out' };

  it('skips the pending later actions of that device in one statement, without locking the run or publishing', async () => {
    await skipLaterAutomationActionsInDispatch(input);

    expect(calls.map((call) => [call.op, call.table])).toEqual([['update', 'automation_action_results']]);
    expect(calls[0]!.patch).toMatchObject({
      status: 'skipped', terminalSource: 'dispatch', message: 'left out', completedAt: expect.any(Date),
    });
    const rendered = new PgDialect().sqlToQuery(calls[0]!.where as SQL);
    expect(rendered.sql).toContain('"automation_action_results"."device_id" = $2');
    expect(rendered.sql).toContain('"automation_action_results"."action_index" > $3');
    expect(rendered.params).toEqual(['run-1', 'device-1', 2, 'pending']);
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it('refuses to run outside the dispatch transaction', async () => {
    context.scope = undefined;
    await expect(skipLaterAutomationActionsInDispatch(input)).rejects.toThrow('dispatch transaction');
    expect(calls).toEqual([]);
  });
});
