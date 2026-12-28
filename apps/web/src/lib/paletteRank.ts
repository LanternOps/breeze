/**
 * How well a palette entry matches, smallest first. A name typed in full wins
 * over a usual word of another page, and a page over a tab of the same name.
 */
export const RANK = {
  /** The name typed in full, or a usual word that is part of the name. */
  name: 0,
  /** The same for a tab inside a page. */
  tabName: 0.5,
  /** One of the entry's usual words. */
  keyword: 1,
  /** A tab name that many pages have ("Jobs"). */
  genericName: 1.5,
  nameStart: 2,
  nameInside: 3,
  keywordPart: 4,
  /** Only its section or description has the text. */
  weak: 5,
  /** The list a person chooses a record from, for the name of a tab of the record. */
  recordList: 6,
} as const;

export interface MatchTexts {
  names: readonly (string | undefined)[];
  keywords?: readonly string[];
  weak?: readonly (string | undefined)[];
  tab?: boolean;
  generic?: boolean;
}

/** Null when nothing of the entry has the text. */
export function matchRank(query: string, { names, keywords = [], weak = [], tab, generic }: MatchTexts): number | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const lower = (texts: readonly (string | undefined)[]) => texts.flatMap((text) => (text ? [text.toLowerCase()] : []));
  const own = lower(names);
  const words = lower(keywords);
  // Three letters or fewer are an abbreviation: "sla" is not the start of "Slack".
  const has = (text: string) => (needle.length > 3 ? text.includes(needle) : text.split(/[^\p{L}\p{N}]+/u).includes(needle));
  const inName = own.some((name) => name.includes(needle));
  const isWord = words.includes(needle);
  if (own.includes(needle)) return generic ? RANK.genericName : tab ? RANK.tabName : RANK.name;
  if (isWord && inName) return tab ? RANK.tabName : RANK.name;
  if (isWord) return RANK.keyword;
  if (own.some((name) => name.startsWith(needle))) return RANK.nameStart;
  if (inName) return RANK.nameInside;
  if (words.some(has)) return RANK.keywordPart;
  return lower(weak).some(has) ? RANK.weak : null;
}

/** Puts a result behind one that matches as well, and before any that matches less. */
export const AFTER_EQUALS = 0.25;

export const byRank = (a: { rank: number }, b: { rank: number }): number => a.rank - b.rank;
