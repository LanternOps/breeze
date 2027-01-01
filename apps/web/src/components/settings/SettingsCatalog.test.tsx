import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Perm = { resource: string; action: string };
const state = vi.hoisted(() => ({
  perms: [] as Perm[],
  scope: 'partner' as string | null,
  partnerWide: undefined as boolean | undefined,
  toolSources: false,
  flows: false,
  wisp: false,
  extensionNav: [] as { name: string; href: string }[],
}));

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(async()=>Response.json({autopayEnabled:false})),
  useAuthStore: Object.assign(
    (sel: (s: unknown) => unknown) => sel({ user: { isPlatformAdmin: false, permissions: state.perms, canManagePartnerWide: state.partnerWide } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: state.scope }), useJwtClaims: () => ({ status: 'resolved', claims: { scope: state.scope } }) }));
vi.mock('../../stores/featuresStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/featuresStore')>()),
  useToolSourcesGate: () => ({ enabled: state.toolSources, loaded: true }),
  useFlowsGate: () => ({ enabled: state.flows, loaded: true }),
}));
vi.mock('../../lib/wispVisibility', () => ({ useWispEnabled: () => state.wisp }));
vi.mock('../extensions/useExtensionNavigation', () => ({
  useExtensionNavigation: () => state.extensionNav,
}));

import SettingsCatalog from './SettingsCatalog';
import { SETTINGS_CATALOG } from '../../lib/settingsCatalog';
import { useFeaturesStore } from '../../stores/featuresStore';

const hrefs = (c: HTMLElement) => [...c.querySelectorAll('a[href]')].map((a) => a.getAttribute('href'));

describe('SettingsCatalog', () => {
  it('a search for "sites" still finds the list of sites, at its own address', () => {
    state.perms = [{ resource: 'sites', action: 'read' }];
    const { container } = render(<SettingsCatalog />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'sites' } });
    expect(hrefs(container)).toContain('/sites');
  });

  beforeEach(() => {
    state.perms = [{ resource: '*', action: '*' }];
    state.scope = 'partner';
    state.partnerWide = undefined;
    state.toolSources = false;
    state.flows = false;
    state.wisp = false;
    state.extensionNav = [];
    useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [] });
  });

  it('lists Flow limits only while flows are enabled on the server (W05 #5220)', () => {
    const off = render(<SettingsCatalog />);
    expect(hrefs(off.container)).not.toContain('/settings/flow-limits');
    off.unmount();
    state.flows = true;
    const { container } = render(<SettingsCatalog />);
    expect(hrefs(container)).toContain('/settings/flow-limits');
  });

  it('leaves out the pages that refuse a partner user who is limited to some organizations', () => {
    const refused = [
      '/settings/users', '/settings/roles', '/settings/access-reviews',
      '/settings/connected-apps', '/settings/office-addin-bindings', '/settings/partner#ai-provider',
    ];
    const shown = () => {
      const { container, unmount } = render(<SettingsCatalog />);
      const found = hrefs(container);
      unmount();
      return refused.filter((href) => found.includes(href));
    };
    // Not known yet: the server's answer decides.
    const offered = shown();
    expect(offered).toEqual(expect.arrayContaining(['/settings/users', '/settings/roles', '/settings/access-reviews']));
    state.partnerWide = true;
    expect(shown()).toEqual(offered);
    state.partnerWide = false;
    expect(shown()).toEqual([]);
    // Ticketing is open to that person in part: the routing rules and forms of an organization.
    expect(hrefs(render(<SettingsCatalog />).container)).toContain('/settings/ticketing');
    // A user of one organization manages that organization's people there.
    state.scope = 'organization';
    expect(shown()).toEqual(['/settings/users', '/settings/roles', '/settings/access-reviews']);
  });

  it('renders a grouped card per entry the user may see', () => {
    const { container } = render(<SettingsCatalog />);
    const h = hrefs(container);
    for (const href of ['/settings/roles', '/settings/api-keys', '/settings/ai-agents'])
      expect(h).toContain(href);
    // Saved filters became device groups (#13184); the old page only redirects.
    expect(h).not.toContain('/settings/filters');
    // Alert templates moved to /alerts/monitors; the old card only redirected.
    expect(h).not.toContain('/settings/alert-templates');
    expect(container.querySelectorAll('[data-testid^="settings-group-"]').length).toBeGreaterThan(3);
  });

  it('hides entries the sidebar predicate would hide (permissions, scope, tool sources)', () => {
    state.perms = [{ resource: 'users', action: 'read' }];
    state.scope = 'organization';
    const { container } = render(<SettingsCatalog />);
    const h = hrefs(container);
    expect(h).toContain('/settings/users');
    expect(h).toContain('/settings/roles');
    expect(h).not.toContain('/settings/sso'); // needs sso:admin
    expect(h).not.toContain('/settings/billing'); // partner scope only
    expect(h).not.toContain('/settings/tool-sources'); // server flag off
  });

  // Each card needs what its page's read needs, so no card opens a refusal.
  it.each([
    ['api-keys', 'organizations:read'],
    ['partner-service-principals', 'organizations:read'],
    ['enrollment-keys', 'organizations:read'],
    ['custom-fields', 'devices:read'],
    ['ticket-checklist-templates', 'tickets:read'],
    ['deliverable-templates', 'contracts:read'],
    ['ai-usage', 'ai_sessions:use'],
    ['connected-apps', 'connected_apps:read'],
  ])('shows the %s card only with %s', (id, grant) => {
    state.perms = [{ resource: 'users', action: 'read' }];
    const without = render(<SettingsCatalog />);
    expect(screen.queryByTestId(`settings-card-${id}`)).toBeNull();
    without.unmount();
    const [resource, action] = grant.split(':') as [string, string];
    state.perms = [{ resource, action }];
    render(<SettingsCatalog />);
    expect(screen.getByTestId(`settings-card-${id}`)).toBeTruthy();
  });

  it('keeps the partner-level integration pages from an organization user', () => {
    state.scope = 'organization';
    render(<SettingsCatalog />);
    expect(screen.queryByTestId('settings-card-connected-apps')).toBeNull();
    expect(screen.queryByTestId('settings-card-office-addin-bindings')).toBeNull();
  });

  it('shows SSO and Access Reviews once the role holds the grants (moved out of the sidebar)', () => {
    state.perms = [{ resource: 'users', action: 'read' }, { resource: 'sso', action: 'admin' }];
    const h = hrefs(render(<SettingsCatalog />).container);
    expect(h).toContain('/settings/sso');
    expect(h).toContain('/settings/access-reviews');
  });

  it('filters by search text and shows an empty state', () => {
    const { container } = render(<SettingsCatalog />);
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'variables' } });
    expect(hrefs(container)).toContain('/settings/variables');
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'zzzzqq' } });
    expect(hrefs(container)).toEqual([]);
    expect(screen.getByTestId('settings-no-results')).toBeTruthy();
  });

  it.each([
    ['udf', '/settings/custom-fields'],
    ['tax rate', '/settings/billing'],
    ['installer', '/settings/enrollment-keys'],
    ['mcp', '/settings/tool-sources'],
    ['mfa', '/settings/partner#security'],
    ['business hours', '/settings/ticketing#priorities'],
    ['approval security', '/settings/partner#approval-security'],
    // Words of the menu, for a card that the menu has too.
    ['customers', '/organizations'],
    ['clients', '/organizations'],
    ['offices', '/sites'],
  ])('finds "%s", as Cmd+K does', (word, href) => {
    state.toolSources = true;
    const { container } = render(<SettingsCatalog />);
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: word } });
    expect(hrefs(container)).toContain(href);
    expect(screen.queryByTestId('settings-no-results')).toBeNull();
  });

  it('says of a tab which page it is on, and shows tabs only for a search', () => {
    render(<SettingsCatalog />);
    expect(screen.queryByTestId('settings-group-tabs')).toBeNull();
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'mfa' } });
    const tab = screen.getByTestId('settings-group-tabs').querySelector('a[href="/settings/partner#security"]')!;
    expect(tab).toHaveTextContent('Security');
    expect(tab).toHaveTextContent('On the page Partner');
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'business hours' } });
    expect(screen.getByTestId('settings-group-tabs')).toHaveTextContent('On the page Ticketing');
  });

  it('offers no tab of the partner settings to a user of an organization', () => {
    state.scope = 'organization';
    const { container } = render(<SettingsCatalog />);
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'mfa' } });
    expect(hrefs(container).filter((href) => href?.startsWith('/settings/partner#'))).toEqual([]);
  });

  it('finds a tab whose own card this person does not get, as Cmd+K does', () => {
    state.perms = [{ resource: 'organizations', action: 'read' }];
    const { container } = render(<SettingsCatalog />);
    expect(hrefs(container)).not.toContain('/settings/partner#ai-provider');
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'openai' } });
    expect(hrefs(container)).toContain('/settings/partner#ai-provider');
  });

  it('says on the card of a list which tab of its records the word means', () => {
    render(<SettingsCatalog />);
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'audit retention' } });
    expect(screen.getByTestId('settings-card-organizations')).toHaveTextContent('Open the settings of an organization, then Audit Retention');
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'customers' } });
    expect(screen.getByTestId('settings-card-organizations')).not.toHaveTextContent('Open the settings of');
  });

  it('offers every address once', () => {
    state.toolSources = true;
    const { container } = render(<SettingsCatalog />);
    for (const word of ['ai', 'provider', 'ticketing', 'security', 'billing']) {
      fireEvent.change(screen.getByTestId('settings-search'), { target: { value: word } });
      const found = hrefs(container);
      expect(found.length, word).toBeGreaterThan(0);
      expect(found.filter((href, i) => found.indexOf(href) !== i), word).toEqual([]);
    }
  });

  it('does not promise business hours on the Partner card: they are under Ticketing', () => {
    render(<SettingsCatalog />);
    expect(screen.getByTestId('settings-card-partner')).not.toHaveTextContent(/hours/i);
  });

  it('says on every card what is behind it, and finds a card by those words', () => {
    state.toolSources = state.flows = state.wisp = true;
    state.extensionNav = [{ name: 'Sources', href: '/extensions/workspace/sources' }];
    const { container } = render(<SettingsCatalog />);
    const cards = [...container.querySelectorAll('a[href]')];
    expect(cards.length).toBeGreaterThan(25);
    expect(cards.filter((c) => !c.querySelector('span.text-sm')?.textContent).map((c) => c.getAttribute('href'))).toEqual([]);
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'asset tag' } });
    expect(hrefs(container)).toEqual(['/settings/custom-fields']);
  });

  it('without a match the AI hub says that only AI settings were searched, and links all settings', () => {
    const { unmount } = render(<SettingsCatalog group="ai" />);
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'ticketing' } });
    expect(screen.getByTestId('settings-no-results')).toHaveTextContent('No AI settings match your search.');
    expect(screen.getByRole('link', { name: 'Open all settings' })).toHaveAttribute('href', '/settings');
    unmount();
    render(<SettingsCatalog />);
    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'zzzzqq' } });
    expect(screen.getByTestId('settings-no-results')).toHaveTextContent('No settings match your search.');
    expect(screen.queryByRole('link', { name: 'Open all settings' })).toBeNull();
  });

  // W04 (#10135): the Settings → AI hub is a sidebar entry, not a settings screen.
  it('never renders a sidebar-only entry as a card on the index', () => {
    const { container } = render(<SettingsCatalog />);
    expect(screen.getByTestId('settings-card-ai-agents')).toBeTruthy(); // the AI group itself renders
    expect(screen.queryByTestId('settings-card-ai')).toBeNull();
    expect(hrefs(container)).not.toContain('/settings/ai');
  });

  it('the AI hub lists only AI-group cards, without the group heading, and keeps search', () => {
    const { container } = render(<SettingsCatalog group="ai" />);
    const ids = [...container.querySelectorAll('[data-testid^="settings-card-"]')].map((el) =>
      el.getAttribute('data-testid')!.replace(/^settings-card-/, ''),
    );
    expect(ids).toEqual(expect.arrayContaining(['ai-agents', 'ai-usage', 'ai-models', 'ai-script-authoring']));
    expect(ids.filter((id) => SETTINGS_CATALOG.find((e) => e.id === id)?.group !== 'ai')).toEqual([]);
    expect(ids).not.toContain('ai'); // the hub never lists itself
    expect(container.querySelectorAll('[data-testid^="settings-group-"]')).toHaveLength(1);
    expect(container.querySelector('h2')).toBeNull(); // the page title already says "AI settings"

    fireEvent.change(screen.getByTestId('settings-search'), { target: { value: 'usage' } });
    expect(hrefs(container)).toEqual(['/settings/ai-usage']);
  });

  it('hides Knowledge sources until the workspace extension contributes navigation', () => {
    state.extensionNav = [{ name: 'Other', href: '/extensions/other-ext/home' }];
    const { container, unmount } = render(<SettingsCatalog group="ai" />);
    expect(hrefs(container)).not.toContain('/extensions/workspace/sources');
    unmount();

    state.extensionNav = [{ name: 'Wisp Sources', href: '/extensions/workspace/sources' }];
    const shown = render(<SettingsCatalog group="ai" />);
    expect(hrefs(shown.container)).toContain('/extensions/workspace/sources');
    expect(screen.getByTestId('settings-card-knowledge-sources').textContent).toContain('Knowledge sources');
  });

  it('shows the Beta tag on the four beta cards', () => {
    state.wisp = true;
    state.extensionNav = [{ name: 'Sources', href: '/extensions/workspace/sources' }];
    const { container } = render(<SettingsCatalog />);
    for (const [id, key] of [
      ['ai-script-authoring', 'script_ai'],
      ['wisp-memory', 'wisp'],
      ['knowledge-sources', 'knowledge_sources'],
      ['connected-apps', 'mcp_oauth'],
    ] as const) {
      const card = container.querySelector(`[data-testid="settings-card-${id}"]`);
      expect(card, id).not.toBeNull();
      expect(card!.querySelector(`[data-testid="maturity-badge-${key}"]`), id).not.toBeNull();
    }
    expect(container.querySelector('[data-testid="settings-card-roles"] [data-testid^="maturity-badge-"]')).toBeNull();
  });
});
