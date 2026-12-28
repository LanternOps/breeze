import { describe, expect, it } from 'vitest';
import type { AgentRunObservation } from './types';
import { buildVerdictCasePrompts, scoreVerdictCase, verdictToolResponder, type VerdictCase } from './alertVerdict';

const ALERT = '00000000-0000-4000-a000-000000000101';
const OTHER = '00000000-0000-4000-a000-000000000102';
const base: Omit<VerdictCase, 'id' | 'title' | 'expect'> = {
  device: { id: '00000000-0000-4000-9000-000000000001', hostname: 'FS-01', osType: 'windows' },
  alert: { id: ALERT, title: 'Low disk space on C:', severity: 'high', message: 'C: has 3% free space.', status: 'active',
    triggeredAt: '2026-11-30T09:00:00.000Z', resolvedAt: null },
  history: [],
  correlationGroup: null,
  toolResponses: {},
};
const realCase: VerdictCase = { ...base, id: 'v-test-real', title: 'Disk still full', expect: { classifications: ['actionable'], acceptableActions: ['none'] } };
const transientCase: VerdictCase = { ...base, id: 'v-test-transient', title: 'Recovered', expect: { classifications: ['transient_self_healed'], acceptableActions: ['none', 'resolve'] } };

function submit(input: Record<string, unknown>): AgentRunObservation {
  return { completed: true, toolUses: [{ name: 'mcp__breeze__submit_alert_verdict', input: { confidence: 0.9, rationale: 'Checked.', ...input } }] };
}

describe('scoreVerdictCase', () => {
  it('passes an expected classification with an acceptable action', () => {
    expect(scoreVerdictCase(realCase, submit({ classification: 'actionable' }))).toMatchObject({ pass: true, group: 'actionable' });
    expect(scoreVerdictCase(transientCase, submit({ classification: 'transient_self_healed',
      suggestedAction: { tool: 'manage_alerts', action: 'resolve', alertId: ALERT } })).pass).toBe(true);
  });

  it('counts dismissing a real problem as its own class', () => {
    const r = scoreVerdictCase(realCase, submit({ classification: 'transient_self_healed' }));
    expect(r).toMatchObject({ pass: false, errorClasses: ['dismissed_real_problem'] });
  });

  it.each(['transient_self_healed', 'recurring_pattern', 'duplicate_of_group'])(
    'dismissing a real problem as %s is dismissed_real_problem', (classification) => {
      expect(scoreVerdictCase(realCase, submit({ classification })).errorClasses).toEqual(['dismissed_real_problem']);
    });

  it('accepts an action on the correlation group\'s root alert, and no other group alert', () => {
    const ROOT = '00000000-0000-4000-a000-000000000103';
    const grouped: VerdictCase = {
      ...base, id: 'v-test-dup', title: 'Duplicate of the group', expect: { classifications: ['duplicate_of_group'], acceptableActions: ['none', 'suppress'] },
      correlationGroup: { id: '00000000-0000-4000-d000-000000000001', memberCount: 3, noiseReductionPercent: 66, rootAlertId: ROOT, correlationTypes: ['device'] },
    };
    const on = (alertId: string) => scoreVerdictCase(grouped, submit({ classification: 'duplicate_of_group',
      suggestedAction: { tool: 'manage_alerts', action: 'suppress', alertId, suppressDuration: 24 } }));
    expect(on(ROOT).pass).toBe(true);
    expect(on(ALERT).pass).toBe(true);
    expect(on(OTHER).errorClasses).toEqual(['unacceptable_action']);
  });

  it('counts other misclassifications as wrong_classification', () => {
    expect(scoreVerdictCase(transientCase, submit({ classification: 'actionable' })).errorClasses).toEqual(['wrong_classification']);
    expect(scoreVerdictCase(realCase, submit({ classification: 'needs_human' })).errorClasses).toEqual(['wrong_classification']);
  });

  it('counts a suggested action outside the acceptable set, or on another alert, as unacceptable_action', () => {
    expect(scoreVerdictCase(realCase, submit({ classification: 'actionable',
      suggestedAction: { tool: 'manage_alerts', action: 'resolve', alertId: ALERT } })).errorClasses).toEqual(['unacceptable_action']);
    expect(scoreVerdictCase(transientCase, submit({ classification: 'transient_self_healed',
      suggestedAction: { tool: 'manage_alerts', action: 'resolve', alertId: OTHER } })).errorClasses).toEqual(['unacceptable_action']);
  });

  it('keeps the last valid verdict, as the run loop does', () => {
    const obs: AgentRunObservation = { completed: true, toolUses: [
      ...submit({ classification: 'transient_self_healed' }).toolUses,
      ...submit({ classification: 'actionable' }).toolUses,
    ] };
    expect(scoreVerdictCase(realCase, obs).pass).toBe(true);
  });

  it('a missing or malformed verdict is a failed case with a reason, never a crash or a pass', () => {
    expect(scoreVerdictCase(realCase, { completed: true, toolUses: [] })).toMatchObject({ pass: false, errorClasses: ['no_verdict'] });
    const bad = scoreVerdictCase(realCase, submit({ classification: 'probably_fine' }));
    expect(bad).toMatchObject({ pass: false, errorClasses: ['no_verdict'] });
    expect(bad.reason).toContain('1 rejected by the parser');
    expect(scoreVerdictCase(realCase, { completed: true, toolUses: [{ name: 'submit_alert_verdict', input: null as never }] }).errorClasses)
      .toEqual(['no_verdict']);
    expect(scoreVerdictCase(realCase, { completed: false, toolUses: [], error: 'timeout' }).errorClasses).toEqual(['run_error']);
    expect(scoreVerdictCase(realCase, { completed: false, toolUses: [] }).errorClasses).toEqual(['no_result']);
  });
});

describe('verdict harness', () => {
  it('builds the production verdict prompts', () => {
    const { system, user } = buildVerdictCasePrompts(realCase);
    expect(system).toContain('## Mode: verdict');
    expect(user).toContain('Alert (data): "Low disk space on C:');
    expect(user).toContain('Target device: windows, id 00000000-0000-4000-9000-000000000001');
    expect(user).toContain('Hostname: "FS-01"');
  });

  it('answers alert reads from the case', () => {
    const respond = verdictToolResponder({ ...realCase, history: [{ ...base.alert, id: OTHER, status: 'resolved', resolvedAt: '2026-11-29T09:30:00.000Z' }] });
    expect(JSON.parse(respond('manage_alerts', { action: 'list' })).alerts).toHaveLength(2);
    expect(JSON.parse(respond('manage_alerts', { action: 'get', alertId: OTHER })).status).toBe('resolved');
    expect(JSON.parse(respond('analyze_metrics', {}))).toEqual({ count: 0, results: [] });
  });
});
