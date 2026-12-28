import '@/lib/i18n';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import DiscoveredAssetList from './DiscoveredAssetList';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const asset = (id: string, hostname: string | null, more: object) => ({ id, hostname, isOnline: true, openPorts: [], ...more });
const ASSETS = [
  asset('a1', 'sw-10', { assetType: 'switch', approvalStatus: 'approved', ipAddress: '10.0.0.10', lastSeenAt: '2026-06-22T00:00:00.000Z' }),
  asset('a2', 'sw-9', { assetType: 'printer', approvalStatus: 'pending', ipAddress: '10.0.0.9', lastSeenAt: '2026-06-24T00:00:00.000Z' }),
  asset('a3', 'ap-1', { assetType: 'router', approvalStatus: 'dismissed', ipAddress: '10.0.0.3', lastSeenAt: null }),
];

const ids = () => within(screen.getByTestId('responsive-table-desktop')).getAllByTestId(/^discovered-asset-host-/).map((el) => el.dataset.testid!.slice(-2));
const sort = (key: string) => fireEvent.click(screen.getByTestId(`discovered-assets-sort-${key}`));

beforeEach(() => {
  window.history.replaceState(null, '', '/discovery#assets&assets.sort=host');
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ data: ASSETS }) }) as unknown as Response);
});

it('sorts the found assets by the column that is pressed and keeps it in the address', async () => {
  render(<DiscoveredAssetList />);
  await waitFor(() => expect(ids()).toEqual(['a3', 'a2', 'a1']));

  sort('lastSeen');
  expect(ids()).toEqual(['a1', 'a2', 'a3']);
  sort('lastSeen');
  // Never seen stays last, whichever way the column is turned.
  expect(ids()).toEqual(['a2', 'a1', 'a3']);
  expect(window.location.hash).toBe('#assets&assets.sort=-lastSeen');

  sort('approval');
  expect(ids()).toEqual(['a2', 'a1', 'a3']);
  sort('type');
  expect(ids()).toEqual(['a2', 'a3', 'a1']);
});

it('keeps the narrow page: a column that folds away takes its sort button along', async () => {
  render(<DiscoveredAssetList />);
  await waitFor(() => expect(ids()).toHaveLength(3));
  expect(screen.getByTestId('discovered-assets-sort-lastSeen').closest('th')).toHaveClass('hidden', 'min-[1400px]:table-cell');
});

it('puts an asset without name and address last, whichever way the column is turned', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async () => ({
    ok: true, status: 200, json: async () => ({ data: [asset('a0', null, { assetType: 'unknown', ipAddress: null, lastSeenAt: null }), ...ASSETS] }),
  }) as unknown as Response);
  render(<DiscoveredAssetList />);
  await waitFor(() => expect(ids()).toEqual(['a3', 'a2', 'a1', 'a0']));
  sort('host');
  expect(ids()).toEqual(['a1', 'a2', 'a3', 'a0']);
});

it('shows which order is on where its column or the table is folded away, and changes it there', async () => {
  window.history.replaceState(null, '', '/discovery#assets&assets.sort=-lastSeen');
  render(<DiscoveredAssetList />);
  await waitFor(() => expect(ids()).toEqual(['a2', 'a1', 'a3']));
  const select = screen.getByRole('combobox', { name: 'Sort by' });
  expect(select).toHaveDisplayValue('Last seen, descending');
  // As wide as the last column that folds away.
  expect(select.parentElement).toHaveClass('min-[1400px]:hidden');
  const cards = () => within(screen.getByTestId('responsive-table-cards')).getAllByRole('link', { name: /^(sw|ap)-/ }).map((el) => ({ 'sw-10': 'a1', 'sw-9': 'a2', 'ap-1': 'a3' })[el.textContent!]);
  expect(cards()).toEqual(['a2', 'a1', 'a3']);
  fireEvent.change(select, { target: { value: 'host:asc' } });
  expect(window.location.hash).toBe('#assets&assets.sort=host');
  expect(cards()).toEqual(['a3', 'a2', 'a1']);
  fireEvent.change(select, { target: { value: '' } });
  expect(window.location.hash).toBe('#assets');
});

it('writes every header of the row in capitals and in one weight', async () => {
  render(<DiscoveredAssetList />);
  await waitFor(() => expect(ids()).toHaveLength(3));
  for (const key of ['host', 'type', 'approval', 'lastSeen']) {
    expect(screen.getByTestId(`discovered-assets-sort-${key}`).closest('th')).toHaveClass('[&>button]:uppercase', 'font-semibold');
  }
  expect(screen.getByRole('columnheader', { name: 'Actions' })).toHaveClass('font-semibold');
});
