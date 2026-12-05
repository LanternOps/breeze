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
  planOnlySweep,
  planSweepRegressions,
  type PlanSweepRow,
} from '../../db/policyPredicatePlanSweep';
import { catalogState, dependentRelations, ONE_ARG, THREE_ARG, type Relation } from './policyPredicateCatalog';

const DATABASE_URL = process.env.DATABASE_URL!;
const APP_ROLE = 'breeze_app';

// Two tables whose policies read each other, and one whose policy reads
// nothing else.
const LOOP_A = 'pprs_loop_a';
const LOOP_B = 'pprs_loop_b';
const PLAIN = 'pprs_plain';
const FIXTURES = [LOOP_A, LOOP_B, PLAIN];

const COMMANDS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;
const CONTEXTS = ['organization', 'system'] as const;

interface LedgerKey { table_schema: string; table_name: string; policy_name: string }

// Runs the procedure on its own session, as a top-level statement outside
// any transaction block.
async function converge(tables: string, form: 'per_statement' | 'per_row'): Promise<void> {
  const client = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await client.unsafe(
      `CALL public.breeze_policy_predicates_converge(${tables}, '${form}', interval '10 minutes')`,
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

async function dropFixtures(client: Sql): Promise<void> {
  await client.unsafe(`DROP TABLE IF EXISTS ${FIXTURES.map((t) => `public.${t}`).join(', ')}`);
  await client.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    await tx`
      DELETE FROM public.breeze_policy_predicate_ledger
       WHERE table_schema = 'public' AND table_name = ANY (${FIXTURES}::text[])
    `;
  });
}

const seconds = (since: number) => Number(((performance.now() - since) / 1000).toFixed(1));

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
    await dropFixtures(owner);
    await owner.end();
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
      await converge(`ARRAY[${FIXTURES.map((t) => `'public.${t}'::regclass`).join(', ')}]`, 'per_statement');
      const converted = (await dependentRelations(owner, THREE_ARG)).map((r) => r.name);
      expect(converted).toEqual(expect.arrayContaining(FIXTURES.map((t) => `public.${t}`)));

      const rows = await planOnlySweep(owner, { appRole: APP_ROLE, tables: FIXTURES.map((t) => `public.${t}`) });

      const outcome = (r: PlanSweepRow) => [r.table, r.command, r.context, r.sqlstate, r.unplanned];
      const expected = [LOOP_A, LOOP_B, PLAIN].flatMap((t) => COMMANDS.flatMap((command) => CONTEXTS.map((context) =>
        [`public.${t}`, command, context, t === PLAIN ? null : '42P17', null])));
      expect(rows.map(outcome).sort()).toEqual(expected.sort());
      expect(rows.filter((r) => r.sqlstate === '42P17').every((r) => /infinite recursion/.test(r.message ?? '')))
        .toBe(true);
    } finally {
      await dropFixtures(owner);
    }
  });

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

    // The tables the conversion changed: those that had a policy on the
    // one-argument helper and now have none.
    const changedRelations = async (): Promise<Relation[]> => {
      const stillOneArg = new Set((await dependentRelations(owner, ONE_ARG)).map((r) => r.oid));
      return oneArgBefore.filter((r) => !stillOneArg.has(r.oid));
    };

    let converted: Relation[] = [];
    let failure: unknown;
    const timings: Record<string, number> = { sweepBefore: beforeSeconds };
    try {
      started = performance.now();
      await converge('NULL', 'per_statement');
      timings.convert = seconds(started);
      converted = await changedRelations();
      const convertedOids = new Set(converted.map((r) => r.oid));
      const notConverted = oneArgBefore.filter((r) => !convertedOids.has(r.oid)).map((r) => r.name);

      started = performance.now();
      const after = await planOnlySweep(owner, { appRole: APP_ROLE });
      timings.sweepAfter = seconds(started);

      const regressions = planSweepRegressions(before, after);
      const recursion = after.filter((r) => r.sqlstate === '42P17')
        .map((r) => ({ table: r.table, command: r.command, context: r.context, message: r.message }));
      const sweptTables = new Set(before.map((r) => r.table)).size;
      summary.sweep = {
        sweptTables, expectedTables, rowsBefore: before.length, rowsAfter: after.length,
        converted: converted.length, notConverted, before: tally(before), after: tally(after),
        regressions: regressions.length, recursion: recursion.length,
        // A sample of the errors other than 42501 before conversion.
        otherErrorsBefore: before.filter((r) => r.sqlstate !== null && r.sqlstate !== '42501').slice(0, 50)
          .map((r) => `${r.table} ${r.command} ${r.context} ${r.sqlstate}: ${r.message}`),
      };

      // The sweep is not vacuous: it covered every table with row security,
      // every command in both contexts, and the conversion happened.
      expect(sweptTables).toBe(expectedTables);
      expect(before.length).toBe(expectedTables * COMMANDS.length * CONTEXTS.length);
      expect(new Set(after.map((r) => r.table)).size).toBe(expectedTables);
      expect(notConverted).toEqual([]);
      expect(converted.length).toBeGreaterThan(500);
      expect(tally(before).planned).toBeGreaterThan(expectedTables * 4);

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
      if (converted.length > 0) {
        started = performance.now();
        await converge(oidArray(converted), 'per_row');
        timings.restore = seconds(started);
      }
      const deleted = await deleteLedgerRowsExcept(owner, initialLedgerKeys);
      const convertedOids = new Set(converted.map((r) => r.oid));
      const leftConverted = (await dependentRelations(owner, THREE_ARG)).filter((r) => convertedOids.has(r.oid));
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
