/**
 * A section's overview entry (#14388): Security → Overview links `/security`,
 * the parent of other Security entries (`/security/scans`, …). It is lit on its
 * own page only. A Security page with no entry of its own (Encryption,
 * Firewall, Antivirus, Password policy, …) opens the Security section and
 * lights no entry; a page with its own entry lights that entry. Entries that
 * are no section's overview still match their child paths (a device record
 * lights Devices), and a catch-all entry (More settings) still lights on the
 * pages it is the way to.
 */
import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({
  user: { isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }] },
}));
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

import Sidebar, { navSections, sectionOverviewPaths } from './Sidebar';

const EVERYTHING = [{ resource: '*', action: '*' }];

beforeEach(() => {
  state.user.permissions = EVERYTHING;
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation(() => Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response));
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

const active = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('a[aria-current="page"]')).map((a) => a.getAttribute('href'));
const expanded = (container: HTMLElement, section: string) =>
  container.querySelector(`[data-testid="nav-section-toggle-${section}"]`)?.getAttribute('aria-expanded');

async function renderAt(path: string) {
  const view = render(<Sidebar currentPath={path} />);
  await waitFor(() => expect(view.container.querySelector('a[href="/security"]')).not.toBeNull());
  return view.container;
}

describe('Sidebar: a section overview entry is lit on its own page only (#14388)', () => {
  // The rule is worked out from the entries' paths. A new entry under another
  // entry's path makes that entry an overview: this list says so in review.
  it('the overview entries are exactly these', () => {
    expect([...sectionOverviewPaths].sort()).toEqual([['/monitoring', 'fleet-management'], ['/security', 'security']]);
  });

  it.each([
    '/security/encryption',
    '/security/firewall',
    '/security/antivirus',
    '/security/password-policy',
    '/security/recommendations',
  ])('%s opens Security and lights no entry', async (path) => {
    const container = await renderAt(path);
    expect(expanded(container, 'security')).toBe('true');
    expect(active(container)).toEqual([]);
  });

  it.each([
    ['/security', '/security', 'security'],
    ['/security/threats', '/security/threats', 'security'],
    ['/security/scans', '/security/scans', 'security'],
    ['/security/scans/abc', '/security/scans', 'security'],
    ['/security/detection-rules', '/security/detection-rules', 'security'],
    ['/security/user-risk', '/security/user-risk', 'security'],
    // Sections without an overview entry match child paths as before.
    ['/devices/abc', '/devices', null],
    ['/monitoring', '/monitoring', 'fleet-management'],
    ['/monitoring/printers', '/monitoring/printers', 'fleet-management'],
    ['/backup/jobs', '/backup', 'backup'],
    ['/tickets/123', '/tickets', null],
    // Settings is the catch-all (#6220): a settings page without an entry of its own lights it.
    ['/settings/profile', '/settings', null],
    ['/settings/ai-usage', '/settings', null],
    ['/settings/users', '/settings', null],
  ])('%s lights %s', async (path, href, section) => {
    const container = await renderAt(path);
    expect(active(container)).toEqual([href]);
    if (section) expect(expanded(container, section)).toBe('true');
    if (section !== 'security') expect(expanded(container, 'security')).toBe('false');
  });
});

describe('Sidebar: the combined threat list', () => {
  it('is the first entry under Respond, named Threats', async () => {
    const respond = navSections.find((s) => s.id === 'security')!.items.filter((i) => i.heading === 'respond');
    expect(respond[0]).toMatchObject({ name: 'Threats', labelKey: 'nav.threats', href: '/security/threats' });
    const container = await renderAt('/security/threats');
    expect(container.querySelector('a[href="/security/threats"]')).toHaveTextContent('Threats');
  });

  it('is hidden without devices:read', async () => {
    state.user.permissions = [{ resource: 'alerts', action: 'read' }];
    const { container } = render(<Sidebar currentPath="/incidents" />);
    await waitFor(() => expect(container.querySelector('a[href="/incidents"]')).not.toBeNull());
    expect(container.querySelector('a[href="/security/threats"]')).toBeNull();
  });
});
