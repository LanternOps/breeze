import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('./DeviceDrawer', () => ({ default: () => <div data-testid="title-drawer" /> }));

import SoftwareInventory from './SoftwareInventory';
import { titleRowId } from './titles/types';

const ORG = '11111111-2222-4333-8444-555566667777';
const ROWS = ['Zoom', 'Slack'].map((name) => ({
  name, vendor: 'Vendor', deviceCount: 2, versions: [], firstSeen: null, lastSeen: null, policyStatus: 'no_policy', allowedRequired: false,
}));
const idOf = (name: string) => titleRowId({ name, vendor: 'Vendor' });
const grant = (action: string) => ({ resource: 'devices', action });

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    const body = url.startsWith('/software-inventory?') ? { data: ROWS, pagination: { total: 2 } } : {};
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
  window.localStorage.clear();
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, organizations: [{ id: ORG, name: 'Org One' }] as never, organizationsLoaded: true, error: null });
  window.history.replaceState(null, '', '/software-inventory#inventory');
});

// Create policy ends in POST /software-policies, which requires devices.write.
describe('SoftwareInventory Create policy follows devices:write', () => {
  it.each([
    ['devices:read and devices:write', [grant('read'), grant('write')], true],
    ['devices:read and devices:execute', [grant('read'), grant('execute')], false],
    ['devices:read alone', [grant('read')], false],
    ['permissions still loading', undefined, false],
  ] as const)('%s', async (_name, permissions, offered) => {
    useAuthStore.setState({ user: { permissions } as never });
    render(<SoftwareInventory />);
    const table = await screen.findByTestId('software-titles-table');
    expect(await within(table).findByText('Zoom')).toBeInTheDocument();
    expect(within(table).getByText('Slack')).toBeInTheDocument();
    const menu = within(table).queryByTestId(`software-titles-menu-${idOf('Zoom')}`);
    if (menu) fireEvent.click(menu);
    expect(screen.queryByTestId(`software-titles-action-createPolicy-${idOf('Zoom')}`) !== null).toBe(offered);
  });

  it('a person who may only read gets no row menu and still opens a title', async () => {
    useAuthStore.setState({ user: { permissions: [grant('read')] } as never });
    render(<SoftwareInventory />);
    const table = await screen.findByTestId('software-titles-table');
    const name = await within(table).findByText('Zoom');
    expect(within(table).queryByTestId(`software-titles-menu-${idOf('Zoom')}`)).toBeNull();
    fireEvent.click(name);
    expect(await screen.findByTestId('title-drawer')).toBeInTheDocument();
  });
});
