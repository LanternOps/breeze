/**
 * The place in a flow's run ledger where a page of `GET /flows/:id/runs`
 * starts: (created_at, id), newest first. Both never change on a run, so a run
 * that starts while someone pages moves no page, which an offset cannot give.
 * It names a place and not a row: it still works when its run is gone.
 */
import { sql, type SQL } from 'drizzle-orm';
import { flowRuns } from '../../db/schema/flowRuns';
import { UUID_REGEX } from '../../utils/uuid';

export interface FlowRunsCursor {
  v: 1;
  /**
   * `created_at` in UTC with its microseconds (`createdAtKey`), never through a
   * JS `Date`: that drops them, and a run of the same millisecond with them.
   */
  t: string;
  id: string;
  /** True: the page starts with this run (to read it again). False: after it. */
  from: boolean;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{1,512}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** The text of `created_at` that a cursor carries. */
export const createdAtKey = sql<string>`to_char(${flowRuns.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function isExactTime(value: unknown): value is string {
  // Postgres has no year 0.
  if (typeof value !== 'string' || !TIME_RE.test(value) || value.startsWith('0000')) return false;
  const ms = Date.parse(value);
  // A day that does not exist rolls over in JS and is an error in Postgres.
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function encodeFlowRunsCursor(c: { t: string; id: string; from?: boolean }): string {
  return Buffer.from(JSON.stringify({ v: 1, t: c.t, id: c.id, ...(c.from ? { from: true } : {}) }), 'utf8').toString('base64url');
}

/** Null for anything this module did not write: the route answers 400, and never starts again at the top. */
export function decodeFlowRunsCursor(token: string | null | undefined): FlowRunsCursor | null {
  if (!token || !TOKEN_RE.test(token)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const { v, t, id, from = false } = parsed as Record<string, unknown>;
  if (v !== 1 || !isExactTime(t) || typeof id !== 'string' || !UUID_REGEX.test(id) || typeof from !== 'boolean') return null;
  return { v: 1, t, id, from };
}

/** The runs of the page and of all pages after it. */
export function runsFromCursor(c: FlowRunsCursor): SQL {
  const place = sql`(${c.t}::timestamptz, ${c.id}::uuid)`;
  return c.from
    ? sql`(${flowRuns.createdAt}, ${flowRuns.id}) <= ${place}`
    : sql`(${flowRuns.createdAt}, ${flowRuns.id}) < ${place}`;
}
