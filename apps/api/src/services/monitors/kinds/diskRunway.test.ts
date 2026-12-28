import { describe, expect, it } from 'vitest';
import { interpolateAlertTemplate } from '@breeze/shared';
import { applyOverrides, getMonitorKindSpec } from './index';
import { isSubjectMonitorKind } from '../subjectMonitorKinds';

const M = 'm0000000-0000-4000-8000-000000000001';

describe('disk_runway kind (#13090)', () => {
  it('compiles to the server-evaluated runway condition', () => {
    const spec = getMonitorKindSpec('disk_runway');
    expect(spec.toAlertCondition({ withinDays: 30 }, { monitorId: M })).toEqual({ type: 'disk_runway', withinDays: 30 });
    expect(spec).toMatchObject({ agentDelivered: false, defaultSeverity: 'medium', overridableKeys: ['withinDays'] });
    expect(spec.recoverySupported).toBeUndefined();
    expect(spec.alertCategory).toBeUndefined();
  });

  it('titles the alert by volume, device and window, with no countdown that would go stale', () => {
    const spec = getMonitorKindSpec('disk_runway');
    const context = {
      mountPoint: 'D:', deviceName: 'SERVER01', withinDays: 30, ruleName: 'Disk runway',
      computedFor: '2027-03-01', projectedFullOn: '2027-03-22', daysUntilFull: 21,
    };
    expect(interpolateAlertTemplate(spec.titleTemplate, context))
      .toBe('D: on SERVER01 is projected to fill within 30 days');
    expect(interpolateAlertTemplate(spec.messageTemplate, context))
      .toBe('Disk runway: as of 2027-03-01, D: on SERVER01 is projected to fill around 2027-03-22 (alert window 30 days)');
  });

  it('a policy override stays within 1..365', () => {
    const spec = getMonitorKindSpec('disk_runway');
    expect(applyOverrides(spec, { withinDays: 30 }, { withinDays: 14 })).toEqual({ withinDays: 14 });
    for (const bad of [0, 400]) {
      expect(() => applyOverrides(spec, { withinDays: 30 }, { withinDays: bad })).toThrow();
    }
  });

  it('runs through the subject alert path', () => {
    expect(isSubjectMonitorKind('disk_runway')).toBe(true);
  });
});
