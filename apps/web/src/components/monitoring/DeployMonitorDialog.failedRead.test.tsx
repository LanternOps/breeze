import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeployMonitorDialog from './DeployMonitorDialog';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { canManagePartnerWide: true } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null }) => unknown) => selector({ currentOrgId: 'org-1' }),
}));

const request = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let sites: () => Promise<Response>;

beforeEach(() => {
  request.mockReset();
  request.mockImplementation((url: string) => (url.startsWith('/orgs/sites') ? sites() : Promise.resolve(json({ data: [] }))));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

async function openSites() {
  render(<DeployMonitorDialog monitorId="m1" open onClose={vi.fn()} onDeployed={vi.fn()} />);
  fireEvent.click(await screen.findByTestId('deploy-monitor-mode-new'));
  fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'site' } });
}

describe('DeployMonitorDialog when the sites cannot be read', () => {
  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve(json({}, 500))],
  ])('%s is said under the choice, and Retry reads only the sites', async (_name, fail) => {
    sites = fail;
    await openSites();
    expect(await screen.findByText("Couldn't load sites.")).toBeInTheDocument();

    sites = async () => json({ data: [{ id: 'site-1', name: 'HQ' }] });
    request.mockClear();
    fireEvent.click(screen.getByTestId('deploy-monitor-sites-retry'));
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-target-select')).toHaveTextContent('HQ'));
    expect(screen.queryByText("Couldn't load sites.")).toBeNull();
    expect(request.mock.calls.every(([url]) => String(url).startsWith('/orgs/sites'))).toBe(true);
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    sites = async () => json({ error: 'Forbidden' }, 403);
    await openSites();
    expect(await screen.findByTestId('deploy-monitor-sites-failed')).toHaveTextContent("You don't have permission to view this.");
    expect(screen.queryByTestId('deploy-monitor-sites-retry')).toBeNull();
  });
});
