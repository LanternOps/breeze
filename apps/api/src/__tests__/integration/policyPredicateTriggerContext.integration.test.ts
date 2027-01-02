/**
 * Triggers that switch to system scope inside the caller's statement and
 * restore the scope before they return give the same outcome in both
 * org-access policy forms.
 *
 * In the form that evaluates the caller's tenant context once per statement,
 * a statement reads the context when one of its policy checks is first
 * evaluated and keeps it for the rest of the statement; in the one-argument
 * form every row's check reads the context as it is then. A row trigger that
 * elects system scope, reads protected tables and restores the caller's
 * context before it returns runs between the caller's own row checks, so both
 * forms agree when the restore happens. These tests drive such triggers as
 * breeze_app in both forms and compare every outcome:
 *
 *  - a fixture SECURITY INVOKER trigger on a multi-row statement, counting
 *    two protected fixture tables in system scope for each row;
 *  - the shipped SECURITY INVOKER trigger on device_custom_field_values,
 *    which reads devices, custom_field_definitions and organizations in
 *    system scope for each row;
 *  - the shipped device-group membership trigger (SECURITY DEFINER; its
 *    owner bypasses row security in the test database).
 *
 * A variant of the fixture trigger that does not restore the scope pins what
 * each form does when the context changes inside a statement: an INSERT's
 * first WITH CHECK is evaluated after the first row's BEFORE trigger, so both
 * forms check every row in the changed scope; an UPDATE's USING is evaluated
 * at the scan, before the first row's trigger, so the statement-context form
 * keeps the organization context for the whole scan while the one-argument
 * form reads the changed scope for every later row.
 *
 * Each run is one transaction on one owner connection, always rolled back:
 * the owner brings the tables to the form with
 * public.breeze_policy_predicates_set, seeds rows, sets the caller's context
 * the way applyAccessContextGucs does, switches to breeze_app and runs the
 * steps, each in a savepoint. The one-argument run is also asserted against
 * exact expectations.
 */
import './setup';
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { cleanupDatabase } from './setup';
import { createPartner, createOrganization, createSite, createDevice } from './db-utils';
import { catalogState, type CatalogState } from './policyPredicateCatalog';
import {
  APP_ROLE, NO_USER, applyContext, becomeApp, deleteLedgerRows, expectOnlyAllowedErrors, expectRoles, refusedByPolicy,
  rolledBack, runStep, setTablesForm, succeeded, type Form, type Gucs, type Row, type Step, type StepOutcome,
} from './policyPredicateContextHelpers';

const DATABASE_URL = process.env.DATABASE_URL!;

let owner: Sql;

const uuid = (block: string, n: number) => `00000000-0000-4000-8000-${block}${String(n).padStart(8, '0')}`;

// ---------------------------------------------------------------------------
// Fixture trigger: for each row it saves the scope, elects system scope,
// counts two protected tables, records what it saw in the row, and restores.
// ---------------------------------------------------------------------------

const ORG = { A: 'aaaaaaaa-0000-4000-8000-0000000000a1', B: 'bbbbbbbb-0000-4000-8000-0000000000b2' } as const;
type Tenant = keyof typeof ORG;

// pptc_rows: A, B alternating (3 + 3). pptc_other: 2 rows of A, 3 of B.
const ROWS: Array<[string, Tenant]> = [1, 2, 3, 4, 5, 6].map((n) => [uuid('0c00', n), n % 2 === 1 ? 'A' : 'B']);
const OTHER: Array<[string, Tenant]> = [1, 2, 3, 4, 5].map((n) => [uuid('0d00', n), n <= 2 ? 'A' : 'B']);
const MARK = (n: number) => uuid('0b00', n);

const FIXTURE_NAMES = ['pptc_rows', 'pptc_other', 'pptc_marks'];
const FIXTURE_POLICIES: Record<string, number> = Object.fromEntries(FIXTURE_NAMES.map((n) => [`public.${n}`, 4]));

const orgPolicies = (table: string) => `
  ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
  CREATE POLICY ${table}_select ON public.${table} FOR SELECT USING (breeze_has_org_access(org_id));
  CREATE POLICY ${table}_insert ON public.${table} FOR INSERT WITH CHECK (breeze_has_org_access(org_id));
  CREATE POLICY ${table}_update ON public.${table} FOR UPDATE
    USING (breeze_has_org_access(org_id)) WITH CHECK (breeze_has_org_access(org_id));
  CREATE POLICY ${table}_delete ON public.${table} FOR DELETE USING (breeze_has_org_access(org_id));
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.${table} TO ${APP_ROLE};
`;

const COUNT_AS_SYSTEM = (restore: boolean) => `
  CREATE OR REPLACE FUNCTION public.pptc_count_as_system() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER AS $$
  DECLARE
    _prev_scope text := current_setting('breeze.scope', true);
  BEGIN
    PERFORM set_config('breeze.scope', 'system', true);
    NEW.scope_seen := public.breeze_current_scope();
    SELECT count(*)::int INTO NEW.rows_seen FROM public.pptc_rows;
    SELECT count(*)::int INTO NEW.other_seen FROM public.pptc_other;
    ${restore ? "PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);" : ''}
    RETURN NEW;
  END
  $$;
`;

const DROP_FIXTURES = `
  DROP TABLE IF EXISTS public.pptc_marks, public.pptc_other, public.pptc_rows CASCADE;
  DROP FUNCTION IF EXISTS public.pptc_count_as_system();
`;

const CREATE_FIXTURES = `
  CREATE TABLE public.pptc_rows (id uuid PRIMARY KEY, org_id uuid NOT NULL);
  ${orgPolicies('pptc_rows')}
  INSERT INTO public.pptc_rows (id, org_id) VALUES ${ROWS.map(([id, k]) => `('${id}', '${ORG[k]}')`).join(', ')};

  CREATE TABLE public.pptc_other (id uuid PRIMARY KEY, org_id uuid NOT NULL);
  ${orgPolicies('pptc_other')}
  INSERT INTO public.pptc_other (id, org_id) VALUES ${OTHER.map(([id, k]) => `('${id}', '${ORG[k]}')`).join(', ')};

  CREATE TABLE public.pptc_marks (
    id uuid PRIMARY KEY, org_id uuid NOT NULL, label text NOT NULL,
    scope_seen text, rows_seen int, other_seen int
  );
  ${orgPolicies('pptc_marks')}
  ${COUNT_AS_SYSTEM(true)}
  GRANT EXECUTE ON FUNCTION public.pptc_count_as_system() TO ${APP_ROLE};
  CREATE TRIGGER pptc_marks_count BEFORE INSERT OR UPDATE ON public.pptc_marks
    FOR EACH ROW EXECUTE FUNCTION public.pptc_count_as_system();
`;

const ORG_A_GUCS: Gucs = {
  scope: 'organization', orgId: ORG.A, accessibleOrgIds: ORG.A, accessiblePartnerIds: '', currentPartnerId: '', ...NO_USER,
};

const CONTEXT_SQL = `SELECT public.breeze_current_scope() AS scope, current_setting('breeze.accessible_org_ids', true) AS org_ids`;

const markValues = (rows: Array<[number, Tenant]>) =>
  rows.map(([n, k]) => `('${MARK(n)}', '${ORG[k]}', 'new')`).join(', ');
const MARK_COLS = 'id, org_id, scope_seen, rows_seen, other_seen';

const MARK_STEPS: Step[] = [
  { name: 'insert three org A rows', sql: `INSERT INTO public.pptc_marks (id, org_id, label) VALUES ${markValues([[5, 'A'], [6, 'A'], [7, 'A']])} RETURNING ${MARK_COLS}` },
  { name: 'insert with an org B row between org A rows', sql: `INSERT INTO public.pptc_marks (id, org_id, label) VALUES ${markValues([[8, 'A'], [9, 'B'], [10, 'A']])} RETURNING ${MARK_COLS}` },
  { name: 'update every visible row', sql: `WITH u AS (UPDATE public.pptc_marks SET label = 'updated' RETURNING ${MARK_COLS}) SELECT * FROM u ORDER BY id` },
  { name: 'context after the statements', sql: CONTEXT_SQL },
  { name: 'counts as the caller', sql: 'SELECT (SELECT count(*)::int FROM public.pptc_rows) AS rows, (SELECT count(*)::int FROM public.pptc_other) AS other' },
  { name: 'read visible rows', sql: `SELECT id, label FROM public.pptc_marks ORDER BY id` },
];

async function runMarks(form: Form): Promise<StepOutcome[]> {
  const outcomes = await rolledBack(owner, async (tx) => {
    await setTablesForm(tx, FIXTURE_POLICIES, form);
    // Seeded as the owner, in scan order A, B, A, B.
    await tx.unsafe(`INSERT INTO public.pptc_marks (id, org_id, label) VALUES ${markValues([[1, 'A'], [2, 'B'], [3, 'A'], [4, 'B']])}`);
    await applyContext(tx, ORG_A_GUCS);
    await becomeApp(tx);
    const out: StepOutcome[] = [];
    for (const step of MARK_STEPS) out.push(await runStep(tx, step));
    return out;
  });
  expectOnlyAllowedErrors(`marks, ${form}`, outcomes, []);
  return outcomes;
}

// A trigger that elects system scope and does NOT restore it. Each case is
// its own rolled-back run: the statement starts in the org A context, and the
// only change of scope is the one the trigger makes inside that statement.
const NON_RESTORING_CASES = {
  'insert: org A row, then org B row': `INSERT INTO public.pptc_marks (id, org_id, label) VALUES ${markValues([[5, 'A'], [6, 'B']])} RETURNING ${MARK_COLS}`,
  'insert: org B row first, then org A row': `INSERT INTO public.pptc_marks (id, org_id, label) VALUES ${markValues([[5, 'B'], [6, 'A']])} RETURNING ${MARK_COLS}`,
  'update: scan reaches org A, B, A, B rows': `WITH u AS (UPDATE public.pptc_marks SET label = 'updated' RETURNING ${MARK_COLS}) SELECT * FROM u ORDER BY id`,
} as const;
type NonRestoringCase = keyof typeof NON_RESTORING_CASES;
const NON_RESTORING_CASE_NAMES = Object.keys(NON_RESTORING_CASES) as NonRestoringCase[];

// The one-argument UPDATE expectation depends on the scan meeting the seeded
// rows in insertion order (A, B, A, B) through a plain sequential scan. These
// fail with a clear message when either does not hold. The order is read as
// the owner, who sees every row; the plan as the caller.
async function expectInsertionOrder(tx: TransactionSql): Promise<void> {
  const order = await tx<{ id: string }[]>`SELECT id::text AS id FROM public.pptc_marks ORDER BY ctid`;
  const expectedOrder = [1, 2, 3, 4].map(MARK);
  if (JSON.stringify(order.map((r) => r.id)) !== JSON.stringify(expectedOrder)) {
    throw new Error(`the UPDATE case assumes the seeded rows lie in insertion order ${JSON.stringify(expectedOrder)}; ctid order is ${JSON.stringify(order.map((r) => r.id))}`);
  }
}

async function expectSeqScan(tx: TransactionSql): Promise<void> {
  const plan = (await tx.unsafe<Array<Record<string, string>>>(
    `EXPLAIN (COSTS OFF) UPDATE public.pptc_marks SET label = 'updated'`,
  )).map((r) => r['QUERY PLAN']!);
  const scans = plan.filter((l) => /Scan/.test(l));
  if (scans.length !== 1 || !/Seq Scan on pptc_marks\b/.test(scans[0]!) || plan.some((l) => /Sort/.test(l))) {
    throw new Error(`the UPDATE case assumes a plain sequential scan of pptc_marks; the plan is:\n${plan.join('\n')}`);
  }
}

async function runNonRestoring(form: Form, nonRestoringCase: NonRestoringCase): Promise<StepOutcome[]> {
  const outcomes = await rolledBack(owner, async (tx) => {
    await setTablesForm(tx, FIXTURE_POLICIES, form);
    await tx.unsafe(COUNT_AS_SYSTEM(false));
    await tx.unsafe(`INSERT INTO public.pptc_marks (id, org_id, label) VALUES ${markValues([[1, 'A'], [2, 'B'], [3, 'A'], [4, 'B']])}`);
    const isUpdate = nonRestoringCase === 'update: scan reaches org A, B, A, B rows';
    if (isUpdate) await expectInsertionOrder(tx);
    await applyContext(tx, ORG_A_GUCS);
    await becomeApp(tx);
    if (isUpdate) await expectSeqScan(tx);
    const steps: Step[] = [
      { name: 'context before the statement', sql: CONTEXT_SQL },
      { name: nonRestoringCase, sql: NON_RESTORING_CASES[nonRestoringCase] },
      { name: 'context seen by the next statement', sql: CONTEXT_SQL },
      { name: 'rows the next statement sees', sql: `SELECT id FROM public.pptc_marks ORDER BY id` },
    ];
    const out: StepOutcome[] = [];
    for (const step of steps) out.push(await runStep(tx, step));
    return out;
  });
  expectOnlyAllowedErrors(`non-restoring, ${form}, ${nonRestoringCase}`, outcomes, []);
  return outcomes;
}

// ---------------------------------------------------------------------------
// Real tenants for the shipped triggers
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

async function createTenants(): Promise<Tenants> {
  const partner1 = await createPartner();
  const partner2 = await createPartner();
  const orgA = await createOrganization({ partnerId: partner1.id });
  const orgB = await createOrganization({ partnerId: partner2.id });
  tenantOrgs.push(orgA.id, orgB.id);
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  return {
    partner1: partner1.id,
    partner2: partner2.id,
    orgA: orgA.id,
    orgB: orgB.id,
    deviceA: (await createDevice({ orgId: orgA.id, siteId: siteA.id })).id,
    deviceA2: (await createDevice({ orgId: orgA.id, siteId: siteA.id })).id,
    deviceB: (await createDevice({ orgId: orgB.id, siteId: siteB.id })).id,
  };
}

let tenantOrgs: string[] = [];

// ---------------------------------------------------------------------------
// Shipped SECURITY INVOKER trigger: device_custom_field_values
// ---------------------------------------------------------------------------

const VALUE_POLICIES: Record<string, number> = {
  'public.device_custom_field_values': 4,
  'public.custom_field_definitions': 4,
  'public.devices': 4,
  'public.organizations': 4,
};
const VALUE_TABLES = Object.keys(VALUE_POLICIES);
const COHERENT = 'device_custom_field_values_coherent';

const DEF = { partner1: uuid('0e00', 1), partner2: uuid('0e00', 2), orgA: uuid('0e00', 3), orgB: uuid('0e00', 4) } as const;
const FIELD_KEY: Record<keyof typeof DEF, string> = {
  partner1: 'ppl_partner1_field', partner2: 'ppl_partner2_field', orgA: 'ppl_org_a_field', orgB: 'ppl_org_b_field',
};
const VALUE = (n: number) => uuid('0f00', n);
const VALUE_COLS = 'id, device_id, org_id, field_key, value_text';

// The caller is org A with no current partner, so a partner-wide definition is
// visible to it only through the trigger's system-scope read.
const valueCallerGucs = (t: Tenants): Gucs => ({
  scope: 'organization', orgId: t.orgA, accessibleOrgIds: t.orgA, accessiblePartnerIds: '', currentPartnerId: '', ...NO_USER,
});

function valueSteps(t: Tenants): Step[] {
  const insert = (rows: Array<[number, string, string, keyof typeof DEF]>) =>
    `INSERT INTO public.device_custom_field_values (id, device_id, org_id, definition_id, field_key, value_text) VALUES `
    + rows.map(([n, device, org, def]) => `('${VALUE(n)}', '${device}', '${org}', '${DEF[def]}', '${FIELD_KEY[def]}', 'new')`).join(', ')
    + ` RETURNING ${VALUE_COLS}`;
  return [
    { name: 'insert two values in one statement', sql: insert([[3, t.deviceA, t.orgA, 'partner1'], [4, t.deviceA, t.orgA, 'orgA']]) },
    { name: 'insert a value for another organization device', sql: insert([[5, t.deviceB, t.orgA, 'orgA']]) },
    { name: 'insert a value into another organization', sql: insert([[6, t.deviceB, t.orgB, 'orgB']]) },
    { name: 'insert a valid value and another organization value together', sql: insert([[7, t.deviceA2, t.orgA, 'partner1'], [8, t.deviceB, t.orgB, 'orgB']]) },
    { name: 'update every visible value', sql: `WITH u AS (UPDATE public.device_custom_field_values SET value_text = 'updated' RETURNING ${VALUE_COLS}) SELECT * FROM u ORDER BY id` },
    { name: 'context after the statements', sql: `SELECT public.breeze_current_scope() AS scope, current_setting('breeze.accessible_org_ids', true) AS org_ids` },
    { name: 'read visible values', sql: `SELECT ${VALUE_COLS} FROM public.device_custom_field_values ORDER BY id` },
    { name: 'read visible definitions', sql: `SELECT id FROM public.custom_field_definitions ORDER BY id` },
  ];
}

async function runCustomFields(form: Form, t: Tenants): Promise<StepOutcome[]> {
  const outcomes = await rolledBack(owner, async (tx) => {
    await setTablesForm(tx, VALUE_POLICIES, form);
    // A value write updates its device, which takes the organization's
    // partner-export lock; those locks are taken in ascending id order.
    await tx`SELECT public.breeze_partner_export_lock_orgs_exclusive(${[t.orgA, t.orgB]}::uuid[])`;
    await tx.unsafe(`
      INSERT INTO public.custom_field_definitions (id, org_id, partner_id, name, field_key, type) VALUES
        ('${DEF.partner1}', NULL, '${t.partner1}', 'ppl partner 1', '${FIELD_KEY.partner1}', 'text'),
        ('${DEF.partner2}', NULL, '${t.partner2}', 'ppl partner 2', '${FIELD_KEY.partner2}', 'text'),
        ('${DEF.orgA}', '${t.orgA}', NULL, 'ppl org A', '${FIELD_KEY.orgA}', 'text'),
        ('${DEF.orgB}', '${t.orgB}', NULL, 'ppl org B', '${FIELD_KEY.orgB}', 'text')
    `);
    // Seeded as the owner, in scan order: org A, then org B.
    await tx.unsafe(`
      INSERT INTO public.device_custom_field_values (id, device_id, org_id, definition_id, field_key, value_text) VALUES
        ('${VALUE(1)}', '${t.deviceA2}', '${t.orgA}', '${DEF.orgA}', '${FIELD_KEY.orgA}', 'seeded'),
        ('${VALUE(2)}', '${t.deviceB}', '${t.orgB}', '${DEF.partner2}', '${FIELD_KEY.partner2}', 'seeded')
    `);
    await applyContext(tx, valueCallerGucs(t));
    await becomeApp(tx);
    const out: StepOutcome[] = [];
    for (const step of valueSteps(t)) out.push(await runStep(tx, step));
    return out;
  });
  expectOnlyAllowedErrors(`custom field values, ${form}`, outcomes, [{ sqlstate: 'P0001', constraint: COHERENT }]);
  return outcomes;
}

// ---------------------------------------------------------------------------
// Shipped SECURITY DEFINER trigger: device_group_memberships
// ---------------------------------------------------------------------------

const GROUP = {
  orgA: uuid('0a00', 1),
  orgB: uuid('0a00', 2),
  partner1: uuid('0a00', 3),
  partner2: uuid('0a00', 4),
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

const MEMBER_COLS = 'device_id, group_id, org_id';

function membershipSteps(t: Tenants): Step[] {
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

// Every constraint is checked at the end of each statement: the trigger is
// deferred by default and would otherwise run only at a commit.
async function runMembership(caller: MembershipCaller, form: Form, t: Tenants): Promise<StepOutcome[]> {
  const outcomes = await rolledBack(owner, async (tx) => {
    await setTablesForm(tx, MEMBERSHIP_POLICIES, form);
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
    await becomeApp(tx);
    const out: StepOutcome[] = [];
    for (const step of membershipSteps(t)) out.push(await runStep(tx, step));
    return out;
  });
  expectOnlyAllowedErrors(`${caller}, ${form}`, outcomes, [{ sqlstate: '23503', constraint: OWNER_CHECK }]);
  return outcomes;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('triggers that switch scope inside the caller statement', () => {
  let baseline: CatalogState;
  let withFixtures: CatalogState;

  beforeAll(async () => {
    owner = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    await owner.unsafe(DROP_FIXTURES);
    await deleteLedgerRows(owner, FIXTURE_NAMES);
    baseline = await catalogState(owner);
    await owner.unsafe(CREATE_FIXTURES);
    withFixtures = await catalogState(owner);
    await expectRoles(owner, [...Object.keys(FIXTURE_POLICIES), ...VALUE_TABLES, ...MEMBERSHIP_TABLES]);
  });

  // Every run rolled back: no converted policy, ledger row or fixture row remains.
  afterEach(async () => {
    expect(await catalogState(owner)).toEqual(withFixtures);
    const [marks] = await owner<{ n: number }[]>`SELECT count(*)::int AS n FROM public.pptc_marks`;
    expect(marks!.n).toBe(0);
  });

  afterAll(async () => {
    const problems: string[] = [];
    const step = async (label: string, fn: () => Promise<unknown>) => {
      try { await fn(); } catch (err) { problems.push(`${label}: ${(err as Error).message}`); }
    };
    await step('drop fixtures', () => owner.unsafe(DROP_FIXTURES));
    await step('delete fixture ledger rows', () => deleteLedgerRows(owner, FIXTURE_NAMES));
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

  it('a scope-switching invoker trigger on a multi-row statement gives the same outcome in both policy forms', async () => {
    const seen = { scope_seen: 'system', rows_seen: 6, other_seen: 5 };
    const mark = (n: number, k: Tenant) => ({ id: MARK(n), org_id: ORG[k], ...seen });
    const expected: StepOutcome[] = [
      succeeded('insert three org A rows', [mark(5, 'A'), mark(6, 'A'), mark(7, 'A')]),
      refusedByPolicy('insert with an org B row between org A rows', 'pptc_marks'),
      // The seeded rows are A, B, A, B in scan order: each org B row comes
      // after an org A row whose trigger ran, and is still filtered.
      succeeded('update every visible row', [1, 3, 5, 6, 7].map((n) => mark(n, 'A'))),
      succeeded('context after the statements', [{ scope: 'organization', org_ids: ORG.A }]),
      succeeded('counts as the caller', [{ rows: 3, other: 2 }]),
      succeeded('read visible rows', [1, 3, 5, 6, 7].map((n) => ({ id: MARK(n), label: 'updated' }))),
    ];
    const oldRun = await runMarks('per_row');
    expect(oldRun).toEqual(expected);
    const newRun = await runMarks('per_statement');
    expect(newRun).toEqual(oldRun);
  });

  it.each(NON_RESTORING_CASE_NAMES)('a trigger that does not restore the scope, per policy form: %s', async (nonRestoringCase) => {
    const seen = { scope_seen: 'system', rows_seen: 6, other_seen: 5 };
    const mark = (n: number, k: Tenant) => ({ id: MARK(n), org_id: ORG[k], ...seen });
    const orgA = succeeded('context before the statement', [{ scope: 'organization', org_ids: ORG.A }]);
    const leftChanged = succeeded('context seen by the next statement', [{ scope: 'system', org_ids: ORG.A }]);
    const all = (extra: Array<[number, Tenant]>) =>
      succeeded('rows the next statement sees', [1, 2, 3, 4, ...extra.map(([n]) => n)].sort((x, y) => x - y).map((n) => ({ id: MARK(n) })));
    const expected: Record<NonRestoringCase, Record<Form, StepOutcome[]>> = {
      'insert: org A row, then org B row': {
        per_row: [orgA, succeeded('insert: org A row, then org B row', [mark(5, 'A'), mark(6, 'B')]), leftChanged, all([[5, 'A'], [6, 'B']])],
        per_statement: [orgA, succeeded('insert: org A row, then org B row', [mark(5, 'A'), mark(6, 'B')]), leftChanged, all([[5, 'A'], [6, 'B']])],
      },
      'insert: org B row first, then org A row': {
        per_row: [orgA, succeeded('insert: org B row first, then org A row', [mark(5, 'B'), mark(6, 'A')]), leftChanged, all([[5, 'B'], [6, 'A']])],
        per_statement: [orgA, succeeded('insert: org B row first, then org A row', [mark(5, 'B'), mark(6, 'A')]), leftChanged, all([[5, 'B'], [6, 'A']])],
      },
      'update: scan reaches org A, B, A, B rows': {
        per_row: [orgA, succeeded('update: scan reaches org A, B, A, B rows', [mark(1, 'A'), mark(2, 'B'), mark(3, 'A'), mark(4, 'B')]), leftChanged, all([])],
        per_statement: [orgA, succeeded('update: scan reaches org A, B, A, B rows', [mark(1, 'A'), mark(3, 'A')]), leftChanged, all([])],
      },
    };
    // Inserts: each row's BEFORE trigger runs before that row's WITH CHECK, and
    // the statement-context form reads the context at the first WITH CHECK, so
    // both forms check every row (the first one included) in system scope.
    // Update: USING is evaluated at the scan, before the first row's trigger;
    // the statement-context form keeps org A for the whole scan, the
    // one-argument form reads system scope from the second row on.
    // In every case the next statement starts in the system scope the trigger left changed.
    const runs = { per_row: await runNonRestoring('per_row', nonRestoringCase), per_statement: await runNonRestoring('per_statement', nonRestoringCase) };
    expect(runs).toEqual(expected[nonRestoringCase]);
  });

  it('the shipped custom field value trigger gives the same outcome in both policy forms', async () => {
    const t = await createTenants();
    const value = (n: number, device: string, org: string, def: keyof typeof DEF, text: string) =>
      ({ id: VALUE(n), device_id: device, org_id: org, field_key: FIELD_KEY[def], value_text: text });
    const expected: StepOutcome[] = [
      succeeded('insert two values in one statement', [
        value(3, t.deviceA, t.orgA, 'partner1', 'new'), value(4, t.deviceA, t.orgA, 'orgA', 'new'),
      ]),
      {
        step: 'insert a value for another organization device', rows: [], rowCount: null, sqlstate: 'P0001', constraint: COHERENT,
        message: `device ${t.deviceB} does not belong to organization ${t.orgA}`,
      },
      refusedByPolicy('insert a value into another organization', 'device_custom_field_values'),
      refusedByPolicy('insert a valid value and another organization value together', 'device_custom_field_values'),
      // Seeded rows in scan order: org A, then org B.
      succeeded('update every visible value', ([
        value(1, t.deviceA2, t.orgA, 'orgA', 'updated'),
        value(3, t.deviceA, t.orgA, 'partner1', 'updated'),
        value(4, t.deviceA, t.orgA, 'orgA', 'updated'),
      ])),
      succeeded('context after the statements', [{ scope: 'organization', org_ids: t.orgA }]),
      succeeded('read visible values', [
        value(1, t.deviceA2, t.orgA, 'orgA', 'updated'),
        value(3, t.deviceA, t.orgA, 'partner1', 'updated'),
        value(4, t.deviceA, t.orgA, 'orgA', 'updated'),
      ]),
      // Without the trigger's system scope the caller sees only its own
      // organization's definition.
      succeeded('read visible definitions', [{ id: DEF.orgA }]),
    ];
    const oldRun = await runCustomFields('per_row', t);
    expect(oldRun).toEqual(expected);
    const newRun = await runCustomFields('per_statement', t);
    expect(newRun).toEqual(oldRun);
  });

  it('the scope-switching membership trigger gives the same outcome in both policy forms', async () => {
    const t = await createTenants();
    const refused = (step: string, orgId: string, groupId: string): StepOutcome => ({
      step, rows: [], rowCount: null, sqlstate: '23503', constraint: OWNER_CHECK,
      message: `device group membership org ${orgId} does not belong to the owner of group ${groupId}`,
    });
    const member = (device: string, group: string, org: string): Row => ({ device_id: device, group_id: group, org_id: org });
    const sortRows = (rows: Row[]) => [...rows].sort((x, y) =>
      `${x.device_id} ${x.group_id}`.localeCompare(`${y.device_id} ${y.group_id}`));

    const expected: Record<MembershipCaller, StepOutcome[]> = {
      'org A': [
        succeeded('insert into own organization group', [member(t.deviceA, GROUP.orgA, t.orgA)]),
        refused('insert into another organization group', t.orgA, GROUP.orgB),
        succeeded('insert into own partner group', [member(t.deviceA, GROUP.partner1, t.orgA)]),
        refused('insert into another partner group', t.orgA, GROUP.partner2),
        refused('insert a valid and a cross-owner row together', t.orgA, GROUP.orgB),
        refusedByPolicy('insert org B device into org B group', 'device_group_memberships'),
        succeeded('context after the inserts', [{ scope: 'organization', org_ids: t.orgA, partner_ids: '' }]),
        succeeded('read memberships', sortRows([member(t.deviceA, GROUP.orgA, t.orgA), member(t.deviceA, GROUP.partner1, t.orgA)])),
        succeeded('read organizations', [{ id: t.orgA }]),
      ],
      'partner list {A,B}': [
        succeeded('insert into own organization group', [member(t.deviceA, GROUP.orgA, t.orgA)]),
        refused('insert into another organization group', t.orgA, GROUP.orgB),
        succeeded('insert into own partner group', [member(t.deviceA, GROUP.partner1, t.orgA)]),
        refused('insert into another partner group', t.orgA, GROUP.partner2),
        refused('insert a valid and a cross-owner row together', t.orgA, GROUP.orgB),
        succeeded('insert org B device into org B group', [member(t.deviceB, GROUP.orgB, t.orgB)]),
        succeeded('context after the inserts', [{ scope: 'partner', org_ids: `${t.orgA},${t.orgB}`, partner_ids: t.partner1 }]),
        succeeded('read memberships', sortRows([
          member(t.deviceA, GROUP.orgA, t.orgA),
          member(t.deviceA, GROUP.partner1, t.orgA),
          member(t.deviceB, GROUP.orgB, t.orgB),
        ])),
        succeeded('read organizations', [t.orgA, t.orgB].sort().map((id) => ({ id }))),
      ],
    };

    for (const caller of Object.keys(expected) as MembershipCaller[]) {
      const oldRun = await runMembership(caller, 'per_row', t);
      expect(oldRun, caller).toEqual(expected[caller]);
      const newRun = await runMembership(caller, 'per_statement', t);
      expect(newRun, caller).toEqual(oldRun);
    }
  });
});
