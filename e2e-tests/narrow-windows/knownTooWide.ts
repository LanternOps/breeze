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

export const KNOWN_TOO_WIDE: readonly Known[] = [
  ...at(360, {
    '/alerts/delivery': 222,
    '/backup': 119,
    '/integrations': 98,
    '/security/scans': 225,
    '/software-inventory': 146,
  }),
  ...at(1280, {
    '/backup': 108,
  }),
];
