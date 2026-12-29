// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({})) }));

import { HomeTab } from '../home/HomeTab';
import { resetOsAccountForTests } from '../home/osAccount';
import { setUiContext } from '../i18n/uiContext';
import { CapabilitiesContext } from './capabilities';
import { ShellIdentityContext } from './identity';
import { ShellNavContext, type ShellView } from './nav';
import { ShellHeader } from './ShellHeader';
import { availableTabs, type AssistCapabilities } from './tabs';

/*
 * #13240 W01 Task 7: keyboard, forced colours and token hygiene for the main
 * window. The real-device checks (screen readers, the 360×520 window) are
 * listed in the PR as not verified here.
 */

const CAPS: AssistCapabilities = { assistant: 'on', requests: 'on', files: true, computer: true, firstTab: 'home' };

function Shell() {
  const [tab, setTab] = useState<ShellView>('home');
  const tabs = availableTabs(CAPS).map((d) => ({ key: d.id, label: d.id }));
  return (
    <CapabilitiesContext.Provider value={CAPS}>
      <ShellIdentityContext.Provider value={{ identity: null, logoUrl: null, locale: 'en' }}>
        <ShellNavContext.Provider value={{ tab, go: setTab }}>
          <ShellHeader tabs={tabs} value={tab} onSelect={(k) => setTab(k as ShellView)} band={<div />} />
          {tab === 'home' && <HomeTab />}
        </ShellNavContext.Provider>
      </ShellIdentityContext.Provider>
    </CapabilitiesContext.Provider>
  );
}

/** Elements Tab reaches, in DOM order (jsdom has no layout, so DOM order is the Tab order). */
function tabStops(root: HTMLElement): HTMLElement[] {
  const all = root.querySelectorAll<HTMLElement>('button, a[href], input, textarea, select, [tabindex]');
  return [...all].filter((el) => !el.hasAttribute('disabled') && el.tabIndex >= 0);
}

beforeEach(() => {
  resetOsAccountForTests();
  act(() => setUiContext({ locale: 'en' }));
});
afterEach(() => act(() => setUiContext(null)));

describe('keyboard', () => {
  it('every tab and tile is reachable by keyboard in visual order', () => {
    const { container } = render(<Shell />);
    const stops = tabStops(container);
    const tablist = screen.getByRole('tablist');
    const tiles = [...container.querySelectorAll<HTMLElement>('.ws-tile')];

    // One stop for the tab strip (the selected tab), then the tiles in order.
    const selected = within(tablist).getByRole('tab', { selected: true });
    expect(stops).toContain(selected);
    expect(tiles).toHaveLength(3);
    const at = (el: HTMLElement) => stops.indexOf(el);
    expect(tiles.every((tile) => at(tile) > at(selected))).toBe(true);
    expect(tiles.map(at)).toEqual([...tiles.map(at)].sort((a, b) => a - b));

    // No positive tabindex anywhere reorders Tab.
    expect(container.querySelectorAll('[tabindex]:not([tabindex="0"]):not([tabindex="-1"])')).toHaveLength(0);

    // The arrow keys reach every tab from the tab stop.
    const tabs = within(tablist).getAllByRole('tab');
    selected.focus();
    const reached = new Set<string>();
    for (let i = 0; i < tabs.length; i++) {
      reached.add(document.activeElement?.textContent ?? '');
      fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowRight' });
    }
    expect(reached.size).toBe(tabs.length);
  });

  it('the tab bar exposes role=tablist with one selected tab', () => {
    render(<Shell />);
    const tablists = screen.getAllByRole('tablist');
    expect(tablists).toHaveLength(1);
    const tabs = within(tablists[0]).getAllByRole('tab');
    expect(tabs.length).toBeGreaterThan(1);
    expect(tabs.filter((t) => t.getAttribute('aria-selected') === 'true')).toHaveLength(1);
  });
});

// ---- Stylesheet and source scans ---------------------------------------

const css = import.meta.glob('../styles/shell.css', { query: '?raw', import: 'default', eager: true }) as Record<
  string,
  string
>;
const shellCss = Object.values(css)[0] ?? '';

const sources = import.meta.glob(
  ['../home/*.tsx', '../shell/*.tsx', '../welcome/*.tsx', '../assistant/*.tsx', '../computer/*.tsx', '../shell/*.ts', '../home/*.ts', '../computer/*.ts'],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>;

/** The bodies of every `@media (forced-colors: active)` block. */
function forcedColorBlocks(text: string): string {
  const out: string[] = [];
  const re = /@media\s*\(forced-colors:\s*active\)\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < text.length && depth > 0) {
      if (text[i] === '{') depth++;
      if (text[i] === '}') depth--;
      i++;
    }
    out.push(text.slice(start, i - 1));
  }
  return out.join('\n');
}

describe('stylesheet', () => {
  it('forced-colors: band, tiles and focus rings use system colours', () => {
    expect(shellCss.length).toBeGreaterThan(0);
    const blocks = forcedColorBlocks(shellCss);
    expect(blocks).toMatch(/\.ws-band\b/);
    expect(blocks).toMatch(/\.ws-tile\b/);
    expect(blocks).toMatch(/:focus-visible/);
    // System colour keywords, never a brand or token colour, inside the block.
    expect(blocks).toMatch(/\b(CanvasText|ButtonText|Highlight|Canvas|ButtonFace)\b/);
    expect(blocks).not.toMatch(/var\(--ws-(band|accent|brand)/);
  });

  it('the main window has a visible focus ring', () => {
    expect(shellCss).toMatch(/\.ws-tile:focus-visible[^{]*\{[^}]*outline:/);
  });

  // The logo, the band text, the tabs and each tab's content start on one left
  // edge at every window width (the mockups), so they share one gutter.
  it.each([
    '.ws-shell-titlebar',
    '.ws-shell-tabs',
    '.ws-band-body',
    '.ws-files-bar',
    '.ws-computer',
    '.ws-home-grid',
    '.ws-welcome-body',
  ])('%s uses the shell gutter', (selector) => {
    const esc = selector.replace(/[.-]/g, (c) => `\\${c}`);
    const rule = new RegExp(`(^|\\n)${esc}\\s*\\{([^}]*)\\}`).exec(shellCss);
    expect(rule, selector).not.toBeNull();
    expect(rule![2]).toMatch(/padding:[^;]*var\(--ws-shell-gutter\)/);
  });

  it('nothing in the shell stylesheet reorders content visually', () => {
    expect(shellCss).not.toMatch(/(^|[\s;{])order\s*:/);
    expect(shellCss).not.toMatch(/(row|column)-reverse/);
  });
});

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function colourOffences(source: string): string[] {
  const text = stripComments(source);
  const out: string[] = [];
  if (/--helper-/.test(text)) out.push('--helper-*');
  if (/['"`]#[0-9a-fA-F]{3,8}\b/.test(text)) out.push('hex colour');
  if (/\b(rgba?|hsla?)\(/.test(text)) out.push('colour function');
  if (/style=\{\{[^}]*\b(color|background|backgroundColor|borderColor|fill|stroke)\s*:/.test(text)) {
    out.push('inline colour style');
  }
  return out;
}

describe('sources', () => {
  // Paths relative to src/ ("./x" is this folder), comments stripped: issue
  // numbers like #13240 in a comment are not colours.
  const entries = Object.entries(sources)
    .filter(([path]) => !/\.test\.tsx?$/.test(path))
    .map(([path, text]) => [
      path.replace(/^\.\//, 'shell/').replace(/^\.\.\//, ''),
      text,
    ]);

  it('scans the shell, home, welcome, assistant and computer folders', () => {
    for (const dir of ['home', 'shell', 'welcome', 'assistant', 'computer']) {
      expect(entries.some(([path]) => path.startsWith(`${dir}/`))).toBe(true);
    }
  });

  it('the scan catches what it is meant to', () => {
    expect(colourOffences("<b style={{ color: 'red' }} />")).toContain('inline colour style');
    expect(colourOffences("const c = '#1D4ED8';")).toContain('hex colour');
    expect(colourOffences('const c = "rgb(1, 2, 3)";')).toContain('colour function');
    expect(colourOffences("const v = 'var(--helper-border)';")).toContain('--helper-*');
    expect(colourOffences("const n = 1; // #13240\n<p className=\"ws-x\" />")).toEqual([]);
  });

  it('no component under src/home, src/shell, src/welcome, src/assistant, src/computer uses an inline colour or a --helper-* variable', () => {
    const offenders = entries.flatMap(([path, text]) => colourOffences(text).map((o) => `${path}: ${o}`));
    expect(offenders).toEqual([]);
  });
});
