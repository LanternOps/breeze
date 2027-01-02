import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fleet: { eligible: true, active: true },
  scope: { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null } as Record<string, unknown>,
  selector: vi.fn(),
  create: vi.fn(),
  preview: vi.fn(),
  uuid: vi.fn(),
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
vi.mock('../../lib/randomUuid', () => ({ randomUuid: () => h.uuid() }));
vi.mock('../../lib/api/softwareDeploymentRequests', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api/softwareDeploymentRequests')>()),
  createFleetRequest: (...args: unknown[]) => h.create(...args),
  previewFleetRequest: (...args: unknown[]) => h.preview(...args),
}));
vi.mock('../filters/DeviceTargetSelector', () => ({
  DeviceTargetSelector: (props: { modes?: string[]; groupOwnerScope?: string; onChange: (v: unknown) => void }) => {
    h.selector(props);
    return (
      <button type="button" data-testid="pick-groups" onClick={() => props.onChange({ type: 'groups', groupIds: ['g1'] })}>
        pick
      </button>
    );
  },
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../shared/EntityLink', () => ({ EntityLink: ({ name }: { name: string }) => <span>{name}</span> }));

import { showToast } from '../shared/Toast';
import { formatDateTime } from '@/lib/dateTimeFormat';
import DeploymentWizard from './DeploymentWizard';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const res = (body: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(body) }) as unknown as Response;

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const CATALOG = [
  { id: 'cat-partner', name: 'Partner Pkg', vendor: 'V', orgId: null },
  { id: 'cat-org', name: 'Org Pkg', vendor: 'V', orgId: 'org-1' },
];

function route(url: string): Response {
  if (url === '/software/catalog') return res({ data: CATALOG });
  if (url === '/software/catalog/cat-partner/versions') return res({ data: [{ id: 'v1', version: '1.0', isLatest: true }] });
  if (url === '/software/catalog/cat-org/versions') return res({ data: [{ id: 'v2', version: '2.0', isLatest: true }] });
  return res({ data: [] });
}

const PREVIEW = {
  deviceCount: 3,
  warnings: [],
  organizations: [
    { orgId: 'o1', orgName: 'Acme', deviceCount: 2 },
    { orgId: 'o2', orgName: 'Globex', deviceCount: 1 },
  ],
};

const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));

async function toTargets() {
  await waitFor(() => expect(screen.getAllByText('Partner Pkg').length).toBeGreaterThan(0));
  next();
}
async function toReview() {
  await toTargets();
  fireEvent.click(screen.getByTestId('pick-groups'));
  next();
  next();
}

beforeEach(() => {
  vi.clearAllMocks();
  h.fleet = { eligible: true, active: true };
  h.scope = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
  h.uuid.mockReturnValue(REQUEST_ID);
  h.preview.mockResolvedValue(PREVIEW);
  fetchMock.mockImplementation((url: string) => Promise.resolve(route(url)));
});

describe('DeploymentWizard fleet mode', () => {
  it('does not ask for an organization and lists only partner-owned packages with a note', async () => {
    render(<DeploymentWizard />);
    await waitFor(() => expect(screen.getAllByText('Partner Pkg').length).toBeGreaterThan(0));
    expect(screen.queryByTestId('deployment-needs-org')).not.toBeInTheDocument();
    expect(screen.queryByText('Org Pkg')).not.toBeInTheDocument();
    expect(screen.getByTestId('deployment-fleet-package-note')).toBeInTheDocument();
  });

  it('opened from a package of one organization it chooses nothing and says why; the picked one is sent', async () => {
    h.create.mockResolvedValue({ requestId: REQUEST_ID, warnings: [], organizations: [] });
    render(<DeploymentWizard initialCatalogId="cat-org" />);
    const notice = await screen.findByTestId('deployment-asked-package-notice');
    expect(notice).toHaveTextContent('Org Pkg');
    expect(notice).toHaveTextContent(/belongs to one organization/i);
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Partner Pkg/ }));
    await toReview();
    await screen.findByTestId('deployment-fleet-preview-org-o1');
    fireEvent.click(screen.getByRole('button', { name: 'Create Deployment' }));
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create.mock.calls[0][1]).toMatchObject({ softwareVersionId: 'v1' });
  });

  it('a package the person picked is taken out in fleet mode, not swapped for another', async () => {
    h.fleet = { eligible: true, active: false };
    const view = render(<DeploymentWizard />);
    fireEvent.click(await screen.findByRole('button', { name: /Org Pkg/ }));
    h.fleet = { eligible: true, active: true };
    view.rerender(<DeploymentWizard />);
    await waitFor(() => expect(screen.queryByText('Org Pkg')).not.toBeInTheDocument());
    await screen.findByRole('button', { name: /Partner Pkg/ });
    expect(screen.getByText('Select a software package to continue.')).toBeInTheDocument();
  });

  it.each(['the targets step', 'the last step'])('a preselected package accepted with Next is taken out with a notice, not swapped, from %s', async (where) => {
    h.fleet = { eligible: true, active: false };
    h.scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null };
    fetchMock.mockImplementation((url: string) => Promise.resolve(url === '/software/catalog' ? res({ data: [...CATALOG].reverse() }) : route(url)));
    const view = render(<DeploymentWizard />);
    await waitFor(() => expect(screen.getAllByText('Org Pkg').length).toBeGreaterThan(1));
    next();
    if (where === 'the last step') {
      fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
      fireEvent.click(screen.getByTestId('pick-groups'));
      next();
      next();
      expect(screen.getByTestId('deployment-create-button')).toBeInTheDocument();
    }
    h.fleet = { eligible: true, active: true };
    h.scope = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
    view.rerender(<DeploymentWizard />);
    const notice = await screen.findByTestId('deployment-asked-package-notice');
    expect(notice).toHaveTextContent('“Org Pkg” is no longer selected');
    expect(notice).toHaveTextContent(/belongs to one organization/i);
    expect(screen.getByText('Select a software package to continue.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Partner Pkg/ }));
    expect(screen.queryByTestId('deployment-asked-package-notice')).toBeNull();
  });

  it.each([
    ['keeps a chosen package that the list no longer holds but that still exists', () => res({ data: CATALOG[0] }), null],
    ['takes out a chosen package that is gone', () => res({}, 404), /not in the software catalog/i],
    ['takes out a chosen package that cannot be read again, without calling it gone', () => res({}, 500), /could not be loaded/i],
  ])('%s', async (_name, byId, notice) => {
    h.fleet = { eligible: true, active: false };
    const view = render(<DeploymentWizard />);
    fireEvent.click(await screen.findByRole('button', { name: /Partner Pkg/ }));
    fetchMock.mockImplementation((url: string) => Promise.resolve(
      url === '/software/catalog' ? res({ data: [] }) : url === '/software/catalog/cat-partner' ? byId() : route(url)));
    h.fleet = { eligible: true, active: true };
    view.rerender(<DeploymentWizard />);
    if (!notice) {
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/software/catalog/cat-partner'));
      await waitFor(() => expect(screen.getAllByText('Partner Pkg').length).toBeGreaterThan(1));
      expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
      return;
    }
    const shown = await screen.findByTestId('deployment-asked-package-notice');
    expect(shown).toHaveTextContent('“Partner Pkg” is no longer selected');
    expect(shown).toHaveTextContent(notice);
  });

  it('brings back a chosen package that could not be read, once Retry reads it', async () => {
    h.fleet = { eligible: true, active: false };
    const view = render(<DeploymentWizard />);
    fireEvent.click(await screen.findByRole('button', { name: /Partner Pkg/ }));
    let broken = true;
    fetchMock.mockImplementation((url: string) => Promise.resolve(
      url === '/software/catalog' ? res({ data: [] })
        : url === '/software/catalog/cat-partner' ? (broken ? res({}, 500) : res({ data: CATALOG[0] })) : route(url)));
    h.fleet = { eligible: true, active: true };
    view.rerender(<DeploymentWizard />);
    await screen.findByTestId('deployment-asked-package-notice');
    broken = false;
    fireEvent.click(screen.getByTestId('deployment-asked-package-retry'));
    await waitFor(() => expect(screen.getAllByText('Partner Pkg').length).toBeGreaterThan(1));
    expect(screen.queryByTestId('deployment-asked-package-notice')).toBeNull();
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  });

  it('a package the wizard preselected and nobody accepted still gives way to one that fits', async () => {
    h.fleet = { eligible: true, active: false };
    fetchMock.mockImplementation((url: string) => Promise.resolve(url === '/software/catalog' ? res({ data: [...CATALOG].reverse() }) : route(url)));
    const view = render(<DeploymentWizard />);
    await waitFor(() => expect(screen.getAllByText('Org Pkg').length).toBeGreaterThan(1));
    h.fleet = { eligible: true, active: true };
    view.rerender(<DeploymentWizard />);
    await waitFor(() => expect(screen.getAllByText('Partner Pkg').length).toBeGreaterThan(1));
    expect(screen.queryByTestId('deployment-asked-package-notice')).toBeNull();
  });

  it('names the chosen partner groups and the forced reinstall in the last step', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(url === '/device-groups?ownerScope=partner' ? res({ data: [{ id: 'g1', name: 'All Laptops' }] }) : route(url)));
    render(<DeploymentWizard />);
    await toTargets();
    fireEvent.click(screen.getByTestId('pick-groups'));
    next();
    fireEvent.click(screen.getByRole('checkbox', { name: /Reinstall even if already present/ }));
    next();
    expect(await screen.findByText('All Laptops')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/device-groups?ownerScope=partner', expect.objectContaining({ skipOrgIdInjection: true }));
    expect(screen.getByTestId('deployment-review-force-reinstall')).toBeInTheDocument();
  });

  it('the targets step mounts the selector with partner groups only', async () => {
    render(<DeploymentWizard />);
    await toTargets();
    const props = h.selector.mock.calls.at(-1)![0];
    expect(props.modes).toEqual(['groups']);
    expect(props.groupOwnerScope).toBe('partner');
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    fireEvent.click(screen.getByTestId('pick-groups'));
    expect(screen.getByRole('button', { name: 'Next' })).not.toBeDisabled();
  });

  it('says under the choice of groups, before the review, that they hold too many devices', async () => {
    const { FleetRequestError } = await import('../../lib/api/softwareDeploymentRequests');
    h.preview.mockRejectedValue(new FleetRequestError('too many', 400, { code: 'FLEET_DEPLOYMENT_TOO_MANY_DEVICES', count: 5000, warnings: [], fromServer: true }));
    render(<DeploymentWizard />);
    await toTargets();
    fireEvent.click(screen.getByTestId('pick-groups'));
    expect(await screen.findByTestId('deployment-fleet-over-limit')).toHaveTextContent(/5,000 devices together; one request reaches at most 500/);
    expect(screen.getByTestId('pick-groups')).toBeInTheDocument();
  });

  it('disables the maintenance option with the reason and shows the preview per organization', async () => {
    render(<DeploymentWizard />);
    await toTargets();
    fireEvent.click(screen.getByTestId('pick-groups'));
    next();
    expect(screen.getByRole('radio', { name: /Maintenance window/ })).toBeDisabled();
    expect(screen.getByTestId('deployment-window-status')).toHaveTextContent('A maintenance window belongs to one organization.');
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/maintenance'))).toBe(false);
    next();
    expect(await screen.findByTestId('deployment-fleet-preview-org-o1')).toHaveTextContent('Acme');
    expect(screen.getByTestId('deployment-fleet-preview-org-o2')).toHaveTextContent('Globex');
    expect(h.preview.mock.calls[0][0]).toMatchObject({ partnerGroupIds: ['g1'], deploymentType: 'install', softwareVersionId: 'v1' });
    expect(h.preview.mock.calls[0][0]).not.toHaveProperty('requestId');
  });

  it('keeps Create off when the preview is refused and shows the count', async () => {
    const { FleetRequestError } = await import('../../lib/api/softwareDeploymentRequests');
    h.preview.mockRejectedValue(
      new FleetRequestError('too many', 400, { code: 'FLEET_DEPLOYMENT_TOO_MANY_DEVICES', count: 900 }),
    );
    render(<DeploymentWizard />);
    await toReview();
    expect(await screen.findByTestId('deployment-fleet-preview-error')).toHaveTextContent('900');
    expect(screen.getByTestId('deployment-create-button')).toBeDisabled();
    // The same request would be refused again.
    expect(screen.queryByTestId('deployment-fleet-preview-error-retry')).toBeNull();
  });

  it.each([
    ['a network error', async () => new Error('offline')],
    ['a server fault', async () => new (await import('../../lib/api/softwareDeploymentRequests')).FleetRequestError('fleet preview: 500', 500)],
  ])('%s of the preview is said with a Retry that asks again', async (_name, failure) => {
    h.preview.mockRejectedValueOnce(await failure());
    render(<DeploymentWizard />);
    await toReview();
    expect(await screen.findByTestId('deployment-fleet-preview-error')).toHaveTextContent('Could not check what this request would reach.');
    expect(screen.getByTestId('deployment-create-button')).toBeDisabled();
    const before = h.preview.mock.calls.length;
    fireEvent.click(screen.getByTestId('deployment-fleet-preview-error-retry'));
    expect(await screen.findByTestId('deployment-fleet-preview-org-o1')).toHaveTextContent('Acme');
    expect(h.preview).toHaveBeenCalledTimes(before + 1);
    expect(screen.queryByTestId('deployment-fleet-preview-error')).toBeNull();
    expect(screen.getByTestId('deployment-create-button')).not.toBeDisabled();
  });

  it('a refused preview says that access is missing, without a Retry', async () => {
    const { FleetRequestError } = await import('../../lib/api/softwareDeploymentRequests');
    h.preview.mockRejectedValue(new FleetRequestError('fleet preview: 403', 403));
    render(<DeploymentWizard />);
    await toReview();
    expect(await screen.findByTestId('deployment-fleet-preview-error')).toHaveTextContent(/permission|access/i);
    expect(screen.queryByTestId('deployment-fleet-preview-error-retry')).toBeNull();
  });

  it.each([
    ['immediate', null, 'Fleet deployment started in 1 organization'],
    ['scheduled', '2099-05-04T03:00', `Fleet deployment created in 1 organization. It starts at ${formatDateTime(new Date('2099-05-04T03:00'))}.`],
  ])('an %s deployment says what happened after Create', async (_name, time, message) => {
    h.create.mockResolvedValue(res({
      requestId: REQUEST_ID, warnings: [],
      organizations: [{ orgId: 'o1', orgName: 'Acme', outcome: 'created', deploymentIds: ['d1'], deviceCount: 2 }],
    }, 201));
    render(<DeploymentWizard />);
    await toTargets();
    fireEvent.click(screen.getByTestId('pick-groups'));
    next();
    if (time) {
      fireEvent.click(screen.getByRole('radio', { name: /Schedule/ }));
      fireEvent.change(document.querySelector('input[type="datetime-local"]')!, { target: { value: time } });
    }
    next();
    await screen.findByTestId('deployment-fleet-preview-org-o1');
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message, type: 'success' })));
  });

  it('submits with one request id, kept across a retry of the organizations not created', async () => {
    h.create
      .mockResolvedValueOnce(
        res({
          success: false,
          code: 'FLEET_DEPLOYMENT_NOT_CREATED',
          error: 'No organization got a deployment.',
          requestId: REQUEST_ID,
          warnings: [],
          organizations: [
            { orgId: 'o1', orgName: 'Acme', outcome: 'not_created', deploymentIds: [], deviceCount: 2 },
            { orgId: 'o2', orgName: 'Globex', outcome: 'not_created', deploymentIds: [], deviceCount: 1 },
          ],
        }),
      )
      .mockResolvedValueOnce(
        res(
          {
            requestId: REQUEST_ID,
            warnings: [],
            organizations: [
              { orgId: 'o1', orgName: 'Acme', outcome: 'created', deploymentIds: ['d1'], deviceCount: 2 },
              { orgId: 'o2', orgName: 'Globex', outcome: 'created', deploymentIds: ['d2'], deviceCount: 1 },
            ],
          },
          201,
        ),
      );
    const unfinished = vi.fn();
    render(<DeploymentWizard onUnfinishedChange={unfinished} />);
    await toReview();
    await screen.findByTestId('deployment-fleet-preview-org-o1');
    fireEvent.click(screen.getByTestId('deployment-create-button'));

    // An ActionError with code FLEET_DEPLOYMENT_NOT_CREATED shows the outcomes from its body and the retry button.
    expect(await screen.findByTestId('deployment-fleet-outcome-kind-o1')).toHaveTextContent('Not created');
    // Nothing exists yet, so closing still loses it.
    expect(unfinished).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByTestId('deployment-fleet-retry'));
    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(2));
    expect(h.create.mock.calls[0][0]).toBe(REQUEST_ID);
    expect(h.create.mock.calls[1][0]).toBe(REQUEST_ID);
    expect(h.uuid).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('deployment-fleet-outcome-kind-o1')).toHaveTextContent('Created');
    expect(screen.queryByTestId('deployment-fleet-retry')).not.toBeInTheDocument();
    expect(unfinished).toHaveBeenLastCalledWith(false);
  });

  it('a retry after the start time has passed is still sent, and what the server says is shown', async () => {
    h.create
      .mockResolvedValueOnce(res({
        success: false, code: 'FLEET_DEPLOYMENT_NOT_CREATED', error: 'No organization got a deployment.', requestId: REQUEST_ID, warnings: [],
        organizations: [{ orgId: 'o1', orgName: 'Acme', outcome: 'not_created', deploymentIds: [], deviceCount: 2 }],
      }))
      .mockResolvedValueOnce(res({ error: 'scheduledAt must be in the future' }, 400));
    render(<DeploymentWizard />);
    await toTargets();
    fireEvent.click(screen.getByTestId('pick-groups'));
    next();
    fireEvent.click(screen.getByRole('radio', { name: /Schedule/ }));
    fireEvent.change(document.querySelector('input[type="datetime-local"]')!, { target: { value: '2099-05-04T03:00' } });
    next();
    await screen.findByTestId('deployment-fleet-preview-org-o1');
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    const retry = await screen.findByTestId('deployment-fleet-retry');
    const now = vi.spyOn(Date, 'now').mockReturnValue(new Date('2099-05-04T03:01').getTime());
    try {
      fireEvent.click(retry);
      await waitFor(() => expect(h.create).toHaveBeenCalledTimes(2));
      expect(h.create.mock.calls[1][0]).toBe(REQUEST_ID);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/future/) })));
    } finally {
      now.mockRestore();
    }
  });

  it('says that a page holds no package for a fleet deployment, not that the library is empty', async () => {
    const served = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === '/software/catalog'
        ? Promise.resolve(res({ data: [{ id: 'own', name: 'Own App', vendor: 'V', orgId: 'o1' }], pagination: { total: 120 } }))
        : served(url, init));
    render(<DeploymentWizard />);
    expect(await screen.findByText('No package on this page can be used in a fleet deployment.')).toBeInTheDocument();
    expect(screen.queryByText('No software packages available.')).toBeNull();
  });

  it('says that what a search found cannot be used in a fleet deployment, not that nothing matched', async () => {
    const served = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/software/catalog') return Promise.resolve(res({ data: [{ id: 'wide', name: 'Wide App', vendor: 'V', orgId: null }], pagination: { total: 120 } }));
      if (url === '/software/catalog?search=own') return Promise.resolve(res({ data: [{ id: 'own', name: 'Own App', vendor: 'V', orgId: 'o1' }], pagination: { total: 60 } }));
      if (url === '/software/catalog?search=nothing') return Promise.resolve(res({ data: [], pagination: { total: 0 } }));
      return served(url, init);
    });
    render(<DeploymentWizard />);
    await screen.findByRole('button', { name: /Wide App/ });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'own' } });
    expect(await screen.findByText('No package on this page can be used in a fleet deployment.')).toBeInTheDocument();
    expect(screen.queryByTestId('deployment-package-no-match')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'nothing' } });
    expect(await screen.findByTestId('deployment-package-no-match')).toBeInTheDocument();
  });

  it('keeps the submit state until the answer and offers no second submit', async () => {
    let resolve!: (r: Response) => void;
    h.create.mockReturnValue(new Promise<Response>((r) => { resolve = r; }));
    render(<DeploymentWizard />);
    await toReview();
    await screen.findByTestId('deployment-fleet-preview-org-o1');
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await waitFor(() => expect(screen.getByTestId('deployment-create-button')).toBeDisabled());
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    expect(h.create).toHaveBeenCalledTimes(1);
    resolve(res({ requestId: REQUEST_ID, warnings: [], organizations: [{ orgId: 'o1', orgName: 'Acme', outcome: 'created', deploymentIds: ['d1'], deviceCount: 2 }] }, 201));
    expect(await screen.findByTestId('deployment-fleet-outcome')).toBeInTheDocument();
  });

  it('answers a 503 with a retry message, never a success, and keeps the request id', async () => {
    h.create
      .mockResolvedValueOnce(res({ error: 'Fleet deployments are unavailable right now.', requestId: REQUEST_ID }, 503))
      .mockResolvedValueOnce(res({ requestId: REQUEST_ID, warnings: [], organizations: [{ orgId: 'o1', orgName: 'Acme', outcome: 'created', deploymentIds: ['d1'], deviceCount: 2 }] }, 201));
    render(<DeploymentWizard />);
    await toReview();
    await screen.findByTestId('deployment-fleet-preview-org-o1');
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    expect(await screen.findByText(/unavailable right now/i)).toBeInTheDocument();
    expect(screen.queryByTestId('deployment-fleet-outcome')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('deployment-create-button')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await screen.findByTestId('deployment-fleet-outcome');
    expect(h.create.mock.calls.map((c) => c[0])).toEqual([REQUEST_ID, REQUEST_ID]);
  });

  it('switching the header to one organization leaves fleet mode and drops the partner groups', async () => {
    const view = render(<DeploymentWizard />);
    await toTargets();
    fireEvent.click(screen.getByTestId('pick-groups'));
    expect(screen.getByRole('button', { name: 'Next' })).not.toBeDisabled();
    h.fleet = { eligible: true, active: false };
    h.scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null };
    view.rerender(<DeploymentWizard />);
    // The org-scoped targets step is back (hierarchy/advanced toggle), with no group selection carried over.
    expect(await screen.findByText('Device list')).toBeInTheDocument();
    h.fleet = { eligible: true, active: true };
    h.scope = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
    view.rerender(<DeploymentWizard />);
    await waitFor(() => expect(screen.getByTestId('pick-groups')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });
  it('sends a scheduled request with an ISO time', async () => {
    h.create.mockResolvedValue(res({ requestId: REQUEST_ID, warnings: [], organizations: [{ orgId: 'o1', orgName: 'Acme', outcome: 'created', deploymentIds: ['d1'], deviceCount: 2 }] }, 201));
    render(<DeploymentWizard />);
    await toTargets();
    fireEvent.click(screen.getByTestId('pick-groups'));
    next();
    fireEvent.click(screen.getByLabelText(/Schedule for Later/i));
    fireEvent.change(document.querySelector('input[type="datetime-local"]') as HTMLInputElement, { target: { value: '2099-01-05T10:30' } });
    next();
    await screen.findByTestId('deployment-fleet-preview-org-o1');
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await screen.findByTestId('deployment-fleet-outcome');
    const sent = h.create.mock.calls[0][1];
    expect(sent.scheduleType).toBe('scheduled');
    expect(sent.scheduledAt).toBe(new Date('2099-01-05T10:30').toISOString());
  });

  it('mints a new request id when the request changed after a failed attempt', async () => {
    h.uuid.mockReturnValueOnce('id-one').mockReturnValueOnce('id-two');
    h.create
      .mockResolvedValueOnce(res({ error: 'Fleet deployments are unavailable right now.' }, 503))
      .mockResolvedValueOnce(res({ requestId: 'id-two', warnings: [], organizations: [{ orgId: 'o1', orgName: 'Acme', outcome: 'created', deploymentIds: ['d1'], deviceCount: 2 }] }, 201));
    render(<DeploymentWizard />);
    await toReview();
    await screen.findByTestId('deployment-fleet-preview-org-o1');
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await screen.findByText(/unavailable right now/i);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByTestId('force-reinstall-toggle').querySelector('input') as HTMLInputElement);
    next();
    await screen.findByTestId('deployment-fleet-preview-org-o1');
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await screen.findByTestId('deployment-fleet-outcome');
    expect(h.create.mock.calls.map((c) => c[0])).toEqual(['id-one', 'id-two']);
    expect(h.create.mock.calls[1][1].options).toEqual({ forceReinstall: true });
  });

  it('names the device count when the create itself is refused for size', async () => {
    h.create.mockResolvedValue(res({ code: 'FLEET_DEPLOYMENT_TOO_MANY_DEVICES', error: 'too many', count: 900 }, 400));
    render(<DeploymentWizard />);
    await toReview();
    await screen.findByTestId('deployment-fleet-preview-org-o1');
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    expect(await screen.findByText(/900 devices/)).toBeInTheDocument();
    expect(screen.queryByTestId('deployment-fleet-outcome')).not.toBeInTheDocument();
  });
});
