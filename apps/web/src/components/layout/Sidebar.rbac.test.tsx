import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Permission-aware nav regression (#1454): the dedicated billing roles must only
// see the items their grants allow. Before the fix, items like Devices, Users,
// Roles, and the Security section carried no `requiredPermission`, so a
// "Partner Billing" role (billing grants only) saw the full admin sidebar.

type Perm = { resource: string; action: string };

const state = vi.hoisted(() => ({
  user: { isPlatformAdmin: false, permissions: [] as Perm[] },
}));
const fetchWithAuthMock = vi.hoisted(() => vi.fn());

vi.mock('../../stores/auth', () => ({
  // #5075 W04 — Sidebar now reads the Service Management mode from orgStore,
  // whose module scope calls registerOrgIdProvider on import. Without this the
  // whole suite dies at import time, before any test runs.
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
// Unrelated to this suite's RBAC assertions — stub out so the module doesn't
// need a real (subscribable) auth store or registry fetch.
vi.mock('../extensions/useExtensionNavigation', () => ({
  useExtensionNavigation: () => [],
}));
// Partner scope so partnerScopeOnly items aren't hidden by scope — the
// permission gate is what we're exercising here.
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner' }) }));
const brandHeader = vi.hoisted(() => vi.fn((_props: unknown) => null));
vi.mock('./BrandHeader', () => ({ default: (props: unknown) => brandHeader(props) }));

import Sidebar from './Sidebar';
import { useFeaturesStore } from '../../stores/featuresStore';

// The seeded role grant sets (apps/api/src/db/seed.ts).
const PARTNER_BILLING: Perm[] = [
  { resource: 'catalog', action: 'read' }, { resource: 'catalog', action: 'write' }, { resource: 'catalog', action: 'delete' },
  { resource: 'quotes', action: 'read' }, { resource: 'quotes', action: 'write' }, { resource: 'quotes', action: 'send' },
  { resource: 'invoices', action: 'read' }, { resource: 'invoices', action: 'write' }, { resource: 'invoices', action: 'send' }, { resource: 'invoices', action: 'export' },
  { resource: 'contracts', action: 'read' }, { resource: 'contracts', action: 'write' }, { resource: 'contracts', action: 'manage' },
  { resource: 'agreements', action: 'read' }, { resource: 'agreements', action: 'write' },
];
const PARTNER_TECHNICIAN: Perm[] = [
  { resource: 'backup', action: 'read' }, { resource: 'backup', action: 'write' },
  { resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' },
  { resource: 'scripts', action: 'read' }, { resource: 'scripts', action: 'execute' },
  { resource: 'alerts', action: 'read' }, { resource: 'alerts', action: 'acknowledge' },
  { resource: 'tickets', action: 'read' },
  { resource: 'reports', action: 'read' }, { resource: 'reports', action: 'write' },
  { resource: 'sites', action: 'read' },
  { resource: 'organizations', action: 'read' },
];
const ADMIN: Perm[] = [{ resource: '*', action: '*' }];

function has(container: HTMLElement, href: string): boolean {
  return container.querySelector(`a[href="${href}"]`) !== null;
}

// An area header is a <button> whose first <span> is the label.
function hasSectionHeader(container: HTMLElement, label: string): boolean {
  return [...container.querySelectorAll('button')].some(
    (b) => b.querySelector('span')?.textContent === label,
  );
}

beforeEach(() => {
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) } as Response);
  state.user.isPlatformAdmin = false;
  state.user.permissions = [];
  localStorage.clear();
  localStorage.setItem('sidebar-mode', 'open');
  // Expand every section so collapsed children don't hide hrefs.
  localStorage.setItem(
    'sidebar-sections',
    JSON.stringify({ ai: true, 'fleet-management': true, security: true, backup: true, billing: true, reporting: true, settings: true, administration: true }),
  );
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(),
    dispatchEvent: vi.fn(), onchange: null,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  vi.clearAllMocks();
  useFeaturesStore.setState({ previewFeatures: [] });
});

describe('Sidebar — permission-aware nav for billing vs technician vs admin', () => {
  it('Partner Billing sees only its billing items, not the admin/fleet sidebar', async () => {
    state.user.permissions = PARTNER_BILLING;
    const { container } = render(<Sidebar currentPath="/fleet" />);
    await waitFor(() => expect(has(container, '/billing/invoices')).toBe(true));

    // Billing surfaces it CAN access:
    expect(has(container, '/billing/invoices')).toBe(true);
    expect(has(container, '/billing/quotes')).toBe(true);
    expect(has(container, '/contracts')).toBe(true);
    expect(has(container, '/agreements/templates')).toBe(true);
    expect(has(container, '/settings/catalog')).toBe(true);

    // Admin / fleet surfaces it must NOT see (the #1454 regression):
    expect(has(container, '/settings/users')).toBe(false);
    expect(has(container, '/settings/roles')).toBe(false);
    expect(has(container, '/devices')).toBe(false);
    expect(has(container, '/security')).toBe(false);
    expect(has(container, '/scripts')).toBe(false);
    expect(has(container, '/backup')).toBe(false);
    expect(has(container, '/reports')).toBe(false);

    // #1629 follow-up: a section whose items are ALL permission-filtered out
    // must hide its header entirely — no empty "Monitoring/Security/Backup/
    // Reporting" group that expands to nothing.
    expect(hasSectionHeader(container, 'Fleet')).toBe(false);
    expect(hasSectionHeader(container, 'Security')).toBe(false);
    expect(hasSectionHeader(container, 'Backup')).toBe(false);
    expect(hasSectionHeader(container, 'Reports')).toBe(false);
    expect(hasSectionHeader(container, 'Administration')).toBe(false);
    // #10135: every AI entry is now permission- or flag-gated (Findings, the old
    // ungated Fleet Orchestration landing item, needs ai_agents:read), so a
    // billing-only role with AI for Office off sees no AI header either.
    expect(hasSectionHeader(container, 'AI')).toBe(false);
    // Sections that still have at least one visible item keep their header.
    expect(hasSectionHeader(container, 'Service & Billing')).toBe(true);
  });

  it('Partner Technician sees fleet/ops items but no billing and no user/role admin', async () => {
    state.user.permissions = PARTNER_TECHNICIAN;
    const { container } = render(<Sidebar currentPath="/fleet" />);
    await waitFor(() => expect(has(container, '/devices')).toBe(true));

    // Technician surfaces it CAN access:
    expect(has(container, '/devices')).toBe(true);
    expect(has(container, '/scripts')).toBe(true);
    expect(has(container, '/alerts')).toBe(true);
    expect(has(container, '/tickets')).toBe(true);
    expect(has(container, '/reports')).toBe(true);
    expect(has(container, '/backup')).toBe(true);
    expect(has(container, '/security')).toBe(true); // gated on devices:read, which it holds

    // No billing grants → billing nav hidden:
    expect(has(container, '/billing/invoices')).toBe(false);
    expect(has(container, '/billing/quotes')).toBe(false);
    expect(has(container, '/contracts')).toBe(false);
    expect(has(container, '/agreements/templates')).toBe(false);
    expect(has(container, '/settings/catalog')).toBe(false);

    // No users grant → user/role admin hidden:
    expect(has(container, '/settings/users')).toBe(false);
    expect(has(container, '/settings/roles')).toBe(false);
  });

  it('Admin wildcard sees everything across billing, fleet, and settings', async () => {
    state.user.permissions = ADMIN;
    const { container } = render(<Sidebar currentPath="/fleet" />);
    await waitFor(() => expect(has(container, '/devices')).toBe(true));

    expect(has(container, '/devices')).toBe(true);
    expect(has(container, '/billing/invoices')).toBe(true);
    // Settings pages are on /settings; the menu has the one entry for them.
    expect(has(container, '/settings/users')).toBe(false);
    expect(has(container, '/settings/roles')).toBe(false);
    expect(has(container, '/settings')).toBe(true);
    expect(has(container, '/security')).toBe(true);
    expect(has(container, '/reports')).toBe(true);
    expect(has(container, '/backup')).toBe(true);

    // Admin sees every non-platform-admin section header (nothing filtered out).
    expect(hasSectionHeader(container, 'Fleet')).toBe(true);
    expect(hasSectionHeader(container, 'Service & Billing')).toBe(true);
    expect(hasSectionHeader(container, 'Security')).toBe(true);
    expect(hasSectionHeader(container, 'Backup')).toBe(true);
    expect(hasSectionHeader(container, 'Reports')).toBe(true);
  });

  it('Dashboard stays visible regardless of permissions (ungated landing page)', async () => {
    state.user.permissions = PARTNER_BILLING;
    const { container } = render(<Sidebar currentPath="/fleet" />);
    await waitFor(() => expect(has(container, '/billing/invoices')).toBe(true));
    expect(has(container, '/')).toBe(true);
  });
});

describe('Sidebar — SSO (sso:admin) and platform-admin gating', () => {
  it('has one Settings entry, open to every role, and no settings page beside it', async () => {
    state.user.permissions = [
      { resource: 'users', action: 'read' },
      { resource: 'sso', action: 'admin' },
    ];
    const { container } = render(<Sidebar currentPath="/settings/users" />);
    await waitFor(() => expect(has(container, '/settings')).toBe(true));
    for (const href of ['/settings/users', '/settings/sso', '/settings/access-reviews']) expect(has(container, href), href).toBe(false);
    expect(container.querySelector('a[href="/settings"]')).toHaveAttribute('aria-current', 'page');
  });

  it('hides all platformAdminOnly items from a non-platform-admin even with wildcard permissions', async () => {
    state.user.isPlatformAdmin = false;
    state.user.permissions = ADMIN;
    const { container } = render(<Sidebar currentPath="/fleet" />);
    await waitFor(() => expect(has(container, '/devices')).toBe(true));

    expect(has(container, '/admin/account-deletion-requests')).toBe(false);
    expect(has(container, '/admin/third-party-catalog')).toBe(false);
    expect(has(container, '/admin/connected-apps')).toBe(false);
  });

  it('shows platformAdminOnly items to a platform admin', async () => {
    state.user.isPlatformAdmin = true;
    state.user.permissions = ADMIN;
    const { container } = render(<Sidebar currentPath="/fleet" />);
    await waitFor(() => expect(has(container, '/admin/third-party-catalog')).toBe(true));

    expect(has(container, '/admin/connected-apps')).toBe(true);
    expect(hasSectionHeader(container, 'Administration')).toBe(true);
  });

  // Approve and Deny ask for devices:write, and the list for devices:read.
  describe('Quarantined Devices', () => {
    const entries = (container: HTMLElement) => [...container.querySelectorAll('a[href="/admin/quarantined"]')];

    it.each([
      ['a technician who may change devices', false, [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }]],
      ['an administrator', false, ADMIN],
      ['a platform administrator', true, ADMIN],
    ])('is there once, under Fleet, for %s', async (_, isPlatformAdmin, permissions) => {
      state.user.isPlatformAdmin = isPlatformAdmin;
      state.user.permissions = permissions;
      const { container } = render(<Sidebar currentPath="/fleet" />);
      await waitFor(() => expect(entries(container)).toHaveLength(1));
      expect(entries(container)[0]!.textContent).toBe('Quarantined Devices');
      expect(entries(container)[0]!.closest('[data-testid="nav-section-fleet-management"]')).not.toBeNull();
    });

    it.each([
      ['may only read devices', [{ resource: 'devices', action: 'read' }]],
      ['could not read the list', [{ resource: 'devices', action: 'write' }, { resource: 'sites', action: 'read' }]],
    ])('is not there for somebody who %s', async (_, permissions) => {
      state.user.permissions = permissions;
      const { container } = render(<Sidebar currentPath="/fleet" />);
      await waitFor(() => expect(hasSectionHeader(container, 'Fleet')).toBe(true));
      expect(entries(container)).toHaveLength(0);
    });
  });

  // Each entry asks for what the reads of its page ask for.
  it.each<[string, Perm[], Perm[], string]>([
    ['/security/user-risk', [{ resource: 'users', action: 'read' }], [{ resource: 'devices', action: 'read' }], '/security'],
    ['/c2c', [{ resource: 'backup', action: 'read' }, { resource: 'organizations', action: 'read' }], [{ resource: 'backup', action: 'read' }], '/backup'],
    ['/logs', [{ resource: 'devices', action: 'read' }], [{ resource: 'audit', action: 'read' }], '/audit'],
  ])('%s is there for somebody who can read it, and for nobody else', async (href, enough, tooLittle, neighbour) => {
    // Cloud Backup is a hidden feature: the menu has it while the server previews it.
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    state.user.permissions = enough;
    const shown = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(has(shown.container, href)).toBe(true));
    shown.unmount();
    state.user.permissions = tooLittle;
    const { container } = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(has(container, neighbour)).toBe(true));
    expect(has(container, href)).toBe(false);
  });

  // #6498: the Wisp entry (was "AI Assistant" at /workspace; W08 #9921) points at /wisp, whose every API call
  // requires ai_sessions:use (#6396). Without the gate a devices:read-only role
  // navigated straight into a composer that 403s on send.
  it('hides the Wisp (/wisp) entry without ai_sessions:use and shows it with', async () => {
    state.user.permissions = [{ resource: 'devices', action: 'read' }];
    const { container, rerender } = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(has(container, '/devices')).toBe(true));
    expect(has(container, '/wisp')).toBe(false);

    state.user.permissions = [
      { resource: 'devices', action: 'read' },
      { resource: 'ai_sessions', action: 'use' },
    ];
    rerender(<Sidebar currentPath="/" />);
    await waitFor(() => expect(has(container, '/wisp')).toBe(true));
  });

  it('shows the Wisp entry to a wildcard admin', async () => {
    state.user.permissions = ADMIN;
    const { container } = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(has(container, '/wisp')).toBe(true));
  });

  it('shows Agreements for agreements:read alone and hides it without', async () => {
    state.user.permissions = [{ resource: 'agreements', action: 'read' }];
    const { container, rerender } = render(<Sidebar currentPath="/" />);
    await waitFor(() => expect(has(container, '/agreements/templates')).toBe(true));
    // contracts:read alone must NOT reveal it — the whole point of the W02 split.
    state.user.permissions = [{ resource: 'contracts', action: 'read' }];
    rerender(<Sidebar currentPath="/" />);
    await waitFor(() => expect(has(container, '/agreements/templates')).toBe(false));
  });
});

describe('Sidebar: GET /orgs/partners/me asks for organizations:read', () => {
  const asked = () => fetchWithAuthMock.mock.calls.filter(([url]) => url === '/orgs/partners/me').length;

  it.each([
    ['devices:read alone', [{ resource: 'devices', action: 'read' }], 0],
    ['organizations:read', [{ resource: 'organizations', action: 'read' }], 1],
    ['everything', ADMIN, 1],
    ['rights that are not read yet', undefined, 1],
  ])('with %s', async (_name, permissions, times) => {
    state.user.permissions = permissions as Perm[];
    const { container } = render(<Sidebar currentPath="/devices" />);
    await waitFor(() => expect(has(container, '/')).toBe(true));
    await waitFor(() => expect(asked()).toBe(times));
    // No name of the partner is on its way: the header says Breeze at once.
    if (times === 0) await waitFor(() => expect(brandHeader).toHaveBeenLastCalledWith(expect.objectContaining({ pending: false, name: null })));
  });
});
