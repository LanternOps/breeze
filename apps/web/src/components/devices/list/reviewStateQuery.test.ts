import { describe, expect, it } from 'vitest';
import type { DeviceListQuery } from '@breeze/shared';
import { groupReference } from '../deviceGroupMenuData';
import { reviewStateListQuery } from './reviewStateQuery';

const GROUP = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';

const base = (over: Partial<DeviceListQuery> = {}): DeviceListQuery => ({
  scope: { orgIds: ['o-1'], groupIds: [GROUP] },
  class: 'agent',
  page: 1,
  pageSize: 25,
  filter: groupReference(GROUP),
  ...over,
});

describe('reviewStateListQuery', () => {
  it('with a state it drops scope.groupIds and the group condition and adds admission.state equals the state', () => {
    const next = reviewStateListQuery(base(), GROUP, 'admitted', null);
    expect(next.scope).toEqual({ orgIds: ['o-1'] });
    expect(next.filter).toEqual({ operator: 'AND', conditions: [{ field: 'admission.state', operator: 'equals', value: 'admitted' }] });
    expect(next.include).toEqual([{ name: 'admission', args: { groupId: GROUP } }]);
  });

  it('keeps the other filter conditions', () => {
    const osWindows = { field: 'osType', operator: 'in' as const, value: ['windows'] };
    const next = reviewStateListQuery(
      base({ filter: { operator: 'AND', conditions: [...groupReference(GROUP).conditions, osWindows] } }),
      GROUP,
      'removal_proposed',
      null,
    );
    expect(next.filter).toEqual({
      operator: 'AND',
      conditions: [osWindows, { field: 'admission.state', operator: 'equals', value: 'removal_proposed' }],
    });
  });

  it('without a state it only adds the admission include', () => {
    const query = base({ include: [{ name: 'software', args: { name: 'x' } }] });
    const next = reviewStateListQuery(query, GROUP, null, ORG);
    expect(next).toEqual({ ...query, include: [{ name: 'software', args: { name: 'x' } }, { name: 'admission', args: { groupId: GROUP } }] });
    expect(query.include).toHaveLength(1);
  });

  it('shownOrg pins scope.orgIds', () => {
    const next = reviewStateListQuery(base({ scope: { groupIds: [GROUP] } }), GROUP, 'proposed', ORG);
    expect(next.scope).toEqual({ orgIds: [ORG] });
  });
});
