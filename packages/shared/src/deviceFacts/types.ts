/**
 * Device facts: what a device reports about itself that every device list can
 * show, sort and filter by, and a device group's rule can hold. One definition
 * per fact, read by the API's field catalog, the assistant and the web.
 */
import type { FilterOperator } from '../types/filters';

export const DEVICE_FACT_FAMILIES = ['security', 'onedrive', 'time', 'baseline', 'cis'] as const;
export type DeviceFactFamily = (typeof DEVICE_FACT_FAMILIES)[number];

export interface DeviceFactField {
  /** `<projection>.<value>`. Stored rules, links and saved columns name it: it never changes. */
  key: string;
  /** English, for API messages and the assistant's rule text; the web has its own translated words. */
  label: string;
  type: 'boolean' | 'enum' | 'number' | 'string' | 'datetime';
  /** On a list. */
  operators: readonly FilterOperator[];
  /** In a group's rule; absent: the same as on a list. */
  groupOperators?: readonly FilterOperator[];
  /** Every value the fact can have; enum only. */
  values?: readonly string[];
  /** Absent: not sortable. */
  sortKey?: string;
  /** Has a value on a device that sent no report. */
  alwaysKnown?: boolean;
  /** Servers before the release that brought the facts refuse these. */
  newOperators?: readonly FilterOperator[];
}

export interface DeviceFactFamilyDefinition {
  family: DeviceFactFamily;
  /** The `include` name of `POST /devices/query` that holds the family's values. */
  projection: string;
  fields: readonly DeviceFactField[];
  /** Every registered sort key that needs the projection, also one that is no fact of its own. */
  sortKeys: readonly string[];
  /** False: list fields only, in every release. */
  groupUse: boolean;
  /** Needed beside `devices:read`. */
  permission?: { resource: string; action: string };
}

/** 200 of `GET /devices/query/fields`: what the caller may use on this server. */
export interface DeviceFactsAnswer {
  families: Partial<Record<DeviceFactFamily, { list: boolean; group: boolean }>>;
  /** Fields that the list's search text may also look in. */
  searchAlso: string[];
  limits: { projections: number; exportProjectionColumns: number; classAllSort: boolean };
}
