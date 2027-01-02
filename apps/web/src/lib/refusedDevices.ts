import { i18n } from '@/lib/i18n';

/** Names said for one reason; the rest is a number. */
const NAMES_SHOWN = 3;
/** Names of all reasons together, in characters: with more, the message is higher than a phone. */
const NAMES_ROOM = 240;

/** "A, B, C and 4 more": a message about many devices stays one that can be read. */
export function shortenDeviceNames(names: readonly string[], most = NAMES_SHOWN): string {
  const shown = names.slice(0, most).join(', ');
  const rest = names.length - most;
  return rest > 0 ? i18n.t('devices:bulkGroupMembership.andMore', { names: shown, n: rest }) : shown;
}

export interface RefusalGroup {
  /** The devices that one reason holds for. */
  names: readonly string[];
  /** The shortened names with the reason: "A, B and 4 more (removed)". */
  sentence(devices: string): string;
}

/**
 * Which devices of an action on several were refused, and why: the names of each reason once.
 * Long names (each with its customer) under several reasons: fewer of each, never none.
 */
export function namedRefusals(groups: readonly RefusalGroup[]): string {
  const length = (most: number) => groups.reduce((sum, { names }) => sum + names.slice(0, most).join(', ').length, 0);
  let most = NAMES_SHOWN;
  while (most > 1 && length(most) > NAMES_ROOM) most -= 1;
  return groups.map(({ names, sentence }) => sentence(shortenDeviceNames(names, most))).join('; ');
}

/**
 * A message about refused devices, with what became of their ticks. Unchanged
 * when none of them is ticked any more.
 */
export function withStillSelected(message: string, kept: number, failed: number): string {
  if (kept === 0) return message;
  const sentence = kept === failed
    ? i18n.t('devices:devicesPage.toasts.refusedStillSelected', { count: failed })
    : i18n.t('devices:devicesPage.toasts.someRefusedStillSelected', { count: kept, failed });
  return `${message.replace(/\.?$/, '.')} ${sentence}`;
}
