/**
 * Checks over the real catalog for the tenant policies that call
 * public.breeze_has_org_access, run before any policy is switched to the form
 * that evaluates the caller's tenant context once per statement.
 *
 * roundTripEveryPolicy drives public.breeze_policy_predicates_set over every
 * relation with a policy that depends on either form of the helper and proves
 * each policy comes back byte for byte. Every transaction it opens is rolled
 * back: nothing it does persists (no converted policy, no ledger row, no lock).
 * It takes an ACCESS EXCLUSIVE lock on every such table in turn, so it is for
 * a test database or a restored copy, not for a database serving traffic.
 *
 * runtimePolicyEmitters lists the database functions that create such policies
 * at run time, which a one-time conversion of the catalog would not reach.
 *
 * Both need a connection as the owner of the tenant tables (or a superuser):
 * the rewriter and the scanner are owner-only.
 */
import type postgres from 'postgres';
import { comparePolicies, type PolicyRow } from './policyPredicateCompare';

export interface RoundTripFailure {
  table: string;
  policy: string;
  // 'record' is the table's transaction setup and the read of its policies
  // before conversion; 'compare' is the read after the round trip and the
  // comparison (a text mismatch has no SQLSTATE).
  stage: 'per_statement' | 'per_row' | 'record' | 'compare';
  sqlstate: string | null;
  detail: string;
}
export interface UnsupportedCall { table: string; policy: string; argument: string }
export interface RoundTripReport {
  tables: number;
  policies: number;
  converted: number;
  unsupported: UnsupportedCall[];
  failures: RoundTripFailure[];
}

/** A request the checker refuses, such as a table name that does not resolve. */
export class PolicyPredicateCheckError extends Error {
  override name = 'PolicyPredicateCheckError';
}

/**
 * A transaction that must have rolled back ended without an error, so it may
 * have committed. The sweep stops at once.
 */
export class RoundTripCommittedError extends Error {
  override name = 'RoundTripCommittedError';
  constructor(readonly table: string) {
    super(
      `a transaction on ${table} ended without rolling back, so it may already have committed; `
        + `check ${table}. The sweep stopped`,
    );
  }
}

const ONE_ARG = 'public.breeze_has_org_access(pg_catalog.uuid)';
const THREE_ARG = 'public.breeze_has_org_access(pg_catalog.uuid,pg_catalog.text,pg_catalog.uuid[])';

// The database functions the sweep drives.
const REQUIRED_FUNCTIONS = [
  'public.breeze_has_org_access(uuid)',
  'public.breeze_has_org_access(uuid,text,uuid[])',
  'public.breeze_policy_predicates_set(regclass,text)',
  'public.breeze_policy_expr_rewrite(text,text)',
];

// Set in every table's transaction. A table another session holds is
// reported as a failure (SQLSTATE 55P03) instead of holding up the sweep, and
// no statement or idle gap keeps the table's lock for long.
const TRANSACTION_SETTINGS: Array<[string, string]> = [
  ['search_path', 'pg_catalog, pg_temp'],
  ['lock_timeout', '250ms'],
  ['statement_timeout', '5s'],
  ['idle_in_transaction_session_timeout', '10s'],
];

const CREATE_POLICY_PATTERN = String.raw`create\s+policy`;
const HELPER_CALL_PATTERN = String.raw`breeze_has_org_access\s*\(`;

// The scanner's message for a one-argument call it cannot rewrite ends with
// the argument after this text.
const ARGUMENT_REFUSAL = 'argument is not a column reference: ';

// The rewriter names the policy an error concerns as `policy <ident> on`.
const POLICY_IN_MESSAGE = /\bpolicy ("(?:[^"]|"")+"|[^\s"]+) on /;

interface Target { oid: number; name: string }

type Stage = RoundTripFailure['stage'];

interface TableOutcome {
  policies: number;
  converted: number;
  unsupported: PolicyRow[];
  failures: RoundTripFailure[];
}

// Thrown at the end of every transaction body so that postgres.js always
// issues ROLLBACK. It never leaves this module.
class RollBack<T> {
  constructor(readonly value: T) {}
}

/**
 * Runs body in a READ COMMITTED transaction (opened with the given mode) that
 * is always rolled back: the callback handed to sql.begin never returns
 * normally (it ends by throwing a private RollBack, or with body's own error),
 * so postgres.js can only end the transaction with ROLLBACK. Returns body's
 * result. If sql.begin ever resolves, the transaction may have committed:
 * RoundTripCommittedError.
 */
export async function inRolledBackTransaction<T>(
  sql: postgres.Sql,
  label: string,
  body: (tx: postgres.TransactionSql) => Promise<T>,
  mode: 'isolation level read committed' | 'isolation level read committed read only' = 'isolation level read committed',
): Promise<T> {
  let rollBack: RollBack<T> | undefined;
  try {
    await sql.begin(mode, async (tx) => {
      rollBack = new RollBack(await body(tx));
      throw rollBack;
    });
  } catch (err) {
    if (rollBack !== undefined && err === rollBack) return rollBack.value;
    throw err;
  }
  throw new RoundTripCommittedError(label);
}

function isServerError(err: unknown): boolean {
  const e = err as { name?: unknown; code?: unknown };
  return e.name === 'PostgresError' && typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code);
}

/**
 * A server error keeps its SQLSTATE and message. Any other error (a lost
 * connection, a socket error) can carry connection details, so only its class
 * and code are kept.
 */
export function describeError(err: unknown): { sqlstate: string | null; detail: string } {
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (isServerError(err)) return { sqlstate: e.code as string, detail: String(e.message) };
  const name = typeof e.name === 'string' ? e.name : 'Error';
  return { sqlstate: null, detail: typeof e.code === 'string' ? `${name} (${e.code})` : name };
}

function policyInMessage(detail: string): string {
  const match = POLICY_IN_MESSAGE.exec(detail);
  if (!match) return '';
  const ident = match[1]!;
  return ident.startsWith('"') ? ident.slice(1, -1).replaceAll('""', '"') : ident;
}

async function preflight(sql: postgres.Sql): Promise<void> {
  const missing = await sql<{ name: string }[]>`
    SELECT f.name
      FROM pg_catalog.unnest(${REQUIRED_FUNCTIONS}::text[]) WITH ORDINALITY AS f(name, n)
     WHERE pg_catalog.to_regprocedure(f.name) IS NULL
     ORDER BY f.n
  `;
  if (missing.length > 0) {
    throw new PolicyPredicateCheckError(
      `the database lacks ${missing.map((m) => m.name).join(', ')}; apply the migrations first`,
    );
  }
}

async function listTargets(sql: postgres.Sql, tables: string[] | undefined): Promise<Target[]> {
  const requested = new Map<number, string>();
  if (tables !== undefined) {
    for (const name of tables) {
      const [row] = await sql<{ oid: number | null }[]>`SELECT pg_catalog.to_regclass(${name})::oid::int8::float8 AS oid`;
      if (row?.oid == null) throw new PolicyPredicateCheckError(`no relation named ${JSON.stringify(name)}`);
      requested.set(row.oid, name);
    }
  }
  const only = tables === undefined ? null : [...requested.keys()];
  const targets = await sql<Target[]>`
    SELECT c.oid::int8::float8 AS oid, pg_catalog.format('%I.%I', n.nspname, c.relname) AS name
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE (${only}::oid[] IS NULL OR c.oid = ANY (${only}::oid[]))
       AND EXISTS (
         SELECT 1
           FROM pg_catalog.pg_policy p
           JOIN pg_catalog.pg_depend d
             ON d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass AND d.objid = p.oid
          WHERE p.polrelid = c.oid
            AND d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
            AND d.refobjid IN (${ONE_ARG}::pg_catalog.regprocedure, ${THREE_ARG}::pg_catalog.regprocedure))
     ORDER BY 2
  `;
  for (const target of targets) requested.delete(target.oid);
  if (requested.size > 0) {
    throw new PolicyPredicateCheckError(
      `no org-access policy on ${[...requested.values()].map((n) => JSON.stringify(n)).join(', ')}`,
    );
  }
  return targets;
}

// Every policy on the table, with its text read under the pinned search path.
function readPolicies(tx: postgres.TransactionSql, oid: number) {
  return tx<PolicyRow[]>`
    SELECT p.oid::int8::float8 AS oid, p.polname AS name, p.polcmd::text AS cmd,
           p.polpermissive AS permissive, p.polroles::text AS roles,
           pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual,
           pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
      FROM pg_catalog.pg_policy p
     WHERE p.polrelid = ${oid}::oid
     ORDER BY p.polname
  `;
}

// Names of the policies on the table that depend on the given function.
async function dependents(tx: postgres.TransactionSql, oid: number, fn: string): Promise<string[]> {
  const rows = await tx<{ name: string }[]>`
    SELECT p.polname AS name
      FROM pg_catalog.pg_policy p
     WHERE p.polrelid = ${oid}::oid
       AND EXISTS (
         SELECT 1 FROM pg_catalog.pg_depend d
          WHERE d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass AND d.objid = p.oid
            AND d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
            AND d.refobjid = ${fn}::pg_catalog.regprocedure)
     ORDER BY p.polname
  `;
  return rows.map((r) => r.name);
}

async function setForm(tx: postgres.TransactionSql, oid: number, form: 'per_statement' | 'per_row'): Promise<number> {
  const [row] = await tx<{ changed: number }[]>`
    SELECT public.breeze_policy_predicates_set(${oid}::oid::pg_catalog.regclass, ${form}) AS changed
  `;
  return row!.changed;
}

/**
 * One table, in one rolled-back transaction: bring the table to the
 * one-argument form, record its policies, convert to the statement-context
 * form, convert back, and compare with the record.
 */
async function roundTripTable(sql: postgres.Sql, target: Target): Promise<TableOutcome> {
  const progress: { stage: Stage } = { stage: 'record' };
  try {
    return await inRolledBackTransaction(sql, target.name, async (tx) => {
      for (const [setting, value] of TRANSACTION_SETTINGS) {
        await tx`SELECT pg_catalog.set_config(${setting}, ${value}, true)`;
      }

      // A later migration converts some tables for real, so start from the
      // one-argument form whatever the table holds now.
      progress.stage = 'per_row';
      await setForm(tx, target.oid, 'per_row');

      progress.stage = 'record';
      const recorded = await readPolicies(tx, target.oid);
      const policies = (await dependents(tx, target.oid, ONE_ARG)).length;
      const failures: RoundTripFailure[] = [];
      if (policies === 0) {
        failures.push({
          table: target.name, policy: '', stage: 'record', sqlstate: null,
          detail: 'no policy depends on the one-argument helper after the table was brought to that form',
        });
      }

      progress.stage = 'per_statement';
      const converted = await setForm(tx, target.oid, 'per_statement');
      // A policy the rewriter could not convert still depends on the
      // one-argument helper and is left as it was.
      const leftOver = new Set(await dependents(tx, target.oid, ONE_ARG));
      if (converted + leftOver.size !== policies) {
        failures.push({
          table: target.name, policy: '', stage: 'per_statement', sqlstate: null,
          detail: `converted ${converted} and left ${leftOver.size} of ${policies} policies`,
        });
      }

      progress.stage = 'per_row';
      const restored = await setForm(tx, target.oid, 'per_row');
      const stillConverted = await dependents(tx, target.oid, THREE_ARG);
      if (restored !== converted || stillConverted.length > 0) {
        failures.push({
          table: target.name, policy: stillConverted.join(','), stage: 'per_row', sqlstate: null,
          detail: `restored ${restored} of ${converted} converted policies; ${stillConverted.length} still in the statement-context form`,
        });
      }

      progress.stage = 'compare';
      failures.push(...comparePolicies(target.name, recorded, await readPolicies(tx, target.oid)));

      return {
        policies,
        converted,
        unsupported: recorded.filter((p) => leftOver.has(p.name)),
        failures,
      };
    });
  } catch (err) {
    if (err instanceof RoundTripCommittedError) throw err;
    const { sqlstate, detail } = describeError(err);
    return {
      policies: 0,
      converted: 0,
      unsupported: [],
      failures: [{ table: target.name, policy: policyInMessage(detail), stage: progress.stage, sqlstate, detail }],
    };
  }
}

/**
 * The argument the rewriter refused, read from the scanner's own error on the
 * policy's text (the rewriter records the refusal but not the argument). A
 * refusal that is not about an argument gives the scanner's whole message, any
 * other error its SQLSTATE and message (or class and code), and a text the
 * scanner does not refuse gives ''.
 */
async function refusedArgument(sql: postgres.Sql, policy: PolicyRow): Promise<string> {
  for (const expr of [policy.qual, policy.with_check]) {
    if (expr === null) continue;
    try {
      await sql`SELECT public.breeze_policy_expr_rewrite(${expr}::text, 'per_statement')`;
    } catch (err) {
      const { sqlstate, detail } = describeError(err);
      if (sqlstate !== 'PPU01') return sqlstate === null ? detail : `${sqlstate}: ${detail}`;
      const at = detail.indexOf(ARGUMENT_REFUSAL);
      return at >= 0 ? detail.slice(at + ARGUMENT_REFUSAL.length) : detail;
    }
  }
  return '';
}

export async function roundTripEveryPolicy(
  sql: postgres.Sql,
  opts?: { tables?: string[] },
): Promise<RoundTripReport> {
  await preflight(sql);
  const targets = await listTargets(sql, opts?.tables);
  const report: RoundTripReport = { tables: 0, policies: 0, converted: 0, unsupported: [], failures: [] };
  for (const target of targets) {
    const outcome = await roundTripTable(sql, target);
    report.tables += 1;
    report.policies += outcome.policies;
    report.converted += outcome.converted;
    report.failures.push(...outcome.failures);
    for (const policy of outcome.unsupported) {
      report.unsupported.push({ table: target.name, policy: policy.name, argument: await refusedArgument(sql, policy) });
    }
  }
  return report;
}

/**
 * Functions and procedures in schema public whose source holds both a
 * CREATE POLICY statement (any case and spacing) and a call to
 * breeze_has_org_access, as sorted regprocedure text.
 */
export async function runtimePolicyEmitters(sql: postgres.Sql): Promise<string[]> {
  return inRolledBackTransaction(sql, 'the function catalog', async (tx) => {
    // regprocedure text leaves out the schema of whatever is on the path.
    await tx`SELECT pg_catalog.set_config('search_path', 'public', true)`;
    const rows = await tx<{ fn: string }[]>`
      SELECT p.oid::pg_catalog.regprocedure::text AS fn
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.prosrc ~* ${CREATE_POLICY_PATTERN}
         AND p.prosrc ~ ${HELPER_CALL_PATTERN}
       ORDER BY 1
    `;
    return rows.map((r) => r.fn);
  });
}
