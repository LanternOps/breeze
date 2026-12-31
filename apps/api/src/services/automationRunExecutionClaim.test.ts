import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/**
 * `closeUnexecutedConfigPolicyRun`: a run the execute stage is not going to
 * run is closed, including one whose device rows an earlier attempt seeded
 * (`pending`) before it stopped, with no action row yet. Those device rows are
 * closed with the run, in the same transaction, after the run row is locked.
 */

const state = vi.hoisted(() => ({
  calls: [] as Array<{ op: string; table: string; lock?: string; patch?: Record<string, unknown>; where?: unknown }>,
  transactions: 0,
  runClosed: true,
}));

function tableName(table: unknown): string {
  const candidate = table as Record<symbol, unknown> | null;
  if (!candidate) return '';
  for (const symbol of Object.getOwnPropertySymbols(candidate)) {
    if (String(symbol).includes('Name')) return String(candidate[symbol]);
  }
  return '';
}

vi.mock('../db', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: () => ({
            for: async (lock: string) => {
              state.calls.push({ op: 'select', table: tableName(table), lock });
              return [{ id: 'run-1' }];
            },
          }),
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: (where: unknown) => {
          const name = tableName(table);
          state.calls.push({ op: 'update', table: name, patch, where });
          const rows = name === 'automation_runs' ? (state.runClosed ? [{ id: 'run-1' }] : []) : [];
          return Object.assign(Promise.resolve(rows), { returning: async () => rows });
        },
      }),
    }),
  },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: async (fn: () => unknown) => {
    state.transactions += 1;
    return fn();
  },
}));

import { closeUnexecutedConfigPolicyRun } from './automationRunExecutionClaim';

const dialect = new PgDialect();
const INPUT = {
  runId: 'run-1',
  jobId: 'job-1',
  configPolicyAutomationId: 'cpa-1',
  itemKey: null,
  configPolicyId: 'policy-1',
  status: 'cancelled' as const,
  reason: 'Cancelled: disabled',
};

function updatesOf(table: string) {
  return state.calls.filter((call) => call.op === 'update' && call.table === table);
}

beforeEach(() => {
  state.calls.length = 0;
  state.transactions = 0;
  state.runClosed = true;
});

describe('closeUnexecutedConfigPolicyRun', () => {
  it('closes a run whose device rows are all still pending, and closes those rows with it', async () => {
    expect(await closeUnexecutedConfigPolicyRun(INPUT)).toMatchObject({ deviceIds: [] });

    const [runUpdate] = updatesOf('automation_runs');
    const runWhere = dialect.sqlToQuery(runUpdate!.where as SQL).sql;
    // A device row past `pending` (or any action row) still keeps the run open…
    expect(runWhere).toContain('NOT EXISTS (SELECT 1 FROM automation_action_results aar WHERE aar.run_id = "automation_runs"."id")');
    // (one it only left out, for a maintenance window, does not count)
    expect(runWhere).toMatch(/NOT EXISTS \(SELECT 1 FROM automation_run_device_results d WHERE d\.run_id = "automation_runs"\."id" AND \(d\.status <> 'pending' AND NOT \(d\.status = 'skipped' AND d\.error = \$\d+\)\)\)/);

    // …and the pending device rows are closed with the run, in the same transaction, run row locked first.
    const deviceUpdates = updatesOf('automation_run_device_results');
    expect(deviceUpdates).toHaveLength(1);
    expect(deviceUpdates[0]!.patch).toMatchObject({ status: 'cancelled', completedAt: expect.any(Date) });
    const deviceWhere = dialect.sqlToQuery(deviceUpdates[0]!.where as SQL);
    expect(deviceWhere.sql).toContain('"automation_run_device_results"."run_id" = $1');
    expect(deviceWhere.sql).toContain('"automation_run_device_results"."status" = $2');
    expect(deviceWhere.params).toEqual(['run-1', 'pending']);
    expect(state.transactions).toBe(1);
    expect(state.calls.map((call) => [call.op, call.table])).toEqual([
      ['select', 'automation_runs'],
      ['update', 'automation_runs'],
      ['update', 'automation_run_device_results'],
    ]);
    expect(state.calls[0]!.lock).toBe('update');
  });

  it.each([
    ['failed', 'failed'],
    ['completed', 'skipped'],
  ] as const)('a run closed %s closes its pending device rows %s', async (runStatus, deviceStatus) => {
    await closeUnexecutedConfigPolicyRun({ ...INPUT, status: runStatus });
    expect(updatesOf('automation_run_device_results')[0]!.patch).toMatchObject({ status: deviceStatus });
  });

  it('touches no device row when the run is not closed', async () => {
    state.runClosed = false;
    expect(await closeUnexecutedConfigPolicyRun(INPUT)).toBeNull();
    expect(updatesOf('automation_run_device_results')).toEqual([]);
  });
});
