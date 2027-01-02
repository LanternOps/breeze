import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The tabs have their own suites; stub them so this suite tests only the
// tab shell and URL sync (and makes no network calls).
vi.mock('./ConnectionsTab', () => ({ default: () => <div data-testid="connections-tab-stub" /> }));
vi.mock('./DeprecationsTab', () => ({ default: () => <div data-testid="deprecations-tab-stub" /> }));
vi.mock('./HealthTab', () => ({ default: () => <div data-testid="health-tab-stub" /> }));

import SystemPage, { parseSystemTab } from './SystemPage';

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/system');
  // jsdom has no layout; without a width the strip puts its tabs under More.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('parseSystemTab', () => {
  it('defaults to connections and accepts only known tabs', () => {
    expect(parseSystemTab(null)).toBe('connections');
    expect(parseSystemTab(undefined)).toBe('connections');
    expect(parseSystemTab('connections')).toBe('connections');
    expect(parseSystemTab('deprecations')).toBe('deprecations');
    expect(parseSystemTab('health')).toBe('health');
    expect(parseSystemTab('DEPRECATIONS')).toBe('connections');
    expect(parseSystemTab('<script>')).toBe('connections');
  });
});

describe('SystemPage', () => {
  it('draws the shared tab strip: arrow keys move, and the open tab names its panel', () => {
    render(<SystemPage />);
    const first = screen.getByRole('tab', { name: 'Connections' });
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', first.id);
    expect(first).toHaveAttribute('aria-controls', screen.getByRole('tabpanel').id);
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Deprecations' })).toHaveFocus();
  });

  it('renders the page title and opens Connections by default', () => {
    render(<SystemPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'System' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Connections' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Deprecations' }).getAttribute('aria-selected')).toBe('false');
    expect(screen.getByTestId('connections-tab-stub')).toBeTruthy();
    expect(screen.queryByTestId('deprecations-tab-stub')).toBeNull();
  });

  const openTab = () => screen.getByRole('tab', { selected: true }).textContent;
  const at = () => window.location.pathname + window.location.search + window.location.hash;

  it('opens the tab named after #, and an unknown name opens Connections', () => {
    window.history.replaceState(null, '', '/admin/system#health');
    const { unmount } = render(<SystemPage />);
    expect(openTab()).toBe('Health');
    expect(screen.getByTestId('health-tab-stub')).toBeTruthy();
    unmount();
    window.history.replaceState(null, '', '/admin/system#top');
    render(<SystemPage />);
    expect(openTab()).toBe('Connections');
  });

  it.each([
    ['?tab=deprecations', 'Deprecations', '#deprecations'],
    ['?orgId=abc&tab=health', 'Health', '?orgId=abc#health'],
    ['?tab=connections', 'Connections', ''],
    ['?tab=nothing', 'Connections', ''],
    // The newer form counts.
    ['?tab=deprecations#health', 'Health', '#health'],
    ['?tab=deprecations#top', 'Deprecations', '#deprecations'],
  ])('an old link with %s opens %s, and the address is rewritten in place', (old, tab, address) => {
    window.history.replaceState({ index: 3 }, '', `/admin/system${old}`);
    const entries = window.history.length;
    render(<SystemPage initialTab={parseSystemTab(new URLSearchParams(window.location.search).get('tab'))} />);
    expect(openTab()).toBe(tab);
    expect(at()).toBe(`/admin/system${address}`);
    expect(window.history.length).toBe(entries);
    // The router's own state of the entry stays.
    expect(window.history.state).toMatchObject({ index: 3 });
  });

  it('switching tabs swaps the panel and writes the tab after #', () => {
    window.history.replaceState(null, '', '/admin/system?orgId=abc');
    render(<SystemPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Deprecations' }));
    expect(screen.getByTestId('deprecations-tab-stub')).toBeTruthy();
    expect(at()).toBe('/admin/system?orgId=abc#deprecations');
    fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
    expect(screen.getByTestId('connections-tab-stub')).toBeTruthy();
    expect(at()).toBe('/admin/system?orgId=abc#connections');
  });

  it('Back and Forward change the tab, also after an old link and to an address without a tab', () => {
    window.history.replaceState(null, '', '/admin/system?tab=health');
    render(<SystemPage initialTab="health" />);
    const go = (hash: string) => act(() => {
      window.history.replaceState(null, '', `/admin/system${hash}`);
      window.dispatchEvent(new Event('hashchange'));
    });
    go('#deprecations');
    expect(openTab()).toBe('Deprecations');
    go('');
    expect(openTab()).toBe('Connections');
  });

  it('links the tabpanel to the selected tab for assistive tech', () => {
    window.history.replaceState(null, '', '/admin/system#deprecations');
    render(<SystemPage />);
    const panel = screen.getByRole('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe('system-tab-deprecations');
    expect(screen.getByRole('tablist').getAttribute('aria-label')).toBe('System sections');
  });
});
