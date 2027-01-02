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
    '/alerts/delivery': 222,
    '/backup': 119,
    '/integrations': 98,
    '/software-inventory': 146,
  }),
  ...at(1280, {
    '/backup': 108,
  }),
];

const PAGES_IN_GERMAN: readonly Known[] = [
  ...at(360, {
    '/alerts/delivery': 214,
    '/backup': 119,
    [`/billing/quotes/${ID.quote}`]: 16,
    [`/devices/${ID.device}#security`]: 70,
    '/integrations': 98,
    '/software-inventory': 155,
  }),
  ...at(768, {
    '/alerts/delivery': 172,
    '/integrations': 2,
  }),
  ...at(1024, {
    '/alerts/delivery': 26,
    '/backup': 194,
    [`/devices/${ID.device}#details`]: 98,
    [`/tickets/${ID.ticket}`]: 198,
  }),
  ...at(1280, {
    '/backup': 108,
  }),
];

/** The pages of the language that is asked for. */
export const KNOWN_TOO_WIDE: readonly Known[] = IN_GERMAN ? PAGES_IN_GERMAN : PAGES_IN_ENGLISH;

/** German words that do not fit their button, tab, heading or badge today. This list only ever gets shorter as well. */
export const KNOWN_WORDS_IN_GERMAN: readonly { path: string; widths: readonly number[]; kind: WordFault['kind']; text: string }[] = [
  { path: '/alerts/delivery', widths: [360, 768, 1024, 1280], kind: 'two lines', text: 'Weiterleitungsregel hinzufügen' },
  { path: '/alerts/delivery', widths: [360], kind: 'two lines', text: 'Neue Eskalationsrichtlinie' },
  { path: '/devices/groups', widths: [360], kind: 'two lines', text: 'Aus dem Dashboard entfernen' },
  { path: '/jobs', widths: [360], kind: 'two lines', text: 'Schattenlauf für alle umwandelbaren star' },
  { path: '/jobs', widths: [768, 1024, 1280], kind: 'cut', text: 'Prüfung nötig' },
  // A name that the customer gave to a priority.
  { path: '/tickets', widths: [360], kind: 'cut', text: COMPOUND.slice(0, 40) },
  { path: `/organizations/${ID.org}#tickets`, widths: [360], kind: 'cut', text: COMPOUND.slice(0, 40) },
];
