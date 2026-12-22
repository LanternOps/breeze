import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import HypervDashboard from './HypervDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
/** What a proxy sends: a page, not JSON. */
const page = (status: number): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => { throw new SyntaxError('Unexpected token <'); } }) as unknown as Response;
const read = () => json({ vms: [{}], total: 2, discovery: { outcome: 'stored', found: 2 } });
const noAnswer = () => json({ error: 'The host did not answer in time', code: 'command_timeout' }, 503);

type Answer = () => Response | Promise<Response>;
const defer = () => {
  let settle!: (r: Response) => void;
  const promise = new Promise<Response>((resolve) => { settle = resolve; });
  return { promise, settle: (r: Response) => act(async () => settle(r)) };
};

describe('HypervDashboard: actions and discoveries', () => {
  let action: Answer;
  let discovery: Answer;
  let list: Answer;
  beforeEach(() => {
    vi.clearAllMocks();
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
    action = () => json({ data: null });
    discovery = read;
    const vm = (id: string, vmName: string) => ({ id, vmName, deviceId: 'host-1', state: 'Off', lastDiscoveredAt: '2026-04-01T10:00:00Z' });
    list = () => json({ vms: [vm('vm-a', 'Alpha'), vm('vm-b', 'Beta')] });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/hyperv/vms') return list();
      if (url === '/backup/hyperv/discovery-targets') return json({ data: [{ id: 'host-1', displayName: 'hv', eligible: true }] });
      return url.startsWith('/backup/hyperv/discover/') ? discovery() : action();
    });
  });
  const calls = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part));
  /** Opens or closes the row of a VM. */
  const toggle = async (n: number) => fireEvent.click((await screen.findAllByRole('button', { name: /Manage/ }))[n]!);
  const start = () => screen.getByRole('button', { name: /^Start$/ });
  const wait = (ms: number) => act(() => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));

  describe('an answer that does not say whether the action ran', () => {
    it.each<[string, Answer]>([
      ['the host was silent', noAnswer],
      ['the connection was lost', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['a proxy sent its page with 502', () => page(502)],
      ['a proxy sent its page with 503', () => page(503)],
      ['a proxy sent its page with 504', () => page(504)],
      ['a proxy sent its page with 524', () => page(524)],
      ['a proxy sent its page with 500', () => page(500)],
      ['a proxy sent its page with 200', () => page(200)],
      ['504 came as JSON without our code', () => json({ message: 'Endpoint request timed out' }, 504)],
    ])('is not called a failure when %s', async (_name, answer) => {
      action = answer;
      discovery = noAnswer;
      render(<HypervDashboard />);
      await toggle(0);
      fireEvent.click(start());
      expect(await screen.findByTestId('hyperv-outcome-unknown')).toHaveTextContent('it is not known whether it ran');
      await waitFor(() => expect(calls('/discover/')).toHaveLength(1));
      const toasts = vi.mocked(showToast).mock.calls.map(([toast]) => toast.message);
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toContain('may still be running');
      expect(toasts[0]).not.toContain('try again');
      // The host did not answer the discovery either: the action stays off.
      await waitFor(() => expect(screen.getByTestId('hyperv-run-again-start')).toBeEnabled());
      expect(start()).toBeDisabled();
      expect(screen.getByRole('button', { name: /^Create$/ })).toBeEnabled();
    });

    it('stays a failure when the API says so', async () => {
      action = () => json({ error: 'The VM has no such state' }, 500);
      render(<HypervDashboard />);
      await toggle(0);
      fireEvent.click(start());
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The VM has no such state' })));
      await waitFor(() => expect(start()).toBeEnabled());
      expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull();
      expect(calls('/discover/')).toHaveLength(0);
    });

    it('turns the action on again once a discovery answered', async () => {
      action = noAnswer;
      discovery = noAnswer;
      render(<HypervDashboard />);
      await toggle(0);
      fireEvent.click(start());
      const notice = await screen.findByTestId('hyperv-outcome-unknown');
      await waitFor(() => expect(screen.getByTestId('hyperv-run-again-start')).toBeEnabled());
      // The row says it also when it is closed.
      await toggle(0);
      expect(screen.getByTestId('hyperv-outcome-unknown')).toBe(notice);
      discovery = read;
      fireEvent.click(screen.getByRole('button', { name: 'Run discovery' }));
      await waitFor(() => expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull());
      await toggle(0);
      expect(start()).toBeEnabled();
      expect(calls('/vm-state/')).toHaveLength(1);
    });

    it('runs again only after a yes, with the same checkpoint', async () => {
      action = noAnswer;
      discovery = noAnswer;
      render(<HypervDashboard />);
      await toggle(0);
      fireEvent.change(screen.getByLabelText(/Checkpoint name/i), { target: { value: 'PrePatch' } });
      fireEvent.click(screen.getByRole('button', { name: /^Apply$/ }));
      fireEvent.click(screen.getByTestId('hyperv-action-confirm'));
      const again = await screen.findByTestId('hyperv-run-again-checkpoint-apply');
      await waitFor(() => expect(again).toBeEnabled());
      fireEvent.change(screen.getByLabelText(/Checkpoint name/i), { target: { value: 'Other' } });
      action = () => json({ data: null });
      fireEvent.click(again);
      const dialog = screen.getByTestId('hyperv-action-dialog');
      expect(dialog).toHaveTextContent('would then run a second time');
      expect(dialog).toHaveTextContent('"PrePatch"');
      expect(calls('/checkpoints/')).toHaveLength(1);
      fireEvent.click(screen.getByTestId('hyperv-action-confirm'));
      await waitFor(() => expect(calls('/checkpoints/')).toHaveLength(2));
      expect(calls('/checkpoints/')[1]![1]).toMatchObject({ body: JSON.stringify({ action: 'apply', checkpointName: 'PrePatch' }) });
      // It has an answer now, even if the new state could not be read.
      await waitFor(() => expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull());
    });
  });

  it('keeps an action pending when its row is closed, another is opened and the list is refreshed', async () => {
    const running = defer();
    action = () => running.promise;
    render(<HypervDashboard />);
    await toggle(0);
    fireEvent.click(start());
    await toggle(0);
    expect(screen.getByTestId('hyperv-action-running')).toHaveTextContent('Start');
    await toggle(1);
    expect(start()).toBeEnabled(); // the other machine is free
    fireEvent.click(screen.getByRole('button', { name: /^Refresh$/ }));
    await toggle(0);
    expect(start()).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Create$/ })).toBeDisabled();
    await running.settle(json({ data: null }));
    await waitFor(() => expect(start()).toBeEnabled());
    expect(screen.queryByTestId('hyperv-action-running')).toBeNull();
    expect(calls('/vm-state/')).toHaveLength(1);
  });

  it('asks a host once at a time, and once more for all actions that ended meanwhile', async () => {
    const answers = [defer(), defer(), defer()];
    let asked = 0;
    discovery = () => answers[asked++]!.promise;
    render(<HypervDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: /Discover VMs/ }));
    await toggle(0);
    fireEvent.click(start());
    await toggle(1);
    fireEvent.click(start());
    await waitFor(() => expect(calls('/vm-state/')).toHaveLength(2));
    await wait(20);
    expect(asked).toBe(1);
    // The first one may have read the machines before the actions, so it does not free them.
    await answers[0]!.settle(read());
    await waitFor(() => expect(asked).toBe(2));
    expect(start()).toBeDisabled();
    await answers[1]!.settle(read());
    await waitFor(() => expect(start()).toBeEnabled());
    await wait(20);
    expect(asked).toBe(2);
  });

  it('does not take a discovery from before the action as its answer', async () => {
    const early = defer();
    discovery = () => early.promise;
    action = noAnswer;
    render(<HypervDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: /Discover VMs/ }));
    await toggle(0);
    fireEvent.click(start());
    await screen.findByTestId('hyperv-outcome-unknown');
    discovery = noAnswer;
    await early.settle(read());
    await waitFor(() => expect(calls('/discover/')).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('hyperv-run-again-start')).toBeEnabled());
    expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
    expect(start()).toBeDisabled();
  });

  it('waits longer than the API does: 60 seconds for a host, 120 for a checkpoint', async () => {
    const limits = vi.spyOn(AbortSignal, 'timeout');
    render(<HypervDashboard />);
    await toggle(0);
    fireEvent.click(start());
    await waitFor(() => expect(start()).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /^Create$/ }));
    await waitFor(() => expect(calls('/discover/')).toHaveLength(2));
    const limitOf = (part: string) => {
      const index = limits.mock.results.findIndex(({ value }) => value === calls(part)[0]![1]?.signal);
      return limits.mock.calls[index]?.[0];
    };
    expect(limitOf('/vm-state/')).toBeGreaterThan(60_000);
    expect(limitOf('/discover/')).toBeGreaterThan(60_000);
    expect(limitOf('/checkpoints/')).toBeGreaterThan(120_000);
    limits.mockRestore();
  });

  it('does not call a discovery done when the list could not be read after it', async () => {
    render(<HypervDashboard />);
    await toggle(0);
    list = () => json({}, 500);
    fireEvent.click(screen.getByRole('button', { name: /Discover VMs/ }));
    expect(await screen.findByText('Failed to fetch Hyper-V VMs')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: /Discover VMs/ })).toBeEnabled());
    expect(screen.queryByText('Hyper-V discovery completed.')).toBeNull();
    fireEvent.click(start());
    expect(await screen.findByTestId('hyperv-state-not-refreshed')).toBeTruthy();
  });

  it('does not free an action when the list could not be read, also when two hosts are read at once', async () => {
    const vm = (id: string, vmName: string, deviceId: string) => ({ id, vmName, deviceId, state: 'Off', lastDiscoveredAt: '2026-04-01T10:00:00Z' });
    const both = () => json({ vms: [vm('vm-a', 'Alpha', 'host-1'), vm('vm-b', 'Beta', 'host-2')] });
    list = both;
    action = noAnswer;
    discovery = noAnswer;
    render(<HypervDashboard />);
    await toggle(0);
    fireEvent.click(start());
    await waitFor(() => expect(screen.getByTestId('hyperv-run-again-start')).toBeEnabled());
    const reads = [defer(), defer()];
    let asked = 0;
    list = () => reads[asked++]!.promise;
    discovery = read;
    action = () => json({ data: null });
    fireEvent.click(screen.getByRole('button', { name: 'Run discovery' }));
    await waitFor(() => expect(asked).toBe(1));
    await toggle(1);
    fireEvent.click(start());
    await waitFor(() => expect(asked).toBe(2));
    // The first read gives way to the second, and that one fails: the table is still the old one.
    await reads[0]!.settle(both());
    await reads[1]!.settle(json({}, 500));
    expect(await screen.findByText('Failed to fetch Hyper-V VMs')).toBeTruthy();
    expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
  });

  it('keeps a checkpoint name typed while another checkpoint is created', async () => {
    const running = defer();
    action = () => running.promise;
    render(<HypervDashboard />);
    await toggle(0);
    const name = () => screen.getByLabelText(/Checkpoint name/i);
    fireEvent.change(name(), { target: { value: 'First' } });
    fireEvent.click(screen.getByRole('button', { name: /^Create$/ }));
    fireEvent.change(name(), { target: { value: 'Second' } });
    await running.settle(json({ data: null }));
    await waitFor(() => expect(start()).toBeEnabled());
    expect(name()).toHaveValue('Second');
  });
});
