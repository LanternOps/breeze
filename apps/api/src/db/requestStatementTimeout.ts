/**
 * A default per-statement limit for user-facing requests.
 *
 * PostgreSQL's own default is no `statement_timeout`. With this limit, a
 * statement that runs or waits on a lock longer than it is cancelled so the
 * request stops holding a pooled connection. It is applied transaction-locally
 * in the RLS prologue:
 *
 * - by the middlewares that wrap a whole user-facing request in one
 *   transaction (`withRequestDbAccessContext` /
 *   `withResolvedRequestDbAccessContext` in `./index`), and
 * - through the request statement budget (`./requestStatementBudget`), which
 *   the same middlewares enter, to every fresh non-system transaction the
 *   request opens for itself (routes and MCP tool calls that manage their own
 *   database context, partner API writes).
 *
 * Those requests are: web app sessions, API keys, OAuth and MCP connections,
 * partner service principals, the partner API (reads and writes), the client
 * AI, the Office add-ins and the customer portal.
 *
 * Not limited: device and helper check-ins, background jobs, background work a
 * request queues or defers to run after it (after-commit and after-exit tasks,
 * detached background processing), system-scope transactions a request opens
 * beside its own transaction, and AI chat turn tool calls. A streamed response
 * body and anything else the handler itself starts are part of the request and
 * are limited, and the request's own transaction is limited whatever its scope.
 */

export const DEFAULT_DB_REQUEST_STATEMENT_TIMEOUT_MS = 60_000;

/** Postgres stores `statement_timeout` as an int of milliseconds. */
const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647;
/** A sub-second limit would cancel ordinary queries, so it is treated as a misconfiguration. */
const MIN_STATEMENT_TIMEOUT_MS = 1_000;

/**
 * `DB_REQUEST_STATEMENT_TIMEOUT_MS`, parsed like the other DB deadline knobs
 * (`readDeadlineKnobMs` in `./prologueDeadline`): garbage or negative falls
 * back to the default, `0` is an explicit and honoured "off", positive values
 * below 1000 are clamped to 1000, and the value is capped at the largest
 * `statement_timeout` Postgres accepts.
 */
export function getDbRequestStatementTimeoutMs(): number {
  const raw = Number.parseInt(process.env.DB_REQUEST_STATEMENT_TIMEOUT_MS ?? '', 10);
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_DB_REQUEST_STATEMENT_TIMEOUT_MS;
  if (raw === 0) return 0;
  return Math.min(Math.max(raw, MIN_STATEMENT_TIMEOUT_MS), MAX_STATEMENT_TIMEOUT_MS);
}

/** SQLSTATE `query_canceled`. */
const QUERY_CANCELED = '57014';
const MAX_CAUSE_DEPTH = 3;

/**
 * True when `err` (or one of its causes, up to three levels, as Drizzle wraps
 * the driver error) is a Postgres `57014` raised because `statement_timeout`
 * expired.
 *
 * `57014` alone is not enough: Postgres raises the same SQLSTATE for a
 * statement cancelled on purpose ("canceling statement due to user request",
 * from `pg_cancel_backend` and the wedged-backend reclaimer), and those must
 * not be reported as a request that ran too long. The message is the only
 * thing that distinguishes them.
 */
export function isStatementTimeoutError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current && typeof current === 'object'; depth += 1) {
    const node = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (node.code === QUERY_CANCELED) {
      return typeof node.message === 'string' && node.message.includes('statement timeout');
    }
    current = node.cause;
  }
  return false;
}
