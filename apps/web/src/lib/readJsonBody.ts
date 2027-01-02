import { i18n } from './i18n';

/** By its name `friendlyFetchError` makes the sentence again when it is drawn, in the language of that moment. */
const unreadable = (cause?: unknown): Error =>
  Object.assign(new Error(i18n.t('common:loadErrors.invalidResponse'), { cause }), { name: 'SyntaxError' });

/**
 * The parsed body of an answer that came with a good status. Throws when it
 * cannot be read (a proxy's HTML page, an answer that was cut off, a bare
 * `null`): `.catch(() => null)` in its place turns a failed read into "there is
 * nothing here". The error's text can be shown as it is, and `loadErrorFromThrown`
 * makes a retryable failure of it. For the body of a refusal, where only the
 * reason may be missing, `.catch(() => null)` inside `if (!response.ok)` is right.
 */
export async function readJsonBody<T = unknown>(response: Response): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (cause) {
    // A time limit or a cancelled read keeps its own name: it is told apart from this.
    const name = (cause as { name?: unknown } | null)?.name;
    if (name === 'AbortError' || name === 'TimeoutError') throw cause;
    throw unreadable(cause);
  }
  if (body === null || body === undefined) throw unreadable();
  return body as T;
}
