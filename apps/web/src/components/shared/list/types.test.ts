import {
  DEVICE_LIST_PAGE_SIZES,
  LIST_PAGE_SIZES,
  type DeviceListPage,
  type DeviceListPageSize,
  type DeviceListQuery,
  type DeviceRowClass,
  type DeviceSummary,
  type ListPageSize,
} from '@breeze/shared';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type * as device from '../../../lib/deviceList/types';
import type {
  ActionTargets,
  ListLoadError,
  ListPreferences,
  ListQueryState,
  ListSource,
  MatchingResolution,
  ObjectAction,
  Page,
  RowFacts,
  Selection,
} from './types';

// The `expectTypeOf` lines are enforced by `astro check`, not by the vitest run.
describe('list contract types', () => {
  it('offers the same page sizes to device queries and saved preferences', () => {
    expect(DEVICE_LIST_PAGE_SIZES).toEqual(LIST_PAGE_SIZES);
    expectTypeOf<DeviceListPageSize>().toEqualTypeOf<ListPageSize>();
    expectTypeOf<ListPreferences['pageSize']>().toEqualTypeOf<ListPageSize>();
  });

  it('names the device types after the shared contract', () => {
    expectTypeOf<device.DeviceRow>().toEqualTypeOf<DeviceSummary>();
    expectTypeOf<device.DeviceSummary>().toEqualTypeOf<DeviceSummary>();
    expectTypeOf<device.DeviceListQuery>().toEqualTypeOf<DeviceListQuery>();
    expectTypeOf<device.DeviceListPage>().toEqualTypeOf<DeviceListPage>();
  });

  it('carries the captured query through selection, targets and source', () => {
    type Matching<T> = Extract<T, { mode: 'matching' }>;
    expectTypeOf<Matching<Selection<DeviceListQuery>>['query']>().toEqualTypeOf<DeviceListQuery>();
    expectTypeOf<Matching<ActionTargets<DeviceListQuery>>['query']>().toEqualTypeOf<DeviceListQuery>();
    expectTypeOf<Parameters<ObjectAction<DeviceSummary, DeviceListQuery>['run']>[0]>()
      .toEqualTypeOf<ActionTargets<DeviceListQuery>>();
    type Server = Extract<ListSource<DeviceSummary, DeviceListQuery>, { kind: 'server' }>;
    expectTypeOf<ReturnType<Server['load']>>().toEqualTypeOf<Promise<Page<DeviceSummary>>>();
  });

  it('gives the core a say in what a preset sends and gates on', () => {
    expectTypeOf<ListQueryState['includeTotal']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<ListQueryState['groupIds']>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<ListQueryState['columns']>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<NonNullable<ObjectAction<DeviceSummary, DeviceListQuery>['appliesToFacts']>>()
      .parameters.toEqualTypeOf<[RowFacts]>();
    expectTypeOf<ListLoadError['kind']>()
      .toEqualTypeOf<'forbidden' | 'timeout' | 'invalid' | 'network'>();
  });

  it('accepts the device values the shared contract produces', () => {
    expectTypeOf<RowFacts['class']>().toEqualTypeOf<DeviceRowClass>();
    expectTypeOf<DeviceSummary['siteId']>().toEqualTypeOf<RowFacts['siteId']>();
    expectTypeOf<NonNullable<DeviceListPage['classCounts']>>()
      .toExtend<NonNullable<Page<DeviceSummary>['classCounts']>>();
    expectTypeOf<MatchingResolution['eligibleIds']>().toEqualTypeOf<string[]>();
    expectTypeOf<MatchingResolution<number>['eligibleIds']>().toEqualTypeOf<number[]>();
  });
});
