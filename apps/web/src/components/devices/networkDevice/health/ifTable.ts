import type { Collection } from '../types';
import type { ReadingFreshness } from './printerMib';

/** Empty instance rows mean not collected yet, not zero interfaces. */
export function portsUp(collection: Collection | null): (ReadingFreshness & { up: number; total: number }) | null {
  const entry = collection?.oids.find((oid) => oid.baseOid === '1.3.6.1.2.1.2.2.1.8');
  if (!entry?.instances.length) return null;
  return {
    up: entry.instances.filter((row) => row.value === '1').length,
    total: entry.instances.length,
    state: entry.state,
    observedAt: entry.observedAt,
  };
}
