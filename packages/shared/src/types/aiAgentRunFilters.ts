import type { AgentRunVerdict } from './aiAgents';

/** The verdicts a run list row can carry, in the order a filter offers them. */
export const AI_AGENT_RUN_VERDICTS = [
  'remediated',
  'needs_attention',
  'partial',
  'no_action',
] as const satisfies readonly AgentRunVerdict[];

/** Asks for the runs that carry no verdict. Not a verdict itself. */
export const AI_AGENT_RUN_NO_VERDICT = 'none';

export const AI_AGENT_RUN_VERDICT_FILTERS = [...AI_AGENT_RUN_VERDICTS, AI_AGENT_RUN_NO_VERDICT] as const;
export type AiAgentRunVerdictFilter = (typeof AI_AGENT_RUN_VERDICT_FILTERS)[number];

/** The impact counters that count agent runs, so the runs list can show what they counted. */
export const AI_AGENT_COUNTED_RUNS = ['ticketsTriaged', 'narrativesDelivered', 'fleetDesignsDelivered'] as const;
export type AiAgentCountedRuns = (typeof AI_AGENT_COUNTED_RUNS)[number];

/** Longest `fromDay`..`toDay` range, both days included, that goes with `counted`. */
export const AI_AGENT_COUNTED_RUNS_MAX_DAYS = 92;
