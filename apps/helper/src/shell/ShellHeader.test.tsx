// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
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
  <ShellHeader tabs={[{ key: 'home', label: 'Home' }]} value="home" onSelect={() => {}} band={band ? <div /> : undefined} />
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

describe('ShellHeader band colour', () => {
  const style = () => screen.getByTestId('shell-header').style;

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

  it('a colour no ink can read keeps the default band, and the slim header sets nothing', () => {
    const { unmount } = render(withIdentity(northwind({ primaryColor: '#777777' }), header(true)));
    expect(style().getPropertyValue('--ws-band-bg')).toBe('');
    unmount();
    render(withIdentity(northwind({ primaryColor: '#1D4ED8' }), header(false)));
    expect(style().getPropertyValue('--ws-band-bg')).toBe('');
  });
});
