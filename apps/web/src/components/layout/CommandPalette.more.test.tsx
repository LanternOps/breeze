import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
const navigateToMock = vi.hoisted(() => vi.fn(async () => 'soft' as const));
const openInAllOrganizationsMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchWithAuthMock,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));
vi.mock('../../lib/paletteMore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/paletteMore')>()),
  openInAllOrganizations: openInAllOrganizationsMock,
}));

import CommandPalette from './CommandPalette';
import { useAuthStore } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { useUiStore } from '../../stores/uiStore';
import { i18n } from '../../lib/i18n';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const NORTH = 'Association of Independent Municipal Waterworks, Northern Region';
const SOUTH = 'Association of Independent Municipal Waterworks, Southern Region';
const org = (id: string, name: string) => ({ id, name, partnerId: 'partner-1', status: 'active' }) as Organization;

const DEVICES = [
  { type: 'devices', id: 'd1', title: 'FRONTDESK-01', description: 'online', orgId: ORG_A, orgName: NORTH },
  { type: 'devices', id: 'd2', title: 'FRONTDESK-01', description: 'online', orgId: ORG_B, orgName: SOUTH },
];

function answer(body: unknown) {
  fetchWithAuthMock.mockResolvedValue({ ok: true, status: 200, json: async () => body });
}
function searchFor(q: string) {
  render(<CommandPalette />);
  act(() => { useUiStore.getState().openCommandPalette(); });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: q } });
}
const section = (id: string) => screen.findByTestId(`palette-section-${id}`);
const titles = (el: HTMLElement) => within(el).getAllByTestId('palette-item-title').map((title) => title.textContent);

beforeEach(async () => {
  fetchWithAuthMock.mockReset();
  navigateToMock.mockClear();
  openInAllOrganizationsMock.mockClear();
  useAuthStore.setState({ user: { id: 'u1', email: 'a@example.com', name: 'A', isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }] } } as never);
  useUiStore.setState({ isCommandPaletteOpen: false, isShortcutsHelpOpen: false });
  useOrgStore.setState({ currentOrgId: null, organizations: [org(ORG_A, NORTH), org(ORG_B, SOUTH)], serviceManagementMode: 'native' });
  await i18n.changeLanguage('en');
});
afterEach(() => {
  useOrgStore.setState({ currentOrgId: null, organizations: [] });
  useAuthStore.setState({ user: null, tokens: null } as never);
  window.history.replaceState(null, '', '/');
});

describe('CommandPalette: more of a kind than it shows', () => {
  it('ends the kind with a row that opens its list with the search', async () => {
    answer({ results: DEVICES, more: ['devices'] });
    searchFor('frontdesk');
    const devices = await section('devices');
    expect(titles(devices)).toEqual(['FRONTDESK-01', 'FRONTDESK-01', 'All devices matching "frontdesk"']);
    fireEvent.click(within(devices).getByText('All devices matching "frontdesk"'));
    expect(navigateToMock).toHaveBeenCalledWith('/devices#removed=1&q=frontdesk');
    expect(openInAllOrganizationsMock).not.toHaveBeenCalled();
  });

  it('has no such row when everything is shown', async () => {
    answer({ results: DEVICES });
    searchFor('frontdesk');
    expect(titles(await section('devices'))).toEqual(['FRONTDESK-01', 'FRONTDESK-01']);
  });

  it('reaches the row with the arrow keys and opens it with Enter', async () => {
    answer({ results: DEVICES, more: ['devices'] });
    searchFor('frontdesk');
    await section('devices');
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    const marked = screen.getByRole('option', { selected: true });
    expect(marked).toHaveTextContent('All devices matching "frontdesk"');
    expect(screen.getByRole('searchbox')).toHaveAttribute('aria-activedescendant', marked.id);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(navigateToMock).toHaveBeenCalledWith('/devices#removed=1&q=frontdesk');
  });

  // The list shows the organization of the header; the search covered all of them.
  it('with one organization in the header opens the list of all organizations, and says so', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A });
    answer({ results: DEVICES, more: ['devices'] });
    searchFor('frontdesk');
    const row = within(await section('devices')).getByText('All devices matching "frontdesk"').closest('button')!;
    expect(row).toHaveTextContent('All organizations');
    fireEvent.click(row);
    expect(openInAllOrganizationsMock).toHaveBeenCalledExactlyOnceWith('/devices#removed=1&q=frontdesk', 'Showing all organizations');
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it('keeps the organization of the header when the search was only in that one', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A });
    answer({ results: DEVICES.slice(0, 1), more: ['devices'] });
    searchFor('frontdesk');
    fireEvent.click(screen.getByTestId('palette-this-customer-only'));
    fireEvent.click(await screen.findByText('All devices matching "frontdesk"'));
    expect(navigateToMock).toHaveBeenCalledWith('/devices#removed=1&q=frontdesk');
    expect(openInAllOrganizationsMock).not.toHaveBeenCalled();
  });

  it('says how many are shown of a kind whose list takes no search', async () => {
    useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: true } }) as never);
    answer({ results: [{ type: 'flows', id: 'f1', title: 'Nightly cleanup', orgId: null }, { type: 'flows', id: 'f2', title: 'Nightly check', orgId: null }], more: ['flows'] });
    searchFor('nightly');
    const flows = await section('flows');
    expect(titles(flows)).toEqual(['Nightly cleanup', 'Nightly check']);
    expect(within(flows).getByText('Showing the first 2')).toBeInTheDocument();
    expect(flows).toHaveAccessibleDescription('Showing the first 2');
  });

  // The Devices list takes no search of one character, so there is no row to open it.
  it('says how many devices are shown for a search of one character', async () => {
    answer({ results: DEVICES, more: ['devices'] });
    searchFor('f');
    const devices = await section('devices');
    expect(titles(devices)).toEqual(['FRONTDESK-01', 'FRONTDESK-01']);
    expect(devices).toHaveAccessibleDescription('Showing the first 2');
  });

  // The list behind the row holds only the open tickets; the search finds the closed ones too.
  it('says how many tickets are shown beside the row that opens the open ones', async () => {
    const ticket = (n: number) => ({ type: 'tickets', id: `t${n}`, title: `T-${n} Printer`, description: 'closed', orgId: ORG_A, orgName: NORTH });
    answer({ results: [ticket(1), ticket(2)], more: ['tickets'] });
    searchFor('printer');
    const tickets = await section('tickets');
    expect(titles(tickets)).toEqual(['T-1 Printer', 'T-2 Printer', 'Open tickets matching "printer"']);
    expect(tickets).toHaveAccessibleDescription('Showing the first 2');
  });

  it('ends the devices found later by an address with such a row, and says nothing under the names', async () => {
    const late = { type: 'devices', id: 's1', title: 'PC-1', orgId: ORG_A, orgName: NORTH, match: { field: 'ipAddress', value: '10.0.0.5' } };
    fetchWithAuthMock.mockImplementation(async (url: string) => ({
      ok: true, status: 200,
      json: async () => (url.includes('deviceFields') ? { results: [...DEVICES, late], more: ['identifiers'] } : { results: DEVICES }),
    }));
    searchFor('10.0.0');
    const found = await section('devices-by-identifier');
    expect(titles(found)).toEqual(['PC-1', 'All devices matching "10.0.0"']);
    expect(found).not.toHaveAccessibleDescription();
    expect(screen.getByTestId('palette-lookup-status')).toHaveTextContent(/: 1$/);
    expect(titles(await section('devices'))).toEqual(['FRONTDESK-01', 'FRONTDESK-01']);
    expect(within(await section('devices')).queryByText(/Showing the first/)).toBeNull();
    fireEvent.click(within(found).getByText('All devices matching "10.0.0"'));
    expect(navigateToMock).toHaveBeenCalledWith('/devices#removed=1&q=10.0.0');
  });

  const hit = (n: number, field: string, value: string) => ({ type: 'devices', id: `s${n}`, title: `PC-${n}`, orgId: ORG_A, orgName: NORTH, match: { field, value } });

  it('opens the devices found by a serial number, which their list searches too', async () => {
    answer({ results: [hit(1, 'serialNumber', 'C02XK1'), hit(2, 'serialNumber', 'C02XK2')], more: ['identifiers'] });
    searchFor('C02XK');
    const devices = await section('devices');
    expect(titles(devices)).toEqual(['PC-1', 'PC-2', 'All devices matching "C02XK"']);
    expect(devices).not.toHaveAccessibleDescription();
  });

  it('has one such row when there are more by the name and by the serial number', async () => {
    answer({ results: [DEVICES[0], hit(1, 'serialNumber', 'C02XK1')], more: ['devices', 'identifiers'] });
    searchFor('C02XK');
    expect(titles(await section('devices'))).toEqual(['FRONTDESK-01', 'PC-1', 'All devices matching "C02XK"']);
  });

  // The list does not search MAC addresses.
  it('says how many are shown when one was found by its MAC address', async () => {
    answer({ results: [hit(1, 'ipAddress', 'fe80::1a:2b3c'), hit(2, 'macAddress', '00:1a:2b:3c:00:02')], more: ['identifiers'] });
    searchFor('1a:2b');
    const devices = await section('devices');
    expect(titles(devices)).toEqual(['PC-1', 'PC-2']);
    expect(devices).toHaveAccessibleDescription('Showing the first 2');
  });
});

describe('CommandPalette: several organizations', () => {
  it('names the whole organization in the second line of a device', async () => {
    answer({ results: DEVICES });
    searchFor('frontdesk');
    const row = (await screen.findByText(SOUTH)).closest('button')!;
    const label = within(row).getByTestId('palette-item-org');
    const title = within(row).getByTestId('palette-item-title');
    expect(title.nextElementSibling).toBe(label);
    for (const el of [title, label]) {
      expect(el).toHaveClass('wrap-anywhere');
      expect(el).not.toHaveClass('truncate');
    }
  });
});

describe('CommandPalette: the pages of an organization', () => {
  const ORGS = [
    { type: 'organizations', id: ORG_A, title: NORTH, href: `/organizations/${ORG_A}` },
    { type: 'organizations', id: ORG_B, title: SOUTH, href: `/organizations/${ORG_B}` },
  ];

  it('shows the pages of an organization only when it is the only one found', async () => {
    answer({ results: ORGS });
    searchFor('association');
    expect(titles(await section('organizations'))).toEqual([NORTH, SOUTH]);
  });

  it('shows them for the only one', async () => {
    answer({ results: ORGS.slice(0, 1) });
    searchFor('northern');
    await waitFor(async () => expect(titles(await section('organizations'))).toContain(`${NORTH} · Contacts`));
  });

  it('does not show them for one organization when there are more than the answer holds', async () => {
    answer({ results: ORGS.slice(0, 1), more: ['organizations'] });
    searchFor('association');
    expect(titles(await section('organizations'))).toEqual([NORTH, 'All organizations matching "association"']);
  });
});
