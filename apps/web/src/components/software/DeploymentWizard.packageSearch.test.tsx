import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeploymentWizard from './DeploymentWizard';
import { fetchWithAuth } from '../../stores/auth';
import { DEVICE_A, DEVICE_B, ORG, next, reply, sentDeployment, serveWizard } from './DeploymentWizard.trueSteps.testkit';

// The library has more packages than one page: the wizard searches and pages on the server.

vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => ({ eligible: false, active: false }) }));
vi.mock('../../hooks/useOrgScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useOrgScope')>()),
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: ORG, org: { id: ORG, name: 'Acme' }, error: null }),
}));
vi.mock('../shared/ScopeBadge', () => ({ ScopeBadge: () => null }));
// The device list has its own suite: DeploymentWizard.deviceList.test.tsx.
vi.mock('../devices/list/DeviceListView', () => ({ DeviceListView: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: { getState: () => ({ tokens: null }) } }));
vi.mock('../filters/DeviceTargetSelector', () => ({ DeviceTargetSelector: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const pack = (id: string, name: string) => ({ id: `cat-${id}`, name, vendor: 'V', orgId: ORG });
const page = (rows: unknown[], total: number) => reply({ data: rows, pagination: { page: 1, limit: 50, total } });
const versions = (id: string) => reply({ data: [{ id: `v-${id}`, version: '1.0', isLatest: true }] });

/** 120 packages; the first page shows Alpha, the second Mid, and a search for "zeta" finds Zeta. */
let search: () => Response;
const listReads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => /^\/software\/catalog(\?|$)/.test(url));
const type = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
const offered = (name: string) => screen.findByRole('button', { name: new RegExp(name) });

beforeEach(() => {
  fetchMock.mockReset();
  search = () => page([pack('z', 'Zeta Tool')], 1);
  serveWizard(fetchMock, (url) => {
    const one = /^\/software\/catalog\/cat-(\w)\/versions$/.exec(url);
    if (one) return versions(one[1]!);
    const params = new URLSearchParams(url.split('?')[1]);
    if (!/^\/software\/catalog(\?|$)/.test(url)) return undefined;
    if (params.has('search')) return params.get('search') === 'zeta' ? search() : page([], 0);
    return params.get('page') === '2' ? page([pack('m', 'Mid App')], 120) : page([pack('a', 'Alpha App')], 120);
  });
});

describe('DeploymentWizard with a library of more than one page', () => {
  it('finds a package of another page by a search on the server, and deploys it', async () => {
    render(<DeploymentWizard initialDeviceIds={[DEVICE_A, DEVICE_B]} />);
    await offered('Alpha App');
    type('zeta');
    fireEvent.click(await offered('Zeta Tool'));
    expect(listReads().at(-1)).toBe('/software/catalog?search=zeta');
    expect(screen.queryByRole('button', { name: /Alpha App/ })).toBeNull();
    // The choice stays when the search is taken away and the page no longer holds it.
    type('');
    await offered('Alpha App');
    for (let step = 0; step < 3; step++) {
      await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
      next();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));
    await waitFor(() => expect(sentDeployment(fetchMock)).toMatchObject({ softwareVersionId: 'v-z', name: 'Zeta Tool 1.0' }));
  });

  it('pages through the library, says how many packages there are, and starts a search at page 1', async () => {
    render(<DeploymentWizard />);
    await offered('Alpha App');
    expect(screen.getByTestId('deployment-package-pager')).toHaveTextContent('120');
    fireEvent.click(screen.getByRole('button', { name: /next page/i }));
    await offered('Mid App');
    expect(listReads().at(-1)).toBe('/software/catalog?page=2');
    // Alpha, preselected on page 1, is still the choice.
    expect(screen.getByText('Alpha App')).toBeInTheDocument();
    type('zeta');
    await offered('Zeta Tool');
    expect(listReads().at(-1)).toBe('/software/catalog?search=zeta');
    expect(screen.queryByTestId('deployment-package-pager')).toBeNull();
  });

  it('sends one request when typing pauses, and keeps the search field while it reads', async () => {
    render(<DeploymentWizard />);
    await offered('Alpha App');
    for (const text of ['z', 'ze', 'zet', 'zeta']) type(text);
    const field = screen.getByRole('searchbox');
    await offered('Zeta Tool');
    expect(listReads()).toEqual(['/software/catalog', '/software/catalog?search=zeta']);
    expect(screen.getByRole('searchbox')).toBe(field);
  });

  it('tells no match from an empty library, and a failed search from no match', async () => {
    render(<DeploymentWizard />);
    await offered('Alpha App');
    type('nothing');
    fireEvent.click(await screen.findByTestId('deployment-package-no-match-clear-filters'));
    await offered('Alpha App');
    expect(screen.getByRole('searchbox')).toHaveValue('');
    search = () => reply({ error: 'boom' }, 500);
    type('zeta');
    const retry = await screen.findByTestId('deployment-package-page-error-retry');
    expect(screen.queryByTestId('deployment-package-no-match')).toBeNull();
    search = () => page([pack('z', 'Zeta Tool')], 1);
    fireEvent.click(retry);
    await offered('Zeta Tool');
  });

  it('takes a package from a search as it was read there, when its first read had failed', async () => {
    let versionReads = 0;
    const served = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => {
      if (url === '/software/catalog/cat-a/versions' && versionReads++ === 0) return Promise.resolve(reply({ error: 'boom' }, 500));
      return served(url, init);
    });
    search = () => page([pack('a', 'Alpha App')], 1);
    render(<DeploymentWizard />);
    expect(await offered('Alpha App')).toBeDisabled();
    type('zeta');
    await waitFor(() => expect(screen.getByRole('button', { name: /Alpha App/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Alpha App/ }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  });

  it('does not say "no match" before the server was asked', async () => {
    render(<DeploymentWizard />);
    await offered('Alpha App');
    type('zeta');
    expect(screen.queryByTestId('deployment-package-no-match')).toBeNull();
    await offered('Zeta Tool');
  });
});
