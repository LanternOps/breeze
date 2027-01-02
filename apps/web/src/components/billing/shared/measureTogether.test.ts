import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { measureTogether } from './measureTogether';

// jsdom has no layout: these stand for it, and write down the order of the writes and reads.
let order: string[];
let width: number;
let observed: Set<Element>;
let report: () => void;
let clean: (() => void)[];

function box(id: string, full = 100): HTMLTextAreaElement {
  const el = document.createElement('textarea');
  document.body.append(el);
  let height = '';
  Object.defineProperties(el.style, { height: { get: () => height, set: (v: string) => { height = v; order.push(`${id}=${v}`); } } });
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, get: () => { order.push(`${id}?`); return full; } },
    offsetWidth: { get: () => width },
  });
  return el;
}
const fitted = (el: HTMLTextAreaElement) => { clean.push(measureTogether(el, (full) => { el.style.height = `${full}px`; })); };

beforeEach(() => {
  order = []; clean = []; width = 300; observed = new Set();
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: typeof report) { report = cb; }
    observe(el: Element) { observed.add(el); }
    unobserve(el: Element) { observed.delete(el); }
    disconnect() { observed.clear(); }
  });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
});
afterEach(() => { clean.forEach((c) => c()); document.body.replaceChildren(); vi.unstubAllGlobals(); });

describe('measureTogether', () => {
  it('writes all, then reads all, then writes all', async () => {
    fitted(box('a')); fitted(box('b')); fitted(box('c'));
    expect(order).toEqual([]);
    await Promise.resolve();
    expect(order).toEqual(['a=auto', 'b=auto', 'c=auto', 'a?', 'b?', 'c?', 'a=100px', 'b=100px', 'c=100px']);
  });

  it('measures the box with the focus alone, at once', () => {
    const el = box('a');
    el.focus();
    fitted(el);
    expect(order).toEqual(['a=auto', 'a?', 'a=100px']);
  });

  it('leaves out a box that is gone before its turn', async () => {
    fitted(box('a')); fitted(box('b'));
    clean[0]!();
    await Promise.resolve();
    expect(order).toEqual(['b=auto', 'b?', 'b=100px']);
  });

  it('on paper leaves the height to the style sheet, and has the same height again after it', async () => {
    const el = box('a');
    fitted(el);
    await Promise.resolve();
    // Made larger by hand: that is not lost.
    el.style.height = '250px';
    window.dispatchEvent(new Event('beforeprint'));
    expect(el.style.height).toBe('auto');
    window.dispatchEvent(new Event('afterprint'));
    expect(el.style.height).toBe('250px');
  });
});

describe('measureTogether and the page around the boxes', () => {
  it('keeps the page as long as it was while the boxes are short, so that it does not move', async () => {
    const page = document.createElement('main');
    page.style.paddingBottom = '16px';
    Object.defineProperties(page, { scrollHeight: { value: 5000 }, clientHeight: { value: 800 } });
    document.body.append(page);
    const el = box('a');
    page.append(el);
    let meanwhile = '';
    Object.defineProperty(el, 'scrollHeight', { get: () => { meanwhile = page.style.paddingBottom; return 100; } });
    fitted(el);
    await Promise.resolve();
    expect(meanwhile).toBe('5000px');
    expect(page.style.paddingBottom).toBe('16px');
  });
});

describe('measureTogether at another width', () => {
  async function two() {
    const els = [box('a'), box('b')];
    for (const el of els) clean.push(measureTogether(el, (full) => { el.style.height = `${full}px`; }));
    await Promise.resolve();
    order = [];
  }

  it('measures all boxes together again when their width changes', async () => {
    await two();
    width = 200;
    report();
    expect(order).toEqual(['a=auto', 'b=auto', 'a?', 'b?', 'a=100px', 'b=100px']);
  });

  it('leaves a box alone whose height alone changed, such as one that a person made larger', async () => {
    await two();
    report();
    expect(order).toEqual([]);
  });

  it('watches a box only while it is on screen', async () => {
    await two();
    expect(observed.size).toBe(2);
    clean.forEach((c) => c()); clean = [];
    expect(observed.size).toBe(0);
    report();
    expect(order).toEqual([]);
  });
});
