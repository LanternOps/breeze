import { describe, it, expect } from 'vitest';
import type postgres from 'postgres';
import {
  planOnlySweep,
  planSweepRegressions,
  repeatPasses,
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

describe('repeatPasses', () => {
  // A fake catalog: each pass converts back the tables it is given, except
  // that the first pass gives up on the tables in `skipFirst`.
  function fakeRestore(start: string[], skipFirst: string[] = [], skipAlways: string[] = []) {
    const left = new Set(start);
    const given: string[][] = [];
    const events: string[] = [];
    return {
      given,
      events,
      left: async () => [...left].sort(),
      pass: async (tables: string[], index: number) => {
        given.push(tables);
        events.push(`pass ${index}`);
        for (const t of tables) {
          if (skipAlways.includes(t) || (index === 0 && skipFirst.includes(t))) continue;
          left.delete(t);
        }
      },
      sleep: async (ms: number) => { events.push(`sleep ${ms}`); },
    };
  }

  it('runs one pass when it finishes everything', async () => {
    const fake = fakeRestore(['a', 'b']);
    const result = await repeatPasses({ ...fake, maxPasses: 5, pauseMs: 1000 });
    expect(result).toEqual({ passes: 1, left: [] });
    expect(fake.events).toEqual(['pass 0']);
  });

  it('runs again, after a pause, over what the first pass skipped', async () => {
    const fake = fakeRestore(['a', 'b', 'c'], ['b']);
    const result = await repeatPasses({ ...fake, maxPasses: 5, pauseMs: 1000 });
    expect(result).toEqual({ passes: 2, left: [] });
    expect(fake.events).toEqual(['pass 0', 'sleep 1000', 'pass 1']);
    expect(fake.given).toEqual([['a', 'b', 'c'], ['b']]);
  });

  it('stops after the last allowed pass and returns what is still left', async () => {
    const fake = fakeRestore(['a', 'b'], [], ['b']);
    const result = await repeatPasses({ ...fake, maxPasses: 5, pauseMs: 1000 });
    expect(result).toEqual({ passes: 5, left: ['b'] });
    expect(fake.events).toEqual([
      'pass 0', 'sleep 1000', 'pass 1', 'sleep 1000', 'pass 2', 'sleep 1000', 'pass 3', 'sleep 1000', 'pass 4',
    ]);
  });

  it('runs no pass when nothing is left to begin with', async () => {
    const fake = fakeRestore([]);
    expect(await repeatPasses({ ...fake, maxPasses: 5, pauseMs: 1000 })).toEqual({ passes: 0, left: [] });
    expect(fake.events).toEqual([]);
  });

  it('refuses fewer than one pass', async () => {
    const fake = fakeRestore(['a']);
    await expect(repeatPasses({ ...fake, maxPasses: 0, pauseMs: 1000 })).rejects.toThrow(/at least one pass/);
    expect(fake.events).toEqual([]);
  });
});
