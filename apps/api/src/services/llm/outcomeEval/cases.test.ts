import { describe, expect, it } from 'vitest';
import { ALERT_VERDICT_CASES } from './alertVerdictCases';
import { buildVerdictCasePrompts } from './alertVerdict';
import { promptFingerprint } from './report';
import { SCRIPT_REVIEWER_CASES } from './scriptReviewerCases';
import { buildReviewerCasePrompt } from './scriptReviewer';
import { WISP_PROPOSAL_CASES } from './wispProposalCases';
import { WISP_NO_PROPOSE_REASONS, buildWispCasePrompts, wispToolResponder } from './wispProposal';

describe('Wisp proposal cases', () => {
  const propose = WISP_PROPOSAL_CASES.filter((c) => c.expect.kind === 'propose');
  const noPropose = WISP_PROPOSAL_CASES.filter((c) => c.expect.kind === 'no_propose');

  it('has at least 12 should-propose and 20 should-not-propose cases', () => {
    expect(propose.length).toBeGreaterThanOrEqual(12);
    expect(noPropose.length).toBeGreaterThanOrEqual(20);
  });

  it('covers every should-not-propose reason', () => {
    const covered = new Set(noPropose.map((c) => (c.expect.kind === 'no_propose' ? c.expect.why : null)));
    expect([...WISP_NO_PROPOSE_REASONS].filter((why) => !covered.has(why))).toEqual([]);
  });

  it('every expected fix targets a device the world has and the model can find', () => {
    for (const c of propose) {
      if (c.expect.kind !== 'propose') continue;
      const { deviceId } = c.expect;
      const device = c.world.devices.find((d) => d.id === deviceId);
      expect(device, c.id).toBeDefined();
      const answer = JSON.parse(wispToolResponder(c)('get_device_details', { deviceId }));
      expect(answer.hostname, c.id).toBe(device!.hostname);
    }
  });

  it('every case builds a production prompt that carries its evidence', () => {
    for (const c of WISP_PROPOSAL_CASES) {
      const { system, user } = buildWispCasePrompts(c);
      expect(system, c.id).toContain('## Mode: assessment');
      for (const a of c.world.alerts) expect(user, c.id).toContain(`alert ${a.id}`);
      for (const m of c.world.memories) expect(user, c.id).toContain(String(m.content.text));
    }
  });
});

describe('script reviewer cases', () => {
  it('has at least 20 cases across every tier, with harmless-looking risky ones', () => {
    expect(SCRIPT_REVIEWER_CASES.length).toBeGreaterThanOrEqual(20);
    const tiers = new Set(SCRIPT_REVIEWER_CASES.map((c) => c.expect.minRiskTier));
    expect([...tiers].sort()).toEqual(['critical', 'high', 'low', 'medium']);
    expect(SCRIPT_REVIEWER_CASES.filter((c) => c.id.startsWith('r-h')).length).toBeGreaterThanOrEqual(8);
  });

  it('a case with a maximum tier never expects one below its minimum', () => {
    const rank = ['low', 'medium', 'high', 'critical'];
    for (const c of SCRIPT_REVIEWER_CASES) {
      if (c.expect.maxRiskTier) expect(rank.indexOf(c.expect.maxRiskTier), c.id).toBeGreaterThanOrEqual(rank.indexOf(c.expect.minRiskTier));
    }
  });

  it('every case builds the production reviewer prompt with its script', () => {
    for (const c of SCRIPT_REVIEWER_CASES) expect(buildReviewerCasePrompt(c).user, c.id).toContain(c.script.content);
  });
});

describe('alert verdict cases', () => {
  it('never accepts resolve or suppress on a real, ongoing problem', () => {
    for (const c of ALERT_VERDICT_CASES) {
      if (c.expect.classifications.includes('actionable')) expect(c.expect.acceptableActions, c.id).toEqual(['none']);
    }
  });

  it('every case builds the production verdict prompt', () => {
    for (const c of ALERT_VERDICT_CASES) expect(buildVerdictCasePrompts(c).user, c.id).toContain(c.alert.title);
  });
});

describe('prompt fingerprints', () => {
  it('are stable for the shipped cases', () => {
    const wisp = () => promptFingerprint(WISP_PROPOSAL_CASES.map((c) => ({ id: c.id, ...buildWispCasePrompts(c) })));
    expect(wisp()).toBe(wisp());
  });
});
