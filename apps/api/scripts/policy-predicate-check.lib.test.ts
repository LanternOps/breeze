import { describe, expect, it, vi } from 'vitest';
import { parseCheckArgs, runPolicyPredicateCheck } from './policy-predicate-check.lib';
import { PolicyPredicateCheckError, type RoundTripReport } from '../src/db/policyPredicateChecks';

const URL = 'postgresql://user:secret-pw@db.example.invalid:5434/breeze';

const capture = () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: { log: (m: string) => stdout.push(m), error: (m: string) => stderr.push(m) } };
};

const clean: RoundTripReport = { tables: 2, policies: 5, converted: 5, unsupported: [], failures: [] };

describe('parseCheckArgs', () => {
  it('takes --round-trip with an optional comma-separated --tables list', () => {
    expect(parseCheckArgs(['--round-trip'])).toEqual({ tables: undefined });
    expect(parseCheckArgs(['--round-trip', '--tables', 'public.a,b'])).toEqual({ tables: ['public.a', 'b'] });
    expect(parseCheckArgs(['--tables=a, b', '--round-trip'])).toEqual({ tables: ['a', 'b'] });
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
    expect(await runPolicyPredicateCheck({ argv: ['--round-trip', '--tables', 'a,b'], env: { DATABASE_URL: URL }, roundTrip, out: c.out })).toBe(0);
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
      expect(await runPolicyPredicateCheck({ argv: ['--round-trip'], env: { DATABASE_URL: URL }, roundTrip: async () => report, out: c.out })).toBe(1);
      expect(JSON.parse(c.stdout.join('\n'))).toEqual(report);
    }
  });

  it('exits 2 on bad usage or a missing DATABASE_URL, without connecting', async () => {
    const roundTrip = vi.fn();
    const cases: Array<[string[], Record<string, string>]> = [[[], { DATABASE_URL: URL }], [['--round-trip', '--x'], { DATABASE_URL: URL }], [['--round-trip'], {}]];
    for (const [argv, env] of cases) {
      const c = capture();
      expect(await runPolicyPredicateCheck({ argv, env, roundTrip, out: c.out })).toBe(2);
      expect(c.stdout).toEqual([]);
    }
    expect(roundTrip).not.toHaveBeenCalled();
  });

  it('exits 2 on a driver error and never prints the URL or its password', async () => {
    const driverErr = Object.assign(new Error(`connect ECONNREFUSED ${URL}`), { code: 'ECONNREFUSED' });
    const c = capture();
    expect(await runPolicyPredicateCheck({
      argv: ['--round-trip'], env: { DATABASE_URL: URL }, roundTrip: async () => { throw driverErr; }, out: c.out,
    })).toBe(2);
    expect([...c.stdout, ...c.stderr].join('\n')).not.toMatch(/secret-pw|db\.example\.invalid/);
    expect(c.stderr.join('\n')).toMatch(/ECONNREFUSED/);
  });

  it('exits 2 and names the table when the checker refuses the table list', async () => {
    const c = capture();
    expect(await runPolicyPredicateCheck({
      argv: ['--round-trip', '--tables', 'nope'], env: { DATABASE_URL: URL },
      roundTrip: async () => { throw new PolicyPredicateCheckError('no relation named "nope"'); }, out: c.out,
    })).toBe(2);
    expect(c.stdout).toEqual([]);
    expect(c.stderr.join('\n')).toMatch(/no relation named "nope"/);
  });
});
