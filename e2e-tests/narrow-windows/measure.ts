import type { Page } from '@playwright/test';

export type Width = {
  /** Pixels beyond the right edge; 0 when everything fits. */
  px: number;
  /** The innermost element that is too wide by itself, with its first words, and the others like it. */
  element: string;
};

export type Measured = {
  page: Width;
  /** The bar at the top, apart from the page: it is the same on all of them. */
  bar: Width;
  dialogs: Width[];
  /** What is wrong with the title or the first button; empty when both can be seen. */
  head: string[];
};

/**
 * Runs in the page. The frame of the signed-in pages clips and `<main>` scrolls by itself
 * (DashboardLayout.astro), so the document is never wider than the window there, whatever a
 * page does. What counts is every box that a person scrolls down: the document, `<main>`, and
 * the panes that a page or a dialog scrolls by itself (the tickets do). Those are told by the
 * class that asks for it, because the browser lets each of them scroll sideways as well. A
 * table in a box that is meant to scroll sideways is fine.
 */
export function measure(page: Page): Promise<Measured> {
  return page.evaluate(() => {
    const TOLERANCE = 1; // fractions of a pixel, rounded up by scrollWidth
    const view = document.documentElement.clientWidth;
    const main = document.querySelector('main');

    const name = (el: Element): string => {
      const parts: string[] = [];
      for (let at: Element | null = el; at && at !== document.body && parts.length < 4; at = at.parentElement) {
        const id = at.getAttribute('data-testid');
        if (id) { parts.unshift(`[data-testid="${id}"]`); break; }
        if (at.tagName === 'ASTRO-ISLAND') { parts.unshift(`island ${at.getAttribute('opts')?.match(/"name":"([^"]+)"/)?.[1] ?? ''}`.trim()); break; }
        const classes = (at.getAttribute('class') ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 4);
        parts.unshift([at.tagName.toLowerCase(), ...classes].join('.'));
      }
      return parts.join(' > ');
    };
    const seen = (el: Element): boolean => {
      const box = el.getBoundingClientRect();
      return box.width > 2 && box.height > 2 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    };
    /** The box that cuts `el` off, short of `root`: a scroller, a clipped cell. What sticks out of it widens nothing. */
    const cutOff = (el: Element, root: Element): boolean => {
      for (let at: Element | null = el; at && at !== root; at = at.parentElement) {
        const style = getComputedStyle(at);
        if (at !== el && style.overflowX !== 'visible') return true;
        if (style.position === 'fixed') return true;
      }
      return false;
    };
    /** The right edge of the words themselves, which can stick out of a box that fits. */
    const textEdge = (el: Element): number => {
      let edge = -Infinity;
      if (getComputedStyle(el).overflowX !== 'visible') return edge;
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        edge = Math.max(edge, range.getBoundingClientRect().right);
      }
      return edge;
    };
    const tooWide = (root: Element): Width => {
      const px = root.scrollWidth - root.clientWidth;
      if (px <= TOLERANCE) return { px: 0, element: '' };
      const limit = root.getBoundingClientRect().left + root.clientLeft + root.clientWidth + TOLERANCE;
      const edges = new Set<HTMLElement>();
      for (const el of root.querySelectorAll('*')) {
        const edge = Math.max(el.getBoundingClientRect().right, textEdge(el));
        if (edge <= limit || cutOff(el, root)) continue;
        // A part of a drawing is its drawing's box.
        for (let box: Element | null = el; box; box = box.parentElement) if (box instanceof HTMLElement) { edges.add(box); break; }
      }
      // The innermost ones. Most of them are only stretched along with the one that is to blame.
      const suspects = [...edges.keys()].filter((el) => ![...el.children].some((child) => edges.has(child as HTMLElement)));
      if (suspects.length === 0) return { px, element: `${name(root)} (nothing visible reaches that far)` };
      // So all are taken out, and each is put back alone: what is too wide by itself is a cause.
      const shown = suspects.map((el) => [el.style.getPropertyValue('display'), el.style.getPropertyPriority('display')] as const);
      const hide = (el: HTMLElement) => el.style.setProperty('display', 'none', 'important');
      const show = (el: HTMLElement) => el.style.setProperty('display', ...shown[suspects.indexOf(el)]);
      suspects.forEach(hide);
      const alone = suspects.map((el) => {
        show(el);
        const own = root.scrollWidth - root.clientWidth;
        hide(el);
        return { el, own };
      });
      suspects.forEach(show);
      const causes = alone.filter(({ own }) => own > TOLERANCE).sort((a, b) => b.own - a.own).map(({ el }) => el);
      const [cause, ...rest] = causes.length > 0 ? causes : suspects;
      const words = (cause.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
      const others = [...new Set(rest.map(name))].filter((other) => other !== name(cause));
      const more = others.length === 0 ? '' : `; also ${others.slice(0, 3).join('; ')}${others.length > 3 ? ` and ${others.length - 3} more` : ''}`;
      return { px, element: `${name(cause)} "${words}"${more}` };
    };

    const head: string[] = [];
    const scope = main ?? document.body;
    const check = (what: string, el: Element | undefined): void => {
      if (!el) { head.push(`there is no ${what}`); return; }
      const box = el.getBoundingClientRect();
      const right = Math.max(box.right, textEdge(el));
      if (box.left < -TOLERANCE || right > view + TOLERANCE) head.push(`the ${what} reaches from ${Math.round(box.left)} to ${Math.round(right)} of ${view} px: ${name(el)}`);
      const y = box.top + Math.min(box.height, 24) / 2;
      if (box.top < 0 || y > window.innerHeight) { head.push(`the ${what} is not on the first screen (${Math.round(box.top)} px from the top): ${name(el)}`); return; }
      const x = Math.min(Math.max(box.left, 0) + Math.min(box.width, 24) / 2, view - 1);
      const top = document.elementFromPoint(x, y);
      if (top && !el.contains(top) && !top.contains(el)) head.push(`the ${what} is covered by ${name(top)}: ${name(el)}`);
    };
    const headings = [...scope.querySelectorAll('h1')];
    // A title that is edited where it stands is a field beside a heading for the screen reader (RecordHeader.tsx).
    const field = headings[0]?.parentElement?.querySelector('input, textarea');
    const title = headings.find(seen) ?? (field && seen(field) ? field : undefined);
    check('title', title);
    const buttons = [...scope.querySelectorAll('button, a[href], [role="button"]')].filter(seen);
    /** Moved out to the left by a strip that shows its open tab: a person moves the strip back. */
    const movedOut = (el: Element): boolean => {
      if (el.getBoundingClientRect().left >= -TOLERANCE) return false;
      for (let at = el.parentElement; at && at !== main && at !== document.body; at = at.parentElement) {
        if (at.scrollLeft > 0 && at.matches('[class*="overflow-x-auto"]')) return true;
      }
      return false;
    };
    check('first button', buttons.find((el) => (!title || title.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) && !movedOut(el)));

    const PANES = '[class*="overflow-y-auto"], [class*="overflow-y-scroll"]';
    const panes = (root: Element) => [...root.querySelectorAll(PANES)].filter((el) => seen(el) && !el.matches('[class*="overflow-x-"]'));
    const widest = (boxes: Width[]): Width => boxes.reduce((a, b) => (b.px > a.px ? b : a), { px: 0, element: '' });

    const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]')].filter(seen).map((el) => {
      const box = el.getBoundingClientRect();
      const px = Math.round(Math.max(box.right - view, -box.left));
      return widest([{ px: px > TOLERANCE ? px : 0, element: name(el) }, ...[el, ...panes(el)].map(tooWide)]);
    });
    const bar = document.querySelector('header');
    return {
      page: widest([document.documentElement, ...(main ? [main, ...panes(main)] : [])].map(tooWide)),
      bar: bar && !main?.contains(bar) ? tooWide(bar) : { px: 0, element: '' },
      dialogs, head,
    };
  });
}
