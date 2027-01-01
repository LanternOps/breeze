import type { SortOrder } from './approvalGrouping';
import { parseHashGrammar } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';

/**
 * The address of Action approvals:
 *
 *   /approvals#[intent-<uuid>|approval-<uuid>|proposal-<uuid>][&org=<id>][&q=<text>][&sort=newest][&recent=1]
 *
 * The first part names one request. It is written by the web app, by stored
 * notifications and by the MCP server, mostly alone, so it is found wherever it
 * stands. The rest is how the list is shown and is written by this page.
 */
export type RequestKind = 'intent' | 'approval' | 'proposal';

const REQUEST = /^(intent|approval|proposal)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const parts = (hash: string): string[] => hash.replace(/^#/, '').split('&').filter((part) => part !== '');

/** Reader for `useHashState`: the id of the request of this kind that the address names. */
export const requestInAddress = (kind: RequestKind) => (hash: string): string | undefined => {
  for (const part of parts(hash)) {
    const match = REQUEST.exec(part);
    if (match && match[1]!.toLowerCase() === kind) return match[2]!;
  }
  return undefined;
};

/** Takes the named request out of the address, in place; the filter, the search and the order stay. */
export function dropRequestFromAddress(): void {
  const { pathname, search, hash } = window.location;
  const kept = parts(hash).filter((part) => !REQUEST.test(part)).join('&');
  replaceUrl(`${pathname}${search}${kept ? `#${kept}` : ''}`);
}

/** The usual order is not named. */
export const orderFromParam = (value: string): SortOrder => (value === 'newest' ? 'newest' : 'expiringSoonest');
export const orderToParam = (order: SortOrder): string => (order === 'newest' ? 'newest' : '');
/** For a request or an effect, never while rendering: there is no address on the server. */
export const orderInAddress = (): SortOrder => orderFromParam(parseHashGrammar(window.location.hash, []).params.sort?.[0] ?? '');

/** The choice "Unknown organization": '' is every organization. */
export const NO_ORGANIZATION = 'none';

/**
 * How many requests "Load more" had brought, kept in the history entry and not in
 * the address: Back and a reload show them again, a copied link starts at the top.
 */
const LOADED_MARK = 'approvalsLoaded';
export const loadedMark = (count: number): Record<string, unknown> => ({ [LOADED_MARK]: count });
export function loadedBefore(): number {
  const count = (window.history.state as Record<string, unknown> | null)?.[LOADED_MARK];
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0;
}
