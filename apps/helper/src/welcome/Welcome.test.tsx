// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => ({})) }));

import { invoke } from '@tauri-apps/api/core';

import { resetOsAccountForTests } from '../home/osAccount';
import { setUiContext } from '../i18n/uiContext';
import { CapabilitiesContext } from '../shell/capabilities';
import { ShellIdentityContext, type ShellIdentity } from '../shell/identity';
import type { AssistCapabilities } from '../shell/tabs';
import { TrayHint, trayOsFor } from './TrayHint';
import { resetWelcomeForTests, useWelcome, Welcome, WELCOME_SEEN_KEY } from './Welcome';

const NORTHWIND: ShellIdentity = {
  identity: { partnerName: 'Northwind IT', primaryColor: null, logo: null, support: null },
  logoUrl: null,
  locale: 'en',
};
const CAPS: AssistCapabilities = { assistant: 'on', requests: 'off', files: false, computer: true, firstTab: 'home' };

function wrap(node: ReactNode, caps: AssistCapabilities = CAPS, identity: ShellIdentity = NORTHWIND) {
  return (
    <CapabilitiesContext.Provider value={caps}>
      <ShellIdentityContext.Provider value={identity}>{node}</ShellIdentityContext.Provider>
    </CapabilitiesContext.Provider>
  );
}

beforeEach(() => {
  localStorage.clear();
  resetWelcomeForTests();
  act(() => setUiContext({ locale: 'en' }));
});
afterEach(() => act(() => setUiContext(null)));

describe('useWelcome', () => {
  it('is open while the seen key is absent; dismiss writes it; show reopens', () => {
    const { result } = renderHook(() => useWelcome());
    expect(WELCOME_SEEN_KEY).toBe('breeze-assist-welcome-seen');
    expect(result.current.open).toBe(true);
    act(() => result.current.dismiss());
    expect(result.current.open).toBe(false);
    expect(localStorage.getItem(WELCOME_SEEN_KEY)).toBe('1');
    act(() => result.current.show());
    expect(result.current.open).toBe(true);
  });

  it('closes for this run when the seen flag cannot be written', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    try {
      const { result } = renderHook(() => useWelcome());
      act(() => result.current.dismiss());
      expect(result.current.open).toBe(false);
      expect(warn).toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
      warn.mockRestore();
    }
  });

  it('opens on demand even after it was seen', () => {
    localStorage.setItem(WELCOME_SEEN_KEY, '1');
    const { result } = renderHook(() => useWelcome());
    expect(result.current.open).toBe(false);
    act(() => result.current.show());
    expect(result.current.open).toBe(true);
  });

  it('starts closed once seen', () => {
    localStorage.setItem(WELCOME_SEEN_KEY, '1');
    resetWelcomeForTests();
    expect(renderHook(() => useWelcome()).result.current.open).toBe(false);
  });
});

describe('Welcome', () => {
  it('names the partner in the band and the rows', () => {
    render(wrap(<Welcome onDone={() => {}} />, { ...CAPS, requests: 'on' }));
    expect(screen.getByText('Northwind IT looks after this computer. This app is how you reach them.')).toBeInTheDocument();
    expect(screen.getByText('Ask the assistant')).toBeInTheDocument();
    expect(screen.getByText('Reach a person')).toBeInTheDocument();
    expect(screen.getByText('Messages from Northwind IT')).toBeInTheDocument();
  });

  it('uses the configured display name consistently on Welcome', () => {
    act(() => setUiContext({ locale: 'en', branding: { displayName: 'Contoso Support' } }));
    render(wrap(<Welcome onDone={() => {}} />, { ...CAPS, requests: 'on' }));
    expect(screen.getByText('Contoso Support looks after this computer. This app is how you reach them.')).toBeInTheDocument();
    expect(screen.getByText('Messages from Contoso Support')).toBeInTheDocument();
    expect(screen.getByText('When Contoso Support needs to tell you something, such as a restart, it appears here with their name on it.')).toBeInTheDocument();
  });

  it.each([
    [{ username: 'dlopez', realName: 'Dana Lopez' }, 'Welcome, Dana.'],
    [{ username: 'dlopez', realName: null }, 'Welcome, dlopez.'],
  ])('greets %o the same way Home does', async (account, title) => {
    resetOsAccountForTests();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === 'get_os_account' ? account : {}));
    try {
      render(wrap(<Welcome onDone={() => {}} />));
      expect(await screen.findByText(title)).toBeInTheDocument();
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      vi.mocked(invoke).mockImplementation(async () => ({}));
      resetOsAccountForTests();
    }
  });

  it('uses the generic wording only when there is no partner name', () => {
    render(
      wrap(<Welcome onDone={() => {}} />, { ...CAPS, requests: 'on' }, { identity: null, logoUrl: null, locale: null }),
    );
    expect(screen.getByText('Your IT team looks after this computer. This app is how you reach them.')).toBeInTheDocument();
    expect(screen.getByText('Messages from your IT team')).toBeInTheDocument();
    expect(screen.queryByText(/Northwind IT/)).toBeNull();
  });

  it('the Reach a person row is hidden while requests are off', () => {
    render(wrap(<Welcome onDone={() => {}} />));
    expect(screen.queryByText('Reach a person')).toBeNull();
    expect(screen.getByText('Ask the assistant')).toBeInTheDocument();
  });

  it('the assistant row is hidden while the assistant is off', () => {
    render(wrap(<Welcome onDone={() => {}} />, { ...CAPS, assistant: 'off' }));
    expect(screen.queryByText('Ask the assistant')).toBeNull();
  });

  it('Get started calls onDone and there is no privacy line yet', () => {
    const onDone = vi.fn();
    const { container } = render(wrap(<Welcome onDone={onDone} />));
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toMatch(/privacy|looks at this computer only/i);
  });
});

describe('TrayHint', () => {
  it('the tray hint matches the OS', () => {
    const shown = (['windows', 'macos', 'linux'] as const).map((os) => {
      const { container, unmount } = render(<TrayHint os={os} />);
      const out = { os: container.querySelector('[data-os]')?.getAttribute('data-os'), html: container.innerHTML };
      unmount();
      return out;
    });
    expect(shown.map((s) => s.os)).toEqual(['windows', 'macos', 'linux']);
    expect(new Set(shown.map((s) => s.html)).size).toBe(3);
    render(<TrayHint os="windows" />);
    expect(screen.getByText(/Click \^ next to the clock.*drag it onto the taskbar/i)).toBeInTheDocument();
    render(<TrayHint os="macos" />);
    expect(screen.getByText(/menu bar/)).toBeInTheDocument();
  });

  it('detects the OS from the user agent', () => {
    expect(trayOsFor('MacIntel', 'Mozilla/5.0 (Macintosh)')).toBe('macos');
    expect(trayOsFor('Win32', 'Mozilla/5.0 (Windows NT 10.0)')).toBe('windows');
    expect(trayOsFor('Linux x86_64', 'Mozilla/5.0 (X11; Linux x86_64)')).toBe('linux');
  });
});
