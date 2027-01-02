import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { FLOW_PREFILL_STORAGE_PREFIX, flowPrefillKeyOf, readFlowPrefill } from '@/lib/flowPrefill';
import { useFeaturesStore } from '@/stores/featuresStore';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/Toast')>()),
  showToast: (toast: unknown) => showToast(toast),
}));
const listFetch = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: listFetch,
}));

import ApplicationDevicesDrawer from './ApplicationDevicesDrawer';

// Run script on the devices of an application: the dialog, the question and the
// request of the Devices list (#14905).
const LIST = 'software-app-devices-list';
const SCRIPT = { id: 'script-1', name: 'Collect logs', language: 'bash', category: 'General', osTypes: ['linux', 'windows', 'macos'], runAs: 'system' };
const row = (n: number, over: Parameters<typeof summary>[1] = {}) => summary(n, { ...over, projections: { software: { installed: true, versions: ['1.0'], lastSeen: null } } });
const allow = (...permissions: Array<[string, string]>) =>
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: permissions.map(([resource, action]) => ({ resource, action })) },
  } as never);

let shownRows: ReturnType<typeof row>[];
let answer: (ids: string[]) => Response | Promise<Response>;
let server: ReturnType<typeof serveDeviceList>;
const admitted = (ids: string[]) =>
  json({ requestId: 'r1', status: 'queued', targets: ids.map((id) => ({ requestedDeviceId: id, admission: 'admitted', executionId: `e-${id}` })) });

beforeEach(() => {
  listFetch.mockReset();
  showToast.mockReset();
  vi.mocked(navigateTo).mockReset();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/software#inventory');
  useOrgStore.setState({ currentOrgId: null } as never);
  allow(['*', '*']);
  shownRows = [row(1), row(2)];
  answer = admitted;
  server = serveDeviceList(listFetch, () => ({ rows: shownRows, total: 300 }), (url, body) => {
    if (url.startsWith('/scripts/script-1/execute')) return answer((body as { deviceIds: string[] }).deviceIds) as never;
    if (url.startsWith('/scripts')) return json({ data: [SCRIPT] });
    if (url === '/devices/query/targets') {
      const asked = body as { countOnly?: boolean; actions?: string[] };
      return asked.countOnly
        ? json({ counts: Object.fromEntries((asked.actions ?? []).map((a) => [a, { eligible: 3, overCap: false, blockReason: null }])) })
        : json({ eligibleIds: [uuid(1), uuid(2), uuid(250)], eligibleCount: 3, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
    }
    return undefined;
  });
});

const drawer = (props: { softwareName?: string; siteId?: string } = {}) =>
  <ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} {...props} />;
const sent = () => server.calls.filter((call) => call.url.includes('/execute'));
const tick = (n: number) =>
  fireEvent.click(within(screen.getByTestId(`${LIST}-table`)).getByTestId(`${LIST}-table-select-agent:${uuid(n)}`));
async function askFor(...ticked: number[]) {
  await screen.findAllByText('host-1');
  ticked.forEach(tick);
  fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-run-script`));
  fireEvent.click(await screen.findByText('Collect logs'));
  return screen.findByTestId('confirm-fleet-action');
}

describe('ApplicationDevicesDrawer: Run script', () => {
  it('asks the question of the Devices list and sends the ticked devices once', async () => {
    render(drawer());
    const confirm = await askFor(1, 2);
    expect(screen.getByText(/Run Collect logs on 2 devices/)).toBeInTheDocument();
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(sent().map((call) => [call.url, call.body])).toEqual([
      ['/scripts/script-1/execute', { deviceIds: [uuid(1), uuid(2)], runAs: 'system' }],
    ]);
  });

  it.each([
    ['one of two', [row(1), row(2, { status: 'offline' })], '1 device is offline'],
    ['two', [row(1, { status: 'offline' }), row(2, { status: 'offline' })], '2 devices are offline'],
  ])('says in the question that %s ticked devices are offline', async (_what, rows, text) => {
    shownRows = rows;
    render(drawer());
    await askFor(1, 2);
    expect(screen.getByTestId('confirm-script-offline')).toHaveTextContent(text);
  });

  it('says nothing about offline devices when none is', async () => {
    render(drawer());
    await askFor(1, 2);
    expect(screen.queryByTestId('confirm-script-offline')).toBeNull();
  });

  const scriptReads = () => server.calls.filter((call) => /^\/scripts(\?|$)/.test(call.url)).map((call) => new URLSearchParams(call.url.split('?')[1]).get('orgId'));

  it('with every organization in the header, asks for the scripts of the one the ticked devices belong to', async () => {
    shownRows = [row(1, { orgId: uuid(901) }), row(2, { orgId: uuid(901) })];
    render(drawer());
    await askFor(1, 2);
    expect(scriptReads()).toEqual([uuid(901)]);
  });

  it('names no organization for devices of several, and the right one for the next devices', async () => {
    shownRows = [row(1, { orgId: uuid(901) }), row(2, { orgId: uuid(902) })];
    render(drawer());
    await askFor(1, 2);
    expect(scriptReads()).toEqual([null]);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-run-script`));
    await waitFor(() => expect(scriptReads()).toEqual([null, uuid(902)]));
  });

  it('runs on the device of the row whose menu was used', async () => {
    render(drawer());
    await screen.findAllByText('host-1');
    fireEvent.click(screen.getAllByTestId(`${LIST}-menu-agent:${uuid(2)}`)[0]!);
    fireEvent.click(await screen.findByTestId(`${LIST}-action-run-script-agent:${uuid(2)}`));
    fireEvent.click(await screen.findByText('Collect logs'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]!.body).toMatchObject({ deviceIds: [uuid(2)] });
  });

  it.each([
    // Of a device that no page showed the organization is not known.
    ['every organization', null, 'Run Collect logs? Number of devices: 3. The list did not show all of them, so they can belong to several organizations.'],
    ['one organization', uuid(77), /Run Collect logs on 3 devices/],
  ])('sends all matching ones of %s as the server resolved them, and names that number', async (_what, orgId, question) => {
    useOrgStore.setState({ currentOrgId: orgId } as never);
    render(drawer());
    await screen.findAllByText('host-1');
    fireEvent.click(await screen.findByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    const run = await screen.findByTestId(`${LIST}-bulk-action-run-script`);
    await waitFor(() => expect(run).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(run);
    fireEvent.click(await screen.findByTestId(`${LIST}-matching-confirm-button`));
    fireEvent.click(await screen.findByText('Collect logs'));
    expect(await screen.findByText(question)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-fleet-action'));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]!.body).toMatchObject({ deviceIds: [uuid(1), uuid(2), uuid(250)] });
  });

  it('skips a removed device: hint, question and request have the same number', async () => {
    shownRows = [row(1), row(2), row(3, { status: 'decommissioned' })];
    render(drawer());
    await screen.findAllByText('host-1');
    [1, 2, 3].forEach(tick);
    const run = await screen.findByTestId(`${LIST}-bulk-action-run-script`);
    expect(run).toHaveAttribute('title', expect.stringContaining('1 of 3 selected will be skipped'));
    fireEvent.click(run);
    // The question of the Devices page comes first.
    expect(await screen.findByText(/1 of 3 selected devices are removed and will be skipped.*Continue with the remaining 2 devices\?/i)).toBeInTheDocument();
    expect(screen.queryByText('Collect logs')).toBeNull();
    fireEvent.click(screen.getByTestId('confirm-decommissioned-skip'));
    fireEvent.click(await screen.findByText('Collect logs'));
    expect(await screen.findByText(/Run Collect logs on 2 devices/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-fleet-action'));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]!.body).toMatchObject({ deviceIds: [uuid(1), uuid(2)] });
  });

  it('sends nothing when the removed device is not accepted as skipped, or the organization changes under that question', async () => {
    shownRows = [row(1), row(3, { status: 'decommissioned' })];
    render(drawer());
    await screen.findAllByText('host-1');
    [1, 3].forEach(tick);
    const run = await screen.findByTestId(`${LIST}-bulk-action-run-script`);
    fireEvent.click(run);
    await screen.findByTestId('confirm-decommissioned-skip');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull());
    expect(screen.queryByText('Collect logs')).toBeNull();
    fireEvent.click(run);
    await screen.findByTestId('confirm-decommissioned-skip');
    act(() => useOrgStore.setState({ currentOrgId: uuid(77) } as never));
    await waitFor(() => expect(screen.queryByTestId('confirm-decommissioned-skip')).toBeNull());
    expect(screen.queryByText('Collect logs')).toBeNull();
    expect(sent()).toEqual([]);
  });

  it('is offered only with scripts:execute', async () => {
    allow(['devices', 'read'], ['devices', 'execute']);
    render(drawer());
    await screen.findAllByText('host-1');
    tick(1);
    expect(await screen.findByTestId(`${LIST}-bulk-action-deploy-software`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-bulk-action-run-script`)).toBeNull();
  });

  it.each([
    ['application', (rerender: (ui: React.ReactElement) => void) => rerender(drawer({ softwareName: 'Firefox' }))],
    ['site', (rerender: (ui: React.ReactElement) => void) => rerender(drawer({ siteId: uuid(55) }))],
    ['organization', () => act(() => useOrgStore.setState({ currentOrgId: uuid(77) } as never))],
  ])('closes without sending when the %s changes', async (_what, change) => {
    const { rerender } = render(drawer());
    await askFor(1);
    change(rerender);
    await waitFor(() => expect(screen.queryByTestId('confirm-fleet-action')).toBeNull());
    expect(screen.queryByText('Collect logs')).toBeNull();
    expect(sent()).toEqual([]);
  });

  it.each([
    ['application', (rerender: (ui: React.ReactElement) => void) => rerender(drawer({ softwareName: 'Firefox' }))],
    ['site', (rerender: (ui: React.ReactElement) => void) => rerender(drawer({ siteId: uuid(55) }))],
    ['organization', () => act(() => useOrgStore.setState({ currentOrgId: uuid(77) } as never))],
  ])('closes the open script picker when the %s changes', async (_what, change) => {
    const { rerender } = render(drawer());
    await screen.findAllByText('host-1');
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-run-script`));
    await screen.findByText('Collect logs');
    change(rerender);
    await waitFor(() => expect(screen.queryByText('Collect logs')).toBeNull());
    // It stays closed also when the earlier one is back.
    rerender(drawer());
    act(() => useOrgStore.setState({ currentOrgId: null } as never));
    await screen.findAllByText('host-1');
    expect(screen.queryByText('Collect logs')).toBeNull();
    expect(sent()).toEqual([]);
  });

  it.each([
    ['the server does not answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a gateway answers', () => json({ error: 'Bad gateway' }, 502)],
    ['the answer cannot be read', () => json(null)],
  ])('says that the result is not known when %s, and where to look', async (_what, respond) => {
    answer = respond;
    render(drawer());
    fireEvent.click(await askFor(1));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    const toast = showToast.mock.calls[0]![0] as { type: string; message: string; action: { label: string; onClick: () => void } };
    expect(toast.type).toBe('warning');
    expect(toast.message).toMatch(/not known whether the script was queued/);
    expect(toast.message).not.toMatch(/again/);
    toast.action.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/scripts/script-1/executions');
    expect(sent()).toHaveLength(1);
  });

  it('shows a refusal of the server as an error with its reason', async () => {
    answer = () => json({ error: 'Script not found' }, 404);
    render(drawer());
    fireEvent.click(await askFor(1));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Script not found' })));
  });

  it('Schedule… hands the ticked devices, their site and their organization to the flow editor and sends nothing (#15666)', async () => {
    const features = useFeaturesStore.getState();
    useFeaturesStore.setState({ features: { ...features.features, flows: true }, loaded: true, load: async () => {} });
    try {
      // The header stands on another organization than the rows say: theirs counts.
      useOrgStore.setState({ currentOrgId: uuid(77) } as never);
      shownRows = [row(1, { displayName: 'Front desk' }), row(2)];
      render(drawer());
      await screen.findAllByText('Front desk');
      [1, 2].forEach(tick);
      fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-run-script`));
      const button = await screen.findByTestId('script-picker-schedule-script-1');
      const address = window.location.pathname + window.location.hash;
      await act(async () => { fireEvent.click(button); });
      expect(navigateTo).toHaveBeenCalledTimes(1);
      const key = flowPrefillKeyOf(vi.mocked(navigateTo).mock.calls[0]![0].split('#')[1]!)!;
      expect(readFlowPrefill(key, 'u1')!.prefill).toMatchObject({
        owner: { scope: 'organization', orgId: 'org-1' },
        target: { type: 'devices', items: [{ id: uuid(1), name: 'Front desk' }, { id: uuid(2), name: 'host-2' }] },
        siteId: 'site-1',
        from: address,
      });
      expect(sent()).toEqual([]);
      expect(screen.queryByText('Collect logs')).toBeNull();
    } finally {
      useFeaturesStore.setState(features);
    }
  });

  it('stores nothing and opens no page when the drawer is closed while the organization is read (#15666)', async () => {
    const features = useFeaturesStore.getState();
    useFeaturesStore.setState({ features: { ...features.features, flows: true }, loaded: true, load: async () => {} });
    try {
      useOrgStore.setState({ currentOrgId: uuid(77) } as never);
      sessionStorage.clear();
      const { unmount } = render(drawer());
      await screen.findAllByText('host-1');
      fireEvent.click(await screen.findByTestId(`${LIST}-table-select-page`));
      fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
      const run = await screen.findByTestId(`${LIST}-bulk-action-run-script`);
      await waitFor(() => expect(run).not.toHaveAttribute('aria-disabled'));
      fireEvent.click(run);
      fireEvent.click(await screen.findByTestId(`${LIST}-matching-confirm-button`));
      const button = await screen.findByTestId('script-picker-schedule-script-1');
      const base = listFetch.getMockImplementation()!;
      let release!: (response: Response) => void;
      const held = new Promise<Response>((resolve) => { release = resolve; });
      let reads = 0;
      listFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (!url.startsWith('/devices/options?')) return base(url, init);
        reads += 1;
        return held;
      });
      fireEvent.click(button);
      // The device that no page showed is being read.
      await waitFor(() => expect(reads).toBe(1));
      unmount();
      await act(async () => {
        release(json({ data: [{ id: uuid(250), hostname: 'host-250', displayName: null, siteId: 'site-1' }] }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(navigateTo).not.toHaveBeenCalled();
      expect(Object.keys(sessionStorage).filter((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX))).toEqual([]);
    } finally {
      useFeaturesStore.setState(features);
    }
  });
});
