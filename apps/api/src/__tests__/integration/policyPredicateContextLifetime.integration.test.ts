/**
 * When a tenant policy reads the caller's tenant context: prepared statements,
 * cursors, and a context change inside a statement.
 *
 * In the one-argument form, public.breeze_has_org_access(<column>) reads the
 * context settings for every row it checks. In the form that evaluates the
 * caller's tenant context once per statement, the policy passes the context
 * as two scalar subqueries, which PostgreSQL evaluates once per execution of
 * the statement. These tests pin what that means:
 *
 *  - one prepared statement, executed again under a new context with its
 *    cached plan, follows each new context in both forms (reads, a bind
 *    parameter, and an update);
 *  - in the statement-context form a statement reads the context when one of
 *    its policy checks is first evaluated and keeps it for the rest of the
 *    statement: a cursor's later fetches keep the context of its first fetch,
 *    and after a function the statement calls changes the context, the
 *    statement's later rows are still checked against the context read at
 *    its first check. The one-argument form reads the current context for
 *    every row. dbCursorUsage.test.ts keeps cursors out of the source
 *    and tenantContextRestore.test.ts requires every shipped function that
 *    changes the context to restore it before returning.
 *
 * Triggers that switch scope inside the caller's statement are in
 * policyPredicateTriggerContext.integration.test.ts.
 *
 * Every caller statement runs as breeze_app, with the context set the way
 * applyAccessContextGucs in apps/api/src/db/index.ts sets it. The prepared
 * statement tests run each execution in its own transaction on a breeze_app
 * connection, so they commit the fixture table's conversion and restore it
 * after each test; every other conversion happens inside a transaction that
 * rolls back. Each form is set explicitly, never assumed.
 */
import './setup';
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { catalogState, type CatalogState } from './policyPredicateCatalog';
import {
  APP_ROLE, FORMS, NO_USER, applyContext, becomeApp, deleteLedgerRows, dependents, expectRoles, formDependents, ids,
  rolledBack, setForm, setTablesForm, type Form, type Gucs, type Row,
} from './policyPredicateContextHelpers';

const DATABASE_URL = process.env.DATABASE_URL!;
const DATABASE_URL_APP = process.env.DATABASE_URL_APP!;

const PLAN_CACHE_MODES = ['force_generic_plan', 'force_custom_plan'] as const;
type PlanCacheMode = (typeof PLAN_CACHE_MODES)[number];

// ---------------------------------------------------------------------------
// Fixture table: six rows, alternating between two organizations in id order.
// It has no foreign key, so the organization ids are fixed values.
// ---------------------------------------------------------------------------

const ORG = { A: 'aaaaaaaa-0000-4000-8000-000000000001', B: 'bbbbbbbb-0000-4000-8000-000000000002' } as const;
const fixtureRow = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const A_ROWS = [fixtureRow(1), fixtureRow(3), fixtureRow(5)];
const B_ROWS = [fixtureRow(2), fixtureRow(4), fixtureRow(6)];
const ALL_ROWS = [...A_ROWS, ...B_ROWS].sort();
const SEEDED = ALL_ROWS.map((id) => ({ id, org_id: A_ROWS.includes(id) ? ORG.A : ORG.B, label: 'seeded' }));

const FIXTURE = 'public.ppl_rows';
const FIXTURE_POLICIES = { [FIXTURE]: 4 };
const FIXTURE_NAMES = ['ppl_rows'];

const DROP_FIXTURES = `
  DROP TABLE IF EXISTS public.ppl_rows CASCADE;
  DROP FUNCTION IF EXISTS public.ppl_switch_org_list(uuid, text);
`;

// ppl_switch_org_list replaces the caller's organization list for the rest of
// the transaction and returns true, like a function that changes the context
// and does not restore it.
const CREATE_FIXTURES = `
  CREATE TABLE public.ppl_rows (id uuid PRIMARY KEY, org_id uuid NOT NULL, label text NOT NULL);
  ALTER TABLE public.ppl_rows ENABLE ROW LEVEL SECURITY;
  CREATE POLICY ppl_rows_select ON public.ppl_rows FOR SELECT USING (breeze_has_org_access(org_id));
  CREATE POLICY ppl_rows_insert ON public.ppl_rows FOR INSERT WITH CHECK (breeze_has_org_access(org_id));
  CREATE POLICY ppl_rows_update ON public.ppl_rows FOR UPDATE
    USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));
  CREATE POLICY ppl_rows_delete ON public.ppl_rows FOR DELETE USING (breeze_has_org_access(org_id));
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.ppl_rows TO ${APP_ROLE};
  INSERT INTO public.ppl_rows (id, org_id, label) VALUES
    ${SEEDED.map((r) => `('${r.id}', '${r.org_id}', '${r.label}')`).join(', ')};

  CREATE FUNCTION public.ppl_switch_org_list(row_id uuid, org_list text) RETURNS boolean
    LANGUAGE plpgsql VOLATILE SECURITY INVOKER AS $$
  BEGIN
    PERFORM set_config('breeze.accessible_org_ids', org_list, true);
    RETURN row_id IS NOT NULL;
  END
  $$;
  GRANT EXECUTE ON FUNCTION public.ppl_switch_org_list(uuid, text) TO ${APP_ROLE};
`;

type FixtureContext = 'org A' | 'org B' | 'system' | 'none';

// 'none' sets nothing: the transaction runs with no tenant context.
function fixtureGucs(ctx: FixtureContext): Gucs | null {
  switch (ctx) {
    case 'org A':
      return { scope: 'organization', orgId: ORG.A, accessibleOrgIds: ORG.A, accessiblePartnerIds: '', currentPartnerId: '', ...NO_USER };
    case 'org B':
      return { scope: 'organization', orgId: ORG.B, accessibleOrgIds: ORG.B, accessiblePartnerIds: '', currentPartnerId: '', ...NO_USER };
    case 'system':
      return { scope: 'system', orgId: '', accessibleOrgIds: '*', accessiblePartnerIds: '*', currentPartnerId: '', ...NO_USER };
    case 'none':
      return null;
  }
}

const VISIBLE: Record<FixtureContext, string[]> = { 'org A': A_ROWS, 'org B': B_ROWS, system: ALL_ROWS, none: [] };
const SCOPE: Record<FixtureContext, string> = { 'org A': 'organization', 'org B': 'organization', system: 'system', none: 'none' };

let owner: Sql;

// Commits the fixture table's form. Used only by the prepared statement tests.
async function commitFixtureForm(form: Form): Promise<void> {
  await owner.begin('isolation level read committed', async (tx) => {
    await tx`SELECT set_config('lock_timeout', '10s', true), set_config('statement_timeout', '60s', true)`;
    await setForm(tx, FIXTURE, form);
  });
  expect(await dependents(owner, [FIXTURE])).toEqual(formDependents(form, FIXTURE_POLICIES));
}

async function fixtureState(): Promise<Row[]> {
  const rows = await owner<Row[]>`SELECT id, org_id, label FROM public.ppl_rows ORDER BY id`;
  return rows.map((r) => ({ ...r }));
}

// ---------------------------------------------------------------------------
// Prepared statements
// ---------------------------------------------------------------------------

interface PreparedStatement {
  text: string;
  run(tx: TransactionSql, param: string | null): Promise<readonly Row[]>;
}

const READ_ALL: PreparedStatement = {
  text: 'SELECT id FROM public.ppl_rows ORDER BY id',
  run: (tx) => tx`SELECT id FROM public.ppl_rows ORDER BY id`,
};
const READ_ORG: PreparedStatement = {
  text: 'SELECT id FROM public.ppl_rows WHERE org_id = $1::uuid ORDER BY id',
  run: (tx, param) => tx`SELECT id FROM public.ppl_rows WHERE org_id = ${param}::uuid ORDER BY id`,
};
const MOVE_ALL: PreparedStatement = {
  text: 'UPDATE public.ppl_rows SET org_id = $1::uuid RETURNING id',
  run: (tx, param) => tx`UPDATE public.ppl_rows SET org_id = ${param}::uuid RETURNING id`,
};

interface Execution { ctx: FixtureContext; param: 'A' | 'B' | null }

interface ExecutionResult {
  ctx: FixtureContext;
  param: 'A' | 'B' | null;
  role: string;
  scope: string;
  planCacheMode: string;
  ids: string[];
  sqlstate: string | null;
}

interface PreparedRun {
  results: ExecutionResult[];
  // The server-side prepared statements on the connection with this text.
  statements: Array<{ generic: number; custom: number }>;
}

// One breeze_app connection with plan_cache_mode set for the session; each
// execution is its own transaction, with the context set transaction-locally
// as a request sets it, and is rolled back.
async function runPrepared(mode: PlanCacheMode, statement: PreparedStatement, executions: Execution[]): Promise<PreparedRun> {
  const app = postgres(DATABASE_URL_APP, { max: 1, prepare: true, onnotice: () => {} });
  try {
    await app`SELECT set_config('plan_cache_mode', ${mode}, false)`;
    const results: ExecutionResult[] = [];
    for (const { ctx, param } of executions) {
      results.push(await rolledBack(app, async (tx) => {
        const gucs = fixtureGucs(ctx);
        if (gucs) await applyContext(tx, gucs);
        const [state] = await tx<{ role: string; scope: string; mode: string }[]>`
          SELECT current_user::text AS role, public.breeze_current_scope() AS scope,
                 current_setting('plan_cache_mode') AS mode
        `;
        let rows: string[] = [];
        let sqlstate: string | null = null;
        try {
          rows = ids(await statement.run(tx, param ? ORG[param] : null)).sort();
        } catch (err) {
          if (!(err instanceof postgres.PostgresError)) throw err;
          sqlstate = err.code;
        }
        return { ctx, param, role: state!.role, scope: state!.scope, planCacheMode: state!.mode, ids: rows, sqlstate };
      }));
    }
    const statements = await app<{ generic: number; custom: number }[]>`
      SELECT generic_plans::int AS generic, custom_plans::int AS custom
        FROM pg_catalog.pg_prepared_statements
       WHERE statement = ${statement.text}
    `;
    const unexpected = results.filter((r) => r.sqlstate !== null && r.sqlstate !== '42501');
    if (unexpected.length > 0) {
      throw new Error(`executions failed with a SQLSTATE other than 42501: ${JSON.stringify(unexpected)}`);
    }
    return { results, statements: statements.map((r) => ({ generic: r.generic, custom: r.custom })) };
  } finally {
    await app.end();
  }
}

// Each sequence starts in a different context, so the cached plan is first
// built under org A, no context, and system scope respectively.
const READ_SEQUENCE: FixtureContext[] = ['org A', 'org B', 'system', 'none', 'org B', 'system', 'org A', 'none', 'system', 'org A'];

const BIND_SEQUENCE: Array<[FixtureContext, 'A' | 'B', string[]]> = [
  ['none', 'A', []],
  ['org A', 'A', A_ROWS],
  ['org A', 'B', []],
  ['org B', 'B', B_ROWS],
  ['system', 'A', A_ROWS],
  ['org B', 'A', []],
  ['system', 'B', B_ROWS],
  ['none', 'B', []],
  ['org A', 'A', A_ROWS],
];

// Moving every visible row to the parameter's organization: allowed when the
// caller may write that organization, refused (42501) when it may not.
const MOVE_SEQUENCE: Array<[FixtureContext, 'A' | 'B', string[] | '42501']> = [
  ['system', 'B', ALL_ROWS],
  ['org A', 'A', A_ROWS],
  ['org A', 'B', '42501'],
  ['org B', 'B', B_ROWS],
  ['none', 'A', []],
  ['org B', 'A', '42501'],
  ['system', 'A', ALL_ROWS],
  ['org A', 'A', A_ROWS],
];

function expectedResult(mode: PlanCacheMode, ctx: FixtureContext, param: 'A' | 'B' | null, outcome: string[] | '42501'): ExecutionResult {
  return {
    ctx,
    param,
    role: APP_ROLE,
    scope: SCOPE[ctx],
    planCacheMode: mode,
    ids: outcome === '42501' ? [] : outcome,
    sqlstate: outcome === '42501' ? '42501' : null,
  };
}

// PostgreSQL never builds a custom plan for a statement without parameters,
// so READ_ALL takes its generic plan in both modes.
function expectedPlans(mode: PlanCacheMode, executions: number, hasParameters: boolean) {
  const custom = hasParameters && mode === 'force_custom_plan';
  return [{ generic: custom ? 0 : executions, custom: custom ? executions : 0 }];
}

async function preparedInBothForms(mode: PlanCacheMode, statement: PreparedStatement, executions: Execution[]): Promise<Record<Form, PreparedRun>> {
  const runs = {} as Record<Form, PreparedRun>;
  for (const form of FORMS) {
    await commitFixtureForm(form);
    runs[form] = await runPrepared(mode, statement, executions);
  }
  return runs;
}

// ---------------------------------------------------------------------------
// Cursor and mid-statement context change, both on the fixture table
// ---------------------------------------------------------------------------

interface CursorRun { plan: string[]; first: string[]; rest: string[]; next: string[] }
interface SwitchRun { plan: string[]; rows: string[]; orgIdsAfter: string; next: string[] }

// The fixture in the given form, inside the caller's transaction, then
// context org A as breeze_app. Sorting is disabled so the scan returns rows in
// id order through the primary key index, row by row, instead of reading them
// all into a sort first.
async function startFixtureRun(tx: TransactionSql, form: Form): Promise<void> {
  await setTablesForm(tx, FIXTURE_POLICIES, form);
  await tx`SELECT set_config('enable_sort', 'off', true)`;
  await applyContext(tx, fixtureGucs('org A')!);
  await becomeApp(tx);
}

async function planOf(tx: TransactionSql, query: string): Promise<string[]> {
  const rows = await tx.unsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN (COSTS OFF) ${query}`);
  return rows.map((r) => r['QUERY PLAN']);
}

const READ_FIXTURE = 'SELECT id FROM public.ppl_rows ORDER BY id';

async function runCursor(form: Form): Promise<CursorRun> {
  return rolledBack(owner, async (tx) => {
    await startFixtureRun(tx, form);
    const plan = await planOf(tx, READ_FIXTURE);
    await tx.unsafe(`DECLARE ppl_ids NO SCROLL CURSOR FOR ${READ_FIXTURE}`);
    const first = ids(await tx.unsafe('FETCH 1 FROM ppl_ids'));
    await applyContext(tx, fixtureGucs('org B')!);
    const rest = ids(await tx.unsafe('FETCH ALL FROM ppl_ids'));
    const next = ids(await tx.unsafe(READ_FIXTURE));
    return { plan, first, rest, next };
  });
}

async function runContextSwitch(form: Form): Promise<SwitchRun> {
  return rolledBack(owner, async (tx) => {
    await startFixtureRun(tx, form);
    const query = `SELECT id FROM public.ppl_rows WHERE public.ppl_switch_org_list(id, '${ORG.B}') ORDER BY id`;
    const plan = await planOf(tx, query);
    const rows = ids(await tx.unsafe(query));
    const [after] = await tx<{ org_ids: string }[]>`SELECT current_setting('breeze.accessible_org_ids') AS org_ids`;
    const next = ids(await tx.unsafe(READ_FIXTURE));
    return { plan, rows, orgIdsAfter: after!.org_ids, next };
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('when org-access policies read the caller context', () => {
  let baseline: CatalogState;
  let withFixtures: CatalogState;

  beforeAll(async () => {
    owner = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    await owner.unsafe(DROP_FIXTURES);
    await deleteLedgerRows(owner, FIXTURE_NAMES);
    baseline = await catalogState(owner);
    await owner.unsafe(CREATE_FIXTURES);
    withFixtures = await catalogState(owner);
    await expectRoles(owner, [FIXTURE]);
  });

  // The fixture is back in the one-argument form with its seeded rows, and no
  // converted policy or ledger row remains.
  afterEach(async () => {
    await commitFixtureForm('per_row');
    await deleteLedgerRows(owner, FIXTURE_NAMES);
    expect(await catalogState(owner)).toEqual(withFixtures);
    expect(await fixtureState()).toEqual(SEEDED);
  });

  afterAll(async () => {
    const problems: string[] = [];
    const step = async (label: string, fn: () => Promise<unknown>) => {
      try { await fn(); } catch (err) { problems.push(`${label}: ${(err as Error).message}`); }
    };
    await step('drop fixtures', () => owner.unsafe(DROP_FIXTURES));
    await step('delete fixture ledger rows', () => deleteLedgerRows(owner, FIXTURE_NAMES));
    await step('the database is as this file found it', async () => {
      expect(await catalogState(owner)).toEqual(baseline);
    });
    await owner.end();
    if (problems.length > 0) throw new Error(`cleanup failed:\n${problems.join('\n')}`);
  });

  it.each(PLAN_CACHE_MODES)('one prepared statement follows each new context in both policy forms (%s)', async (mode) => {
    const executions = READ_SEQUENCE.map((ctx): Execution => ({ ctx, param: null }));
    const runs = await preparedInBothForms(mode, READ_ALL, executions);
    const expected = READ_SEQUENCE.map((ctx) => expectedResult(mode, ctx, null, VISIBLE[ctx]));
    for (const form of FORMS) {
      expect(runs[form].results, form).toEqual(expected);
      expect(runs[form].statements, form).toEqual(expectedPlans(mode, executions.length, false));
    }
  });

  it.each(PLAN_CACHE_MODES)('a prepared statement with a bind parameter follows each new context in both policy forms (%s)', async (mode) => {
    const executions = BIND_SEQUENCE.map(([ctx, param]): Execution => ({ ctx, param }));
    const runs = await preparedInBothForms(mode, READ_ORG, executions);
    const expected = BIND_SEQUENCE.map(([ctx, param, rows]) => expectedResult(mode, ctx, param, rows));
    for (const form of FORMS) {
      expect(runs[form].results, form).toEqual(expected);
      expect(runs[form].statements, form).toEqual(expectedPlans(mode, executions.length, true));
    }
  });

  it.each(PLAN_CACHE_MODES)('a prepared update writes what each new context allows in both policy forms (%s)', async (mode) => {
    const executions = MOVE_SEQUENCE.map(([ctx, param]): Execution => ({ ctx, param }));
    const runs = await preparedInBothForms(mode, MOVE_ALL, executions);
    const expected = MOVE_SEQUENCE.map(([ctx, param, outcome]) => expectedResult(mode, ctx, param, outcome));
    for (const form of FORMS) {
      expect(runs[form].results, form).toEqual(expected);
      expect(runs[form].statements, form).toEqual(expectedPlans(mode, executions.length, true));
    }
  });

  it('a cursor keeps the context of its first fetch in the statement-context form and follows the current context in the one-argument form', async () => {
    // The statement-context form reads the context when the cursor's first
    // row is fetched (that is when its subqueries run), not at DECLARE.
    const oldForm = await runCursor('per_row');
    const newForm = await runCursor('per_statement');
    for (const run of [oldForm, newForm]) {
      expect(run.plan.some((line) => line.includes('Index Scan using ppl_rows_pkey'))).toBe(true);
      expect(run.plan.some((line) => /\bSort\b/.test(line))).toBe(false);
      expect(run.first).toEqual([A_ROWS[0]]);
      // A statement that starts after the change uses the new context in both forms.
      expect(run.next).toEqual(B_ROWS);
    }
    // After the change to org B: the one-argument form returns the org B rows
    // after the cursor's position, the statement-context form the org A rows.
    expect(oldForm.rest).toEqual(B_ROWS);
    expect(newForm.rest).toEqual(A_ROWS.slice(1));
  });

  it('after a function changes the context mid-statement, the statement-context form keeps the context of its first policy check and the one-argument form follows the change', async () => {
    const oldForm = await runContextSwitch('per_row');
    const newForm = await runContextSwitch('per_statement');
    for (const run of [oldForm, newForm]) {
      expect(run.plan.some((line) => line.includes('Index Scan using ppl_rows_pkey'))).toBe(true);
      expect(run.plan.some((line) => /\bSort\b/.test(line))).toBe(false);
      // The function's change outlives the statement in both forms.
      expect(run.orgIdsAfter).toBe(ORG.B);
      expect(run.next).toEqual(B_ROWS);
    }
    // The first row's policy check runs under org A, before the function
    // switches the list to org B: the one-argument form checks every later
    // row against org B, the statement-context form keeps org A, read at that
    // first check.
    expect(oldForm.rows).toEqual([A_ROWS[0], ...B_ROWS]);
    expect(newForm.rows).toEqual(A_ROWS);
  });
});
