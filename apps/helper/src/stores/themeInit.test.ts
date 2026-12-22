// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initTheme } from '../lib/theme';
import * as theme from '../lib/theme';

type Listener = (e: { matches: boolean }) => void;

function mockOs(dark: boolean) {
  const listeners = new Set<Listener>();
  const mql = {
    matches: dark,
    media: '(prefers-color-scheme: dark)',
    addEventListener: (_: string, l: Listener) => listeners.add(l),
    removeEventListener: (_: string, l: Listener) => listeners.delete(l),
  };
  window.matchMedia = vi.fn((q: string) =>
    q === '(prefers-color-scheme: dark)' ? mql : { matches: false, media: q, addEventListener() {}, removeEventListener() {} },
  ) as unknown as typeof window.matchMedia;
  return {
    flip(next: boolean) {
      mql.matches = next;
      listeners.forEach((l) => l({ matches: next }));
    },
    listenerCount: () => listeners.size,
  };
}

const attr = () => document.documentElement.getAttribute('data-theme');

describe('initTheme', () => {
  const original = window.matchMedia;
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
  });
  afterEach(() => {
    window.matchMedia = original;
  });

  it('is light when the OS is light', () => {
    mockOs(false);
    initTheme();
    expect(attr()).not.toBe('dark');
  });

  it('is dark when the OS is dark', () => {
    mockOs(true);
    initTheme();
    expect(attr()).toBe('dark');
  });

  it('initTheme follows the OS and ignores a stored ws-theme', () => {
    localStorage.setItem('ws-theme', 'dark');
    mockOs(false);
    initTheme();
    expect(attr()).not.toBe('dark');
    expect(localStorage.getItem('ws-theme')).toBeNull();
  });

  it('follows a change of the OS setting until unsubscribed', () => {
    const os = mockOs(false);
    const stop = initTheme();
    os.flip(true);
    expect(attr()).toBe('dark');
    os.flip(false);
    expect(attr()).not.toBe('dark');
    stop();
    expect(os.listenerCount()).toBe(0);
    os.flip(true);
    expect(attr()).not.toBe('dark');
  });

  it('tells the caller after each OS change, once the new theme is applied', () => {
    const os = mockOs(false);
    const seen: (string | null)[] = [];
    initTheme(() => seen.push(attr()));
    os.flip(true);
    os.flip(false);
    expect(seen).toEqual(['dark', null]);
  });

  it('is light, and does not throw, without matchMedia', () => {
    // @ts-expect-error the webview always has it; a test runtime may not
    window.matchMedia = undefined;
    expect(() => initTheme()()).not.toThrow();
    expect(attr()).not.toBe('dark');
  });

  it('has no manual theme switch', () => {
    expect('setTheme' in theme).toBe(false);
  });
});
