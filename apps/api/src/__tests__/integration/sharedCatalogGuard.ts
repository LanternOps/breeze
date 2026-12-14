/**
 * #12773: integration files run one after another against one database, so a
 * file that replays an old migration and leaves a shared constraint, function,
 * trigger or policy at that migration's definition breaks whichever file runs
 * after it in the same shard. setup.ts snapshots these objects before each
 * file and fails the file whose run changed or dropped one, so the culprit is
 * named instead of its victim. Objects a file creates are not checked.
 */
import type { Sql } from 'postgres';

export type CatalogSnapshot = Map<string, string>;

export async function snapshotSharedCatalog(client: Sql): Promise<CatalogSnapshot> {
  const rows = await client<{ key: string; def: string }[]>`
    SELECT 'constraint ' || c.conrelid::regclass || '.' || c.conname AS key, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = 'public' AND c.conrelid <> 0 AND c.contype <> 'n'
    UNION ALL
    SELECT 'function ' || p.oid::regprocedure, md5(coalesce(p.prosrc, '') || coalesce(array_to_string(p.proconfig, ','), '') || p.prosecdef::text)
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    UNION ALL
    SELECT 'trigger ' || t.tgrelid::regclass || '.' || t.tgname, pg_get_triggerdef(t.oid)
      FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid JOIN pg_namespace n ON n.oid = r.relnamespace
     WHERE n.nspname = 'public' AND NOT t.tgisinternal
    UNION ALL
    SELECT 'policy ' || tablename || '.' || policyname,
           concat_ws(' | ', permissive, roles::text, cmd, qual, with_check)
      FROM pg_policies WHERE schemaname = 'public'
  `;
  return new Map(rows.map((row) => [row.key, row.def]));
}

/** Objects present before the file ran that it dropped or redefined. */
export function sharedCatalogDrift(before: CatalogSnapshot, after: CatalogSnapshot): string[] {
  const drift: string[] = [];
  for (const [key, def] of before) {
    const now = after.get(key);
    if (now === undefined) drift.push(`${key}: dropped`);
    else if (now !== def) drift.push(`${key}: was ${def}\n    now ${now}`);
  }
  return drift;
}
