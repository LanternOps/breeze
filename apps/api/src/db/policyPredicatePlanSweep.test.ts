import { describe, it, expect } from 'vitest';
import type postgres from 'postgres';
import {
  planOnlySweep,
  planSweepRegressions,
  unexpectedPlanErrors,
  type PlanSweepRow,
} from './policyPredicatePlanSweep';
import { PolicyPredicateCheckError } from './policyPredicateChecks';

function row(over: Partial<PlanSweepRow> = {}): PlanSweepRow {
  return {
    table: 'public.t', command: 'SELECT', context: 'organization',
    sqlstate: null, unplanned: null, message: null, ...over,
  };
}

// A client that fails the test if the sweep sends anything to it.
const untouchable = new Proxy(() => {}, {
  apply() { throw new Error('the sweep reached the database'); },
  get() { throw new Error('the sweep reached the database'); },
}) as unknown as postgres.Sql;

describe('planSweepRegressions', () => {
  it('is empty when every row has the same outcome', () => {
    const rows = [row(), row({ command: 'INSERT', sqlstate: '42501', message: 'permission denied' })];
    expect(planSweepRegressions(rows, rows.map((r) => ({ ...r })))).toEqual([]);
  });

  it('reports a row that planned before and fails after', () => {
    expect(planSweepRegressions([row()], [row({ sqlstate: '42P17', message: 'infinite recursion' })])).toEqual([
      { table: 'public.t', command: 'SELECT', context: 'organization', before: 'planned', after: '42P17' },
    ]);
  });

  it('reports a SQLSTATE that changed, in either direction', () => {
    expect(planSweepRegressions(
      [row({ sqlstate: '42501' }), row({ command: 'DELETE', sqlstate: '42501' })],
      [row({ sqlstate: '42P17' }), row({ command: 'DELETE' })],
    )).toEqual([
      { table: 'public.t', command: 'SELECT', context: 'organization', before: '42501', after: '42P17' },
      { table: 'public.t', command: 'DELETE', context: 'organization', before: '42501', after: 'planned' },
    ]);
  });

  it('keeps contexts apart', () => {
    expect(planSweepRegressions(
      [row(), row({ context: 'system' })],
      [row(), row({ context: 'system', sqlstate: '42P17' })],
    )).toEqual([{ table: 'public.t', command: 'SELECT', context: 'system', before: 'planned', after: '42P17' }]);
  });

  it('reports a row present on one side only, and a change of the unplanned marker', () => {
    expect(planSweepRegressions(
      [row(), row({ command: 'UPDATE', unplanned: 'no_updatable_column' })],
      [row({ command: 'UPDATE' }), row({ table: 'public.u' })],
    )).toEqual([
      { table: 'public.t', command: 'SELECT', context: 'organization', before: 'planned', after: 'absent' },
      { table: 'public.t', command: 'UPDATE', context: 'organization', before: 'unplanned: no_updatable_column', after: 'planned' },
      { table: 'public.u', command: 'SELECT', context: 'organization', before: 'absent', after: 'planned' },
    ]);
  });
});

describe('unexpectedPlanErrors', () => {
  it('passes rows that planned, rows without privilege and unplanned rows', () => {
    expect(unexpectedPlanErrors([
      row(),
      row({ command: 'INSERT', sqlstate: '42501', message: 'permission denied' }),
      row({ command: 'UPDATE', unplanned: 'no_updatable_column' }),
    ])).toEqual([]);
  });

  it('lists every other SQLSTATE, whatever the other sweep holds', () => {
    const locked = row({ sqlstate: '55P03', message: 'lock timeout' });
    const recursion = row({ table: 'public.u', context: 'system', sqlstate: '42P17', message: 'infinite recursion' });
    expect(unexpectedPlanErrors([row({ command: 'DELETE', sqlstate: '42501' }), locked, recursion]))
      .toEqual([locked, recursion]);
  });
});

describe('planOnlySweep argument checks', () => {
  it.each(['breeze_app; DROP TABLE x', 'Breeze App', '"breeze_app"', '', '1role', 'a'.repeat(64)])(
    'refuses the role name %j before touching the database',
    async (appRole) => {
      await expect(planOnlySweep(untouchable, { appRole })).rejects.toBeInstanceOf(PolicyPredicateCheckError);
    },
  );

  it('refuses an empty context list before touching the database', async () => {
    await expect(planOnlySweep(untouchable, { appRole: 'breeze_app', contexts: [] }))
      .rejects.toBeInstanceOf(PolicyPredicateCheckError);
  });
});
