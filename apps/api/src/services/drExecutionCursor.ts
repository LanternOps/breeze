import { sql, type SQL } from 'drizzle-orm';
import { drExecutions } from '../db/schema';
import type { DrReadCursor } from './drReadAuthorization';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Opaque position in an execution list ordered by (created_at, id), newest first. */
export function encodeDrExecutionCursor(row: DrReadCursor): string {
  return Buffer.from(JSON.stringify({ t: row.createdAt.toISOString(), id: row.id }), 'utf8').toString('base64url');
}

/** Null for anything this module did not make. */
export function decodeDrExecutionCursor(raw: string): DrReadCursor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const { t, id } = parsed as Record<string, unknown>;
  if (typeof t !== 'string' || typeof id !== 'string' || !UUID_RE.test(id)) return null;
  const createdAt = new Date(t);
  // The round trip refuses an impossible date and any other spelling of one.
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== t) return null;
  return { createdAt, id };
}

/**
 * The executions listed after `cursor`. A JS date holds milliseconds and the
 * column microseconds, so the bound is the stored time of the row itself: the
 * date alone would skip rows of the same millisecond. It stands in only when
 * that row is gone.
 */
export function drExecutionsAfter(cursor: DrReadCursor, orgId: string): SQL {
  const storedTime = sql`(select anchor.created_at from ${drExecutions} anchor where anchor.id = ${cursor.id} and anchor.org_id = ${orgId})`;
  return sql`(${drExecutions.createdAt}, ${drExecutions.id}) < (coalesce(${storedTime}, ${cursor.createdAt.toISOString()}::timestamp), ${cursor.id}::uuid)`;
}

/** Cuts a read of `limit + 1` rows to the page and says whether more follow. */
export function drExecutionPage<T extends DrReadCursor>(rows: T[], limit: number) {
  const data = rows.slice(0, limit);
  const hasMore = rows.length > limit;
  return { data, page: { hasMore, nextCursor: hasMore ? encodeDrExecutionCursor(data.at(-1)!) : null } };
}
