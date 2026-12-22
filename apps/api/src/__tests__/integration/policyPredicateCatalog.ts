/**
 * Catalog reads shared by the integration tests of the org-access policy
 * forms: which relations have a policy depending on each form of
 * public.breeze_has_org_access, and digests of the stored policy text and of
 * the ledger, to prove a test left both as it found them.
 */
import type { Sql } from 'postgres';

export const ONE_ARG = 'public.breeze_has_org_access(uuid)';
export const THREE_ARG = 'public.breeze_has_org_access(uuid,text,uuid[])';

export interface CatalogState {
  oneArg: number;
  threeArg: number;
  // Digest of every ledger row's full text.
  ledger: string;
  // Digest of name, command, kind, roles and pinned-path text of every policy
  // on a relation with an org-access policy.
  policyText: string;
}

export async function catalogState(client: Sql): Promise<CatalogState> {
  return client.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    await tx`SELECT set_config('search_path', 'pg_catalog, pg_temp', true)`;
    const [row] = await tx<{ one_arg: number; three_arg: number; ledger: string; policy_text: string }[]>`
      WITH dependent AS (
        SELECT DISTINCT d.objid
          FROM pg_catalog.pg_depend d
         WHERE d.classid = 'pg_catalog.pg_policy'::regclass
           AND d.refclassid = 'pg_catalog.pg_proc'::regclass
           AND d.refobjid IN (${ONE_ARG}::regprocedure, ${THREE_ARG}::regprocedure)
      )
      SELECT
        (SELECT count(DISTINCT d.objid)::int FROM pg_catalog.pg_depend d
          WHERE d.classid = 'pg_catalog.pg_policy'::regclass
            AND d.refclassid = 'pg_catalog.pg_proc'::regclass
            AND d.refobjid = ${ONE_ARG}::regprocedure) AS one_arg,
        (SELECT count(DISTINCT d.objid)::int FROM pg_catalog.pg_depend d
          WHERE d.classid = 'pg_catalog.pg_policy'::regclass
            AND d.refclassid = 'pg_catalog.pg_proc'::regclass
            AND d.refobjid = ${THREE_ARG}::regprocedure) AS three_arg,
        (SELECT md5(coalesce(string_agg(l::text, chr(10) ORDER BY l.table_schema, l.table_name, l.policy_name), ''))
           FROM public.breeze_policy_predicate_ledger l) AS ledger,
        (SELECT md5(coalesce(string_agg(
                  concat_ws(chr(31), p.polrelid::regclass::text, p.polname, p.polcmd, p.polpermissive, p.polroles,
                            coalesce(pg_get_expr(p.polqual, p.polrelid), '<none>'),
                            coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '<none>')),
                  chr(10) ORDER BY p.polrelid::regclass::text, p.polname), ''))
           FROM pg_catalog.pg_policy p
          WHERE p.polrelid IN (SELECT q.polrelid FROM pg_catalog.pg_policy q JOIN dependent ON dependent.objid = q.oid)
        ) AS policy_text
    `;
    return { oneArg: row!.one_arg, threeArg: row!.three_arg, ledger: row!.ledger, policyText: row!.policy_text };
  });
}

export interface Relation { oid: number; name: string }

/** Relations with at least one policy depending on fn, ordered by name. */
export async function dependentRelations(client: Sql, fn: typeof ONE_ARG | typeof THREE_ARG): Promise<Relation[]> {
  return client<Relation[]>`
    SELECT DISTINCT c.oid::int8::float8 AS oid, format('%I.%I', n.nspname, c.relname) AS name
      FROM pg_catalog.pg_depend d
      JOIN pg_catalog.pg_policy p ON p.oid = d.objid
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE d.classid = 'pg_catalog.pg_policy'::regclass
       AND d.refclassid = 'pg_catalog.pg_proc'::regclass
       AND d.refobjid = ${fn}::regprocedure
     ORDER BY 2
  `;
}

// Saves the ledger rows of the named public tables, and puts back exactly
// those rows (every column), so a test that converts real tables back and
// forth leaves the ledger as it found it.
export async function saveLedgerRows(client: Sql, names: string[]): Promise<() => Promise<void>> {
  const saved = await client.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    const [row] = await tx<{ rows: string }[]>`
      SELECT coalesce(jsonb_agg(to_jsonb(l)), '[]'::jsonb)::text AS rows
        FROM public.breeze_policy_predicate_ledger l
       WHERE l.table_schema = 'public' AND l.table_name = ANY (${names}::text[])`;
    return row!.rows;
  });
  return async () => {
    await client.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await tx`DELETE FROM public.breeze_policy_predicate_ledger
                WHERE table_schema = 'public' AND table_name = ANY (${names}::text[])`;
      await tx`INSERT INTO public.breeze_policy_predicate_ledger
               SELECT * FROM jsonb_populate_recordset(NULL::public.breeze_policy_predicate_ledger, ${saved}::text::jsonb)`;
    });
  };
}
