/**
 * A list as it was last shown in this tab, so that Cancel, Back and the
 * breadcrumb of one of its records lead to the filter, order and page the
 * person came from. The organization is kept with it: what was asked of one
 * says nothing in another. It belongs to the signed-in person, and a sign-out,
 * which does not unload the tab, clears it.
 */
import { useEffect, useRef, useState } from 'react';
import { useAuthStore } from '../stores/auth';
import { registerLogoutHook } from '../stores/logoutHooks';
import { useOrgStore } from '../stores/orgStore';
import { URL_CHANGE_EVENT } from './replaceUrl';

const LISTS = { scripts: '/scripts', jobs: '/jobs' } as const;
export type ListName = keyof typeof LISTS;

const keyOf = (name: ListName) => `breeze.list.${name}`;

function forgetLists(): void {
  for (const name of Object.keys(LISTS) as ListName[]) {
    try {
      window.sessionStorage.removeItem(keyOf(name));
    } catch {
      // Storage disabled: nothing was kept.
    }
  }
}
registerLogoutHook(forgetLists);

function remember(name: ListName, orgId: string | null, hash: string): void {
  try {
    const userId = useAuthStore.getState().user?.id;
    if (!userId) return;
    window.sessionStorage.setItem(keyOf(name), JSON.stringify({ userId, orgId, hash: hash.replace(/^#/, '') }));
  } catch {
    // Without storage the way back is the plain list.
  }
}

/** Where the list is as it was; the plain list when this person was shown none for this organization. Not for a render: see `useListAddress`. */
export function listAddress(name: ListName): string {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(keyOf(name)) ?? 'null') as { userId?: unknown; orgId?: unknown; hash?: unknown } | null;
    const userId = useAuthStore.getState().user?.id;
    if (stored && userId && stored.userId === userId && stored.orgId === useOrgStore.getState().currentOrgId
      && typeof stored.hash === 'string' && stored.hash) return `${LISTS[name]}#${stored.hash}`;
  } catch {
    // Unreadable: the plain list.
  }
  return LISTS[name];
}

/** For a link: the plain list while the server renders and until the page is there. */
export function useListAddress(name: ListName): string {
  const [address, setAddress] = useState<string>(LISTS[name]);
  const orgId = useOrgStore((s) => s.currentOrgId);
  const userId = useAuthStore((s) => s.user?.id);
  useEffect(() => setAddress(listAddress(name)), [name, orgId, userId]);
  return address;
}

/**
 * For the page of the list: remembers its address, now and at every change.
 * `listPart` leaves out what is no part of the list, such as an opened record.
 */
export function useRememberedList(name: ListName, listPart: (hash: string) => string, orgId: string | null): void {
  const part = useRef(listPart);
  part.current = listPart;
  useEffect(() => {
    const note = () => {
      // The address of the next page can be there before this one is gone.
      if (window.location.pathname.replace(/\/$/, '') !== LISTS[name]) return;
      remember(name, orgId, part.current(window.location.hash));
    };
    note();
    window.addEventListener('hashchange', note);
    window.addEventListener('popstate', note);
    window.addEventListener(URL_CHANGE_EVENT, note);
    return () => {
      window.removeEventListener('hashchange', note);
      window.removeEventListener('popstate', note);
      window.removeEventListener(URL_CHANGE_EVENT, note);
    };
  }, [name, orgId]);
}
