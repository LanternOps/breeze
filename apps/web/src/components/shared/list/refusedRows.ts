/**
 * What an action on several ticked rows says of the rows that were refused, and
 * what becomes of their ticks: the same for every list. Devices put their own
 * words in (`lib/refusedDevices.ts`).
 */
import { i18n } from '../../../lib/i18n';
import { formatNumber } from '../../../lib/i18n/format';

/** Names said for one reason; the rest is a number. */
const NAMES_SHOWN = 3;
/** Names of all reasons together, in characters: with more, the message is higher than a phone. */
const NAMES_ROOM = 240;

const andMore = (names: string, rest: number) => i18n.t('common:list.bulkResult.namesMore', { names, more: formatNumber(rest) });

/** "A, B, C and 4 more": a message about many rows stays one that can be read. `total` counts the rows without a known name too. */
export function shortenNames(names: readonly string[], { most = NAMES_SHOWN, total = names.length, more = andMore } = {}): string {
  const shown = names.slice(0, most);
  const rest = total - shown.length;
  return rest > 0 ? more(shown.join(', '), rest) : shown.join(', ');
}

/** How many names each reason gets. Long ones (each with its customer) under several reasons: fewer of each, never none. */
export function namesThatFit(groups: ReadonlyArray<readonly string[]>): number {
  const length = (most: number) => groups.reduce((sum, names) => sum + names.slice(0, most).join(', ').length, 0);
  let most = NAMES_SHOWN;
  while (most > 1 && length(most) > NAMES_ROOM) most -= 1;
  return most;
}

/** One line for each reason, with the names of its rows in brackets where they are known: "2 failed (A, B)". */
export function namedLines(groups: ReadonlyArray<{ line: string; names: readonly string[]; total: number }>): string[] {
  const most = namesThatFit(groups.map(({ names }) => names));
  return groups.map(({ line, names, total }) => (names.length > 0 ? `${line} (${shortenNames(names, { most, total })})` : line));
}

/** The row's name, with its customer where the list shows several. */
export const nameWithOrg = (name: string, orgName: string | null | undefined): string => (orgName ? `${name} (${orgName})` : name);

/** The words of `stillSelected`: of all the refused rows, and of some of them. */
export interface StillSelectedWords {
  all(count: number): string;
  some(count: number, refused: number): string;
}
const ROWS: StillSelectedWords = {
  all: (count) => i18n.t('common:list.bulkResult.stillSelected', { count }),
  some: (count, refused) => i18n.t('common:list.bulkResult.someStillSelected', { count, failed: refused }),
};

/** How many of the refused rows are still ticked, or null when none is. */
export function stillSelected(kept: number, refused: number, words: StillSelectedWords = ROWS): string | null {
  if (kept === 0) return null;
  return kept === refused ? words.all(refused) : words.some(kept, refused);
}

/** A message about refused rows, with `stillSelected` after it. */
export function withStillSelected(message: string, kept: number, refused: number, words?: StillSelectedWords): string {
  const said = stillSelected(kept, refused, words);
  return said === null ? message : `${message.replace(/\.?$/, '.')} ${said}`;
}

export interface RefusedRow<Id = string> {
  id: Id;
  /** The server's reason, in the words of the page. */
  reason?: string;
  /** No second try changes it (the row is gone, no right for it): named, and its tick goes. */
  final?: boolean;
}

/** The refused rows by name and reason ("A, B, C and 1 more (reason)"), and the ids by what becomes of their tick. */
export function refusedRows<Id>(
  refused: ReadonlyArray<RefusedRow<Id>>,
  nameOf: (id: Id) => string | null | undefined,
): { text: string; stay: Id[]; leave: Id[] } {
  const groups = new Map<string, { names: string[]; total: number }>();
  for (const { id, reason = '' } of refused) {
    const group = groups.get(reason) ?? { names: [], total: 0 };
    const name = nameOf(id);
    if (name) group.names.push(name);
    group.total += 1;
    groups.set(reason, group);
  }
  const most = namesThatFit([...groups.values()].map(({ names }) => names));
  const text = [...groups].map(([reason, { names, total }]) => {
    const which = names.length > 0 ? shortenNames(names, { most, total }) : formatNumber(total);
    return reason ? `${which} (${reason})` : which;
  }).join('; ');
  return {
    text,
    stay: refused.filter(({ final }) => !final).map(({ id }) => id),
    leave: refused.filter(({ final }) => final).map(({ id }) => id),
  };
}
