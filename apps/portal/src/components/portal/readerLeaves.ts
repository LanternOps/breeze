import { replaceLocation } from '@/lib/replaceLocation';
import { isPortalPageDisabled } from '@/lib/visibilityGate';

/**
 * True when a request made from an open page was refused for a reason that ends
 * the page, so the caller shows no failure and stays as it is:
 *  - the session ended: apiRequest is already on its way to the sign-in page;
 *  - the page was switched off meanwhile: the server, asked for the page again,
 *    sends the reader where it sends everybody (lib/visibilityGate.ts).
 */
export function readerLeaves(response: { statusCode?: number; code?: string }): boolean {
  if (response.statusCode === 401) return true;
  if (!isPortalPageDisabled(response)) return false;
  replaceLocation(window.location.pathname + window.location.search);
  return true;
}
