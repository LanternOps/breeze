/**
 * The rendered shape of the per-key preference writes. What the statements do
 * against Postgres is pinned by the integration suites
 * (`userListPreferences.integration.test.ts`,
 * `userDashboardGroups.integration.test.ts`).
 */
import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { MAX_DASHBOARD_GROUPS } from '@breeze/shared';
import { dashboardGroupsWithinCap, preferencesWithDashboardGroups } from './userPreferencesSql';

const render = (value: SQL) => new PgDialect().sqlToQuery(value);
const A = '6f1c1d36-3a4b-4c55-9a51-111111111111';
const B = '6f1c1d36-3a4b-4c55-9a51-222222222222';

describe('preferencesWithDashboardGroups', () => {
  it('keeps the stored order: the stored ids are ordered by their position, the added id last', () => {
    const { sql } = render(preferencesWithDashboardGroups({ add: A, remove: [] }));
    expect(sql).toContain('WITH ORDINALITY');
    expect(sql).toMatch(/jsonb_agg\(.*ORDER BY/s);
  });

  it('skips an id already present: ids are grouped, so a re-add keeps its first position', () => {
    const { sql, params } = render(preferencesWithDashboardGroups({ add: A.toUpperCase(), remove: [] }));
    expect(sql).toMatch(/GROUP BY/);
    expect(sql).toMatch(/min\(/);
    expect(params).toContain(A);
  });

  it('removes the remove ids, lower-cased', () => {
    const { sql, params } = render(preferencesWithDashboardGroups({ remove: [B.toUpperCase()] }));
    expect(params).toContain(JSON.stringify([B]));
    expect(sql).toContain('jsonb_array_elements_text');
    expect(params).not.toContain(A);
  });

  it('writes the key as { v: 1, groupIds }', () => {
    const { sql } = render(preferencesWithDashboardGroups({ remove: [] }));
    expect(sql).toContain("'dashboardGroups'");
    expect(sql).toMatch(/'v', 1/);
    expect(sql).toContain("'groupIds'");
  });
});

describe('dashboardGroupsWithinCap', () => {
  it('bounds the stored array length by MAX_DASHBOARD_GROUPS', () => {
    const { sql, params } = render(dashboardGroupsWithinCap(preferencesWithDashboardGroups({ add: A, remove: [] })));
    expect(sql).toContain('jsonb_array_length');
    expect(params).toContain(MAX_DASHBOARD_GROUPS);
  });
});
