import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeploymentWizard from './DeploymentWizard';
import { fetchWithAuth } from '../../stores/auth';

// Fleet mode (#13183) reads the account store and claims; these suites run as an organization user.
vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => ({ eligible: false, active: false }) }));
// The device list has its own suite: DeploymentWizard.deviceList.test.tsx.
vi.mock('../devices/list/DeviceListView', () => ({ DeviceListView: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(), useAuthStore: { getState: () => ({ tokens: null }) } }));
const selector = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../filters/DeviceTargetSelector', () => ({
  DeviceTargetSelector: (props: { value: unknown }) => {
    selector.value = props.value;
    return null;
  },
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const ok = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function route(url: string) {
  if (url.startsWith('/devices/options?')) {
    const includeIds = new URL(`https://example.test${url}`).searchParams.get('includeIds')?.split(',').filter(Boolean) ?? [];
    return ok({
      data: includeIds.map((id, index) => ({ id, hostname: `seeded-${index + 1}`, displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null })),
      page: { nextCursor: null, returned: includeIds.length, total: includeIds.length, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
    });
  }
  if (url === '/software/catalog')
    return ok({ data: [{ id: 'cat-9', name: 'Huntress EDR Agent', vendor: 'Huntress', category: 'security' }] });
  if (url === '/software/catalog/cat-9/versions')
    return ok({ data: [{ id: 'ver-1', version: 'latest', isLatest: true }] });
  return ok({ data: [] }); // /devices, /orgs/sites, /device-groups
}

describe('DeploymentWizard preselect (initialCatalogId)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => Promise.resolve(route(url)));
  });

  it('starts with the preselected package selected', async () => {
    render(<DeploymentWizard initialCatalogId="cat-9" />);
    // Once the catalog loads, the preselected package's name appears in the
    // step-1 selection UI (invariant: preselect → non-empty selectedSoftwareId).
    await waitFor(() =>
      expect(screen.getAllByText('Huntress EDR Agent').length).toBeGreaterThan(0),
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices/options?'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => /^\/devices(?:\?|$)/.test(String(url)))).toBe(false);
  });

  // A quarantined device's agent is refused until it is approved, so it cannot
  // receive a deployment: the picker lists devices that can (#14388).
  it('asks the device picker to leave out quarantined devices', async () => {
    render(<DeploymentWizard initialCatalogId="cat-9" />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices/options?'))).toBe(true));
    const urls = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/devices/options?'));
    for (const url of urls) {
      expect(new URL(`https://example.test${url}`).searchParams.get('excludeStatus')).toBe('quarantined');
    }
  });

  it('preselects a package-manager item that has no uploaded versions', async () => {
    // cat-m has zero versions but one enabled winget method — deployable via the
    // manager path, so preselect must not fall through to "no deployable item".
    fetchMock.mockImplementation((url: string) => {
      if (url === '/software/catalog')
        return Promise.resolve(
          ok({
            data: [
              { id: 'cat-9', name: 'Huntress EDR Agent', vendor: 'Huntress', category: 'security' },
              { id: 'cat-m', name: 'VLC Media Player', vendor: 'VideoLAN', category: 'media' },
            ],
          }),
        );
      if (url === '/software/catalog/cat-m/versions') return Promise.resolve(ok({ data: [] }));
      if (url === '/software/catalog/cat-m/install-methods')
        return Promise.resolve(
          ok({
            data: [
              {
                id: 'm-win',
                catalogId: 'cat-m',
                platform: 'windows',
                kind: 'winget',
                packageId: 'VideoLAN.VLC',
                enabled: true,
              },
            ],
          }),
        );
      return Promise.resolve(route(url));
    });

    render(<DeploymentWizard initialCatalogId="cat-m" />);
    await waitFor(() =>
      // Both the list row and the "Selected software" panel show the name.
      expect(screen.getAllByText('VLC Media Player').length).toBeGreaterThan(1),
    );
  });
});

/** Walk the wizard: software → targets → configure → review. */
async function advanceToReview() {
  for (let i = 0; i < 3; i++) {
    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).not.toBeDisabled();
    fireEvent.click(next);
  }
}

describe('DeploymentWizard preselect (initialDeviceIds, #2866)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => Promise.resolve(route(url)));
  });

  it('carries the seeded devices through to the created deployment payload', async () => {
    render(
      <DeploymentWizard
        initialCatalogId="cat-9"
        initialDeviceIds={['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']}
      />,
    );
    await waitFor(() =>
      expect(screen.getAllByText('Huntress EDR Agent').length).toBeGreaterThan(0),
    );

    // The seeded selection satisfies the targets-step gate (selectedDevices
    // non-empty in tree mode), so Next is never disabled on the walk to review.
    await advanceToReview();
    fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([u]) => u === '/software/deployments');
      expect(call).toBeTruthy();
      const body = JSON.parse((call![1] as RequestInit).body as string) as {
        targetType: string;
        targetIds: string[];
      };
      expect(body.targetType).toBe('devices');
      expect(body.targetIds).toEqual(
        expect.arrayContaining([
          '11111111-1111-4111-8111-111111111111',
          '22222222-2222-4222-8222-222222222222',
        ]),
      );
    });
  });

  it('without seeded devices the targets step still gates on an empty selection', async () => {
    render(<DeploymentWizard initialCatalogId="cat-9" />);
    await waitFor(() =>
      expect(screen.getAllByText('Huntress EDR Agent').length).toBeGreaterThan(0),
    );

    // software → targets works (package preselected)…
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    // …but with no devices selected, targets → configure must be blocked.
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('offers "View deployment" on success and routes through onViewDeployment', async () => {
    const onViewDeployment = vi.fn();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/software/deployments' && init?.method === 'POST') {
        return Promise.resolve(ok({ data: { id: 'dep-42' } }));
      }
      return Promise.resolve(route(url));
    });

    render(
      <DeploymentWizard
        initialCatalogId="cat-9"
        initialDeviceIds={['11111111-1111-4111-8111-111111111111']}
        onViewDeployment={onViewDeployment}
      />,
    );
    await waitFor(() =>
      expect(screen.getAllByText('Huntress EDR Agent').length).toBeGreaterThan(0),
    );

    await advanceToReview();
    fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));

    const viewButton = await screen.findByTestId('view-deployment-button');
    fireEvent.click(viewButton);
    expect(onViewDeployment).toHaveBeenCalledWith('dep-42');
  });

  // A quarantined device's agent is refused until it is approved, so a
  // preselected one is not kept: it is not among the chosen devices and one line says
  // how many were left out (#14388).
  it('leaves out preselected quarantined devices and says how many', async () => {
    const READY = '11111111-1111-4111-8111-111111111111';
    const QUARANTINED = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
    const status = (id: string) => (QUARANTINED.includes(id) ? 'quarantined' : 'online');
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/devices/options?')) {
        const includeIds = new URL(`https://example.test${url}`).searchParams.get('includeIds')?.split(',').filter(Boolean) ?? [];
        // The server hydrates included ids whatever their status.
        return Promise.resolve(ok({
          data: includeIds.map((id) => ({ id, hostname: `host-${id.slice(0, 1)}`, displayName: null, osType: 'windows', status: status(id), siteId: null, siteName: null })),
          page: { nextCursor: null, returned: includeIds.length, total: includeIds.length, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
        }));
      }
      return Promise.resolve(route(url));
    });

    render(<DeploymentWizard initialCatalogId="cat-9" initialDeviceIds={[READY, ...QUARANTINED]} />);
    await waitFor(() => expect(screen.getAllByText('Huntress EDR Agent').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    expect(await screen.findByTestId('deployment-preselect-left-out')).toHaveTextContent(
      '2 preselected devices were left out: they are quarantined.',
    );
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove host-2' })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Remove host-3' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove host-1' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([u]) => u === '/software/deployments');
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string).targetIds).toEqual([READY]);
    });

    // The next deployment has no preselection, so it says nothing was left out.
    fireEvent.click(await screen.findByRole('button', { name: 'Start New Deployment' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.queryByTestId('deployment-preselect-left-out')).not.toBeInTheDocument();
  });

  it('leaves the quarantined device out of the advanced target too, and says it in the singular', async () => {
    const READY = '11111111-1111-4111-8111-111111111111';
    const QUARANTINED = '22222222-2222-4222-8222-222222222222';
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/devices/options?')) {
        const includeIds = new URL(`https://example.test${url}`).searchParams.get('includeIds')?.split(',').filter(Boolean) ?? [];
        return Promise.resolve(ok({
          data: includeIds.map((id) => ({ id, hostname: `host-${id.slice(0, 1)}`, displayName: null, osType: 'windows', status: id === QUARANTINED ? 'quarantined' : 'online', siteId: null, siteName: null })),
          page: { nextCursor: null, returned: includeIds.length, total: includeIds.length, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
        }));
      }
      return Promise.resolve(route(url));
    });

    render(<DeploymentWizard initialCatalogId="cat-9" initialDeviceIds={[READY, QUARANTINED]} />);
    await waitFor(() => expect(screen.getAllByText('Huntress EDR Agent').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByTestId('deployment-preselect-left-out')).toHaveTextContent(
      /^1 preselected device was left out: it is quarantined\.$/,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getByTestId('deployment-preselect-left-out')).toBeInTheDocument();
    expect(selector.value).toEqual({ type: 'devices', deviceIds: [READY] });
  });

  it('says nothing when no preselected device is quarantined', async () => {
    render(<DeploymentWizard initialCatalogId="cat-9" initialDeviceIds={['11111111-1111-4111-8111-111111111111']} />);
    await waitFor(() => expect(screen.getAllByText('Huntress EDR Agent').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('button', { name: 'Remove seeded-1' });
    expect(screen.queryByTestId('deployment-preselect-left-out')).not.toBeInTheDocument();
  });
});
