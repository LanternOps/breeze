import '@/lib/i18n';
import { describe, expect, it } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { TARGET_FILTER_FIELDS, targetFilterError } from './targetFilterCompleteness';
import { DEFAULT_FILTER_FIELDS } from './FilterBuilder';

const BLANK: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] };

describe('targetFilterError (#14360)', () => {
  it('reads conditions against the fields the target picker builder shows', () => {
    expect(TARGET_FILTER_FIELDS).toBe(DEFAULT_FILTER_FIELDS);
  });

  it('reads only a filter target', () => {
    expect(targetFilterError({ type: 'all' })).toBeNull();
    expect(targetFilterError({ type: 'groups', groupIds: [] })).toBeNull();
    expect(targetFilterError({ type: 'devices', deviceIds: [] })).toBeNull();
  });

  it('needs a condition', () => {
    expect(targetFilterError({ type: 'filter' })).toMatch(/at least one filter condition/);
    expect(targetFilterError({ type: 'filter', filter: { operator: 'AND', conditions: [] } })).toMatch(/at least one filter condition/);
  });

  it('names the first incomplete condition by its field label, then the field key for an unknown field', () => {
    expect(targetFilterError({ type: 'filter', filter: BLANK })).toBe('Finish or remove the "Hostname" condition before saving.');
    expect(targetFilterError({ type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'custom.unknown', operator: 'equals', value: '' }] } }))
      .toMatch(/"custom\.unknown"/);
  });

  it('a number field needs a number; 0 is a value', () => {
    expect(targetFilterError({ type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'hardware.cpuCores', operator: 'greaterThan', value: 'abc' }] } }))
      .not.toBeNull();
    expect(targetFilterError({ type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'hardware.cpuCores', operator: 'greaterThan', value: 0 }] } }))
      .toBeNull();
  });

  it('lets a filter left exactly as it was opened through, and only that one', () => {
    expect(targetFilterError({ type: 'filter', filter: BLANK }, { type: 'filter', filter: structuredClone(BLANK) })).toBeNull();
    // A stored row comes back with its keys in another order: still the same filter.
    expect(targetFilterError(
      { type: 'filter', filter: BLANK },
      { filter: { conditions: [{ field: 'hostname', value: '', operator: 'contains' }], operator: 'AND' }, type: 'filter' },
    )).toBeNull();
    expect(targetFilterError({ type: 'filter', filter: BLANK }, { type: 'all' })).not.toBeNull();
    expect(targetFilterError(
      { type: 'filter', filter: { operator: 'OR', conditions: BLANK.conditions } },
      { type: 'filter', filter: BLANK },
    )).not.toBeNull();
  });
});
