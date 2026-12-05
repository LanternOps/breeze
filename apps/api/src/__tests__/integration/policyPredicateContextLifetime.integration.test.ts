/**
 * When a tenant policy reads the caller's tenant context.
 *
 * In the one-argument form, public.breeze_has_org_access(<column>) reads the
 * context settings for every row it checks. In the form that evaluates the
 * caller's tenant context once per statement, the policy passes the context
 * as two scalar subqueries, which PostgreSQL evaluates once per execution of
 * the statement. These tests pin what that means wherever a statement and a
 * context change can meet:
 *
 *  - one prepared statement, executed again under a new context with its
 *    cached plan, follows each new context in both forms (reads, a bind
 *    parameter, and an update);
 *  - the device-group membership trigger, which switches to system scope
 *    inside the statement and restores the caller's context, gives the same
 *    outcome in both forms;
 *  - a cursor's later fetches, and the rest of a statement after a function
 *    it calls has changed the context, use the context the statement started
 *    with in the statement-context form and the current context in the
 *    one-argument form. dbCursorUsage.test.ts keeps cursors out of the source.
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
import { cleanupDatabase } from './setup';
import { createPartner, createOrganization, createSite, createDevice } from './db-utils';
import { catalogState, ONE_ARG, THREE_ARG, type CatalogState } from './policyPredicateCatalog';

const DATABASE_URL = process.env.DATABASE_URL!;
const DATABASE_URL_APP = process.env.DATABASE_URL_APP!;
const APP_ROLE = 'breeze_app';

type Form = 'per_row' | 'per_statement';
const FORMS: Form[] = ['per_row', 'per_statement'];
const PLAN_CACHE_MODES = ['force_generic_plan', 'force_custom_plan'] as const;
type PlanCacheMode = (typeof PLAN_CACHE_MODES)[number];
type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Caller context: the seven settings applyAccessContextGucs writes, in one
// statement, transaction-local.
// ---------------------------------------------------------------------------

interface Gucs {
  scope: string;
  orgId: string;
  accessibleOrgIds: string;
  accessiblePartnerIds: string;
  userId: string;
  currentPartnerId: string;
  reportHistoryOrgIds: string;
}

async function applyContext(tx: TransactionSql, g: Gucs): Promise<void> {
  await tx`select set_config('breeze.scope', ${g.scope}, true), set_config('breeze.org_id', ${g.orgId}, true), set_config('breeze.accessible_org_ids', ${g.accessibleOrgIds}, true), set_config('breeze.accessible_partner_ids', ${g.accessiblePartnerIds}, true), set_config('breeze.user_id', ${g.userId}, true), set_config('breeze.current_partner_id', ${g.currentPartnerId}, true), set_config('breeze.report_history_org_ids', ${g.reportHistoryOrgIds}, true)`;
}

const NO_USER = { userId: '', reportHistoryOrgIds: '' };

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

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

let owner: Sql;

const ROLLED_BACK = new Error('rolled back');

// Runs fn in a READ COMMITTED transaction that always rolls back.
async function rolledBack<T>(client: Sql, fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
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

const ids = (rows: readonly Row[]): string[] => rows.map((r) => String(r.id));

async function setForm(tx: TransactionSql, table: string, form: Form): Promise<number> {
  const [row] = await tx<{ n: number }[]>`SELECT public.breeze_policy_predicates_set(${table}::regclass, ${form}) AS n`;
  return row!.n;
}

interface Dependents { one: Record<string, number>; three: Record<string, number> }

async function dependents(client: Sql | TransactionSql, tables: string[]): Promise<Dependents> {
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

const formDependents = (form: Form, policies: Record<string, number>): Dependents =>
  form === 'per_statement' ? { one: {}, three: policies } : { one: policies, three: {} };

// Commits the fixture table's form. Used only by the prepared statement tests.
async function commitFixtureForm(form: Form): Promise<void> {
  await owner.begin('isolation level read committed', async (tx) => {
    await tx`SELECT set_config('lock_timeout', '10s', true), set_config('statement_timeout', '60s', true)`;
    await setForm(tx, FIXTURE, form);
  });
  expect(await dependents(owner, [FIXTURE])).toEqual(formDependents(form, FIXTURE_POLICIES));
}

async function deleteFixtureLedgerRows(): Promise<void> {
  await owner.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    await tx`
      DELETE FROM public.breeze_policy_predicate_ledger
       WHERE table_schema = 'public' AND table_name = ANY (${FIXTURE_NAMES}::text[])
    `;
  });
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

const READ_SEQUENCE: FixtureContext[] = ['org A', 'org B', 'system', 'none', 'org B', 'system', 'org A', 'none', 'system', 'org A'];

const BIND_SEQUENCE: Array<[FixtureContext, 'A' | 'B', string[]]> = [
  ['org A', 'A', A_ROWS],
  ['org A', 'B', []],
  ['org B', 'B', B_ROWS],
  ['system', 'A', A_ROWS],
  ['none', 'A', []],
  ['org B', 'A', []],
  ['system', 'B', B_ROWS],
  ['org A', 'A', A_ROWS],
];

// Moving every visible row to the parameter's organization: allowed when the
// caller may write that organization, refused (42501) when it may not.
const MOVE_SEQUENCE: Array<[FixtureContext, 'A' | 'B', string[] | '42501']> = [
  ['org A', 'A', A_ROWS],
  ['org A', 'B', '42501'],
  ['org B', 'B', B_ROWS],
  ['system', 'B', ALL_ROWS],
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

// The fixture in the given form, inside the caller's transaction. Sorting is
// disabled so the scan returns rows in id order through the primary key
// index, row by row, instead of reading them all into a sort first.
async function prepareFixtureRun(tx: TransactionSql, form: Form): Promise<void> {
  await tx`SELECT set_config('lock_timeout', '10s', true), set_config('statement_timeout', '60s', true)`;
  await setForm(tx, FIXTURE, form);
  expect(await dependents(tx, [FIXTURE])).toEqual(formDependents(form, FIXTURE_POLICIES));
  await tx`SELECT set_config('enable_sort', 'off', true)`;
}

// Context org A, then the caller's statements as breeze_app.
async function startAsOrgA(tx: TransactionSql): Promise<void> {
  await applyContext(tx, fixtureGucs('org A')!);
  await tx.unsafe(`SET LOCAL ROLE ${APP_ROLE}`);
  const [who] = await tx<{ role: string }[]>`SELECT current_user::text AS role`;
  expect(who!.role).toBe(APP_ROLE);
}

async function planOf(tx: TransactionSql, query: string): Promise<string[]> {
  const rows = await tx.unsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN (COSTS OFF) ${query}`);
  return rows.map((r) => r['QUERY PLAN']);
}

const READ_FIXTURE = 'SELECT id FROM public.ppl_rows ORDER BY id';

async function runCursor(form: Form): Promise<CursorRun> {
  return rolledBack(owner, async (tx) => {
    await prepareFixtureRun(tx, form);
    await startAsOrgA(tx);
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
    await prepareFixtureRun(tx, form);
    await startAsOrgA(tx);
    const query = `SELECT id FROM public.ppl_rows WHERE public.ppl_switch_org_list(id, '${ORG.B}') ORDER BY id`;
    const plan = await planOf(tx, query);
    const rows = ids(await tx.unsafe(query));
    const [after] = await tx<{ org_ids: string }[]>`SELECT current_setting('breeze.accessible_org_ids') AS org_ids`;
    const next = ids(await tx.unsafe(READ_FIXTURE));
    return { plan, rows, orgIdsAfter: after!.org_ids, next };
  });
}

// ---------------------------------------------------------------------------
// The device-group membership trigger
// ---------------------------------------------------------------------------

interface Tenants {
  partner1: string;
  partner2: string;
  orgA: string;
  orgB: string;
  deviceA: string;
  deviceA2: string;
  deviceB: string;
}

const GROUP = {
  orgA: '00000000-0000-4000-8000-0000000a0001',
  orgB: '00000000-0000-4000-8000-0000000a0002',
  partner1: '00000000-0000-4000-8000-0000000a0003',
  partner2: '00000000-0000-4000-8000-0000000a0004',
} as const;

const MEMBERSHIP_POLICIES: Record<string, number> = {
  'public.device_group_memberships': 4,
  'public.device_groups': 1,
  'public.organizations': 4,
  'public.devices': 4,
};
const MEMBERSHIP_TABLES = Object.keys(MEMBERSHIP_POLICIES);

const OWNER_CHECK = 'device_group_memberships_group_owner_check';

type MembershipCaller = 'org A' | 'partner list {A,B}';

function membershipGucs(caller: MembershipCaller, t: Tenants): Gucs {
  switch (caller) {
    case 'org A':
      return { scope: 'organization', orgId: t.orgA, accessibleOrgIds: t.orgA, accessiblePartnerIds: '', currentPartnerId: t.partner1, ...NO_USER };
    case 'partner list {A,B}':
      return { scope: 'partner', orgId: '', accessibleOrgIds: `${t.orgA},${t.orgB}`, accessiblePartnerIds: t.partner1, currentPartnerId: t.partner1, ...NO_USER };
  }
}

interface MembershipStep { name: string; sql: string }

interface MembershipOutcome {
  step: string;
  rows: Row[];
  rowCount: number | null;
  sqlstate: string | null;
  constraint: string | null;
  message: string | null;
}

const MEMBER_COLS = 'device_id, group_id, org_id';

function membershipSteps(t: Tenants): MembershipStep[] {
  const insert = (values: Array<[string, string, string]>) =>
    `INSERT INTO public.device_group_memberships (${MEMBER_COLS}) VALUES `
    + values.map(([d, g, o]) => `('${d}', '${g}', '${o}')`).join(', ')
    + ` RETURNING ${MEMBER_COLS}`;
  return [
    { name: 'insert into own organization group', sql: insert([[t.deviceA, GROUP.orgA, t.orgA]]) },
    { name: 'insert into another organization group', sql: insert([[t.deviceA, GROUP.orgB, t.orgA]]) },
    { name: 'insert into own partner group', sql: insert([[t.deviceA, GROUP.partner1, t.orgA]]) },
    { name: 'insert into another partner group', sql: insert([[t.deviceA, GROUP.partner2, t.orgA]]) },
    { name: 'insert a valid and a cross-owner row together', sql: insert([[t.deviceA2, GROUP.orgA, t.orgA], [t.deviceA2, GROUP.orgB, t.orgA]]) },
    { name: 'insert org B device into org B group', sql: insert([[t.deviceB, GROUP.orgB, t.orgB]]) },
    {
      name: 'context after the inserts',
      sql: `SELECT public.breeze_current_scope() AS scope,
                   current_setting('breeze.accessible_org_ids', true) AS org_ids,
                   current_setting('breeze.accessible_partner_ids', true) AS partner_ids`,
    },
    { name: 'read memberships', sql: `SELECT ${MEMBER_COLS} FROM public.device_group_memberships ORDER BY device_id, group_id` },
    { name: 'read organizations', sql: `SELECT id FROM public.organizations ORDER BY id` },
  ];
}

async function runMembershipStep(tx: TransactionSql, step: MembershipStep): Promise<MembershipOutcome> {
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

// Only a row-security refusal and the trigger's own refusal are expected
// errors. Anything else means a step failed for a reason unrelated to the
// policies, and an identical failure in both forms would compare as equal.
function unexpectedMembershipErrors(caller: MembershipCaller, form: Form, outcomes: MembershipOutcome[]): string[] {
  return outcomes
    .filter((o) => o.sqlstate !== null && o.sqlstate !== '42501'
      && !(o.sqlstate === '23503' && o.constraint === OWNER_CHECK))
    .map((o) => `${caller}, ${form}: "${o.step}" ${o.sqlstate} ${o.constraint ?? ''} ${o.message}`);
}

// One rolled-back transaction: the owner brings the four tables to the form
// and seeds one group per owner, every constraint is checked at the end of
// each statement (the trigger is deferred by default and would otherwise run
// only at a commit), then breeze_app runs the steps, each in a savepoint.
async function runMembership(caller: MembershipCaller, form: Form, t: Tenants): Promise<MembershipOutcome[]> {
  const outcomes = await rolledBack(owner, async (tx) => {
    await tx`SELECT set_config('lock_timeout', '10s', true), set_config('statement_timeout', '60s', true)`;
    const changed: Record<string, number> = {};
    for (const table of MEMBERSHIP_TABLES) changed[table] = await setForm(tx, table, form);
    if (form === 'per_statement') expect(changed).toEqual(MEMBERSHIP_POLICIES);
    expect(await dependents(tx, MEMBERSHIP_TABLES)).toEqual(formDependents(form, MEMBERSHIP_POLICIES));

    // A membership write takes its organization's partner-export lock, and
    // within a transaction those locks are taken in ascending id order.
    await tx`SELECT public.breeze_partner_export_lock_orgs_exclusive(${[t.orgA, t.orgB]}::uuid[])`;
    await tx.unsafe(`
      INSERT INTO public.device_groups (id, name, org_id, partner_id) VALUES
        ('${GROUP.orgA}', 'ppl org A group', '${t.orgA}', NULL),
        ('${GROUP.orgB}', 'ppl org B group', '${t.orgB}', NULL),
        ('${GROUP.partner1}', 'ppl partner 1 group', NULL, '${t.partner1}'),
        ('${GROUP.partner2}', 'ppl partner 2 group', NULL, '${t.partner2}')
    `);
    await tx`SET CONSTRAINTS ALL IMMEDIATE`;

    await applyContext(tx, membershipGucs(caller, t));
    await tx.unsafe(`SET LOCAL ROLE ${APP_ROLE}`);
    const [who] = await tx<{ role: string }[]>`SELECT current_user::text AS role`;
    expect(who!.role).toBe(APP_ROLE);

    const out: MembershipOutcome[] = [];
    for (const step of membershipSteps(t)) out.push(await runMembershipStep(tx, step));
    return out;
  });
  const unexpected = unexpectedMembershipErrors(caller, form, outcomes);
  if (unexpected.length > 0) {
    throw new Error(`steps failed with an unexpected SQLSTATE (25P02 must never appear):\n${unexpected.join('\n')}`);
  }
  return outcomes;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('when org-access policies read the caller context', () => {
  let baseline: CatalogState;
  let withFixtures: CatalogState;
  let tenantOrgs: string[] = [];

  beforeAll(async () => {
    owner = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    await owner.unsafe(DROP_FIXTURES);
    await deleteFixtureLedgerRows();
    baseline = await catalogState(owner);
    await owner.unsafe(CREATE_FIXTURES);
    withFixtures = await catalogState(owner);

    // The owner's reads are complete only if it bypasses row security; the
    // caller statements mean something only if breeze_app does not.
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
       WHERE c.oid = ANY (${[FIXTURE, ...MEMBERSHIP_TABLES]}::regclass[])
         AND pg_catalog.pg_has_role(${APP_ROLE}::name, c.relowner, 'USAGE')
    `;
    expect(owned).toEqual([]);
  });

  // The fixture is back in the one-argument form with its seeded rows, and no
  // converted policy or ledger row remains.
  afterEach(async () => {
    await commitFixtureForm('per_row');
    await deleteFixtureLedgerRows();
    expect(await catalogState(owner)).toEqual(withFixtures);
    expect(await fixtureState()).toEqual(SEEDED);
  });

  afterAll(async () => {
    const problems: string[] = [];
    const step = async (label: string, fn: () => Promise<unknown>) => {
      try { await fn(); } catch (err) { problems.push(`${label}: ${(err as Error).message}`); }
    };
    await step('drop fixtures', () => owner.unsafe(DROP_FIXTURES));
    await step('delete fixture ledger rows', deleteFixtureLedgerRows);
    await step('delete tenant rows', () => cleanupDatabase());
    await step('the database is as this file found it', async () => {
      expect(await catalogState(owner)).toEqual(baseline);
      const [left] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM public.organizations WHERE id = ANY (${tenantOrgs}::uuid[])
      `;
      expect(left!.n).toBe(0);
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

  it('the scope-switching membership trigger gives the same outcome in both policy forms', async () => {
    const partner1 = await createPartner();
    const partner2 = await createPartner();
    const orgA = await createOrganization({ partnerId: partner1.id });
    const orgB = await createOrganization({ partnerId: partner2.id });
    tenantOrgs = [orgA.id, orgB.id];
    const siteA = await createSite({ orgId: orgA.id });
    const siteB = await createSite({ orgId: orgB.id });
    const t: Tenants = {
      partner1: partner1.id,
      partner2: partner2.id,
      orgA: orgA.id,
      orgB: orgB.id,
      deviceA: (await createDevice({ orgId: orgA.id, siteId: siteA.id })).id,
      deviceA2: (await createDevice({ orgId: orgA.id, siteId: siteA.id })).id,
      deviceB: (await createDevice({ orgId: orgB.id, siteId: siteB.id })).id,
    };

    const refused = (step: string, orgId: string, groupId: string): MembershipOutcome => ({
      step, rows: [], rowCount: null, sqlstate: '23503', constraint: OWNER_CHECK,
      message: `device group membership org ${orgId} does not belong to the owner of group ${groupId}`,
    });
    const inserted = (step: string, rows: Row[]): MembershipOutcome => ({
      step, rows, rowCount: rows.length, sqlstate: null, constraint: null, message: null,
    });
    const member = (device: string, group: string, org: string): Row => ({ device_id: device, group_id: group, org_id: org });
    const sortRows = (rows: Row[]) => [...rows].sort((x, y) =>
      `${x.device_id} ${x.group_id}`.localeCompare(`${y.device_id} ${y.group_id}`));

    const expected: Record<MembershipCaller, MembershipOutcome[]> = {
      'org A': [
        inserted('insert into own organization group', [member(t.deviceA, GROUP.orgA, t.orgA)]),
        refused('insert into another organization group', t.orgA, GROUP.orgB),
        inserted('insert into own partner group', [member(t.deviceA, GROUP.partner1, t.orgA)]),
        refused('insert into another partner group', t.orgA, GROUP.partner2),
        refused('insert a valid and a cross-owner row together', t.orgA, GROUP.orgB),
        {
          step: 'insert org B device into org B group', rows: [], rowCount: null, sqlstate: '42501', constraint: null,
          message: 'new row violates row-level security policy for table "device_group_memberships"',
        },
        inserted('context after the inserts', [{ scope: 'organization', org_ids: t.orgA, partner_ids: '' }]),
        inserted('read memberships', sortRows([member(t.deviceA, GROUP.orgA, t.orgA), member(t.deviceA, GROUP.partner1, t.orgA)])),
        inserted('read organizations', [{ id: t.orgA }]),
      ],
      'partner list {A,B}': [
        inserted('insert into own organization group', [member(t.deviceA, GROUP.orgA, t.orgA)]),
        refused('insert into another organization group', t.orgA, GROUP.orgB),
        inserted('insert into own partner group', [member(t.deviceA, GROUP.partner1, t.orgA)]),
        refused('insert into another partner group', t.orgA, GROUP.partner2),
        refused('insert a valid and a cross-owner row together', t.orgA, GROUP.orgB),
        inserted('insert org B device into org B group', [member(t.deviceB, GROUP.orgB, t.orgB)]),
        inserted('context after the inserts', [{ scope: 'partner', org_ids: `${t.orgA},${t.orgB}`, partner_ids: t.partner1 }]),
        inserted('read memberships', sortRows([
          member(t.deviceA, GROUP.orgA, t.orgA),
          member(t.deviceA, GROUP.partner1, t.orgA),
          member(t.deviceB, GROUP.orgB, t.orgB),
        ])),
        inserted('read organizations', [t.orgA, t.orgB].sort().map((id) => ({ id }))),
      ],
    };

    for (const caller of Object.keys(expected) as MembershipCaller[]) {
      const oldRun = await runMembership(caller, 'per_row', t);
      expect(oldRun, caller).toEqual(expected[caller]);
      const newRun = await runMembership(caller, 'per_statement', t);
      expect(newRun, caller).toEqual(oldRun);
    }
  });

  it('a cursor fetches with its opening context in the statement-context form and the current context in the one-argument form', async () => {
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

  it('a statement whose function changes the context uses its starting context in the statement-context form and the changed context in the one-argument form', async () => {
    const oldForm = await runContextSwitch('per_row');
    const newForm = await runContextSwitch('per_statement');
    for (const run of [oldForm, newForm]) {
      expect(run.plan.some((line) => line.includes('Index Scan using ppl_rows_pkey'))).toBe(true);
      expect(run.plan.some((line) => /\bSort\b/.test(line))).toBe(false);
      // The function's change outlives the statement in both forms.
      expect(run.orgIdsAfter).toBe(ORG.B);
      expect(run.next).toEqual(B_ROWS);
    }
    // The first row passes under org A and the function switches the list to
    // org B: the one-argument form checks every later row against org B, the
    // statement-context form against org A.
    expect(oldForm.rows).toEqual([A_ROWS[0], ...B_ROWS]);
    expect(newForm.rows).toEqual(A_ROWS);
  });
});
