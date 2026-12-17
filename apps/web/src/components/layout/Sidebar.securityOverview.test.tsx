import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Security > Overview links to `/security`. Pages nested under it that have
// no nav entry of their own (Encryption, Firewall, Antivirus) must not
// highlight Overview: only the exact `/security` path is its active page.

const state = vi.hoisted(() => ({
  user: { isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }] as Array<{ resource: string; action: string }> },
}));
const fetchWithAuthMock = vi.hoisted(() => vi.fn());

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchWithAuthMock,
  useAuthStore: Object.assign(
    (selector: (s: { user: typeof state.user }) => unknown) => selector({ user: state.user }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../stores/uiStore', () => ({
  useUiStore: () => ({ isMobileMenuOpen: false, closeMobileMenu: vi.fn() }),
}));
vi.mock('../extensions/useExtensionNavigation', () => ({
  useExtensionNavigation: () => [],
}));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner' }) }));
vi.mock('./BrandHeader', () => ({ default: () => null }));

import Sidebar from './Sidebar';

async function activeHrefs(currentPath: string): Promise<(string | null)[]> {
  localStorage.setItem('sidebar-mode', 'open');
  const { container } = render(<Sidebar currentPath={currentPath} />);
  await waitFor(() => expect(container.querySelectorAll('nav a').length).toBeGreaterThan(0));
  return [...container.querySelectorAll('a[aria-current="page"]')].map((a) => a.getAttribute('href'));
}

beforeEach(() => {
  localStorage.clear();
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) } as Response);
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('Sidebar Security > Overview active state', () => {
  it('is highlighted on the Overview page itself', async () => {
    expect(await activeHrefs('/security')).toContain('/security');
  });

  it('is not highlighted on nested security pages without their own nav entry', async () => {
    for (const path of ['/security/encryption', '/security/firewall', '/security/antivirus']) {
      expect(await activeHrefs(path)).not.toContain('/security');
    }
  });
});
