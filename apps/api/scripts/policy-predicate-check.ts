#!/usr/bin/env tsx
/**
 * Proves that every tenant policy calling public.breeze_has_org_access
 * survives the switch to the form that evaluates the caller's tenant context
 * once per statement, and back, byte for byte. Every transaction is rolled
 * back; nothing persists.
 *
 * It takes an exclusive lock on every tenant table in turn, one short
 * transaction per table. It is for a test database or a restored copy, not
 * for a database serving traffic. It therefore reads its own variable, never
 * the API's DATABASE_URL, and needs an explicit flag:
 *
 *   POLICY_CHECK_DATABASE_URL=postgresql://... npx tsx scripts/policy-predicate-check.ts \
 *     --round-trip --allow-table-locks [--tables a,b]
 *
 * On a freshly restored copy autovacuum can hold a table briefly: a failure
 * entry with SQLSTATE 55P03 for a table means re-run that table (--tables)
 * once it is idle.
 *
 * Connect as the owner of the tenant tables. Prints the report as JSON. Exit
 * codes and output rules: runPolicyPredicateCheck in
 * ./policy-predicate-check.lib.ts.
 */
import postgres from 'postgres';
import { roundTripEveryPolicy } from '../src/db/policyPredicateChecks';
import { runPolicyPredicateCheck } from './policy-predicate-check.lib';

async function roundTrip(url: string, opts: { tables?: string[] }) {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    return await roundTripEveryPolicy(sql, opts);
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

runPolicyPredicateCheck({
  argv: process.argv.slice(2),
  env: process.env,
  roundTrip,
  out: { log: (m) => console.log(m), error: (m) => console.error(m) },
}).then((code) => process.exit(code));
