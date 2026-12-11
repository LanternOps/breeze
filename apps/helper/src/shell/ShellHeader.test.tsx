// @vitest-environment jsdom
import { act, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => {}) }));

import { setUiContext } from '../i18n/uiContext';
import { ShellIdentityContext, type ShellIdentity } from './identity';
import { ShellHeader, ShellLogo } from './ShellHeader';

const withIdentity = (identity: ShellIdentity, node: ReactNode) => (
  <ShellIdentityContext.Provider value={identity}>{node}</ShellIdentityContext.Provider>
);
const northwind = (over: Partial<NonNullable<ShellIdentity['identity']>> = {}, logoUrl: string | null = null) => ({
  identity: { partnerName: 'Northwind IT', primaryColor: null, logo: null, support: null, ...over },
  logoUrl,
  locale: 'en',
});
const header = (band: boolean) => (
  <ShellHeader
    tabs={[{ key: 'home', label: 'Home' }]}
    value="home"
    onSelect={() => {}}
    band={band ? <div data-testid="band-content" /> : undefined}
  />
);

afterEach(() => act(() => setUiContext(null)));

describe('ShellLogo', () => {
  it('shows the first letter of the partner name when there is no logo', () => {
    render(withIdentity(northwind(), <ShellLogo />));
    expect(screen.getByTestId('shell-logo')).toHaveTextContent('N');
  });

  it('shows the synced logo from a local blob URL only', () => {
    const { unmount } = render(withIdentity(northwind({}, 'blob:abc'), <ShellLogo />));
    expect(screen.getByTestId('shell-logo').querySelector('img')).toHaveAttribute('src', 'blob:abc');
    unmount();
    render(withIdentity(northwind({}, 'https://evil.example/x.png'), <ShellLogo />));
    expect(screen.getByTestId('shell-logo').querySelector('img')).toBeNull();
  });

  it('falls back to the app name without an identity', () => {
    act(() => setUiContext({ locale: 'en', branding: { displayName: 'Contoso Help' } }));
    render(withIdentity({ identity: null, logoUrl: null, locale: null }, <ShellLogo />));
    expect(screen.getByTestId('shell-logo')).toHaveTextContent('C');
  });
});

describe('ShellHeader layout', () => {
  const el = () => screen.getByTestId('shell-header');

  // The tab strip stays in one place on every tab: Home's band hangs below it.
  it.each([false, true])('the tab strip comes right after the title row (band: %s)', (band) => {
    render(withIdentity(northwind({ primaryColor: '#1D4ED8' }), header(band)));
    const [first, second] = Array.from(el().children);
    expect(first).toHaveClass('ws-shell-titlebar');
    expect(second.tagName).toBe('NAV');
    expect(second).toHaveClass('ws-shell-tabs');
    expect(within(second as HTMLElement).getByRole('tablist')).toBeInTheDocument();
  });

  it('the header has the same class and style with and without a band', () => {
    const snapshot = () => ({
      className: el().className,
      style: el().getAttribute('style'),
      variant: el().getAttribute('data-variant'),
    });
    const { unmount } = render(withIdentity(northwind({ primaryColor: '#1D4ED8' }), header(false)));
    const slim = snapshot();
    unmount();
    render(withIdentity(northwind({ primaryColor: '#1D4ED8' }), header(true)));
    expect(snapshot()).toEqual(slim);
    expect(slim).toEqual({ className: 'ws-shell-header', style: null, variant: null });
  });

  it('the band is rendered after the tab strip, in its own band block', () => {
    render(withIdentity(northwind(), header(true)));
    const nav = el().querySelector('nav.ws-shell-tabs')!;
    const band = screen.getByTestId('shell-band');
    expect(band).toHaveClass('ws-band');
    expect(band).toContainElement(screen.getByTestId('band-content'));
    expect(nav.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(nav).not.toContainElement(band);
  });

  it('without a band there is no band block', () => {
    render(withIdentity(northwind(), header(false)));
    expect(screen.queryByTestId('shell-band')).toBeNull();
  });
});

describe('ShellHeader band colour', () => {
  const style = () => screen.getByTestId('shell-band').style;

  it('a long app name truncates', () => {
    act(() => setUiContext({ locale: 'en', branding: { displayName: 'N'.repeat(60) } }));
    render(withIdentity(northwind(), header(false)));
    expect(screen.getByText('N'.repeat(60))).toHaveClass('truncate');
  });

  it('uses the identity colour when the policy sets none', () => {
    render(withIdentity(northwind({ primaryColor: '#1D4ED8' }), header(true)));
    expect(style().getPropertyValue('--ws-band-bg')).toBe('#1D4ED8');
    expect(style().getPropertyValue('--ws-band-fg')).toBe('#FFFFFF');
  });

  it('the policy colour wins over the identity colour', () => {
    act(() => setUiContext({ locale: 'en', branding: { primaryColor: '#FDE047' } }));
    render(withIdentity(northwind({ primaryColor: '#1D4ED8' }), header(true)));
    expect(style().getPropertyValue('--ws-band-bg')).toBe('#FDE047');
    expect(style().getPropertyValue('--ws-band-fg')).toBe('#191A1F');
  });

  it('a colour no ink can read keeps the default band', () => {
    render(withIdentity(northwind({ primaryColor: '#777777' }), header(true)));
    expect(style().getPropertyValue('--ws-band-bg')).toBe('');
  });
});
