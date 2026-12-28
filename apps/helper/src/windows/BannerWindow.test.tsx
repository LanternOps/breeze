// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BannerWindow, markBannerWindow, type BannerPayload, type BannerWindowApi } from './BannerWindow';

// #13047: the session banner window is created and sent `banner-show` in the
// same breath, before its page has mounted and started listening. The page
// must pull the label it should show, or it stays an empty box.

const shown: BannerPayload = { label: 'Billy is connected', startedAt: Date.now() };

function fakeApi(initial: BannerPayload | null, pull?: Promise<BannerPayload | null>) {
  let push: ((p: BannerPayload) => void) | undefined;
  const api: BannerWindowApi = {
    getBanner: vi.fn(() => pull ?? Promise.resolve(initial)),
    listen: vi.fn(async (cb: (p: BannerPayload) => void) => {
      push = cb;
      return () => {};
    }),
  };
  return { api, push: (p: BannerPayload) => act(() => push?.(p)) };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('BannerWindow', () => {
  it('shows the label when banner-show fired before the page mounted', async () => {
    // The event already went out: listen() never delivers it. Only the pull can.
    const { api } = fakeApi(shown);
    render(<BannerWindow api={api} />);
    await flush();
    expect(screen.getByText('Billy is connected')).toBeInTheDocument();
    expect(api.getBanner).toHaveBeenCalledTimes(1);
  });

  it('renders nothing when there is no banner to show (hidden before mount)', async () => {
    const { api } = fakeApi(null);
    const { container } = render(<BannerWindow api={api} />);
    await flush();
    expect(container).toBeEmptyDOMElement();
  });

  it('a later banner-show updates the label', async () => {
    const { api, push } = fakeApi(shown);
    render(<BannerWindow api={api} />);
    await flush();
    push({ label: 'Alice is connected', startedAt: shown.startedAt });
    expect(screen.getByText('Alice is connected')).toBeInTheDocument();
    expect(screen.queryByText('Billy is connected')).not.toBeInTheDocument();
  });

  it('an event that lands before a slow pull resolves is not overwritten by it', async () => {
    let resolvePull!: (p: BannerPayload | null) => void;
    const pull = new Promise<BannerPayload | null>((r) => { resolvePull = r; });
    const { api, push } = fakeApi(null, pull);
    render(<BannerWindow api={api} />);
    await flush();
    push({ label: 'Alice is connected', startedAt: shown.startedAt });
    await act(async () => { resolvePull(shown); await pull; });
    expect(screen.getByText('Alice is connected')).toBeInTheDocument();
    expect(screen.queryByText('Billy is connected')).not.toBeInTheDocument();
  });

  it('unmounting before the listener is registered still unregisters it', async () => {
    const unlisten = vi.fn();
    let resolveListen!: (fn: () => void) => void;
    const api: BannerWindowApi = {
      getBanner: vi.fn(async () => null),
      listen: vi.fn(() => new Promise<() => void>((r) => { resolveListen = r; })),
    };
    const { unmount } = render(<BannerWindow api={api} />);
    unmount();
    await act(async () => { resolveListen(unlisten); await Promise.resolve(); });
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('a failed pull leaves the window waiting for the event instead of throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api, push } = fakeApi(null, Promise.reject(new Error('no ipc')));
    render(<BannerWindow api={api} />);
    await flush();
    push(shown);
    expect(screen.getByText('Billy is connected')).toBeInTheDocument();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

// Read as source text (a plain `?raw` import of CSS is emptied by vitest).
const stylesCss = Object.values(
  import.meta.glob('../styles.css', { query: '?raw', import: 'default', eager: true }) as Record<string, string>,
)[0] ?? '';

describe('banner window transparency', () => {
  let style: HTMLStyleElement | undefined;
  afterEach(() => {
    style?.remove();
    document.documentElement.className = '';
    document.body.innerHTML = '';
  });

  function loadStyles() {
    expect(stylesCss.length).toBeGreaterThan(1000);
    style = document.createElement('style');
    style.textContent = stylesCss;
    document.head.appendChild(style);
    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);
  }

  // jsdom does not resolve var(), so getComputedStyle reports the canvas
  // colour as transparent too. Resolve the cascade by hand instead: among the
  // top-level rules that match the element and set a background, the winner
  // is the highest specificity, then the latest in source order.
  function specificity(selector: string): number {
    const s = selector.replace(/::?[a-z-]+\(.*?\)|::[a-z-]+/g, '');
    const ids = (s.match(/#[\w-]+/g) ?? []).length;
    const classes = (s.match(/\.[\w-]+|\[[^\]]+\]|:[a-z-]+/g) ?? []).length;
    const types = (s.replace(/#[\w-]+|\.[\w-]+|\[[^\]]+\]|:[a-z-]+/g, ' ').match(/[a-z][\w-]*/gi) ?? []).length;
    return ids * 10_000 + classes * 100 + types;
  }

  function winningBackground(el: Element): string | null {
    let best: { spec: number; order: number; value: string } | null = null;
    Array.from(style!.sheet!.cssRules).forEach((rule, order) => {
      if (!(rule instanceof CSSStyleRule)) return;
      const value = rule.style.getPropertyValue('background') || rule.style.getPropertyValue('background-color');
      if (!value) return;
      for (const selector of rule.selectorText.split(',').map((x) => x.trim())) {
        let matches = false;
        try { matches = el.matches(selector); } catch { /* selector jsdom cannot parse */ }
        if (!matches) continue;
        const spec = specificity(selector);
        if (!best || spec > best.spec || (spec === best.spec && order >= best.order)) best = { spec, order, value };
      }
    });
    return best ? (best as { value: string }).value : null;
  }

  it('control: without the banner marker, html and body keep the canvas background', () => {
    loadStyles();
    expect(winningBackground(document.documentElement)).toBe('var(--ws-canvas)');
    expect(winningBackground(document.body)).toBe('var(--ws-canvas)');
  });

  it('the banner window makes html and body transparent', () => {
    loadStyles();
    markBannerWindow(document);
    expect(winningBackground(document.documentElement)).toBe('transparent');
    expect(winningBackground(document.body)).toBe('transparent');
  });

  it('the marker goes on the document element, not only the mount node', () => {
    loadStyles();
    markBannerWindow(document);
    expect(document.documentElement.classList.length).toBeGreaterThan(0);
  });
});
