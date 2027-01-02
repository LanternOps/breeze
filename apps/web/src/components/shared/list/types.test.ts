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
import type { SoftwareTitleKey } from '../../software/titles/types';
import type {
  ActionTargets,
  ListLoadError,
  ListPreferences,
  ListQueryState,
  ListSource,
  MatchingResolution,
  MatchingSkipReason,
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

  it('lets a page say plainly whether its static source is whole', () => {
    type Static = Extract<ListSource<DeviceSummary, never>, { kind: 'static' }>;
    expectTypeOf<Static['whole']>().toEqualTypeOf<boolean | undefined>();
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

  it('takes the skip reasons of a list that is not devices, and keeps the device ones by default', () => {
    type TitleResolution = MatchingResolution<SoftwareTitleKey, 'excluded' | 'alreadyApplied'>;
    expectTypeOf<TitleResolution['eligibleIds']>().toEqualTypeOf<SoftwareTitleKey[]>();
    expectTypeOf<TitleResolution['skipped']>()
      .toEqualTypeOf<Partial<Record<'excluded' | 'alreadyApplied', number>>>();
    expectTypeOf<MatchingResolution['skipped']>().toEqualTypeOf<Partial<Record<MatchingSkipReason, number>>>();
    const titles: TitleResolution = {
      eligibleIds: [{ name: 'Zoom', vendor: null }],
      eligibleCount: 1,
      maxTargets: 1000,
      overCap: false,
      blockReason: null,
      skipped: { alreadyApplied: 2 },
      deviceReportedFields: [],
    };
    const devices: MatchingResolution = {
      eligibleIds: ['d1'],
      eligibleCount: 1,
      maxTargets: 500,
      overCap: false,
      blockReason: null,
      skipped: { notAgent: 1 },
      deviceReportedFields: [],
    };
    expect(titles.skipped.alreadyApplied).toBe(2);
    expect(devices.skipped.notAgent).toBe(1);
  });
});
