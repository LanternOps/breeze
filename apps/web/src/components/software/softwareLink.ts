// Writes the address of the software inventory. Apart from `softwareDeviceList.tsx`,
// which holds the whole list of an application's devices, for the links that other pages have.
import { writeHashKeys } from '@/lib/hashParams';

/** The tabs of the software page, as its hash names them. */
export const SOFTWARE_TABS = ['inventory', 'policies'] as const;

/** The inventory on one site (no leading `#`). */
export function inventorySiteHash(siteId: string): string {
  return writeHashKeys('#inventory', { site: [siteId] }, SOFTWARE_TABS).replace(/^#/, '');
}
