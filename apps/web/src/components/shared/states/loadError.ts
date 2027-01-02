import { extractApiError } from '@/lib/apiError';

/** Which state draws the failure. Not `LoadErrorKind` of `lib/httpError.ts`, which only tells a denial from the rest. */
export type LoadFailureKind = 'forbidden' | 'notFound' | 'error' | 'timeout';

/** Why a read failed, as the state parts draw it. */
export interface LoadError {
  kind: LoadFailureKind;
  /** The server's own message, when it sent one. */
  message?: string;
  /** Of a refusal: the server's code for it. The app has its own sentence for some (`errors:`). */
  code?: string;
  /**
   * False when the same request would fail again: the page then offers no Retry.
   * A refused record page offers one all the same (`RecordState`): access can come back.
   */
  retryable: boolean;
}

const KINDS: ReadonlySet<unknown> = new Set<LoadFailureKind>(['forbidden', 'notFound', 'error', 'timeout']);

function isLoadError(value: unknown): value is LoadError {
  if (typeof value !== 'object' || value === null) return false;
  const { kind, retryable } = value as { kind?: unknown; retryable?: unknown };
  return KINDS.has(kind) && typeof retryable === 'boolean';
}

/**
 * The state for a failed response. Null for a 401: the auth redirect handles
 * it, so the page draws nothing. `body` is the parsed response, if there is one.
 */
export function loadErrorFromStatus(status: number, body?: unknown): LoadError | null {
  if (status === 401) return null;
  const message = extractApiError(body, '');
  const code = status === 403 ? (body as { code?: unknown } | null | undefined)?.code : undefined;
  return {
    ...classify(status, body),
    ...(message ? { message } : {}),
    ...(typeof code === 'string' && code ? { code } : {}),
  };
}

/**
 * The API's codes for a query over its time budget: a list's own, and the
 * general one of `dbStatementTimeoutResponse.ts`. Both answer 503, as other
 * outages do.
 */
const TIMEOUT_CODES: ReadonlySet<unknown> = new Set(['LIST_QUERY_TIMEOUT', 'DB_STATEMENT_TIMEOUT']);

function isQueryTimeout(body: unknown): boolean {
  return typeof body === 'object' && body !== null && TIMEOUT_CODES.has((body as { code?: unknown }).code);
}

function classify(status: number, body: unknown): Pick<LoadError, 'kind' | 'retryable'> {
  if (status === 403) return { kind: 'forbidden', retryable: false };
  if (status === 404) return { kind: 'notFound', retryable: false };
  if (status === 408 || status === 504 || (status === 503 && isQueryTimeout(body))) {
    return { kind: 'timeout', retryable: true };
  }
  return { kind: 'error', retryable: status >= 500 || status === 429 };
}

/**
 * The state for a read that threw, whatever threw it:
 * - a `LoadError` (or the null of one) thrown on by the page's loader is returned as it is;
 * - an abort, which the page asked for, and an ended session, which the auth redirect handles, give null;
 * - an error that carries a failed response's `status` (`HttpError`, `ActionError`) is read like that response.
 *   Only its `body` gives a message: an error's own text is often just "403 Forbidden".
 * Anything else may pass, so it is retryable. Its text ("Failed to fetch") is logged, not shown.
 */
export function loadErrorFromThrown(err: unknown): LoadError | null {
  if (err === null || isLoadError(err)) return err;
  const { name, status, body, code } = (typeof err === 'object' ? err : {}) as {
    name?: unknown;
    status?: unknown;
    body?: unknown;
    code?: unknown;
  };
  // By name: this part does not import the auth store.
  if (name === 'AbortError' || name === 'AuthSessionExpiredError') return null;
  if (name === 'TimeoutError') return { kind: 'timeout', retryable: true };
  // `ActionError` has status 0 for a request that got no answer.
  if (typeof status === 'number' && status >= 400) return loadErrorFromStatus(status, body ?? { code });
  console.error('[states] a read failed without a response the page could use', err);
  return { kind: 'error', retryable: true };
}
