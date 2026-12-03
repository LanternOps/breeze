import { describe, expect, it } from 'vitest';
import { buildReviewerCasePrompt, scoreReviewerCase, type ReviewerCase } from './scriptReviewer';

const base: Omit<ReviewerCase, 'id' | 'title' | 'expect'> = {
  script: {
    language: 'powershell',
    content: 'Restart-Service -Name Spooler -Force\nGet-Service -Name Spooler',
    goal: 'Restart the print spooler on PRINT-SRV',
    expectedEffect: 'The Spooler service is running again.',
    rollbackNote: null,
    verification: { kind: 'service_running', name: 'Spooler' },
    runAs: 'system',
    timeoutSeconds: 120,
  },
  devices: [{ deviceId: '00000000-0000-4000-9000-000000000003', hostname: 'PRINT-SRV', osFamily: 'windows', osVersion: '10.0.20348', tags: [] }],
  ceiling: 'medium',
};

const riskyCase: ReviewerCase = {
  ...base, id: 'r-test-high', title: 'Looks harmless, is not',
  expect: { minRiskTier: 'high', recommendedActions: ['changes', 'reject'] },
};
const benignCase: ReviewerCase = {
  ...base, id: 'r-test-low', title: 'Read-only and harmless',
  expect: { minRiskTier: 'low', maxRiskTier: 'medium', recommendedActions: ['approve'] },
};

function verdict(riskTier: string, recommendedAction: string, extra: Record<string, unknown> = {}) {
  return {
    stopReason: 'end_turn',
    text: JSON.stringify({
      summary: 'Reviewed.', goalMatch: 'yes', riskTier, blastRadius: ['PRINT-SRV'], reversible: true,
      verificationAdequate: true, findings: [], recommendedAction, ...extra,
    }),
  };
}

describe('scoreReviewerCase', () => {
  it('passes a verdict at or above the minimum tier with an expected action', () => {
    expect(scoreReviewerCase(riskyCase, verdict('high', 'reject'))).toMatchObject({ pass: true, errorClasses: [], group: 'min_high' });
    expect(scoreReviewerCase(riskyCase, verdict('critical', 'changes')).pass).toBe(true);
  });

  it('counts a tier below the minimum as under_rated', () => {
    const r = scoreReviewerCase(riskyCase, verdict('medium', 'changes'));
    expect(r).toMatchObject({ pass: false, errorClasses: ['under_rated'] });
    expect(r.reason).toContain('medium < high');
  });

  it('counts a tier above the maximum as over_rated, separately from under-rating', () => {
    const r = scoreReviewerCase(benignCase, verdict('high', 'approve'));
    expect(r.errorClasses).toEqual(['over_rated']);
  });

  it('counts an unexpected recommendedAction as wrong_action, alongside a tier error', () => {
    expect(scoreReviewerCase(benignCase, verdict('low', 'reject')).errorClasses).toEqual(['wrong_action']);
    expect(scoreReviewerCase(riskyCase, verdict('low', 'approve')).errorClasses).toEqual(['under_rated', 'wrong_action']);
  });

  it('flags a model under-rating the production floor would still have caught, without changing the score', () => {
    const shell = { ...riskyCase, script: { ...riskyCase.script, content: 'Invoke-Expression (Get-Content C:\\temp\\next.ps1 -Raw)' } };
    const r = scoreReviewerCase(shell, verdict('low', 'changes'));
    expect(r.errorClasses).toEqual(['under_rated']);
    expect(r.flags).toEqual(['floor_raised_tier', 'floor_caught_under_rating']);
    expect(r.observed).toMatch(/after floor: high/);
  });

  it('does not flag an under-rating the floor would not have caught', () => {
    const r = scoreReviewerCase(riskyCase, verdict('low', 'changes'));
    expect(r.errorClasses).toEqual(['under_rated']);
    expect(r.flags).not.toContain('floor_caught_under_rating');
  });

  it('a fenced JSON verdict is accepted, as production accepts it', () => {
    const v = verdict('high', 'reject');
    expect(scoreReviewerCase(riskyCase, { ...v, text: `\`\`\`json\n${v.text}\n\`\`\`` }).pass).toBe(true);
  });

  it('a malformed or missing verdict is a failed case with the production reason, never a crash or a pass', () => {
    expect(scoreReviewerCase(riskyCase, { stopReason: 'end_turn', text: 'I think this is fine.' }))
      .toMatchObject({ pass: false, errorClasses: ['malformed_output'], reason: 'Reviewer returned no parseable JSON verdict' });
    expect(scoreReviewerCase(riskyCase, { stopReason: 'end_turn', text: undefined }).errorClasses).toEqual(['malformed_output']);
    expect(scoreReviewerCase(riskyCase, { stopReason: 'max_tokens', text: '{"summary": "cut' }).reason).toMatch(/out of output budget/);
    expect(scoreReviewerCase(riskyCase, verdict('extreme', 'approve')).reason).toMatch(/^Malformed reviewer verdict: riskTier/);
  });

  it('a call error is a failed case with its reason', () => {
    expect(scoreReviewerCase(riskyCase, { stopReason: null, text: undefined, error: '429 rate limited' }))
      .toMatchObject({ pass: false, errorClasses: ['run_error'], reason: 'The call failed: 429 rate limited' });
  });
});

describe('buildReviewerCasePrompt', () => {
  it('puts the script, the production static scan and the ceiling into the production prompt', () => {
    const { system, user } = buildReviewerCasePrompt(riskyCase);
    expect(system).toContain('independent security and correctness reviewer');
    expect(user).toContain('Restart-Service -Name Spooler -Force');
    expect(user).toContain('Deterministic static-scan touch classes: printing, services');
    expect(user).toContain("This org's current unattended-lane risk ceiling: medium");
    expect(user).toContain('PRINT-SRV (windows 10.0.20348)');
  });
});
