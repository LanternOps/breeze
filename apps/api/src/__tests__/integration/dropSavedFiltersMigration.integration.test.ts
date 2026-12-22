/**
 * #13195 (W6b of #13184): the migration that drops `saved_filters`.
 *
 * Every case runs inside ONE postgres.js transaction that is rolled back: the
 * table is recreated as it stood before the drop (its columns, forced RLS and
 * policies), rows are seeded, the migration file is executed as autoMigrate
 * would, and the ROLLBACK leaves the live test schema as a fresh migrate
 * produced it.
 *
 * What is proven:
 *  - the warning counts the rows that were never converted to a device group
 *    (`converted_at IS NULL`) and only those, and names no filter;
 *  - nothing is reported when there is nothing to lose;
 *  - the table is gone and a re-apply is a silent no-op;
 *  - the scope election is load-bearing: under FORCE RLS (run as breeze_app;
 *    breeze_test is a superuser and bypasses RLS) the count sees every
 *    organization's rows, and with the election removed it sees none.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';

const MIGRATION = '2027-02-28-130000-drop-saved-filters.sql';
const DATABASE_URL = process.env.DATABASE_URL
  ?? 'postgresql://breeze_test:breeze_test@localhost:5433/breeze_test';
const ELECTION = /^.*set_config\('breeze\.scope', 'system', true\).*$/gm;

/** The table as 0001-baseline.sql and 2027-02-11-120000 left it. */
const RESTORE_SAVED_FILTERS_SQL = `
  CREATE TABLE public.saved_filters (
    id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
    org_id uuid NOT NULL REFERENCES public.organizations(id),
    name character varying(255) NOT NULL,
    description text,
    conditions jsonb NOT NULL,
    created_by uuid REFERENCES public.users(id),
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    converted_at timestamptz
  );
  ALTER TABLE public.saved_filters ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.saved_filters FORCE ROW LEVEL SECURITY;
  CREATE POLICY breeze_org_isolation_select ON public.saved_filters FOR SELECT USING (public.breeze_has_org_access(org_id));
  GRANT SELECT ON public.saved_filters TO breeze_app;
`;

type Tx = postgres.TransactionSql<Record<string, unknown>>;
class Rollback extends Error {}

const loadMigration = () => readFile(new URL(`../../../migrations/${MIGRATION}`, import.meta.url), 'utf8');

/** Runs `body` in a transaction that is always rolled back; collects WARNINGs. */
async function inRolledBackTx(body: (tx: Tx, warnings: string[]) => Promise<void>): Promise<void> {
  const warnings: string[] = [];
  const client = postgres(DATABASE_URL, {
    max: 1,
    onnotice: (n) => { if (n.severity === 'WARNING') warnings.push(n.message ?? ''); },
  });
  try {
    await client.begin(async (tx) => {
      await body(tx as unknown as Tx, warnings);
      throw new Rollback('intentional rollback');
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  } finally {
    await client.end({ timeout: 1 });
  }
}

/** Two organizations; `unconverted` rows spread over both, plus `converted` marked rows. */
async function seed(tx: Tx, rows: { unconverted: number; converted: number }): Promise<void> {
  await tx`SELECT set_config('breeze.scope', 'system', true)`;
  await tx.unsafe(RESTORE_SAVED_FILTERS_SQL);
  const partnerId = randomUUID();
  const orgIds = [randomUUID(), randomUUID()];
  await tx`INSERT INTO partners (id, name, slug, currency_code) VALUES (${partnerId}, 'W6b partner', ${`w6b-${partnerId}`}, 'USD')`;
  for (const id of orgIds) {
    await tx`INSERT INTO organizations (id, partner_id, name, slug, currency_code) VALUES (${id}, ${partnerId}, 'W6b org', ${`w6b-${id}`}, 'USD')`;
  }
  const total = rows.unconverted + rows.converted;
  for (let i = 0; i < total; i += 1) {
    await tx`INSERT INTO saved_filters (org_id, name, conditions, converted_at)
      VALUES (${orgIds[i % 2]!}, ${`Secret filter name ${i}`}, '{"operator":"AND","conditions":[]}'::jsonb, ${i < rows.unconverted ? null : new Date()})`;
  }
  // The migration elects its own scope; it must not lean on the seed's.
  await tx`SELECT set_config('breeze.scope', 'none', true)`;
}

const tableExists = async (tx: Tx) => (await tx`SELECT to_regclass('public.saved_filters') IS NOT NULL AS present`)[0]!.present as boolean;

describe('drop saved_filters (#13195)', () => {
  it('warns with the count of unconverted rows only, names no filter, and drops the table', async () => {
    const migration = await loadMigration();
    await inRolledBackTx(async (tx, warnings) => {
      await seed(tx, { unconverted: 3, converted: 2 });
      await tx.unsafe(migration);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/^dropping 3 unconverted saved filters\b/);
      expect(warnings[0]).not.toContain('Secret filter name');
      expect(await tableExists(tx)).toBe(false);
    });
  });

  it('warns about nothing when every row was converted, and still drops the table', async () => {
    const migration = await loadMigration();
    await inRolledBackTx(async (tx, warnings) => {
      await seed(tx, { unconverted: 0, converted: 2 });
      await tx.unsafe(migration);
      expect(warnings).toEqual([]);
      expect(await tableExists(tx)).toBe(false);
    });
  });

  it('is a silent no-op when the table is already gone (re-apply)', async () => {
    const migration = await loadMigration();
    await inRolledBackTx(async (tx, warnings) => {
      expect(await tableExists(tx)).toBe(false);
      await tx.unsafe(migration);
      await tx.unsafe(migration);
      expect(warnings).toEqual([]);
      expect(await tableExists(tx)).toBe(false);
    });
  });

  it('counts every organization\'s rows under FORCE RLS, and only because it elects system scope', async () => {
    const migration = await loadMigration();
    // breeze_app cannot drop a table, so only the counting part runs as it.
    const counting = migration.slice(0, migration.search(/^DROP TABLE/m));
    expect(counting).toMatch(/RAISE WARNING/);
    const withoutElection = counting.replace(ELECTION, '');
    expect(withoutElection).not.toBe(counting);
    for (const [body, expected] of [[counting, 1], [withoutElection, 0]] as const) {
      await inRolledBackTx(async (tx, warnings) => {
        await seed(tx, { unconverted: 3, converted: 1 });
        await tx.unsafe('SET LOCAL ROLE breeze_app');
        await tx.unsafe(body);
        expect(warnings).toHaveLength(expected);
        if (expected) expect(warnings[0]).toMatch(/^dropping 3 unconverted saved filters\b/);
      });
    }
  });
});
