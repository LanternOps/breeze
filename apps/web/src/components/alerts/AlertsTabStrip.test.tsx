import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { i18n, loadLocale } from '@/lib/i18n';

const ml = vi.hoisted(() => ({ disabled: false }));
vi.mock('../../hooks/useMlFeatureFlags', () => ({
  useMlFeatureFlags: () => ({ isDisabled: () => ml.disabled }),
}));

import AlertsTabStrip from './AlertsTabStrip';

describe('AlertsTabStrip', () => {
  beforeEach(async () => {
    ml.disabled = false;
    await i18n.changeLanguage('en');
  });

  afterEach(async () => {
    await act(() => i18n.changeLanguage('en'));
  });

  it('localizes all alert section tabs in Brazilian Portuguese', async () => {
    await loadLocale('pt-BR');
    await act(() => i18n.changeLanguage('pt-BR'));

    render(<AlertsTabStrip />);

    expect(screen.getByRole('link', { name: 'Alertas' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Correlações (Beta)' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Monitores' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Regras' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Entrega' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Canais' })).not.toBeInTheDocument();
  });

  it('only the correlations link carries the alert_correlations Beta tag', () => {
    render(<AlertsTabStrip />);
    const tag = screen.getByTestId('maturity-badge-alert_correlations');
    expect(screen.getByRole('link', { name: 'Correlations (Beta)' })).toContainElement(tag);
    expect(screen.getAllByTestId(/^maturity-badge-/)).toHaveLength(1);
  });

  it('keeps the Beta tag on the disabled correlations tab', () => {
    ml.disabled = true;
    render(<AlertsTabStrip />);
    const tag = screen.getByTestId('maturity-badge-alert_correlations');
    expect(tag.closest('[aria-disabled="true"]')).not.toBeNull();
    expect(screen.getAllByTestId(/^maturity-badge-/)).toHaveLength(1);
  });

  it('has no Rules tab and links to the four active sections', () => {
    render(<AlertsTabStrip />);
    expect(screen.queryByRole('link', { name: 'Rules' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([
      '/alerts', '/alerts/correlations', '/alerts/monitors', '/alerts/delivery',
    ]);
  });

  it('marks the delivery tab active for /alerts/delivery and for the redirected legacy paths', () => {
    const { unmount } = render(<AlertsTabStrip currentPath="/alerts/delivery" />);
    expect(screen.getByRole('link', { name: 'Delivery' })).toHaveAttribute('aria-current', 'page');
    unmount();
    render(<AlertsTabStrip currentPath="/alerts/channels" />);
    expect(screen.getByRole('link', { name: 'Delivery' })).toHaveAttribute('aria-current', 'page');
  });

  // #7148: at 390px this row was wider than the screen with no scroll
  // affordance, so the last tab (Delivery) was completely off-screen. These
  // are real cross-page `<a href>` links, not client-side OverflowTabs
  // buttons, so the fix is a horizontally scrollable row instead — every
  // tab stays reachable via native scroll/swipe.
  it('scrolls horizontally instead of clipping tabs off-screen', () => {
    render(<AlertsTabStrip />);
    const nav = screen.getByRole('navigation');
    expect(nav.className).toContain('overflow-x-auto');
    for (const link of screen.getAllByRole('link')) {
      expect(link.className).toContain('shrink-0');
      expect(link.className).toContain('whitespace-nowrap');
    }
  });

  // Four tabs of 120 px in a window of 328 px.
  it('has a shade at the edge that has more behind it, and shows the open tab clear of it', () => {
    let scrolled = 0;
    const own = (value: (strip: boolean) => number) => function (this: Element) { return value(this.tagName === 'NAV'); };
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(own((strip) => (strip ? 328 : 1000)));
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(own((strip) => (strip ? 480 : 1000)));
    vi.spyOn(Element.prototype, 'scrollLeft', 'get').mockImplementation(() => scrolled);
    vi.spyOn(Element.prototype, 'scrollLeft', 'set').mockImplementation((to) => { scrolled = Math.min(to, 480 - 328); });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const at = this.parentElement?.tagName === 'NAV' ? [...this.parentElement.children].indexOf(this) : -1;
      const left = at < 0 ? 0 : at * 120 - scrolled;
      return { left, right: left + 120 } as DOMRect;
    });
    try {
      const first = render(<AlertsTabStrip currentPath="/alerts" />);
      expect(screen.getByRole('navigation').className).toContain('to_left,hsl(var(--foreground)');
      first.unmount();
      render(<AlertsTabStrip currentPath="/alerts/monitors" />);
      const open = screen.getByRole('link', { name: 'Monitors' }).getBoundingClientRect();
      expect(open.left).toBeGreaterThanOrEqual(24);
      expect(open.right).toBeLessThanOrEqual(328 - 24);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
