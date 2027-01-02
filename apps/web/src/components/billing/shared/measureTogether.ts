/** Is told the height that shows the whole text, and sets the height that the box is to have. */
type Fit = (full: number) => void;

/** Every text box on screen that is fitted to its text, and the width that it was last measured at. */
const boxes = new Map<HTMLTextAreaElement, { fit: Fit; width: number | null }>();
const waiting = new Set<HTMLTextAreaElement>();

/**
 * First all to `auto`, then read all, then write all. To set a height and read it back makes
 * the browser lay out the whole page, and box by box that is once for each line of a document.
 */
function measure(asked: Iterable<HTMLTextAreaElement>): void {
  const all = [...asked].flatMap((box) => {
    const known = boxes.get(box);
    return known ? [{ box, known }] : [];
  });
  // For a moment the page is much shorter. Room below it keeps its scroll bar, which takes
  // a part of the width, and the place where the person reads.
  const page = all[0]?.box.closest('main');
  const padding = page?.style.paddingBottom ?? '';
  if (page && page.scrollHeight > page.clientHeight) page.style.paddingBottom = `${page.scrollHeight}px`;
  for (const { box } of all) box.style.height = 'auto';
  const heights = all.map(({ box, known }) => {
    known.width = box.offsetWidth;
    return box.scrollHeight;
  });
  all.forEach(({ known }, i) => known.fit(heights[i]!));
  if (page) page.style.paddingBottom = padding;
}

function measureWaiting(): void {
  const all = [...waiting];
  waiting.clear();
  measure(all);
}

/** Another width (the window, the language, a panel beside the page) breaks the lines elsewhere. */
function widthChanged(): void {
  const changed = [...boxes].filter(([box, { width }]) => width !== null && width !== box.offsetWidth).map(([box]) => box);
  // In the next frame: new heights inside the observer's own round are an error of the page.
  if (changed.length > 0) requestAnimationFrame(() => measure(changed));
}

let observer: ResizeObserver | null = null;
let printed: { heights: [HTMLTextAreaElement, string][]; page: HTMLElement | null | undefined; top: number } | null = null;

/** On paper the style sheet fits every box to its text (styles/print.css), once no height is set on it. */
function beforePrint(): void {
  const heights = [...boxes.keys()].map((box): [HTMLTextAreaElement, string] => [box, box.style.height]);
  const page = heights[0]?.[0].closest('main');
  printed = { heights, page, top: page?.scrollTop ?? 0 };
  for (const [box] of heights) box.style.height = 'auto';
}

function afterPrint(): void {
  if (!printed) return;
  for (const [box, height] of printed.heights) box.style.height = height;
  if (printed.page) printed.page.scrollTop = printed.top;
  printed = null;
}

function watch(box: HTMLTextAreaElement): void {
  if (boxes.size === 0) {
    window.addEventListener('beforeprint', beforePrint);
    window.addEventListener('afterprint', afterPrint);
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
}

/**
 * Fits a text box to its text; an effect calls it and returns what it returns. All boxes that
 * ask in one go (the page opens, every line was read again) are measured together, before the
 * browser draws. The box that has the focus is measured alone, at once.
 */
export function measureTogether(box: HTMLTextAreaElement, fit: Fit): () => void {
  watch(box);
  boxes.set(box, { fit, width: null });
  if (box === box.ownerDocument.activeElement) {
    measure([box]);
  } else {
    if (waiting.size === 0) queueMicrotask(measureWaiting);
    waiting.add(box);
  }
  return () => forget(box);
}
