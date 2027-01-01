import { sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { db, withDbTransaction } from '../db';
import { tightenStatementTimeout } from '../db/lockTimeout';
import { isStatementTimeoutError } from '../db/requestStatementTimeout';
import { safeErrorMessage } from '../services/aiModels/safeDbError';
import { captureException } from '../services/sentry';

/** A part of the search that the answer can do without. */
export type OptionalSearchPart = 'identifiers' | 'flows';

/**
 * Longest time for one statement of each optional part. A person waits for the
 * answer, and the names wait with it.
 */
export const OPTIONAL_READ_LIMIT_MS: Record<OptionalSearchPart, number> = { identifiers: 2_000, flows: 1_000 };

/**
 * Runs an optional read of `GET /search` in a savepoint with a statement limit
 * of its own. A read that fails or runs out of time gives null, and what was
 * read before and what is read next is not affected.
 *
 * Never start it beside other statements in a `Promise.all`
 * (docs/agents/tenancy-rls.md): run it after them, one at a time.
 */
export async function readOptionalPart<T>(c: Context, part: OptionalSearchPart, read: () => Promise<T>): Promise<T | null> {
  try {
    return await withDbTransaction(async () => {
      const priorMs = await tightenStatementTimeout(db, OPTIONAL_READ_LIMIT_MS[part]);
      if (priorMs === null) throw new Error('GET /search: could not read the statement_timeout to restore');
      const found = await read();
      // A released savepoint keeps its settings, a rolled back one does not.
      await db.execute(sql.raw(`SET LOCAL statement_timeout = ${priorMs}`));
      return found;
    });
  } catch (err) {
    if (isStatementTimeoutError(err)) {
      console.warn(`[search] ${part} ran out of time and are missing from the answer`);
    } else {
      console.error(`[search] ${part} could not be read and are missing from the answer: ${safeErrorMessage(err)}`);
      captureException(err, c);
    }
    return null;
  }
}
