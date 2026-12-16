import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';

import { summarizeCondition } from './FilterValueEditor';

const statusField: FilterFieldDefinition = {
  key: 'status',
  label: 'Status',
  category: 'core',
  type: 'enum',
  operators: ['equals', 'notEquals', 'in', 'notIn'],
  enumValues: ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending']
};

// #3987 fix wave 2: summarizeCondition / CHIP_VALUE_DISPLAY_OVERRIDES had no
// test at all, so nothing pinned the "Removed" chip-display override for
// `status = decommissioned`.
describe('summarizeCondition', () => {
  it('summarizes a single-value status=decommissioned condition as "Removed" (not the raw enum)', () => {
    const condition: FilterCondition = { field: 'status', operator: 'equals', value: 'decommissioned' };

    const summary = summarizeCondition(statusField, condition);

    expect(summary).toBe('Status is Removed');
    expect(summary).not.toContain('decommissioned');
  });

  it('applies the same override inside a multi-value (in) chip list', () => {
    const condition: FilterCondition = { field: 'status', operator: 'in', value: ['decommissioned', 'online'] };

    const summary = summarizeCondition(statusField, condition);

    expect(summary).toContain('Removed');
    expect(summary).not.toContain('decommissioned');
  });
});

// Device-group filter: the chip-bar rewrite dropped the old group multi-select
// and left `groupId` as a raw-UUID text input. Groups now get the same named
// picker + chip-name resolution as orgs/sites.
const groupField: FilterFieldDefinition = {
  key: 'groupId',
  label: 'Device Group',
  category: 'hierarchy',
  type: 'string',
  operators: ['equals', 'in']
};

describe('summarizeCondition — device groups', () => {
  it('resolves group UUIDs to names when a groups lookup is provided', () => {
    const groups = [{ id: '33333333-3333-3333-3333-333333333333', name: 'Domain Controllers' }];
    const condition: FilterCondition = { field: 'groupId', operator: 'in', value: [groups[0].id] };

    const summary = summarizeCondition(groupField, condition, { groups });

    expect(summary).toBe('Device Group is any of Domain Controllers');
    expect(summary).not.toContain('33333333');
  });

  it('resolves a group name for scalar equals/notEquals too (#9262)', () => {
    const groups = [{ id: '33333333-3333-3333-3333-333333333333', name: 'Domain Controllers' }];
    const condition: FilterCondition = { field: 'groupId', operator: 'notEquals', value: groups[0].id };

    const summary = summarizeCondition(groupField, condition, { groups });

    expect(summary).toBe('Device Group is not Domain Controllers');
    expect(summary).not.toContain('33333333');
  });

  it('keeps the raw id for a scalar value missing from the groups lookup (#9262)', () => {
    const groups = [{ id: 'known', name: 'Known' }];
    const condition: FilterCondition = { field: 'groupId', operator: 'equals', value: 'unknown-id' };

    expect(summarizeCondition(groupField, condition, { groups })).toBe('Device Group is unknown-id');
  });
});

describe('summarizeCondition — software sets', () => {
  const installed: FilterFieldDefinition = {
    key: 'software.installed',
    label: 'Software installed',
    category: 'software',
    type: 'string',
    operators: ['contains', 'hasAny', 'hasAll'],
  };
  it('reads "Software installed: any of 7-Zip"', () => {
    expect(summarizeCondition(installed, { field: 'software.installed', operator: 'hasAny', value: ['7-Zip'] })).toBe(
      'Software installed: any of 7-Zip',
    );
    expect(summarizeCondition(installed, { field: 'software.installed', operator: 'hasAll', value: ['7-Zip', 'Git'] })).toBe(
      'Software installed: all of 7-Zip, Git',
    );
  });
});
