import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';

// Mock the stores so importing Sidebar.tsx (which the navSections export lives
// in) doesn't pull in real auth/ui store side effects.
import { vi } from 'vitest';
const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  // #5075 W04 — Sidebar now reads the Service Management mode from orgStore,
  // whose module scope calls registerOrgIdProvider on import. Without this the
  // whole suite dies at import time, before any test runs.
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchWithAuthMock,
  useAuthStore: Object.assign(
    (selector: (state: { user: { isPlatformAdmin: boolean; permissions: Array<{ resource: string; action: string }> } }) => unknown) =>
      selector({ user: { isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../stores/uiStore', () => ({
  useUiStore: vi.fn(() => ({ isMobileMenuOpen: false, closeMobileMenu: vi.fn() })),
}));
// This suite is about the STATIC core `navSections` structure — the runtime
// "Extensions" section has its own dedicated coverage in
// Sidebar.extensions.test.tsx. Stub it out here so the module doesn't need a
// real (subscribable) auth store or registry fetch.
vi.mock('../extensions/useExtensionNavigation', () => ({
  useExtensionNavigation: () => [],
}));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner' }) }));
vi.mock('./BrandHeader', () => ({ default: () => null }));

import Sidebar, { navSections, topLevelNav } from './Sidebar';
import { GO_TO_SHORTCUTS } from '../../lib/keyboard/goToShortcuts';
import { SETTINGS_CATALOG } from '../../lib/settingsCatalog';
import { i18n, loadLocale } from '../../lib/i18n';
import en from '../../locales/en/common.json';
import ptBR from '../../locales/pt-BR/common.json';

beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem('sidebar-mode', 'open');
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) } as Response);
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  await i18n.changeLanguage('en');
  await loadLocale('pt-BR');
});

afterEach(async () => {
  await i18n.changeLanguage('en');
  vi.clearAllMocks();
});

function section(id: string) {
  const s = navSections.find((sec) => sec.id === id);
  if (!s) throw new Error(`section "${id}" not found`);
  return s;
}

function hrefsOf(id: string) {
  return section(id).items.map((i) => i.href);
}

describe('navSections structure (#1321, #1324)', () => {
  it('includes a Billing entry in the Settings section (#4605)', () => {
    const settings = section('settings');
    const billingItem = settings.items.find((i) => i.href === '/settings/billing');
    expect(billingItem, 'Settings section should link to /settings/billing').toBeDefined();
    expect(billingItem?.labelKey).toBe('nav.billing');
  });

  it('has a dedicated Backup section with Backup, Cloud Backup, Disaster Recovery, in that order', () => {
    const backup = section('backup');
    expect(backup.label).toBe('Backup');
    expect(hrefsOf('backup')).toEqual(['/backup', '/c2c', '/dr']);

    const names = backup.items.map((i) => i.name);
    expect(names).toEqual(['Device Backup', 'Cloud Backup', 'Disaster Recovery']);
  });

  it('keeps Network out of Security (lives under Fleet Management)', () => {
    expect(hrefsOf('security')).not.toContain('/monitoring');
    // Security still leads with its own Security item.
    expect(section('security').items[0].href).toBe('/security');
  });

  it('lists AI governance under AI, not Security', () => {
    expect(hrefsOf('security')).not.toContain('/ai-risk');
    expect(hrefsOf('ai')).toContain('/ai-risk');
  });

  it('groups billing surfaces under Billing and device config under Fleet Management', () => {
    // #5075 W04 — Timesheets moved to the new Service Desk section (logging
    // time is service-desk work, not billing document work).
    expect(hrefsOf('billing')).toEqual([
      '/billing/quotes',
      '/billing/autopay',
      '/billing/invoices',
      '/contracts',
      // W03 — the agreement library left /contracts for its own area.
      '/agreements/templates',
      '/settings/catalog',
      // W01 settings consolidation (#6224, M3) — deliverable templates get a
      // nav entry under Billing.
      '/settings/deliverable-templates',
    ]);
    expect(hrefsOf('service-desk')).toEqual([
      '/tickets',
      // #7900 W3 — one entry per ticket type (filtered via the hash).
      '/tickets#type=incident',
      '/tickets#type=service_request',
      '/tickets#type=problem',
      '/tickets#type=change',
      '/timesheet',
    ]);
    expect(hrefsOf('fleet-management')).toEqual([
      '/devices/groups',
      // #9794 — Sites sits next to Device Groups (spec Decision 1).
      '/settings/sites',
      // Parked devices awaiting assignment (full partner admins only).
      '/devices/unassigned',
      '/configuration-policies',
      '/software',
      '/software-inventory',
      '/software-policies',
      '/monitoring',
      '/monitoring/printers',
      '/discovery',
      '/onedrive',
      '/endpoint-messages',
    ]);
  });

  it('keeps every AI surface together and every platform-admin surface in Administration', () => {
    // #10135: Wisp · Breeze AI · Workers{…} · Breeze AI for Office · AI governance (the Workers
    // heading is not an item; see Sidebar.aiSection.test.tsx).
    expect(hrefsOf('ai')).toEqual([
      '/wisp', '/ai/chat', '/settings/ai-agents', '/ai-agents/runs', '/operator', '/fleet', '/ai-agents/impact', '/ai-for-office', '/ai-risk',
    ]);
    const admin = section('administration');
    expect(admin.items.length).toBeGreaterThan(0);
    for (const item of admin.items) expect(item.platformAdminOnly, item.href).toBe(true);
    for (const s of navSections) {
      if (s.id === 'administration') continue;
      for (const item of s.items) expect(item.platformAdminOnly, `${s.id} > ${item.href}`).toBeFalsy();
    }
    expect(topLevelNav.map((i) => i.href)).not.toContain('/onedrive');
  });

  it('moves AI Usage (#6004) and Script authoring (#5612 W05) to Settings → AI (#10135)', () => {
    expect(hrefsOf('ai')).not.toContain('/settings/ai-usage');
    expect(hrefsOf('ai')).not.toContain('/settings/ai-script-authoring');
    expect(SETTINGS_CATALOG.find((e) => e.href === '/settings/ai-usage')).toMatchObject({
      group: 'ai', name: 'AI Usage', labelKey: 'nav.aiUsage', partnerScopeOnly: true,
    });
    expect(SETTINGS_CATALOG.find((e) => e.href === '/settings/ai-script-authoring')).toMatchObject({
      group: 'ai', labelKey: 'nav.scriptAuthoring', requiredPermission: { resource: 'ai_agents', action: 'read' },
    });
  });

  it('each moved href appears in exactly one section (no duplicate membership)', () => {
    const allHrefs = navSections.flatMap((s) => s.items.map((i) => i.href));
    for (const href of ['/monitoring', '/discovery', '/backup', '/c2c', '/dr', '/tickets', '/timesheet']) {
      const count = allHrefs.filter((h) => h === href).length;
      expect(count, `${href} should appear exactly once across all sections`).toBe(1);
    }
  });

  it('orders sections AI -> Fleet Management -> Security -> Backup -> Service Desk -> Billing -> Reporting -> Settings -> Administration', () => {
    expect(navSections.map((s) => s.id)).toEqual([
      'ai',
      'fleet-management',
      'security',
      'backup',
      'service-desk',
      'billing',
      'reporting',
      'settings',
      'administration',
    ]);
  });

  it('exposes Automations at top level right after Scripts (#12437)', () => {
    const hrefs = topLevelNav.map((i) => i.href);
    expect(hrefs.indexOf('/jobs')).toBe(hrefs.indexOf('/scripts') + 1);
    const item = topLevelNav.find((i) => i.href === '/jobs')!;
    expect(item.name).toBe('Automations');
    expect(item.labelKey).toBe('nav.automations');
    expect(item.hrefWhenFlows).toBe('/flows');
    expect(item.requiredPermission).toEqual({ resource: 'automations', action: 'read' });
    // One entry replaces Jobs and Flows.
    expect(topLevelNav.filter((i) => i.name === 'Jobs' || i.name === 'Flows')).toEqual([]);
    expect(topLevelNav.some((i) => i.href === '/flows')).toBe(false);
  });

  it('labels /monitoring as Network — checks are authored under Alerts → Monitors (W05e)', () => {
    const item = navSections
      .find((s) => s.id === 'fleet-management')!
      .items.find((i) => i.href === '/monitoring')!;
    expect(item.name).toBe('Network');
    expect(item.labelKey).toBe('nav.networkMonitor');
  });

  it('lists a Ticketing item under Settings, linking to /settings/ticketing (M0, #6224)', () => {
    const item = section('settings').items.find((i) => i.href === '/settings/ticketing');
    expect(item, 'Settings section should link to /settings/ticketing').toBeDefined();
    expect(item?.name).toBe('Ticketing');
    expect(item?.labelKey).toBe('nav.ticketing');
    expect(item?.partnerScopeOnly).toBe(true);
  });

  it('lists one platform-admin-only System entry in Administration, replacing the Deprecations entry (system page W02)', () => {
    const item = section('administration').items.find((i) => i.href === '/admin/system');
    expect(item, 'Administration section should link to /admin/system').toBeDefined();
    expect(item?.labelKey).toBe('nav.system');
    expect(item?.platformAdminOnly).toBe(true);
    const allHrefs = navSections.flatMap((s) => s.items.map((i) => i.href));
    expect(allHrefs.filter((h) => h === '/admin/system')).toHaveLength(1);
    expect(allHrefs).not.toContain('/settings/system/deprecations');
  });

  // D4 (v0.116.0 sweep): /admin/monitor-conversion existed with no nav entry.
  it('lists a platform-admin-only Monitor Conversion entry in Administration', () => {
    const item = section('administration').items.find((i) => i.href === '/admin/monitor-conversion');
    expect(item, 'Administration section should link to /admin/monitor-conversion').toBeDefined();
    expect(item?.platformAdminOnly).toBe(true);
  });

  it('lists a platform-admin-only Preview features entry in Administration', () => {
    const item = section('administration').items.find((i) => i.href === '/admin/preview-features');
    expect(item, 'Administration section should link to /admin/preview-features').toBeDefined();
    expect(item?.labelKey).toBe('nav.previewFeatures');
    expect(item?.platformAdminOnly).toBe(true);
    const allHrefs = navSections.flatMap((s) => s.items.map((i) => i.href));
    expect(allHrefs.filter((h) => h === '/admin/preview-features')).toHaveLength(1);
  });

  it('lists a platform-admin-only Patch Advisories entry in Administration (#14129)', () => {
    const item = section('administration').items.find((i) => i.href === '/admin/patch-advisories');
    expect(item, 'Administration section should link to /admin/patch-advisories').toBeDefined();
    expect(item?.labelKey).toBe('nav.patchAdvisories');
    expect(item?.platformAdminOnly).toBe(true);
  });

  it('lists Deliverable Templates under the Billing section (M3, #6224)', () => {
    const item = section('billing').items.find((i) => i.href === '/settings/deliverable-templates');
    expect(item, 'Billing section should link to /settings/deliverable-templates').toBeDefined();
    expect(item?.name).toBe('Deliverable Templates');
    expect(item?.labelKey).toBe('nav.deliverableTemplates');
    expect(item?.partnerScopeOnly).toBe(true);
  });
});

describe('endpoint messages nav entry', () => {
  it('lives in Fleet Management, once, gated on endpoint_messages:read', () => {
    const hits = [...topLevelNav, ...navSections.flatMap((s) => s.items)].filter((i) => i.href === '/endpoint-messages');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.labelKey).toBe('nav.endpointMessages');
    expect(hits[0]!.requiredPermission).toEqual({ resource: 'endpoint_messages', action: 'read' });
    expect(section('fleet-management').items).toContain(hits[0]);
  });
});

describe('sites nav entry (#9794)', () => {
  it('sits in Fleet Management right after Device Groups, gated only on sites:read (Decisions 1-2)', () => {
    const hits = [...topLevelNav, ...navSections.flatMap((s) => s.items)].filter((i) => i.href === '/settings/sites');
    expect(hits).toHaveLength(1);
    const item = hits[0]!;
    expect(item.labelKey).toBe('nav.sites');
    expect(item.testId).toBe('nav-sites');
    expect(item.requiredPermission).toEqual({ resource: 'sites', action: 'read' });
    // Shown to org-scoped users and single-site orgs alike: no scope gate.
    expect(item.partnerScopeOnly).toBeFalsy();
    const fleet = section('fleet-management').items;
    expect(fleet.indexOf(item)).toBe(fleet.findIndex((i) => i.href === '/devices/groups') + 1);
  });
});

describe('go-to keyboard chords (g then key)', () => {
  it('every chord targets a sidebar nav item and reuses its label key', () => {
    const allNav = [...topLevelNav, ...navSections.flatMap((section) => section.items)];
    for (const shortcut of GO_TO_SHORTCUTS) {
      const item = allNav.find((nav) => nav.href === shortcut.href);
      expect(item, `no sidebar nav item for g ${shortcut.key} → ${shortcut.href}`).toBeDefined();
      expect(shortcut.labelKey).toBe(item!.labelKey);
    }
  });

  it('uses each key at most once', () => {
    const keys = GO_TO_SHORTCUTS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every((k) => /^[a-z]$/.test(k))).toBe(true);
  });
});

describe('sidebar i18n seed', () => {
  it('renders pt-BR top-level labels when selected', async () => {
    await i18n.changeLanguage('pt-BR');
    render(<Sidebar currentPath="/" />);

    expect(await screen.findByText('Painel')).toBeInTheDocument();
    expect(screen.getByText('Dispositivos e ativos')).toBeInTheDocument();
    expect(screen.queryByText('Dashboard')).not.toBeInTheDocument();
  });

  it('renders English labels by default', async () => {
    render(<Sidebar currentPath="/" />);
    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
  });

  it('shows the row-derived pending approval count on the approvals link', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      (url === '/approvals/pending/count'
        ? { ok: true, status: 200, json: async () => ({ count: 3 }) }
        : { ok: false, status: 404, json: async () => ({}) }) as Response,
    );

    render(<Sidebar currentPath="/" />);

    const badge = await screen.findByLabelText('3 pending approvals');
    expect(badge.closest('a')).toHaveAttribute('href', '/approvals');
  });

  it('keeps the previously shown approvals count when a poll returns a malformed body', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      fetchWithAuthMock.mockImplementation(async (url: string) =>
        (url === '/approvals/pending/count'
          ? { ok: true, status: 200, json: async () => ({ count: 3 }) }
          : { ok: false, status: 404, json: async () => ({}) }) as Response,
      );

      render(<Sidebar currentPath="/" />);
      await act(async () => {});
      expect(screen.getByLabelText('3 pending approvals')).toBeInTheDocument();

      // Next poll answers 200 with an unparseable body: the count must NOT be
      // coerced to 0 (an affirmative "nothing pending") — the last good count
      // stays on screen.
      fetchWithAuthMock.mockImplementation(async (url: string) =>
        (url === '/approvals/pending/count'
          ? { ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } }
          : { ok: false, status: 404, json: async () => ({}) }) as Response,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(screen.getByLabelText('3 pending approvals')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }
  });

  it('gives every top-level item a key that resolves in both locales', () => {
    for (const item of topLevelNav) {
      expect(item.labelKey, `missing labelKey for ${item.name}`).toBeTruthy();
      expect(i18n.t(item.labelKey!, { lng: 'pt-BR' })).not.toBe(item.labelKey);
      expect(i18n.t(item.labelKey!, { lng: 'en' })).toBe(item.name);
    }
  });

  it('gives every section and nested item a key that resolves in both locales', () => {
    for (const navSection of navSections) {
      expect(navSection.labelKey, `missing labelKey for section ${navSection.label}`).toBeTruthy();
      expect(i18n.t(navSection.labelKey!, { lng: 'en' })).toBe(navSection.label);
      expect(i18n.t(navSection.labelKey!, { lng: 'pt-BR' })).not.toBe(navSection.labelKey);

      for (const item of navSection.items) {
        expect(item.labelKey, `missing labelKey for ${navSection.label} > ${item.name}`).toBeTruthy();
        expect(i18n.t(item.labelKey!, { lng: 'en' })).toBe(item.name);
        expect(i18n.t(item.labelKey!, { lng: 'pt-BR' })).not.toBe(item.labelKey);
      }
    }
  });

  it('keeps the English and pt-BR navigation keys in exact parity', () => {
    expect(Object.keys(ptBR.nav).sort()).toEqual(Object.keys(en.nav).sort());
  });

  it('keeps hrefs and permission identifiers stable while translating labels', async () => {
    const navigationContract = [...topLevelNav, ...navSections.flatMap((navSection) => navSection.items)]
      .map((item) => ({
        name: item.name,
        href: item.href,
        requiredPermission: item.requiredPermission,
      }));

    for (const locale of ['en', 'pt-BR']) {
      await i18n.changeLanguage(locale);
      for (const item of [...topLevelNav, ...navSections.flatMap((navSection) => navSection.items)]) {
        i18n.t(item.labelKey!);
      }

      expect([...topLevelNav, ...navSections.flatMap((navSection) => navSection.items)].map((item) => ({
        name: item.name,
        href: item.href,
        requiredPermission: item.requiredPermission,
      }))).toEqual(navigationContract);
    }
  });

  it('renders a translated nested item without changing its href', async () => {
    await i18n.changeLanguage('pt-BR');
    render(<Sidebar currentPath="/monitoring" />);

    const nestedLink = await screen.findByText('Rede');
    expect(nestedLink.closest('a')).toHaveAttribute('href', '/monitoring');
    expect(screen.queryByText('Network')).not.toBeInTheDocument();
  });

  it('exposes Software, Software Inventory and Software Policies as separate nav links (#7123)', async () => {
    const { container } = render(<Sidebar currentPath="/" />);
    await waitFor(() => {
      for (const href of ['/software', '/software-inventory', '/software-policies']) {
        expect(container.querySelector(`a[href="${href}"]`), href).not.toBeNull();
      }
    });
  });

  it('gates and labels the new software items like Software (devices:read, own i18n keys)', () => {
    const items = section('fleet-management').items;
    for (const [href, labelKey] of [
      ['/software-inventory', 'nav.softwareInventory'],
      ['/software-policies', 'nav.softwarePolicies'],
    ]) {
      const item = items.find((i) => i.href === href);
      expect(item?.labelKey, href).toBe(labelKey);
      expect(item?.requiredPermission, href).toEqual({ resource: 'devices', action: 'read' });
    }
  });

  it.each(['/software', '/software-inventory', '/software-policies'])(
    'highlights only the matching Software item for path %s',
    async (path) => {
      const { container } = render(<Sidebar currentPath={path} />);
      await waitFor(() => {
        expect(container.querySelector(`a[href="${path}"]`)).not.toBeNull();
      });
      const active = Array.from(container.querySelectorAll('a.bg-primary')).map((a) => a.getAttribute('href'));
      expect(active).toEqual([path]);
    },
  );

  it('switches an already-mounted sidebar when the language changes', async () => {
    render(<Sidebar currentPath="/" />);
    expect(await screen.findByText('Dashboard')).toBeInTheDocument();

    await i18n.changeLanguage('pt-BR');
    await waitFor(() => expect(screen.getByText('Painel')).toBeInTheDocument());
  });
  // The Agreements nav item points at /agreements/templates, and /agreements/signed
  // is a SIBLING route, not a child — prefix matching alone leaves the item dark
  // there. pathAliases is what fixes it, and it is otherwise untested.
  it('keeps the Agreements item active on the sibling /agreements/signed route', async () => {
    const activeHrefIn = (container: HTMLElement) =>
      Array.from(container.querySelectorAll('a.bg-primary')).map((a) => a.getAttribute('href'));

    for (const path of ['/agreements/templates', '/agreements/templates/abc-123', '/agreements/signed']) {
      const { container, unmount } = render(<Sidebar currentPath={path} />);
      await waitFor(() => expect(activeHrefIn(container)).toContain('/agreements/templates'));
      unmount();
    }
  });

  it('does not advertise the retired Alert Templates authoring surface', () => {
    expect(JSON.stringify(navSections)).not.toContain('/settings/alert-templates');
  });
});
