import { useMemo } from 'react';
import { LIST_PAGE_SIZES } from '@breeze/shared';
import { parseHashGrammar } from '@/lib/hashParams';
import { useHashParams } from '@/lib/useHashParams';
import { FIRST_ITEMS_VIEW, type ItemsView, type ItemsViewStore } from './useC2cItems';

// The address of the page: #<tab>&items.q=…&items.type=…&items.user=…&items.page=…&items.size=…&config=<id>.
// The other lists keep their own keys (`connections.sort`, …) beside these (`ObjectList`).

export const C2C_TABS = ['connections', 'configs', 'jobs', 'items'] as const;
export type C2CTab = (typeof C2C_TABS)[number];

const isTab = (tab: string | null): tab is C2CTab => (C2C_TABS as readonly (string | null)[]).includes(tab);

/** The tab that a hash opens. */
export function tabOf(hash: string): C2CTab {
  const { tab } = parseHashGrammar(hash, C2C_TABS);
  return isTab(tab) ? tab : 'connections';
}

/** What the page shows for a hash: the tab, and on Configs the open configuration. Another one drops an open form. */
export function viewOf(hash: string): string {
  const tab = tabOf(hash);
  return viewKey(tab, parseHashGrammar(hash, C2C_TABS).params.config?.[0]);
}
export const viewKey = (tab: C2CTab, configId: string | undefined): string => (tab === 'configs' && configId ? `${tab} ${configId}` : tab);

/** The hash with another tab in front; what the tabs keep in it stays. */
export function hashWithTab(hash: string, tab: C2CTab): string {
  const kept = hash.replace(/^#/, '').split('&').filter((part) => part.includes('='));
  return ['#' + tab, ...kept].join('&');
}

/** What means the same in another organization: the tab. Filters, pages and records do not. */
export function hashAcrossOrgSwitch(hash: string): string {
  return parseHashGrammar(hash, C2C_TABS).tab ?? '';
}

/** What the Items tab shows, kept in the address. */
export function useItemsViewInAddress(): ItemsViewStore {
  const [params, write] = useHashParams(C2C_TABS);
  const view = useMemo<ItemsView | null>(() => {
    if (params === null) return null;
    const page = Number(params['items.page']?.[0]);
    const size = Number(params['items.size']?.[0]);
    return {
      search: params['items.q']?.join(',') ?? '',
      // Also one that the page does not know: without it the list would show everything under that address.
      itemType: params['items.type']?.join(',') ?? '',
      userEmail: params['items.user']?.join(',') ?? '',
      page: Number.isSafeInteger(page) && page > 0 ? page : 1,
      pageSize: LIST_PAGE_SIZES.find((entry) => entry === size) ?? FIRST_ITEMS_VIEW.pageSize,
    };
  }, [params]);
  // Only what changes is written, over the address as it is now.
  const change = ({ search, itemType, userEmail, page, pageSize }: Partial<ItemsView>) =>
    write({
      ...(search !== undefined && { 'items.q': search }),
      ...(itemType !== undefined && { 'items.type': itemType }),
      ...(userEmail !== undefined && { 'items.user': userEmail }),
      ...(page !== undefined && { 'items.page': page > 1 ? String(page) : null }),
      ...(pageSize !== undefined && { 'items.size': pageSize === FIRST_ITEMS_VIEW.pageSize ? null : String(pageSize) }),
    });
  return [view, change];
}
