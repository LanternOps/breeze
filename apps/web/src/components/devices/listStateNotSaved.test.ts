import { describe, expect, it } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { readDifferentlyByGroup } from './listStateNotSaved';

const and = (...conditions: unknown[]) => ({ operator: 'AND', conditions }) as FilterConditionGroup;
const status = (operator: string, value: unknown) => ({ field: 'status', operator, value });
const critical = (operator: string, value: unknown) => ({ field: 'alerts.critical', operator, value });

// The list reads two catalog fields its own way (the API's `deviceListQuery/listFields.ts`): a device
// with a running maintenance lease has the status maintenance, and an acknowledged alert is still open.
describe('readDifferentlyByGroup', () => {
  it.each([
    [status('equals', 'online')],
    [status('equals', ['offline'])],
    [status('in', ['online', 'offline'])],
    [status('notEquals', 'maintenance')],
    [status('notIn', ['maintenance', 'offline'])],
  ])('names maintenance where a group can hold a device that the list shows as in maintenance: %o', (condition) => {
    expect(readDifferentlyByGroup(and(condition))).toEqual(['maintenance']);
  });

  it.each([
    [status('equals', 'maintenance')],
    [status('in', ['online', 'maintenance'])],
    [status('notEquals', 'online')],
    [status('notIn', ['offline'])],
    // A lease does not change how these two are shown.
    [status('equals', 'quarantined')],
    [status('in', ['decommissioned', 'quarantined'])],
  ])('names nothing where the group holds no more than the list: %o', (condition) => {
    expect(readDifferentlyByGroup(and(condition))).toEqual([]);
  });

  it.each([[critical('equals', false)], [critical('equals', 'no')], [critical('notEquals', 'yes')], [critical('notEquals', true)]])(
    'names acknowledged alerts for "no critical alert": %o', (condition) => {
      expect(readDifferentlyByGroup(and(condition))).toEqual(['acknowledgedAlerts']);
    });

  it.each([[critical('equals', 'yes')], [critical('notEquals', 'no')]])('names nothing for "has a critical alert": %o', (condition) => {
    expect(readDifferentlyByGroup(and(condition))).toEqual([]);
  });

  it('looks at any depth, names each once, and takes no rule', () => {
    expect(readDifferentlyByGroup(and(status('equals', 'online'), { operator: 'OR', conditions: [critical('equals', 'no'), status('equals', 'offline')] })))
      .toEqual(['maintenance', 'acknowledgedAlerts']);
    expect(readDifferentlyByGroup(null)).toEqual([]);
  });
});
