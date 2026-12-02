/**
 * #12952 — runs the chosen outcome sets through injected model runners and
 * returns one scored `SetRun` per set. The CLI injects live runners; tests
 * inject recorded or scripted ones, so loading, prompting, scoring and the
 * report are all exercised without a model.
 *
 * A runner that throws becomes a failed case (`run_error`) with the error
 * text: the eval never crashes on a model failure and never passes one.
 */
import { REVIEWER_PROMPT_VERSION } from '../../scriptProposals/reviewer';
import { ALERT_VERDICT_CASES } from './alertVerdictCases';
import { buildVerdictCasePrompts, scoreVerdictCase, verdictToolResponder, type VerdictCase } from './alertVerdict';
import { promptFingerprint, type SetRun } from './report';
import { SCRIPT_REVIEWER_CASES } from './scriptReviewerCases';
import { buildReviewerCasePrompt, scoreReviewerCase, type ReviewerCase } from './scriptReviewer';
import type { AgentRunObservation, MessageObservation, OutcomeCaseResult, OutcomeSetId } from './types';
import { WISP_PROPOSAL_CASES } from './wispProposalCases';
import { WISP_EVAL_ORG, buildWispCasePrompts, scoreWispCase, wispToolResponder, type WispCase } from './wispProposal';
import type { OutcomeAgentProfile, ToolResponder } from './agentRunner';

export interface AgentCaseRequest {
  set: OutcomeSetId;
  caseId: string;
  profile: OutcomeAgentProfile;
  system: string;
  user: string;
  respond: ToolResponder;
  refs: { assessment?: { orgId: string } };
}

export interface MessageCaseRequest {
  set: OutcomeSetId;
  caseId: string;
  system: string;
  user: string;
}

export interface OutcomeEvalRunners {
  runAgent(req: AgentCaseRequest): Promise<AgentRunObservation>;
  runMessage(req: MessageCaseRequest): Promise<MessageObservation>;
  /** The tool-list fingerprint of an agent profile, or null when it cannot be computed. */
  toolsFingerprint(profile: OutcomeAgentProfile, refs: AgentCaseRequest['refs']): string | null;
}

export const OUTCOME_SET_CASE_IDS: Record<OutcomeSetId, readonly string[]> = {
  'wisp-proposal': WISP_PROPOSAL_CASES.map((c) => c.id),
  'script-reviewer': SCRIPT_REVIEWER_CASES.map((c) => c.id),
  'alert-verdict': ALERT_VERDICT_CASES.map((c) => c.id),
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function mapLimit<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  }));
  return out;
}

interface SetPlan<C> {
  cases: readonly C[];
  prompts: (c: C) => { system: string; user: string };
  score: (c: C) => Promise<OutcomeCaseResult>;
}

export async function runOutcomeSets(args: {
  sets: readonly OutcomeSetId[];
  /** Restricts every set to these case ids; unset = every case. */
  caseIds?: ReadonlySet<string>;
  model: string;
  concurrency: number;
  runners: OutcomeEvalRunners;
}): Promise<SetRun[]> {
  const pick = <C extends { id: string }>(cases: readonly C[]) => cases.filter((c) => !args.caseIds || args.caseIds.has(c.id));
  const wispRefs = { assessment: { orgId: WISP_EVAL_ORG.id } };

  async function agent(set: OutcomeSetId, caseId: string, profile: OutcomeAgentProfile, prompts: { system: string; user: string },
    respond: ToolResponder, refs: AgentCaseRequest['refs']): Promise<AgentRunObservation> {
    try {
      return await args.runners.runAgent({ set, caseId, profile, ...prompts, respond, refs });
    } catch (error) {
      return { toolUses: [], completed: false, error: errorText(error) };
    }
  }

  const plans: Record<OutcomeSetId, () => SetPlan<WispCase> | SetPlan<ReviewerCase> | SetPlan<VerdictCase>> = {
    'wisp-proposal': () => ({
      cases: pick(WISP_PROPOSAL_CASES),
      prompts: buildWispCasePrompts,
      score: async (c: WispCase) => scoreWispCase(c,
        await agent('wisp-proposal', c.id, 'assessment', buildWispCasePrompts(c), wispToolResponder(c), wispRefs)),
    }),
    'script-reviewer': () => ({
      cases: pick(SCRIPT_REVIEWER_CASES),
      prompts: buildReviewerCasePrompt,
      score: async (c: ReviewerCase) => {
        let obs: MessageObservation;
        try {
          obs = await args.runners.runMessage({ set: 'script-reviewer', caseId: c.id, ...buildReviewerCasePrompt(c) });
        } catch (error) {
          obs = { stopReason: null, text: undefined, error: errorText(error) };
        }
        return scoreReviewerCase(c, obs);
      },
    }),
    'alert-verdict': () => ({
      cases: pick(ALERT_VERDICT_CASES),
      prompts: buildVerdictCasePrompts,
      score: async (c: VerdictCase) => scoreVerdictCase(c,
        await agent('alert-verdict', c.id, 'verdict', buildVerdictCasePrompts(c), verdictToolResponder(c), {})),
    }),
  };

  const runs: SetRun[] = [];
  for (const set of args.sets) {
    const plan = plans[set]() as SetPlan<{ id: string }>;
    if (plan.cases.length === 0) continue;
    const results = await mapLimit(plan.cases, args.concurrency, plan.score);
    runs.push({
      set,
      model: args.model,
      promptVersion: set === 'script-reviewer' ? REVIEWER_PROMPT_VERSION : 'fingerprint-only',
      promptFingerprint: promptFingerprint(plan.cases.map((c) => ({ id: c.id, ...plan.prompts(c) }))),
      toolsFingerprint: set === 'wisp-proposal' ? args.runners.toolsFingerprint('assessment', wispRefs)
        : set === 'alert-verdict' ? args.runners.toolsFingerprint('verdict', {}) : null,
      results,
    });
  }
  return runs;
}
