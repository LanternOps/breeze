import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import HypervVMActions from './HypervVMActions';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('HypervVMActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    HTMLDialogElement.prototype.showModal = vi.fn(function showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    HTMLDialogElement.prototype.close = vi.fn(function close(this: HTMLDialogElement) {
      this.removeAttribute('open');
    });
    fetchMock.mockResolvedValue(makeJsonResponse({ ok: true }));
  });

  it('posts the state payload expected by the Hyper-V power API', async () => {
    render(
      <HypervVMActions
        vmName="Recovered VM"
        vmId="vm-row-1"
        deviceId="device-1"
        currentState="Running"
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Force Stop/i }));
    expect(screen.getByTestId('hyperv-action-dialog')).toHaveTextContent('Unsaved data on it can be lost');
    fireEvent.click(screen.getByTestId('hyperv-action-confirm'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/backup/hyperv/vm-state/device-1/vm-row-1',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ state: 'force_stop' }),
      })
    ));
  });

  it('posts checkpointName for checkpoint actions', async () => {
    render(
      <HypervVMActions
        vmName="Recovered VM"
        vmId="vm-row-1"
        deviceId="device-1"
        currentState="Running"
      />
    );

    fireEvent.change(screen.getByLabelText(/Checkpoint name/i), { target: { value: 'PrePatch' } });
    fireEvent.click(screen.getByRole('button', { name: /^Create$/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/backup/hyperv/checkpoints/device-1/vm-row-1',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ action: 'create', checkpointName: 'PrePatch' }),
      })
    ));
  });

  describe('applying a checkpoint asks first (F7)', () => {
    const at = (name: string, createdAt: string, children: never[] | object[] = []) => ({ id: `${name}-${createdAt}`, name, createdAt, children } as never);
    const open = (checkpoints: never[]) => {
      render(<HypervVMActions vmName="Accounting" vmId="vm-1" deviceId="device-1" currentState="Running" checkpoints={checkpoints} />);
      fireEvent.change(screen.getByLabelText(/Checkpoint name/i), { target: { value: 'PrePatch' } });
      fireEvent.click(screen.getByRole('button', { name: /^Apply$/i }));
      return screen.getByTestId('hyperv-action-dialog');
    };

    it('names the machine, the checkpoint and its time, and sends it only then', async () => {
      const dialog = open([at('Base', '2026-01-01T00:00:00Z', [at('PrePatch', '2026-03-14T12:00:00Z')])]);
      expect(dialog).toHaveTextContent('Accounting');
      expect(dialog).toHaveTextContent('"PrePatch"');
      expect(dialog).toHaveTextContent(/2026/);
      expect(dialog).toHaveTextContent('Everything that changed on it since then is lost');
      expect(fetchMock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('hyperv-action-confirm'));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
        '/backup/hyperv/checkpoints/device-1/vm-1',
        expect.objectContaining({ body: JSON.stringify({ action: 'apply', checkpointName: 'PrePatch' }) }),
      ));
    });

    it.each([
      ['no', [] as never[]],
      ['more than one', [at('PrePatch', '2026-03-14T12:00:00Z'), at('PrePatch', '2026-03-15T12:00:00Z')]],
    ])('says that the time is not known when %s checkpoint has the name', (_name, checkpoints) => {
      const dialog = open(checkpoints);
      expect(dialog).toHaveTextContent('The time of this checkpoint is not known');
      expect(dialog).not.toHaveTextContent(/2026/);
    });
  });

  it('keeps the actions disabled until the state was read again (F6)', async () => {
    let done!: () => void;
    render(
      <HypervVMActions vmName="A" vmId="vm-1" deviceId="device-1" currentState="Off" onStateChange={() => new Promise<void>((resolve) => { done = resolve; })} />
    );
    fireEvent.click(screen.getByRole('button', { name: /Start/i }));
    await waitFor(() => expect(done).toBeTypeOf('function'));
    expect(screen.getByRole('button', { name: /Start/i })).toBeDisabled();
    done();
    await waitFor(() => expect(screen.getByRole('button', { name: /Start/i })).toBeEnabled());
  });
});
