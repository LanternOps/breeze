/**
 * The names under /devices/ that are pages of their own and no device:
 * `pages/devices/*.astro`, and the folder of the network assets, whose bare
 * address redirects to the list. The one list for Recent, for a switch of the
 * organization and for the organization switcher; `deviceStaticPages.test.ts`
 * compares it with the pages on disk.
 */
export const DEVICE_STATIC_PAGES: ReadonlySet<string> = new Set(['compare', 'groups', 'network', 'posture', 'time', 'unassigned']);

/** Whether the path is one device's page (`/devices/<id>`). */
export function isDeviceRecordPath(pathname: string): boolean {
  const name = pathname.match(/^\/devices\/([^/]+)\/?$/)?.[1];
  return name !== undefined && !DEVICE_STATIC_PAGES.has(name);
}
