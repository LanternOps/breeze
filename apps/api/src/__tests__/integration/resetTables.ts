import postgres, { type TransactionSql } from 'postgres';
import { pgErrorCode } from '../../utils/pgErrors';

// A full TRUNCATE rewrites even empty heaps and all their indexes. Have
// Postgres tell us which tables it actually truncated on this database.
// Only reuse that set within the file, under the same strength of locks.
type Target = { oid: number; name: string };
export type ResetPlan = Target[];
export class StaleResetPlan extends Error {}
const MAX_DELETE_BYTES = 16 * 1024 * 1024;

async function presentRoots(tx: TransactionSql, roots: string[]) {
  const rows = await tx<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename = ANY(${roots})`;
  const present = new Set(rows.map(r => r.tablename));
  return roots.filter(t => present.has(t));
}

export async function truncateTables(tx: TransactionSql, roots: string[]): Promise<ResetPlan> {
  const present = await presentRoots(tx, roots);
  if (!present.length) throw new Error('No integration cleanup tables found');
  // #2205: the audit trigger rejects even cascading truncation. Keeping both
  // ALTERs in this transaction restores it on rollback as well as on success.
  await tx`ALTER TABLE public.audit_logs DISABLE TRIGGER audit_log_block_truncate`;
  await tx`TRUNCATE TABLE ${tx(present.map(name => `public.${name}`))} CASCADE`;
  await tx`ALTER TABLE public.audit_logs ENABLE TRIGGER audit_log_block_truncate`;
  // A fixture could restore a previously absent root while TRUNCATE waited
  // on another table. All previously present roots are now locked.
  if ((await presentRoots(tx, roots)).length !== present.length) {
    throw new StaleResetPlan('Cleanup tables changed during TRUNCATE');
  }

  const tables = await tx<(Target & { supported: boolean })[]>`
    SELECT c.oid, c.relname AS name, current_setting('is_superuser') = 'on'
           AND c.relnamespace = 'public'::regnamespace
           AND c.relkind IN ('r', 'p') AND c.relname ~ '^[a-zA-Z0-9_]+$' AS supported
    FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
    WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND l.granted
      AND l.mode = 'AccessExclusiveLock' AND c.relkind IN ('r', 'p', 'f')
    ORDER BY c.oid`;
  return tables.every(t => t.supported) ? tables : [];
}

// Run only on the integration owner connection after the test-URL guard.
// False means the caller must use TRUNCATE. Never trust row estimates,
// which can lag a commit or even be deliberately changed by a test.
export async function clearRows(tx: TransactionSql, roots: string[], plan: ResetPlan): Promise<boolean> {
  try {
    await tx`LOCK TABLE ${tx(plan.map(t => `public.${t.name}`))} IN ACCESS EXCLUSIVE MODE`;
  } catch (error) {
    if (error instanceof postgres.PostgresError && pgErrorCode(error) === '42P01') {
      throw new StaleResetPlan('A reset target was dropped or renamed', { cause: error });
    }
    throw error;
  }
  // A fixture may have created a partition, replayed a migration or changed
  // an FK. Check the live cascade in a new snapshot *after* acquiring locks.
  // In pg_trigger, bit 32 denotes TRUNCATE and 34 is BEFORE TRUNCATE.
  // A (always) and R (replica) triggers could still run during a row reset.
  const tables = await tx<(Target & { safe: boolean; bytes: string | null })[]>`
    WITH RECURSIVE edges(parent, child) AS (
      SELECT confrelid, conrelid FROM pg_constraint WHERE contype = 'f'
      UNION ALL
      SELECT inhparent, inhrelid FROM pg_inherits
    ), targets(oid) AS (
      SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace
        AND relkind IN ('r', 'p') AND relname = ANY(${roots})
      UNION
      SELECT e.child FROM edges e JOIN targets t ON t.oid = e.parent
    )
    SELECT c.oid, c.relname AS name,
      c.relnamespace = 'public'::regnamespace AND NOT c.relhasrules
      AND (c.relkind = 'p' OR (c.relkind = 'r' AND c.relam = (SELECT oid FROM pg_am WHERE amname = 'heap')))
      AND (c.relname <> 'audit_logs' OR EXISTS (
        SELECT 1 FROM pg_trigger WHERE tgrelid = c.oid
          AND tgname = 'audit_log_block_truncate' AND tgenabled = 'O' AND tgtype = 34
      ))
      AND NOT EXISTS (
        SELECT 1 FROM pg_trigger g WHERE g.tgrelid = c.oid
          AND (g.tgenabled IN ('A', 'R') OR ((g.tgtype & 32) <> 0 AND NOT
            (c.relname = 'audit_logs' AND g.tgname = 'audit_log_block_truncate' AND g.tgenabled = 'O')))
      ) AS safe,
      CASE WHEN c.relkind = 'r' THEN pg_relation_size(c.oid) ELSE 0 END AS bytes
    FROM targets t JOIN pg_class c ON c.oid = t.oid ORDER BY c.oid`;
  if (tables.length !== plan.length || tables.some((t, i) =>
    !t.safe || t.bytes === null || t.oid !== plan[i]?.oid || t.name !== plan[i]?.name)) return false;

  // Bound the cost of DELETE and dead rows for large fixtures. An empty
  // heap has no blocks. Partitions are visited individually, exactly once.
  if (tables.reduce((sum, t) => sum + Number(t.bytes), 0) > MAX_DELETE_BYTES) return false;
  const stored = tables.filter(t => Number(t.bytes) > 0);
  if (stored.length) {
    // TRUNCATE never runs row-delete triggers. Match that behavior, including
    // cyclic FKs, only inside this locked cleanup transaction. RLS filtering
    // must raise an error rather than leave rows behind on a non-owner pool.
    await tx`SET LOCAL row_security = off`;
    await tx`SET LOCAL session_replication_role = replica`;
    await Promise.all(stored.map(t => tx`DELETE FROM ONLY ${tx(`public.${t.name}`)}`));
  }
  return true;
}
