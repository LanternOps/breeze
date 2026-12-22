/**
 * The three-argument `breeze_has_org_access(target, caller_scope, caller_org_ids)`
 * lets a policy pass the caller's tenant context as two scalar subqueries, so
 * PostgreSQL evaluates the caller's tenant context once per statement.
 *
 * This file proves the new form answers exactly like the one-argument helper
 * on every combination of scope and organization-list settings, that the
 * planner inlines it into a plain filter over the two lookups, and that it
 * carries the same privileges and function attributes the policies rely on.
 */
import './setup';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import postgres, { type Sql } from 'postgres';
import { getTestDb } from './setup';
import { applyContext, NO_USER, rolledBack, type Gucs } from './policyPredicateContextHelpers';

const DATABASE_URL = process.env.DATABASE_URL;
const DATABASE_URL_APP = process.env.DATABASE_URL_APP;
const describeIf = DATABASE_URL && DATABASE_URL_APP ? describe : describe.skip;

const X = '7d1c2a4e-5b3f-4c8d-9e0a-1f2b3c4d5e6f';
const Z = 'a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d';

const UNSET = Symbol('unset');
type Setting = string | typeof UNSET;

const SCOPES: Setting[] = [UNSET, '', 'system', 'organization', 'partner', 'none', 'bogus'];
const LISTS: Setting[] = [
  UNSET,
  '',
  '*',
  X,
  `${X},${Z}`,
  `${Z},${X}`,
  Z,
  `${X},not-a-uuid`,
  X.toUpperCase(),
  `${X},`,
  ` ${X}`,
  `${X},${X}`,
];
const TARGETS: Array<string | null> = [X, Z, null];

type CaseRow = { target: string | null; old: boolean | null; new: boolean | null };

interface PlanShape {
  filterLine: string;
  /** Each InitPlan's output parameter as the plan prints it, with the expression it computes. */
  initPlans: Array<{ param: string; output: string }>;
}

// PostgreSQL 16 prints `InitPlan 1 (returns $0)` and refers to `$0`; later
// versions print `InitPlan 1` and refer to `(InitPlan 1).col1`. Only a plan
// node line (one that starts with `InitPlan`) counts as an InitPlan; on 17
// and later the Filter line names them too.
function parsePlan(lines: string[]): PlanShape {
  const initPlans: PlanShape['initPlans'] = [];
  lines.forEach((line, i) => {
    const m = /^\s*InitPlan (\d+)(?: \(returns (\$\d+)\))?\s*$/.exec(line);
    if (!m) return;
    const output = lines.slice(i + 1).find((l) => l.trim().startsWith('Output:')) ?? '';
    initPlans.push({ param: m[2] ?? `(InitPlan ${m[1]}).col1`, output });
  });
  return { filterLine: lines.find((l) => l.trim().startsWith('Filter:')) ?? '', initPlans };
}

async function planShape(client: Sql, table: string): Promise<PlanShape> {
  const rows = await client.unsafe<Array<Record<string, string>>>(
    `EXPLAIN (VERBOSE, COSTS OFF) SELECT count(*) FROM public.${table}`,
  );
  return parsePlan(rows.map((r) => r['QUERY PLAN']!));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The Filter reads the scope and the org list from the two InitPlans, and
// calls neither the helper nor the list function itself.
function expectInlined({ filterLine, initPlans }: PlanShape): void {
  expect(filterLine).not.toMatch(/breeze_has_org_access/);
  expect(filterLine).not.toMatch(/breeze_accessible_org_ids\(/);
  expect(filterLine).toMatch(/= ANY/);
  expect(initPlans).toHaveLength(2);
  const scopePlan = initPlans.find((p) => /breeze\.scope|breeze_current_scope\(/.test(p.output));
  const listPlan = initPlans.find((p) => /breeze_accessible_org_ids\(/.test(p.output));
  expect(scopePlan, `no InitPlan computes the scope: ${JSON.stringify(initPlans)}`).toBeDefined();
  expect(listPlan, `no InitPlan computes the org list: ${JSON.stringify(initPlans)}`).toBeDefined();
  for (const plan of [scopePlan!, listPlan!]) {
    expect(filterLine).toMatch(new RegExp(`${escapeRegExp(plan.param)}(?!\\d)`));
  }
}

// The Filter calls the helper with both InitPlan outputs.
function expectNotInlined({ filterLine, initPlans }: PlanShape, helper: string): void {
  expect(filterLine).toMatch(new RegExp(`${escapeRegExp(helper)}\\(`));
  expect(initPlans).toHaveLength(2);
  for (const plan of initPlans) {
    expect(filterLine).toMatch(new RegExp(`${escapeRegExp(plan.param)}(?!\\d)`));
  }
}

// EXPLAIN (VERBOSE, COSTS OFF) SELECT count(*) of the fixtures below, as the
// application role, captured from PostgreSQL 16 and 18.
const PLANS = {
  16: {
    inlined: [
      'Aggregate',
      '  Output: count(*)',
      '  InitPlan 1 (returns $0)',
      '    ->  Result',
      "          Output: COALESCE(NULLIF(current_setting('breeze.scope'::text, true), ''::text), 'none'::text)",
      '  InitPlan 2 (returns $1)',
      '    ->  Result',
      '          Output: breeze_accessible_org_ids()',
      '  ->  Seq Scan on public.ppe_fixture',
      '        Output: ppe_fixture.id, ppe_fixture.org_id',
      "        Filter: (($0 = 'system'::text) OR COALESCE((ppe_fixture.org_id = ANY ($1)), false))",
    ],
    opaque: [
      'Aggregate',
      '  Output: count(*)',
      '  InitPlan 1 (returns $0)',
      '    ->  Result',
      "          Output: COALESCE(NULLIF(current_setting('breeze.scope'::text, true), ''::text), 'none'::text)",
      '  InitPlan 2 (returns $1)',
      '    ->  Result',
      '          Output: breeze_accessible_org_ids()',
      '  ->  Seq Scan on public.ppe_fixture_opaque',
      '        Output: ppe_fixture_opaque.id, ppe_fixture_opaque.org_id',
      '        Filter: ppe_opaque_org_access(ppe_fixture_opaque.org_id, $0, $1)',
    ],
  },
  18: {
    inlined: [
      'Aggregate',
      '  Output: count(*)',
      '  InitPlan 1',
      '    ->  Result',
      "          Output: COALESCE(NULLIF(current_setting('breeze.scope'::text, true), ''::text), 'none'::text)",
      '  InitPlan 2',
      '    ->  Result',
      '          Output: breeze_accessible_org_ids()',
      '  ->  Seq Scan on public.ppe_fixture',
      '        Output: ppe_fixture.id, ppe_fixture.org_id',
      "        Filter: (((InitPlan 1).col1 = 'system'::text) OR COALESCE((ppe_fixture.org_id = ANY ((InitPlan 2).col1)), false))",
    ],
    opaque: [
      'Aggregate',
      '  Output: count(*)',
      '  InitPlan 1',
      '    ->  Result',
      "          Output: COALESCE(NULLIF(current_setting('breeze.scope'::text, true), ''::text), 'none'::text)",
      '  InitPlan 2',
      '    ->  Result',
      '          Output: breeze_accessible_org_ids()',
      '  ->  Seq Scan on public.ppe_fixture_opaque',
      '        Output: ppe_fixture_opaque.id, ppe_fixture_opaque.org_id',
      '        Filter: ppe_opaque_org_access(ppe_fixture_opaque.org_id, (InitPlan 1).col1, (InitPlan 2).col1)',
    ],
  },
} as const;

describe('plan text parser', () => {
  it('reads the two InitPlans and their output names on PostgreSQL 16', () => {
    const shape = parsePlan([...PLANS[16].inlined]);
    expect(shape.initPlans.map((p) => p.param)).toEqual(['$0', '$1']);
    expect(shape.filterLine).toBe(PLANS[16].inlined.at(-1));
  });

  it('reads the two InitPlans and their output names on PostgreSQL 17 and later', () => {
    const shape = parsePlan([...PLANS[18].inlined]);
    expect(shape.initPlans.map((p) => p.param)).toEqual(['(InitPlan 1).col1', '(InitPlan 2).col1']);
    expect(shape.filterLine).toBe(PLANS[18].inlined.at(-1));
  });

  it.each([16, 18] as const)('accepts the inlined and the opaque plan of PostgreSQL %s', (version) => {
    expectInlined(parsePlan([...PLANS[version].inlined]));
    expectNotInlined(parsePlan([...PLANS[version].opaque]), 'ppe_opaque_org_access');
  });

  it.each([16, 18] as const)('on PostgreSQL %s, rejects a Filter that does not refer to both outputs', (version) => {
    const [scopeParam, listParam] = version === 16 ? ['$0', '$1'] : ['(InitPlan 1).col1', '(InitPlan 2).col1'];
    const replacements: Array<[string, string]> = [[scopeParam, "'system'::text"], [listParam, "'{}'::uuid[]"]];
    for (const [param, other] of replacements) {
      const inlined = PLANS[version].inlined.map((l) => (l.trim().startsWith('Filter:') ? l.replace(param, other) : l));
      expect(() => expectInlined(parsePlan(inlined))).toThrow();
      const opaque = PLANS[version].opaque.map((l) => (l.trim().startsWith('Filter:') ? l.replace(param, other) : l));
      expect(() => expectNotInlined(parsePlan(opaque), 'ppe_opaque_org_access')).toThrow();
    }
  });

  it.each([16, 18] as const)('on PostgreSQL %s, rejects a Filter that calls the helper or the list function', (version) => {
    const filter = PLANS[version].inlined.at(-1)!;
    for (const replacement of [
      '        Filter: breeze_has_org_access(ppe_fixture.org_id)',
      `${filter} AND (breeze_accessible_org_ids() IS NOT NULL)`,
    ]) {
      const lines = [...PLANS[version].inlined.slice(0, -1), replacement];
      expect(() => expectInlined(parsePlan(lines))).toThrow();
    }
  });
});

const CONTEXTS: Array<{ name: string; gucs: Gucs; visible: Array<string | null> }> = [
  {
    name: 'system',
    gucs: { scope: 'system', orgId: '', accessibleOrgIds: '*', accessiblePartnerIds: '*', currentPartnerId: '', ...NO_USER },
    visible: [X, Z, null],
  },
  {
    name: 'organization X',
    gucs: { scope: 'organization', orgId: X, accessibleOrgIds: X, accessiblePartnerIds: '', currentPartnerId: '', ...NO_USER },
    visible: [X],
  },
  {
    name: 'partner over X and Z',
    gucs: { scope: 'partner', orgId: '', accessibleOrgIds: `${X},${Z}`, accessiblePartnerIds: '', currentPartnerId: '', ...NO_USER },
    visible: [X, Z],
  },
];

async function evaluateCase(client: Sql, scope: Setting, list: Setting): Promise<CaseRow[]> {
  return client.begin(async (tx) => {
    if (scope !== UNSET) await tx`SELECT set_config('breeze.scope', ${scope}, true)`;
    if (list !== UNSET) await tx`SELECT set_config('breeze.accessible_org_ids', ${list}, true)`;
    const observed = await tx<{ scope: string | null; list: string | null }[]>`
      SELECT current_setting('breeze.scope', true) AS scope,
             current_setting('breeze.accessible_org_ids', true) AS list
    `;
    // An unset case must really read as unset, not as an empty string left
    // behind by an earlier transaction on the same session.
    if (scope === UNSET && observed[0]!.scope !== null) throw new Error('scope GUC is not unset');
    if (list === UNSET && observed[0]!.list !== null) throw new Error('org-list GUC is not unset');
    return tx<CaseRow[]>`
      SELECT t.target::text AS target,
             public.breeze_has_org_access(t.target) AS "old",
             public.breeze_has_org_access(
               t.target,
               (SELECT public.breeze_current_scope()),
               (SELECT public.breeze_accessible_org_ids())
             ) AS "new"
        FROM unnest(${TARGETS}::uuid[]) WITH ORDINALITY AS t(target, n)
       ORDER BY t.n
    `;
  });
}

describeIf('three-argument org-access predicate', () => {
  let appClient: Sql;

  beforeAll(async () => {
    appClient = postgres(DATABASE_URL_APP!, { max: 1, onnotice: () => {} });
    const db = getTestDb();
    await db.execute(sql`DROP TABLE IF EXISTS public.ppe_fixture`);
    await db.execute(sql`CREATE TABLE public.ppe_fixture (id int, org_id uuid)`);
    await db.execute(sql`ALTER TABLE public.ppe_fixture ENABLE ROW LEVEL SECURITY`);
    await db.execute(sql`ALTER TABLE public.ppe_fixture FORCE ROW LEVEL SECURITY`);
    await db.execute(sql.raw(`
      CREATE POLICY ppe_fixture_org_access ON public.ppe_fixture
        USING (public.breeze_has_org_access(
          org_id,
          (SELECT public.breeze_current_scope()),
          (SELECT public.breeze_accessible_org_ids())
        ))
    `));
    await db.execute(sql`GRANT SELECT ON public.ppe_fixture TO breeze_app`);
    await db.execute(sql.raw(`INSERT INTO public.ppe_fixture VALUES (1, '${X}'), (2, '${Z}'), (3, NULL)`));

    // The same policy over a copy of the helper the planner cannot inline
    // (plpgsql), so the inlining assertions below have a case that must fail.
    await db.execute(sql`DROP TABLE IF EXISTS public.ppe_fixture_opaque`);
    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION public.ppe_opaque_org_access(target_org_id uuid, caller_scope text, caller_org_ids uuid[])
      RETURNS boolean LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $fn$
      BEGIN
        RETURN (caller_scope = 'system') OR COALESCE(target_org_id = ANY (caller_org_ids), false);
      END
      $fn$
    `));
    await db.execute(sql`CREATE TABLE public.ppe_fixture_opaque (id int, org_id uuid)`);
    await db.execute(sql`ALTER TABLE public.ppe_fixture_opaque ENABLE ROW LEVEL SECURITY`);
    await db.execute(sql`ALTER TABLE public.ppe_fixture_opaque FORCE ROW LEVEL SECURITY`);
    await db.execute(sql.raw(`
      CREATE POLICY ppe_fixture_opaque_org_access ON public.ppe_fixture_opaque
        USING (public.ppe_opaque_org_access(
          org_id,
          (SELECT public.breeze_current_scope()),
          (SELECT public.breeze_accessible_org_ids())
        ))
    `));
    await db.execute(sql`GRANT SELECT ON public.ppe_fixture_opaque TO breeze_app`);
  });

  afterAll(async () => {
    const db = getTestDb();
    const steps = [
      () => db.execute(sql`DROP TABLE IF EXISTS public.ppe_fixture`),
      () => db.execute(sql`DROP TABLE IF EXISTS public.ppe_fixture_opaque`),
      () => db.execute(sql`DROP FUNCTION IF EXISTS public.ppe_opaque_org_access(uuid, text, uuid[])`),
      async () => { await appClient?.end(); },
    ];
    const errors: unknown[] = [];
    for (const step of steps) {
      try {
        await step();
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length > 0) throw errors[0];
  });

  it('matches the one-argument helper on every context combination', async () => {
    const shared = postgres(DATABASE_URL!, { max: 1, onnotice: () => {} });
    const summary = { cases: 0, mismatches: 0, oldNulls: 0, newNulls: 0, oldTrue: 0, newTrue: 0 };
    const mismatches: string[] = [];
    try {
      for (const scope of SCOPES) {
        for (const list of LISTS) {
          // A session that has ever set a GUC reads it back as '' afterwards,
          // so a case that leaves a setting unset runs on a fresh session.
          const fresh = scope === UNSET || list === UNSET;
          const client = fresh ? postgres(DATABASE_URL!, { max: 1, onnotice: () => {} }) : shared;
          try {
            for (const row of await evaluateCase(client, scope, list)) {
              summary.cases += 1;
              if (row.old === null) summary.oldNulls += 1;
              if (row.new === null) summary.newNulls += 1;
              if (row.old === true) summary.oldTrue += 1;
              if (row.new === true) summary.newTrue += 1;
              if (row.old !== row.new) {
                summary.mismatches += 1;
                mismatches.push(
                  `scope=${String(scope === UNSET ? '<unset>' : JSON.stringify(scope))} ` +
                    `list=${String(list === UNSET ? '<unset>' : JSON.stringify(list))} ` +
                    `target=${row.target} old=${row.old} new=${row.new}`,
                );
              }
            }
          } finally {
            if (fresh) await client.end();
          }
        }
      }
    } finally {
      await shared.end();
    }
    expect(mismatches).toEqual([]);
    expect(summary).toEqual({ cases: 252, mismatches: 0, oldNulls: 0, newNulls: 0, oldTrue: 84, newTrue: 84 });
  });

  it('is inlined: the plan filters on the two lookups and never calls the helper', async () => {
    const [who] = await appClient<{ u: string }[]>`SELECT current_user AS u`;
    expect(who!.u).toBe('breeze_app');
    expectInlined(await planShape(appClient, 'ppe_fixture'));
  });

  it('a policy over a helper the planner cannot inline calls it in the Filter', async () => {
    expectNotInlined(await planShape(appClient, 'ppe_fixture_opaque'), 'ppe_opaque_org_access');
  });

  it.each(CONTEXTS)('as the application role, $name sees exactly its rows', async ({ gucs, visible }) => {
    const seen = await rolledBack(appClient, async (tx) => {
      const [who] = await tx<{ u: string }[]>`SELECT current_user AS u`;
      if (who!.u !== 'breeze_app') throw new Error(`connected as ${who!.u}, not breeze_app`);
      await applyContext(tx, gucs);
      return tx<{ id: number; org_id: string | null }[]>`SELECT id, org_id FROM public.ppe_fixture ORDER BY id`;
    });
    expect(seen.map((r) => r.org_id)).toEqual(visible);
  });

  it('has the same EXECUTE privileges as the one-argument helper', async () => {
    const result = await getTestDb().execute(sql`
      SELECT p1.proacl IS NOT DISTINCT FROM p3.proacl AS same_acl,
             has_function_privilege(
               'breeze_app',
               'public.breeze_has_org_access(uuid,text,uuid[])',
               'EXECUTE'
             ) AS app_can_execute
        FROM pg_proc p1, pg_proc p3
       WHERE p1.oid = 'public.breeze_has_org_access(uuid)'::regprocedure
         AND p3.oid = 'public.breeze_has_org_access(uuid,text,uuid[])'::regprocedure
    `);
    const row = (result as unknown as Array<Record<string, unknown>>)[0];
    expect(row).toEqual({ same_acl: true, app_can_execute: true });
  });

  it('is a pure predicate: immutable, parallel safe, not strict, no SET, not security definer', async () => {
    const result = await getTestDb().execute(sql`
      SELECT p.provolatile, p.proparallel, p.proisstrict, p.proconfig, p.prosecdef,
             l.lanname AS prolang
        FROM pg_proc p
        JOIN pg_language l ON l.oid = p.prolang
       WHERE p.oid = 'public.breeze_has_org_access(uuid,text,uuid[])'::regprocedure
    `);
    const row = (result as unknown as Array<Record<string, unknown>>)[0];
    expect(row).toEqual({
      provolatile: 'i',
      proparallel: 's',
      proisstrict: false,
      proconfig: null,
      prosecdef: false,
      prolang: 'sql',
    });
  });
});
