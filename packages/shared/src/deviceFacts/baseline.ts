import type { DeviceFactFamilyDefinition } from './types';

/** Sort keys of the family, joined into `DEVICE_LIST_PROJECTION_SORT_KEYS`. */
export const BASELINE_FACT_SORT_KEYS = [] as const;

/** Audit baselines: no fact yet. List fields only: no group may hold one. */
export const BASELINE_FACTS: DeviceFactFamilyDefinition = {
  family: 'baseline',
  projection: 'baseline',
  sortKeys: BASELINE_FACT_SORT_KEYS,
  groupUse: false,
  fields: [],
};
