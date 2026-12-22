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
import { buildVerdictCasePrompts, scoreVerdictCase, verdictCaseBase, verdictToolResponder, type VerdictCase } from './alertVerdict';
import { promptFingerprint, type SetRun } from './report';
import { SCRIPT_REVIEWER_CASES } from './scriptReviewerCases';
import { buildReviewerCasePrompt, reviewerCaseBase, scoreReviewerCase, type ReviewerCase } from './scriptReviewer';
import { caseResult, type AgentRunObservation, type MessageObservation, type OutcomeCaseResult, type OutcomeSetId } from './types';
import { WISP_PROPOSAL_CASES } from './wispProposalCases';
import { WISP_EVAL_ORG, buildWispCasePrompts, scoreWispCase, wispCaseBase, wispToolResponder, type WispCase } from './wispProposal';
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

/** One case, its type erased: the prompts it sends and how to run and score it. */
interface PlannedCase {
  id: string;
  prompts: () => { system: string; user: string };
  score: () => Promise<OutcomeCaseResult>;
}

/**
 * A scorer that throws (a parser meeting input it never expected) fails its
 * own case with the error, instead of losing every other case's result.
 */
function plan<C extends { id: string }>(cases: readonly C[], base: (c: C) => { id: string; title: string; group: string },
  prompts: (c: C) => { system: string; user: string }, score: (c: C) => Promise<OutcomeCaseResult>): PlannedCase[] {
  return cases.map((c) => ({
    id: c.id,
    prompts: () => prompts(c),
    score: async () => {
      try {
        return await score(c);
      } catch (error) {
        return caseResult(base(c), ['run_error'], `the case could not be scored: ${errorText(error)}`, '-');
      }
    },
  }));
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

  const plans: Record<OutcomeSetId, () => PlannedCase[]> = {
    'wisp-proposal': () => plan(pick(WISP_PROPOSAL_CASES), wispCaseBase, buildWispCasePrompts, async (c: WispCase) => scoreWispCase(c,
      await agent('wisp-proposal', c.id, 'assessment', buildWispCasePrompts(c), wispToolResponder(c), wispRefs))),
    'script-reviewer': () => plan(pick(SCRIPT_REVIEWER_CASES), reviewerCaseBase, buildReviewerCasePrompt, async (c: ReviewerCase) => {
      let obs: MessageObservation;
      try {
        obs = await args.runners.runMessage({ set: 'script-reviewer', caseId: c.id, ...buildReviewerCasePrompt(c) });
      } catch (error) {
        obs = { stopReason: null, text: undefined, error: errorText(error) };
      }
      return scoreReviewerCase(c, obs);
    }),
    'alert-verdict': () => plan(pick(ALERT_VERDICT_CASES), verdictCaseBase, buildVerdictCasePrompts, async (c: VerdictCase) => scoreVerdictCase(c,
      await agent('alert-verdict', c.id, 'verdict', buildVerdictCasePrompts(c), verdictToolResponder(c), {}))),
  };

  const runs: SetRun[] = [];
  for (const set of args.sets) {
    const cases = plans[set]();
    if (cases.length === 0) continue;
    const results = await mapLimit(cases, args.concurrency, (c) => c.score());
    runs.push({
      set,
      model: args.model,
      promptVersion: set === 'script-reviewer' ? REVIEWER_PROMPT_VERSION : 'fingerprint-only',
      promptFingerprint: promptFingerprint(cases.map((c) => ({ id: c.id, ...c.prompts() }))),
      toolsFingerprint: set === 'wisp-proposal' ? args.runners.toolsFingerprint('assessment', wispRefs)
        : set === 'alert-verdict' ? args.runners.toolsFingerprint('verdict', {}) : null,
      results,
    });
  }
  return runs;
}
