import { describe, expect, it } from 'vitest';
import {
  MAINTENANCE_SCHEDULE_TYPES,
  POLICY_WINDOW_SCHEDULE_TYPE,
  isMaintenanceScheduleType,
  isPolicyWindowScheduleType,
} from './softwareDeploymentScheduleTypes';

describe('software deployment schedule types', () => {
  it('policy_window is not a maintenance schedule type', () => {
    expect(POLICY_WINDOW_SCHEDULE_TYPE).toBe('policy_window');
    expect(isMaintenanceScheduleType(POLICY_WINDOW_SCHEDULE_TYPE)).toBe(false);
    expect(MAINTENANCE_SCHEDULE_TYPES).not.toContain(POLICY_WINDOW_SCHEDULE_TYPE);
  });

  it('only policy_window is a policy window schedule type', () => {
    expect(isPolicyWindowScheduleType('policy_window')).toBe(true);
    for (const other of ['immediate', 'scheduled', ...MAINTENANCE_SCHEDULE_TYPES, '']) {
      expect(isPolicyWindowScheduleType(other), other).toBe(false);
    }
  });
});
