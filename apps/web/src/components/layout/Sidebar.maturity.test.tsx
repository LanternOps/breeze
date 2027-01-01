import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Feature maturity registry in the sidebar: beta entries carry the Beta tag
// (and " (Beta)" in their accessible name) without waiting for /config; a
// hidden entry stays out until the server previews it.
const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const preferences = vi.hoisted(() => ({ current: {} as { navPins?: string[] } }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchWithAuthMock,
  useAuthStore: Object.assign(
    (selector: (s: { user: { isPlatformAdmin: boolean; permissions: Array<{ resource: string; action: string }>; preferences: { navPins?: string[] } } }) => unknown) =>
      selector({ user: { isPlatformAdmin: true, permissions: [{ resource: '*', action: '*' }], preferences: preferences.current } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../stores/uiStore', () => ({
  useUiStore: () => ({ isMobileMenuOpen: false, closeMobileMenu: vi.fn() }),
}));
const useExtensionNavigationMock = vi.hoisted(() => vi.fn());
vi.mock('../extensions/useExtensionNavigation', () => ({
  useExtensionNavigation: () => useExtensionNavigationMock(),
}));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner' }) }));
vi.mock('./BrandHeader', () => ({ default: () => null }));

import Sidebar, { navSections, topLevelNav } from './Sidebar';
import { useFeaturesStore } from '../../stores/featuresStore';

// The beta nav placements this registry owns, by href.
const BETA_NAV: ReadonlyArray<readonly [string, string]> = [
  ['/incidents', 'security_incidents'],
  ['/wisp', 'wisp'],
  ['/ai-for-office', 'ai_for_office'],
  ['/endpoint-messages', 'endpoint_messages'],
  ['/pam', 'pam'],
  ['/security/user-risk', 'user_risk'],
  ['/peripherals', 'peripheral_control'],
  ['/dr', 'dr_plans'],
  ['/analytics', 'analytics'],
  ['/admin/wisp', 'wisp'],
];

// jsdom's accessible-name computation trims inline children, so it reads
// "PAM(Beta)"; browsers keep the space (the sr-only span is absolutely
// positioned, hence block-level). Match both.
const betaName = (label: string) => new RegExp(`^${label}\\s?\\(Beta\\)$`);

const allItems = () => [...topLevelNav, ...navSections.flatMap((s) => s.items)];

function stubFetch() {
  fetchWithAuthMock.mockImplementation((url: string) => {
    if (url === '/orgs/partners/me') {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ name: 'Acme MSP', aiForOfficeEnabled: true, wispEnabled: true, settings: {} }),
      } as Response);
    }
    // /config never answers: beta tags must not depend on it.
    if (url === '/config') return new Promise(() => {});
    return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response);
  });
}

beforeEach(() => {
  fetchWithAuthMock.mockReset();
  stubFetch();
  useExtensionNavigationMock.mockReset();
  useExtensionNavigationMock.mockReturnValue([]);
  useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [] });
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

describe('Sidebar feature maturity', () => {
  it.each(BETA_NAV)('the %s entry is declared with feature %s', (href, key) => {
    const item = allItems().find((i) => i.href === href);
    expect(item?.feature).toBe(key);
  });

  it.each(BETA_NAV)(
    'renders the Beta tag on %s before /config answers',
    async (href, key) => {
      const { container } = render(<Sidebar currentPath="/" />);
      await waitFor(() => expect(container.querySelector(`a[href="${href}"]`)).not.toBeNull());
      const link = container.querySelector(`a[href="${href}"]`)!;
      expect(link.querySelector(`[data-testid="maturity-badge-${key}"]`)).not.toBeNull();
      expect(useFeaturesStore.getState().loaded).toBe(false);
    },
  );

  it('names a beta link with " (Beta)" in labelled mode', async () => {
    render(<Sidebar currentPath="/" />);
    expect(await screen.findByRole('link', { name: betaName('Disaster Recovery'), hidden: true })).toHaveAttribute('href', '/dr');
  });

  it('names a pinned beta link with " (Beta)" in the icon rail, without the visible tag', async () => {
    preferences.current = { navPins: ['/incidents'] };
    localStorage.setItem('sidebar-mode', 'collapsed');
    const { container } = render(<Sidebar currentPath="/" />);
    const link = await screen.findByRole('link', { name: betaName('Security Response'), hidden: true });
    expect(link).toHaveAttribute('href', '/incidents');
    const tag = container.querySelector('a[href="/incidents"] [data-testid="maturity-badge-security_incidents"]');
    expect(tag?.querySelector('[aria-hidden="true"]')).toBeNull();
    preferences.current = {};
  });

  it('keeps the hidden Cloud Backup entry out until the server previews it', async () => {
    expect(allItems().find((i) => i.href === '/c2c')?.feature).toBe('c2c_backup');
    const { container, unmount } = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(container.querySelector('a[href="/dr"]')).not.toBeNull());
    expect(container.querySelector('a[href="/c2c"]')).toBeNull();
    unmount();

    // /config answered without the key: still hidden.
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    const second = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(second.container.querySelector('a[href="/dr"]')).not.toBeNull());
    expect(second.container.querySelector('a[href="/c2c"]')).toBeNull();
    second.unmount();

    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    const third = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(third.container.querySelector('a[href="/c2c"]')).not.toBeNull());
  });

  it('tags the Extensions section and maps workspace links to knowledge_sources', async () => {
    useExtensionNavigationMock.mockReturnValue([
      { name: 'Sources', href: '/extensions/workspace/sources' },
      { name: 'Demo', href: '/extensions/demo/dashboard' },
    ]);
    const { container } = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(container.querySelector('a[href="/extensions/workspace/sources"]')).not.toBeNull());
    const header = container.querySelector('[data-testid="nav-section-toggle-extensions"]');
    expect(header?.querySelector('[data-testid="maturity-badge-extensions"]')).not.toBeNull();
    expect(
      container.querySelector('a[href="/extensions/workspace/sources"] [data-testid="maturity-badge-knowledge_sources"]'),
    ).not.toBeNull();
    expect(container.querySelector('a[href="/extensions/demo/dashboard"] [data-testid^="maturity-badge-"]')).toBeNull();
    await act(async () => {});
  });

  it('an extension named like an Object prototype member gets no Beta tag', async () => {
    useExtensionNavigationMock.mockReturnValue([{ name: 'Ctor', href: '/extensions/constructor/home' }]);
    const { container } = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(container.querySelector('a[href="/extensions/constructor/home"]')).not.toBeNull());
    expect(container.querySelector('a[href="/extensions/constructor/home"] [data-testid^="maturity-badge-"]')).toBeNull();
  });

  it('the collapsed rail names the Extensions section trigger with " (Beta)"', async () => {
    localStorage.setItem('sidebar-mode', 'collapsed');
    useExtensionNavigationMock.mockReturnValue([{ name: 'Demo', href: '/extensions/demo/dashboard' }]);
    const { container } = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(container.querySelector('[data-testid="nav-section-rail-extensions"]')).not.toBeNull());
    expect(container.querySelector('[data-testid="nav-section-rail-extensions"]')).toHaveAttribute('aria-label', 'Extensions (Beta)');
  });
});

describe('the EDR page is part of Threats (#15686)', () => {
  afterEach(() => {
    vi.doUnmock('../../lib/featureFlags');
    vi.resetModules();
  });

  it.each([true, false])('with the EDR switch %s the navigation has Threats and no EDR entry', async (on) => {
    vi.resetModules();
    vi.doMock('../../lib/featureFlags', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../lib/featureFlags')>()), ENABLE_EDR_INTEGRATIONS: on }));
    const { navSections: sections } = await import('./Sidebar');
    const security = sections.find((s) => s.id === 'security')!.items;
    expect(security.map((i) => i.href)).toContain('/security/threats');
    expect(security.filter((i) => i.name === 'EDR' || i.href === '/security/edr' || i.feature === 'edr_framework')).toEqual([]);
  });
});
