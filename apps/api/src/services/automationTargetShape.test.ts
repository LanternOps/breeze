import { describe, expect, it } from 'vitest';
import { automationTargetLimits, isDeploymentTargetConfig, isEffectiveTargetCondition, triggerTargetDeviceIds } from './automationTargetShape';

/**
 * The pure reading of a stored target. That the run resolves every device
 * exactly when `automationTargetLimits` is empty is checked against the
 * database in flowConversionEventTarget.integration.test.ts.
 */
const DEVICE = '88888888-8888-4888-8888-888888888888';

describe('automationTargetLimits', () => {
  it('a target config decides alone', () => {
    const trigger = { type: 'event', deviceIds: [DEVICE] };
    expect(automationTargetLimits({ conditions: { type: 'all' }, trigger })).toEqual([]);
    for (const type of ['devices', 'groups', 'filter']) {
      expect(automationTargetLimits({ conditions: { type }, trigger })).toEqual([`conditions.type ${type}`]);
    }
  });

  it('a condition array decides alone, by the conditions the run applies', () => {
    const trigger = { type: 'event', deviceIds: [DEVICE] };
    expect(automationTargetLimits({ conditions: [], trigger })).toEqual([]);
    expect(automationTargetLimits({ conditions: [{ type: 'site', value: '' }, { value: 'x' }, { type: 'hostname', value: 'x' }, { type: 'os', value: 7 }, null, 'x'], trigger })).toEqual([]);
    expect(automationTargetLimits({ conditions: [{ type: 'hostname', value: 'x' }, { type: 'site', value: 'x' }, { type: 'group', operator: 'is_not', value: 'y' }], trigger }))
      .toEqual(['conditions[1].type site', 'conditions[2].type group']);
  });

  it('the trigger\'s device list counts only without a target config and a condition array', () => {
    for (const conditions of [null, undefined, {}, { type: 'unknown' }, 'x']) {
      expect(automationTargetLimits({ conditions, trigger: { type: 'event', deviceIds: [DEVICE] } })).toEqual(['trigger.deviceIds']);
      expect(automationTargetLimits({ conditions, trigger: { type: 'event', deviceIds: ['', 7] } })).toEqual([]);
      expect(automationTargetLimits({ conditions, trigger: { type: 'event' } })).toEqual([]);
      expect(automationTargetLimits({ conditions, trigger: null })).toEqual([]);
    }
  });
});

it('the parts read only what the run reads', () => {
  expect(isDeploymentTargetConfig({ type: 'groups' })).toBe(true);
  expect([null, [], {}, { type: 'ALL' }, 'all'].map(isDeploymentTargetConfig)).toEqual([false, false, false, false, false]);
  expect(isEffectiveTargetCondition({ type: 'tag', value: 'x' })).toBe(true);
  expect(triggerTargetDeviceIds({ deviceIds: [DEVICE, '', null] })).toEqual([DEVICE]);
});
