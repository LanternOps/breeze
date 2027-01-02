/**
 * Every command on every table with row security can still be planned by the
 * application role once the org-access policies evaluate the caller's tenant
 * context once per statement. The whole-catalog test commits that conversion
 * of every policy in the test database, plans every command before and after,
 * then converts back the tables it converted, removes the ledger rows it
 * created, and proves the stored policy text and the ledger are as it found
 * them.
 */
import './setup';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import postgres, { type Sql } from 'postgres';
import {
  PLAN_SWEEP_ORG_ID,
  planOnlySweep,
  planSweepRegressions,
  repeatPasses,
  unexpectedPlanErrors,
  type PlanSweepRow,
} from '../../db/policyPredicatePlanSweep';
import { PolicyPredicateCheckError } from '../../db/policyPredicateChecks';
import {
  catalogState, dependentRelations, ONE_ARG, saveLedgerRows, THREE_ARG, type Relation,
} from './policyPredicateCatalog';

const DATABASE_URL = process.env.DATABASE_URL!;
const APP_ROLE = 'breeze_app';

// Two tables whose policies read each other, and one whose policy reads
// nothing else.
const LOOP_A = 'pprs_loop_a';
const LOOP_B = 'pprs_loop_b';
const PLAIN = 'pprs_plain';
// No privilege for the application role: one policy reads its own table,
// the other reads nothing else.
const NO_RIGHTS_LOOP = 'pprs_no_rights_loop';
const NO_RIGHTS_PLAIN = 'pprs_no_rights_plain';
// Held by another session while it is swept.
const LOCKED = 'pprs_locked';
// Owned by the application role.
const OWNED = 'pprs_owned';
// Its policy calls CONTEXT_PROBE, which the planner evaluates and which
// raises an error naming the role and tenant context it sees.
const PROBED = 'pprs_context_probed';
const CONTEXT_PROBE = 'public.pprs_context_probe()';
const FIXTURES = [LOOP_A, LOOP_B, PLAIN, NO_RIGHTS_LOOP, NO_RIGHTS_PLAIN, LOCKED, OWNED, PROBED];
const qualify = (tables: string[]) => tables.map((t) => `public.${t}`);

// Policies for a role other than the application role, which the sweep never
// applies, each with its command, kind, roles and both expressions. An exact
// list: each entry reads no table, so it cannot recurse. The catalog search
// function's owner reads the price table through this one and applies the
// tenant predicate itself.
const KNOWN_OTHER_ROLE_POLICIES = [
  'public.td_synnex_price_availability td_synnex_pa_search_fn FOR SELECT AS PERMISSIVE TO {breeze_search} USING (true) WITH CHECK ()',
];

const COMMANDS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;
const CONTEXTS = ['organization', 'system'] as const;

interface LedgerKey { table_schema: string; table_name: string; policy_name: string }

// Runs the procedure on its own session, as a top-level statement outside
// any transaction block.
async function converge(tables: string, form: 'per_statement' | 'per_row'): Promise<void> {
  const client = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await client.unsafe(
      `CALL public.breeze_policy_predicates_converge(${tables}, '${form}', interval '2 minutes')`,
    );
  } finally {
    await client.end();
  }
}

const oidArray = (relations: Relation[]) =>
  `ARRAY[${relations.map((r) => String(r.oid)).join(', ')}]::oid[]::regclass[]`;

async function ledgerKeys(client: Sql): Promise<LedgerKey[]> {
  return client.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    return tx<LedgerKey[]>`
      SELECT table_schema, table_name, policy_name FROM public.breeze_policy_predicate_ledger
       ORDER BY 1, 2, 3
    `;
  });
}

// Deletes every ledger row whose key is not in keep.
async function deleteLedgerRowsExcept(client: Sql, keep: LedgerKey[]): Promise<number> {
  return client.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    const deleted = await tx`
      DELETE FROM public.breeze_policy_predicate_ledger l
       WHERE (l.table_schema, l.table_name, l.policy_name) NOT IN (
         SELECT * FROM unnest(${keep.map((k) => k.table_schema)}::text[],
                              ${keep.map((k) => k.table_name)}::text[],
                              ${keep.map((k) => k.policy_name)}::text[]))
    `;
    return deleted.count;
  });
}

// Each step runs whatever the others do; their errors are raised together.
async function dropFixtures(client: Sql): Promise<void> {
  const errors: unknown[] = [];
  const step = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (err) {
      errors.push(err);
    }
  };
  await step(() => client.unsafe(`DROP TABLE IF EXISTS ${qualify(FIXTURES).join(', ')}`));
  await step(() => client.unsafe(`DROP FUNCTION IF EXISTS ${CONTEXT_PROBE}`));
  await step(() => client.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    await tx`
      DELETE FROM public.breeze_policy_predicate_ledger
       WHERE table_schema = 'public' AND table_name = ANY (${FIXTURES}::text[])
    `;
  }));
  if (errors.length > 0) {
    throw new AggregateError(errors, `fixture cleanup failed: ${errors.map(String).join('; ')}`);
  }
}

// Relations with row security outside schema public, and every policy that
// is for a role other than the application role (or PUBLIC).
async function outsideTheSweep(client: Sql): Promise<{ elsewhere: string[]; otherRoles: string[] }> {
  const elsewhere = await client<{ relation: string }[]>`
    SELECT format('%I.%I', n.nspname, c.relname) AS relation
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relrowsecurity AND n.nspname <> 'public'
     ORDER BY 1
  `;
  const otherRoles = await client<{ policy: string }[]>`
    SELECT format('%I.%I %I FOR %s AS %s TO %s USING (%s) WITH CHECK (%s)',
                  n.nspname, c.relname, p.polname,
                  CASE p.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE'
                                WHEN 'd' THEN 'DELETE' WHEN '*' THEN 'ALL' ELSE p.polcmd::text END,
                  CASE WHEN p.polpermissive THEN 'PERMISSIVE' ELSE 'RESTRICTIVE' END,
                  p.polroles::regrole[]::text,
                  coalesce(pg_get_expr(p.polqual, p.polrelid), ''),
                  coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '')) AS policy
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT (p.polroles = ARRAY[0]::oid[] OR p.polroles = ARRAY[${APP_ROLE}::regrole::oid])
     ORDER BY 1
  `;
  return { elsewhere: elsewhere.map((r) => r.relation), otherRoles: otherRoles.map((r) => r.policy) };
}

// Every row whose error is not a missing privilege, as
// "table command context sqlstate".
const unexpectedErrorList = (rows: PlanSweepRow[]) =>
  unexpectedPlanErrors(rows).map((r) => `${r.table} ${r.command} ${r.context} ${r.sqlstate}`);

const unplannedList = (rows: PlanSweepRow[]) =>
  rows.filter((r) => r.unplanned !== null).map((r) => `${r.table} ${r.command} ${r.context} ${r.unplanned}`);

const outcome = (r: PlanSweepRow) => [r.table, r.command, r.context, r.sqlstate, r.unplanned];

// One expected outcome per command and context for each table.
const everyRow = (tables: string[], sqlstate: (table: string) => string | null, unplanned: string | null = null) =>
  tables.flatMap((t) => COMMANDS.flatMap((command) => CONTEXTS.map((context) =>
    [`public.${t}`, command, context, sqlstate(t), unplanned])));

const seconds = (since: number) => Number(((performance.now() - since) / 1000).toFixed(1));

// The procedure gives up on a table it cannot lock within its short waits,
// for example one that autovacuum holds for a moment, so a conversion or a
// restore runs again over what it left.
const CONVERT_PASSES = 2;
const RESTORE_PASSES = 5;
const PASS_PAUSE_MS = 1_000;

function tally(rows: PlanSweepRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of rows) {
    const key = r.unplanned ? `unplanned: ${r.unplanned}` : (r.sqlstate ?? 'planned');
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

describe('plan-only sweep of every command on every table with row security', () => {
  let owner: Sql;

  beforeAll(async () => {
    owner = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    await dropFixtures(owner);
  });

  afterAll(async () => {
    try {
      await dropFixtures(owner);
    } finally {
      await owner.end();
    }
  });

  it('reports a policy that reads its own table through another table\'s policy', async () => {
    try {
      await owner.unsafe(`
        CREATE TABLE public.${LOOP_A} (id integer, org_id uuid);
        CREATE TABLE public.${LOOP_B} (id integer, org_id uuid);
        CREATE TABLE public.${PLAIN} (id integer, org_id uuid);
        ALTER TABLE public.${LOOP_A} ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.${LOOP_B} ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.${PLAIN} ENABLE ROW LEVEL SECURITY;
        CREATE POLICY reads_b ON public.${LOOP_A}
          USING (public.breeze_has_org_access(org_id) AND EXISTS (SELECT 1 FROM public.${LOOP_B}));
        CREATE POLICY reads_a ON public.${LOOP_B}
          USING (public.breeze_has_org_access(org_id) AND EXISTS (SELECT 1 FROM public.${LOOP_A}));
        CREATE POLICY own_org ON public.${PLAIN} USING (public.breeze_has_org_access(org_id));
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.${LOOP_A}, public.${LOOP_B}, public.${PLAIN} TO ${APP_ROLE};
      `);
      await converge(`ARRAY[${qualify([LOOP_A, LOOP_B, PLAIN]).map((t) => `'${t}'::regclass`).join(', ')}]`, 'per_statement');
      const converted = (await dependentRelations(owner, THREE_ARG)).map((r) => r.name);
      expect(converted).toEqual(expect.arrayContaining(qualify([LOOP_A, LOOP_B, PLAIN])));

      const rows = await planOnlySweep(owner, { appRole: APP_ROLE, tables: qualify([LOOP_A, LOOP_B, PLAIN]) });

      const expected = everyRow([LOOP_A, LOOP_B, PLAIN], (t) => (t === PLAIN ? null : '42P17'));
      expect(rows.map(outcome).sort()).toEqual(expected.sort());
      expect(rows.filter((r) => r.sqlstate === '42P17').every((r) => /infinite recursion/.test(r.message ?? '')))
        .toBe(true);
    } finally {
      await dropFixtures(owner);
    }
  });

  it('reports a recursion, not the missing privilege, on a table the application role may not use', async () => {
    try {
      await owner.unsafe(`
        CREATE TABLE public.${NO_RIGHTS_LOOP} (id integer, org_id uuid);
        CREATE TABLE public.${NO_RIGHTS_PLAIN} (id integer, org_id uuid);
        ALTER TABLE public.${NO_RIGHTS_LOOP} ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.${NO_RIGHTS_PLAIN} ENABLE ROW LEVEL SECURITY;
        CREATE POLICY reads_itself ON public.${NO_RIGHTS_LOOP}
          USING (public.breeze_has_org_access(org_id) AND EXISTS (SELECT 1 FROM public.${NO_RIGHTS_LOOP}));
        CREATE POLICY own_org ON public.${NO_RIGHTS_PLAIN} USING (public.breeze_has_org_access(org_id));
        REVOKE ALL ON public.${NO_RIGHTS_LOOP}, public.${NO_RIGHTS_PLAIN} FROM PUBLIC, ${APP_ROLE};
      `);
      await converge(`ARRAY[${qualify([NO_RIGHTS_LOOP, NO_RIGHTS_PLAIN]).map((t) => `'${t}'::regclass`).join(', ')}]`, 'per_statement');
      const converted = (await dependentRelations(owner, THREE_ARG)).map((r) => r.name);
      expect(converted).toEqual(expect.arrayContaining(qualify([NO_RIGHTS_LOOP, NO_RIGHTS_PLAIN])));

      const rows = await planOnlySweep(owner, { appRole: APP_ROLE, tables: qualify([NO_RIGHTS_LOOP, NO_RIGHTS_PLAIN]) });

      const expected = everyRow([NO_RIGHTS_LOOP, NO_RIGHTS_PLAIN], (t) => (t === NO_RIGHTS_LOOP ? '42P17' : '42501'));
      expect(rows.map(outcome).sort()).toEqual(expected.sort());
    } finally {
      await dropFixtures(owner);
    }
  });

  it('a table another session holds is an error the whole-catalog check does not accept', async () => {
    await owner.unsafe(`
      CREATE TABLE public.${LOCKED} (id integer, org_id uuid);
      ALTER TABLE public.${LOCKED} ENABLE ROW LEVEL SECURITY;
      CREATE POLICY own_org ON public.${LOCKED} USING (public.breeze_has_org_access(org_id));
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.${LOCKED} TO ${APP_ROLE};
    `);
    const holder = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holding = holder.begin(async (tx) => {
      await tx.unsafe(`LOCK TABLE ONLY public.${LOCKED} IN ACCESS EXCLUSIVE MODE`);
      locked();
      await released;
    });
    try {
      // The holder can only end before the release by failing.
      await Promise.race([isLocked, holding]);
      const rows = await planOnlySweep(owner, { appRole: APP_ROLE, tables: qualify([LOCKED]) });
      expect(rows.map(outcome).sort()).toEqual(everyRow([LOCKED], () => '55P03').sort());
      // The same rows in two sweeps are no regression; the check of the
      // whole-catalog test lists them.
      expect(planSweepRegressions(rows, rows)).toEqual([]);
      expect(unexpectedErrorList(rows)).toHaveLength(COMMANDS.length * CONTEXTS.length);
      expect(unexpectedErrorList(rows)).toContain(`public.${LOCKED} SELECT organization 55P03`);
    } finally {
      release();
      try {
        await holding;
      } finally {
        try {
          await holder.end();
        } finally {
          await dropFixtures(owner);
        }
      }
    }
  }, 60_000);

  it('marks a table the application role owns without forced row security, and plans it once forced', async () => {
    try {
      await owner.unsafe(`
        CREATE TABLE public.${OWNED} (id integer, org_id uuid);
        ALTER TABLE public.${OWNED} ENABLE ROW LEVEL SECURITY;
        CREATE POLICY own_org ON public.${OWNED} USING (public.breeze_has_org_access(org_id));
        ALTER TABLE public.${OWNED} OWNER TO ${APP_ROLE};
      `);
      const unforced = await planOnlySweep(owner, { appRole: APP_ROLE, tables: qualify([OWNED]) });
      expect(unforced.map(outcome).sort()).toEqual(everyRow([OWNED], () => null, 'owner_without_force').sort());

      await owner.unsafe(`ALTER TABLE public.${OWNED} FORCE ROW LEVEL SECURITY`);
      const forced = await planOnlySweep(owner, { appRole: APP_ROLE, tables: qualify([OWNED]) });
      expect(forced.map(outcome).sort()).toEqual(everyRow([OWNED], () => null).sort());
    } finally {
      await dropFixtures(owner);
    }
  });

  it('plans each row as the application role under the tenant context the row names', async () => {
    try {
      // IMMUTABLE with no argument, so the planner evaluates it while it
      // plans; it never returns.
      await owner.unsafe(`
        CREATE FUNCTION ${CONTEXT_PROBE} RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $fn$
        BEGIN
          RAISE EXCEPTION USING ERRCODE = 'PPX01', MESSAGE = format('role=%s scope=%s orgs=%s',
            current_user, current_setting('breeze.scope', true), current_setting('breeze.accessible_org_ids', true));
        END
        $fn$;
        CREATE TABLE public.${PROBED} (id integer, org_id uuid);
        ALTER TABLE public.${PROBED} ENABLE ROW LEVEL SECURITY;
        CREATE POLICY probe ON public.${PROBED} USING (${CONTEXT_PROBE});
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.${PROBED} TO ${APP_ROLE};
      `);
      const rows = await planOnlySweep(owner, { appRole: APP_ROLE, tables: qualify([PROBED]) });
      const seen = rows.map((r) => [r.command, r.context, r.sqlstate, r.message]);
      const expected = COMMANDS.flatMap((command) => [
        [command, 'organization', 'PPX01', `role=${APP_ROLE} scope=organization orgs=${PLAN_SWEEP_ORG_ID}`],
        [command, 'system', 'PPX01', `role=${APP_ROLE} scope=system orgs=*`],
      ]);
      expect(seen).toEqual(expected);
    } finally {
      await dropFixtures(owner);
    }
  });

  it('refuses a role that row security does not apply to', async () => {
    const [me] = await owner<{ name: string }[]>`SELECT current_user AS name`;
    const refusal = planOnlySweep(owner, { appRole: me!.name, tables: ['public.devices'] });
    await expect(refusal).rejects.toBeInstanceOf(PolicyPredicateCheckError);
    await expect(refusal).rejects.toThrow(/row security does not apply/);
  });

  it('every table with row security is in schema public and every other-role policy is pinned', async () => {
    expect(await outsideTheSweep(owner)).toEqual({ elsewhere: [], otherRoles: KNOWN_OTHER_ROLE_POLICIES });
  });

  it.each([
    ['organizations, device_custom_field_values and device_patches',
      ['public.devices', 'public.organizations', 'public.device_custom_field_values', 'public.device_patches'], []],
    // Swept with the tables whose policies read one of them.
    ['the network asset tables', [
      'public.discovered_assets', 'public.snmp_devices', 'public.network_monitors', 'public.discovery_jobs',
      'public.discovery_profiles', 'public.sites',
    ], ['public.snmp_alert_thresholds', 'public.network_monitor_alert_rules']],
    ['alerts, tickets and device_vulnerabilities', ['public.alerts', 'public.tickets', 'public.device_vulnerabilities'], [
      'public.alert_notifications', 'public.alert_correlations', 'public.push_notifications',
      'public.ticket_comments', 'public.psa_ticket_mappings',
    ]],
    ['the device detail tables', [
      'public.device_hardware', 'public.device_network', 'public.device_group_memberships', 'public.remote_sessions',
      'public.security_status', 'public.script_executions', 'public.device_reliability',
    ], []],
    ['user_notifications', ['public.user_notifications'], []],
    ['the security and backup tables', [
      'public.security_posture_snapshots', 'public.security_threats', 'public.backup_jobs',
      'public.elevation_requests', 'public.sensitive_data_findings', 'public.security_agent_device_status',
      'public.automation_policy_compliance', 'public.device_patch_compliance', 'public.ai_agent_runs',
      'public.device_software_inventory_state',
    ], []],
  ] as Array<[string, string[], string[]]>)('every command on %s plans in both forms', async (_name, tables, readers) => {
    const listed = (await owner<{ t: string }[]>`
      SELECT format('%I.%I', n.nspname, c.relname) AS t
        FROM unnest(public.breeze_policy_predicate_canary_tables()) AS l(oid)
        JOIN pg_catalog.pg_class c ON c.oid = l.oid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`).map((r) => r.t);
    expect(listed).toEqual(expect.arrayContaining(tables));

    const initial = await catalogState(owner);
    const restoreLedger = await saveLedgerRows(owner, tables.map((t) => t.replace('public.', '')));
    const startedOneArg = new Set((await dependentRelations(owner, ONE_ARG)).map((r) => r.name));
    const list = `ARRAY[${tables.map((t) => `'${t}'`).join(', ')}]::regclass[]`;
    const formOf = async (): Promise<Record<string, string>> => {
      const one = new Set((await dependentRelations(owner, ONE_ARG)).map((r) => r.name));
      const three = new Set((await dependentRelations(owner, THREE_ARG)).map((r) => r.name));
      return Object.fromEntries(tables.map((t) => [t, one.has(t) && !three.has(t) ? 'one' : three.has(t) && !one.has(t) ? 'three' : 'mixed']));
    };
    try {
      await converge(list, 'per_row');
      expect(await formOf()).toEqual(Object.fromEntries(tables.map((t) => [t, 'one'])));
      const before = await planOnlySweep(owner, { appRole: APP_ROLE, tables: [...tables, ...readers] });
      await converge(list, 'per_statement');
      expect(await formOf()).toEqual(Object.fromEntries(tables.map((t) => [t, 'three'])));
      const after = await planOnlySweep(owner, { appRole: APP_ROLE, tables: [...tables, ...readers] });

      expect(before.length).toBe((tables.length + readers.length) * COMMANDS.length * CONTEXTS.length);
      expect(after.length).toBe(before.length);
      expect(unplannedList(before)).toEqual([]);
      expect(unexpectedErrorList(before)).toEqual([]);
      expect(unplannedList(after)).toEqual([]);
      expect(unexpectedErrorList(after)).toEqual([]);
      expect(planSweepRegressions(before, after)).toEqual([]);
      expect(after.map(outcome)).toEqual(before.map(outcome));
    } finally {
      // Back to the form each table had when the test began.
      const asList = (ts: string[]) => `ARRAY[${ts.map((t) => `'${t}'`).join(', ')}]::regclass[]`;
      const toOne = tables.filter((t) => startedOneArg.has(t));
      const toThree = tables.filter((t) => !startedOneArg.has(t));
      if (toOne.length > 0) await converge(asList(toOne), 'per_row');
      if (toThree.length > 0) await converge(asList(toThree), 'per_statement');
      await restoreLedger();
      expect(await catalogState(owner)).toEqual(initial);
    }
  }, 120_000);

  it('no command on any protected table fails to plan after conversion that planned before', async ({ task }) => {
    // The sweep's numbers, for a JSON reporter (meta of this test).
    const summary = task.meta as Record<string, unknown>;
    const initial = await catalogState(owner);
    const initialLedgerKeys = await ledgerKeys(owner);
    // Relations a conversion will change: those with a policy on the
    // one-argument helper. Relations already in the statement-context form
    // are left as they are.
    const oneArgBefore = await dependentRelations(owner, ONE_ARG);
    // Counted from pg_tables, independently of the sweep's own relation query.
    const [counted] = await owner<{ expected_tables: number }[]>`
      SELECT count(*)::int AS expected_tables FROM pg_catalog.pg_tables
       WHERE schemaname = 'public' AND rowsecurity
    `;
    const expectedTables = counted!.expected_tables;

    let started = performance.now();
    const before = await planOnlySweep(owner, { appRole: APP_ROLE });
    const beforeSeconds = seconds(started);
    const sweptTables = new Set(before.map((r) => r.table)).size;
    summary.before = { sweptTables, expectedTables, rows: before.length, outcomes: tally(before) };

    // Checked before anything is converted: a failure here leaves the
    // database untouched. The sweep covered every table with row security,
    // every command in both contexts; every row reached the policy rewrite
    // (none unplanned, and the only error accepted is a missing privilege,
    // raised after the policies are applied); and nothing with row security
    // lies outside what the sweep plans.
    expect(sweptTables).toBe(expectedTables);
    expect(before.length).toBe(expectedTables * COMMANDS.length * CONTEXTS.length);
    expect(tally(before).planned).toBeGreaterThan(expectedTables * 4);
    expect(unplannedList(before)).toEqual([]);
    expect(unexpectedErrorList(before)).toEqual([]);
    expect(await outsideTheSweep(owner)).toEqual({ elsewhere: [], otherRoles: KNOWN_OTHER_ROLE_POLICIES });

    // The tables the conversion changed: those that had a policy on the
    // one-argument helper and now have none.
    const changedRelations = async (): Promise<Relation[]> => {
      const stillOneArg = new Set((await dependentRelations(owner, ONE_ARG)).map((r) => r.oid));
      return oneArgBefore.filter((r) => !stillOneArg.has(r.oid));
    };

    // The tables of oneArgBefore the conversion has not changed yet.
    const unconverted = async (): Promise<Relation[]> => {
      const changed = new Set((await changedRelations()).map((r) => r.oid));
      return oneArgBefore.filter((r) => !changed.has(r.oid));
    };

    let converted: Relation[] = [];
    let failure: unknown;
    const timings: Record<string, number> = { sweepBefore: beforeSeconds };
    try {
      started = performance.now();
      // The whole catalog, then once more over the tables it skipped.
      const conversion = await repeatPasses({
        left: unconverted,
        pass: (left, index) => converge(index === 0 ? 'NULL' : oidArray(left), 'per_statement'),
        maxPasses: CONVERT_PASSES,
        pauseMs: PASS_PAUSE_MS,
      });
      timings.convert = seconds(started);
      timings.convertPasses = conversion.passes;
      converted = await changedRelations();
      const notConverted = conversion.left.map((r) => r.name);

      started = performance.now();
      const after = await planOnlySweep(owner, { appRole: APP_ROLE });
      timings.sweepAfter = seconds(started);

      const regressions = planSweepRegressions(before, after);
      const recursion = after.filter((r) => r.sqlstate === '42P17')
        .map((r) => ({ table: r.table, command: r.command, context: r.context, message: r.message }));
      summary.sweep = {
        sweptTables, expectedTables, rowsBefore: before.length, rowsAfter: after.length,
        converted: converted.length, notConverted, before: tally(before), after: tally(after),
        regressions: regressions.length, recursion: recursion.length,
        // A sample of the errors other than 42501 before conversion.
        otherErrorsBefore: before.filter((r) => r.sqlstate !== null && r.sqlstate !== '42501').slice(0, 50)
          .map((r) => `${r.table} ${r.command} ${r.context} ${r.sqlstate}: ${r.message}`),
      };

      // The conversion happened, and the sweep after it is as complete as
      // the one before.
      expect(notConverted).toEqual([]);
      expect(converted.length).toBeGreaterThan(500);
      expect(after.length).toBe(before.length);
      expect(new Set(after.map((r) => r.table)).size).toBe(expectedTables);
      expect(unplannedList(after)).toEqual([]);
      expect(unexpectedErrorList(after)).toEqual([]);

      expect(regressions).toEqual([]);
      expect(recursion).toEqual([]);
    } catch (err) {
      failure = err;
    }

    // Convert back only what this file converted, remove the ledger rows it
    // created, and prove the stored policies and the ledger are as found.
    const restoreProblems: string[] = [];
    try {
      // Read again, in case the conversion stopped part way.
      converted = await changedRelations();
      const convertedOids = new Set(converted.map((r) => r.oid));
      const stillConverted = async (): Promise<Relation[]> =>
        (await dependentRelations(owner, THREE_ARG)).filter((r) => convertedOids.has(r.oid));
      started = performance.now();
      const restore = await repeatPasses({
        left: stillConverted,
        pass: (left) => converge(oidArray(left), 'per_row'),
        maxPasses: RESTORE_PASSES,
        pauseMs: PASS_PAUSE_MS,
      });
      timings.restore = seconds(started);
      timings.restorePasses = restore.passes;
      const deleted = await deleteLedgerRowsExcept(owner, initialLedgerKeys);
      const leftConverted = await stillConverted();
      const final = await catalogState(owner);
      summary.restore = { timings, ledgerRowsDeleted: deleted, restored: converted.length };
      if (leftConverted.length > 0) {
        restoreProblems.push(`still in the statement-context form: ${leftConverted.map((r) => r.name).join(', ')}`);
      }
      if (final.policyText !== initial.policyText) restoreProblems.push('the stored policy text differs from the start');
      if (final.ledger !== initial.ledger) restoreProblems.push('the ledger differs from the start');
      if (final.oneArg !== initial.oneArg || final.threeArg !== initial.threeArg) {
        restoreProblems.push(
          `dependent policies were ${initial.oneArg}/${initial.threeArg} (one/three arguments), now ${final.oneArg}/${final.threeArg}`,
        );
      }
    } catch (err) {
      restoreProblems.push(`the restore failed: ${String(err)}`);
    }

    if (restoreProblems.length > 0) {
      throw new Error(
        `the test did not leave the database as it found it: ${restoreProblems.join('; ')}`
        + (failure === undefined ? '' : `; the sweep also failed: ${String(failure)}`),
      );
    }
    if (failure !== undefined) throw failure;
  }, 900_000);
});
