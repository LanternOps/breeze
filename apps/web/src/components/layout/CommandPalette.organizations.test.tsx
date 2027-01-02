import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const navigateToMock = vi.hoisted(() => vi.fn(async () => 'soft' as const));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));

import CommandPalette from './CommandPalette';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { useUiStore } from '../../stores/uiStore';
import { i18n, loadLocale } from '../../lib/i18n';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

const org = (id: string, name: string) => ({ id, name, partnerId: 'partner-1', status: 'active' }) as Organization;

const ORG_RESULTS = [
  { type: 'organizations', id: ORG_A, title: 'Acme', href: `/organizations/${ORG_A}` },
  { type: 'organizations', id: ORG_B, title: 'Acme Labs', href: `/organizations/${ORG_B}` },
];

const ALL_GRANTS = [{ resource: '*', action: '*' }];

function setPermissions(permissions: Array<{ resource: string; action: string }> | undefined) {
  useAuthStore.setState({
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false, permissions },
  } as never);
}

function open() {
  render(<CommandPalette />);
  act(() => { useUiStore.getState().openCommandPalette(); });
}

function search(q: string) {
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: q } });
}

function respondWith(results: unknown[]) {
  fetchWithAuthMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ results }) });
}

async function subResultTitles(): Promise<string[]> {
  const section = await screen.findByTestId('palette-section-organizations');
  return within(section)
    .getAllByTestId('palette-sub-result')
    .map((el) => within(el).getByTestId('palette-item-title').textContent ?? '');
}

beforeEach(async () => {
  fetchWithAuthMock.mockReset();
  navigateToMock.mockClear();
  respondWith(ORG_RESULTS);
  setPermissions(ALL_GRANTS);
  useUiStore.setState({ isCommandPaletteOpen: false, isShortcutsHelpOpen: false });
  useOrgStore.setState({
    currentOrgId: null,
    organizations: [org(ORG_A, 'Acme'), org(ORG_B, 'Acme Labs')],
    serviceManagementMode: 'native',
  });
  await i18n.changeLanguage('en');
});

afterEach(() => {
  useOrgStore.setState({ currentOrgId: null, organizations: [], serviceManagementMode: 'native' });
  useAuthStore.setState({ user: null, tokens: null } as never);
  window.history.replaceState(null, '', '/');
});

// #14527: an organization is a search result, and offers its record's tabs as
// sub-results, the tabs the record itself would show this user.
describe('CommandPalette — organizations as results (#14527)', () => {
  it('renders an Organizations group whose rows open the record', async () => {
    open();
    search('acme');

    const section = await screen.findByTestId('palette-section-organizations');
    expect(within(section).getByTestId('palette-section-heading').textContent).toBe('Organizations');
    // The row is the organization itself: it carries no organization label.
    const row = within(section).getByText('Acme Labs').closest('button')!;
    expect(within(row).queryByTestId('palette-item-org')).toBeNull();

    fireEvent.click(within(section).getByText('Acme'));
    expect(navigateToMock).toHaveBeenCalledWith(`/organizations/${ORG_A}`);
  });

  it('lists the Organizations group before Sites', async () => {
    respondWith([
      ...ORG_RESULTS.slice(0, 1),
      { type: 'sites', id: '33333333-3333-4333-8333-333333333333', title: 'Acme HQ', orgId: ORG_A, orgName: 'Acme', href: '/sites/33333333-3333-4333-8333-333333333333' },
    ]);
    open();
    search('acme');

    await screen.findByTestId('palette-section-organizations');
    const ids = screen.getAllByTestId(/^palette-section-(organizations|sites)$/).map((el) => el.dataset.testid);
    expect(ids).toEqual(['palette-section-organizations', 'palette-section-sites']);
  });

  // #12683: the Users tab also needs access to every organization of the partner.
  it.each([
    ['a full-partner member', 'partner', true, true],
    ['a member with selected organizations', 'partner', false, false],
    ['a system session', 'system', true, false],
  ])('Users sub-result for %s: %s/%s -> %s', async (_who, scope, canManagePartnerWide, offered) => {
    useAuthStore.setState({
      tokens: { accessToken: `h.${btoa(JSON.stringify({ scope, partnerId: 'partner-1' }))}.s`, expiresAt: Date.now() + 60_000 },
      user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false, permissions: ALL_GRANTS, canManagePartnerWide },
    } as never);
    respondWith(ORG_RESULTS.slice(0, 1));
    open();
    search('acme');
    expect((await subResultTitles()).includes('Acme · Users')).toBe(offered);
  });

  it('tabs follow visibleTabs: every tab but Overview for a user with every grant', async () => {
    respondWith(ORG_RESULTS.slice(0, 1));
    open();
    search('acme');

    expect(await subResultTitles()).toEqual([
      'Acme · Contacts',
      'Acme · Sites',
      'Acme · Devices',
      'Acme · Tickets',
      'Acme · Contracts & Billing',
      'Acme · Service',
      'Acme · Documents',
      'Acme · Trust Center',
      'Acme · Activity',
    ]);
  });

  it('tabs follow visibleTabs: a tab whose grant the user lacks is not offered', async () => {
    setPermissions([
      { resource: 'organizations', action: 'read' },
      { resource: 'devices', action: 'read' },
    ]);
    respondWith(ORG_RESULTS.slice(0, 1));
    open();
    search('acme');

    expect(await subResultTitles()).toEqual([
      'Acme · Contacts',
      'Acme · Sites',
      'Acme · Devices',
      'Acme · Trust Center',
    ]);
  });

  it('tabs follow visibleTabs: Service Management off hides Tickets and Contracts & Billing', async () => {
    useOrgStore.setState({ serviceManagementMode: 'off' });
    respondWith(ORG_RESULTS.slice(0, 1));
    open();
    search('acme');

    const titles = await subResultTitles();
    expect(titles).not.toContain('Acme · Tickets');
    expect(titles).not.toContain('Acme · Contracts & Billing');
    expect(titles).toContain('Acme · Devices');
  });

  it("a sub-result opens the record on that tab's hash", async () => {
    respondWith(ORG_RESULTS.slice(0, 1));
    open();
    search('acme');

    const section = await screen.findByTestId('palette-section-organizations');
    const tickets = within(section)
      .getAllByTestId('palette-sub-result')
      .find((el) => el.textContent?.includes('Acme · Tickets'))!;
    fireEvent.click(tickets);

    expect(navigateToMock).toHaveBeenCalledWith(`/organizations/${ORG_A}#tickets`);
  });

  it('localizes the group heading and the tab names', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    respondWith(ORG_RESULTS.slice(0, 1));
    open();
    search('acme');

    const section = await screen.findByTestId('palette-section-organizations');
    expect(within(section).getByTestId('palette-section-heading').textContent).toBe('Organisationen');
    expect(within(section).getAllByTestId('palette-sub-result').map((el) => el.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('Acme · Geräte')]),
    );
  });
});
