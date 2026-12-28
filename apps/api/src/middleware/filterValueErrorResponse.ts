/**
 * A filter value its column cannot read (#14387) answered as 400 naming the
 * field, not as an unexplained 500. The filter engine throws `FilterValueError`
 * while compiling, before any statement runs: from a rule a request carries, or
 * from a stored rule (a group's rule, a deployment's or automation's target
 * filter) that a request evaluates. A group evaluation wraps it in
 * `GroupEvaluationError`, so the cause chain is followed.
 *
 * Routes that already answer it themselves (the filter previews, the device
 * list) keep their own bodies; this covers every other path.
 */
import type { Context } from 'hono';
import { FilterValueError } from '../services/filterEngine';

const MAX_CAUSE_DEPTH = 5;

function findFilterValueError(err: unknown): FilterValueError | null {
  let current: unknown = err;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
    if (current instanceof FilterValueError) return current;
    current = (current as Error & { cause?: unknown }).cause;
  }
  return null;
}

export function filterValueErrorResponse(err: unknown, c: Context): Response | null {
  const valueError = findFilterValueError(err);
  if (!valueError) return null;
  return c.json({ error: 'Invalid filter conditions', details: [valueError.message] }, 400);
}
