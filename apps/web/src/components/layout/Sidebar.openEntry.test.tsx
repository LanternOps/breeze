import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// After loading, the open page's entry could lie half under the block at the
// menu's lower edge. It is brought whole into view, and nothing else moves.

const state = vi.hoisted(() => ({
  user: { isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }] },
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })),
  useAuthStore: Object.assign(
    (selector: (s: { user: typeof state.user }) => unknown) => selector({ user: state.user }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../stores/uiStore', () => ({
  useUiStore: () => ({ isMobileMenuOpen: false, closeMobileMenu: vi.fn() }),
}));
vi.mock('../extensions/useExtensionNavigation', () => ({ useExtensionNavigation: () => [] }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner' }) }));
vi.mock('./BrandHeader', () => ({ default: () => null }));

import Sidebar from './Sidebar';

const NAV_TOP = 64;
const NAV_HEIGHT = 500;
const ROW = 36;
/** Where the open entry starts inside the menu's content. */
let entryAt = 0;
let sheet: HTMLStyleElement;

const isNav = (el: Element) => el.getAttribute('data-tour') === 'sidebar-nav';
const isOpenEntry = (el: Element) => el.matches('nav a[aria-current="page"]');
const box = (top: number, height: number) =>
  ({ top, height, bottom: top + height, left: 0, right: 256, width: 256, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
const nav = () => document.querySelector<HTMLElement>('nav[data-tour="sidebar-nav"]')!;
const entry = () => nav().querySelector('a[aria-current="page"]')!.getBoundingClientRect();

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('sidebar-mode', 'open');
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  sheet = document.createElement('style');
  sheet.textContent = '.overflow-y-auto { overflow-y: auto; }';
  document.head.append(sheet);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (isNav(this)) return box(NAV_TOP, NAV_HEIGHT);
    if (isOpenEntry(this)) return box(NAV_TOP + entryAt - this.closest('nav')!.scrollTop, ROW);
    return box(0, 0);
  });
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) { return isNav(this) ? NAV_HEIGHT : 0; });
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) { return isNav(this) ? 1400 : 0; });
});

afterEach(() => {
  sheet.remove();
  vi.restoreAllMocks();
});

const wholeInView = () => entry().top >= NAV_TOP && entry().bottom <= NAV_TOP + NAV_HEIGHT;

describe('Sidebar: the open entry after loading', () => {
  it('is scrolled whole into view when the lower block cuts it', () => {
    entryAt = NAV_HEIGHT - ROW / 2;
    render(<Sidebar currentPath="/contracts" />);
    expect(nav().scrollTop).toBeGreaterThan(0);
    expect(wholeInView()).toBe(true);
    expect(document.documentElement.scrollTop).toBe(0);
  });

  it('leaves the menu alone when the entry is whole in view', () => {
    entryAt = NAV_HEIGHT - ROW;
    render(<Sidebar currentPath="/contracts" />);
    expect(nav().scrollTop).toBe(0);
  });

  it('looks again once an area has finished opening', () => {
    entryAt = 100;
    render(<Sidebar currentPath="/contracts" />);
    entryAt = 700;
    fireEvent.transitionEnd(nav().querySelector('.nav-section-content')!);
    expect(wholeInView()).toBe(true);
  });

  it.each([
    ['wheel', () => fireEvent.wheel(nav())],
    ['touch', () => fireEvent.touchStart(nav())],
    ['pointer', () => fireEvent.pointerDown(nav())],
    ['focus', () => fireEvent.focusIn(nav().querySelector('a')!)],
    ['page change', () => act(() => { document.dispatchEvent(new Event('astro:before-swap')); })],
  ])('does not move the menu any more after: %s', (_name, takeOver) => {
    entryAt = 100;
    render(<Sidebar currentPath="/contracts" />);
    takeOver();
    entryAt = 700;
    fireEvent.transitionEnd(nav().querySelector('.nav-section-content')!);
    expect(nav().scrollTop).toBe(0);
  });

  it('does not scroll to an entry inside a shut area', () => {
    localStorage.setItem('sidebar-mode', 'open');
    entryAt = 700;
    const view = render(<Sidebar currentPath="/contracts" />);
    const area = nav().querySelector('a[aria-current="page"]')!.closest('[data-testid^="nav-section-"]')!;
    fireEvent.click(area.querySelector('button')!);
    view.unmount();
    render(<Sidebar currentPath="/contracts" />);
    expect(nav().querySelector('a[aria-current="page"]')!.closest('[inert]')).not.toBeNull();
    expect(nav().scrollTop).toBe(0);
  });
});
