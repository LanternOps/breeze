import { BASELINE_FACTS } from './baseline';
import { CIS_FACTS } from './cis';
import { ONEDRIVE_FACTS } from './onedrive';
import { SECURITY_FACTS } from './security';
import { TIME_FACTS } from './time';
import { DEVICE_FACT_FAMILIES, type DeviceFactFamily, type DeviceFactFamilyDefinition, type DeviceFactField } from './types';

export * from './types';

export const DEVICE_FACTS: Record<DeviceFactFamily, DeviceFactFamilyDefinition> = {
  security: SECURITY_FACTS,
  onedrive: ONEDRIVE_FACTS,
  time: TIME_FACTS,
  baseline: BASELINE_FACTS,
  cis: CIS_FACTS,
};

const BY_KEY: ReadonlyMap<string, { field: DeviceFactField; family: DeviceFactFamily }> = new Map(
  DEVICE_FACT_FAMILIES.flatMap((family) => DEVICE_FACTS[family].fields.map((field) => [field.key, { field, family }] as const)),
);

/** Every fact's key, by family. */
export const DEVICE_FACT_KEYS: readonly string[] = [...BY_KEY.keys()];

/** The fact with this key; undefined for any other field, a projection's page field included. */
export function deviceFactField(key: string): DeviceFactField | undefined {
  return BY_KEY.get(key)?.field;
}

export function deviceFactFamilyOf(key: string): DeviceFactFamily | undefined {
  return BY_KEY.get(key)?.family;
}

const FAMILY_BY_SORT_KEY: ReadonlyMap<string, DeviceFactFamily> = new Map(
  DEVICE_FACT_FAMILIES.flatMap((family) => DEVICE_FACTS[family].sortKeys.map((key) => [key, family] as const)),
);

/** The family whose projection a sort key needs; undefined for a key of no family. */
export function deviceFactFamilyOfSort(key: string): DeviceFactFamily | undefined {
  return FAMILY_BY_SORT_KEY.get(key);
}
