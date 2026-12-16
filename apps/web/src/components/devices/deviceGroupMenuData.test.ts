import { describe, expect, it } from 'vitest';
import {
  groupReference,
  parseLegacySavedFilters,
  parseMenuGroups,
  referencedGroupId,
} from './deviceGroupMenuData';

const rule = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };

// The wire shape as `mapGroupRow` (apps/api/src/routes/groups.ts) builds it.
const wireGroup = {
  id: 'g-1',
  orgId: 'org-1',
  partnerId: null,
  siteId: null,
  name: 'Windows desktops',
  description: 'Every Windows desktop',
  type: 'dynamic',
  rules: null,
  filterConditions: rule,
  filterFieldsUsed: ['osType'],
  parentId: null,
  ownerScope: 'organization',
  evaluation: { state: 'current', evaluatedAt: '2026-12-01T10:00:00Z', failedOrgs: 0 },
  createdByMe: true,
  deviceCount: 4,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
};

describe('parseMenuGroups', () => {
  it('keeps createdByMe, evaluation and description from the group list response', () => {
    const [group] = parseMenuGroups({ data: [wireGroup], total: 1 });
    expect(group).toMatchObject({
      id: 'g-1',
      name: 'Windows desktops',
      description: 'Every Windows desktop',
      createdByMe: true,
      evaluation: { state: 'current', evaluatedAt: '2026-12-01T10:00:00Z', failedOrgs: 0 },
      ownerScope: 'organization',
      type: 'dynamic',
      filterConditions: rule,
    });
  });

  it('keeps updatedAt, the precondition an Update group save sends (#13450), and null when it is missing', () => {
    const { updatedAt: _dropped, ...older } = wireGroup;
    const [current, old] = parseMenuGroups({ data: [wireGroup, { ...older, id: 'g-2' }] });
    expect(current!.updatedAt).toBe('2026-11-01T00:00:00Z');
    expect(old!.updatedAt).toBeNull();
  });

  it('keeps when the group\'s last evaluation failed, and null when the API sends none (#13430)', () => {
    const failedAt = '2026-12-01T11:00:00Z';
    const [failed, older] = parseMenuGroups({ data: [
      { ...wireGroup, evaluation: { ...wireGroup.evaluation, failedAt } },
      wireGroup,
    ] });
    expect(failed!.evaluation).toEqual({ state: 'current', evaluatedAt: '2026-12-01T10:00:00Z', failedOrgs: 0, failedAt });
    expect(older!.evaluation!.failedAt).toBeNull();
  });

  it('keeps the site a group is limited to, and null for a group with no site', () => {
    const [sited, unsited] = parseMenuGroups({ data: [{ ...wireGroup, siteId: 'site-1' }, wireGroup] });
    expect(sited!.siteId).toBe('site-1');
    expect(unsited!.siteId).toBeNull();
  });

  it('reads a redacted partner group as a name with no rule, evaluation or creator', () => {
    const [group] = parseMenuGroups({
      data: [{ ...wireGroup, id: 'p-1', orgId: null, partnerId: 'partner-1', ownerScope: 'partner', description: null, filterConditions: null, evaluation: null, createdByMe: false }],
    });
    expect(group).toMatchObject({ id: 'p-1', ownerScope: 'partner', filterConditions: null, evaluation: null, createdByMe: false, redacted: true });
  });

  it('does not read a partner group with no rule as redacted while it carries an evaluation', () => {
    const [group] = parseMenuGroups({
      data: [{ ...wireGroup, id: 'p-2', orgId: null, partnerId: 'partner-1', ownerScope: 'partner', filterConditions: null, createdByMe: false }],
    });
    expect(group).toMatchObject({ id: 'p-2', ownerScope: 'partner', filterConditions: null, redacted: false });
    expect(group!.evaluation).not.toBeNull();
  });

  it('treats a missing createdByMe as false and drops rows with no id or name', () => {
    const { createdByMe: _dropped, ...older } = wireGroup;
    const groups = parseMenuGroups({ data: [older, { id: 'x' }, null, 'junk'] });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.createdByMe).toBe(false);
  });

  it('answers an empty list for a body with no data array', () => {
    expect(parseMenuGroups(null)).toEqual([]);
    expect(parseMenuGroups({ data: 'nope' })).toEqual([]);
  });
});

describe('parseLegacySavedFilters', () => {
  it('keeps only the saved filters the conversion has not converted', () => {
    const filters = parseLegacySavedFilters({
      data: [
        { id: 'f-1', name: 'Old', conditions: rule, converted: false },
        { id: 'f-2', name: 'Moved', conditions: rule, converted: true },
        { id: 'f-3', name: 'No conditions', converted: false },
      ],
    });
    expect(filters).toEqual([{ id: 'f-1', name: 'Old', conditions: rule }]);
  });
});

describe('group references', () => {
  it('builds a groupId equals condition and reads its id back', () => {
    const ref = groupReference('g-1');
    expect(ref).toEqual({ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-1' }] });
    expect(referencedGroupId(ref)).toBe('g-1');
  });

  it('is not a reference when the filter has any other condition', () => {
    expect(referencedGroupId(null)).toBeNull();
    expect(referencedGroupId(rule as never)).toBeNull();
    expect(referencedGroupId({
      operator: 'AND',
      conditions: [
        { field: 'groupId', operator: 'equals', value: 'g-1' },
        { field: 'osType', operator: 'equals', value: 'windows' },
      ],
    })).toBeNull();
  });
});
