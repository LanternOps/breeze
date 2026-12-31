/** A read without its whole answer for this long counts as failed. */
const READ_LIMIT_MS = 30_000;

/**
 * Ends a read that does not end by itself. `read` covers the whole answer: one
 * that stops half way has a response, and no end.
 */
export function withinReadLimit<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: number | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(() => {
      reject(new DOMException('No complete answer in time', 'TimeoutError'));
      controller.abort();
    }, READ_LIMIT_MS);
  });
  return Promise.race([read(controller.signal), limit]).finally(() => window.clearTimeout(timer));
}
