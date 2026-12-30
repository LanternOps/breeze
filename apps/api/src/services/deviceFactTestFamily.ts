/**
 * Device facts for the tests of the engine, the rules and the lists, before a
 * family has its own compilers (`deviceFacts/`): each fact compiled as its
 * projection compiles the same field for the pages today. Tests only.
 *
 * A test hands `DEVICE_LIST_PROJECTIONS` over once its modules are loaded, so
 * that the mocks of `deviceFacts` import nothing of the engine.
 */
import type { SQL } from 'drizzle-orm';
import { DEVICE_FACTS, deviceFactFamilyOf, type DeviceFactFamily } from '@breeze/shared';
import type { DeviceFactCompiler } from './deviceFacts/types';
import type { DeviceListProjection } from './deviceListQuery/projections';

type Projections = Readonly<Record<string, DeviceListProjection>>;

export interface DeviceFactTestRegistry {
  use(projections: Projections): void;
  deviceFactCompiler(key: string): (DeviceFactCompiler & { family: DeviceFactFamily }) | undefined;
  deviceFactRead(family: DeviceFactFamily): SQL | undefined;
}

export function deviceFactTestRegistry(): DeviceFactTestRegistry {
  let known: Projections = {};
  const reads = new Map<DeviceFactFamily, SQL>();
  const projectionOf = (family: DeviceFactFamily) => known[DEVICE_FACTS[family].projection];
  return {
    use: (projections) => { known = projections; },
    deviceFactCompiler(key) {
      const family = deviceFactFamilyOf(key);
      const field = family && projectionOf(family)?.filterFields?.[key];
      if (!field) return undefined;
      return { family, compile: (operator, value) => field.compile(operator, value, {}), ...(field.sharedRead ? { sharedRead: true } : {}) };
    },
    // One object per family, as `deviceFacts/index.ts` promises.
    deviceFactRead(family) {
      const read = reads.get(family) ?? projectionOf(family)?.filterRead?.({});
      if (read) reads.set(family, read);
      return read;
    },
  };
}
