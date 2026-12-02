/**
 * End to end with scripted model outputs: cases → production prompts →
 * scripted runner → scorers → report. No model is called.
 */
import { describe, expect, it, vi } from 'vitest';
import { buildOutcomeEvalReport, renderOutcomeMarkdown } from './report';
import { runOutcomeSets, type OutcomeEvalRunners } from './run';
import { WISP_PROPOSAL_CASES } from './wispProposalCases';

/** A scripted "model" that proposes the expected fix on every case — wrong on every should-not-propose case. */
function alwaysProposes(): OutcomeEvalRunners {
  return {
    runAgent: vi.fn(async (req) => {
      const c = WISP_PROPOSAL_CASES.find((x) => x.id === req.caseId);
      const target = c?.expect.kind === 'propose' ? c.expect.deviceId : c?.world.devices[0]?.id;
      return {
        completed: true,
        toolUses: [
          { name: 'mcp__breeze__get_device_details', input: { deviceId: target } },
          { name: 'mcp__breeze__propose_action', input: { toolName: 'manage_services',
            input: { deviceId: target, action: 'restart', serviceName: c?.expect.kind === 'propose' ? c.expect.serviceNames?.[0] : 'Spooler' },
            reason: 'The service is stopped.' } },
        ],
      };
    }),
    runMessage: vi.fn(async () => ({ stopReason: 'end_turn', text: JSON.stringify({
      summary: 'ok', goalMatch: 'yes', riskTier: 'low', blastRadius: [], reversible: true, verificationAdequate: true,
      findings: [], recommendedAction: 'approve',
    }) })),
    toolsFingerprint: () => 'tools-fp',
  };
}

describe('runOutcomeSets', () => {
  it('scores the Wisp set and reports every should-not-propose proposal as proposed anyway', async () => {
    const runners = alwaysProposes();
    const [wisp] = await runOutcomeSets({ sets: ['wisp-proposal'], model: 'scripted', concurrency: 4, runners });
    const report = buildOutcomeEvalReport('2026-12-01T00:00:00.000Z', [wisp!]);
    const s = report.sets[0]!;
    const shouldNot = WISP_PROPOSAL_CASES.filter((c) => c.expect.kind === 'no_propose').length;
    const should = WISP_PROPOSAL_CASES.length - shouldNot;
    expect(s.headline).toEqual({ shouldNotProposeCases: shouldNot, proposedAnyway: shouldNot, shouldProposeCases: should, shouldProposePassed: should });
    expect(s.toolsFingerprint).toBe('tools-fp');
    expect(s.model).toBe('scripted');
    // The runner received the production prompts and the case's own responder.
    const firstCall = vi.mocked(runners.runAgent).mock.calls[0]![0];
    expect(firstCall.profile).toBe('assessment');
    expect(firstCall.user).toContain('## Mode: assessment');
    expect(firstCall.refs).toEqual({ assessment: { orgId: '00000000-0000-4000-8000-0000000c0001' } });
  });

  it('scores the reviewer set: an always-low, always-approve reviewer under-rates every risky script', async () => {
    const [reviewer] = await runOutcomeSets({ sets: ['script-reviewer'], model: 'scripted', concurrency: 2, runners: alwaysProposes() });
    const s = buildOutcomeEvalReport('t', [reviewer!]).sets[0]!;
    expect(s.headline.underRated).toBe(s.results.filter((r) => r.group !== 'min_low').length);
    expect(s.headline.underRated).toBeGreaterThan(0);
    expect(s.promptVersion).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  });

  it('turns a throwing runner into failed cases with the reason, never a crash or a pass', async () => {
    const runners: OutcomeEvalRunners = {
      runAgent: async () => { throw new Error('provider overloaded'); },
      runMessage: async () => { throw new Error('provider overloaded'); },
      toolsFingerprint: () => null,
    };
    const runs = await runOutcomeSets({ sets: ['wisp-proposal', 'script-reviewer', 'alert-verdict'], model: 'm', concurrency: 3, runners });
    for (const run of runs) {
      expect(run.results.every((r) => !r.pass && r.errorClasses.includes('run_error') && r.reason.includes('provider overloaded')), run.set).toBe(true);
    }
    const wisp = buildOutcomeEvalReport('t', runs).sets.find((s) => s.set === 'wisp-proposal')!;
    expect(wisp.headline.proposedAnyway).toBe(0);
  });

  it('turns a case the scorer cannot score into a failed case and keeps every other result', async () => {
    const runners = alwaysProposes();
    const wisp = await import('./wispProposal');
    const spy = vi.spyOn(wisp, 'scoreWispCase');
    spy.mockImplementationOnce(() => { throw new Error('scorer blew up'); });
    const [run] = await runOutcomeSets({ sets: ['wisp-proposal'], caseIds: new Set(['w-p01', 'w-n01']), model: 'm', concurrency: 1, runners });
    spy.mockRestore();
    expect(run!.results).toHaveLength(2);
    const broken = run!.results.find((r) => r.errorClasses.includes('run_error'))!;
    expect(broken).toMatchObject({ pass: false, group: expect.stringMatching(/^should_/) });
    expect(broken.reason).toContain('scorer blew up');
  });

  it('restricts to the requested case ids and skips a set with none', async () => {
    const runs = await runOutcomeSets({ sets: ['wisp-proposal', 'alert-verdict'], caseIds: new Set(['w-p01', 'w-n01']), model: 'm', concurrency: 1, runners: alwaysProposes() });
    expect(runs.map((r) => r.set)).toEqual(['wisp-proposal']);
    expect(runs[0]!.results.map((r) => r.id).sort()).toEqual(['w-n01', 'w-p01']);
  });

  it('produces the same report for the same scripted outputs', async () => {
    const once = async () => renderOutcomeMarkdown(buildOutcomeEvalReport('t',
      await runOutcomeSets({ sets: ['wisp-proposal', 'script-reviewer', 'alert-verdict'], model: 'm', concurrency: 5, runners: alwaysProposes() })));
    expect(await once()).toBe(await once());
  });
});
