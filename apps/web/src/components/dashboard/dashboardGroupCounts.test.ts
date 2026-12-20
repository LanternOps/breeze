import { describe, expect, it } from 'vitest';
import type { DeviceListQuery } from '@breeze/shared';
import { parseListHash, type ListHashState } from '../shared/list/useListHashState';
import { toDeviceListQuery, type DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { deviceGroupDevicesHref } from '../devices/list/devicesHref';
import { dashboardGroupCountsRequest } from './dashboardGroupCounts';

const ids = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
];

const contexts: Array<[string, DeviceListContext]> = [
  ['one organization', { scope: 'org', orgId: '99999999-9999-4999-8999-999999999999' }],
  ['all organizations', { scope: 'all' }],
];

/** The query the Devices list sends for the state a group's link opens, as `ObjectList` builds it. */
function listQueryForLink(href: string, context: DeviceListContext): DeviceListQuery {
  const parsed: ListHashState = parseListHash(href.slice(href.indexOf('#')));
  return toDeviceListQuery(
    {
      filter: parsed.filter,
      search: parsed.search,
      sort: parsed.sort,
      page: parsed.page,
      pageSize: parsed.pageSize ?? 50,
      cls: parsed.cls ?? undefined,
      groupIds: parsed.groupIds.length > 0 ? parsed.groupIds : undefined,
    },
    context,
  );
}

const withoutPage = ({ page: _page, pageSize: _pageSize, ...rest }: DeviceListQuery) => rest;

describe('dashboardGroupCountsRequest', () => {
  for (const [name, context] of contexts) {
    it(`each count equals the list query its link opens (${name})`, () => {
      const request = dashboardGroupCountsRequest(context, ids);
      expect(request.counts).toHaveLength(ids.length);
      request.counts.forEach((count, i) => {
        const counted = { ...request.query, filter: count.filter };
        expect(withoutPage(counted)).toEqual(withoutPage(listQueryForLink(deviceGroupDevicesHref(ids[i]), context)));
      });
    });
  }

  it('keys the counts g0..g7 in the order given', () => {
    const eight = Array.from({ length: 8 }, (_, i) => `${i}0000000-0000-4000-8000-000000000000`);
    expect(dashboardGroupCountsRequest({ scope: 'all' }, eight).counts.map((c) => c.key)).toEqual([
      'g0', 'g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7',
    ]);
  });

  it('the shared query names no group and no filter', () => {
    const { query } = dashboardGroupCountsRequest({ scope: 'all' }, ids);
    expect(query.filter).toBeUndefined();
    expect(query.scope.groupIds).toBeUndefined();
    expect(query.class).toBe('agent');
  });

  it('refuses more than one request takes', () => {
    const nine = Array.from({ length: 9 }, (_, i) => `${i}0000000-0000-4000-8000-000000000000`);
    expect(() => dashboardGroupCountsRequest({ scope: 'all' }, nine)).toThrow();
  });
});
