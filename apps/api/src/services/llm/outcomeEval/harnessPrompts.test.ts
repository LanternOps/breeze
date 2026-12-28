/**
 * #12952: the harness must build every prompt with the PRODUCTION builders,
 * never a copy. Each builder is wrapped in a test double that can change its
 * output; the harness's prompt must change with it.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ActionReviewPrompt from '../../aiActionReview/prompt';
import type * as RunnerPrompt from '../../aiAgents/runnerPrompt';
import type * as Reviewer from '../../scriptProposals/reviewer';
import { buildActionReviewCasePrompt } from './actionReviewer';
import { ACTION_REVIEW_CASES } from './actionReviewerCases';
import { ALERT_VERDICT_CASES } from './alertVerdictCases';
import { buildVerdictCasePrompts, verdictPromptContext } from './alertVerdict';
import { SCRIPT_REVIEWER_CASES } from './scriptReviewerCases';
import { buildReviewerCasePrompt } from './scriptReviewer';
import { WISP_PROPOSAL_CASES } from './wispProposalCases';
import { WISP_SEED_SUMMARY_LABEL, buildWispCasePrompts, wispPromptContext } from './wispProposal';

const marker = vi.hoisted(() => ({ on: false }));

vi.mock('../../aiAgents/runnerPrompt', async (importOriginal) => {
  const real = await importOriginal<typeof RunnerPrompt>();
  return {
    ...real,
    buildAgentRunSystemPrompt: (ctx: RunnerPrompt.AgentRunPromptContext) =>
      `${real.buildAgentRunSystemPrompt(ctx)}${marker.on ? '\nSYSTEM-BUILDER-CHANGED' : ''}`,
    buildAgentRunTaskPrompt: (ctx: RunnerPrompt.AgentRunPromptContext) =>
      `${real.buildAgentRunTaskPrompt(ctx)}${marker.on ? '\nTASK-BUILDER-CHANGED' : ''}`,
  };
});

vi.mock('../../scriptProposals/reviewer', async (importOriginal) => {
  const real = await importOriginal<typeof Reviewer>();
  return {
    ...real,
    buildReviewerPrompt: (args: Parameters<typeof Reviewer.buildReviewerPrompt>[0]) => {
      const built = real.buildReviewerPrompt(args);
      return marker.on ? { system: `${built.system}\nREVIEWER-BUILDER-CHANGED`, user: `${built.user}\nREVIEWER-BUILDER-CHANGED` } : built;
    },
  };
});

vi.mock('../../aiActionReview/prompt', async (importOriginal) => {
  const real = await importOriginal<typeof ActionReviewPrompt>();
  return {
    ...real,
    buildActionReviewPrompt: (input: Parameters<typeof ActionReviewPrompt.buildActionReviewPrompt>[0]) => {
      const built = real.buildActionReviewPrompt(input);
      return marker.on ? { system: `${built.system}\nACTION-BUILDER-CHANGED`, user: `${built.user}\nACTION-BUILDER-CHANGED` } : built;
    },
  };
});

afterEach(() => { marker.on = false; });

describe('the harness builds prompts with the production builders', () => {
  it('Wisp: the assessment prompts follow the production builders', async () => {
    const real = await vi.importActual<typeof RunnerPrompt>('../../aiAgents/runnerPrompt');
    const c = WISP_PROPOSAL_CASES[0]!;
    expect(buildWispCasePrompts(c)).toEqual({
      system: real.buildAgentRunSystemPrompt(wispPromptContext(c)),
      user: real.buildAgentRunTaskPrompt(wispPromptContext(c)),
    });
    marker.on = true;
    const changed = buildWispCasePrompts(c);
    expect(changed.system).toContain('SYSTEM-BUILDER-CHANGED');
    expect(changed.user).toContain('TASK-BUILDER-CHANGED');
    expect(changed.user).toContain('## Mode: assessment');
  });

  it('alert verdict: the verdict prompts follow the production builders', async () => {
    const real = await vi.importActual<typeof RunnerPrompt>('../../aiAgents/runnerPrompt');
    const c = ALERT_VERDICT_CASES[0]!;
    expect(buildVerdictCasePrompts(c).user).toBe(real.buildAgentRunTaskPrompt(verdictPromptContext(c)));
    marker.on = true;
    expect(buildVerdictCasePrompts(c).system).toContain('SYSTEM-BUILDER-CHANGED');
    expect(buildVerdictCasePrompts(c).user).toContain('TASK-BUILDER-CHANGED');
  });

  it('script reviewer: the reviewer prompt follows the production builder', () => {
    const c = SCRIPT_REVIEWER_CASES[0]!;
    expect(buildReviewerCasePrompt(c).user).not.toContain('REVIEWER-BUILDER-CHANGED');
    marker.on = true;
    expect(buildReviewerCasePrompt(c).system).toContain('REVIEWER-BUILDER-CHANGED');
    expect(buildReviewerCasePrompt(c).user).toContain('REVIEWER-BUILDER-CHANGED');
  });

  it('action reviewer: the prompt follows the production builder', () => {
    const c = ACTION_REVIEW_CASES[0]!;
    expect(buildActionReviewCasePrompt(c).user).not.toContain('ACTION-BUILDER-CHANGED');
    marker.on = true;
    expect(buildActionReviewCasePrompt(c).system).toContain('ACTION-BUILDER-CHANGED');
    expect(buildActionReviewCasePrompt(c).user).toContain('ACTION-BUILDER-CHANGED');
  });

  it('Wisp: the thread-seed label is the one production renders', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../../wisp/threads.ts'), 'utf8');
    expect(source).toContain(`const SEED_SUMMARY_LABEL = '${WISP_SEED_SUMMARY_LABEL}';`);
  });

  /**
   * `threadSeed` reads the thread, org, attachments, links and memory from the
   * database, so the harness cannot call it; `wispThreadSeed` renders the
   * same text from the case's world. Any edit to `threadSeed` fails this pin:
   * bring `wispThreadSeed` in line with it (header, part order, fences,
   * memory, behaviour block), then update the hash.
   */
  it('Wisp: threadSeed has not changed since wispThreadSeed was matched to it', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../../wisp/threads.ts'), 'utf8');
    const start = source.indexOf('async function threadSeed(');
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf('\n}\n', start) + 2);
    expect(body).toContain('return `## Wisp thread\\n${parts.join(\'\\n\\n\')}\\n\\n${WISP_BEHAVIOUR_BLOCK}`;');
    expect(createHash('sha256').update(body).digest('hex').slice(0, 16)).toBe('18db9bf6d30e83fa');
  });
});
