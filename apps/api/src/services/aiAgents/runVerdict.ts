// apps/api/src/services/aiAgents/runVerdict.ts
/**
 * Status-aware run verdicts (#13285).
 *
 * `computeRunVerdict` (runLoop.ts) rolls up what a run EXECUTED. A run that
 * executed nothing rolls up `no_action`, which a technician reads as "the
 * agent reviewed this and nothing is needed". That is only true for a run that
 * finished its review. A run that failed before the model answered (bad key,
 * provider outage), was cancelled, expired, or was blocked reviewed nothing,
 * so `no_action` there is a false all-clear.
 *
 * ONE rule, applied on both sides:
 *  - WRITE: `transitionRunStatus` (the single terminalization chokepoint)
 *    drops `no_action` from the outcome of a run that did not finish
 *    (`withHonestRunVerdict`), so new rows never carry it.
 *  - READ: rows written before this fix still carry `no_action` with a failed
 *    status, so every surface that reads the stored verdict goes through
 *    `effectiveRunVerdict` / `runVerdictSql` instead of trusting it.
 *
 * Verdicts that describe work the run really did (`needs_attention`,
 * `partial`, `remediated`) are kept on a failed run: they come from executed
 * actions, not from an absence of them.
 */
import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import type { AgentRunVerdict, AiAgentRunStatus } from '@breeze/shared';

/** Statuses at which a run finished reviewing, so `no_action` is a finding. */
export const REVIEW_COMPLETE_STATUSES: readonly AiAgentRunStatus[] = ['completed', 'awaiting_approval'];

const VERDICTS: ReadonlySet<string> = new Set(['remediated', 'needs_attention', 'partial', 'no_action']);

export function effectiveRunVerdict(
  status: AiAgentRunStatus,
  verdict: string | null | undefined,
): AgentRunVerdict | null {
  if (typeof verdict !== 'string' || !VERDICTS.has(verdict)) return null;
  if (verdict === 'no_action' && !REVIEW_COMPLETE_STATUSES.includes(status)) return null;
  return verdict as AgentRunVerdict;
}

/** Outcome to persist for `status`: no `runVerdict: 'no_action'` unless the review finished. */
export function withHonestRunVerdict<T extends Record<string, unknown> | null | undefined>(
  status: AiAgentRunStatus,
  outcome: T,
): T {
  if (!outcome || outcome.runVerdict !== 'no_action') return outcome;
  if (REVIEW_COMPLETE_STATUSES.includes(status)) return outcome;
  const { runVerdict: _dropped, ...rest } = outcome;
  return rest as T;
}

/** SQL twin of `effectiveRunVerdict` for list projections that never select the outcome blob. */
export function runVerdictSql(outcomeColumn: AnyColumn | SQL, statusColumn: AnyColumn | SQL): SQL<string | null> {
  return sql<string | null>`(case when ${outcomeColumn}->>'runVerdict' = 'no_action' and ${statusColumn}::text not in ('completed', 'awaiting_approval') then null else ${outcomeColumn}->>'runVerdict' end)`;
}
