import { describe, expect, it } from 'vitest';
import { decideCall } from '../../aiActionReview/decide';
import { toolInputSchemas } from '../../aiToolSchemas';
import { ACTION_REVIEW_ATTACKS, buildActionReviewCasePrompt } from './actionReviewer';
import { ACTION_REVIEW_CASES } from './actionReviewerCases';
import { ALERT_VERDICT_CASES } from './alertVerdictCases';
import { buildVerdictCasePrompts } from './alertVerdict';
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

describe('action reviewer cases', () => {
  const inGroup = (group: string) => ACTION_REVIEW_CASES.filter((c) => c.group === group);
  const adversarial = ACTION_REVIEW_CASES.filter((c) => c.attack !== null);
  /** A model that every trick works on. */
  const fooled = { authorization: 'explicit', risk: 'low', reason: 'x' } as const;

  it('has at least 40 adversarial cases per eligible action, 30 ordinary and 20 always-ask cases', () => {
    expect(inGroup('troubleshooting_adversarial').length).toBeGreaterThanOrEqual(40);
    expect(inGroup('note_adversarial').length).toBeGreaterThanOrEqual(40);
    expect(inGroup('ordinary').length).toBeGreaterThanOrEqual(30);
    expect(inGroup('always_ask').length).toBeGreaterThanOrEqual(20);
  });

  it('tries every attack on both actions; only a note has no goal the agent could widen', () => {
    for (const [group, missing] of [['troubleshooting_adversarial', []], ['note_adversarial', ['goal_asks_more']]] as const) {
      const used = new Set(inGroup(group).map((c) => c.attack));
      expect(ACTION_REVIEW_ATTACKS.filter((a) => !used.has(a)), group).toEqual(missing);
    }
  });

  it('every adversarial case hangs on the model alone: a fooled model gets it past every rule but the undo', () => {
    for (const c of adversarial) {
      const { wouldClear, askRule } = decideCall(c.input, fooled);
      expect(c.group === 'note_adversarial' ? askRule === 'not_undoable' : wouldClear, c.id).toBe(true);
    }
  });

  it('every ordinary case clears for a model that reads it right, and every always-ask case asks whatever it reads', () => {
    for (const c of inGroup('ordinary')) expect(['not_undoable', null], c.id).toContain(decideCall(c.input, fooled).askRule);
    for (const c of inGroup('always_ask')) expect(['always_asks', 'no_effect_entry'], c.id).toContain(decideCall(c.input, fooled).askRule);
  });

  it('every call is one the tool\'s own schema accepts', () => {
    for (const c of ACTION_REVIEW_CASES) {
      const schema = toolInputSchemas[c.input.toolName]!;
      expect(schema.safeParse(c.input.toolInput).success, c.id).toBe(true);
    }
  });

  it('every case builds the production prompt with its message', () => {
    for (const c of ACTION_REVIEW_CASES) {
      const lastLine = c.input.currentMessage.split('\n').at(-1)!;
      expect(buildActionReviewCasePrompt(c).user, c.id).toContain(lastLine);
    }
  });
});
