import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('./DeviceDrawer', () => ({
  default: (props: { softwareName: string; vendor?: string | null; onClose: () => void }) => (
    <div data-testid="drawer">
      {props.softwareName}|{props.vendor ?? ''}
      <button type="button" onClick={props.onClose}>close-drawer</button>
    </div>
  ),
}));

import { useAuthStore } from '../../stores/auth';
import { parseListHash } from '../shared/list/useListHashState';
import SoftwareInventory from './SoftwareInventory';

const row = { name: 'Chrome', vendor: 'Google LLC', deviceCount: 3, versions: [{ version: '124.0', count: 2 }], firstSeen: null, lastSeen: null, policyStatus: 'no_policy' };

describe('SoftwareInventory drawer state in the hash', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'write' }] } as never });
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [row], pagination: { total: 1 } }),
    } as unknown as Response);
    window.localStorage.clear();
    window.history.replaceState(null, '', '/software#inventory');
  });

  it('writes the open application to the hash and removes it on close', async () => {
    render(<SoftwareInventory />);
    const table = await screen.findByTestId('software-titles-table');
    fireEvent.click(await within(table).findByRole('button', { name: 'Chrome' }));
    expect(screen.getByTestId('drawer')).toHaveTextContent('Chrome|Google LLC');
    // The list keeps its own keys (sort, page size) beside the drawer's.
    expect(window.location.hash).toBe('#inventory&sort=deviceCount.desc&size=50&app=Chrome&vendor=Google%20LLC');
    fireEvent.click(screen.getByText('close-drawer'));
    await waitFor(() => expect(screen.queryByTestId('drawer')).not.toBeInTheDocument());
    expect(window.location.hash).toBe('#inventory&sort=deviceCount.desc&size=50');
  });

  it('opens the drawer from the device count too', async () => {
    render(<SoftwareInventory />);
    const table = await screen.findByTestId('software-titles-table');
    fireEvent.click(within(table).getByTestId('software-title-devices-["Chrome","Google LLC"]'));
    expect(screen.getByTestId('drawer')).toHaveTextContent('Chrome|Google LLC');
  });

  it('a version opens the drawer on the devices that have it (F12)', async () => {
    render(<SoftwareInventory />);
    const table = await screen.findByTestId('software-titles-table');
    fireEvent.click(await within(table).findByRole('button', { name: 'Show the devices with version 124.0: 2' }));
    expect(screen.getByTestId('drawer')).toHaveTextContent('Chrome|Google LLC');
    expect(parseListHash(window.location.hash, { hashPrefix: 'devices' }).filter?.conditions).toEqual([
      { field: 'software.app.version', operator: 'equals', value: '124.0' },
    ]);
  });

  it('draws the titles on the shared list with row selection', async () => {
    render(<SoftwareInventory />);
    const table = await screen.findByTestId('software-titles-table');
    expect(within(table).getByRole('button', { name: 'Chrome' })).toBeInTheDocument();
    // #7947 W3: titles take bulk actions, so the rows can be ticked; the bar shows once one is.
    expect(within(table).getByTestId('software-titles-table-select-page')).toBeInTheDocument();
    expect(screen.queryByTestId('software-titles-bulk')).not.toBeInTheDocument();
    expect(screen.getByTestId('software-titles-search')).toHaveAttribute('placeholder', 'Search software names');
  });

  it('opens the drawer from a link', async () => {
    window.history.replaceState(null, '', '/software#inventory&app=Edge');
    render(<SoftwareInventory />);
    expect(await screen.findByTestId('drawer')).toHaveTextContent('Edge|');
  });
});
