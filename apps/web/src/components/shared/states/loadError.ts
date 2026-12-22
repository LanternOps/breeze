import { extractApiError } from '@/lib/apiError';

export type LoadErrorKind = 'forbidden' | 'notFound' | 'error' | 'timeout';

/** Why a read failed, as the state parts draw it. */
export interface LoadError {
  kind: LoadErrorKind;
  /** The server's own message, when it sent one. */
  message?: string;
  /** False when the same request would fail again: the page then offers no Retry. */
  retryable: boolean;
}

/**
 * The state for a failed response. Null for a 401: the auth redirect handles
 * it, so the page draws nothing. `body` is the parsed response, if there is one.
 */
export function loadErrorFromStatus(status: number, body?: unknown): LoadError | null {
  if (status === 401) return null;
  const message = extractApiError(body, '');
  return { ...classify(status), ...(message ? { message } : {}) };
}

function classify(status: number): Pick<LoadError, 'kind' | 'retryable'> {
  if (status === 403) return { kind: 'forbidden', retryable: false };
  if (status === 404) return { kind: 'notFound', retryable: false };
  if (status === 408 || status === 504) return { kind: 'timeout', retryable: true };
  return { kind: 'error', retryable: status >= 500 || status === 429 };
}

/**
 * The state for a request that threw. Null for an abort, which the page asked
 * for. The browser's own text ("Failed to fetch") is not shown, only logged.
 */
export function loadErrorFromThrown(err: unknown): LoadError | null {
  const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined;
  if (name === 'AbortError') return null;
  if (name === 'TimeoutError') return { kind: 'timeout', retryable: true };
  console.error('[states] a read failed before the server answered', err);
  return { kind: 'error', retryable: true };
}
