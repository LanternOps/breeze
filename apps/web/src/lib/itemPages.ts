import { NOT_RECORDS, RECORD_ROOTS } from '../components/shared/record/recordRoots';

/**
 * The pages with an address of their own where the page of an item could stand
 * (`/tickets/new` beside `/tickets/<id>`). `itemPages.test.ts` compares them
 * with the pages on disk.
 */
export const PAGES_BESIDE_ITEMS: ReadonlySet<string> = new Set([
  '/alerts/channels',
  '/alerts/correlations',
  '/alerts/delivery',
  '/alerts/monitors',
  '/alerts/monitors/new',
  '/alerts/routing-rules',
  '/alerts/rules',
  '/configuration-policies/defaults',
  '/configuration-policies/new',
  '/devices/compare',
  '/devices/groups',
  '/devices/posture',
  '/devices/time',
  '/devices/unassigned',
  '/flows/new',
  '/jobs/new',
  '/scripts/new',
  '/tickets/import',
  '/tickets/new',
]);

/** A record, the form of one object, or a list of what belongs to one: each says the name of it once it is read. */
const ITEM_ROUTES = [
  ...RECORD_ROOTS.map(({ route }) => route),
  ...Object.entries(NOT_RECORDS).flatMap(([route, why]) => (why === 'editor' || why === 'list' ? [route] : [])),
].map((route) => new RegExp(`^/${route.replaceAll(/\[[^\]]+\]/g, '[^/]+')}$`));

/** Whether the address is the page of one item, which has the item's name once it is read. */
export function isItemPagePath(path: string): boolean {
  const pathname = path.split(/[?#]/)[0]!.replace(/(.)\/$/, '$1');
  return !PAGES_BESIDE_ITEMS.has(pathname) && ITEM_ROUTES.some((route) => route.test(pathname));
}
