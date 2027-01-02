import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeploymentWizard from './DeploymentWizard';
import { fetchWithAuth } from '../../stores/auth';
import { DEVICE_A, DEVICE_B, ORG, next, reply, sentDeployment, serveWizard } from './DeploymentWizard.trueSteps.testkit';

// Opened from one package, the wizard takes that package or none: it never puts
// another one in its place. Each case ends with the request that is sent.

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

const ZETA = { id: 'cat-z', name: 'Zeta Tool', vendor: 'Z', orgId: ORG };
const zetaVersions = () => reply({ data: [{ id: 'v-z', version: '9.0', isLatest: true }] });

const open = (over: { initialCatalogId?: string; initialCatalogName?: string } = { initialCatalogId: 'cat-z', initialCatalogName: 'Zeta Tool' }) =>
  render(<DeploymentWizard {...over} initialDeviceIds={[DEVICE_A, DEVICE_B]} />);

/** From the first step to the POST; returns the body that was sent. */
async function deploy() {
  for (let step = 0; step < 3; step++) {
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    next();
  }
  fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));
  await waitFor(() => expect(sentDeployment(fetchMock)).not.toBeNull());
  return sentDeployment(fetchMock);
}
const nothingChosen = () => {
  expect(screen.getByText('Select a software package to continue.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
};
const pickAlpha = () => fireEvent.click(screen.getByRole('button', { name: /Alpha App/ }));

describe('DeploymentWizard opened from a package', () => {
  beforeEach(() => { fetchMock.mockReset(); });

  it('reads the package by its own id when the list does not hold it, and deploys it', async () => {
    serveWizard(fetchMock, (url) => {
      if (url === '/software/catalog/cat-z') return reply({ data: { ...ZETA, versionCount: 1 } });
      if (url === '/software/catalog/cat-z/versions') return zetaVersions();
      return undefined;
    });
    open();
    await waitFor(() => expect(screen.getAllByText('Zeta Tool').length).toBeGreaterThan(1));
    expect(screen.queryByTestId('deployment-asked-package-notice')).toBeNull();
    expect(await deploy()).toMatchObject({ softwareVersionId: 'v-z' });
  });

  it('takes over the new name of a package that was edited while it is open', async () => {
    serveWizard(fetchMock);
    const { rerender } = render(<DeploymentWizard />);
    await screen.findByRole('button', { name: /Alpha App/ });
    rerender(<DeploymentWizard changedPackage={{ id: 'cat-a', name: 'Alpha Suite', vendor: 'V2' }} />);
    expect(await screen.findByRole('button', { name: /Alpha Suite/ })).toHaveTextContent('V2');
    expect(screen.queryByText('Alpha App')).toBeNull();
  });

  it('keeps the new name when the list that was asked for before the change answers after it', async () => {
    let answer!: () => void;
    serveWizard(fetchMock, (url) => (url === '/software/catalog'
      ? new Promise<Response>((resolve) => { answer = () => resolve(reply({ data: [{ id: 'cat-a', name: 'Alpha App', vendor: 'V', orgId: ORG }] })); })
      : undefined));
    const { rerender } = render(<DeploymentWizard />);
    await waitFor(() => expect(answer).toBeDefined());
    rerender(<DeploymentWizard changedPackage={{ id: 'cat-a', name: 'Alpha Suite', vendor: 'V2' }} />);
    answer();
    expect(await screen.findByRole('button', { name: /Alpha Suite/ })).toHaveTextContent('V2');
    expect(screen.queryByText('Alpha App')).toBeNull();
  });

  it('chooses nothing when the package cannot be found, names it, and sends the one that is picked', async () => {
    serveWizard(fetchMock, (url) => (url === '/software/catalog/cat-z' ? reply({ error: 'Not found' }, 404) : undefined));
    open();
    const notice = await screen.findByTestId('deployment-asked-package-notice');
    expect(notice).toHaveTextContent('Zeta Tool');
    expect(notice).toHaveTextContent(/not in the software catalog/i);
    nothingChosen();
    pickAlpha();
    expect(screen.queryByTestId('deployment-asked-package-notice')).toBeNull();
    expect(await deploy()).toMatchObject({ softwareVersionId: 'v-a' });
  });

  it('chooses nothing when the package has no version to install, and says so', async () => {
    serveWizard(fetchMock, (url) =>
      url === '/software/catalog' ? reply({ data: [{ id: 'cat-a', name: 'Alpha App', vendor: 'V', orgId: ORG }, ZETA] }) : undefined);
    open({ initialCatalogId: 'cat-z' });
    const notice = await screen.findByTestId('deployment-asked-package-notice');
    expect(notice).toHaveTextContent('Zeta Tool');
    expect(notice).toHaveTextContent(/no version that can be installed/i);
    expect(fetchMock.mock.calls.some(([url]) => url === '/software/catalog/cat-z')).toBe(false);
    nothingChosen();
    pickAlpha();
    expect(await deploy()).toMatchObject({ softwareVersionId: 'v-a' });
  });

  it.each([
    ['a server fault', () => reply({ error: 'boom' }, 500)],
    ['no answer', () => Promise.reject(new Error('offline'))],
    ['an answer without the package', () => reply({ data: null })],
  ])('after %s it says the package could not be loaded, and Retry chooses it', async (_name, fail) => {
    let broken = true;
    serveWizard(fetchMock, (url) => {
      if (url === '/software/catalog/cat-z') return broken ? fail() : reply({ data: ZETA });
      if (url === '/software/catalog/cat-z/versions') return zetaVersions();
      return undefined;
    });
    open();
    const notice = await screen.findByTestId('deployment-asked-package-notice');
    expect(notice).toHaveTextContent('Zeta Tool');
    expect(notice).toHaveTextContent(/could not be loaded/i);
    expect(notice).not.toHaveTextContent(/not in the software catalog/i);
    nothingChosen();
    broken = false;
    fireEvent.click(screen.getByTestId('deployment-asked-package-retry'));
    await waitFor(() => expect(screen.getAllByText('Zeta Tool').length).toBeGreaterThan(1));
    expect(await deploy()).toMatchObject({ softwareVersionId: 'v-z' });
  });

  it('says it without a name when none is known', async () => {
    serveWizard(fetchMock, (url) => (url === '/software/catalog/cat-z' ? reply({}, 404) : undefined));
    open({ initialCatalogId: 'cat-z' });
    expect(await screen.findByTestId('deployment-asked-package-notice')).toHaveTextContent('The package you chose was not selected');
  });

  it('does not put another package in its place for the next deployment', async () => {
    serveWizard(fetchMock, (url) => (url === '/software/catalog/cat-z' ? reply({}, 404) : undefined));
    open();
    await screen.findByTestId('deployment-asked-package-notice');
    pickAlpha();
    await deploy();
    fireEvent.click(await screen.findByRole('button', { name: 'Start New Deployment' }));
    nothingChosen();
    expect(screen.getByTestId('deployment-asked-package-notice')).toBeInTheDocument();
  });

  it('still preselects the first package that can be deployed when it was opened from none', async () => {
    serveWizard(fetchMock, (url) => {
      if (url === '/software/catalog') return reply({ data: [ZETA, { id: 'cat-a', name: 'Alpha App', vendor: 'V', orgId: ORG }] });
      return undefined;
    });
    open({});
    await waitFor(() => expect(screen.getAllByText('Alpha App').length).toBeGreaterThan(1));
    expect(screen.queryByTestId('deployment-asked-package-notice')).toBeNull();
    expect(await deploy()).toMatchObject({ softwareVersionId: 'v-a' });
  });
});
