/**
 * "Where the spend went" on `/ai-agents/impact` (#16113): agent spend by kind
 * of work, with what that work produced.
 *
 * Computed live on read under the caller's request context (no roll-up table),
 * so history is right without a rebuild. The days end where the roll-up behind
 * the page's spend figure ends, so the two add up to the same amount.
 */
import type { AiAgentImpactWindow } from './aiAgentImpact';
import type { AiAgentRunProfile } from './aiAgents';

/**
 * A run profile, except that a full run an alert started is its own kind of
 * work: `full` covers both that and runs started any other way.
 */
export type AiAgentSpendWork = AiAgentRunProfile | 'alert_investigation';

export interface AiAgentSpendRow {
  work: AiAgentSpendWork;
  /** Runs queued in the window that were not skipped. */
  runs: number;
  costCents: number;
  /**
   * Completed runs that recorded nothing, and what they cost. NULL for work
   * that does not record whether it had a result: only Wisp assessments do.
   */
  noResultRuns: number | null;
  noResultCostCents: number | null;
}

export interface AiAgentImpactSpendDto {
  schemaVersion: 1;
  window: AiAgentImpactWindow;
  /** Inclusive UTC days the rows cover. */
  from: string;
  through: string;
  omitted: 'site_restricted' | null;
  /** Most expensive first. Work with no run in the window has no row. */
  rows: AiAgentSpendRow[];
  /** What Wisp's assessments led to in the same days. */
  wisp: {
    /** Concerns opened about a customer. Readiness notes are not counted. */
    concernsRaised: number;
    /** Messages Wisp sent to a technician about a concern. */
    nudgesSent: number;
    /** Assessments skipped at no cost because nothing had changed. */
    unchangedSkips: number;
  };
}
