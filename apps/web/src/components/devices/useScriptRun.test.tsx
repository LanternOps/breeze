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
vi.mock('./ScriptPickerModal', () => ({
  default: ({ isOpen, onClose, onSelect }: { isOpen: boolean; onClose: () => void; onSelect: (...args: unknown[]) => void }) =>
    isOpen ? (
      <button type="button" onClick={() => { onSelect({ id: 's1', name: 'Cleanup' }, 'system', { days: 7 }); onClose(); }}>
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

function Host({ allowed = true, busy = false }: { allowed?: boolean; busy?: boolean }) {
  const run = useScriptRun({ scopeKey: 'a', canAct: () => allowed, busy, setBusy: () => {} });
  return <><button type="button" onClick={() => run.open(targets)}>Open</button>{run.dialogs}</>;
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
});
