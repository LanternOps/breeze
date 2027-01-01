// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withoutDisabledPageMark } from '../lib/visibilityGate';

/**
 * Runs the layout's own bundled <script> against the markup it binds to. An .astro file has no unit-testable
 * render here (see PortalLayout.test.ts), so the script is read out of the source, stripped of its types and run.
 */
const SOURCE = readFileSync(join(__dirname, 'PortalLayout.astro'), 'utf8');

const MENU = `
  <main id="page">
    <div role="status" data-portal-page-off>That page isn't switched on.</div>
    <input id="elsewhere" />
  </main>
  <details data-portal-menu>
    <summary>Menu</summary>
    <div data-portal-menu-backdrop></div>
    <nav><a href="#invoices"><span id="label">Invoices</span></a></nav>
  </details>`;

const menu = () => document.querySelector<HTMLDetailsElement>('[data-portal-menu]')!;
const button = () => menu().querySelector<HTMLElement>('summary')!;
const pageLoad = () => document.dispatchEvent(new Event('astro:page-load'));
const openMenu = () => { menu().open = true; };
const escape = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
const click = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

beforeAll(() => {
  const script = SOURCE.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
  expect(script).not.toBe('');
  const code = ts.transpile(script.replace(/^\s*import [^;]+;/gm, ''), {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
  });
  // Module scripts run once per document; the router announces each later page with astro:page-load.
  new Function('withoutDisabledPageMark', code)(withoutDisabledPageMark);
});

beforeEach(() => {
  window.history.replaceState(null, '', '/quotes');
  document.body.innerHTML = MENU;
  pageLoad();
});

describe('phone menu', () => {
  it('closes on Escape and gives the focus back to the button', () => {
    openMenu();
    escape();
    expect(menu().open).toBe(false);
    expect(document.activeElement).toBe(button());
  });

  it('leaves the focus alone when Escape is pressed with the menu closed', () => {
    const field = document.querySelector<HTMLInputElement>('#elsewhere')!;
    field.focus();
    escape();
    expect(document.activeElement).toBe(field);
  });

  it('closes on a tap beside it and gives the focus back to the button', () => {
    openMenu();
    click(menu().querySelector('[data-portal-menu-backdrop]')!);
    expect(menu().open).toBe(false);
    expect(document.activeElement).toBe(button());
  });

  it('closes after a choice, also when the choice is the page that is already open', () => {
    openMenu();
    click(menu().querySelector('#label')!);
    expect(menu().open).toBe(false);
  });

  it('stays open on a tap between the entries', () => {
    openMenu();
    click(menu().querySelector('nav')!);
    expect(menu().open).toBe(true);
  });

  it('works on the next page too, and is bound once however often a page announces itself', () => {
    document.body.innerHTML = MENU;
    pageLoad();
    pageLoad();
    openMenu();
    click(menu().querySelector('[data-portal-menu-backdrop]')!);
    expect(menu().open).toBe(false);
    openMenu();
    escape();
    expect(menu().open).toBe(false);
  });

  it('covers the page with the surface that takes the tap, under the button and the entries', () => {
    const details = SOURCE.match(/<details[\s\S]*?<nav[^>]*>/)?.[0] ?? '';
    expect(details).toContain('data-portal-menu');
    expect(details).toMatch(/<summary class="relative z-30/);
    expect(details).toMatch(/<div data-portal-menu-backdrop aria-hidden="true" class="fixed inset-0 z-20/);
    expect(details).toMatch(/<nav class="absolute[^"]*z-30/);
  });
});

describe('the "not switched on" line', () => {
  it('puts the text in again after loading, because a screen reader announces only a change', () => {
    vi.useFakeTimers();
    try {
      window.history.replaceState(null, '', '/quotes?notice=page-off');
      const line = document.querySelector('[data-portal-page-off]')!;
      pageLoad();
      expect(line.textContent).toBe('');
      vi.runAllTimers();
      expect(line.textContent).toBe("That page isn't switched on.");
    } finally {
      vi.useRealTimers();
    }
  });

  it('is read once: the mark leaves the address, the router state stays', () => {
    window.history.replaceState({ index: 3, scrollX: 0, scrollY: 0 }, '', '/quotes?notice=page-off');
    pageLoad();
    expect(window.location.pathname + window.location.search).toBe('/quotes');
    expect(window.history.state).toEqual({ index: 3, scrollX: 0, scrollY: 0 });
  });

  it('leaves every other address as it is', () => {
    window.history.replaceState(null, '', '/invoices?page=2');
    pageLoad();
    expect(window.location.search).toBe('?page=2');
  });

  it('renders the shared sentence, from the mark on the address, ahead of the page content', () => {
    expect(SOURCE).toContain('const pageOff = arrivedFromDisabledPage(Astro.url);');
    expect(SOURCE).toMatch(/\{pageOff && \(\s*<Notice[^>]*data-testid="portal-page-off"[^>]*>\{DISABLED_PAGE_NOTICE\}<\/Notice>/);
    expect(SOURCE.indexOf('data-testid="portal-page-off"')).toBeLessThan(SOURCE.indexOf('<slot />'));
  });
});
