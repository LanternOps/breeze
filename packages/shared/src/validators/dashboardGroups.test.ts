import { describe, expect, it } from 'vitest';
import { MAX_LIST_COUNTS } from './deviceList';
import { MAX_DASHBOARD_GROUPS, dashboardGroupsPreferenceSchema } from './dashboardGroups';

const ids = (n: number) => Array.from({ length: n }, () => crypto.randomUUID());

describe('dashboardGroupsPreferenceSchema', () => {
  it('accepts { v: 1, groupIds: [] }', () => {
    expect(dashboardGroupsPreferenceSchema.safeParse({ v: 1, groupIds: [] }).success).toBe(true);
  });
  it('accepts 8 distinct ids', () => {
    expect(dashboardGroupsPreferenceSchema.safeParse({ v: 1, groupIds: ids(8) }).success).toBe(true);
  });
  it('rejects v 2', () => {
    expect(dashboardGroupsPreferenceSchema.safeParse({ v: 2, groupIds: [] }).success).toBe(false);
  });
  it('rejects 9 ids', () => {
    expect(dashboardGroupsPreferenceSchema.safeParse({ v: 1, groupIds: ids(9) }).success).toBe(false);
  });
  it('rejects a duplicate id', () => {
    const id = crypto.randomUUID();
    expect(dashboardGroupsPreferenceSchema.safeParse({ v: 1, groupIds: [id, id.toUpperCase()] }).success).toBe(false);
  });
  it('rejects a non-uuid', () => {
    expect(dashboardGroupsPreferenceSchema.safeParse({ v: 1, groupIds: ['nope'] }).success).toBe(false);
  });
  it('MAX_DASHBOARD_GROUPS equals MAX_LIST_COUNTS', () => {
    expect(MAX_DASHBOARD_GROUPS).toBe(MAX_LIST_COUNTS);
  });
});
