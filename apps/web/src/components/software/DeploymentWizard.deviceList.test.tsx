/** The targets step with the real device list in it: what is ticked and added there is what the request sends. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { act } from 'react';
import type { Mock } from 'vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery } from '@breeze/shared';

vi.mock('./fleetDeployment/useFleetDeploymentMode', () => ({ useFleetDeploymentMode: () => ({ eligible: false, active: false, pending: false }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  waitForPendingRefresh: async () => {},
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { json, serveDeviceList, summary, uuid, type FakeServer } from '../devices/list/deviceListTestKit';
import DeploymentWizard from './DeploymentWizard';
import SoftwareCatalog from './SoftwareCatalog';

const ORGS = [{ id: 'org-1', name: 'Acme Dental' }, { id: 'org-2', name: 'Birch Legal' }];
const ROWS = [1, 2, 3].map((n) => summary(n, n === 2 ? { displayName: 'Front desk' } : {}));
let server: FakeServer;
let total = 3;
/** Status of a device when the wizard reads it by its id; online when not named. */
let statusNow: Record<string, string>;
let namesRead: () => Promise<void>;
let create: () => Response | Promise<Response>;
let targets: () => Response | Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/software');
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, organizationsFailure: null, error: null, organizations: ORGS,
  } as never);
  total = 3;
  statusNow = {};
  namesRead = async () => {};
  create = () => json({ data: { id: 'dep-1' }, deployments: [{ id: 'dep-1' }] });
  targets = () => json({ eligibleIds: [uuid(1), uuid(2), uuid(9)], eligibleCount: 3, overCap: false, skipped: {}, deviceReportedFields: [] });
  server = serveDeviceList(
    vi.mocked(fetchWithAuth) as unknown as Mock,
    (query) => {
      const search = query.search ?? '';
      const rows = ROWS.filter((row) => row.hostname.includes(search));
      return { rows, total: search ? rows.length : total };
    },
    async (url) => {
      if (url.startsWith('/devices/options?')) {
        // The wizard reads the chosen devices with limit=1, Advanced its own list.
        if (url.includes('limit=1&')) await namesRead();
        const ids = new URL(url, 'https://example.test').searchParams.get('includeIds')?.split(',').filter(Boolean) ?? [];
        const data = ids.map((id) => {
          const n = Number(id.slice(-12));
          return { id, hostname: `host-${n}`, displayName: n === 2 ? 'Front desk' : null, osType: 'windows', status: (url.includes('limit=1&') && statusNow[id]) || 'online', siteId: null, siteName: null };
        });
        return json({ data, page: { nextCursor: null, returned: data.length, total: data.length, hasMore: false, observedAt: '' } });
      }
      if (/^\/software\/catalog(\?|$)/.test(url)) return json({ data: [{ id: 'cat-a', orgId: null, partnerId: 'p-1', name: 'Alpha App', vendor: 'V', category: 'browser' }], pagination: { total: 1 }, categories: [] });
      if (url === '/software/catalog/cat-a/versions') return json({ data: [{ id: 'v-a', version: '1.0', isLatest: true }] });
      if (url === '/devices/query/targets') return targets();
      if (url === '/software/deployments') return create();
      if (url.startsWith('/software/deployments/dep-1')) return json({ error: 'gone' }, 500);
      return json({ data: [] });
    },
  );
});

const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));
const chosen = () => screen.getByTestId('deployment-chosen-devices');
const table = () => screen.findByTestId('deployment-devices-table');
const tick = async (name: string) => fireEvent.click(within(await table()).getByRole('checkbox', { name: `Select ${name}` }));
const add = async () => fireEvent.click(await screen.findByRole('button', { name: /^Add to deployment/ }));

async function onTargets(props: Parameters<typeof DeploymentWizard>[0] = {}) {
  const view = render(<DeploymentWizard initialCatalogId="cat-a" {...props} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
  next();
  await table();
  return view;
}

const selectAllMatching = async () => {
  fireEvent.click(within(await table()).getAllByRole('checkbox')[0]!);
  fireEvent.click(await screen.findByTestId('deployment-devices-select-all-matching'));
};

async function createAndRead(): Promise<Record<string, unknown>> {
  await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
  next();
  next();
  fireEvent.click(await screen.findByRole('button', { name: 'Create Deployment' }));
  await waitFor(() => expect(server.calls.some((call) => call.url === '/software/deployments')).toBe(true));
  return server.calls.find((call) => call.url === '/software/deployments')!.body as Record<string, unknown>;
}

describe('the wizard picks devices with the device list', () => {
  it('lists the agent devices of the organization that can receive a deployment, with columns and filters', async () => {
    await onTargets();
    const query = server.queries.at(-1) as DeviceListQuery;
    expect(query.class).toBe('agent');
    expect(query.scope).toMatchObject({ orgIds: ['org-1'] });
    for (const value of ['quarantined', 'decommissioned']) {
      expect(JSON.stringify(query.filter)).toContain(`{"field":"status","operator":"notEquals","value":"${value}"}`);
    }
    expect(screen.getByTestId('deployment-devices-preset')).toHaveTextContent('Not quarantined or removed');
    expect(screen.getByTestId('deployment-devices-columns-trigger')).toBeInTheDocument();
    expect(screen.getByTestId('deployment-devices-filters')).toBeInTheDocument();
    // It would leave the wizard.
    expect(screen.queryByTestId('deployment-devices-open-in-devices')).toBeNull();
  });

  it('sends the same request as before for the ticked devices, by their device ids', async () => {
    await onTargets();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    await tick('host-1');
    await tick('Front desk');
    await add();
    await waitFor(() => expect(chosen()).toHaveTextContent('Front desk'));
    expect(chosen()).toHaveTextContent('2 devices');
    expect(await createAndRead()).toEqual({
      name: 'Alpha App 1.0',
      softwareVersionId: 'v-a',
      deploymentType: 'install',
      targetType: 'devices',
      targetIds: [uuid(1), uuid(2)],
      scheduleType: 'immediate',
    });
  });

  it('keeps the devices already added while the list is searched for others', async () => {
    await onTargets();
    await tick('host-1');
    await add();
    await waitFor(() => expect(chosen()).toHaveTextContent('host-1'));
    act(() => {
      window.location.hash = 'deployTo.q=host-3';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(async () => expect(within(await table()).queryByText('host-1')).toBeNull());
    await tick('host-3');
    await add();
    expect((await createAndRead()).targetIds).toEqual([uuid(1), uuid(3)]);
  });

  it('adds and removes one device from its row, and takes one out by its name', async () => {
    await onTargets();
    fireEvent.click(within(await table()).getAllByRole('button', { name: /^Add/ })[0]!);
    await waitFor(() => expect(chosen()).toHaveTextContent('1 device'));
    fireEvent.click(within(await table()).getByRole('button', { name: /^Remove/ }));
    await waitFor(() => expect(chosen()).toHaveTextContent('0 devices'));
    fireEvent.click(within(await table()).getAllByRole('button', { name: /^Add/ })[0]!);
    fireEvent.click(await within(chosen()).findByRole('button', { name: 'Remove host-1' }));
    expect(chosen()).toHaveTextContent('0 devices');
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('does not leave ticked devices behind without a word', async () => {
    await onTargets({ initialDeviceIds: [uuid(1)] });
    await waitFor(() => expect(chosen()).toHaveTextContent('host-1'));
    // One that is in the deployment already is not missing.
    await tick('host-1');
    await tick('Front desk');
    next();
    expect(screen.getByTestId('deployment-ticks-not-added')).toHaveTextContent('1 ticked device is not in the deployment yet.');
    await add();
    await waitFor(() => expect(screen.queryByTestId('deployment-ticks-not-added')).toBeNull());
    expect((await createAndRead()).targetIds).toEqual([uuid(1), uuid(2)]);
  });

  it('adds every matching device, as the server names them', async () => {
    total = 80;
    await onTargets();
    await selectAllMatching();
    await add();
    await waitFor(() => expect(chosen()).toHaveTextContent('3 devices'));
    expect(server.calls.find((call) => call.url === '/devices/query/targets')!.body).toMatchObject({ action: 'deploy-software', excluded: [] });
    expect((await createAndRead()).targetIds).toEqual([uuid(1), uuid(2), uuid(9)]);
  });

  it('adds nothing and says why when the server cannot name them', async () => {
    total = 80;
    targets = () => json({ error: 'The filter cannot be used' }, 400);
    await onTargets();
    await selectAllMatching();
    await add();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'The filter cannot be used' }));
    expect(chosen()).toHaveTextContent('0 devices');
  });

  it.each([
    ['none of them can receive it', { eligibleIds: [], eligibleCount: 0, overCap: false, skipped: { quarantined: 80 } }, 'Add to deployment does not apply to any selected row.'],
    ['they are too many', { eligibleIds: [], eligibleCount: 700, overCap: true, skipped: {} }, 'Add to deployment takes up to 500; 700 are eligible. Narrow the filter.'],
  ])('adds nothing, says why and keeps the selection when %s', async (_name, answer, message) => {
    total = 80;
    targets = () => json({ ...answer, deviceReportedFields: [] });
    await onTargets();
    await selectAllMatching();
    await add();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message }));
    expect(chosen()).toHaveTextContent('0 devices');
    expect(screen.getByRole('button', { name: /^Add to deployment/ })).toBeInTheDocument();
  });

  it('says how many of the matching devices were left out', async () => {
    total = 80;
    targets = () => json({ eligibleIds: [uuid(1)], eligibleCount: 1, overCap: false, skipped: { quarantined: 2 }, deviceReportedFields: [] });
    await onTargets();
    await selectAllMatching();
    await add();
    await waitFor(() => expect(chosen()).toHaveTextContent('1 device'));
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: '2 skipped' });
  });

  it('says that all matching devices were not added, without a number it cannot know', async () => {
    total = 80;
    await onTargets({ initialDeviceIds: [uuid(1)] });
    await selectAllMatching();
    next();
    expect(screen.getByTestId('deployment-ticks-not-added')).toHaveTextContent(/^The matching devices you selected have not been added yet\./);
  });

  it('gives the reason in the bar of Next, and Next is described by it', async () => {
    total = 80;
    await onTargets({ initialDeviceIds: [uuid(1)] });
    await selectAllMatching();
    const button = screen.getByRole('button', { name: 'Next' });
    expect(button).not.toHaveAccessibleDescription();
    next();
    const reason = screen.getByTestId('deployment-ticks-not-added');
    expect(button.parentElement).toContainElement(reason);
    expect(button).toHaveAccessibleDescription(/^The matching devices you selected have not been added yet\./);
  });

  it('gives the limit, not the advice to add them, when they are too many to add', async () => {
    total = 640;
    await onTargets({ initialDeviceIds: [uuid(1)] });
    await selectAllMatching();
    next();
    expect(screen.getByTestId('deployment-ticks-not-added')).toHaveTextContent(/^Add to deployment takes up to 500; 640 are eligible\. Narrow the filter\.$/);
  });

  it('goes back to the targets when the organization changes on a later step', async () => {
    await onTargets({ initialDeviceIds: [uuid(1)] });
    await waitFor(() => expect(chosen()).toHaveTextContent('host-1'));
    next();
    next();
    expect(await screen.findByRole('button', { name: 'Create Deployment' })).toBeInTheDocument();
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    await table();
    expect(chosen()).toHaveTextContent('0 devices');
    expect(screen.queryByRole('button', { name: 'Create Deployment' })).toBeNull();
  });

  it.each([
    ['the filter', () => act(() => {
      window.location.hash = 'deployTo.q=host-3';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    })],
    ['the selection', () => fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))],
    ['the chosen devices', () => fireEvent.click(within(chosen()).getByRole('button', { name: 'Remove host-3' }))],
  ])('does not add all matching devices when %s changed before the answer', async (what, change) => {
    total = 80;
    let answer!: (response: Response) => void;
    targets = () => new Promise((resolve) => { answer = resolve; });
    await onTargets({ initialDeviceIds: [uuid(3)] });
    await within(chosen()).findByRole('button', { name: 'Remove host-3' });
    await selectAllMatching();
    await add();
    await waitFor(() => expect(answer).toBeDefined());
    change();
    await act(async () => answer(json({ eligibleIds: [uuid(1), uuid(2)], eligibleCount: 2, overCap: false, skipped: {}, deviceReportedFields: [] })));
    expect(chosen()).toHaveTextContent(what === 'the chosen devices' ? '0 devices' : '1 device');
    expect(chosen()).not.toHaveTextContent('Front desk');
  });

  it('counts on the last step exactly the devices it sends, each once and without the ones taken out', async () => {
    total = 80;
    targets = () => json({ eligibleIds: [uuid(1), uuid(2), uuid(2), uuid(9)], eligibleCount: 4, overCap: false, skipped: {}, deviceReportedFields: [] });
    await onTargets({ initialDeviceIds: [uuid(1), uuid(1)] });
    await selectAllMatching();
    await tick('host-3');
    await add();
    await waitFor(() => expect(chosen()).toHaveTextContent('3 devices'));
    expect(server.calls.find((call) => call.url === '/devices/query/targets')!.body).toMatchObject({ excluded: [`agent:${uuid(3)}`] });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    next();
    next();
    expect(await screen.findByTestId('deployment-review-targets')).toHaveTextContent('3 devices');
    fireEvent.click(screen.getByTestId('deployment-create-button'));
    await waitFor(() => expect(server.calls.some((call) => call.url === '/software/deployments')).toBe(true));
    expect((server.calls.find((call) => call.url === '/software/deployments')!.body as { targetIds: string[] }).targetIds).toEqual([uuid(1), uuid(2), uuid(9)]);
  });

  it('sends the same devices from Advanced: one that was removed does not come back', async () => {
    await onTargets({ initialDeviceIds: [uuid(1)] });
    fireEvent.click(await within(chosen()).findByRole('button', { name: 'Remove host-1' }));
    await tick('Front desk');
    await add();
    await waitFor(() => expect(chosen()).toHaveTextContent('Front desk'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Advanced' })[0]!);
    // Looking at another kind of target does not lose them either.
    fireEvent.click(await screen.findByRole('button', { name: 'All Devices' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select Devices' }));
    expect((await createAndRead()).targetIds).toEqual([uuid(2)]);
  });

  it('leaves out a device that was quarantined after the list was read, and says so', async () => {
    statusNow = { [uuid(2)]: 'quarantined' };
    await onTargets();
    await tick('host-1');
    await tick('Front desk');
    await add();
    expect(await screen.findByText('1 chosen device was left out: it is quarantined.')).toBeInTheDocument();
    expect(chosen()).toHaveTextContent('1 device');
    expect((await createAndRead()).targetIds).toEqual([uuid(1)]);
  });

  it('offers Create only once every chosen device was checked', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    namesRead = () => held;
    statusNow = { [uuid(2)]: 'quarantined' };
    await onTargets({ initialDeviceIds: [uuid(1), uuid(2)] });
    fireEvent.click(screen.getAllByRole('button', { name: 'Advanced' })[0]!);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    next();
    next();
    expect(await screen.findByTestId('deployment-create-button')).toBeDisabled();
    await act(async () => release());
    await waitFor(() => expect(screen.getByTestId('deployment-create-button')).toBeEnabled());
    expect(screen.getByText('1 chosen device was left out: it is quarantined.')).toBeInTheDocument();
    expect(screen.getByTestId('deployment-review-targets')).toHaveTextContent('1 device');
  });

  it('keeps nothing of the former organization, nor its late answer', async () => {
    total = 80;
    let answer!: (response: Response) => void;
    targets = () => new Promise((resolve) => { answer = resolve; });
    await onTargets({ initialDeviceIds: [uuid(3)] });
    await selectAllMatching();
    await add();
    await waitFor(() => expect(answer).toBeDefined());
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    await waitFor(() => expect(chosen()).toHaveTextContent('0 devices'));
    await act(async () => answer(json({ eligibleIds: [uuid(1)], eligibleCount: 1, overCap: false, skipped: {}, deviceReportedFields: [] })));
    expect(chosen()).toHaveTextContent('0 devices');
    await waitFor(() => expect(server.queries.at(-1)!.scope).toMatchObject({ orgIds: ['org-2'] }));
  });

  it('keeps the choice and the filter when a step is changed, and takes its filter out of the address at the end', async () => {
    window.history.replaceState(null, '', '/software#catalog&search=alpha');
    const { unmount } = await onTargets();
    act(() => {
      window.location.hash = 'catalog&search=alpha&deployTo.q=host-3';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(async () => expect(within(await table()).queryByText('host-1')).toBeNull());
    await tick('host-3');
    await add();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    next();
    await table();
    expect(chosen()).toHaveTextContent('host-3');
    expect(server.queries.at(-1)!.search).toBe('host-3');
    unmount();
    expect(window.location.hash).toBe('#catalog&search=alpha');
  });
});

describe('while the deployment is being created', () => {
  let answer: ((response: Response) => void) | undefined;
  const toLastStep = async () => {
    answer = undefined;
    create = () => new Promise((resolve) => { answer = resolve; });
    const unfinished = vi.fn();
    await onTargets({ initialDeviceIds: [uuid(1)], onUnfinishedChange: unfinished });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    next();
    next();
    return unfinished;
  };
  const sent = () => server.calls.filter((call) => call.url === '/software/deployments');
  const created = () => json({ data: { id: 'dep-1' }, deployments: [{ id: 'dep-1' }] });

  it('Back waits for the answer', async () => {
    await toLastStep();
    fireEvent.click(await screen.findByTestId('deployment-create-button'));
    await waitFor(() => expect(answer).toBeDefined());
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
    await act(async () => answer!(json({ error: 'No' }, 400)));
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled();
  });

  it('a double click sends one request, also when the answer is slow', async () => {
    await toLastStep();
    const button = await screen.findByTestId('deployment-create-button');
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(answer).toBeDefined());
    fireEvent.click(button);
    await act(async () => answer!(created()));
    await screen.findByTestId('view-deployment-button');
    expect(sent()).toHaveLength(1);
  });

  it.each([
    ['success', created, { message: 'Deployment started', type: 'success' }],
    ['refusal', () => json({ error: 'Not now' }, 400), expect.objectContaining({ message: 'Not now', type: 'error' })],
  ])('a change of organization keeps the new form, and the late %s is only told', async (_name, response, toast) => {
    const unfinished = await toLastStep();
    fireEvent.click(await screen.findByTestId('deployment-create-button'));
    await waitFor(() => expect(answer).toBeDefined());
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    await table();
    await act(async () => answer!(response()));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(toast));
    expect(await table()).toBeInTheDocument();
    expect(screen.queryByTestId('view-deployment-button')).toBeNull();
    expect(screen.queryByText('Not now')).toBeNull();
    expect(unfinished).toHaveBeenLastCalledWith(true);
    expect(sent()).toHaveLength(1);
  });
});

describe('closing a deployment that was begun', () => {
  const open = async () => {
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByRole('button', { name: 'Bulk Deploy' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
  };
  const close = () => fireEvent.click(within(screen.getByRole('dialog', { name: /Deployment/ })).getByRole('button', { name: 'Close' }));

  it('asks first, and keeps the choice when the person stays', async () => {
    await open();
    next();
    await tick('host-1');
    await add();
    await waitFor(() => expect(chosen()).toHaveTextContent('host-1'));
    close();
    const question = await screen.findByTestId('settings-discard-dialog');
    expect(question).toHaveTextContent('Discard this deployment?');
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard this deployment?' })).getByRole('button', { name: 'Cancel' }));
    expect(chosen()).toHaveTextContent('host-1');
    close();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('deployment-chosen-devices')).toBeNull());
  });

  it('asks nothing when nothing was chosen', async () => {
    await open();
    close();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Next' })).toBeNull());
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });

  const toCreate = async () => {
    await open();
    next();
    act(() => {
      window.location.hash = 'deployments&status=failed&deployTo.q=host-1';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(async () => expect(within(await table()).queryByText('Front desk')).toBeNull());
    await tick('host-1');
    await add();
    await waitFor(() => expect(chosen()).toHaveTextContent('host-1'));
    next();
    next();
    fireEvent.click(await screen.findByRole('button', { name: 'Create Deployment' }));
  };

  it('stays open while the deployment is being created, and asks nothing once it is', async () => {
    let answer!: (response: Response) => void;
    create = () => new Promise((resolve) => { answer = resolve; });
    await toCreate();
    await waitFor(() => expect(answer).toBeDefined());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(within(screen.getByRole('dialog', { name: /Deployment/ })).getByRole('button', { name: 'Close' })).toBeDisabled();
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    await act(async () => answer(json({ data: { id: 'dep-1' }, deployments: [{ id: 'dep-1' }] })));
    await screen.findByTestId('view-deployment-button');
    close();
    await waitFor(() => expect(screen.queryByTestId('view-deployment-button')).toBeNull());
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });

  it('comes back from the created deployment to the list as it was, without the filter of the wizard', async () => {
    window.history.replaceState(null, '', '/software#deployments&status=failed');
    await toCreate();
    fireEvent.click(await screen.findByTestId('view-deployment-button'));
    await waitFor(() => expect(window.location.hash).toBe('#deployment=dep-1'));
    fireEvent.click(await screen.findByRole('button', { name: /^Back/ }));
    await waitFor(() => expect(window.location.hash).toBe('#deployments&status=failed'));
  });
});
