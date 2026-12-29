/**
 * The way back from the flow editor to a list that keeps its ticks (feature
 * #15666, wave #15675). The ticks wait in the entry of the run dialog's choice
 * (`flowPrefill.ts`, `listSelection`), and the address of the list names it with
 * `from=@<key>`, so the browser's Back finds both.
 */
import { dropFlowPrefill, flowPrefillKeyOf, putFlowPrefill } from './flowPrefill';

/** The one list that ticks its rows again. */
export const DEVICES_LIST_PATH = '/devices';

/**
 * The longest selection, as text, that goes into the entry. A browser keeps
 * about 5 million characters for a site, and the editor writes the whole entry
 * again with each change. 500 ticked devices take less than half of this.
 */
export const LIST_SELECTION_MAX_CHARS = 2_000_000;
/** For the rest of the entry: the choice itself and what the editor adds. */
const ENTRY_ROOM = ' '.repeat(200_000);

const isKeyPart = (part: string) => flowPrefillKeyOf(part) !== null;

/** The address with `key` in its hash in place of an earlier one; null takes it out. Every other part stays as written. */
export function withReturnKey(address: string, key: string | null): string {
  const at = address.indexOf('#');
  const page = at === -1 ? address : address.slice(0, at);
  const parts = at === -1 ? [] : address.slice(at + 1).split('&').filter((part) => part !== '' && !isKeyPart(part));
  if (key) parts.push(`from=@${key}`);
  return parts.length > 0 ? `${page}#${parts.join('&')}` : page;
}

/** Where the editor's link back leads: to the Devices list with the key, so that it ticks its rows as after Back. */
export function returnAddress(from: string, key: string): string {
  return from.split(/[?#]/)[0] === DEVICES_LIST_PATH ? withReturnKey(from, key) : from;
}

/**
 * The selection when an entry can take it, else undefined: the editor then opens
 * all the same, and only the ticks are lost. Tried with an entry of its own
 * before the choice is stored, because a choice with a selection that does not
 * fit is refused whole. As there, older entries of this person make room.
 */
export function storableSelection(selection: unknown, userId: string): unknown {
  if (selection === undefined || selection === null) return undefined;
  try {
    const { length } = JSON.stringify(selection);
    if (length > LIST_SELECTION_MAX_CHARS) throw new RangeError(`The selection has ${length} characters.`);
    dropFlowPrefill(putFlowPrefill({
      owner: { scope: 'partner' },
      script: { id: 'trial', name: ENTRY_ROOM },
      target: { type: 'devices', items: [] },
      flowName: '',
      from: DEVICES_LIST_PATH,
    }, { userId, listSelection: selection }));
    return selection;
  } catch (err) {
    console.warn('[listReturn] the ticks do not fit into the storage; the way back is without them', err);
    return undefined;
  }
}
