/**
 * #12952: the harness must build every prompt with the PRODUCTION builders,
 * never a copy. Each builder is wrapped in a test double that can change its
 * output; the harness's prompt must change with it.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as RunnerPrompt from '../../aiAgents/runnerPrompt';
import type * as Reviewer from '../../scriptProposals/reviewer';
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

  it('Wisp: the thread-seed label is the one production renders', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../../wisp/threads.ts'), 'utf8');
    expect(source).toContain(`const SEED_SUMMARY_LABEL = '${WISP_SEED_SUMMARY_LABEL}';`);
  });
});
