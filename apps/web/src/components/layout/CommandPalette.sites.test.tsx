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
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { useUiStore } from '../../stores/uiStore';
import { i18n, loadLocale } from '../../lib/i18n';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const SITE_1 = '33333333-3333-4333-8333-333333333333';
const SITE_2 = '44444444-4444-4444-8444-444444444444';

const org = (id: string, name: string) => ({ id, name, partnerId: 'partner-1', status: 'active' }) as Organization;

const SITE_RESULTS = [
  { type: 'sites', id: SITE_1, title: 'Harbor Branch', orgId: ORG_A, orgName: 'Acme', href: `/sites/${SITE_1}` },
  { type: 'sites', id: SITE_2, title: 'Harbor Branch East', orgId: ORG_B, orgName: 'Vega Corp', href: `/sites/${SITE_2}` },
];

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

beforeEach(async () => {
  fetchWithAuthMock.mockReset();
  navigateToMock.mockClear();
  respondWith(SITE_RESULTS);
  useUiStore.setState({ isCommandPaletteOpen: false, isShortcutsHelpOpen: false });
  useOrgStore.setState({ currentOrgId: null, organizations: [org(ORG_A, 'Acme'), org(ORG_B, 'Vega Corp')] });
  await i18n.changeLanguage('en');
});

afterEach(() => {
  useOrgStore.setState({ currentOrgId: null, organizations: [] });
  window.history.replaceState(null, '', '/');
});

// #14526: a site is a search result, labelled with its organization, and
// offers its record's tabs as sub-results.
describe('CommandPalette — sites as results (#14526)', () => {
  it('renders a Sites group', async () => {
    open();
    search('harbor');

    const section = await screen.findByTestId('palette-section-sites');
    expect(within(section).getByTestId('palette-section-heading').textContent).toBe('Sites');
    const siteRow = within(section).getByText('Harbor Branch East').closest('button')!;
    expect(within(siteRow).getByTestId('palette-item-org').textContent).toBe('Vega Corp');

    fireEvent.click(within(section).getByText('Harbor Branch'));
    expect(navigateToMock).toHaveBeenCalledWith(`/sites/${SITE_1}`);
  });

  it("each site offers Devices, Policies, Details sub-results linking to the record's tabs", async () => {
    open();
    search('harbor');

    const section = await screen.findByTestId('palette-section-sites');
    const subResults = within(section).getAllByTestId('palette-sub-result');
    expect(subResults.map((el) => within(el).getByTestId('palette-item-title').textContent)).toEqual([
      'Harbor Branch · Devices',
      'Harbor Branch · Configuration Policies',
      'Harbor Branch · Details',
      'Harbor Branch East · Devices',
      'Harbor Branch East · Configuration Policies',
      'Harbor Branch East · Details',
    ]);
    // The organization label stays on the site row, not on each tab.
    subResults.forEach((el) => expect(within(el).queryByTestId('palette-item-org')).toBeNull());
  });

  it.each([
    [0, 'devices'],
    [1, 'policies'],
    [2, 'details'],
  ] as const)('sub-result %i opens the record on its #%s tab', async (index, hash) => {
    open();
    search('harbor');

    const rows = within(await screen.findByTestId('palette-section-sites')).getAllByTestId('palette-sub-result');
    fireEvent.click(rows[index]!);

    expect(navigateToMock).toHaveBeenCalledWith(`/sites/${SITE_1}#${hash}`);
  });

  it('opens the record directly when an older server answers with the former address', async () => {
    respondWith([{ ...SITE_RESULTS[0], href: `/settings/sites/${SITE_1}` }]);
    open();
    search('harbor');

    const section = await screen.findByTestId('palette-section-sites');
    fireEvent.click(within(section).getAllByTestId('palette-sub-result')[1]!);
    expect(navigateToMock).toHaveBeenLastCalledWith(`/sites/${SITE_1}#policies`);
  });

  it('opens the record itself from the former address', async () => {
    respondWith([{ ...SITE_RESULTS[0], href: `/settings/sites/${SITE_1}` }]);
    open();
    search('harbor');

    fireEvent.click(within(await screen.findByTestId('palette-section-sites')).getByText('Harbor Branch'));
    expect(navigateToMock).toHaveBeenLastCalledWith(`/sites/${SITE_1}`);
  });

  it('a site tab on the open record switches the tab by hash, without a navigation', async () => {
    window.history.replaceState(null, '', `/sites/${SITE_1}#details`);
    open();
    search('harbor');

    const rows = within(await screen.findByTestId('palette-section-sites')).getAllByTestId('palette-sub-result');
    fireEvent.click(rows[0]!);

    expect(window.location.hash).toBe('#devices');
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it('localizes the group heading and the tab names', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    respondWith(SITE_RESULTS.slice(0, 1));
    open();
    search('harbor');

    const section = await screen.findByTestId('palette-section-sites');
    expect(within(section).getByTestId('palette-section-heading').textContent).toBe('Standorte');
    expect(within(section).getAllByTestId('palette-sub-result').map((el) => el.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('Harbor Branch · Geräte')]),
    );
  });
});
