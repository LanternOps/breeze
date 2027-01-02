/**
 * The one meaning of each device fact in SQL: rows, tile counts, export, "all
 * matching" and group rules compile a fact with the function found here, and a
 * family's projection takes its filter fields from the same file.
 */
import type { SQL } from 'drizzle-orm';
import { deviceFactFamilyOf, type DeviceFactFamily } from '@breeze/shared';
import { baselineFacts } from './baseline';
import { cisFacts } from './cis';
import { onedriveFacts } from './onedrive';
import { securityFacts } from './security';
import { timeFacts } from './time';
import type { DeviceFactCompiler, DeviceFactFamilyApi } from './types';

export type { DeviceFactCompiler, DeviceFactFamilyApi } from './types';

const FAMILIES: Readonly<Record<DeviceFactFamily, DeviceFactFamilyApi>> = {
  security: securityFacts,
  onedrive: onedriveFacts,
  time: timeFacts,
  baseline: baselineFacts,
  cis: cisFacts,
};

export function deviceFactCompiler(key: string): (DeviceFactCompiler & { family: DeviceFactFamily }) | undefined {
  const family = deviceFactFamilyOf(key);
  const compiler = family && FAMILIES[family].compilers[key];
  return compiler ? { ...compiler, family } : undefined;
}

const reads = new Map<DeviceFactFamily, SQL>();

/**
 * The read that a family's `sharedRead` facts test. Always the same object per
 * family, built on first use: the tile counts and the list remove a read named
 * twice by identity, and a projection's own `filterReads` holds this object too.
 */
export function deviceFactRead(family: DeviceFactFamily): SQL | undefined {
  const built = reads.get(family) ?? FAMILIES[family].read?.();
  if (built) reads.set(family, built);
  return built;
}
