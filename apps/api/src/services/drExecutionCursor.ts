import { sql, type SQL } from 'drizzle-orm';
import { drExecutions } from '../db/schema';
import type { DrReadCursor } from './drReadAuthorization';
import { decryptSecret, encryptSecret, isEncryptedSecret } from './secretCrypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CURSOR_AAD = 'dr-execution-cursor';

/**
 * Position in an execution list ordered by (created_at, id), newest first.
 * Sealed: it can name a row that is not part of the answer.
 */
export function encodeDrExecutionCursor(row: DrReadCursor): string {
  const sealed = encryptSecret(JSON.stringify({ t: row.createdAt.toISOString(), id: row.id }), { aad: CURSOR_AAD });
  if (!sealed) throw new Error('DR execution cursor could not be sealed');
  return Buffer.from(sealed, 'utf8').toString('base64url');
}

/** Null for anything this module did not make. */
export function decodeDrExecutionCursor(raw: string): DrReadCursor | null {
  let parsed: unknown;
  try {
    const sealed = Buffer.from(raw, 'base64url').toString('utf8');
    if (!isEncryptedSecret(sealed)) return null;
    parsed = JSON.parse(decryptSecret(sealed, { aad: CURSOR_AAD }) ?? 'null');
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

/**
 * Cuts a read of `limit + 1` rows to the page and says whether more may
 * follow: after the last row of a full page, or from `stoppedAt`, where a
 * bounded scan ended before the page was full.
 */
export function drExecutionPage<T extends DrReadCursor>(rows: T[], limit: number, stoppedAt: DrReadCursor | null = null) {
  const data = rows.slice(0, limit);
  const next = rows.length > limit ? data.at(-1)! : stoppedAt;
  return { data, page: { hasMore: next !== null, nextCursor: next && encodeDrExecutionCursor(next) } };
}
