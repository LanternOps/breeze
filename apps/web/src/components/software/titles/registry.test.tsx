import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// The registry is the page's only source of row actions and status lines
// (#7947 W2): a provider appended here shows up without editing the page.

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../DeviceDrawer', () => ({ default: () => null }));

const extraRun = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('./registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./registry')>();
  const extra: (typeof actual.SOFTWARE_TITLE_ACTION_PROVIDERS)[number] = () => ({
    actions: [{ id: 'removeFromDevices', label: 'Remove from devices', appliesTo: () => true, surfaces: ['row'], run: extraRun }],
    element: <div data-testid="extra-provider-dialog" />,
  });
  return {
    ...actual,
    SOFTWARE_TITLE_ACTION_PROVIDERS: [...actual.SOFTWARE_TITLE_ACTION_PROVIDERS, extra],
    SOFTWARE_TITLE_STATUS_LINES: [
      (row: { name: string }) => (row.name === 'Zoom' ? <span data-testid="extra-status-line">Removing from 2 devices</span> : null),
      () => null,
    ],
  };
});

import SoftwareInventory from '../SoftwareInventory';
import { titleRowId } from './types';

const ORG = '11111111-2222-4333-8444-555566667777';
const rows = [
  { name: 'Zoom', vendor: 'Zoom Video', deviceCount: 2, versions: [], firstSeen: null, lastSeen: null, policyStatus: 'blocked' },
  { name: 'Slack', vendor: null, deviceCount: 1, versions: [], firstSeen: null, lastSeen: null, policyStatus: 'no_policy' },
];
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

function openMenu(rowId: string) {
  const table = screen.getByTestId('software-titles-table');
  fireEvent.click(within(table).getByTestId(`software-titles-menu-${rowId}`));
}

describe('software title registry', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(json({ data: rows, pagination: { total: 2 } })));
    extraRun.mockClear();
    useOrgStore.setState({
      currentOrgId: ORG,
      allOrgs: false,
      organizations: [{ id: ORG, name: 'Org One' }] as never,
      organizationsLoaded: true,
      error: null,
    });
    window.history.replaceState(null, '', '/software#inventory');
  });

  it('a provider appended in the test appears in the row menu without editing SoftwareInventory.tsx', async () => {
    render(<SoftwareInventory />);
    const zoom = titleRowId({ name: 'Zoom', vendor: 'Zoom Video' });
    await screen.findAllByTestId(`software-title-name-${zoom}`);
    openMenu(zoom);
    const items = screen.getAllByRole('menuitem').map((el) => el.textContent);
    expect(items).toEqual([
      expect.stringContaining('Approve'),
      expect.stringContaining('Deny'),
      expect.stringContaining('Clear Status'),
      expect.stringContaining('Create Policy'),
      expect.stringContaining('Add to existing policy'),
      expect.stringContaining('Remove from devices'),
    ]);
    fireEvent.click(screen.getByTestId(`software-titles-action-removeFromDevices-${zoom}`));
    await waitFor(() => expect(extraRun).toHaveBeenCalledWith({ mode: 'ids', ids: [zoom], facts: [] }, [expect.objectContaining({ name: 'Zoom' })]));
    // The provider's dialog is rendered once by the page.
    expect(screen.getAllByTestId('extra-provider-dialog')).toHaveLength(1);
  });

  it('a status line provider renders under the badge', async () => {
    render(<SoftwareInventory />);
    const zoom = titleRowId({ name: 'Zoom', vendor: 'Zoom Video' });
    const slack = titleRowId({ name: 'Slack', vendor: null });
    const table = await screen.findByTestId('software-titles-table');
    const zoomStatus = await within(table).findByTestId(`software-title-status-${zoom}`);
    expect(zoomStatus).toHaveTextContent('Blocked');
    expect(within(zoomStatus).getByTestId('extra-status-line')).toHaveTextContent('Removing from 2 devices');
    expect(within(within(table).getByTestId(`software-title-status-${slack}`)).queryByTestId('extra-status-line')).toBeNull();
  });

  it('with all organizations selected the list writes are disabled with the reason, Create policy is not', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    render(<SoftwareInventory />);
    const zoom = titleRowId({ name: 'Zoom', vendor: 'Zoom Video' });
    await screen.findAllByTestId(`software-title-name-${zoom}`);
    openMenu(zoom);
    for (const id of ['approve', 'deny', 'clear']) {
      const item = screen.getByTestId(`software-titles-action-${id}-${zoom}`);
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(item).toHaveTextContent('Choose an organization to change its software lists');
    }
    expect(screen.getByTestId(`software-titles-action-createPolicy-${zoom}`)).not.toHaveAttribute('aria-disabled');
    fireEvent.click(screen.getByTestId(`software-titles-action-approve-${zoom}`));
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/software-inventory/approve'))).toBe(false);
  });

  it('a title with no policy has no Clear Status in its menu', async () => {
    render(<SoftwareInventory />);
    const slack = titleRowId({ name: 'Slack', vendor: null });
    await screen.findAllByTestId(`software-title-name-${slack}`);
    openMenu(slack);
    expect(screen.queryByTestId(`software-titles-action-clear-${slack}`)).toBeNull();
    expect(screen.getByTestId(`software-titles-action-approve-${slack}`)).toBeInTheDocument();
  });
});

describe('software titles after a change', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
    fetchMock.mockReset();
    window.localStorage.clear();
    useOrgStore.setState({
      currentOrgId: ORG,
      allOrgs: false,
      organizations: [{ id: ORG, name: 'Org One' }] as never,
      organizationsLoaded: true,
      error: null,
    });
    window.history.replaceState(null, '', '/software#inventory&q=zo&page=2');
  });

  it('reads the list again on the same page and search after Approve', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(url.startsWith('/software-inventory/approve') ? json({ success: true }) : json({ data: rows, pagination: { total: 120 } })),
    );
    render(<SoftwareInventory />);
    const zoom = titleRowId({ name: 'Zoom', vendor: 'Zoom Video' });
    await screen.findAllByTestId(`software-title-name-${zoom}`);
    const reads = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/software-inventory?'));
    const before = reads().length;
    openMenu(zoom);
    fireEvent.click(screen.getByTestId(`software-titles-action-approve-${zoom}`));
    await waitFor(() => expect(reads().length).toBe(before + 1));
    const last = new URLSearchParams(reads().at(-1)!.split('?')[1]);
    expect(last.get('search')).toBe('zo');
    expect(last.get('offset')).toBe('50');
    expect(await screen.findAllByTestId(`software-title-name-${zoom}`)).not.toHaveLength(0);
  });
});
