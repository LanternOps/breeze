/** **Schedule…** of the run dialog on one device (#15666): the record page, a ticket, an incident. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { FLOW_PREFILL_STORAGE_PREFIX, flowPrefillKeyOf, readFlowPrefill } from '@/lib/flowPrefill';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useOrgStore } from '@/stores/orgStore';
import type { Device } from './deviceTypes';
import { useDeviceRecordActions } from './useDeviceRecordActions';

vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo: vi.fn(),
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
const fetchMock = vi.mocked(fetchWithAuth);
const navigateMock = vi.mocked(navigateTo);

const device = {
  id: 'd1', hostname: 'edge-01', displayName: 'Edge 01', os: 'windows', status: 'online',
  orgId: 'org-b', orgName: 'Device Org', siteId: 'site-1', siteName: 'HQ',
} as unknown as Device;
const SCRIPT = { id: 's1', name: 'Cleanup', language: 'powershell', category: 'General', osTypes: ['windows'], runAs: 'system', orgId: 'org-b' };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let readOwner: () => Promise<void>;
const urls = (part: string) => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes(part));
const slots = () => Object.keys(sessionStorage).filter((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX));
const stored = () => readFlowPrefill(flowPrefillKeyOf(navigateMock.mock.calls[0]![0].split('#')[1]!)!, 'user-1')!.prefill;

let actions: ReturnType<typeof useDeviceRecordActions>;
function Host({ shown = device }: { shown?: Device }) {
  actions = useDeviceRecordActions({ deviceId: shown.id, device: shown, reload: vi.fn(), onRemoved: vi.fn() });
  return <>{actions.dialogs}</>;
}
const openPicker = (shown = device) => act(async () => { await actions.handleAction('run-script', shown); });
async function pressSchedule() {
  const button = await screen.findByTestId('script-picker-schedule-s1');
  await act(async () => { fireEvent.click(button); });
}
const grant = (...names: string[]) => useAuthStore.setState({
  user: { id: 'user-1', permissions: names.map((name) => ({ resource: name.split(':')[0], action: name.split(':')[1] })) },
} as never);

beforeEach(() => {
  sessionStorage.clear();
  readOwner = async () => {};
  fetchMock.mockReset().mockImplementation(async (url: string) => {
    if (url.includes('/execute')) return json({ targets: [{ requestedDeviceId: 'd1', admission: 'admitted', executionId: 'e1' }] }, 201);
    if (url.startsWith('/scripts')) return json({ data: [SCRIPT] });
    await readOwner();
    return url.startsWith('/devices/options?')
      ? json({ data: [{ id: 'd1', hostname: 'edge-01', displayName: 'Edge 01', siteId: 'site-1' }] })
      : json({ id: 'd1', orgId: 'org-b', siteId: 'site-1' });
  });
  navigateMock.mockReset().mockResolvedValue('soft');
  window.history.replaceState(null, '', '/devices/d1#scripts');
  useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false } as never);
  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: true }, loaded: true, load: async () => {} }));
  grant('scripts:execute', 'automations:read', 'automations:write');
});
afterEach(() => vi.restoreAllMocks());

describe('useDeviceRecordActions: Schedule…', () => {
  it.each([['another organization', 'org-a'], ['All organizations', null]])(
    'the device record hands over its organization, not the header\'s (%s)', async (_what, header) => {
      useOrgStore.setState({ currentOrgId: header, allOrgs: header === null } as never);
      render(<Host />);
      await openPicker();
      await pressSchedule();
      expect(stored()).toMatchObject({
        owner: { scope: 'organization', orgId: 'org-b' },
        script: { id: 's1', name: 'Cleanup' },
        target: { type: 'devices', items: [{ id: 'd1', name: 'Edge 01' }] },
        siteId: 'site-1',
        flowName: 'Cleanup on Edge 01',
      });
      expect(urls('/devices/')).toEqual([]);
      expect(urls('/execute')).toEqual([]);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

  it('an address with the open tab goes into from', async () => {
    render(<Host />);
    await openPicker();
    await pressSchedule();
    expect(stored().from).toBe('/devices/d1#scripts');
  });

  it('a click on the row runs as before, and stores nothing', async () => {
    render(<Host />);
    await openPicker();
    fireEvent.click(await screen.findByTestId('script-picker-row-s1'));
    await waitFor(() => expect(urls('/execute')).toEqual(['/scripts/s1/execute']));
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('without the right to change automations: disabled, with the reason', async () => {
    grant('scripts:execute', 'automations:read');
    render(<Host />);
    await openPicker();
    expect(await screen.findByTestId('script-picker-schedule-s1')).toBeDisabled();
    expect(screen.getByText('Scheduling needs the permission to change automations.')).toBeInTheDocument();
  });

  it('a device without a known organization: it is read on the press, never the header\'s', async () => {
    const unknown = { ...device, orgId: '', siteId: '' } as Device;
    render(<Host shown={unknown} />);
    await openPicker(unknown);
    await pressSchedule();
    await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
    expect(stored()).toMatchObject({ owner: { scope: 'organization', orgId: 'org-b' }, siteId: 'site-1' });
  });

  it.each<[string, (rerender: (ui: React.ReactElement) => void) => void]>([
    ['the page shows another device', (rerender) => rerender(<Host shown={{ ...device, id: 'd2' } as Device} />)],
    ['the dialog is closed', () => fireEvent.click(screen.getByText('Cancel'))],
  ])('%s while it reads: nothing opens, and other actions stayed usable', async (_what, change) => {
    let answerRead!: () => void;
    const gate = new Promise<void>((resolve) => { answerRead = resolve; });
    readOwner = () => gate;
    const unknown = { ...device, orgId: '' } as Device;
    const { rerender } = render(<Host shown={unknown} />);
    await openPicker(unknown);
    await pressSchedule();
    // The one-action-at-a-time flag is free: this opens its dialog instead of a refusal.
    expect(await actions.handleAction('edit-details', unknown)).toBeUndefined();
    change(rerender);
    await act(async () => {
      answerRead();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('closed and opened again on the same device: the earlier press does not count for the new dialog', async () => {
    let answerRead!: () => void;
    const gate = new Promise<void>((resolve) => { answerRead = resolve; });
    readOwner = () => gate;
    const unknown = { ...device, orgId: '' } as Device;
    render(<Host shown={unknown} />);
    await openPicker(unknown);
    await pressSchedule();
    fireEvent.click(screen.getByText('Cancel'));
    await openPicker(unknown);
    await screen.findByTestId('script-picker-schedule-s1');
    await act(async () => {
      answerRead();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('a failed read keeps the dialog open and says so', async () => {
    readOwner = async () => { throw new TypeError('Failed to fetch'); };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unknown = { ...device, orgId: '' } as Device;
    render(<Host shown={unknown} />);
    await openPicker(unknown);
    await pressSchedule();
    expect(await screen.findByText('The organization of the devices could not be read. Try again.')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(slots()).toEqual([]);
  });

  it('unsaved work on the page and the person stays: the dialog stays, and no choice is kept', async () => {
    navigateMock.mockResolvedValue('stayed');
    render(<Host />);
    await openPicker();
    await pressSchedule();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(slots()).toEqual([]);
  });
});
