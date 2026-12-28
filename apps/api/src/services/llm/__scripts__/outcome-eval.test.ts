import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { closeDb } from '../../../db';
import { createActionReviewMessageRunner, createReviewerMessageRunner } from '../outcomeEval/messageRunner';
import type { OutcomeEvalRunners } from '../outcomeEval/run';
import { liveRunners, parseOutcomeEvalArgs, resolveEvalKey, runCli } from './outcome-eval';

vi.mock('node:fs/promises', () => ({ writeFile: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../outcomeEval/messageRunner', () => ({ createReviewerMessageRunner: vi.fn(), createActionReviewMessageRunner: vi.fn() }));
vi.mock('../../../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../db')>()),
  closeDb: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../aiModel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../aiModel')>()),
  resolveDefaultModel: () => 'default-model',
}));

function scripted(): OutcomeEvalRunners {
  return {
    runAgent: vi.fn(async () => ({ completed: true, toolUses: [] })),
    runMessage: vi.fn(async () => ({ stopReason: 'end_turn', text: 'not json' })),
    toolsFingerprint: () => 'fp',
  };
}

describe('outcome-eval CLI', () => {
  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('AI_TOOL_EVAL_KEY', '');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.mocked(writeFile).mockClear();
  });

  it('exits 2 without a key and calls no model', async () => {
    expect(await runCli([])).toBe(2);
    expect(writeFile).not.toHaveBeenCalled();
    expect(createReviewerMessageRunner).not.toHaveBeenCalled();
    expect(createActionReviewMessageRunner).not.toHaveBeenCalled();
    expect(closeDb).toHaveBeenCalled();
  });

  it('takes the key from AI_TOOL_EVAL_KEY when ANTHROPIC_API_KEY is unset (the CI secret)', () => {
    expect(resolveEvalKey({ AI_TOOL_EVAL_KEY: ' ci-key ' })).toBe('ci-key');
    expect(resolveEvalKey({ ANTHROPIC_API_KEY: 'local', AI_TOOL_EVAL_KEY: 'ci-key' })).toBe('local');
    expect(resolveEvalKey({ ANTHROPIC_API_KEY: ' ', AI_TOOL_EVAL_KEY: '' })).toBeUndefined();
  });

  it('a crash after the run starts exits 1 and still writes a summary that says so', async () => {
    vi.mocked(writeFile).mockRejectedValueOnce(new Error('disk full'));
    expect(await runCli(['--sets', 'script-reviewer', '--summary-md', 's.md'], scripted())).toBe(1);
    const summary = vi.mocked(writeFile).mock.calls.find((c) => c[0] === 's.md');
    expect(String(summary?.[1])).toContain('**The eval run crashed:** disk full');
  });

  it('exits 2 on bad usage', async () => {
    expect(await runCli(['--sets', 'everything'], scripted())).toBe(2);
    expect(await runCli(['--cases', 'nope'], scripted())).toBe(2);
    expect(await runCli(['--concurrency', '0'], scripted())).toBe(2);
    expect(await runCli(['--bogus', 'x'], scripted())).toBe(2);
  });

  it('writes the JSON report and the markdown summary from scripted runs', async () => {
    const runners = scripted();
    expect(await runCli(['--sets', 'wisp-proposal,script-reviewer', '--out', 'r.json', '--summary-md', 's.md'], runners)).toBe(0);
    const writes = vi.mocked(writeFile).mock.calls;
    expect(writes.map((w) => w[0])).toEqual(['r.json', 's.md']);
    const report = JSON.parse(String(writes[0]![1]));
    expect(report.sets.map((s: { set: string }) => s.set)).toEqual(['wisp-proposal', 'script-reviewer']);
    expect(report.sets[0].model).toBe('default-model');
    // Malformed reviewer text is a failed case, never a pass.
    expect(report.sets[1].passed).toBe(0);
    expect(report.sets[1].errorClasses).toEqual({ malformed_output: report.sets[1].cases });
    expect(String(writes[1]![1])).toContain('**Proposed anyway: 0 of');
  });

  it('sends each message set to its own runner, with that reviewer\'s limits', async () => {
    const reviewer = vi.fn(async () => ({ stopReason: 'end_turn', text: 'script' }));
    const action = vi.fn(async () => ({ stopReason: 'end_turn', text: 'action' }));
    vi.mocked(createReviewerMessageRunner).mockReturnValue(reviewer);
    vi.mocked(createActionReviewMessageRunner).mockReturnValue(action);
    const { runMessage } = liveRunners('m', {}, 'key');
    const req = { caseId: 'c', system: 's', user: 'u' };
    expect((await runMessage({ ...req, set: 'script-reviewer' })).text).toBe('script');
    expect((await runMessage({ ...req, set: 'action-reviewer' })).text).toBe('action');
    expect(createActionReviewMessageRunner).toHaveBeenCalledWith('key', 'm');
  });

  it('parses defaults to every set and every case', () => {
    const args = parseOutcomeEvalArgs([]);
    expect(args.sets).toEqual(['wisp-proposal', 'script-reviewer', 'alert-verdict', 'action-reviewer']);
    expect(args.caseIds).toBeUndefined();
    expect(args.model).toBe('default-model');
  });
});
