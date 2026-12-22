import { describe, expect, it, vi } from 'vitest';
import { parseCheckArgs, runPolicyPredicateCheck } from './policy-predicate-check.lib';
import {
  PolicyPredicateCheckError,
  RoundTripCommittedError,
  roundTripEveryPolicy,
  type RoundTripReport,
} from '../src/db/policyPredicateChecks';
import type postgres from 'postgres';

const URL = 'postgresql://user:secret-pw@db.example.invalid:5434/breeze';
const ENV = { POLICY_CHECK_DATABASE_URL: URL };
const RUN = ['--round-trip', '--allow-table-locks'];

const capture = () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: { log: (m: string) => stdout.push(m), error: (m: string) => stderr.push(m) } };
};

const clean: RoundTripReport = { tables: 2, policies: 5, converted: 5, unsupported: [], failures: [] };

describe('parseCheckArgs', () => {
  it('takes --round-trip with an optional comma-separated --tables list and the lock flag', () => {
    expect(parseCheckArgs(['--round-trip'])).toEqual({ tables: undefined, allowTableLocks: false });
    expect(parseCheckArgs([...RUN, '--tables', 'public.a,b'])).toEqual({ tables: ['public.a', 'b'], allowTableLocks: true });
    expect(parseCheckArgs(['--tables=a, b', '--round-trip'])).toEqual({ tables: ['a', 'b'], allowTableLocks: false });
  });

  it('rejects a missing mode, an unknown flag or an empty table list', () => {
    for (const bad of [[], ['--tables', 'a'], ['--round-trip', '--fix'], ['--round-trip', '--tables'], ['--round-trip', '--tables', ',']]) {
      expect(() => parseCheckArgs(bad), JSON.stringify(bad)).toThrow(/usage/);
    }
  });
});

describe('runPolicyPredicateCheck (the exit code an operator acts on)', () => {
  it('prints the report as JSON and exits 0 when every policy round-trips', async () => {
    const c = capture();
    const roundTrip = vi.fn(async () => clean);
    expect(await runPolicyPredicateCheck({ argv: [...RUN, '--tables', 'a,b'], env: ENV, roundTrip, out: c.out })).toBe(0);
    expect(roundTrip).toHaveBeenCalledWith(URL, { tables: ['a', 'b'] });
    expect(JSON.parse(c.stdout.join('\n'))).toEqual(clean);
  });

  it('exits 1 on any failure or unsupported entry, still printing the report', async () => {
    const reports: RoundTripReport[] = [
      { ...clean, failures: [{ table: 'public.a', policy: 'p', stage: 'compare', sqlstate: null, detail: 'USING changed' }] },
      { ...clean, converted: 4, unsupported: [{ table: 'public.a', policy: 'p', argument: 'lower(x)' }] },
    ];
    for (const report of reports) {
      const c = capture();
      expect(await runPolicyPredicateCheck({ argv: RUN, env: ENV, roundTrip: async () => report, out: c.out })).toBe(1);
      expect(JSON.parse(c.stdout.join('\n'))).toEqual(report);
    }
  });

  it('exits 1 when the report covers no table', async () => {
    const empty: RoundTripReport = { tables: 0, policies: 0, converted: 0, unsupported: [], failures: [] };
    const c = capture();
    expect(await runPolicyPredicateCheck({ argv: RUN, env: ENV, roundTrip: async () => empty, out: c.out })).toBe(1);
    expect(JSON.parse(c.stdout.join('\n'))).toEqual(empty);
    expect(c.stderr.join('\n')).toMatch(/no table/);
  });

  it('exits 2 on bad usage, without its own database variable or without the lock flag, and never connects', async () => {
    const roundTrip = vi.fn();
    const cases: Array<[string[], Record<string, string>, RegExp]> = [
      [[], ENV, /usage/],
      [[...RUN, '--x'], ENV, /usage/],
      [RUN, {}, /POLICY_CHECK_DATABASE_URL is not set/],
      // The API's own variable is not read.
      [RUN, { DATABASE_URL: URL }, /POLICY_CHECK_DATABASE_URL is not set/],
      [['--round-trip'], ENV, /--allow-table-locks/],
    ];
    for (const [argv, env, message] of cases) {
      const c = capture();
      expect(await runPolicyPredicateCheck({ argv, env, roundTrip, out: c.out })).toBe(2);
      expect(c.stdout).toEqual([]);
      expect(c.stderr.join('\n')).toMatch(message);
    }
    expect(roundTrip).not.toHaveBeenCalled();
  });

  it('says in its usage text that it locks every tenant table and is not for a database serving traffic', async () => {
    const c = capture();
    await runPolicyPredicateCheck({ argv: [], env: ENV, roundTrip: vi.fn(), out: c.out });
    expect(c.stderr.join('\n')).toMatch(/exclusive lock on every tenant table/);
    expect(c.stderr.join('\n')).toMatch(/not .*a database serving traffic/);
  });

  it('says in its usage text that a 55P03 failure on a freshly restored copy means re-running that table', async () => {
    const c = capture();
    await runPolicyPredicateCheck({ argv: [], env: ENV, roundTrip: vi.fn(), out: c.out });
    const usage = c.stderr.join('\n');
    expect(usage).toMatch(/autovacuum/);
    expect(usage).toMatch(/55P03 .*re-run that table with --tables/s);
  });

  it('exits 1 when a swept table holds no one-argument policy once brought to that form', async () => {
    // The real sweep over a driver whose one table has no policy left in the
    // one-argument form after it was normalised.
    const tx = async (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      if (text.includes('breeze_policy_predicates_set')) return [{ changed: 0 }];
      return [];
    };
    const sql = Object.assign(
      async (strings: TemplateStringsArray) => {
        const text = strings.join('?');
        if (text.includes('to_regprocedure')) return [];
        if (text.includes('FROM pg_catalog.pg_class c')) return [{ oid: 1, name: 'public.a' }];
        throw new Error(`unexpected query: ${text}`);
      },
      { begin: async (_mode: string, cb: (t: unknown) => Promise<unknown>) => cb(tx) },
    ) as unknown as postgres.Sql;
    const c = capture();
    expect(await runPolicyPredicateCheck({
      argv: RUN, env: ENV, roundTrip: () => roundTripEveryPolicy(sql), out: c.out,
    })).toBe(1);
    expect(JSON.parse(c.stdout.join('\n'))).toMatchObject({ tables: 1, policies: 0 });
  });

  it('exits 2 on a driver error and never prints the URL or its password', async () => {
    const driverErr = Object.assign(new Error(`connect ECONNREFUSED ${URL}`), { code: 'ECONNREFUSED' });
    const c = capture();
    expect(await runPolicyPredicateCheck({
      argv: RUN, env: ENV, roundTrip: async () => { throw driverErr; }, out: c.out,
    })).toBe(2);
    expect([...c.stdout, ...c.stderr].join('\n')).not.toMatch(/secret-pw|db\.example\.invalid/);
    expect(c.stderr.join('\n')).toMatch(/ECONNREFUSED/);
  });

  it('exits 2 with the checker message when it refuses the request or a transaction committed', async () => {
    const errors = [
      new PolicyPredicateCheckError('no relation named "nope"'),
      new RoundTripCommittedError('public.a'),
    ];
    for (const err of errors) {
      const c = capture();
      expect(await runPolicyPredicateCheck({
        argv: [...RUN, '--tables', 'nope'], env: ENV, roundTrip: async () => { throw err; }, out: c.out,
      })).toBe(2);
      expect(c.stdout).toEqual([]);
      expect(c.stderr.join('\n')).toContain(err.message);
    }
  });
});
