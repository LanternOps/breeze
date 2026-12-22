/**
 * A request statement cancelled by a statement timeout answered as 503
 * `DB_STATEMENT_TIMEOUT`, not as an unexplained 500. The timeout is either the
 * request's default limit (`DB_REQUEST_STATEMENT_TIMEOUT_MS`, applied by
 * `withRequestDbAccessContext` / `withResolvedRequestDbAccessContext` and, for
 * transactions the request opens itself, the request statement budget)
 * or a shorter limit a route set itself for one statement
 * (`set_config('statement_timeout', …, true)`); Postgres reports both the same
 * way, so both are mapped here.
 *
 * No Retry-After: the same request would most likely run just as long again.
 * Not reported to Sentry: `breeze_db_statement_timeout_responses_total` and
 * one `[db-statement-timeout]` log line (method + matched route pattern, never
 * the concrete path or the SQL) carry the signal.
 *
 * A statement cancelled on purpose (`pg_cancel_backend`, the wedged-backend
 * reclaimer) shares SQLSTATE 57014 but is not matched; see
 * `isStatementTimeoutError`.
 */
import type { Context } from 'hono';
import { isStatementTimeoutError } from '../db/requestStatementTimeout';
import { recordDbStatementTimeoutResponse } from '../services/admission/admissionMetrics';
import { safeMatchedRouteLabel } from '../services/safeRequestLabel';

export function dbStatementTimeoutResponse(err: unknown, c: Context): Response | null {
  if (!isStatementTimeoutError(err)) return null;
  recordDbStatementTimeoutResponse();
  c.set('rejectReason', 'db_statement_timeout');
  c.header('Cache-Control', 'no-store');
  console.warn(
    `[db-statement-timeout] ${c.req.method} ${safeMatchedRouteLabel(c)}: a statement timeout cancelled a statement `
      + '(the request limit DB_REQUEST_STATEMENT_TIMEOUT_MS, or a shorter limit the route set itself); answered 503',
  );
  return c.json({ error: 'The request took too long to complete', code: 'DB_STATEMENT_TIMEOUT' }, 503);
}
