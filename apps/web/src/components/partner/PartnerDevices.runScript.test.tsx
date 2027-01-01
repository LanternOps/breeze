/** Run script on a list that shows every class: only the rows it applies to go on (#15666). The list, its bar and the dialogs are the real ones. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flowPrefillKeyOf, readFlowPrefill } from '@/lib/flowPrefill';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useOrgStore } from '@/stores/orgStore';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import PartnerDevices from './PartnerDevices';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: vi.fn(async () => 'soft'),
}));

const LIST = 'partner-devices-list';
const SCRIPT = { id: 'script-1', name: 'Collect logs', language: 'bash', category: 'General', osTypes: ['linux', 'windows', 'macos'], runAs: 'system' };
const AGENT = summary(1);
const NETWORK = summary(2, { class: 'network', hostname: 'printer-2', agentId: null, os: null });
const MANUAL = summary(3, { class: 'manual', hostname: 'ups-3', agentId: null, os: null });
const REMOVED = summary(4, { status: 'decommissioned' });
const features = useFeaturesStore.getState();
let server: ReturnType<typeof serveDeviceList>;

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.mocked(navigateTo).mockClear();
  vi.mocked(fetchWithAuth).mockReset();
  window.history.replaceState(null, '', '/partner#devices.class=all');
  useOrgStore.setState({ currentOrgId: null } as never);
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useFeaturesStore.setState({ features: { ...features.features, flows: true }, loaded: true, load: async () => {} });
  server = serveDeviceList(vi.mocked(fetchWithAuth), () => ({
    rows: [AGENT, NETWORK, MANUAL, REMOVED], total: 4, classCounts: { agent: 2, network: 1, manual: 1 },
  }), (url, body) => {
    if (url.startsWith('/scripts/script-1/execute')) {
      const { deviceIds } = body as { deviceIds: string[] };
      return json({ requestId: 'r1', status: 'queued', targets: deviceIds.map((id) => ({ requestedDeviceId: id, admission: 'admitted', executionId: `e-${id}` })) });
    }
    if (url.startsWith('/scripts')) return json({ data: [SCRIPT] });
    return undefined;
  });
});
afterEach(() => useFeaturesStore.setState(features));

async function pressRunScript(rows: Array<typeof AGENT>) {
  render(<PartnerDevices organizations={[]} />);
  await screen.findAllByText('printer-2');
  for (const row of rows) fireEvent.click(within(screen.getByTestId(`${LIST}-table`)).getByTestId(`${LIST}-table-select-${row.rowId}`));
  const run = await screen.findByTestId(`${LIST}-bulk-action-run-script`);
  const hint = run.getAttribute('title');
  fireEvent.click(run);
  return hint;
}
const sent = () => server.calls.filter((call) => call.url.includes('/execute')).map((call) => call.body);

describe('Run script on ticked rows of every class', () => {
  it('runs on the agent only, and the dialog names the number of the bar', async () => {
    expect(await pressRunScript([AGENT, NETWORK, MANUAL])).toContain('2 of 3 selected will be skipped');
    fireEvent.click(await screen.findByText('Collect logs'));
    expect(await screen.findByText(/Run Collect logs on 1 device\b/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-fleet-action'));
    await waitFor(() => expect(sent()).toEqual([expect.objectContaining({ deviceIds: [uuid(1)] })]));
  });

  it('schedules for the agent only', async () => {
    await pressRunScript([AGENT, NETWORK, MANUAL]);
    // One device: the title of the picker names it.
    expect(await screen.findByRole('dialog')).toHaveTextContent('host-1');
    const button = await screen.findByTestId('script-picker-schedule-script-1');
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    const key = flowPrefillKeyOf(vi.mocked(navigateTo).mock.calls[0]![0].split('#')[1]!)!;
    expect(readFlowPrefill(key, 'u1')!.prefill.target).toEqual({ type: 'devices', items: [{ id: uuid(1), name: 'host-1' }] });
    expect(sent()).toEqual([]);
  });

  it('still asks about a removed device, and counts no asset as one that remains', async () => {
    await pressRunScript([AGENT, NETWORK, MANUAL, REMOVED]);
    expect(await screen.findByText(/1 of 2 selected devices are removed.*Continue with the remaining 1 device\?/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-decommissioned-skip'));
    fireEvent.click(await screen.findByText('Collect logs'));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
    await waitFor(() => expect(sent()).toEqual([expect.objectContaining({ deviceIds: [uuid(1)] })]));
  });
});
