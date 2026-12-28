import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/Toast')>()),
  showToast: (toast: unknown) => showToast(toast),
}));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo,
}));
vi.mock('./ScriptPickerModal', () => ({
  default: ({ isOpen, onClose, onSelect, deviceHostname, deviceCount }: { isOpen: boolean; onClose: () => void; onSelect: (...args: unknown[]) => void; deviceHostname?: string; deviceCount?: number }) =>
    isOpen ? (
      <button data-hostname={deviceHostname} data-count={deviceCount} type="button" onClick={() => { onSelect({ id: 's1', name: 'Cleanup' }, 'system', { days: 7 }); onClose(); }}>
        Choose Cleanup
      </button>
    ) : null,
}));

import { useScriptRun, type ScriptTarget } from './useScriptRun';

const targets: ScriptTarget[] = ['d1', 'd2'].map((id) => ({ id, hostname: id, os: 'linux', orgId: 'org-1' }));
const allow = (...permissions: Array<[string, string]>) =>
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: permissions.map(([resource, action]) => ({ resource, action })) },
  } as never);

function Host({ allowed = true, busy = false, devices = targets }: { allowed?: boolean; busy?: boolean; devices?: ScriptTarget[] }) {
  const run = useScriptRun({ scopeKey: 'a', canAct: () => allowed, busy, setBusy: () => {} });
  return <><button type="button" onClick={() => run.open(devices)}>Open</button>{run.dialogs}</>;
}
async function ask() {
  fireEvent.click(screen.getByText('Open'));
  fireEvent.click(screen.getByText('Choose Cleanup'));
  return screen.findByTestId('confirm-fleet-action');
}

beforeEach(() => {
  showToast.mockReset();
  allow(['scripts', 'execute']);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({
    targets: targets.map(({ id }) => ({ requestedDeviceId: id, admission: 'admitted', executionId: `e-${id}` })),
  }), { status: 201 }));
});

describe('useScriptRun', () => {
  it('hands the picker the name of one device, and the number of several without words of its own', () => {
    const { unmount } = render(<Host devices={[targets[0]!]} />);
    fireEvent.click(screen.getByText('Open'));
    expect(screen.getByText('Choose Cleanup')).toHaveAttribute('data-hostname', 'd1');
    unmount();
    render(<Host />);
    fireEvent.click(screen.getByText('Open'));
    expect(screen.getByText('Choose Cleanup')).toHaveAttribute('data-count', '2');
    expect(screen.getByText('Choose Cleanup')).not.toHaveAttribute('data-hostname');
  });

  it('sends the parameters of the script for several devices', async () => {
    render(<Host />);
    fireEvent.click(await ask());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/scripts/s1/execute');
    expect(JSON.parse(String(init.body))).toEqual({ deviceIds: ['d1', 'd2'], runAs: 'system', parameters: { days: 7 } });
  });

  it.each([
    ['the page no longer has the devices', { allowed: false }],
    ['another action of the page runs', { busy: true }],
  ])('sends nothing when %s by the time of the answer', async (_what, now) => {
    const { rerender } = render(<Host />);
    await ask();
    rerender(<Host {...now} />);
    fireEvent.click(screen.getByTestId('confirm-fleet-action'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('closes without sending when the person may no longer run scripts', async () => {
    const { rerender } = render(<Host />);
    await ask();
    allow(['devices', 'read']);
    rerender(<Host />);
    await waitFor(() => expect(screen.queryByTestId('confirm-fleet-action')).toBeNull());
    allow(['scripts', 'execute']);
    rerender(<Host />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('confirm-fleet-action')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says so, and opens nothing later, when it is started without the permission', async () => {
    allow(['devices', 'read']);
    const { rerender } = render(<Host />);
    fireEvent.click(screen.getByText('Open'));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    allow(['scripts', 'execute']);
    rerender(<Host />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText('Choose Cleanup')).toBeNull();
  });

  it('says how many of the devices are offline and run it later, before it is sent', async () => {
    render(<Host devices={[{ ...targets[0]!, status: 'online' }, { ...targets[1]!, status: 'offline' }]} />);
    await ask();
    expect(screen.getByTestId('confirm-script-offline')).toHaveTextContent('1 device is offline and runs it only if it is back online in time; after that the run expires.');
  });

  it('says "at least" when it does not know the state of every device, and nothing when none is offline', async () => {
    const { unmount } = render(<Host devices={[{ ...targets[0]!, status: 'offline' }, targets[1]!]} />);
    await ask();
    expect(screen.getByTestId('confirm-script-offline')).toHaveTextContent('At least 1 device is offline.');
    unmount();
    render(<Host devices={targets.map((d) => ({ ...d, status: 'online' as const }))} />);
    await ask();
    expect(screen.queryByTestId('confirm-script-offline')).toBeNull();
  });

  it('says how many runs wait for their device, and opens the runs of that script', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({
      targets: targets.map(({ id }, i) => ({
        requestedDeviceId: id, admission: 'admitted', executionId: `e-${id}`, ...(i === 1 ? { delivery: 'queued_offline' } : {}),
      })),
    }), { status: 201 }));
    render(<Host />);
    fireEvent.click(await ask());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const toast = showToast.mock.calls.at(-1)![0] as { message: string; action: { label: string; onClick: () => void } };
    expect(toast.message).toContain('1 device is offline and runs it only if it is back online in time; after that the run expires.');
    toast.action.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/scripts/s1/executions');
  });

  it('says that a send could not be confirmed, for one device and for several (#14831)', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({
      targets: targets.map(({ id }, i) => ({
        requestedDeviceId: id, admission: 'admitted', executionId: `e-${id}`, delivery: i === 0 ? 'indeterminate' : 'delivered',
      })),
    }), { status: 201 }));
    const { unmount } = render(<Host />);
    fireEvent.click(await ask());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(showToast.mock.calls.at(-1)![0]).toMatchObject({
      type: 'warning', message: expect.stringContaining('For 1 device it is not known whether the script arrived'),
    });
    unmount();
    showToast.mockClear();
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({
      targets: [{ requestedDeviceId: targets[0]!.id, admission: 'admitted', executionId: 'e', delivery: 'indeterminate' }],
    }), { status: 201 }));
    render(<Host devices={[targets[0]!]} />);
    fireEvent.click(await ask());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(showToast.mock.calls.at(-1)![0]).toMatchObject({
      type: 'warning', message: expect.stringContaining('It is not known whether it runs there'),
    });
  });
});
