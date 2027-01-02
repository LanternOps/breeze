import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import HypervDashboard from './HypervDashboard';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { clearUnansweredActions } from '../../lib/unansweredActions';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

vi.mock('./HypervVMActions', () => ({
  default: ({ vmId, deviceId, onAction }: { vmId: string; deviceId: string; onAction: (request: object) => Promise<void> }) => (
    <button type="button" onClick={() => void onAction({ vmId, deviceId, vmName: 'VM', key: 'start' })}>Hyper-V VM Actions</button>
  ),
  useVmActionLabel: () => (key: string) => key,
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const mockVms = [
  {
    id: 'vm-row-1',
    deviceId: 'host-1',
    vmId: 'vm-1',
    vmName: 'SQL-VM',
    state: 'Running',
    generation: 2,
    memoryMb: 8192,
    processorCount: 4,
    vhdPaths: ['C:/VMs/SQL-VM.vhdx'],
    rctEnabled: true,
    hasPassthroughDisks: false,
    checkpoints: [],
  },
];

/** The list as a table; the phone's cards say the same once more. */
const table = async () => within(await screen.findByRole('table'));
const manage = async (n = 0) => {
  fireEvent.click((await table()).getAllByRole('button', { name: 'Manage' })[n]!);
  return screen.findByRole('button', { name: 'Hyper-V VM Actions' });
};

describe('HypervDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
    clearUnansweredActions();
    window.location.hash = '#hyperv';
    window.localStorage.clear();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/hyperv/vms') {
        return makeJsonResponse({ vms: mockVms, total: 1 });
      }
      if (url === '/backup/hyperv/discovery-targets') {
        return makeJsonResponse({
          data: [{ id: 'host-1', displayName: 'hyperv-01', osType: 'windows', status: 'online', eligible: true }],
        });
      }
      return makeJsonResponse({}, false, 404);
    });
  });

  it('renders loading state', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));

    render(<HypervDashboard orgId="org-1" />);

    expect(screen.getByText('Loading Hyper-V VMs...')).toBeTruthy();
  });

  it('renders empty state when no VMs exist', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/hyperv/vms') {
        return makeJsonResponse({ vms: [], total: 0 });
      }
      if (url === '/backup/hyperv/discovery-targets') {
        return makeJsonResponse({
          data: [{ id: 'host-1', displayName: 'hyperv-01', osType: 'windows', status: 'online', eligible: true }],
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<HypervDashboard orgId="org-1" />);

    await screen.findByText('No Hyper-V VMs found');
    expect(screen.getByText(/Run discovery on hyperv-01 to detect virtual machines/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Run discovery/i })).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('names the list of hosts on the empty page (#14905)', async () => {
    fetchMock.mockImplementation(async (input) => (String(input) === '/backup/hyperv/vms'
      ? makeJsonResponse({ vms: [], total: 0 })
      : makeJsonResponse({ data: [1, 2].map((n) => ({ id: `host-${n}`, displayName: `Host ${n}`, osType: 'windows', status: 'online', eligible: true })) })));
    render(<HypervDashboard orgId="org-1" />);
    await screen.findByText('No Hyper-V VMs found');
    expect(screen.getByRole('combobox', { name: 'Hyper-V host to discover' })).toBeTruthy();
  });

  // The list of hosts was called "Discover the Hyper-V host": an instruction, like the button beside it.
  it.each([
    ['en', 'to discover'], ['de-DE', 'für die Ermittlung'], ['es-419', 'que descubrir'], ['fr-CA', 'à analyser'],
    ['fr-FR', 'à analyser'], ['it-IT', 'da rilevare'], ['pt-BR', 'para descoberta'], ['tr-TR', 'Keşfedilecek'],
  ])('%s: the list of hosts has a name worded like the list of SQL Server devices', async (locale, words) => {
    const { default: texts } = await import(`../../locales/${locale}/backup.json`);
    expect(texts.mssqlDashboard.deviceToDiscover).toContain(words);
    expect(texts.hypervDashboard.discoverHyperVHost).toContain(words);
  });

  it('explains when no protected Hyper-V discovery targets exist', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/hyperv/vms') {
        return makeJsonResponse({ vms: [], total: 0 });
      }
      if (url === '/backup/hyperv/discovery-targets') {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<HypervDashboard orgId="org-1" />);

    await screen.findByText('No Hyper-V discovery targets available');
    expect(screen.getByText(/Assign a Hyper-V backup policy to a Windows host/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Run discovery/i })).toBeNull();
  });

  it('renders alpha banner', async () => {
    render(<HypervDashboard orgId="org-1" />);

    await screen.findByText('Hyper-V Backup');
    expect(screen.getByText(/Hyper-V VM backup and restore is in early access/i)).toBeTruthy();
    expect(screen.getByTestId('maturity-badge-backup_hyperv').dataset.variant).toBe('banner');
  });

  it('renders VMs from the API vms payload shape used by the backend route', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ vms: mockVms, total: 1 }));

    render(<HypervDashboard orgId="org-1" />);

    expect((await table()).getByText('SQL-VM')).toBeTruthy();
    expect((await table()).getByText('4')).toBeTruthy();
  });

  describe('the list', () => {
    const vm = (id: string, state: string, deviceId: string) => ({ ...mockVms[0], id, vmId: id, vmName: id, state, deviceId });
    beforeEach(() => {
      fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input) === '/backup/hyperv/vms'
        ? { vms: [vm('Web', 'Running', 'host-1'), vm('Mail', 'Starting', 'host-2'), vm('Files', 'Stopping', 'host-1'), vm('Old', 'Unknown(32774)', 'gone-0001-x')] }
        : { data: [{ id: 'host-1', displayName: 'hyperv-01', eligible: true }, { id: 'host-2', displayName: 'hyperv-02', eligible: true }] }));
    });
    const names = () => [...document.querySelectorAll('[data-testid="hyperv-vms"] tbody tr')].map((row) => row.querySelector('.font-medium')?.textContent);
    const filters = (field: string, value: string) =>
      `filters=${encodeListFilter({ operator: 'AND', conditions: [{ field, operator: 'equals', value }] })}`;

    it('names the host of each machine as a link to it, also one that is no backup host any more (F29)', async () => {
      render(<HypervDashboard orgId="org-1" />);
      const list = await table();
      expect(list.getByRole('link', { name: 'hyperv-02' })).toHaveAttribute('href', '/devices/host-2');
      expect(list.getAllByRole('link', { name: 'hyperv-01' })).toHaveLength(2);
      expect(list.getByRole('link', { name: 'Device gone-000' })).toHaveAttribute('href', '/devices/gone-0001-x');
    });

    it.each([['Starting', ['Mail']], ['Stopping', ['Files']], ['Unknown', ['Old']]])('can be filtered by the state %s (F49)', async (state, shown) => {
      window.location.hash = `#hyperv&${filters('state', state)}`;
      render(<HypervDashboard orgId="org-1" />);
      await waitFor(() => expect(names()).toEqual(shown));
    });

    it('takes its host filter, search and open machine from the address (SF7)', async () => {
      window.location.hash = `#hyperv&${filters('host', 'host-1')}&q=file&vm=Files`;
      render(<HypervDashboard orgId="org-1" />);
      await waitFor(() => expect(names()).toEqual(['Files']));
      expect(screen.getByTestId('hyperv-vm-details')).toHaveTextContent('Files');
      fireEvent.click(within(screen.getByTestId('hyperv-vm-details')).getByRole('button', { name: /close/i }));
      expect(screen.queryByTestId('hyperv-vm-details')).toBeNull();
      expect(window.location.hash).toMatch(/^#hyperv&/);
      expect(window.location.hash).not.toContain('vm=');
      expect(window.location.hash).toContain('q=file');
    });
  });

  it('subtitle does not mention instant boot while it is not previewed', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    render(<HypervDashboard orgId="org-1" />);

    await screen.findByText('Hyper-V Backup');
    expect(screen.getByText('Manage VMs, checkpoints, and restore-as-VM operations.')).toBeTruthy();
    expect(screen.queryByText(/instant boot/i)).toBeNull();
  });

  it('subtitle mentions instant boot while it is previewed', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['backup_instant_boot'] });
    render(<HypervDashboard orgId="org-1" />);

    await screen.findByText('Hyper-V Backup');
    expect(screen.getByText('Manage VMs, checkpoints, restore-as-VM, and instant boot operations.')).toBeTruthy();
  });

  describe('state after an action (F6)', () => {
    let state: string;
    let discovery: () => Response;
    beforeEach(() => {
      state = 'Running';
      discovery = () => {
        state = 'Off';
        return makeJsonResponse({ vms: [{}], total: 1, discovery: { outcome: 'stored', found: 1 } });
      };
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) === '/backup/hyperv/vms') {
          return makeJsonResponse({ vms: [{ ...mockVms[0], state, lastDiscoveredAt: state === 'Off' ? '2026-04-02T10:00:00Z' : '2026-04-01T10:00:00Z' }] });
        }
        if (String(input) === '/backup/hyperv/discover/host-1') return discovery();
        if (String(input).includes('/vm-state/')) return makeJsonResponse({ data: null });
        return base(input, init);
      });
    });
    const act = async () => {
      render(<HypervDashboard orgId="org-1" />);
      fireEvent.click(await manage());
    };
    const shownState = () => within(screen.getByRole('table')).getByTestId('hyperv-state-time').closest('td')!;

    it('says from when the state is', async () => {
      render(<HypervDashboard orgId="org-1" />);
      expect((await table()).getByTestId('hyperv-state-time')).toHaveTextContent(/As of .*2026/);
      expect(screen.getByText(/They are not live/)).toBeTruthy();
    });

    it('asks the host again and shows the new state, with the row still open', async () => {
      await act();
      await waitFor(() => expect(shownState()).toHaveTextContent('Off'));
      expect(fetchMock).toHaveBeenCalledWith('/backup/hyperv/discover/host-1', expect.objectContaining({ method: 'POST' }));
      expect(screen.getByRole('button', { name: 'Hyper-V VM Actions' })).toBeTruthy();
      expect(screen.queryByTestId('hyperv-state-not-refreshed')).toBeNull();
    });

    it.each([
      ['the host cannot be asked', () => makeJsonResponse({ error: 'Device is offline' }, false, 500)],
      ['its answer cannot be read', () => makeJsonResponse({ data: 'x', discovery: { outcome: 'unreadable' } })],
    ])('says that the state is still the old one when %s', async (_name, answer) => {
      discovery = answer;
      await act();
      expect(await screen.findByTestId('hyperv-state-not-refreshed')).toHaveTextContent('still shows the state');
      // The opened machine covers the page: its state, and that it may be old, stand beside its buttons too.
      const opened = within(screen.getByTestId('hyperv-vm-details'));
      expect(opened.getByTestId('hyperv-state-time')).toHaveTextContent(/As of .*2026/);
      expect(opened.getByRole('alert')).toHaveTextContent('still shows the state');
      expect(shownState()).toHaveTextContent('Running');
    });

    it('keeps the open row through a discovery', async () => {
      const base = fetchMock.getMockImplementation()!;
      // A real answer takes a moment; without it the spinner would never be drawn.
      fetchMock.mockImplementation(async (input, init) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return base(input, init);
      });
      render(<HypervDashboard orgId="org-1" />);
      const actions = await manage();
      fireEvent.click(screen.getByRole('button', { name: /Discover VMs/ }));
      await screen.findByText('Hyper-V discovery completed.');
      // The same element: an unmount would close an open question.
      expect(screen.getByRole('button', { name: 'Hyper-V VM Actions' })).toBe(actions);
    });

    it('keeps saying that one host is stale after an action on another', async () => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) === '/backup/hyperv/vms') {
          return makeJsonResponse({ vms: [{ ...mockVms[0], id: 'a', deviceId: 'host-1' }, { ...mockVms[0], id: 'b', deviceId: 'host-2' }] });
        }
        if (String(input) === '/backup/hyperv/discover/host-1') return makeJsonResponse({ error: 'offline' }, false, 500);
        if (String(input) === '/backup/hyperv/discover/host-2') return discovery();
        return base(input, init);
      });
      render(<HypervDashboard orgId="org-1" />);
      fireEvent.click(await manage());
      await screen.findByTestId('hyperv-state-not-refreshed');
      fireEvent.click(within(screen.getByTestId('hyperv-vm-details')).getByRole('button', { name: /close/i }));
      fireEvent.click(await manage(1));
      await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/backup/hyperv/vms')).toHaveLength(3));
      expect(screen.getByTestId('hyperv-state-not-refreshed')).toBeTruthy();
    });

    it('does not call a discovery completed when its answer could not be read', async () => {
      discovery = () => makeJsonResponse({ vms: [], total: 0, discovery: { outcome: 'unreadable' } });
      render(<HypervDashboard orgId="org-1" />);
      fireEvent.click(await screen.findByRole('button', { name: /Discover VMs/ }));
      expect(await screen.findByText(/could not be read. The table was not updated/)).toBeTruthy();
      expect(screen.queryByText('Hyper-V discovery completed.')).toBeNull();
    });
  });
});
