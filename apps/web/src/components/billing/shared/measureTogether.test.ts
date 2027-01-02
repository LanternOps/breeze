import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { measureTogether } from './measureTogether';

// jsdom has no layout: these stand for it, and write down the order of the writes and reads.
let order: string[];
let width: number;
/** How high a text is, where a test changes it. */
let text: Record<string, number>;
let observed: Set<Element>;
let report: () => void;
let clean: (() => void)[];

function box(id: string, full = 100): HTMLTextAreaElement {
  const el = document.createElement('textarea');
  document.body.append(el);
  let height = '';
  Object.defineProperties(el.style, { height: { get: () => height, set: (v: string) => { height = v; order.push(`${id}=${v}`); } } });
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, get: () => { order.push(`${id}?`); return text[id] ?? full; } },
    offsetWidth: { get: () => width },
  });
  return el;
}
const fitted = (el: HTMLTextAreaElement) => { clean.push(measureTogether(el, (full) => { el.style.height = `${full}px`; })); };

beforeEach(() => {
  order = []; clean = []; width = 300; text = {}; observed = new Set();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('CSS', { supports: (name: string, value: string) => name === 'field-sizing' && value === 'content' });
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: typeof report) { report = cb; }
    observe(el: Element) { observed.add(el); }
    unobserve(el: Element) { observed.delete(el); }
    disconnect() { observed.clear(); }
  });
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
});
afterEach(() => { clean.forEach((c) => c()); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.useRealTimers(); });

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

  it('leaves the heights alone on paper where the browser cannot fit a box to its text', async () => {
    vi.stubGlobal('CSS', { supports: () => false });
    const el = box('a');
    fitted(el);
    await Promise.resolve();
    window.dispatchEvent(new Event('beforeprint'));
    expect(el.style.height).toBe('100px');
    window.dispatchEvent(new Event('afterprint'));
    expect(el.style.height).toBe('100px');
  });

  it('keeps the heights over a second beforeprint without an afterprint', async () => {
    const el = box('a');
    fitted(el);
    await Promise.resolve();
    window.dispatchEvent(new Event('beforeprint'));
    window.dispatchEvent(new Event('beforeprint'));
    window.dispatchEvent(new Event('afterprint'));
    expect(el.style.height).toBe('100px');
  });

  it.each([
    ['the observer came first', () => { report(); vi.runAllTimers(); }],
    ['the observer did not come', () => {}],
  ])('measures again after printing when the width changed meanwhile: %s', async (_name, meanwhile) => {
    const el = box('a');
    fitted(el);
    await Promise.resolve();
    window.dispatchEvent(new Event('beforeprint'));
    width = 200; text.a = 140;
    meanwhile();
    window.dispatchEvent(new Event('afterprint'));
    expect(el.style.height).toBe('140px');
  });

  it('measures again once a font that came late is there', async () => {
    let loaded!: () => void;
    Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: new Promise<void>((resolve) => { loaded = resolve; }) } });
    try {
      const el = box('a');
      fitted(el);
      await Promise.resolve();
      text.a = 120;
      loaded();
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(el.style.height).toBe('120px');
    } finally { delete (document as { fonts?: unknown }).fonts; }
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

  /** A page of 400 px with three boxes: `a` above it, `b` and `c` in view. `a` grows by 60 when it is measured. */
  function scrolled() {
    const page = document.createElement('main');
    document.body.append(page);
    page.scrollTop = 1000;
    let grown = 0;
    const rect = (top: number) => ({ top, bottom: top + 50, width: 300 }) as DOMRect;
    page.getBoundingClientRect = () => ({ top: 0, bottom: 400, width: 300 }) as DOMRect;
    const els = [-200, 100, 250].map((top, i) => {
      const el = box('abc'[i]!);
      page.append(el);
      el.getBoundingClientRect = () => rect(i === 0 ? top : top + grown - (page.scrollTop - 1000));
      return el;
    });
    clean.push(measureTogether(els[0]!, () => { grown = 60; }));
    fitted(els[1]!); fitted(els[2]!);
    return { page, els };
  }

  it('holds the row in view where it was when a box above it grows', async () => {
    const { page } = scrolled();
    await Promise.resolve();
    expect(page.scrollTop).toBe(1060);
  });

  it('does not move the page when only the box with the focus is measured', async () => {
    const { page, els } = scrolled();
    await Promise.resolve();
    page.scrollTop = 1000;
    els[1]!.focus();
    clean.push(measureTogether(els[1]!, () => { page.scrollTop = 1000; }));
    expect(page.scrollTop).toBe(1000);
  });
});

describe('measureTogether at another width', () => {
  async function two() {
    fitted(box('a')); fitted(box('b'));
    await Promise.resolve();
    order = [];
  }
  const settle = () => { report(); vi.runAllTimers(); };

  it('measures all boxes together again when their width changes', async () => {
    await two();
    width = 200;
    settle();
    expect(order).toEqual(['a=auto', 'b=auto', 'a?', 'b?', 'a=100px', 'b=100px']);
  });

  it('waits for the last change while the edge of the window is dragged', async () => {
    await two();
    for (width = 290; width > 200; width -= 10) { report(); vi.advanceTimersByTime(50); }
    expect(order).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(order).toHaveLength(6);
  });

  it('leaves a box alone whose height alone changed, such as one that a person made larger', async () => {
    await two();
    settle();
    expect(order).toEqual([]);
  });

  it('writes nothing when its tab is hidden and shown again', async () => {
    await two();
    width = 0;
    settle();
    width = 300;
    settle();
    expect(order).toEqual([]);
  });

  it('measures once, and at once, when its tab is shown again at another width', async () => {
    await two();
    width = 0;
    settle();
    width = 200;
    // No timer: the frame that shows it is the next one.
    report(); report();
    expect(order).toEqual(['a=auto', 'b=auto', 'a?', 'b?', 'a=100px', 'b=100px']);
  });

  it('measures a text that changed in a hidden tab when the tab is shown', async () => {
    const a = box('a');
    fitted(a); fitted(box('b'));
    await Promise.resolve();
    width = 0;
    settle();
    order = [];
    clean[0]!();
    text.a = 180;
    fitted(a);
    await Promise.resolve();
    settle();
    expect(order).toEqual([]);
    width = 300;
    report();
    expect(order).toEqual(['a=auto', 'a?', 'a=180px']);
  });

  it('measures a box that was never in view when it is shown', async () => {
    width = 0;
    fitted(box('a'));
    await Promise.resolve();
    settle();
    expect(order).toEqual([]);
    width = 300;
    report();
    expect(order).toEqual(['a=auto', 'a?', 'a=100px']);
  });

  it('watches a box only while it is on the page', async () => {
    await two();
    expect(observed.size).toBe(2);
    clean.forEach((c) => c()); clean = [];
    expect(observed.size).toBe(0);
    settle();
    expect(order).toEqual([]);
  });
});
