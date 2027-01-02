/** Is told the height that shows the whole text, and sets the height that the box is to have. */
type Fit = (full: number) => void;

/** `width` is the one that the height was measured at; null when that is still to be done. */
type Known = { fit: Fit; width: number | null; hidden: boolean };

/** Every text box of the page that is fitted to its text, also those of a tab that is hidden. */
const boxes = new Map<HTMLTextAreaElement, Known>();
const waiting = new Set<HTMLTextAreaElement>();

/** The box that stays where it is while others change their height: the one with the focus, else the first in view. */
function inView(page: HTMLElement): HTMLTextAreaElement | undefined {
  const view = page.getBoundingClientRect();
  const seen = (box: HTMLTextAreaElement) => {
    const { top, bottom, width } = box.getBoundingClientRect();
    return width > 0 && bottom > view.top && top < view.bottom;
  };
  const focused = page.ownerDocument.activeElement as HTMLTextAreaElement;
  return boxes.has(focused) && seen(focused) ? focused : [...boxes.keys()].find(seen);
}

/**
 * First all to `auto`, then read all, then write all. To set a height and read it back makes
 * the browser lay out the whole page, and box by box that is once for each line of a document.
 * A box in a hidden tab has no width and no height to read: it keeps the height that it has.
 */
function measure(asked: Iterable<HTMLTextAreaElement>): void {
  const all = [...asked].flatMap((box) => {
    const known = boxes.get(box);
    return known && box.offsetWidth > 0 ? [{ box, known }] : [];
  });
  const first = all[0]?.box;
  if (!first) return;
  const page = first.closest('main');
  const held = page && !(all.length === 1 && first === first.ownerDocument.activeElement) ? inView(page) : undefined;
  const top = held?.getBoundingClientRect().top ?? 0;
  // For a moment the page is much shorter. Room below it keeps its scroll bar, which takes
  // a part of the width.
  const padding = page?.style.paddingBottom ?? '';
  if (page && page.scrollHeight > page.clientHeight) page.style.paddingBottom = `${page.scrollHeight}px`;
  for (const { box } of all) box.style.height = 'auto';
  const heights = all.map(({ box, known }) => {
    known.width = box.offsetWidth;
    return box.scrollHeight;
  });
  all.forEach(({ known }, i) => known.fit(heights[i]!));
  if (page) page.style.paddingBottom = padding;
  if (!page || !held) return;
  const moved = held.getBoundingClientRect().top - top;
  if (moved !== 0) page.scrollTop += moved;
}

function measureWaiting(): void {
  const all = [...waiting];
  waiting.clear();
  measure(all);
}

function askFor(box: HTMLTextAreaElement): void {
  if (waiting.size === 0) queueMicrotask(measureWaiting);
  waiting.add(box);
}

/** In view, and measured at another width or not at all. */
const outOfDate = () => [...boxes].filter(([box, { width }]) => box.offsetWidth > 0 && width !== box.offsetWidth).map(([box]) => box);
const measureOutOfDate = () => measure(outOfDate());

/** While the edge of the window is dragged, a long document would stand still at each step. */
const AFTER_LAST_CHANGE = 100;
let later: ReturnType<typeof setTimeout> | undefined;

/** Another width (the window, the language, a panel beside the page) breaks the lines elsewhere. */
function widthChanged(): void {
  let shown = false;
  for (const [box, known] of boxes) {
    const hidden = box.offsetWidth === 0;
    if (known.hidden && !hidden) shown = true;
    known.hidden = hidden;
  }
  if (outOfDate().length === 0) return;
  clearTimeout(later);
  // Not now: new heights inside the observer's own round are an error of the page.
  if (shown) requestAnimationFrame(measureOutOfDate);
  else later = setTimeout(measureOutOfDate, AFTER_LAST_CHANGE);
}

/** A font that arrives late breaks the lines elsewhere too. */
function fontsLoaded(): void {
  for (const [box, known] of boxes) {
    known.width = null;
    askFor(box);
  }
}

let observer: ResizeObserver | null = null;
let printed: { all: { box: HTMLTextAreaElement; known: Known; height: string; width: number | null }[]; page: HTMLElement | null | undefined; top: number } | null = null;

/**
 * On paper the style sheet fits every box to its text (styles/print.css), once no height is set
 * on it. A browser without `field-sizing` would show two lines: there the height of the screen stays.
 */
function beforePrint(): void {
  if (printed || !globalThis.CSS?.supports?.('field-sizing', 'content')) return;
  const all = [...boxes].map(([box, known]) => ({ box, known, height: box.style.height, width: known.width }));
  const page = all[0]?.box.closest('main');
  printed = { all, page, top: page?.scrollTop ?? 0 };
  for (const { box } of all) box.style.height = 'auto';
}

function afterPrint(): void {
  if (!printed) return;
  const { all, page, top } = printed;
  printed = null;
  for (const { box, known, height, width } of all) {
    // A box whose text changed meanwhile was measured for itself.
    if (boxes.get(box) !== known) continue;
    box.style.height = height;
    known.width = width;
  }
  if (page) page.scrollTop = top;
  measureOutOfDate();
}

function watch(box: HTMLTextAreaElement): void {
  if (boxes.size === 0) {
    window.addEventListener('beforeprint', beforePrint);
    window.addEventListener('afterprint', afterPrint);
    document.fonts?.ready.then(fontsLoaded, () => {});
  }
  if (typeof ResizeObserver === 'undefined') return;
  observer ??= new ResizeObserver(widthChanged);
  observer.observe(box);
}

function forget(box: HTMLTextAreaElement): void {
  boxes.delete(box);
  waiting.delete(box);
  observer?.unobserve(box);
  if (boxes.size > 0) return;
  window.removeEventListener('beforeprint', beforePrint);
  window.removeEventListener('afterprint', afterPrint);
  observer?.disconnect();
  observer = null;
  printed = null;
  clearTimeout(later);
}

/**
 * Fits a text box to its text; an effect calls it and returns what it returns. All boxes that
 * ask in one go (the page opens, every line was read again) are measured together, before the
 * browser draws. The box that has the focus is measured alone, at once.
 */
export function measureTogether(box: HTMLTextAreaElement, fit: Fit): () => void {
  watch(box);
  boxes.set(box, { fit, width: null, hidden: false });
  if (box === box.ownerDocument.activeElement) {
    measure([box]);
  } else {
    askFor(box);
  }
  return () => forget(box);
}
