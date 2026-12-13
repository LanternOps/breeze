/**
 * Shared by the integration tests of when an org-access policy reads the
 * caller's tenant context: setting the context the way a request does,
 * transactions that always roll back, switching a table's policy form, and
 * reading which form each table's policies use.
 */
import { expect } from 'vitest';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { ONE_ARG, THREE_ARG } from './policyPredicateCatalog';

export const APP_ROLE = 'breeze_app';

export type Form = 'per_row' | 'per_statement';
export const FORMS: Form[] = ['per_row', 'per_statement'];
export type Row = Record<string, unknown>;

// The seven settings applyAccessContextGucs in apps/api/src/db/index.ts
// writes, in one statement, transaction-local.
export interface Gucs {
  scope: string;
  orgId: string;
  accessibleOrgIds: string;
  accessiblePartnerIds: string;
  userId: string;
  currentPartnerId: string;
  reportHistoryOrgIds: string;
}

export const NO_USER = { userId: '', reportHistoryOrgIds: '' };

export async function applyContext(tx: TransactionSql, g: Gucs): Promise<void> {
  await tx`select set_config('breeze.scope', ${g.scope}, true), set_config('breeze.org_id', ${g.orgId}, true), set_config('breeze.accessible_org_ids', ${g.accessibleOrgIds}, true), set_config('breeze.accessible_partner_ids', ${g.accessiblePartnerIds}, true), set_config('breeze.user_id', ${g.userId}, true), set_config('breeze.current_partner_id', ${g.currentPartnerId}, true), set_config('breeze.report_history_org_ids', ${g.reportHistoryOrgIds}, true)`;
}

const ROLLED_BACK = new Error('rolled back');

/** Runs fn in a READ COMMITTED transaction that always rolls back. */
export async function rolledBack<T>(client: Sql, fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
  let result: { value: T } | undefined;
  try {
    await client.begin('isolation level read committed', async (tx) => {
      result = { value: await fn(tx) };
      throw ROLLED_BACK;
    });
  } catch (err) {
    if (err !== ROLLED_BACK) throw err;
  }
  if (!result) throw new Error('the transaction produced no result');
  return result.value;
}

export const ids = (rows: readonly Row[]): string[] => rows.map((r) => String(r.id));

export async function setForm(tx: TransactionSql, table: string, form: Form): Promise<number> {
  const [row] = await tx<{ n: number }[]>`SELECT public.breeze_policy_predicates_set(${table}::regclass, ${form}) AS n`;
  return row!.n;
}

export interface Dependents { one: Record<string, number>; three: Record<string, number> }

/** Policies on each of `tables` that depend on each helper form. */
export async function dependents(client: Sql | TransactionSql, tables: string[]): Promise<Dependents> {
  const count = async (fn: string) => {
    const rows = await client<{ tbl: string; n: number }[]>`
      SELECT format('%I.%I', n.nspname, c.relname) AS tbl, count(DISTINCT p.oid)::int AS n
        FROM pg_catalog.pg_policy p
        JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
       WHERE d.refclassid = 'pg_catalog.pg_proc'::regclass AND d.refobjid = ${fn}::regprocedure
         AND c.oid = ANY (${tables}::regclass[])
       GROUP BY 1
    `;
    return Object.fromEntries(rows.map((r) => [r.tbl, r.n]));
  };
  return { one: await count(ONE_ARG), three: await count(THREE_ARG) };
}

export const formDependents = (form: Form, policies: Record<string, number>): Dependents =>
  form === 'per_statement' ? { one: {}, three: policies } : { one: policies, three: {} };

/**
 * Inside tx: brings every table to the form and checks the result. Each table
 * goes to per_row first, because a table may already be in either form (the
 * start-up pass converts some tables before any test runs). For per_statement,
 * `policies` is also the number the second call must change.
 */
export async function setTablesForm(tx: TransactionSql, policies: Record<string, number>, form: Form): Promise<void> {
  await tx`SELECT set_config('lock_timeout', '10s', true), set_config('statement_timeout', '60s', true)`;
  for (const table of Object.keys(policies)) await setForm(tx, table, 'per_row');
  const changed: Record<string, number> = {};
  for (const table of Object.keys(policies)) changed[table] = await setForm(tx, table, form);
  if (form === 'per_statement') expect(changed).toEqual(policies);
  expect(await dependents(tx, Object.keys(policies))).toEqual(formDependents(form, policies));
}

export async function deleteLedgerRows(owner: Sql, tableNames: string[]): Promise<void> {
  await owner.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    await tx`
      DELETE FROM public.breeze_policy_predicate_ledger
       WHERE table_schema = 'public' AND table_name = ANY (${tableNames}::text[])
    `;
  });
}

/**
 * The owner bypasses row security (so its reads are complete), breeze_app
 * does not, and breeze_app owns none of `tables` (so their policies apply).
 */
export async function expectRoles(owner: Sql, tables: string[]): Promise<void> {
  const [ownerRole] = await owner<{ bypasses: boolean }[]>`
    SELECT (rolsuper OR rolbypassrls) AS bypasses FROM pg_catalog.pg_roles WHERE rolname = current_user
  `;
  expect(ownerRole!.bypasses).toBe(true);
  const [app] = await owner<{ super: boolean; bypass: boolean }[]>`
    SELECT rolsuper AS super, rolbypassrls AS bypass FROM pg_catalog.pg_roles WHERE rolname = ${APP_ROLE}
  `;
  expect(app).toEqual({ super: false, bypass: false });
  const owned = await owner<{ tbl: string }[]>`
    SELECT c.relname AS tbl FROM pg_catalog.pg_class c
     WHERE c.oid = ANY (${tables}::regclass[])
       AND pg_catalog.pg_has_role(${APP_ROLE}::name, c.relowner, 'USAGE')
  `;
  expect(owned).toEqual([]);
}

/** Switches the transaction to breeze_app and checks it. */
export async function becomeApp(tx: TransactionSql): Promise<void> {
  await tx.unsafe(`SET LOCAL ROLE ${APP_ROLE}`);
  const [who] = await tx<{ role: string }[]>`SELECT current_user::text AS role`;
  expect(who!.role).toBe(APP_ROLE);
}

export interface StepOutcome {
  step: string;
  rows: Row[];
  rowCount: number | null;
  sqlstate: string | null;
  constraint: string | null;
  message: string | null;
}

export interface Step { name: string; sql: string }

/** Runs one step in a savepoint and records its outcome. */
export async function runStep(tx: TransactionSql, step: Step): Promise<StepOutcome> {
  try {
    const result = await tx.savepoint((sp) => sp.unsafe(step.sql));
    return {
      step: step.name, rows: (result as unknown as Row[]).map((r) => ({ ...r })), rowCount: result.count,
      sqlstate: null, constraint: null, message: null,
    };
  } catch (err) {
    if (!(err instanceof postgres.PostgresError)) throw err;
    return { step: step.name, rows: [], rowCount: null, sqlstate: err.code, constraint: err.constraint_name ?? null, message: err.message };
  }
}

/** A step that succeeded with these rows. */
export const succeeded = (step: string, rows: Row[]): StepOutcome => ({
  step, rows, rowCount: rows.length, sqlstate: null, constraint: null, message: null,
});

/** A step refused by row security. */
export const refusedByPolicy = (step: string, table: string): StepOutcome => ({
  step, rows: [], rowCount: null, sqlstate: '42501', constraint: null,
  message: `new row violates row-level security policy for table "${table}"`,
});

/**
 * Only a row-security refusal and the listed (SQLSTATE, constraint) refusals
 * are expected errors. Anything else means a step failed for a reason
 * unrelated to the policies, and an identical failure in both forms would
 * compare as equal.
 */
export function expectOnlyAllowedErrors(
  run: string,
  outcomes: StepOutcome[],
  allowed: Array<{ sqlstate: string; constraint: string }>,
): void {
  const unexpected = outcomes
    .filter((o) => o.sqlstate !== null && o.sqlstate !== '42501'
      && !allowed.some((a) => a.sqlstate === o.sqlstate && a.constraint === o.constraint))
    .map((o) => `${run}: "${o.step}" ${o.sqlstate} ${o.constraint ?? ''} ${o.message}`);
  if (unexpected.length > 0) {
    throw new Error(`steps failed with an unexpected SQLSTATE (25P02 must never appear):\n${unexpected.join('\n')}`);
  }
}
