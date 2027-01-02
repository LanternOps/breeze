import { IN_GERMAN } from './language';
import type { WordFault } from './measureWords';
import { COMPOUND, ID } from './names';

/**
 * Pages that are too wide today. This list only ever gets shorter: correct the page, then take
 * its line out (the spec says so as soon as the page fits). Never add a line, or a pixel, for a
 * page that became too wide.
 */
export type Known = {
  path: string;
  /** Width of the window. */
  width: number;
  /** Pixels of the page beyond the right edge. */
  px?: number;
  /** Pixels of the open dialog beyond it. */
  dialog?: number;
  /** The title or the first button is cut off as well. */
  headCut?: true;
};

const at = (width: number, pages: Record<string, number | Omit<Known, 'path' | 'width'>>): Known[] =>
  Object.entries(pages).map(([path, px]) => ({ path, width, ...(typeof px === 'number' ? { px } : px) }));

const PAGES_IN_ENGLISH: readonly Known[] = [
  ...at(360, {
    '/backup': 119,
  }),
  ...at(1280, {
    '/backup': 108,
  }),
];

/** CI opens 360 and 1280 px. The two widths in between are only looked at in a run by hand. */
const PAGES_IN_GERMAN: readonly Known[] = [
  ...at(360, {
    '/backup': 119,
    [`/billing/quotes/${ID.quote}`]: 16,
  }),
  ...at(1024, {
    '/backup': 194,
    [`/tickets/${ID.ticket}`]: 198,
  }),
  ...at(1280, {
    '/backup': 108,
  }),
];

/** The pages of the language that is asked for. */
export const KNOWN_TOO_WIDE: readonly Known[] = IN_GERMAN ? PAGES_IN_GERMAN : PAGES_IN_ENGLISH;

export type KnownWord = {
  path: string;
  /** Widths of the window. */
  widths: readonly number[];
  kind: WordFault['kind'];
  text: string;
  /** A part of the element's name, so that the same long name in another place is still found. */
  element: string;
};

/** German words that do not fit their button, tab, heading or badge today. This list only ever gets shorter as well. */
export const KNOWN_WORDS_IN_GERMAN: readonly KnownWord[] = [
  // A name that the customer gave to a priority.
  { path: '/tickets', widths: [360], kind: 'cut', text: COMPOUND.slice(0, 40), element: 'ticket-priority-chip-' },
  { path: `/organizations/${ID.org}#tickets`, widths: [360], kind: 'cut', text: COMPOUND.slice(0, 40), element: 'ticket-priority-chip-' },
];
