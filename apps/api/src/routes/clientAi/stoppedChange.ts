/**
 * AI for Office: a change that was under way when the person pressed Stop.
 *
 * The person may have pressed Apply just before, so the change can be in the
 * document although its request was closed, or its success may be stored here
 * and not yet be handed over. The assistant does not learn that from the
 * result: an interrupt replaces every open result by the assistant
 * process's own words, "the tool use was rejected ... NOT written". So it is told
 * with the next question, from the stored rows, which outlive this process.
 */
import { desc, eq } from 'drizzle-orm';
import { db } from '../../db';
import { aiMessages } from '../../db/schema';
import { CLIENT_TOOL_REGISTRIES } from '../../services/clientAiTools';

/** The stored result of a request that was open at Stop. Also how it is found again: nothing else is stored about it. */
export const STOPPED_RESULT =
  'Stopped by the user. If this was a change, it may already be in the document: read the place before you propose it again.';

/** More rows than one answer leaves after the requests that were open at its end. */
const NEWEST_ROWS = 50;

const isWrite = (toolName: string): boolean =>
  Object.values(CLIENT_TOOL_REGISTRIES).some((tools) => tools[toolName]?.mutating === true);

type Row = Pick<typeof aiMessages.$inferSelect, 'role' | 'content' | 'toolName' | 'toolOutput'>;

const errorOf = (row: Row): unknown => (row.toolOutput as { error?: unknown } | null)?.error;

/**
 * What the assistant has to know before the next question, or null. Read it
 * before the question is stored, in the caller's DB context. Questions after the
 * last answer are passed over: they never reached the assistant.
 */
export async function stoppedChangeNote(sessionId: string): Promise<string | null> {
  const newest = await db
    .select({ role: aiMessages.role, content: aiMessages.content, toolName: aiMessages.toolName, toolOutput: aiMessages.toolOutput })
    .from(aiMessages)
    .where(eq(aiMessages.sessionId, sessionId))
    .orderBy(desc(aiMessages.createdAt))
    .limit(NEWEST_ROWS);
  const start = newest.findIndex((row) => row.role !== 'user');
  if (start === -1) return null;
  const end = newest.findIndex((row, i) => i > start && row.role === 'user');
  const lastAnswer = newest.slice(start, end === -1 ? undefined : end);
  // Words of the assistant show that it got the results before them. A row without
  // words does not: it is a request, perhaps one that was made at the same time.
  const spoke = lastAnswer.findIndex((row) => row.role === 'assistant' && row.content);
  const changes = new Set(lastAnswer.flatMap((row, i) =>
    row.role === 'tool_result' && row.toolName && isWrite(row.toolName)
      && (errorOf(row) === STOPPED_RESULT || (errorOf(row) === undefined && (spoke === -1 || i < spoke)))
      ? [row.toolName] : []));
  if (changes.size === 0) return null;
  return '[Note from Breeze, not written by the user] Your last answer was stopped or broke off while a change was under way '
    + `(${[...changes].join(', ')}). That change may already be in the document, whatever its result says. `
    + 'Read the place in the document before you propose it again.';
}
