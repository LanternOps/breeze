import { describe, expect, it } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';

import { describeFilterConditions } from './filterMigration';
import { FILTER_FIELDS } from '../filters/filterFields';
import { customFieldToFilterField } from './filterFields';

const ASSET_DISPOSITION = customFieldToFilterField({
  id: 'cf-1',
  orgId: null,
  partnerId: 'p-1',
  name: 'Asset disposition',
  fieldKey: 'asset_disposition',
  type: 'dropdown',
  options: { choices: ['In service', 'Retired'] },
  required: false,
  defaultValue: null,
  deviceTypes: null,
});

const FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [
    { field: 'hostname', operator: 'contains', value: 'web' },
    {
      operator: 'OR',
      conditions: [
        { field: 'custom.asset_disposition', operator: 'equals', value: 'Retired' },
        { field: 'custom.asset_disposition', operator: 'isNull', value: '' },
      ],
    },
  ],
};

describe('describeFilterConditions — field labels (#8843)', () => {
  it('resolves custom.<key> conditions, including nested ones, to the definition name', () => {
    expect(describeFilterConditions(FILTER, [...FILTER_FIELDS, ASSET_DISPOSITION])).toEqual([
      'Hostname contains web',
      '(Asset disposition is Retired OR Asset disposition is null)',
    ]);
  });

  it('falls back to the raw key when the catalog has no matching field', () => {
    expect(describeFilterConditions(FILTER)).toEqual([
      'Hostname contains web',
      '(custom.asset_disposition is Retired OR custom.asset_disposition is null)',
    ]);
  });
});

describe('describeFilterConditions: a missing group (#14316)', () => {
  const filter = (value: unknown): FilterConditionGroup => ({
    operator: 'AND',
    conditions: [{ field: 'groupId', operator: 'in', value: value as string[] }],
  });
  const lookups = { groups: [{ id: 'g-1', name: 'Servers' }] };

  it('reads a group that no longer exists as Unknown group, never its id', () => {
    expect(describeFilterConditions(filter(['g-1', 'gone-id-123']), undefined, lookups)).toEqual([
      'Device Group is any of Servers, Unknown group',
    ]);
  });

  it('keeps the id when no group lookup was given', () => {
    expect(describeFilterConditions(filter(['gone-id-123']))).toEqual(['Device Group is any of gone-id-123']);
  });
});

describe('describeFilterConditions: an operator the table does not define', () => {
  it('shows the raw operator and does not throw', () => {
    const filter = { operator: 'AND', conditions: [{ field: 'hostname', operator: '__proto__', value: 'x' }] } as unknown as FilterConditionGroup;
    expect(describeFilterConditions(filter)[0]).toContain('__proto__');
  });
});
