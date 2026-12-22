/**
 * Plan-only sweep: every command on every relation in schema public with row
 * security enabled (partitioned parents and partitions included), planned as
 * the application role with EXPLAIN. It shows whether any policy fails to
 * plan, for example with SQLSTATE 42P17 when a policy reads its own table
 * directly or through another table's policy. Run it before and after
 * switching the org-access policies to the form that evaluates the caller's
 * tenant context once per statement, and compare with planSweepRegressions.
 *
 * Each (table, command, context) is planned in its own READ ONLY transaction
 * that is always rolled back, after SET LOCAL ROLE to the application role,
 * with a short lock and statement timeout. It runs EXPLAIN only (never
 * EXPLAIN ANALYZE), so no statement is executed and no row is read or
 * written. A planning error is recorded as a row with its SQLSTATE (42501, no
 * privilege, included); an error while setting up the transaction stops the
 * sweep.
 *
 * Each command is planned under two tenant contexts, set the way a request
 * sets them: one organization (not system scope), and system scope. The
 * organization need not exist: planning reads no row.
 *
 * A command that is not planned is recorded with the unplanned marker and a
 * null SQLSTATE: 'no_updatable_column' for UPDATE on a relation whose columns
 * are all generated (or identity GENERATED ALWAYS, which cannot be set to
 * itself), 'not_a_table' for every command on a relation that is neither a
 * table nor a partitioned table, and 'owner_without_force' for every command
 * on a relation the application role owns (or has the rights of its owner
 * through membership) without FORCE ROW LEVEL SECURITY, where its policies
 * would not apply. unexpectedPlanErrors lists the rows whose error is
 * anything but a missing privilege.
 *
 * Needs a connection that may SET ROLE to the application role (its owner or
 * a superuser). A role that is a superuser or has BYPASSRLS is refused: row
 * security never applies to it. It takes only the locks EXPLAIN takes, each for one short
 * transaction.
 */
import type postgres from 'postgres';
import {
  describeError,
  inRolledBackTransaction,
  PolicyPredicateCheckError,
  RoundTripCommittedError,
} from './policyPredicateChecks';

export type PlanCommand = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
export type PlanContext = 'organization' | 'system';
export type PlanUnplanned = 'no_updatable_column' | 'not_a_table' | 'owner_without_force';

export interface PlanSweepRow {
  table: string;
  command: PlanCommand;
  // The tenant context the statement was planned under.
  context: PlanContext;
  // SQLSTATE of the error planning raised; null when the statement planned,
  // and when nothing was planned (see unplanned).
  sqlstate: string | null;
  // Set when no statement could be formed for this command on this relation.
  unplanned: PlanUnplanned | null;
  // The error's message (or, for a non-server error, its class and code).
  message: string | null;
}

/** A (table, command, context) whose outcome differs between two sweeps. */
export interface PlanSweepRegression {
  table: string;
  command: PlanCommand;
  context: PlanContext;
  // 'planned', a SQLSTATE, 'unplanned: <marker>', or 'absent' when the sweep
  // has no row for it.
  before: string;
  after: string;
}

const COMMANDS: PlanCommand[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
const ALL_CONTEXTS: PlanContext[] = ['organization', 'system'];

/** The organization the organization context grants. */
export const PLAN_SWEEP_ORG_ID = '00000000-0000-4000-8000-000000000001';

// The tenant settings a request transaction sets, per context.
const CONTEXT_SETTINGS: Record<PlanContext, Array<[string, string]>> = {
  organization: [
    ['breeze.scope', 'organization'],
    ['breeze.org_id', PLAN_SWEEP_ORG_ID],
    ['breeze.accessible_org_ids', PLAN_SWEEP_ORG_ID],
    ['breeze.accessible_partner_ids', ''],
    ['breeze.user_id', ''],
    ['breeze.current_partner_id', ''],
    ['breeze.report_history_org_ids', ''],
  ],
  system: [
    ['breeze.scope', 'system'],
    ['breeze.org_id', ''],
    ['breeze.accessible_org_ids', '*'],
    ['breeze.accessible_partner_ids', '*'],
    ['breeze.user_id', ''],
    ['breeze.current_partner_id', ''],
    ['breeze.report_history_org_ids', ''],
  ],
};

// Set in every transaction, so a table another session holds or a plan that
// does not finish is recorded (55P03, 57014) instead of holding up the sweep.
const TRANSACTION_SETTINGS: Array<[string, string]> = [
  ['lock_timeout', '1s'],
  ['statement_timeout', '5s'],
  ['idle_in_transaction_session_timeout', '10s'],
];

// An unquoted lower-case identifier of at most 63 bytes.
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

interface Target {
  oid: number;
  // format('%I.%I'), safe to place in a statement.
  name: string;
  kind: string;
  // quote_ident of the first column UPDATE can set to itself, or null.
  column: string | null;
  // The application role has its owner's rights and row security is not
  // forced, so the role's statements bypass the policies.
  bypassed: boolean;
}

async function listTargets(sql: postgres.Sql, appRole: string, tables: string[] | undefined): Promise<Target[]> {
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
    SELECT c.oid::int8::float8 AS oid,
           pg_catalog.format('%I.%I', n.nspname, c.relname) AS name,
           c.relkind::text AS kind,
           (SELECT pg_catalog.quote_ident(a.attname)
              FROM pg_catalog.pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
               AND a.attgenerated = '' AND a.attidentity <> 'a'
             ORDER BY a.attnum
             LIMIT 1) AS column,
           (pg_catalog.pg_has_role(${appRole}, c.relowner, 'USAGE') AND NOT c.relforcerowsecurity) AS bypassed
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relrowsecurity
       AND (${only}::oid[] IS NULL OR c.oid = ANY (${only}::oid[]))
     ORDER BY 2
  `;
  for (const target of targets) requested.delete(target.oid);
  if (requested.size > 0) {
    throw new PolicyPredicateCheckError(
      `not a relation in schema public with row security: ${[...requested.values()].map((n) => JSON.stringify(n)).join(', ')}`,
    );
  }
  return targets;
}

function statementFor(target: Target, command: PlanCommand): string | PlanUnplanned {
  if (target.kind !== 'r' && target.kind !== 'p') return 'not_a_table';
  if (target.bypassed) return 'owner_without_force';
  switch (command) {
    case 'SELECT':
      return `EXPLAIN (COSTS OFF) SELECT 1 FROM ${target.name}`;
    case 'INSERT':
      return `EXPLAIN (COSTS OFF) INSERT INTO ${target.name} DEFAULT VALUES`;
    case 'UPDATE':
      return target.column === null
        ? 'no_updatable_column'
        : `EXPLAIN (COSTS OFF) UPDATE ${target.name} SET ${target.column} = ${target.column} WHERE false`;
    case 'DELETE':
      return `EXPLAIN (COSTS OFF) DELETE FROM ${target.name} WHERE false`;
  }
}

async function planOne(
  sql: postgres.Sql,
  quotedRole: string,
  target: Target,
  command: PlanCommand,
  context: PlanContext,
): Promise<PlanSweepRow> {
  const row: PlanSweepRow = { table: target.name, command, context, sqlstate: null, unplanned: null, message: null };
  const statement = statementFor(target, command);
  if (statement === 'no_updatable_column' || statement === 'not_a_table' || statement === 'owner_without_force') {
    row.unplanned = statement;
    return row;
  }
  const settings = [...TRANSACTION_SETTINGS, ...CONTEXT_SETTINGS[context]];
  const progress = { planning: false };
  try {
    await inRolledBackTransaction(sql, `${target.name} (${command}, ${context})`, async (tx) => {
      await tx`
        SELECT pg_catalog.set_config(s.name, s.value, true)
          FROM unnest(${settings.map(([n]) => n)}::text[], ${settings.map(([, v]) => v)}::text[]) AS s(name, value)
      `;
      await tx.unsafe(`SET LOCAL ROLE ${quotedRole}`);
      progress.planning = true;
      await tx.unsafe(statement);
    }, 'isolation level read committed read only');
  } catch (err) {
    if (err instanceof RoundTripCommittedError || !progress.planning) throw err;
    const { sqlstate, detail } = describeError(err);
    // A lost connection or another client-side error says nothing about the
    // plan: stop rather than record it.
    if (sqlstate === null) throw err;
    row.sqlstate = sqlstate;
    row.message = detail;
  }
  return row;
}

export async function planOnlySweep(
  sql: postgres.Sql,
  opts: { appRole: string; tables?: string[]; contexts?: PlanContext[] },
): Promise<PlanSweepRow[]> {
  if (!ROLE_NAME.test(opts.appRole)) {
    throw new PolicyPredicateCheckError(`not a plain role name: ${JSON.stringify(opts.appRole)}`);
  }
  const contexts = opts.contexts ?? ALL_CONTEXTS;
  if (contexts.length === 0) throw new PolicyPredicateCheckError('no tenant context to plan under');

  const [role] = await sql<{ exempt: boolean }[]>`
    SELECT r.rolsuper OR r.rolbypassrls AS exempt FROM pg_catalog.pg_roles r WHERE r.rolname = ${opts.appRole}
  `;
  if (role === undefined) throw new PolicyPredicateCheckError(`no role named ${JSON.stringify(opts.appRole)}`);
  if (role.exempt) {
    throw new PolicyPredicateCheckError(`row security does not apply to ${opts.appRole} (superuser or BYPASSRLS)`);
  }
  const quotedRole = `"${opts.appRole}"`;

  const rows: PlanSweepRow[] = [];
  for (const target of await listTargets(sql, opts.appRole, opts.tables)) {
    for (const command of COMMANDS) {
      for (const context of contexts) {
        rows.push(await planOne(sql, quotedRole, target, command, context));
      }
    }
  }
  return rows;
}

/**
 * Rows whose planning raised an error other than 42501 (no privilege, raised
 * only after the policies are applied). Any other error, such as a lock
 * timeout or a parse error, can stop planning before the policies are
 * applied, so the row says nothing about them, even when both sweeps agree.
 */
export function unexpectedPlanErrors(rows: PlanSweepRow[]): PlanSweepRow[] {
  return rows.filter((r) => r.sqlstate !== null && r.sqlstate !== '42501');
}

function outcome(row: PlanSweepRow | undefined): string {
  if (row === undefined) return 'absent';
  if (row.unplanned !== null) return `unplanned: ${row.unplanned}`;
  return row.sqlstate ?? 'planned';
}

/**
 * Every (table, command, context) whose outcome differs between the two
 * sweeps: one that planned before and fails after, any change of SQLSTATE or
 * of the unplanned marker, and a row present in one sweep only. Rows of
 * before come first, in its order, then rows only after has.
 */
export function planSweepRegressions(before: PlanSweepRow[], after: PlanSweepRow[]): PlanSweepRegression[] {
  const key = (r: PlanSweepRow) => `${r.table}\u0000${r.command}\u0000${r.context}`;
  const afterByKey = new Map(after.map((r) => [key(r), r]));
  const beforeKeys = new Set(before.map(key));
  const regressions: PlanSweepRegression[] = [];
  const differ = (b: PlanSweepRow | undefined, a: PlanSweepRow | undefined, r: PlanSweepRow) => {
    const was = outcome(b);
    const now = outcome(a);
    if (was !== now) regressions.push({ table: r.table, command: r.command, context: r.context, before: was, after: now });
  };
  for (const b of before) differ(b, afterByKey.get(key(b)), b);
  for (const a of after) if (!beforeKeys.has(key(a))) differ(undefined, a, a);
  return regressions;
}

export interface RepeatPassesOptions<T> {
  /** What is still to do. */
  left: () => Promise<T[]>;
  /** One pass over what is left; index counts from 0. */
  pass: (left: T[], index: number) => Promise<void>;
  maxPasses: number;
  /** Pause before every pass but the first. */
  pauseMs: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Runs pass over what is left until nothing is left or maxPasses passes have
 * run, and returns the number of passes and what is still left after them.
 * For a conversion pass that skips a table another session holds for a
 * moment.
 */
export async function repeatPasses<T>(options: RepeatPassesOptions<T>): Promise<{ passes: number; left: T[] }> {
  if (!(options.maxPasses >= 1)) throw new PolicyPredicateCheckError('repeatPasses needs at least one pass');
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  let left = await options.left();
  let passes = 0;
  while (left.length > 0 && passes < options.maxPasses) {
    if (passes > 0) await sleep(options.pauseMs);
    await options.pass(left, passes);
    passes += 1;
    left = await options.left();
  }
  return { passes, left };
}
