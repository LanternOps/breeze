import { i18n } from '@/lib/i18n';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { parseListHash } from '../shared/list/useListHashState';
import { deviceGroupDevicesHref } from './list/devicesHref';
import { referencedGroupId } from './deviceGroupMenuData';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: undefined, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const jsonResponse = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

const GROUP = { id: 'group-1', name: 'Domain Controllers', type: 'static', deviceIds: [], deviceCount: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({
    currentOrgId: 'org-focused',
    allOrgs: false,
    organizations: [{ id: 'org-focused', partnerId: 'p-1', name: 'Focused Org', status: 'active', createdAt: '2026-01-01T00:00:00Z' }],
    organizationsLoaded: true,
    error: null,
  });
  mockFetch.mockImplementation(async (url: string) => {
    const path = String(url).split('?')[0];
    if (path === '/device-groups') return jsonResponse({ data: [GROUP], total: 1 });
    if (/^\/device-groups\/[^/]+\/devices$/.test(path)) return jsonResponse({ data: [], total: 0 });
    return jsonResponse({ data: [], pagination: { page: 1, limit: 50, total: 0 } });
  });
});

// Groups were only usable as a device-list filter by hand-pasting a UUID. Each
// group card now deep-links into /devices with the group pre-applied as a chip.
describe('DeviceGroupsPage — view devices link', () => {
  it('links each group card to the device list with a groupId filter in the hash', async () => {
    await i18n.changeLanguage('en');
    render(<DeviceGroupsPage />);
    const link = await waitFor(() => screen.getByTestId('group-view-devices-group-1'));
    expect(link.tagName).toBe('A');
    const href = link.getAttribute('href') ?? '';
    expect(href).toBe(deviceGroupDevicesHref('group-1'));
    const parsed = parseListHash(href.slice('/devices'.length));
    expect(referencedGroupId(parsed.filter)).toBe('group-1');
  });
});

describe('DeviceGroupsPage, the name of a group', () => {
  const PARTNER_GROUP = { ...GROUP, id: 'group-all', name: 'Servers everywhere', ownerScope: 'partner', deviceCount: 7 };
  const serveGroups = (...groups: unknown[]) => {
    const other = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url, init) =>
      String(url).split('?')[0] === '/device-groups' ? jsonResponse({ data: groups, total: groups.length }) : other(url, init));
  };

  it('opens the Devices list with the devices that the number on the row counts', async () => {
    render(<DeviceGroupsPage />);
    const name = await screen.findByRole('link', { name: 'Domain Controllers' });
    expect(screen.getByRole('heading', { level: 2, name: 'Domain Controllers' })).toContainElement(name);
    const href = name.getAttribute('href')!;
    expect(href).toBe(screen.getByTestId('group-device-count-group-1').getAttribute('href'));
    expect(referencedGroupId(parseListHash(href.slice('/devices'.length)).filter)).toBe('group-1');
  });

  it('is text where the number counts every organization and the list would show one', async () => {
    serveGroups(PARTNER_GROUP);
    render(<DeviceGroupsPage />);
    expect(await screen.findByRole('heading', { level: 2, name: 'Servers everywhere' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Servers everywhere' })).toBeNull();
  });

  it('opens the list of a group for all organizations while all organizations are shown', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    serveGroups(PARTNER_GROUP);
    render(<DeviceGroupsPage />);
    expect(await screen.findByRole('link', { name: 'Servers everywhere' })).toHaveAttribute('href', deviceGroupDevicesHref('group-all'));
  });

  it('leaves the checkbox, Edit and the row menu to the keyboard as before', async () => {
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    const box = await screen.findByRole('checkbox', { name: /Domain Controllers/ });
    box.focus();
    await user.keyboard(' ');
    expect(box).toBeChecked();
    await user.tab();
    expect(screen.getByRole('link', { name: 'Domain Controllers' })).toHaveFocus();
    screen.getByTestId('group-actions-group-1').focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByTestId('group-monitor-group-1')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Edit');
    expect(window.location.hash).toBe('#edit=group-1');
  });
});
