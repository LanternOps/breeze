import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import HypervVMActions from './HypervVMActions';
import { useHypervHosts } from './useHypervHosts';
import { fetchWithAuth } from '../../stores/auth';
import { clearUnansweredActions } from '../../lib/unansweredActions';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

/** The panel with the page's own way to send an action. */
function Panel(props: Pick<ComponentProps<typeof HypervVMActions>, 'vmName' | 'vmId' | 'deviceId' | 'currentState' | 'checkpoints'>) {
  const { sendAction, pending, unknown } = useHypervHosts('org-1');
  return <HypervVMActions {...props} hostName="hv-1" pendingAction={pending[props.vmId] ?? null} unknownActions={unknown} onAction={sendAction} />;
}

describe('HypervVMActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearUnansweredActions();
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
      <Panel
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
      <Panel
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
      render(<Panel vmName="Accounting" vmId="vm-1" deviceId="device-1" currentState="Running" checkpoints={checkpoints} />);
      const list = screen.queryByLabelText('Checkpoint') as HTMLSelectElement | null;
      if (list) {
        fireEvent.change(list, { target: { value: [...list.options].find(({ value }) => value.toLowerCase() === 'prepatch')!.value } });
      } else {
        fireEvent.change(screen.getByLabelText(/Checkpoint name/i), { target: { value: 'PrePatch' } });
      }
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

    // Windows PowerShell 5.1 writes a date like this, and the API stores it as it comes.
    it('reads the time as the host writes it, and finds the name in any case', () => {
      const dialog = open([at('prepatch', '/Date(1773489600000)/')]);
      expect(dialog).toHaveTextContent('Everything that changed on it since then is lost');
      expect(dialog).toHaveTextContent(/2026/);
      expect(dialog).not.toHaveTextContent('/Date(');
    });

    it.each([
      ['an unreadable time on the', [at('PrePatch', 'soon')]],
      ['no', [] as never[]],
    ])('says that the time is not known when %s checkpoint has the name', (_name, checkpoints) => {
      const dialog = open(checkpoints);
      expect(dialog).toHaveTextContent('The time of this checkpoint is not known');
      expect(dialog).not.toHaveTextContent(/2026/);
    });
  });

  describe('choosing a checkpoint from the list (S-short 14)', () => {
    const at = (name: string, createdAt: string | null = '2026-03-14T12:00:00Z', children: object[] = []) => ({ id: `${name}-${createdAt}`, name, createdAt, children });
    const panel = (checkpoints?: object[]) => <Panel vmName="Accounting" vmId="vm-1" deviceId="device-1" currentState="Running" checkpoints={checkpoints as never} />;
    const list = () => screen.queryByLabelText('Checkpoint') as HTMLSelectElement | null;
    const typed = () => screen.getByLabelText('Checkpoint name') as HTMLInputElement;
    const button = (name: string) => screen.getByRole('button', { name });
    const choose = (value: string) => fireEvent.change(list()!, { target: { value } });
    const sent = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/checkpoints/')).map(([, init]) => JSON.parse(String(init!.body)));

    it('offers every checkpoint of the machine with its time, and chooses none by itself', () => {
      render(panel([at('Base', '2026-01-01T12:00:00Z', [at('PrePatch', '/Date(1773489600000)/')]), at('Undated', null)]));
      expect(list()).toHaveValue('');
      const texts = [...list()!.options].map((option) => option.textContent);
      expect(texts[0]).toBe('Choose a checkpoint');
      expect(texts[1]).toMatch(/^Base — .*2026/);
      expect(texts[2]).toMatch(/^PrePatch — .*2026/);
      expect(texts[3]).toBe('Undated');
      expect(button('Apply')).toBeDisabled();
      expect(button('Delete')).toBeDisabled();
      expect(button('Create')).toBeEnabled();
    });

    it('deletes the chosen checkpoint, not what is typed for a new one, and keeps the typed name', async () => {
      render(panel([at('Base'), at('PrePatch')]));
      fireEvent.change(typed(), { target: { value: 'Before update' } });
      choose('Base');
      fireEvent.click(button('Delete'));
      expect(screen.getByTestId('hyperv-action-dialog')).toHaveTextContent('"Base"');
      fireEvent.click(screen.getByTestId('hyperv-action-confirm'));
      await waitFor(() => expect(sent()).toEqual([{ action: 'delete', checkpointName: 'Base' }]));
      await waitFor(() => expect(list()).toHaveValue(''));
      expect(typed()).toHaveValue('Before update');
    });

    it('creates with the typed name and keeps the choice', async () => {
      render(panel([at('Base')]));
      choose('Base');
      fireEvent.change(typed(), { target: { value: 'Before update' } });
      fireEvent.click(button('Create'));
      await waitFor(() => expect(sent()).toEqual([{ action: 'create', checkpointName: 'Before update' }]));
      await waitFor(() => expect(typed()).toHaveValue(''));
      expect(list()).toHaveValue('Base');
    });

    it('offers one line for checkpoints that share a name in any case, and no action on them: the host refuses it', () => {
      const { rerender } = render(panel([at('Nightly'), at('Base')]));
      choose('Nightly');
      expect(button('Delete')).toBeEnabled();
      rerender(panel([at('Nightly'), at('Base'), at('nightly', '2026-01-02T12:00:00Z')]));
      const line = screen.getByRole('option', { name: 'Nightly — 2 checkpoints with this name, which the host cannot tell apart' });
      expect(line).toBeDisabled();
      expect(list()!.options).toHaveLength(3);
      expect(list()).toHaveValue('');
      expect(button('Apply')).toBeDisabled();
      expect(button('Delete')).toBeDisabled();
    });

    it('keeps names apart that the host keeps apart: one with a space at its end', async () => {
      render(panel([at('Base'), at('Base ')]));
      choose('Base ');
      fireEvent.click(button('Delete'));
      fireEvent.click(screen.getByTestId('hyperv-action-confirm'));
      await waitFor(() => expect(sent()).toEqual([{ action: 'delete', checkpointName: 'Base ' }]));
    });

    it('forgets a choice that a new discovery no longer lists', () => {
      const { rerender } = render(panel([at('Base'), at('PrePatch')]));
      choose('Base');
      expect(button('Apply')).toBeEnabled();
      rerender(panel([at('PrePatch')]));
      expect(list()).toHaveValue('');
      expect(button('Apply')).toBeDisabled();
      rerender(panel([at('Base'), at('PrePatch')]));
      expect(list()).toHaveValue('');
    });

    it.each([['no list', undefined], ['an empty list', []]])('lets the name be typed with %s: the host sends the same when it could not read them', async (_name, checkpoints) => {
      render(panel(checkpoints));
      expect(list()).toBeNull();
      fireEvent.change(typed(), { target: { value: 'PrePatch' } });
      fireEvent.click(button('Delete'));
      fireEvent.click(screen.getByTestId('hyperv-action-confirm'));
      await waitFor(() => expect(sent()).toEqual([{ action: 'delete', checkpointName: 'PrePatch' }]));
      await waitFor(() => expect(typed()).toHaveValue(''));
    });
  });

  it('keeps the actions disabled until the state was read again (F6)', async () => {
    let done!: (r: Response) => void;
    fetchMock.mockImplementation(async (input) => (String(input).includes('/discover/')
      ? new Promise<Response>((resolve) => { done = resolve; })
      : makeJsonResponse({ data: null })));
    render(<Panel vmName="A" vmId="vm-1" deviceId="device-1" currentState="Off" />);
    fireEvent.click(screen.getByRole('button', { name: /Start/i }));
    await waitFor(() => expect(done).toBeTypeOf('function'));
    expect(screen.getByRole('button', { name: /Start/i })).toBeDisabled();
    done(makeJsonResponse({ vms: [] }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Start/i })).toBeEnabled());
  });
});
