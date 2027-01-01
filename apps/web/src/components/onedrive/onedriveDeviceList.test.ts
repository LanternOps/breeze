import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import { DEVICE_LIST_PROJECTION_SORT_KEYS } from '@breeze/shared';
import { onedriveColumns, onedriveFilterFields, onedriveQuickFilters, onedriveTilesRequest } from './onedriveDeviceList';

const t = ((key: string) => key) as unknown as TFunction<'common'>;

// What the API's `onedrive` projection takes (apps/api/src/services/deviceListQuery/projections/onedrive.ts,
// `filterFields`): every other key, type or operator is answered 400.
// "Is unknown" on a count is newer than some servers: it waits for their word (`newOperators`).
const COUNT = ['equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals'];
const SERVER_FIELDS: Record<string, { type: string; operators: string[] }> = {
  // The locked preset: the list hides it from its own filter bar.
  'onedrive.reported': { type: 'boolean', operators: ['equals', 'notEquals'] },
  'onedrive.signedIn': { type: 'boolean', operators: ['equals', 'notEquals'] },
  'onedrive.filesOnDemandOn': { type: 'boolean', operators: ['equals', 'notEquals'] },
  'onedrive.kfmProtected': { type: 'boolean', operators: ['equals', 'notEquals'] },
  'onedrive.kfmFolders': { type: 'number', operators: COUNT },
  'onedrive.kfmRedirected': { type: 'number', operators: COUNT },
  'onedrive.mountedCount': { type: 'number', operators: COUNT },
  'onedrive.entitledCount': { type: 'number', operators: COUNT },
  'onedrive.driftCount': { type: 'number', operators: COUNT },
  'onedrive.lastReportedAt': { type: 'datetime', operators: ['withinLast', 'notWithinLast', 'before', 'after', 'isNull', 'isNotNull'] },
};

describe('the OneDrive list asks only what the onedrive projection takes', () => {
  it('offers each projection filter field with its type and only the operators the server takes', () => {
    const offered = Object.fromEntries(onedriveFilterFields(t).map((f) => [f.key, { type: f.type, operators: f.operators }]));
    expect(offered).toEqual(SERVER_FIELDS);
  });

  it('every quick filter tests an offered field with an operator the server takes', () => {
    for (const quick of onedriveQuickFilters(t)) {
      const condition = quick.condition as { field: string; operator: string };
      expect(SERVER_FIELDS[condition.field]?.operators, quick.id).toContain(condition.operator);
    }
  });

  it('every sortable column sorts by a key the server lists', () => {
    const keys = onedriveColumns(t).map((c) => c.sortKey).filter((k): k is string => !!k && k.startsWith('onedrive.'));
    expect(keys).toHaveLength(7);
    for (const key of keys) expect(DEVICE_LIST_PROJECTION_SORT_KEYS as readonly string[]).toContain(key);
  });
});

describe('onedriveTilesRequest', () => {
  it('counts the list\'s query for the scope: total, then each tile under its quick filter', () => {
    const quick = new Map(onedriveQuickFilters(t).map((filter) => [filter.id, filter.condition]));
    const request = onedriveTilesRequest({ scope: 'org', orgId: 'org-a' }, t);
    expect(request.query).toEqual({
      scope: { orgIds: ['org-a'] },
      class: 'agent',
      page: 1,
      pageSize: 25,
      include: [{ name: 'onedrive', args: {} }],
      filter: { operator: 'AND', conditions: [{ field: 'onedrive.reported', operator: 'equals', value: true }] },
    });
    expect(request.counts).toEqual([
      { key: 'total' },
      { key: 'signedIn', filter: { operator: 'AND', conditions: [quick.get('signed-in')] } },
      { key: 'kfmProtected', filter: { operator: 'AND', conditions: [quick.get('kfm-protected')] } },
      { key: 'withDrift', filter: { operator: 'AND', conditions: [quick.get('has-drift')] } },
    ]);
    expect(onedriveTilesRequest({ scope: 'all' }, t).query.scope).toEqual({});
  });
});
