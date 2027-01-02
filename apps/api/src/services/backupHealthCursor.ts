// apps/api/src/services/backupHealthCursor.ts
/**
 * Keyset cursor for the unified backup-health feed.
 *
 * The feed is a merge of two independently-queried legs (Breeze devices,
 * provider devices), so there is no single base-table primary key to walk.
 * The key is `(lower(name), key)` where `key` is the row's globally unique
 * `'breeze:<uuid>'` / `'provider:<uuid>'` identity — that pair is TOTAL, which
 * matters here: two machines called "SRV01" in different orgs are the everyday
 * case in an MSP fleet, and ordering on the name alone leaves their relative
 * order undefined between two page requests, so a client paging the fleet sees
 * one twice and misses the other.
 *
 * `n` is stored ALREADY LOWER-CASED. Both sides of the keyset predicate then
 * compare `lower(<name expr>)` against a plain bound string under `COLLATE "C"`
 * — byte order in Postgres, code-point order in JS — so the SQL walk and the
 * in-memory merge can never disagree about which row comes next. Comparing raw
 * names would put the two under different collations (the database's, and
 * JavaScript's `<`), which is exactly how a keyset develops a hole.
 */

import type { BackupRecency, ExternalBackupStatus } from '@breeze/shared';

/** Wire shape of the opaque token. `v` is bumped on an incompatible change;
 *  {@link decodeBackupHealthCursor} rejects an unknown version rather than
 *  silently mis-walking it. */
export interface BackupHealthCursor {
  v: 1;
  /** Last-row name, lower-cased. */
  n: string;
  /** Last-row `BackupHealthRow.key`. */
  k: string;
}

export const BASE64URL_TOKEN_RE = /^[A-Za-z0-9_-]{1,4096}$/;
export const ROW_KEY_RE = /^(?:breeze|provider):[0-9a-fA-F-]{36}$/;

/** Per-request default page size when the client passes no `limit`. */
export const BACKUP_HEALTH_DEFAULT_LIMIT = 50;
/** Defensive per-response ceiling — one page stays a small JSON body even with
 *  28 history cells and a data-source array on every row. */
export const BACKUP_HEALTH_MAX_LIMIT = 200;

/** The filters that a row passes only once it is derived, named in the cursor of the list they narrow. */
export interface DerivedStatusFilter {
  lastStatus?: readonly ExternalBackupStatus[];
  recency?: readonly BackupRecency[];
}

/** One spelling for one filter; undefined without one, so that the cursor of any other list stays as it was. */
function filterMark({ lastStatus = [], recency = [] }: DerivedStatusFilter): string | undefined {
  if (lastStatus.length + recency.length === 0) return undefined;
  return [lastStatus, recency].map((values) => [...new Set<string>(values)].sort().join(',')).join(';');
}

/** The token of a cursor of either kind. */
export function encodeCursorToken(cursor: object, filter: DerivedStatusFilter = {}): string {
  return Buffer.from(JSON.stringify({ ...cursor, f: filterMark(filter) }), 'utf8').toString('base64url');
}

/** What a token holds, or null when it is none. */
export function parseCursorToken(token: string): Record<string, unknown> | null {
  if (!BASE64URL_TOKEN_RE.test(token)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** False for the cursor of a list with another `lastStatus` or `recency`. A token that is no cursor is not judged here. */
export function cursorHasFilter(token: string, filter: DerivedStatusFilter): boolean {
  const parsed = parseCursorToken(token);
  return !parsed || parsed.f === filterMark(filter);
}

export function encodeBackupHealthCursor(c: BackupHealthCursor, filter?: DerivedStatusFilter): string {
  return encodeCursorToken(c, filter);
}

/**
 * Decode + validate an incoming token. Returns null on ANY malformed input so
 * the route can 400 cleanly on adversarial input instead of throwing a 500.
 */
export function decodeBackupHealthCursor(token: string | undefined | null): BackupHealthCursor | null {
  const p = token ? parseCursorToken(token) : null;
  if (!p || p.v !== 1) return null;
  if (typeof p.n !== 'string' || p.n.length > 512) return null;
  if (typeof p.k !== 'string' || !ROW_KEY_RE.test(p.k)) return null;
  return { v: 1, n: p.n, k: p.k };
}

/** The cursor that resumes AFTER the given row. */
export function cursorFromRow(row: { key: string; name: string }): BackupHealthCursor {
  return { v: 1, n: row.name.toLowerCase(), k: row.key };
}

/**
 * In-memory twin of the SQL `ORDER BY lower(name) COLLATE "C", key COLLATE "C"`.
 * Sorts ascending. Used to merge the two legs and to slice a batch at the
 * cursor; expressing the order once keeps the merge and the walk aligned.
 */
export function compareRowKeys(
  a: { key: string; name: string },
  b: { key: string; name: string },
): number {
  const an = a.name.toLowerCase();
  const bn = b.name.toLowerCase();
  if (an !== bn) return an < bn ? -1 : 1;
  if (a.key === b.key) return 0;
  return a.key < b.key ? -1 : 1;
}
