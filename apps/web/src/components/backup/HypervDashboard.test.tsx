import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import HypervDashboard from './HypervDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { clearUnansweredActions } from '../../lib/unansweredActions';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('./HypervVMActions', () => ({
  default: ({ vmId, deviceId, onAction }: { vmId: string; deviceId: string; onAction: (request: object) => Promise<void> }) => (
    <button type="button" onClick={() => void onAction({ vmId, deviceId, vmName: 'VM', key: 'start' })}>Hyper-V VM Actions</button>
  ),
  readCheckpointTime: () => null,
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

describe('HypervDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearUnansweredActions();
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

    expect(await screen.findByText('SQL-VM')).toBeTruthy();
    expect(screen.getByText('4')).toBeTruthy();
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
      fireEvent.click(await screen.findByRole('button', { name: /Manage/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Hyper-V VM Actions' }));
    };
    const shownState = () => screen.getByTestId('hyperv-state-time').closest('td')!;

    it('says from when the state is', async () => {
      render(<HypervDashboard orgId="org-1" />);
      expect(await screen.findByTestId('hyperv-state-time')).toHaveTextContent(/As of .*2026/);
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
      fireEvent.click(await screen.findByRole('button', { name: /Manage/ }));
      const actions = screen.getByRole('button', { name: 'Hyper-V VM Actions' });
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
      const manage = await screen.findAllByRole('button', { name: /Manage/ });
      fireEvent.click(manage[0]!);
      fireEvent.click(screen.getByRole('button', { name: 'Hyper-V VM Actions' }));
      await screen.findByTestId('hyperv-state-not-refreshed');
      fireEvent.click(manage[1]!);
      fireEvent.click(screen.getByRole('button', { name: 'Hyper-V VM Actions' }));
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
