/**
 * AI for Office: what became of a tool call, for GET /client-ai/sessions/:id.
 *
 * The transcript (`ai_messages`) holds two rows per call, the request and the
 * result, and neither says how the call ended. The ledger row
 * (`ai_tool_executions`) does. Both are written by persistClientToolResult
 * (services/clientAiTools.ts) in ONE transaction, and `created_at` defaults to
 * `now()`, the transaction's own start time in microseconds. So within a
 * session the same tool name and the same `created_at` name the same call. The
 * comparison has to run in the database: a JavaScript Date keeps milliseconds.
 *
 * Only the outcome leaves the server. The ledger's error text is read to tell a
 * timeout from a failure and is never returned.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../../db';
import { aiMessages, aiToolExecutions } from '../../db/schema';
import { STOPPED_RESULT } from './stoppedChange';

export type ClientToolStatus = 'completed' | 'rejected' | 'timed_out' | 'failed';

export interface ToolExecutionRow {
  messageId: string;
  toolUseId: string | null;
  toolName: string;
  status: (typeof aiToolExecutions.$inferSelect)['status'];
  errorMessage: string | null;
}

interface ToolMessage {
  id: string;
  role: string;
  toolName: string | null;
  toolUseId: string | null;
  toolOutput: unknown;
}

/** The stored outcome of every finished tool call of a session. Runs in the caller's DB context. */
export async function loadToolExecutions(sessionId: string): Promise<ToolExecutionRow[]> {
  return db
    .select({
      messageId: aiMessages.id,
      toolUseId: aiMessages.toolUseId,
      toolName: aiToolExecutions.toolName,
      status: aiToolExecutions.status,
      errorMessage: aiToolExecutions.errorMessage,
    })
    .from(aiMessages)
    .innerJoin(aiToolExecutions, and(
      eq(aiToolExecutions.sessionId, aiMessages.sessionId),
      eq(aiToolExecutions.toolName, aiMessages.toolName),
      eq(aiToolExecutions.createdAt, aiMessages.createdAt),
    ))
    .where(and(eq(aiMessages.sessionId, sessionId), eq(aiMessages.role, 'tool_result')));
}

/**
 * The tool bridge (services/clientAiToolBridge.ts) words its own timeout and
 * the ledger stores it as `failed`; the sentence is the only stored sign.
 * toolStatus.test.ts drives the real bridge, so rewording it fails there.
 */
function isBridgeTimeout(row: ToolExecutionRow): boolean {
  const text = row.errorMessage;
  if (!text?.startsWith(`Tool '${row.toolName}' timed out after `)) return false;
  return /^\d+s — /.test(text.slice(`Tool '${row.toolName}' timed out after `.length));
}

export function toolStatusOf(row: ToolExecutionRow): ClientToolStatus | null {
  switch (row.status) {
    case 'completed':
    case 'rejected':
      return row.status;
    case 'failed':
      // Closed by Stop: the change may have been made all the same.
      if (row.errorMessage === STOPPED_RESULT) return null;
      return isBridgeTimeout(row) ? 'timed_out' : 'failed';
    default:
      return null;
  }
}

/** Refused by the SDK before any handler ran: there is a result row and no ledger row. */
function wasDropped(message: ToolMessage): boolean {
  return message.role === 'tool_result'
    && (message.toolOutput as { droppedBeforeExecution?: unknown } | null)?.droppedBeforeExecution === true;
}

/**
 * Adds `toolStatus` to every row: a request and its result get the same one
 * (they share `toolUseId`), a row without a tool, or one whose outcome is not
 * stored or not clear, gets null.
 */
export function withToolStatus<T extends ToolMessage>(
  messages: T[],
  executions: ToolExecutionRow[],
): Array<T & { toolStatus: ClientToolStatus | null }> {
  const byKey = new Map<string, ClientToolStatus | null>();
  const note = (key: string, status: ClientToolStatus | null) => {
    // Two answers that disagree are no answer.
    byKey.set(key, byKey.has(key) && byKey.get(key) !== status ? null : status);
  };
  const keyOf = (toolUseId: string | null, messageId: string) =>
    toolUseId === null ? `row:${messageId}` : `call:${toolUseId}`;

  for (const row of executions) note(keyOf(row.toolUseId, row.messageId), toolStatusOf(row));
  for (const message of messages) {
    const key = keyOf(message.toolUseId, message.id);
    if (!byKey.has(key) && wasDropped(message)) byKey.set(key, 'failed');
  }
  return messages.map((message) => ({
    ...message,
    toolStatus: message.toolName === null ? null : (byKey.get(keyOf(message.toolUseId, message.id)) ?? null),
  }));
}
