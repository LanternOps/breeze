// Pure half of policy-predicate-check.ts: argument parsing, exit codes and
// output, with the database work passed in.

import { PolicyPredicateCheckError, type RoundTripReport } from '../src/db/policyPredicateChecks';

const USAGE = 'usage: policy-predicate-check.ts --round-trip [--tables a,b]   (connects to $DATABASE_URL)';
const LOG = '[policy-predicate-check]';

export function parseCheckArgs(argv: readonly string[]): { tables: string[] | undefined } {
  let roundTrip = false;
  let tables: string[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--round-trip') {
      roundTrip = true;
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
  return { tables };
}

/**
 * The whole CLI minus the driver. Prints the report as JSON on stdout.
 * 0 every policy round-trips; 1 the report holds a failure or an unsupported
 * call; 2 bad usage, no DATABASE_URL, or the sweep could not run. Never prints
 * the connection string.
 */
export async function runPolicyPredicateCheck(input: {
  argv: readonly string[];
  env: Record<string, string | undefined>;
  roundTrip: (url: string, opts: { tables?: string[] }) => Promise<RoundTripReport>;
  out: { log: (m: string) => void; error: (m: string) => void };
}): Promise<0 | 1 | 2> {
  const { out } = input;
  let tables: string[] | undefined;
  try {
    ({ tables } = parseCheckArgs(input.argv));
  } catch (err) {
    out.error(`${LOG} ${(err as Error).message}`);
    return 2;
  }
  const url = input.env.DATABASE_URL;
  if (!url) {
    out.error(`${LOG} DATABASE_URL is not set`);
    return 2;
  }
  let report: RoundTripReport;
  try {
    report = await input.roundTrip(url, tables === undefined ? {} : { tables });
  } catch (err) {
    if (err instanceof PolicyPredicateCheckError) {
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
  return report.failures.length === 0 && report.unsupported.length === 0 ? 0 : 1;
}
