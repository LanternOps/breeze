import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scrollWithinNearest } from './scrollWithin';

// jsdom has no layout: give each box a scroll position, a viewport height,
// a content height and a top edge, and derive the rects from them.
type Box = { top: number; height: number; scrollHeight?: number; scrollTop?: number };
const boxes = new Map<Element, Box>();

function box(el: HTMLElement, b: Box): HTMLElement {
  boxes.set(el, b);
  // Laid out: jsdom reports no client rects for any element.
  Object.defineProperty(el, 'getClientRects', { configurable: true, value: () => [el.getBoundingClientRect()] });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => b.height });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => b.scrollHeight ?? b.height });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => b.scrollTop ?? 0,
    set: (v: number) => { b.scrollTop = v; },
  });
  return el;
}

// An element's rect moves up by the scrollTop of every box between it and the root.
function topOnScreen(el: Element): number {
  const own = boxes.get(el)?.top ?? 0;
  let shift = 0;
  for (let p = el.parentElement; p; p = p.parentElement) shift += boxes.get(p)?.scrollTop ?? 0;
  return own - shift;
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = topOnScreen(this);
    const height = boxes.get(this)?.height ?? 0;
    return { top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
});

function el(style: Partial<CSSStyleDeclaration> = {}, parent?: HTMLElement): HTMLElement {
  const node = document.createElement('div');
  Object.assign(node.style, style);
  (parent ?? document.body).appendChild(node);
  return node;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
  boxes.clear();
});

describe('scrollWithinNearest (#14036)', () => {
  function frameWithThread() {
    // The app frame (overflow hidden), the thread (scrolls), the message.
    const frame = box(el({ overflow: 'hidden', overflowY: 'hidden' }), { top: 0, height: 900, scrollHeight: 1200 });
    const thread = box(el({ overflowY: 'auto' }, frame), { top: 100, height: 400, scrollHeight: 2000 });
    const message = box(el({}, thread), { top: 1100, height: 80 });
    return { frame, thread, message };
  }

  it('centers the message in the thread and never moves an overflow-hidden ancestor', () => {
    const { frame, thread, message } = frameWithThread();
    const scrollIntoView = vi.fn();
    message.scrollIntoView = scrollIntoView;

    expect(scrollWithinNearest(message)).toBe(true);

    // 1100 - 100 = 1000 into the content; centered: 1000 - (400 - 80) / 2.
    expect(thread.scrollTop).toBe(840);
    expect(frame.scrollTop).toBe(0);
    expect(scrollIntoView).not.toHaveBeenCalled();
    const onScreen = message.getBoundingClientRect().top - thread.getBoundingClientRect().top;
    expect(onScreen).toBeGreaterThanOrEqual(0);
    expect(onScreen + 80).toBeLessThanOrEqual(400);
  });

  it('measures from where the thread already is, so a second target moves to the new message', () => {
    const { thread, message } = frameWithThread();
    scrollWithinNearest(message);
    const second = box(el({}, thread), { top: 300, height: 40 });
    scrollWithinNearest(second);
    // 300 - 100 = 200 into the content; centered: 200 - (400 - 40) / 2 = 20.
    expect(thread.scrollTop).toBe(20);
  });

  it('puts the top of a message taller than the thread at the top, so its first line shows', () => {
    const { thread } = frameWithThread();
    const tall = box(el({}, thread), { top: 1100, height: 900 });
    scrollWithinNearest(tall);
    expect(thread.scrollTop).toBe(1000);
  });

  it('clamps to the scroll range at either end', () => {
    const { thread } = frameWithThread();
    scrollWithinNearest(box(el({}, thread), { top: 120, height: 40 }));
    expect(thread.scrollTop).toBe(0);
    scrollWithinNearest(box(el({}, thread), { top: 2050, height: 40 }));
    expect(thread.scrollTop).toBe(1600);
  });

  it('skips an auto ancestor with nothing to scroll and uses the next one that scrolls', () => {
    // The narrow layout: the thread box is overflow-visible and the whole
    // workbench scrolls instead.
    const frame = box(el({ overflow: 'hidden', overflowY: 'hidden' }), { top: 0, height: 800, scrollHeight: 1000 });
    const workbench = box(el({ overflowY: 'auto' }, frame), { top: 60, height: 700, scrollHeight: 3000 });
    const idle = box(el({ overflowY: 'auto' }, workbench), { top: 60, height: 3000 });
    const message = box(el({}, idle), { top: 2060, height: 100 });

    expect(scrollWithinNearest(message)).toBe(true);
    // 2060 - 60 = 2000 into the content; centered: 2000 - (700 - 100) / 2.
    expect(workbench.scrollTop).toBe(1700);
    expect(idle.scrollTop).toBe(0);
    expect(frame.scrollTop).toBe(0);
  });

  it('centers the message in the band the scroller leaves clear of its sticky edges (scroll-padding, #14081)', () => {
    // The narrow ticket page: the workbench scrolls, the tab bar sticks to its
    // top (40px) and the composer to its bottom (260px). A message centered
    // in the full 700px sat behind the composer.
    const workbench = box(el({ overflowY: 'auto', scrollPaddingTop: '40px', scrollPaddingBottom: '260px' }), { top: 0, height: 700, scrollHeight: 3000 });
    const message = box(el({}, workbench), { top: 2000, height: 100 });

    expect(scrollWithinNearest(message)).toBe(true);

    // The clear band is 40..440 (400px); centered in it: 2000 - 40 - (400 - 100) / 2.
    expect(workbench.scrollTop).toBe(1810);
    const onScreen = message.getBoundingClientRect().top - workbench.getBoundingClientRect().top;
    expect(onScreen).toBeGreaterThanOrEqual(40);
    expect(onScreen + 100).toBeLessThanOrEqual(700 - 260);
  });

  it('puts a message taller than the clear band just under the sticky top, so its first line shows', () => {
    const workbench = box(el({ overflowY: 'auto', scrollPaddingTop: '40px', scrollPaddingBottom: '260px' }), { top: 0, height: 700, scrollHeight: 3000 });
    const message = box(el({}, workbench), { top: 2000, height: 500 });
    scrollWithinNearest(message);
    expect(workbench.scrollTop).toBe(1960);
  });

  it('moves nothing for a message that is not laid out (inside a hidden panel)', () => {
    const { frame, thread } = frameWithThread();
    const workbench = frame; // any scrolling ancestor must stay put too
    const hidden = el({ display: 'none' }, thread);
    const message = el({}, hidden);
    Object.defineProperty(message, 'getClientRects', { configurable: true, value: () => ({ length: 0 }) });
    expect(scrollWithinNearest(message)).toBe(false);
    expect(thread.scrollTop).toBe(0);
    expect(workbench.scrollTop).toBe(0);
  });

  it('moves nothing when no ancestor scrolls', () => {
    const frame = box(el({ overflow: 'hidden', overflowY: 'hidden' }), { top: 0, height: 900, scrollHeight: 1200 });
    const message = box(el({}, frame), { top: 1100, height: 80 });
    expect(scrollWithinNearest(message)).toBe(false);
    expect(frame.scrollTop).toBe(0);
  });
});
