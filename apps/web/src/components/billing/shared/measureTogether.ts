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
  for (const { box } of all) box.style.height = 'auto';
  const heights = all.map(({ box, known }) => {
    known.width = box.offsetWidth;
    return box.scrollHeight;
  });
  all.forEach(({ known }, i) => known.fit(heights[i]!));
}

function measureWaiting(): void {
  const all = [...waiting];
  waiting.clear();
  measure(all);
}

/** Another width (the window, the language, a panel beside the page) breaks the lines elsewhere. */
function widthChanged(entries: readonly { target: Element }[]): void {
  const changed = entries
    .map(({ target }) => target as HTMLTextAreaElement)
    .filter((box) => { const known = boxes.get(box); return known && known.width !== box.offsetWidth; });
  // In the next frame: new heights inside the observer's own round are an error of the page.
  if (changed.length > 0) requestAnimationFrame(() => measure(changed));
}

let observer: ResizeObserver | null = null;
/** On paper the style sheet fits every box to its text (styles/print.css), once no height is set on it. */
const beforePrint = () => { for (const box of boxes.keys()) box.style.height = 'auto'; };
const afterPrint = () => measure(boxes.keys());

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
