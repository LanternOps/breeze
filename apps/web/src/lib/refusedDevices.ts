import { i18n } from '@/lib/i18n';
import { namesThatFit, shortenNames, withStillSelected as withStillSelectedRows, type StillSelectedWords } from '../components/shared/list/refusedRows';

const more = (names: string, rest: number) => i18n.t('devices:bulkGroupMembership.andMore', { names, n: rest });

const DEVICES: StillSelectedWords = {
  all: (count) => i18n.t('devices:devicesPage.toasts.refusedStillSelected', { count }),
  some: (count, failed) => i18n.t('devices:devicesPage.toasts.someRefusedStillSelected', { count, failed }),
};

/** "A, B, C and 4 more": a message about many devices stays one that can be read. */
export function shortenDeviceNames(names: readonly string[], most?: number): string {
  return shortenNames(names, { most, more });
}

export interface RefusalGroup {
  /** The devices that one reason holds for. */
  names: readonly string[];
  /** The shortened names with the reason: "A, B and 4 more (removed)". */
  sentence(devices: string): string;
}

/** Which devices of an action on several were refused, and why: the names of each reason once. */
export function namedRefusals(groups: readonly RefusalGroup[]): string {
  const most = namesThatFit(groups.map(({ names }) => names));
  return groups.map(({ names, sentence }) => sentence(shortenDeviceNames(names, most))).join('; ');
}

/**
 * A message about refused devices, with what became of their ticks. Unchanged
 * when none of them is ticked any more.
 */
export function withStillSelected(message: string, kept: number, failed: number): string {
  return withStillSelectedRows(message, kept, failed, DEVICES);
}
