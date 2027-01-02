/*
 * Why the assistant could not do something, as a kind with its own words in
 * every language (`chat.error.*`), never a sentence of the program itself.
 * `error` in the chat store holds one of these kinds, `ai_unavailable`
 * (#14420), or a sentence the server wrote.
 */

export const CHAT_ERROR_KINDS = ['busy', 'network', 'secure', 'agent', 'interrupted', 'unfinished', 'unknown', 'failed'] as const;
export type ChatErrorKind = (typeof CHAT_ERROR_KINDS)[number];

export function isChatErrorKind(error: string): error is ChatErrorKind {
  return (CHAT_ERROR_KINDS as readonly string[]).includes(error);
}

/**
 * The kind of something thrown by a request: no answer arrived. The sentences
 * are Rust's (src-tauri/src/lib.rs: the *_CONNECT_ERROR constants,
 * CLIENT_CERTIFICATE_REJECTED_ERROR, NO_ANSWER_ERROR, HELPER_TOKEN_UNAVAILABLE and
 * load_agent_config_full); chatErrors.test.ts reads them from there.
 */
export function thrownErrorKind(err: unknown): ChatErrorKind {
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith('Cannot connect to the Breeze server')) {
    return message.includes('certificate') ? 'secure' : 'network';
  }
  if (/^(Failed to read response body|The Breeze server did not answer)/.test(message)) return 'network';
  if (/credentials from the Breeze agent|requires the Breeze agent|Agent configuration is corrupt/.test(message)) {
    return 'agent';
  }
  // fetch() in browser development.
  if (err instanceof TypeError) return 'network';
  return 'failed';
}

/**
 * True when what was thrown says that the server never got the request: it was
 * not reached, or nothing was sent for want of the agent's credentials. Any
 * other failure without an answer leaves it open.
 */
export function neverSent(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.startsWith('Cannot connect to the Breeze server') || thrownErrorKind(err) === 'agent';
}

/** A machine code such as AI_BUDGET_LOCK_TIMEOUT, which says nothing to a person. */
const CODE = /^[A-Za-z0-9]+(_[A-Za-z0-9]+)+$/;

/** The server's own sentence in a refused answer, or the kind when it sent none. */
export function refusedError(body: unknown): string {
  const error = (body as { error?: unknown } | null)?.error;
  if (error === 'ai_unavailable') return error;
  if (typeof error !== 'string' || !error.trim() || CODE.test(error)) return 'failed';
  return error;
}
