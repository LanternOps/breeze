import type { DeviceFactFamilyDefinition } from './types';

/** Sort keys of the family, joined into `DEVICE_LIST_PROJECTION_SORT_KEYS`. */
export const TIME_FACT_SORT_KEYS = [] as const;

/** Device time: no fact yet. */
export const TIME_FACTS: DeviceFactFamilyDefinition = {
  family: 'time',
  projection: 'time',
  sortKeys: TIME_FACT_SORT_KEYS,
  groupUse: true,
  fields: [],
};
