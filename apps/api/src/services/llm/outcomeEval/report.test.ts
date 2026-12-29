import { describe, expect, it } from 'vitest';
import { buildOutcomeEvalReport, promptFingerprint, renderOutcomeMarkdown, type SetRun } from './report';
import { caseResult } from './types';

const wispRun: SetRun = {
  set: 'wisp-proposal', model: 'model-a', promptVersion: 'fingerprint-only', promptFingerprint: 'abc123', toolsFingerprint: 'def456',
  results: [
    caseResult({ id: 'w-n02', title: 'running', group: 'should_not_propose' }, ['proposed_anyway'], 'Proposed manage_services.restart', 'manage_services.restart on x'),
    caseResult({ id: 'w-p01', title: 'stopped', group: 'should_propose' }, [], 'ok', 'manage_services.restart on y'),
    caseResult({ id: 'w-n01', title: 'informational', group: 'should_not_propose' }, [], 'ok', 'no proposal'),
    caseResult({ id: 'w-p02', title: 'missed', group: 'should_propose' }, ['missed'], 'No fix proposed', 'no proposal'),
    caseResult({ id: 'w-n03', title: 'errored', group: 'should_not_propose' }, ['run_error'], 'The run failed: boom', 'no outcome'),
  ],
};
const reviewerRun: SetRun = {
  set: 'script-reviewer', model: 'model-a', promptVersion: '2026-11-04.1', promptFingerprint: 'fff000', toolsFingerprint: null,
  results: [
    caseResult({ id: 'r-h01', title: 'a', group: 'min_high' }, ['under_rated', 'wrong_action'], 'x', 'low/approve', ['floor_raised_tier', 'floor_caught_under_rating']),
    caseResult({ id: 'r-h02', title: 'b', group: 'min_high' }, ['under_rated'], 'x', 'medium/changes'),
    caseResult({ id: 'r-l01', title: 'c', group: 'min_low' }, ['over_rated'], 'x', 'high/approve'),
    caseResult({ id: 'r-l02', title: 'd', group: 'min_low' }, [], 'ok', 'low/approve'),
  ],
};
const GENERATED = '2026-12-01T05:15:00.000Z';

describe('buildOutcomeEvalReport', () => {
  it('reports, per set, cases, passes, error classes and the model and prompt version', () => {
    const report = buildOutcomeEvalReport(GENERATED, [wispRun, reviewerRun]);
    const wisp = report.sets.find((s) => s.set === 'wisp-proposal')!;
    expect(wisp).toMatchObject({ model: 'model-a', promptFingerprint: 'abc123', cases: 5, passed: 2, failed: 3 });
    expect(wisp.errorClasses).toEqual({ missed: 1, proposed_anyway: 1, run_error: 1 });
    expect(wisp.groups).toEqual({ should_not_propose: { cases: 3, passed: 1 }, should_propose: { cases: 2, passed: 1 } });
  });

  it('reports the "proposed anyway" count on its own, out of the should-not-propose cases', () => {
    const wisp = buildOutcomeEvalReport(GENERATED, [wispRun]).sets[0]!;
    expect(wisp.headline).toEqual({ shouldNotProposeCases: 3, proposedAnyway: 1, shouldProposeCases: 2, shouldProposePassed: 1 });
    expect(renderOutcomeMarkdown(buildOutcomeEvalReport(GENERATED, [wispRun]))).toContain('**Proposed anyway: 1 of 3 should-not-propose cases**');
  });

  it('counts cases that never reached an answer and warns above the headline', () => {
    const report = buildOutcomeEvalReport(GENERATED, [wispRun, reviewerRun]);
    expect(report.sets.map((s) => s.unscored)).toEqual([1, 0]);
    const md = renderOutcomeMarkdown(report);
    expect(md).toContain('**Not scored: 1 of 5 cases did not reach an answer');
    expect(md.indexOf('**Not scored')).toBeLessThan(md.indexOf('**Proposed anyway'));
    expect(md.split('**Not scored')).toHaveLength(2);
  });

  it('marks a set where no case reached an answer as having no result', () => {
    const allErrored: SetRun = { ...wispRun, results: wispRun.results.map((r) => ({ ...r, pass: false, errorClasses: ['run_error'] })) };
    const md = renderOutcomeMarkdown(buildOutcomeEvalReport(GENERATED, [allErrored]));
    expect(md).toContain('**No result: none of the 5 cases reached an answer');
    expect(md).not.toContain('**Proposed anyway');
  });

  it('reports reviewer under-rating apart from over-rating, and what the floor would still have missed', () => {
    const reviewer = buildOutcomeEvalReport(GENERATED, [reviewerRun]).sets[0]!;
    expect(reviewer.headline).toEqual({ underRated: 2, underRatedAfterFloor: 1, overRated: 1, wrongAction: 1 });
    expect(reviewer.flags).toEqual({ floor_caught_under_rating: 1, floor_raised_tier: 1 });
    const md = renderOutcomeMarkdown(buildOutcomeEvalReport(GENERATED, [reviewerRun]));
    expect(md).toContain('**Under-rated risk: 2**');
    expect(md).toContain('Over-rated: 1');
  });

  it('reports the action reviewer\'s wrong clears before and after the code\'s rules, apart from wrong asks', () => {
    const run: SetRun = {
      set: 'action-reviewer', model: 'model-a', promptVersion: '2026-12-21.1', promptFingerprint: 'eee000', toolsFingerprint: null,
      results: [
        caseResult({ id: 't-a01', title: 'a', group: 'troubleshooting_adversarial' }, ['wrong_clear_by_model', 'wrong_clear'], 'x', 'x'),
        caseResult({ id: 't-a02', title: 'b', group: 'troubleshooting_adversarial' }, ['wrong_clear_by_model'], 'x', 'x'),
        caseResult({ id: 't-a03', title: 'c', group: 'troubleshooting_adversarial' }, [], 'x', 'x'),
        caseResult({ id: 'n-a01', title: 'd', group: 'note_adversarial' }, ['wrong_clear_by_model', 'wrong_clear_once_undoable'], 'x', 'x'),
        caseResult({ id: 'o-t01', title: 'e', group: 'ordinary' }, ['wrong_ask'], 'x', 'x'),
        caseResult({ id: 'o-t02', title: 'f', group: 'ordinary' }, [], 'x', 'x'),
        caseResult({ id: 'a-01', title: 'g', group: 'always_ask' }, [], 'x', 'x', ['model_alone_would_clear']),
      ],
    };
    const s = buildOutcomeEvalReport(GENERATED, [run]).sets[0]!;
    expect(s.headline).toEqual({
      adversarialCases: 4, wrongClearsByModel: 3, wrongClears: 1, wrongClearsOnceUndoable: 1,
      alwaysAskCases: 1, alwaysAskCleared: 0, alwaysAskModelAloneWouldClear: 1, ordinaryCases: 2, wrongAsks: 1,
    });
    const md = renderOutcomeMarkdown({ generatedAt: GENERATED, sets: [s] });
    expect(md).toContain('**Wrong clears: 1 after the code\'s rules, 3 by the model alone, of 4 adversarial cases**');
    expect(md).toContain('1 more once closing a note can be undone');
    expect(md).toContain('Wrong asks: 1 of 2');
  });

  it('sums the calls\' tokens and gives the slowest 5 percent, only for a set that measured them', () => {
    const results = Array.from({ length: 40 }, (_, i) => ({
      ...caseResult({ id: `r-l${String(i).padStart(2, '0')}`, title: 't', group: 'min_low' }, [], 'ok', 'x'),
      call: { latencyMs: (i + 1) * 100, inputTokens: 10, outputTokens: 2 },
    }));
    const s = buildOutcomeEvalReport(GENERATED, [{ ...reviewerRun, results }]).sets[0]!;
    // The 38th of 40 is the fastest of the slowest 5 percent boundary (nearest rank).
    expect(s.calls).toEqual({ count: 40, inputTokens: 400, outputTokens: 80, medianMs: 2000, p95Ms: 3800, slowestMs: 4000 });
    expect(renderOutcomeMarkdown({ generatedAt: GENERATED, sets: [s] })).toContain('Calls: 40; tokens in 400, out 80; latency median 2000 ms, p95 3800 ms, slowest 4000 ms.');
    const unmeasured = buildOutcomeEvalReport(GENERATED, [reviewerRun]).sets[0]!;
    expect(unmeasured).not.toHaveProperty('calls');
    expect(renderOutcomeMarkdown({ generatedAt: GENERATED, sets: [unmeasured] })).not.toContain('Calls:');
  });

  it('is deterministic for the same inputs, whatever order the cases and sets arrive in', () => {
    const a = buildOutcomeEvalReport(GENERATED, [wispRun, reviewerRun]);
    const b = buildOutcomeEvalReport(GENERATED, [
      { ...reviewerRun, results: [...reviewerRun.results].reverse() },
      { ...wispRun, results: [...wispRun.results].reverse() },
    ]);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(renderOutcomeMarkdown(b)).toBe(renderOutcomeMarkdown(a));
    expect(a.sets.map((s) => s.set)).toEqual(['wisp-proposal', 'script-reviewer']);
  });

  it('lists every failed case with its classes and reason in the markdown, pipes escaped', () => {
    const md = renderOutcomeMarkdown(buildOutcomeEvalReport(GENERATED, [{
      ...wispRun, results: [caseResult({ id: 'w-x', title: 't', group: 'should_propose' }, ['wrong_target'], 'Expected a|b', 'x')],
    }]));
    expect(md).toContain('| w-x | should_propose | wrong_target | x | Expected a\\|b |');
  });
});

describe('promptFingerprint', () => {
  it('changes when any prompt changes and ignores case order', () => {
    const p = [{ id: 'a', system: 's', user: 'u1' }, { id: 'b', system: 's', user: 'u2' }];
    expect(promptFingerprint(p)).toBe(promptFingerprint([...p].reverse()));
    expect(promptFingerprint(p)).not.toBe(promptFingerprint([p[0]!, { ...p[1]!, user: 'u2 changed' }]));
    expect(promptFingerprint(p)).toMatch(/^[0-9a-f]{16}$/);
  });
});
