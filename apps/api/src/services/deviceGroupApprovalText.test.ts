import { describe, expect, it } from 'vitest';

import { buildApprovalDescription, checkGuardrails } from './aiGuardrails';
import { buildImpactSummary } from './actionIntents/intentService';

const GROUP_ID = '0123abcd-0000-4000-8000-000000000000';

const RULE = {
  operator: 'AND',
  conditions: [
    { field: 'osType', operator: 'equals', value: 'windows' },
    {
      operator: 'OR',
      conditions: [
        { field: 'hostname', operator: 'startsWith', value: 'web-' },
        { field: 'tags', operator: 'hasAny', value: ['dmz', 'edge'] },
      ],
    },
  ],
};

function impact(input: Record<string, unknown>): string {
  return buildImpactSummary('manage_groups', input, checkGuardrails('manage_groups', input));
}

describe('manage_groups approval text shows the rule', () => {
  it('a dynamic create names the rule with its grouping, readable field labels, operators and values', () => {
    const text = buildApprovalDescription('manage_groups', 'create', {
      action: 'create', name: 'Web servers', type: 'dynamic', filterConditions: RULE,
    });
    expect(text).toContain('Create dynamic device group "Web servers"');
    expect(text).toContain('OS Type is "windows" AND (Hostname starts with "web-" OR Tags has any of ["dmz", "edge"])');
  });

  it('an update that sets a rule names the new rule', () => {
    const text = buildApprovalDescription('manage_groups', 'update', {
      action: 'update', groupId: GROUP_ID, filterConditions: RULE,
    });
    expect(text).toContain('0123abcd');
    expect(text).toContain('OS Type is "windows" AND (Hostname starts with "web-" OR Tags has any of ["dmz", "edge"])');
  });

  it('a rename-only update says the rule is unchanged', () => {
    const text = buildApprovalDescription('manage_groups', 'update', {
      action: 'update', groupId: GROUP_ID, name: 'Renamed',
    });
    expect(text).toContain('"Renamed"');
    expect(text).toContain('rule unchanged');
  });

  it('an update that clears the rule says so', () => {
    const text = buildApprovalDescription('manage_groups', 'update', {
      action: 'update', groupId: GROUP_ID, filterConditions: null,
    });
    expect(text).toMatch(/clear its rule/);
  });

  it('a rule value cannot close its own quotes', () => {
    const text = buildApprovalDescription('manage_groups', 'create', {
      action: 'create', name: 'G', type: 'dynamic',
      filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: 'a" OR everything "' }] },
    });
    expect(text).toContain('Hostname is "a\\" OR everything \\""');
  });

  it('a long rule is bounded and says how many conditions it has', () => {
    const conditions = Array.from({ length: 40 }, (_, i) => ({ field: 'hostname', operator: 'equals', value: `host-${i}-${'x'.repeat(40)}` }));
    const text = buildApprovalDescription('manage_groups', 'create', {
      action: 'create', name: 'Many', type: 'dynamic', filterConditions: { operator: 'OR', conditions },
    });
    expect(text.length).toBeLessThan(800);
    expect(text).toContain('40 conditions');
  });

  it('a rule the save path refuses is flagged as refused', () => {
    const text = buildApprovalDescription('manage_groups', 'create', {
      action: 'create', name: 'G', type: 'dynamic',
      filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'matches', value: 'a'.repeat(300) }] },
    });
    expect(text).toMatch(/will be refused/);
  });
});

describe('manage_groups approval impact line', () => {
  it('a dynamic create carries the rule', () => {
    expect(impact({ action: 'create', name: 'Web servers', type: 'dynamic', filterConditions: RULE }))
      .toContain('OS Type is "windows" AND (Hostname starts with "web-" OR Tags has any of ["dmz", "edge"])');
  });

  it('a rename-only update says the rule is unchanged', () => {
    expect(impact({ action: 'update', groupId: GROUP_ID, name: 'Renamed' })).toMatch(/rule is unchanged/);
  });

  it('an update that sets a rule carries the new rule', () => {
    expect(impact({ action: 'update', groupId: GROUP_ID, filterConditions: RULE }))
      .toContain('Hostname starts with "web-"');
  });

  it('an update that clears the rule says which members stay', () => {
    expect(impact({ action: 'update', groupId: GROUP_ID, filterConditions: null })).toMatch(/pinned/);
  });
});
