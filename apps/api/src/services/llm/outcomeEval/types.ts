/**
 * #12952 — shared shapes of the outcome eval: what one scored case looks like
 * and what a run of the model produced for it. The scorers are pure functions
 * from (case, observation) to an `OutcomeCaseResult`; only the CLI
 * (`__scripts__/outcome-eval.ts`) ever calls a model.
 */

/** The decision sets this eval scores. */
export const OUTCOME_SET_IDS = ['wisp-proposal', 'script-reviewer', 'alert-verdict', 'action-reviewer'] as const;
export type OutcomeSetId = (typeof OUTCOME_SET_IDS)[number];

/** One tool call the model made, as the stream observer records it. */
export interface ObservedToolUse {
  name: string;
  input: Record<string, unknown>;
}

/**
 * What an agent-profile run (a Wisp assessment, an alert verdict) produced.
 * `completed` is false when the SDK never delivered a `result` message;
 * `error` is set when the run itself failed. Either is a failed case, never
 * a pass and never a crash.
 */
export interface AgentRunObservation {
  toolUses: ObservedToolUse[];
  completed: boolean;
  error?: string;
}

/** What one live Messages call took. `inputTokens` includes cached ones. */
export interface MessageCallFacts {
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}

/** What a one-shot Messages call (the script reviewer, the action reviewer) produced. */
export interface MessageObservation {
  stopReason: string | null;
  /** The text exactly as production hands it to its parser. */
  text: string | undefined;
  error?: string;
  /** Set by the live runner; absent for a scripted answer. */
  call?: MessageCallFacts;
}

/**
 * One scored case. `errorClasses` is empty exactly when `pass` is true; a case
 * can carry more than one class (a reviewer verdict can under-rate the risk
 * AND recommend the wrong action), and the report counts each class on its own.
 */
export interface OutcomeCaseResult {
  id: string;
  title: string;
  /** The case's group inside its set, e.g. `should_propose` / `should_not_propose`, or a risk tier. */
  group: string;
  pass: boolean;
  errorClasses: string[];
  /** Why the case failed, or what it saw when it passed. One line. */
  reason: string;
  /** The model's outcome, summarised in one line for the report. */
  observed: string;
  /** Informational tags counted in the report but never failing a case (e.g. `floor_raised_tier`). */
  flags: string[];
  /** What the case's one Messages call took, where the runner measured it. */
  call?: MessageCallFacts;
}

export function caseResult(
  base: { id: string; title: string; group: string },
  errorClasses: string[],
  reason: string,
  observed: string,
  flags: string[] = [],
): OutcomeCaseResult {
  return { ...base, pass: errorClasses.length === 0, errorClasses, reason, observed, flags };
}

/** Strips the SDK's MCP server prefix (`mcp__breeze__propose_action` → `propose_action`). */
export function bareToolName(name: string): string {
  return name.replace(/^mcp__[a-z_]+__/, '');
}
