// Pure half of policy-predicate-check.ts: argument parsing, exit codes and
// output, with the database work passed in.

import {
  PolicyPredicateCheckError,
  RoundTripCommittedError,
  type RoundTripReport,
} from '../src/db/policyPredicateChecks';

const USAGE = [
  'usage: POLICY_CHECK_DATABASE_URL=... policy-predicate-check.ts --round-trip --allow-table-locks [--tables a,b]',
  'The round trip takes an exclusive lock on every tenant table in turn (each table is locked for',
  'its own short transaction, which is always rolled back). Run it against a test database or a',
  'restored copy, not against a database serving traffic: readers of a locked table wait.',
  'On a freshly restored copy autovacuum can hold a table briefly. A failure entry with SQLSTATE',
  '55P03 for a table means its lock was not free; re-run that table with --tables once it is idle.',
].join('\n');
const LOG = '[policy-predicate-check]';

export function parseCheckArgs(argv: readonly string[]): { tables: string[] | undefined; allowTableLocks: boolean } {
  let roundTrip = false;
  let allowTableLocks = false;
  let tables: string[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--round-trip') {
      roundTrip = true;
    } else if (arg === '--allow-table-locks') {
      allowTableLocks = true;
    } else if (arg === '--tables' || arg.startsWith('--tables=')) {
      const value = arg === '--tables' ? argv[++i] : arg.slice('--tables='.length);
      const list = (value ?? '').split(',').map((t) => t.trim()).filter((t) => t !== '');
      if (list.length === 0) throw new Error(USAGE);
      tables = list;
    } else {
      throw new Error(USAGE);
    }
  }
  if (!roundTrip) throw new Error(USAGE);
  return { tables, allowTableLocks };
}

/**
 * The whole CLI minus the driver. Prints the report as JSON on stdout.
 * 0 every policy round-trips; 1 the report holds a failure or an unsupported
 * call, or covers no table; 2 bad usage, no POLICY_CHECK_DATABASE_URL, no
 * --allow-table-locks, a request the checker refuses, a transaction that did
 * not roll back, or the sweep could not run. Never prints the connection
 * string. The API's own DATABASE_URL is never read.
 */
export async function runPolicyPredicateCheck(input: {
  argv: readonly string[];
  env: Record<string, string | undefined>;
  roundTrip: (url: string, opts: { tables?: string[] }) => Promise<RoundTripReport>;
  out: { log: (m: string) => void; error: (m: string) => void };
}): Promise<0 | 1 | 2> {
  const { out } = input;
  let args: ReturnType<typeof parseCheckArgs>;
  try {
    args = parseCheckArgs(input.argv);
  } catch (err) {
    out.error(`${LOG} ${(err as Error).message}`);
    return 2;
  }
  const url = input.env.POLICY_CHECK_DATABASE_URL;
  if (!url) {
    out.error(`${LOG} POLICY_CHECK_DATABASE_URL is not set (the API's DATABASE_URL is not used)\n${USAGE}`);
    return 2;
  }
  if (!args.allowTableLocks) {
    out.error(`${LOG} refusing to run without --allow-table-locks\n${USAGE}`);
    return 2;
  }
  let report: RoundTripReport;
  try {
    report = await input.roundTrip(url, args.tables === undefined ? {} : { tables: args.tables });
  } catch (err) {
    if (err instanceof PolicyPredicateCheckError || err instanceof RoundTripCommittedError) {
      out.error(`${LOG} ${err.message}`);
      return 2;
    }
    // A driver or socket error can embed the connection details, so print its
    // class and code only.
    const e = err as { name?: string; code?: string };
    out.error(`${LOG} the round trip could not run: ${e.name ?? 'Error'}${e.code ? ` (${e.code})` : ''}`);
    return 2;
  }
  out.log(JSON.stringify(report, null, 2));
  if (report.tables === 0) {
    out.error(`${LOG} the report covers no table: no policy depends on public.breeze_has_org_access`);
    return 1;
  }
  return report.failures.length === 0 && report.unsupported.length === 0 ? 0 : 1;
}
