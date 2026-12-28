import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import C2CDashboard from './C2CDashboard';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';

// Org scope, so the fleet-view gate stays open and the data paths under test run.
vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null }),
  getOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null }),
}));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

vi.mock('./C2CConnectionWizard', () => ({
  default: () => <div>C2C Connection Wizard</div>,
}));

vi.mock('./C2CRestoreDialog', () => ({
  default: () => <div>C2C Restore Dialog</div>,
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('C2CDashboard', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'organizations', action: 'write' }] } as never });
    vi.clearAllMocks();
    // Cloud Backup is a hidden feature in the feature maturity registry; these tests preview it.
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/c2c/connections' || url === '/c2c/configs' || url === '/c2c/jobs' || url.startsWith('/c2c/items')) {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });
  });

  it('hidden feature, not previewed: renders the not-found panel and never fetches', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    render(<C2CDashboard />);

    expect(screen.getByTestId('feature-gate-not-found')).toBeTruthy();
    expect(screen.queryByText('Cloud-to-Cloud Backup')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders the Beta banner, Add Connection button, and empty connection table', async () => {
    render(<C2CDashboard />);

    await screen.findByText('Cloud-to-Cloud Backup');
    const banner = screen.getByTestId('maturity-badge-c2c_backup');
    expect(banner.textContent).toMatch(/Cloud-to-cloud backup is in early access/i);
    expect(screen.getByRole('button', { name: 'Add Connection' })).toBeTruthy();
    expect(
      await screen.findByText(/No connections configured yet\. Click "Add Connection" to get started\./i)
    ).toBeTruthy();
  });

  it('renders four tabs and empty states for each dataset', async () => {
    // #7148: this row is now the shared OverflowTabs component (role="tab",
    // not role="button"), which collapses every tab but the first behind
    // "More" under jsdom (offsetWidth/clientWidth always report 0 — see
    // OverflowTabs.tsx computeVisible) — open it to reach the rest.
    render(<C2CDashboard />);

    await screen.findByText(/No connections configured yet/i);
    expect(screen.getByRole('tab', { name: 'Connections' })).toBeTruthy();
    fireEvent.click(screen.getByTestId('c2c-tab-more'));
    expect(screen.getByTestId('c2c-tab-configs')).toBeTruthy();
    expect(screen.getByTestId('c2c-tab-jobs')).toBeTruthy();
    expect(screen.getByTestId('c2c-tab-items')).toBeTruthy();

    fireEvent.click(screen.getByTestId('c2c-tab-configs'));
    await screen.findByText('No backup configs yet. Add a connection first, then configure backups.');

    fireEvent.click(screen.getByTestId('c2c-tab-more'));
    fireEvent.click(screen.getByTestId('c2c-tab-jobs'));
    await screen.findByText('No sync jobs have run yet.');

    fireEvent.click(screen.getByTestId('c2c-tab-more'));
    fireEvent.click(screen.getByTestId('c2c-tab-items'));
    await screen.findByText('No items found. Items appear here once a cloud backup has run.');
  });

  it('wraps every tab table in a horizontally scrollable container so mobile content stays inside the card (#7155)', async () => {
    // #7148: this row is now the shared OverflowTabs component (role="tab",
    // not role="button"), which collapses every tab but the first behind
    // "More" under jsdom — open it to reach the rest (see the test above).
    render(<C2CDashboard />);

    const connectionsMessage = await screen.findByText(/No connections configured yet/i);
    expect(connectionsMessage.closest('table')!.parentElement!.className).toContain('overflow-x-auto');

    fireEvent.click(screen.getByTestId('c2c-tab-more'));
    fireEvent.click(screen.getByTestId('c2c-tab-configs'));
    const configsMessage = await screen.findByText('No backup configs yet. Add a connection first, then configure backups.');
    expect(configsMessage.closest('table')!.parentElement!.className).toContain('overflow-x-auto');

    fireEvent.click(screen.getByTestId('c2c-tab-more'));
    fireEvent.click(screen.getByTestId('c2c-tab-jobs'));
    const jobsMessage = await screen.findByText('No sync jobs have run yet.');
    expect(jobsMessage.closest('table')!.parentElement!.className).toContain('overflow-x-auto');

    fireEvent.click(screen.getByTestId('c2c-tab-more'));
    fireEvent.click(screen.getByTestId('c2c-tab-items'));
    const itemsMessage = await screen.findByText('No items found. Items appear here once a cloud backup has run.');
    expect(itemsMessage.closest('table')!.parentElement!.className).toContain('overflow-x-auto');
  });

  it('renders connection rows when data exists', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/c2c/connections') {
        return makeJsonResponse({
          data: [
            {
              id: 'conn-1',
              provider: 'microsoft365',
              displayName: 'Contoso M365',
              status: 'active',
              lastSyncAt: null,
              createdAt: '2026-03-29T00:00:00.000Z',
            },
          ],
        });
      }
      if (url === '/c2c/configs' || url === '/c2c/jobs' || url.startsWith('/c2c/items')) {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<C2CDashboard />);

    expect(await screen.findByText('Contoso M365')).toBeTruthy();
    expect(screen.getByText('Microsoft 365')).toBeTruthy();
  });

  it('shows error state on fetch failure', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/c2c/connections') {
        return makeJsonResponse({}, false, 500);
      }
      if (url === '/c2c/configs' || url === '/c2c/jobs' || url.startsWith('/c2c/items')) {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<C2CDashboard />);

    expect(await screen.findByText(/Failed to load connections/i)).toBeTruthy();
  });

  it('opens the add connection wizard when the button is clicked', async () => {
    render(<C2CDashboard />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Add Connection' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Add Connection' }));

    expect(screen.getByText('C2C Connection Wizard')).toBeTruthy();
  });
});
