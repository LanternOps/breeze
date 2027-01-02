import type { Page } from '@playwright/test';

/** What is wrong with the words of one control, heading or badge. */
export type WordFault = {
  kind: 'cut' | 'two lines' | 'covered';
  /** Its first words. They tell one fault from another in the list of known ones. */
  text: string;
  /** The element, and by how much or by what. */
  detail: string;
};

/**
 * Runs in the page, after measure(). A page can fit its window while a longer word does not fit
 * its button. Three things are looked for:
 * - cut: the text of a button, tab, heading or badge is wider than its box, and no tooltip says the rest;
 * - two lines: the text of a button, or of a link that is drawn as one, stands in more lines than its height has room for;
 * - covered: something else lies over the middle of a control, also after it was scrolled into view.
 * While a dialog is open only the dialog is looked at: it covers the page on purpose.
 */
export function measureWords(page: Page): Promise<WordFault[]> {
  return page.evaluate(async () => {
    const TOLERANCE = 1;
    const CONTROLS = 'button, a[href], [role="button"], [role="tab"], input:not([type="hidden"]), select, textarea';
    /** What is drawn as a button or a tab. A link with these corners is one, too. */
    const BUTTONS = 'button, [role="button"], [role="tab"], a[class*="rounded-md"]';
    const faults: WordFault[] = [];

    const seen = (el: Element): boolean => {
      const box = el.getBoundingClientRect();
      return box.width > 2 && box.height > 2 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    };
    const words = (el: Element): string =>
      ((el as HTMLElement).innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const name = (el: Element): string => {
      const parts: string[] = [];
      for (let at: Element | null = el; at && at !== document.body && parts.length < 3; at = at.parentElement) {
        const id = at.getAttribute('data-testid');
        if (id) { parts.unshift(`[data-testid="${id}"]`); break; }
        parts.unshift([at.tagName.toLowerCase(), ...(at.getAttribute('class') ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6)].join('.'));
      }
      return parts.join(' > ');
    };
    const add = (kind: WordFault['kind'], el: Element, detail: string): void => {
      faults.push({ kind, text: words(el), detail: `${detail}: ${name(el)}` });
    };
    /** Every line of the element's own and inner text, as boxes. */
    const lines = (el: Element): DOMRect[] => {
      const found: DOMRect[] = [];
      const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (nodes.nextNode()) {
        const around = nodes.currentNode.parentElement;
        if (!nodes.currentNode.textContent?.trim() || !around || !seen(around)) continue;
        const range = document.createRange();
        range.selectNodeContents(nodes.currentNode);
        found.push(...range.getClientRects());
      }
      return found;
    };

    const open = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]')].filter(seen);
    const root = open.at(-1) ?? document.body;
    // The code editor lays its own lines and a field for typing over each other.
    const all = (selector: string) => [...root.querySelectorAll(selector)].filter((el) => seen(el) && !el.closest('.monaco-editor'));

    /** A chip: a small box of its own with round corners and a fill or a line, around a few words. */
    const isBadge = (el: Element): boolean => {
      if (el.tagName !== 'SPAN' && el.tagName !== 'DIV') return false;
      const style = getComputedStyle(el);
      return el.getBoundingClientRect().height <= 32 && parseFloat(style.borderTopLeftRadius) > 0 && parseFloat(style.paddingLeft) > 0
        && (style.backgroundColor !== 'rgba(0, 0, 0, 0)' || parseFloat(style.borderTopWidth) > 0) && words(el) !== '';
    };
    const holders = new Set([...all(`${BUTTONS}, h1, h2, h3, h4, h5, h6`), ...all('span, div').filter(isBadge)]);
    const toldElsewhere = (el: Element): boolean => el.closest('[title]') !== null || el.querySelector('[title]') !== null;
    const cut = new Set<Element>();
    for (const holder of holders) {
      for (const el of [holder, ...holder.querySelectorAll('*')]) {
        if (!(el instanceof HTMLElement) || cut.has(el) || !seen(el) || toldElsewhere(el)) continue;
        // A field scrolls its own text. What has no width of its own (`inline`) cuts nothing.
        if (el.matches('input, select, textarea') || el.clientWidth === 0) continue;
        const px = el.scrollWidth - el.clientWidth;
        if (px <= TOLERANCE) continue;
        // Words have to reach over the edge: a shadow or a mark that is placed outside on purpose is none.
        const edge = el.getBoundingClientRect().right + TOLERANCE;
        const clips = getComputedStyle(el).overflowX !== 'visible';
        if (!clips && !lines(el).some((line) => line.right > edge)) continue;
        if (!el.innerText?.trim()) continue;
        // The innermost one is to blame, unless nobody can see it: words for a screen reader are always cut.
        if ([...el.querySelectorAll('*')].some((inner) => inner instanceof HTMLElement && seen(inner) && inner.clientWidth > 0 && inner.scrollWidth - inner.clientWidth > TOLERANCE)) continue;
        cut.add(el);
        add('cut', el, `${px} px are cut`);
      }
    }

    for (const el of all(BUTTONS)) {
      // `line-clamp-*` shows as many lines as it means to, and the ones below it are not drawn.
      if ([el, ...el.querySelectorAll('*')].some((part) => getComputedStyle(part).webkitLineClamp !== 'none')) continue;
      const found = lines(el);
      if (found.length < 2) continue;
      const top = Math.min(...found.map((line) => line.top)), bottom = Math.max(...found.map((line) => line.bottom));
      if (!found.some((line) => line.top >= found[0].bottom - TOLERANCE)) continue;
      const box = el.getBoundingClientRect(), style = getComputedStyle(el);
      const room = box.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth);
      const tooHigh = Math.round(bottom - top - room);
      if (tooHigh > 2) add('two lines', el, `its lines are ${tooHigh} px higher than its room`);
    }

    // Every box that is scrolled for a look goes back to where it stood.
    const places = [document.documentElement, ...document.querySelectorAll('*')]
      .filter((el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight)
      .map((el) => [el, el.scrollLeft, el.scrollTop] as const);
    const over = (el: Element): Element | null => {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const box = el.getBoundingClientRect();
      const x = box.left + box.width / 2, y = box.top + box.height / 2;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
      const top = document.elementFromPoint(x, y);
      // The drawn part of a switch lies over its own field, in the same label.
      return !top || el.contains(top) || top.contains(el) || el.closest('label')?.contains(top) ? null : top;
    };
    const suspects = all(CONTROLS).filter((el) => over(el) !== null);
    for (const el of suspects) {
      // A hint that says "there is more below" goes away by itself once a person is there.
      over(el);
      await new Promise((done) => setTimeout(done, 100));
      const top = over(el);
      if (top) add('covered', el, `under ${name(top)}`);
    }
    for (const [el, left, top] of places) el.scrollTo({ left, top, behavior: 'instant' });
    return faults;
  });
}
