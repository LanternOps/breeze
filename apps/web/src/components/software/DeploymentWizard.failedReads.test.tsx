import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A read that failed is shown as failed, with Retry, never as an empty catalog or a package without versions.

const h = vi.hoisted(() => ({
  fleet: { eligible: false, active: false },
  scope: {} as Record<string, unknown>,
  target: {} as Record<string, unknown>,
}));
// The device list has its own suite: DeploymentWizard.deviceList.test.tsx.
vi.mock('../devices/list/DeviceListView', () => ({ DeviceListView: () => null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: { getState: () => ({ tokens: null }) },
}));
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => h.fleet }));
vi.mock('../../hooks/useOrgScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useOrgScope')>()),
  useOrgScope: () => h.scope,
}));
vi.mock('../filters/DeviceTargetSelector', () => ({
  DeviceTargetSelector: (props: { onChange: (v: unknown) => void; onCanSubmitChange?: (v: boolean) => void }) => (
    <button type="button" data-testid="pick-target" onClick={() => { props.onCanSubmitChange?.(true); props.onChange(h.target); }}>
      pick
    </button>
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../shared/ScopeBadge', () => ({ ScopeBadge: () => null }));

import DeploymentWizard from './DeploymentWizard';
import { fetchWithAuth } from '../../stores/auth';
import { ORG, reply, serveWizard } from './DeploymentWizard.trueSteps.testkit';

const fetchMock = vi.mocked(fetchWithAuth);
const row = (name: string) => screen.getByRole('button', { name: new RegExp(name) });

beforeEach(() => {
  fetchMock.mockReset();
  h.fleet = { eligible: false, active: false };
  h.scope = { ready: true, status: 'resolved', scope: 'org', orgId: ORG, org: { id: ORG, name: 'Acme' }, error: null };
});

describe('DeploymentWizard failed reads', () => {
  it.each([
    ['refused', () => Promise.resolve(reply({ error: 'no' }, 403))],
    ['failed on the network', () => Promise.reject(new Error('offline'))],
  ])('a catalog read that was %s shows the error with Retry', async (_name, answer) => {
    let refuse = true;
    serveWizard(fetchMock, (url) => (url === '/software/catalog' && refuse ? answer() : undefined));
    render(<DeploymentWizard />);
    expect(await screen.findByText('The software catalog could not be loaded')).toBeInTheDocument();
    expect(screen.queryByText('No software packages available.')).toBeNull();
    refuse = false;
    fireEvent.click(screen.getByTestId('deployment-catalog-error-retry'));
    await waitFor(() => expect(row('Alpha App')).toBeEnabled());
  });

  it.each([
    ['answers 401', () => Promise.resolve(reply({ error: 'no' }, 401))],
    ['throws', () => Promise.reject(Object.assign(new Error('expired'), { name: 'AuthSessionExpiredError' }))],
  ])('an ended session that %s draws no empty catalog while the redirect runs', async (_name, answer) => {
    serveWizard(fetchMock, (url) => (url === '/software/catalog' ? answer() : undefined));
    render(<DeploymentWizard />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText('Loading deployment options...')).toBeInTheDocument();
  });

  it('an empty catalog is still an empty catalog', async () => {
    serveWizard(fetchMock, (url) => (url === '/software/catalog' ? reply({ data: [] }) : undefined));
    render(<DeploymentWizard />);
    expect(await screen.findByText('No software packages available.')).toBeInTheDocument();
  });

  const two = (url: string) =>
    url === '/software/catalog'
      ? reply({ data: [{ id: 'cat-b', name: 'Beta App', vendor: 'V', orgId: ORG }, { id: 'cat-a', name: 'Alpha App', vendor: 'V', orgId: ORG }] })
      : undefined;

  it('a package whose versions could not be read says so, and Retry reads them again', async () => {
    let refuse = true;
    serveWizard(fetchMock, (url) => {
      if (url === '/software/catalog/cat-b/versions') return refuse ? reply({ error: 'no' }, 500) : reply({ data: [{ id: 'v-b', version: '2.0', isLatest: true }] });
      return two(url);
    });
    render(<DeploymentWizard initialCatalogId="cat-b" />);
    await screen.findByTestId('deployment-package-read-error');
    expect(row('Beta App')).toHaveTextContent('Versions could not be loaded');
    expect(row('Beta App')).not.toHaveTextContent('No versions');
    expect(row('Beta App')).toBeDisabled();
    // The package the user launched from could not be read: no other one is chosen in its place.
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    refuse = false;
    fireEvent.click(screen.getByTestId('deployment-package-read-retry'));
    await waitFor(() => expect(row('Beta App')).toBeEnabled());
    expect(screen.queryByTestId('deployment-package-read-error')).toBeNull();
    expect(screen.getByRole('combobox')).toHaveValue('v-b');
  });

  it('does not fall back to a package manager when the versions could not be read', async () => {
    serveWizard(fetchMock, (url) => {
      if (url === '/software/catalog/cat-b/versions') return reply({ error: 'no' }, 500);
      if (url === '/software/catalog/cat-b/install-methods') return reply({ data: [{ id: 'm', platform: 'windows', kind: 'winget', packageId: 'B.B', enabled: true }] });
      return two(url);
    });
    render(<DeploymentWizard />);
    await screen.findByTestId('deployment-package-read-error');
    expect(row('Beta App')).toBeDisabled();
  });

  it('refused install methods matter only for a package without versions', async () => {
    serveWizard(fetchMock, (url) => {
      if (url.endsWith('/install-methods')) return reply({ error: 'no' }, 500);
      if (url === '/software/catalog/cat-b/versions') return reply({ data: [] });
      return two(url);
    });
    render(<DeploymentWizard />);
    await screen.findByTestId('deployment-package-read-error');
    expect(row('Beta App')).toHaveTextContent('Versions could not be loaded');
    expect(row('Alpha App')).toBeEnabled();
  });

  it('keeps the chosen package when the reads are repeated', async () => {
    serveWizard(fetchMock, (url) => {
      if (url === '/software/catalog/cat-c/versions') return reply({ error: 'no' }, 500);
      if (url === '/software/catalog/cat-b/versions') return reply({ data: [{ id: 'v-b', version: '2.0', isLatest: true }] });
      if (url === '/software/catalog') return reply({ data: ['a', 'b', 'c'].map((k) => ({ id: `cat-${k}`, name: `${{ a: 'Alpha', b: 'Beta', c: 'Gamma' }[k]} App`, vendor: 'V', orgId: ORG })) });
      return undefined;
    });
    render(<DeploymentWizard />);
    await screen.findByTestId('deployment-package-read-error');
    fireEvent.click(row('Beta App'));
    fireEvent.click(screen.getByTestId('deployment-package-read-retry'));
    await screen.findByTestId('deployment-package-read-error');
    expect(screen.getByRole('combobox')).toHaveValue('v-b');
  });

  it('forgets a chosen package that a repeated read no longer lists', async () => {
    let listed = ['a', 'b'];
    serveWizard(fetchMock, (url) => {
      if (url === '/software/catalog') return reply({ data: listed.map((k) => ({ id: `cat-${k}`, name: `${k.toUpperCase()} App`, vendor: 'V', orgId: ORG })) });
      if (url === '/software/catalog/cat-b/versions') return reply({ error: 'no' }, 500);
      return undefined;
    });
    render(<DeploymentWizard />);
    await screen.findByTestId('deployment-package-read-error');
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    listed = ['b'];
    fireEvent.click(screen.getByTestId('deployment-package-read-retry'));
    await screen.findByTestId('deployment-package-read-error');
    expect(screen.queryByRole('button', { name: /A App/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it.each([
    ['an error', () => reply({ error: 'late' }, 500)],
    ['another catalog', () => reply({ data: [{ id: 'cat-old', name: 'Old App', vendor: 'V', orgId: ORG }] })],
  ])('an older read that answers late with %s changes nothing', async (_name, late) => {
    const catalog: Array<(r: Response) => void> = [];
    serveWizard(fetchMock, (url) =>
      url === '/software/catalog' ? new Promise<Response>((resolve) => { catalog.push(resolve); }) : undefined);
    const { rerender } = render(<DeploymentWizard />);
    rerender(<DeploymentWizard initialCatalogId="cat-a" />);
    await waitFor(() => expect(catalog).toHaveLength(2));
    catalog[1]!(reply({ data: [{ id: 'cat-a', name: 'Alpha App', vendor: 'V', orgId: ORG }] }));
    await waitFor(() => expect(row('Alpha App')).toBeEnabled());
    catalog[0]!(late());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(row('Alpha App')).toBeEnabled();
    expect(screen.queryByText('The software catalog could not be loaded')).toBeNull();
    expect(screen.queryByText('Old App')).toBeNull();
  });

  it('an older read that answers first does not end the loading of the newer one', async () => {
    const catalog: Array<(r: Response) => void> = [];
    serveWizard(fetchMock, (url) =>
      url === '/software/catalog' ? new Promise<Response>((resolve) => { catalog.push(resolve); }) : undefined);
    const { rerender } = render(<DeploymentWizard />);
    rerender(<DeploymentWizard initialCatalogId="cat-a" />);
    await waitFor(() => expect(catalog).toHaveLength(2));
    catalog[0]!(reply({ error: 'late' }, 500));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText('Loading deployment options...')).toBeInTheDocument();
  });
});
