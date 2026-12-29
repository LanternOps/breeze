import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveredAssetList from './DiscoveredAssetList';
import DiscoveryJobList from './DiscoveryJobList';
import DiscoveryProfileList from './DiscoveryProfileList';
import NetworkTopologyMap from './NetworkTopologyMap';
import { fetchWithAuth } from '../../stores/auth';

// A role without the permission is told so: trying again would be refused again.
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(() => undefined, { getState: () => ({ tokens: null }) }),
}));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => false }) }));

const answer = (status: number) =>
  vi.mocked(fetchWithAuth).mockResolvedValue({ ok: false, status, json: async () => ({ error: 'x' }) } as unknown as Response);

const VIEWS = [
  ['assets', 'network-assets-state-forbidden', () => <DiscoveredAssetList onViewDetails={() => undefined} />],
  ['jobs', 'discovery-jobs-denied', () => <DiscoveryJobList />],
  ['map', 'topology-map-denied', () => <NetworkTopologyMap />],
] as const;

beforeEach(() => vi.mocked(fetchWithAuth).mockReset());

describe('discovery without the permission', () => {
  it.each(VIEWS)('%s: a 403 says that access is missing, without a retry', async (_name, testId, view) => {
    answer(403);
    render(view());
    expect(await screen.findByTestId(testId)).toHaveTextContent('Access denied');
    expect(screen.queryByRole('button', { name: /^(try again|retry)$/i })).not.toBeInTheDocument();
  });

  it.each(VIEWS)('%s: any other failure still offers the retry', async (_name, testId, view) => {
    answer(500);
    render(view());
    expect(await screen.findByRole('button', { name: /^(try again|retry)$/i })).toBeInTheDocument();
    expect(screen.queryByTestId(testId)).not.toBeInTheDocument();
  });

  it('profiles: draws what the page was told', () => {
    render(<DiscoveryProfileList profiles={[]} denied onRetry={() => undefined} />);
    expect(screen.getByTestId('discovery-profiles-denied')).toHaveTextContent('Access denied');
    expect(screen.queryByRole('button', { name: /^(try again|retry)$/i })).not.toBeInTheDocument();
  });
});
