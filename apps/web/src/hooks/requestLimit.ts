import { createCancellableRequest } from '../lib/cancellableRequest';

/**
 * One request of a reader that sends several under one signal: it ends with that signal,
 * and after the 30 seconds that `fetchWithAuth` waits when it is given none, or `timeoutMs`.
 */
export async function withRequestLimit<T>(signal: AbortSignal, send: (signal: AbortSignal) => Promise<T>, timeoutMs?: number): Promise<T> {
  const request = createCancellableRequest(timeoutMs);
  try {
    return await send(AbortSignal.any([signal, request.signal]));
  } finally {
    request.settle();
  }
}
