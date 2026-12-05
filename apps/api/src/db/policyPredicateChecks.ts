/**
 * Checks over the real catalog for the tenant policies that call
 * public.breeze_has_org_access, run before any policy is switched to the form
 * that evaluates the caller's tenant context once per statement.
 *
 * roundTripEveryPolicy drives public.breeze_policy_predicates_set over every
 * relation with a policy that depends on either form of the helper and proves
 * each policy comes back byte for byte. Every transaction it opens is rolled
 * back: nothing it does persists (no converted policy, no ledger row, no lock).
 *
 * runtimePolicyEmitters lists the database functions that create such policies
 * at run time, which a one-time conversion of the catalog would not reach.
 *
 * Both need a connection as the owner of the tenant tables (or a superuser):
 * the rewriter and the scanner are owner-only.
 */
import type postgres from 'postgres';

export interface RoundTripFailure {
  table: string;
  policy: string;
  stage: 'per_statement' | 'per_row' | 'compare';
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

const ONE_ARG = 'public.breeze_has_org_access(pg_catalog.uuid)';
const THREE_ARG = 'public.breeze_has_org_access(pg_catalog.uuid,pg_catalog.text,pg_catalog.uuid[])';

// A table another session holds is reported as a failure (SQLSTATE 55P03)
// instead of holding up the sweep.
const LOCK_TIMEOUT = '2s';

const CREATE_POLICY_PATTERN = String.raw`create\s+policy`;
const HELPER_CALL_PATTERN = String.raw`breeze_has_org_access\s*\(`;

// The scanner's message for a one-argument call it cannot rewrite ends with
// the argument after this text.
const ARGUMENT_REFUSAL = 'argument is not a column reference: ';

interface PolicyRow {
  oid: number;
  name: string;
  cmd: string;
  permissive: boolean;
  roles: string;
  qual: string | null;
  with_check: string | null;
}

interface Target { oid: number; name: string }

type Stage = RoundTripFailure['stage'];

/** A request the checker refuses, such as a table name that does not resolve. */
export class PolicyPredicateCheckError extends Error {
  override name = 'PolicyPredicateCheckError';
}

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
 * Runs body in a READ COMMITTED transaction that is always rolled back: the
 * callback handed to sql.begin never returns normally (it ends by throwing a
 * private RollBack, or with body's own error), so postgres.js can only end
 * the transaction with ROLLBACK. Returns body's result.
 */
async function inRolledBackTransaction<T>(
  sql: postgres.Sql,
  body: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  let rollBack: RollBack<T> | undefined;
  try {
    await sql.begin('isolation level read committed', async (tx) => {
      rollBack = new RollBack(await body(tx));
      throw rollBack;
    });
  } catch (err) {
    if (rollBack !== undefined && err === rollBack) return rollBack.value;
    throw err;
  }
  // sql.begin resolved, which only happens after a COMMIT.
  throw new Error('policy predicate check: a transaction committed; it must always roll back');
}

function sqlstateOf(err: unknown): string | null {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function listTargets(sql: postgres.Sql, tables: string[] | undefined): Promise<Target[]> {
  let only: number[] | null = null;
  if (tables !== undefined) {
    only = [];
    for (const name of tables) {
      const [row] = await sql<{ oid: number | null }[]>`SELECT to_regclass(${name})::oid AS oid`;
      if (row?.oid == null) throw new PolicyPredicateCheckError(`no relation named ${JSON.stringify(name)}`);
      only.push(row.oid);
    }
  }
  return sql<Target[]>`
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

function compare(table: string, before: PolicyRow[], after: PolicyRow[]): RoundTripFailure[] {
  const failures: RoundTripFailure[] = [];
  const fail = (policy: string, detail: string) =>
    failures.push({ table, policy, stage: 'compare', sqlstate: null, detail });
  const afterByOid = new Map(after.map((p) => [p.oid, p]));
  for (const b of before) {
    const a = afterByOid.get(b.oid);
    afterByOid.delete(b.oid);
    if (a === undefined) {
      fail(b.name, 'policy is gone after the round trip');
      continue;
    }
    if (a.name !== b.name) fail(b.name, `name changed to ${JSON.stringify(a.name)}`);
    if (a.cmd !== b.cmd) fail(b.name, `command changed from ${b.cmd} to ${a.cmd}`);
    if (a.permissive !== b.permissive) {
      fail(b.name, `kind changed from ${b.permissive ? 'permissive' : 'restrictive'} to ${a.permissive ? 'permissive' : 'restrictive'}`);
    }
    if (a.roles !== b.roles) fail(b.name, `roles changed from ${b.roles} to ${a.roles}`);
    if (a.qual !== b.qual) {
      fail(b.name, `USING changed from ${JSON.stringify(b.qual)} to ${JSON.stringify(a.qual)}`);
    }
    if (a.with_check !== b.with_check) {
      fail(b.name, `WITH CHECK changed from ${JSON.stringify(b.with_check)} to ${JSON.stringify(a.with_check)}`);
    }
  }
  for (const a of afterByOid.values()) fail(a.name, 'policy appeared during the round trip');
  return failures;
}

/**
 * One table, in one rolled-back transaction: bring the table to the
 * one-argument form, record its policies, convert to the statement-context
 * form, convert back, and compare with the record.
 */
async function roundTripTable(sql: postgres.Sql, target: Target): Promise<TableOutcome> {
  const progress: { stage: Stage } = { stage: 'per_row' };
  try {
    return await inRolledBackTransaction(sql, async (tx) => {
      await tx`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`;
      await tx`SELECT pg_catalog.set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`;

      // A later migration converts some tables for real, so start from the
      // one-argument form whatever the table holds now.
      progress.stage = 'per_row';
      await setForm(tx, target.oid, 'per_row');

      progress.stage = 'compare';
      const recorded = await readPolicies(tx, target.oid);
      const policies = (await dependents(tx, target.oid, ONE_ARG)).length;
      const failures: RoundTripFailure[] = [];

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
      failures.push(...compare(target.name, recorded, await readPolicies(tx, target.oid)));

      return {
        policies,
        converted,
        unsupported: recorded.filter((p) => leftOver.has(p.name)),
        failures,
      };
    });
  } catch (err) {
    return {
      policies: 0,
      converted: 0,
      unsupported: [],
      failures: [{ table: target.name, policy: '', stage: progress.stage, sqlstate: sqlstateOf(err), detail: messageOf(err) }],
    };
  }
}

/**
 * The argument the rewriter refused, read from the scanner's own error on the
 * policy's text (the rewriter records the refusal but not the argument). A
 * refusal that is not about an argument gives the scanner's whole message, any
 * other error its SQLSTATE and message, and a text the scanner does not refuse
 * gives ''.
 */
async function refusedArgument(sql: postgres.Sql, policy: PolicyRow): Promise<string> {
  for (const expr of [policy.qual, policy.with_check]) {
    if (expr === null) continue;
    try {
      await sql`SELECT public.breeze_policy_expr_rewrite(${expr}::text, 'per_statement')`;
    } catch (err) {
      const message = messageOf(err);
      const at = message.indexOf(ARGUMENT_REFUSAL);
      if (sqlstateOf(err) !== 'PPU01') return `${sqlstateOf(err) ?? 'error'}: ${message}`;
      return at >= 0 ? message.slice(at + ARGUMENT_REFUSAL.length) : message;
    }
  }
  return '';
}

export async function roundTripEveryPolicy(
  sql: postgres.Sql,
  opts?: { tables?: string[] },
): Promise<RoundTripReport> {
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
  return inRolledBackTransaction(sql, async (tx) => {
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
