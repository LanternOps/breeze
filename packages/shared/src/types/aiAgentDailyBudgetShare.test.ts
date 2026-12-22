import { describe, expect, it } from 'vitest';
import {
  AI_AGENT_DAILY_BUDGET_SHARE_PERCENT,
  AI_AGENT_DAILY_BUDGET_SHARE_SCOPES,
  AI_AGENT_RUN_PROFILES,
  AI_AGENT_TRIGGER_KINDS,
  dailyBudgetShareBucket,
  isAtDailyBudgetShare,
} from './aiAgents';

// #12950 — the high-volume profiles' share of an agent's daily budget.
describe('dailyBudgetShareBucket', () => {
  it('caps exactly verdicts, alert-started full triage and Wisp assessments', () => {
    const capped: string[] = [];
    for (const profile of AI_AGENT_RUN_PROFILES) {
      for (const triggerKind of AI_AGENT_TRIGGER_KINDS) {
        const bucket = dailyBudgetShareBucket(profile, triggerKind);
        if (bucket) capped.push(`${profile}/${triggerKind}=${bucket}`);
      }
    }
    expect(capped.sort()).toEqual([
      'assessment/alert=assessment', 'assessment/anomaly=assessment', 'assessment/manual=assessment',
      'assessment/schedule=assessment', 'assessment/ticket=assessment',
      'full/alert=alert_triage',
      'verdict/alert=verdict', 'verdict/anomaly=verdict', 'verdict/manual=verdict',
      'verdict/schedule=verdict', 'verdict/ticket=verdict',
    ]);
  });

  it('never caps manual, anomaly or scheduled full runs, sweeps or analysis', () => {
    expect(dailyBudgetShareBucket('full', 'manual')).toBeNull();
    expect(dailyBudgetShareBucket('full', 'anomaly')).toBeNull();
    expect(dailyBudgetShareBucket('full', 'schedule')).toBeNull();
    expect(dailyBudgetShareBucket('sweep', 'schedule')).toBeNull();
    expect(dailyBudgetShareBucket('analysis', 'manual')).toBeNull();
  });

  it('agrees with the scope table admission builds its SQL from', () => {
    for (const [bucket, scope] of Object.entries(AI_AGENT_DAILY_BUDGET_SHARE_SCOPES)) {
      expect(dailyBudgetShareBucket(scope.profile, scope.triggerKind ?? 'manual')).toBe(bucket);
    }
  });
});

describe('isAtDailyBudgetShare', () => {
  it('is 40 percent', () => {
    expect(AI_AGENT_DAILY_BUDGET_SHARE_PERCENT).toBe(40);
  });

  it('refuses at or above the share of the effective daily cap, with no rounding', () => {
    expect(isAtDailyBudgetShare(399, 1000)).toBe(false);
    expect(isAtDailyBudgetShare(400, 1000)).toBe(true);
    expect(isAtDailyBudgetShare(401, 1000)).toBe(true);
    // 40% of 25 is 10.
    expect(isAtDailyBudgetShare(9, 25)).toBe(false);
    expect(isAtDailyBudgetShare(10, 25)).toBe(true);
    // A 1-cent cap: nothing spent yet is still under the share (0.4 cents).
    expect(isAtDailyBudgetShare(0, 1)).toBe(false);
    expect(isAtDailyBudgetShare(1, 1)).toBe(true);
  });
});
