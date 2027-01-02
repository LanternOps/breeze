import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepMainPlace } from './mainPlace';
import { replaceUrl } from './replaceUrl';

/** How long the page is, in a frame of 500 px. */
let height = 0;
let top = 0;
const main = () => document.getElementById('main-content')!;
/** jsdom has no layout: a <main> that scrolls as a browser lets it. */
const draw = (long: number) => {
  document.body.innerHTML = '<main id="main-content"><input></main>';
  height = long;
  top = 0;
  Object.defineProperties(main(), {
    clientHeight: { value: 500 },
    scrollHeight: { get: () => height },
    scrollTop: {
      get: () => (top = Math.min(top, Math.max(0, height - 500))),
      set: (to: number) => { top = Math.max(0, Math.min(to, height - 500)); },
    },
  });
};
const frames = (ms = 100) => vi.advanceTimersByTime(ms);

/** The browser's history, and what the router does with it. */
let entries: { url: string; index: number }[];
let at: number;
const show = () => window.history.replaceState({ index: entries[at]!.index }, '', entries[at]!.url);
const swap = (navigationType: string, from: URL, long: number, moved: () => void) => {
  const to = new URL(entries[at]!.url, window.location.origin);
  document.dispatchEvent(Object.assign(new Event('astro:before-preparation'), { navigationType, from, to }));
  document.dispatchEvent(new Event('astro:before-swap'));
  draw(long);
  moved();
  document.dispatchEvent(new Event('astro:after-swap'));
};
const load = () => document.dispatchEvent(new Event('astro:page-load'));
const open = (url: string, long = 3000) => {
  const from = new URL(window.location.href);
  entries[at]!.url = from.pathname + from.search + from.hash;
  entries = [...entries.slice(0, at + 1), { url, index: entries[at]!.index + 1 }];
  at += 1;
  swap('push', from, long, show);
  load();
  frames();
};
/** As the browser does it, the address is the other page's before anything else happens. */
const go = (by: number, long = 3000, loaded = true) => {
  const from = new URL(window.location.href);
  at += by;
  show();
  swap('traverse', from, long, () => undefined);
  if (loaded) load();
  frames();
};
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'] });
  entries = [{ url: '/devices', index: 0 }];
  at = 0;
  show();
  draw(3000);
  stop = keepMainPlace();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('the place on a page after Back and Forward', () => {
  it('comes back both ways, and a page opened anew starts at its top', () => {
    main().scrollTop = 900;
    open('/devices/1');
    expect(main().scrollTop).toBe(0);
    main().scrollTop = 300;
    go(-1);
    expect(main().scrollTop).toBe(900);
    go(1);
    expect(main().scrollTop).toBe(300);
    // The entry after this one is made anew, with the number of the old one.
    go(-1);
    open('/devices/1');
    expect(main().scrollTop).toBe(0);
  });

  it('waits for rows that come later, and holds the place while they are drawn again', () => {
    main().scrollTop = 900;
    open('/x');
    go(-1, 500);
    expect(main().scrollTop).toBe(0);
    height = 1000;
    frames();
    expect(main().scrollTop).toBe(500);
    height = 3000;
    frames();
    expect(main().scrollTop).toBe(900);
    height = 600; // the list is read again
    frames();
    height = 3000;
    frames();
    expect(main().scrollTop).toBe(900);
  });

  it('ends three seconds after the page is there, however long its scripts took', () => {
    main().scrollTop = 900;
    open('/x');
    go(-1, 500, false);
    frames(5000);
    load();
    frames(2900);
    height = 3000;
    frames(50);
    expect(main().scrollTop).toBe(900);
    frames(200);
    expect(vi.getTimerCount()).toBe(0);

    open('/x');
    go(-1, 500);
    frames(3100);
    expect(vi.getTimerCount()).toBe(0);
    height = 3000;
    frames();
    expect(main().scrollTop).toBe(0);
  });

  it('a page that is shorter now stays at its end', () => {
    main().scrollTop = 900;
    open('/x');
    go(-1, 700);
    expect(main().scrollTop).toBe(200);
    frames(3100);
    expect(main().scrollTop).toBe(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['wheel', 'touchstart', 'keydown', 'pointerdown', 'click'])('the first %s of the person ends it', (type) => {
    main().scrollTop = 900;
    open('/x');
    go(-1, 500);
    main().dispatchEvent(new Event(type, { bubbles: true }));
    height = 3000;
    frames();
    expect(main().scrollTop).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(main().style.overflowAnchor).toBe('');
  });

  it('a list that scrolls to its own row wins', () => {
    main().scrollTop = 900;
    open('/x');
    go(-1, 500);
    height = 3000;
    main().scrollTop = 1400;
    frames();
    expect(main().scrollTop).toBe(1400);

    main().scrollTop = 900;
    open('/x');
    go(-1);
    main().scrollTop = 200; // also upwards, and after the place was found
    frames();
    expect(main().scrollTop).toBe(200);
  });

  it('the next change of page ends it, and a place that was not reached yet is kept', () => {
    main().scrollTop = 900;
    open('/x');
    open('/y');
    go(-2, 500);
    go(1);
    expect(main().scrollTop).toBe(0);
    go(-1);
    expect(main().scrollTop).toBe(900);
  });

  it('a step within the page is left to the page', () => {
    main().scrollTop = 900;
    open('/x');
    go(-1);
    entries = [...entries.slice(0, 1), { url: '/devices#tab', index: 1 }];
    at = 1;
    show();
    window.dispatchEvent(new Event('hashchange'));
    main().scrollTop = 400;
    go(-1); // the router may draw the same page again
    expect(main().scrollTop).toBe(0);
  });

  it('tells two entries of one page apart, also when they have one number, and follows a filter put into the address', () => {
    entries = [{ url: '/devices#a', index: 0 }];
    show();
    window.dispatchEvent(new Event('hashchange'));
    main().scrollTop = 900;
    replaceUrl('/devices#b');
    open('/x');
    entries.push({ url: '/devices#c', index: 0 });
    at = 2;
    const from = new URL(window.location.href);
    swap('push', from, 3000, show);
    main().scrollTop = 250;
    open('/y');
    go(-1);
    expect(main().scrollTop).toBe(250);
    go(-1);
    go(-1);
    expect(window.location.hash).toBe('#b');
    expect(main().scrollTop).toBe(900);
  });

  /** Back or Forward whose page is still on its way, and is then given up. */
  const goAndStop = (by: number) => {
    at += by;
    show();
    const gone = new AbortController();
    document.dispatchEvent(Object.assign(new Event('astro:before-preparation'), { navigationType: 'traverse', signal: gone.signal }));
    return () => gone.abort();
  };

  it('a Back that was taken back at once leaves nothing behind: the next places go to the right entry', () => {
    open('/devices/1#a');
    goAndStop(-1)();
    at += 1;
    show(); // within the page, so the router loads nothing
    window.dispatchEvent(new Event('hashchange'));
    main().scrollTop = 200;
    window.history.replaceState(window.history.state, '', '/devices/1#b');
    window.dispatchEvent(new Event('hashchange'));
    main().scrollTop = 600;
    open('/x');
    go(-1);
    expect(window.location.hash).toBe('#b');
    expect(main().scrollTop).toBe(600);
  });

  it('a link pressed while Back still loads keeps the place for the page on screen', () => {
    open('/a');
    main().scrollTop = 600;
    goAndStop(-1)();
    // The address is the one of /devices, the page on screen /a.
    entries = [entries[0]!, { url: '/b', index: 1 }];
    at = 1;
    swap('push', new URL('/a', window.location.origin), 3000, show);
    load();
    go(-1);
    expect(main().scrollTop).toBe(0);
  });

  it('Back and at once Forward draws the same page again, where it stood', () => {
    open('/devices/1');
    main().scrollTop = 600;
    goAndStop(-1)();
    go(1);
    expect(main().scrollTop).toBe(600);
  });

  it('an address that a page rewrote without a word is learned with the next scroll', () => {
    open('/new');
    window.history.replaceState(window.history.state, '', '/p/7#tab');
    entries[at]!.url = '/p/7#tab';
    main().scrollTop = 600;
    main().dispatchEvent(new Event('scroll'));
    go(-1);
    go(1);
    expect(main().scrollTop).toBe(600);
  });

  it('goes on over a page without the frame, whose link to the content is another one', () => {
    main().scrollTop = 900;
    open('/remote/terminal/1', 500);
    expect(keepMainPlace()).toBe(stop); // started again by the next link: still the one
    go(-1);
    expect(main().scrollTop).toBe(900);
  });

  it('keeps the last 50 pages', () => {
    for (let n = 0; n < 51; n += 1) {
      main().scrollTop = 100 + n;
      open(`/p/${n}`);
    }
    // With the one that is left now these are 50: /p/1 to /p/50.
    go(-49);
    expect(main().scrollTop).toBe(102);
    go(-1);
    expect(main().scrollTop).toBe(0);
  });

  it('does not move the focus, and a page without the frame is left alone', () => {
    main().scrollTop = 900;
    open('/x');
    go(-1);
    expect(document.activeElement).toBe(document.body);
    main().remove();
    expect(() => { frames(); document.dispatchEvent(new Event('astro:before-swap')); }).not.toThrow();
  });

  describe('a page with a box of its own that scrolls', () => {
    /** How long the list in the box is, in a box of 500 px. */
    let rows = 0;
    const box = () => document.querySelector<HTMLElement>('[data-main-place]')!;
    const addBox = (long: number) => {
      const el = document.createElement('div');
      el.setAttribute('data-main-place', '');
      rows = long;
      let at = 0;
      Object.defineProperties(el, {
        clientHeight: { value: 500 },
        scrollHeight: { get: () => rows },
        scrollTop: { get: () => (at = Math.min(at, Math.max(0, rows - 500))), set: (to: number) => { at = Math.max(0, Math.min(to, rows - 500)); } },
      });
      main().append(el);
    };

    it('comes back to where the box stood, once it is there and long enough', () => {
      addBox(3000);
      box().scrollTop = 900;
      open('/devices/1', 500);
      go(-1, 500);
      frames(1000); // the page draws its box late
      addBox(500);
      frames();
      expect(box().scrollTop).toBe(0);
      rows = 3000;
      frames();
      expect(box().scrollTop).toBe(900);
      expect(box().style.overflowAnchor).toBe('none');
      // Drawn anew, as the list of another state.
      box().remove();
      addBox(3000);
      frames();
      expect(box().scrollTop).toBe(900);
      frames(3000);
      expect(vi.getTimerCount()).toBe(0);
      expect(box().style.overflowAnchor).toBe('');
    });

    it('keeps both places where the page and its box scroll, and a page opened anew starts at its top', () => {
      addBox(3000);
      main().scrollTop = 200;
      box().scrollTop = 900;
      open('/x');
      addBox(3000);
      frames();
      expect(box().scrollTop).toBe(0);
      go(-1);
      addBox(3000);
      frames();
      expect(main().scrollTop).toBe(200);
      expect(box().scrollTop).toBe(900);
    });

    it.each(['wheel', 'touchstart', 'keydown', 'pointerdown', 'click'])('the first %s of the person ends it', (type) => {
      addBox(3000);
      box().scrollTop = 900;
      open('/x');
      go(-1);
      addBox(500);
      frames();
      box().dispatchEvent(new Event(type, { bubbles: true }));
      rows = 3000;
      frames();
      expect(box().scrollTop).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(box().style.overflowAnchor).toBe('');
    });

    it('a box that the page scrolls to a row of its own wins', () => {
      addBox(3000);
      box().scrollTop = 900;
      open('/x');
      go(-1);
      addBox(3000);
      frames();
      box().scrollTop = 1400;
      frames();
      expect(box().scrollTop).toBe(1400);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('of the page and its box, the one that is scrolled by the page does not end it for the other', () => {
      addBox(3000);
      main().scrollTop = 200;
      box().scrollTop = 900;
      open('/x');
      go(-1);
      addBox(500);
      frames();
      main().scrollTop = 50; // also what a browser does when the page is squeezed for a moment
      frames();
      rows = 3000;
      frames();
      expect(box().scrollTop).toBe(900);
      expect(main().scrollTop).toBe(50);
      expect(main().style.overflowAnchor).toBe('');
    });

    it('three seconds after the page is there it ends, also when the box never came', () => {
      addBox(3000);
      box().scrollTop = 900;
      open('/x');
      go(-1);
      frames(3100);
      expect(vi.getTimerCount()).toBe(0);
      addBox(3000);
      frames();
      expect(box().scrollTop).toBe(0);
    });

    it('is each box of the tickets page that scrolls: the list, the archive and the review queue', () => {
      const source = readFileSync(join(process.cwd(), 'src/components/tickets/TicketsPage.tsx'), 'utf8');
      expect(source).toMatch(/data-main-place=""[^>]*data-testid="tickets-queue-scroll"/);
      expect(source.match(/data-main-place=""/g)).toHaveLength(source.match(/overflow-y-auto/g)!.length);
    });
  });

  it('is started by the part of the frame that stays from page to page', () => {
    expect(readFileSync(join(process.cwd(), 'src/components/layout/SkipLink.tsx'), 'utf8')).toMatch(/useEffect\(\(\) => \{ keepMainPlace\(\); \}, \[\]\)/);
  });
});
