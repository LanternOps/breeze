// A long host name leaves the row's actions in view, and what a narrow screen has no column for is under the name.
import '@/lib/i18n';
import { render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
import { fetchWithAuth } from '../../stores/auth';
import DiscoveredAssetList from './DiscoveredAssetList';

const HOST = 'reception-colour-laser-printer-second-floor-east-wing.branch-office.example.com';

it('a long host name asks for no width of its own, and its row keeps the actions on one line', async () => {
  vi.mocked(fetchWithAuth).mockResolvedValue({
    ok: true, status: 200,
    json: async () => ({ data: [{ id: 'a-1', assetType: 'printer', approvalStatus: 'pending', hostname: HOST, ipAddress: '10.0.2.1', openPorts: [{ port: 443, service: 'https' }], lastSeenAt: '2026-06-22T00:00:00.000Z' }] }),
  } as Response);
  render(<DiscoveredAssetList />);
  const host = await screen.findByTestId('discovered-asset-host-a-1');
  expect(host).toHaveClass('w-0', 'min-w-full');
  expect(within(host).getByTitle(HOST)).toHaveClass('truncate');
  const actions = screen.getByTestId('discovered-asset-actions-a-1');
  expect(actions).toHaveClass('whitespace-nowrap');
  expect(within(actions).getByRole('button', { name: /Open Web UI/ })).toBeInTheDocument();
  expect(within(actions).getByTestId('network-row-menu-a-1')).toBeInTheDocument();

  // Each fact has a place at every width: its column hides below the width at which the folded copy hides.
  const folded = within(screen.getByTestId('discovered-asset-folded-a-1'));
  const columns = within(screen.getByTestId('responsive-table-desktop'));
  expect(columns.getByRole('columnheader', { name: 'Type' })).toHaveClass('hidden', 'lg:table-cell');
  expect(folded.getByText('Printer').parentElement).toHaveClass('lg:hidden');
  expect(columns.getByRole('columnheader', { name: 'Approval' })).toHaveClass('hidden', 'min-[1200px]:table-cell');
  expect(folded.getByText('Pending').parentElement).toHaveClass('min-[1200px]:hidden');
  expect(columns.getByRole('columnheader', { name: 'Last seen' })).toHaveClass('hidden', 'min-[1400px]:table-cell');
  expect(folded.getByText(/^Last seen: .*2026/)).toBeInTheDocument();
  expect(screen.getByTestId('discovered-asset-folded-a-1')).toHaveClass('min-[1400px]:hidden');
});
