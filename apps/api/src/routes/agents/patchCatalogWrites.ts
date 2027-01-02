import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { Database } from '../../db';
import { patches } from '../../db/schema';

/**
 * Writes to the shared `patches` catalog from agent patch reports (#13150).
 *
 * `patches` is one global row per `(source, external_id)`, and agent reports
 * write it inside the one transaction that stores the whole report, so any row
 * lock taken here is held until that report's last row is written. Every device that reports the
 * same update meets on the same row. Two rules keep that from serialising or
 * deadlocking a fleet patch run:
 *
 * 1. **One lock order.** Callers write rows sorted by the conflict key
 *    (`sortByCatalogKey`), so two reports through these paths that share rows
 *    take their locks in the same order and queue instead of waiting on each
 *    other. The order holds per batch: the legacy combined route writes its
 *    pending batch, then its installed batch.
 * 2. **No lock for an unchanged row.** A row the pre-read shows to be up to
 *    date gets no statement at all (`catalogRowMayChange`). Any other existing
 *    row is written with a plain `UPDATE ... WHERE <a column would change>`,
 *    which neither rewrites nor locks a row the WHERE rejects.
 *    `ON CONFLICT DO UPDATE ... WHERE` is not enough on its own: Postgres
 *    row-locks the conflicting row even when the WHERE is false. The upsert is
 *    kept only for rows the batch pre-read did not find, with the same guard.
 *
 * Nothing in production deletes `patches` rows, so an id from the pre-read
 * stays valid for the rest of the report's transaction; `writeCatalogRow`
 * relies on that when it reuses the id for an unchanged row. A job that ever
 * deletes catalog rows (retention, merge) must revisit this.
 */

type PatchCatalogExecutor = Pick<Database, 'insert' | 'update' | 'select'>;
type PatchSource = (typeof patches.$inferInsert)['source'];
export type CatalogInsert = typeof patches.$inferInsert;
export type CatalogSet = PgUpdateSetSource<typeof patches>;
const catalogRowColumns = {
  id: patches.id,
  version: patches.version,
  title: patches.title,
  vendor: patches.vendor,
  curatedCatalogId: patches.curatedCatalogId,
  severity: patches.severity,
  category: patches.category,
  osTypes: patches.osTypes,
};
/**
 * A catalog row's id, `version` and the columns a report may write. For an
 * unchanged row they come from the pre-read (refreshed by the caller after each
 * write in the batch), so a concurrent write since then is not seen; `id` is
 * stable.
 */
export type CatalogRowRef = Pick<typeof patches.$inferSelect, keyof typeof catalogRowColumns>;
export type CatalogKey = { source: PatchSource; externalId: string };

/** Bounds the pre-read's bind parameters (two per key) well under Postgres' 65535. */
const PREFETCH_CHUNK = 500;

function keyString(source: string, externalId: string): string {
  return `${source}\u0000${externalId}`;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Sort a batch by `(source, external_id)`. The order only has to be the same
 * for every writer, not match Postgres' collation, so plain code-unit order is
 * used. `Array.prototype.sort` is stable: duplicate keys keep the order the
 * agent sent them in.
 */
export function sortByCatalogKey<T extends { data: { source: string }; identity: { externalId: string } }>(
  batch: readonly T[],
): T[] {
  return [...batch].sort(
    (a, b) => compareText(a.data.source, b.data.source) || compareText(a.identity.externalId, b.identity.externalId),
  );
}

/** The batch's catalog rows that already exist, keyed by `catalogRowKey`. */
export async function loadExistingCatalogRows(
  executor: PatchCatalogExecutor,
  keys: readonly CatalogKey[],
): Promise<Map<string, CatalogRowRef>> {
  const found = new Map<string, CatalogRowRef>();
  const unique = [...new Map(keys.map((key) => [keyString(key.source, key.externalId), key])).values()];
  for (let start = 0; start < unique.length; start += PREFETCH_CHUNK) {
    const chunk = unique.slice(start, start + PREFETCH_CHUNK);
    const rows = await executor
      .select({ ...catalogRowColumns, source: patches.source, externalId: patches.externalId })
      .from(patches)
      .where(sql`(${patches.source}, ${patches.externalId}) IN (${sql.join(
        chunk.map((key) => sql`(${key.source}, ${key.externalId})`),
        sql`, `,
      )})`);
    for (const { source, externalId, ...row } of rows) {
      found.set(keyString(source, externalId), row);
    }
  }
  return found;
}

/** Map key for `loadExistingCatalogRows` results. */
export function catalogRowKey(key: CatalogKey): string {
  return keyString(key.source, key.externalId);
}

/**
 * True when at least one column the write sets would change. `updatedAt` is
 * left out: it always differs, and it should move only when something else did.
 * SET expressions and this guard both read the stored row (`"patches"."col"`),
 * so the guard compares exactly what the write would store.
 */
export function catalogRowChanged(set: CatalogSet): SQL {
  const columns = patches as unknown as Record<string, unknown>;
  const clauses = Object.entries(set)
    .filter(([column, value]) => column !== 'updatedAt' && value !== undefined)
    .map(([column, value]) => sql`${columns[column]} IS DISTINCT FROM ${value}`);
  if (clauses.length === 0) return sql`false`;
  return sql`(${sql.join(clauses, sql` OR `)})`;
}

/** What a curated catalog match writes to the shared row; a null severity or category never replaces a stored one. */
type CuratedValues = Pick<CatalogRowRef, 'title' | 'vendor' | 'severity' | 'category'> & { matchedCatalogId: string | null };

/**
 * False when a report leaves `stored` as it is, so `writeCatalogRow` can be
 * skipped. It must be true whenever `catalogRowChanged` would be for the SET the
 * report builds; a needless true only costs the guarded UPDATE. A new column in
 * those SETs needs a line here.
 */
export function catalogRowMayChange(stored: CatalogRowRef, osType: string | null, curated: CuratedValues | null): boolean {
  if (osType !== null && !stored.osTypes?.includes(osType)) return true;
  if (curated === null) return false;
  return stored.title !== curated.title
    || (curated.vendor !== null && stored.vendor !== curated.vendor)
    || stored.curatedCatalogId !== curated.matchedCatalogId
    || (curated.category !== null && stored.category === null)
    || stored.severity === null
    || (stored.severity === 'unknown' && curated.severity !== null && curated.severity !== 'unknown');
}

/**
 * Write one catalog row and return its id. `existing` is the row the batch
 * pre-read found, if any.
 *
 * - Existing row: a conditional UPDATE by id. It writes (and locks) the row only
 *   when a column changes; otherwise it matches nothing and the pre-read id is
 *   used.
 * - New row: INSERT ... ON CONFLICT DO UPDATE with the same guard, which also
 *   covers a row another report inserted after the pre-read. When that row was
 *   unchanged the statement returns nothing, and the id is read back by key.
 */
export async function writeCatalogRow(
  executor: PatchCatalogExecutor,
  existing: CatalogRowRef | undefined,
  values: CatalogInsert,
  set: CatalogSet,
): Promise<CatalogRowRef | null> {
  const changed = catalogRowChanged(set);

  if (existing) {
    const [updated] = await executor
      .update(patches)
      .set(set)
      .where(and(eq(patches.id, existing.id), changed))
      .returning(catalogRowColumns);
    return updated ?? existing;
  }

  const [written] = await executor
    .insert(patches)
    .values(values)
    .onConflictDoUpdate({
      target: [patches.source, patches.externalId],
      set,
      setWhere: changed,
    })
    .returning(catalogRowColumns);
  if (written) return written;

  const [current] = await executor
    .select(catalogRowColumns)
    .from(patches)
    .where(and(eq(patches.source, values.source), eq(patches.externalId, values.externalId)))
    .limit(1);
  return current ?? null;
}
