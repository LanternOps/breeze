import { randomUUID } from 'node:crypto';
import type { BulkItemsResult, BulkItemOutcome } from '@breeze/shared/types';
import { safeErrorMessage } from '../services/aiModels/safeDbError';
import { withDbAccessContext, runOutsideDbContext, type DbAccessContext } from '../db';

export interface BulkResult {
  total: number;
  succeeded: number;
  skipped: number;
  failed: number;
  skippedReasons: Record<string, number>;
}

const SKIP_STATUSES = new Set([400, 403, 404, 409]);

function asServiceError(err: unknown): { status: number; code?: string; message?: string } | null {
  if (err && typeof err === 'object' && 'status' in err && typeof (err as { status: unknown }).status === 'number') {
    return err as { status: number; code?: string; message?: string };
  }
  return null;
}

/**
 * Run a per-item async operation over a list of ids, isolating per-item failures.
 * Expected 4xx service errors (not-a-draft, org-denied, not-found, invalid-state)
 * count as `skipped` (tallied by `.code`); anything else counts as `failed`.
 */
export async function runBulk<T>(
  ids: string[],
  perItem: (id: string) => Promise<T>
): Promise<BulkResult> {
  const result: BulkResult = { total: ids.length, succeeded: 0, skipped: 0, failed: 0, skippedReasons: {} };
  for (const id of ids) {
    try {
      await perItem(id);
      result.succeeded++;
    } catch (err) {
      const svc = asServiceError(err);
      if (svc && SKIP_STATUSES.has(svc.status)) {
        result.skipped++;
        const code = svc.code ?? 'OTHER';
        result.skippedReasons[code] = (result.skippedReasons[code] ?? 0) + 1;
      } else {
        result.failed++;
        console.error('[runBulk] item failed:', id, err instanceof Error ? err.message : err);
      }
    }
  }
  return result;
}

/**
 * Like {@link runBulk}, but runs EACH item in its own short RLS transaction
 * instead of the caller's ambient request transaction.
 *
 * Why this matters (do not collapse back into a plain `runBulk` on the
 * request transaction):
 *  - **Correct partial-success counts.** On the shared request transaction a
 *    Postgres-level error (FK/trigger) aborts the whole transaction, so every
 *    "succeeded" item silently rolls back at commit while still being counted.
 *    Per-item transactions make each success durable independent of siblings.
 *  - **Connection-pool safety (#1105).** The bulk loop can do slow per-item
 *    work (a quote/invoice email send, a sub-transaction in issue/void). On
 *    one held request transaction that pins a single pooled connection
 *    idle-in-transaction for the whole batch; per-item transactions release
 *    the connection between items.
 *
 * `runOutsideDbContext` exits the ambient request context so each
 * `withDbAccessContext(ctx, …)` opens a fresh transaction; `ctx` re-establishes
 * the caller's exact RLS scope (build it with `dbAccessContextFromAuth`) so
 * tenant isolation is identical to the request path.
 *
 * `afterItemCommit` (#3905) runs for each item AFTER its own transaction has
 * committed and BEFORE the next item starts — the seam for post-commit work
 * that must not be done under the item's locks, such as the deferred quote
 * email (`services/quoteLifecycle.ts`, DeferredQuoteEmail). It is inside the
 * same per-item try/catch as `perItem`, so a throw from it counts the item the
 * way any other item failure counts; a best-effort hook should swallow its own
 * errors rather than turn a committed item into a reported failure.
 */
export async function runBulkIsolated<T>(
  ctx: DbAccessContext,
  ids: string[],
  perItem: (id: string) => Promise<T>,
  afterItemCommit?: (id: string, value: T) => Promise<void>
): Promise<BulkResult> {
  return runOutsideDbContext(() =>
    runBulk(ids, async (id) => {
      const value = await withDbAccessContext(ctx, () => perItem(id));
      if (afterItemCommit) await afterItemCommit(id, value);
      return value;
    })
  );
}

/** Thrown by a `runBulkItems` per-item callback for an expected, coded refusal; recorded as `skipped`. */
export class BulkItemRefusal<Code extends string> extends Error {
  constructor(public readonly code: Code, message?: string) {
    super(message ?? code);
    this.name = 'BulkItemRefusal';
  }
}

/**
 * Multi-select bulk runner (#7947) returning the shared per-item result shape.
 *
 * - Isolation matches {@link runBulkIsolated}: inside `runOutsideDbContext`,
 *   each item runs in its own `withDbAccessContext(ctx, ...)` transaction,
 *   strictly in sequence (never concurrently), so one failure neither aborts
 *   nor rolls back the others.
 * - `batchId` (`options.batchId` or a fresh UUID) is passed to every `perItem`
 *   call (callers record it in each item's audit `details.batchId`) and
 *   returned on the result.
 * - Duplicates are folded before the loop by `key(id)`: the first occurrence
 *   wins and order is preserved. `total` counts distinct items and `results`
 *   has one entry per distinct item, in order.
 * - A thrown {@link BulkItemRefusal} is `skipped` with its code, tallied in
 *   `skippedReasons`. Any other throw is `failed` with no code and is logged.
 * - A returned `{ outcome, code }` is recorded as-is; `code` is informational
 *   on `succeeded` / `unchanged`.
 * - succeeded + unchanged + skipped + failed === total.
 * - `options.onItemCommitted`, when given, is awaited for each `succeeded` or
 *   `unchanged` item right after its transaction commits and before the next
 *   item starts (the seam for per-item audits, so a request that stops
 *   partway leaves one for every item already written). Not called for a
 *   skipped or failed item. A throw from it is logged with the batch id and
 *   changes neither the item's outcome nor the rest of the loop.
 */
export async function runBulkItems<Id, Code extends string>(
  ctx: DbAccessContext,
  items: Id[],
  key: (id: Id) => string,
  perItem: (id: Id, batchId: string) => Promise<{ outcome: 'succeeded' | 'unchanged'; code?: Code }>,
  options?: {
    batchId?: string;
    onItemCommitted?: (id: Id, itemResult: { outcome: 'succeeded' | 'unchanged'; code?: Code }, batchId: string) => Promise<void> | void;
  },
): Promise<BulkItemsResult<Id, Code>> {
  const batchId = options?.batchId ?? randomUUID();
  const seen = new Set<string>();
  const distinct: Id[] = [];
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    distinct.push(item);
  }

  const result: BulkItemsResult<Id, Code> = {
    batchId,
    total: distinct.length,
    succeeded: 0,
    unchanged: 0,
    skipped: 0,
    failed: 0,
    skippedReasons: {},
    results: [],
  };

  return runOutsideDbContext(async () => {
    for (const id of distinct) {
      let outcome: BulkItemOutcome;
      let code: Code | undefined;
      try {
        const value = await withDbAccessContext(ctx, () => perItem(id, batchId));
        outcome = value.outcome;
        code = value.code;
      } catch (err) {
        if (err instanceof BulkItemRefusal) {
          outcome = 'skipped';
          code = err.code as Code;
          result.skippedReasons[code] = (result.skippedReasons[code] ?? 0) + 1;
        } else {
          outcome = 'failed';
          console.error('[runBulkItems] item failed:', { batchId, item: key(id), error: safeErrorMessage(err) });
        }
      }
      result[outcome]++;
      result.results.push(code === undefined ? { id, outcome } : { id, outcome, code });
      if (options?.onItemCommitted && (outcome === 'succeeded' || outcome === 'unchanged')) {
        try {
          await options.onItemCommitted(id, code === undefined ? { outcome } : { outcome, code }, batchId);
        } catch (err) {
          console.error('[runBulkItems] onItemCommitted failed:', { batchId, item: key(id), error: safeErrorMessage(err) });
        }
      }
    }
    return result;
  });
}
