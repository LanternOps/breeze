/**
 * The way back from the flow editor to a list that keeps its ticks (feature
 * #15666, wave #15675). The ticks wait in the entry of the run dialog's choice
 * (`flowPrefill.ts`, `listSelection`), and the address of the list names it with
 * `from=@<key>`, so the browser's Back finds both.
 */
import { flowPrefillKeyOf } from './flowPrefill';

/** The Devices list. */
export const DEVICES_LIST_PATH = '/devices';
/** The page of the software inventory, where the drawer of an application lists its devices; its two tabs have an address each. */
export const SOFTWARE_LIST_PATHS: readonly string[] = ['/software-inventory', '/software-policies'];
/** The lists that tick their rows again. */
const TICKING_PATHS: readonly string[] = [DEVICES_LIST_PATH, ...SOFTWARE_LIST_PATHS];

/**
 * The longest selection, as text, that goes into the entry. A browser keeps
 * about 5 million characters for a site, and the editor writes the whole entry
 * again with each change. 500 ticked devices take less than half of this.
 */
export const LIST_SELECTION_MAX_CHARS = 2_000_000;

const isKeyPart = (part: string) => flowPrefillKeyOf(part) !== null;

/** The address with `key` in its hash in place of an earlier one; null takes it out. Every other part stays as written. */
export function withReturnKey(address: string, key: string | null): string {
  const at = address.indexOf('#');
  const page = at === -1 ? address : address.slice(0, at);
  const parts = at === -1 ? [] : address.slice(at + 1).split('&').filter((part) => part !== '' && !isKeyPart(part));
  if (key) parts.push(`from=@${key}`);
  return parts.length > 0 ? `${page}#${parts.join('&')}` : page;
}

/** Where the editor's link back leads: to a list that ticks its rows with the key, so that it does as after Back. */
export function returnAddress(from: string, key: string): string {
  return TICKING_PATHS.includes(from.split(/[?#]/)[0]!.replace(/\/$/, '')) ? withReturnKey(from, key) : from;
}

/**
 * The selection to store with the choice, or undefined when it is too large.
 * Whether the browser has room for it is known only when the choice is stored:
 * `putFlowPrefill` leaves it out then.
 */
export function storableSelection(selection: unknown): unknown {
  if (selection === undefined || selection === null) return undefined;
  const { length } = JSON.stringify(selection);
  if (length <= LIST_SELECTION_MAX_CHARS) return selection;
  console.warn(`[listReturn] the selection has ${length} characters; the way back is without the ticks`);
  return undefined;
}
