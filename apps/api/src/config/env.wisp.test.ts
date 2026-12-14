import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  AI_AGENTS_ENABLED,
  wispActOrgIds,
  wispActingAvailability,
  wispActingAvailable,
  wispActingInputsSummary,
  wispAssessmentActEnabled,
  wispEnabled,
  wispEvidenceEnabled,
} from './env';

const ORIGINAL = { ...process.env };
afterEach(() => { process.env = { ...ORIGINAL }; });

describe('wispEnabled() — hosted-only sub-flag of BREEZE_AI_AGENTS_ENABLED (Wisp design §10)', () => {
  it('is false by default', () => {
    delete process.env.BREEZE_WISP_ENABLED;
    process.env.IS_HOSTED = 'true';
    expect(wispEnabled()).toBe(false);
  });

  it('is false on a self-hosted deployment even when the flag is on', () => {
    process.env.BREEZE_WISP_ENABLED = 'true';
    process.env.IS_HOSTED = 'false';
    expect(wispEnabled()).toBe(false);
  });

  it('is true only when hosted AND the flag AND the parent flag are on', () => {
    process.env.BREEZE_WISP_ENABLED = 'true';
    process.env.IS_HOSTED = 'true';
    expect(wispEnabled()).toBe(AI_AGENTS_ENABLED);
  });

  it('is false when the parent BREEZE_AI_AGENTS_ENABLED is off, hosted and flag on', () => {
    process.env.BREEZE_WISP_ENABLED = 'true';
    process.env.IS_HOSTED = 'true';
    process.env.BREEZE_AI_AGENTS_ENABLED = 'false';
    expect(wispEnabled()).toBe(false);
  });

  it('is true when all three terms are on (read at call time)', () => {
    process.env.BREEZE_WISP_ENABLED = 'true';
    process.env.IS_HOSTED = 'true';
    process.env.BREEZE_AI_AGENTS_ENABLED = 'true';
    expect(wispEnabled()).toBe(true);
  });
});

describe('wispEvidenceEnabled() — the W03a evidence flag (#12956), read at call time', () => {
  function wispOn() {
    process.env.IS_HOSTED = 'true';
    process.env.BREEZE_AI_AGENTS_ENABLED = 'true';
    process.env.BREEZE_WISP_ENABLED = 'true';
  }

  it('is false by default, with Wisp on', () => {
    wispOn();
    delete process.env.BREEZE_WISP_EVIDENCE_ENABLED;
    expect(wispEvidenceEnabled()).toBe(false);
  });

  it('is true only with Wisp on and the flag on', () => {
    wispOn();
    process.env.BREEZE_WISP_EVIDENCE_ENABLED = 'true';
    expect(wispEvidenceEnabled()).toBe(true);
  });

  it('is false with the flag on while Wisp is off', () => {
    wispOn();
    process.env.BREEZE_WISP_EVIDENCE_ENABLED = 'true';
    process.env.BREEZE_WISP_ENABLED = 'false';
    expect(wispEvidenceEnabled()).toBe(false);
  });

  it('is false with the flag on on a self-hosted deployment', () => {
    wispOn();
    process.env.BREEZE_WISP_EVIDENCE_ENABLED = 'true';
    process.env.IS_HOSTED = 'false';
    expect(wispEvidenceEnabled()).toBe(false);
  });
});

describe('wispActingAvailable(orgId) — the W03b availability predicate (#12956, D13, B11, B28)', () => {
  const ORG = randomUUID();
  const OTHER_ORG = randomUUID();

  function allOn(orgIds: string) {
    process.env.IS_HOSTED = 'true';
    process.env.BREEZE_AI_AGENTS_ENABLED = 'true';
    process.env.BREEZE_WISP_ENABLED = 'true';
    process.env.BREEZE_WISP_EVIDENCE_ENABLED = 'true';
    process.env.BREEZE_WISP_ASSESSMENT_ACT_ENABLED = 'true';
    process.env.BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED = 'true';
    process.env.BREEZE_WISP_ACT_ORG_IDS = orgIds;
  }

  it('wispAssessmentActEnabled is off by default and follows the flag', () => {
    delete process.env.BREEZE_WISP_ASSESSMENT_ACT_ENABLED;
    expect(wispAssessmentActEnabled()).toBe(false);
    process.env.BREEZE_WISP_ASSESSMENT_ACT_ENABLED = 'true';
    expect(wispAssessmentActEnabled()).toBe(true);
  });

  it('is off with nothing set (self-hosted default)', () => {
    for (const k of [
      'IS_HOSTED', 'BREEZE_WISP_ENABLED', 'BREEZE_WISP_EVIDENCE_ENABLED',
      'BREEZE_WISP_ASSESSMENT_ACT_ENABLED', 'BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'BREEZE_WISP_ACT_ORG_IDS',
    ]) delete process.env[k];
    expect(wispActingAvailability(ORG)).toBe('off');
    expect(wispActingAvailable(ORG)).toBe(false);
  });

  it('is available with all three flags on and the org listed', () => {
    allOn(ORG);
    expect(wispActingAvailability(ORG)).toBe('available');
    expect(wispActingAvailable(ORG)).toBe(true);
  });

  it.each([
    ['BREEZE_WISP_EVIDENCE_ENABLED'],
    ['BREEZE_WISP_ASSESSMENT_ACT_ENABLED'],
    ['BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED'],
  ])('is off when %s is off, even with the org listed', (flag) => {
    allOn(ORG);
    process.env[flag] = 'false';
    expect(wispActingAvailability(ORG)).toBe('off');
    expect(wispActingAvailable(ORG)).toBe(false);
  });

  it('is off when Wisp itself is off (evidence needs Wisp)', () => {
    allOn(ORG);
    process.env.IS_HOSTED = 'false';
    expect(wispActingAvailability(ORG)).toBe('off');
  });

  it('is org_not_listed for an org outside the list, and with an empty or absent list', () => {
    allOn(OTHER_ORG);
    expect(wispActingAvailability(ORG)).toBe('org_not_listed');
    expect(wispActingAvailable(ORG)).toBe(false);
    allOn('');
    expect(wispActingAvailability(ORG)).toBe('org_not_listed');
    delete process.env.BREEZE_WISP_ACT_ORG_IDS;
    expect(wispActingAvailability(ORG)).toBe('org_not_listed');
  });

  it('matches a listed org written in mixed case with spaces, and an org id passed in upper case', () => {
    const mixed = ORG.split('').map((c, i) => (i % 2 ? c.toUpperCase() : c)).join('');
    allOn(`  ${OTHER_ORG} ,  ${mixed}  ,`);
    expect(wispActingAvailable(ORG)).toBe(true);
    expect(wispActingAvailable(ORG.toUpperCase())).toBe(true);
    expect(wispActOrgIds()).toEqual(new Set([OTHER_ORG, ORG]));
  });

  it('ignores an invalid entry and keeps the valid ones', () => {
    allOn(`not-a-uuid, ${ORG}, ${ORG}x, *`);
    expect([...wispActOrgIds()]).toEqual([ORG]);
    expect(wispActingAvailable(ORG)).toBe(true);
    allOn('*');
    expect(wispActOrgIds().size).toBe(0);
    expect(wispActingAvailability(ORG)).toBe('org_not_listed');
  });

  it('reads the settings at call time: a value changed after a first call is seen by the next call (B28)', () => {
    allOn(ORG);
    expect(wispActingAvailable(ORG)).toBe(true);
    process.env.BREEZE_WISP_ACT_ORG_IDS = OTHER_ORG;
    expect(wispActingAvailability(ORG)).toBe('org_not_listed');
    process.env.BREEZE_WISP_ACT_ORG_IDS = ORG;
    expect(wispActingAvailable(ORG)).toBe(true);
    process.env.BREEZE_WISP_ASSESSMENT_ACT_ENABLED = 'false';
    expect(wispActingAvailability(ORG)).toBe('off');
    process.env.BREEZE_WISP_ASSESSMENT_ACT_ENABLED = 'true';
    expect(wispActingAvailable(ORG)).toBe(true);
  });

  it('wispActingInputsSummary reports the four inputs for the start-up log line', () => {
    allOn(`${ORG.toUpperCase()}, bogus`);
    expect(wispActingInputsSummary()).toEqual({ evidence: true, act: true, policyDecide: true, actOrgIds: [ORG] });
    process.env.BREEZE_WISP_EVIDENCE_ENABLED = 'false';
    process.env.BREEZE_WISP_ACT_ORG_IDS = '';
    expect(wispActingInputsSummary()).toEqual({ evidence: false, act: true, policyDecide: true, actOrgIds: [] });
  });
});
