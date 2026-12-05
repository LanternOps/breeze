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
  });

  afterAll(async () => {
    await getTestDb().execute(sql`DROP TABLE IF EXISTS public.ppe_fixture`);
    await appClient?.end();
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
    const rows = await appClient.unsafe<Array<Record<string, string>>>(
      'EXPLAIN (VERBOSE, COSTS OFF) SELECT count(*) FROM public.ppe_fixture',
    );
    const lines = rows.map((r) => r['QUERY PLAN']!);
    const planText = lines.join('\n');
    const filterLine = lines.find((l) => l.trim().startsWith('Filter:'));
    expect(planText.match(/InitPlan/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(filterLine).toMatch(/= ANY/);
    expect(filterLine).not.toMatch(/breeze_has_org_access/);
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
