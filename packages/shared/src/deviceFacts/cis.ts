import type { DeviceFactFamilyDefinition } from './types';

/** Sort keys of the family, joined into `DEVICE_LIST_PROJECTION_SORT_KEYS`. */
export const CIS_FACT_SORT_KEYS = [] as const;

/** CIS benchmarks: no fact yet. */
export const CIS_FACTS: DeviceFactFamilyDefinition = {
  family: 'cis',
  projection: 'cis',
  sortKeys: CIS_FACT_SORT_KEYS,
  groupUse: true,
  fields: [],
};
