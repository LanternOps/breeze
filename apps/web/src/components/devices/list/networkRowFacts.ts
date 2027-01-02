import type { WebPage } from '@breeze/shared';
import type { DeviceRow } from '../../../lib/deviceList/types';

/**
 * The web pages a network row is known to have. An empty list says both "the
 * scan found none" and "not looked yet", so it counts as not known: the button
 * then finds out on a press.
 */
export function knownWebPages(row: Pick<DeviceRow, 'webPages'>): readonly WebPage[] | undefined {
  return row.webPages?.length ? row.webPages : undefined;
}
