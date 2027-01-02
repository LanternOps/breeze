import { act, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Partner fetch drives the AI-for-Office nav gate at runtime.
const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const held = vi.hoisted(() => ({ current: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => ({
  // #5075 W04 — Sidebar now reads the Service Management mode from orgStore,
  // whose module scope calls registerOrgIdProvider on import. Without this the
  // whole suite dies at import time, before any test runs.
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchWithAuthMock,
  useAuthStore: Object.assign(
    (selector: (s: { user: { isPlatformAdmin: boolean; permissions: typeof held.current } }) => unknown) =>
      selector({ user: { isPlatformAdmin: false, permissions: held.current } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../stores/uiStore', () => ({
  useUiStore: () => ({ isMobileMenuOpen: false, closeMobileMenu: vi.fn() }),
}));
// Unrelated to this suite's feature-gating assertions — stub out so the
// module doesn't need a real (subscribable) auth store or registry fetch.
vi.mock('../extensions/useExtensionNavigation', () => ({
  useExtensionNavigation: () => [],
}));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner' }) }));
vi.mock('./BrandHeader', () => ({ default: () => null }));

import Sidebar from './Sidebar';

function mockPartner(aiForOfficeEnabled: boolean) {
  fetchWithAuthMock.mockImplementation((url: string) => {
    if (url === '/orgs/partners/me') {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ name: 'Acme MSP', aiForOfficeEnabled, settings: {} }),
      } as Response);
    }
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response);
  });
}

beforeEach(() => {
  held.current = [{ resource: 'organizations', action: 'read' }];
  fetchWithAuthMock.mockReset();
  localStorage.clear();
  localStorage.setItem('sidebar-mode', 'open');
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(),
    dispatchEvent: vi.fn(), onchange: null,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => vi.clearAllMocks());

describe('Sidebar — AI for Office per-partner gate', () => {
  it('shows the AI for Office nav item when the partner is enabled', async () => {
    mockPartner(true);
    const { container } = render(<Sidebar currentPath="/ai-for-office" />);
    await waitFor(() =>
      expect(container.querySelector('a[href="/ai-for-office"]')).not.toBeNull(),
    );
  });

  it('hides it without organizations:read, which its lists ask for', async () => {
    held.current = [{ resource: 'devices', action: 'read' }];
    mockPartner(true);
    const { container } = render(<Sidebar currentPath="/ai-for-office" />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/orgs/partners/me'));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(container.querySelector('a[href="/devices"]')).not.toBeNull();
    expect(container.querySelector('a[href="/ai-for-office"]')).toBeNull();
  });

  it('hides the AI for Office nav item when the partner is not enabled', async () => {
    mockPartner(false);
    const { container } = render(<Sidebar currentPath="/ai-for-office" />);
    await waitFor(() => expect(container.querySelector('a[href="/"]')).not.toBeNull());
    // Let the partner answer land before asserting the absence it decides.
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/orgs/partners/me'));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(container.querySelector('a[href="/ai-for-office"]')).toBeNull();
  });
});
