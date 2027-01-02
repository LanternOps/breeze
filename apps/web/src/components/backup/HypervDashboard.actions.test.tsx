import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expectReady, expectWaiting, held } from '../../testUtils/waitingButton';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import HypervDashboard from './HypervDashboard';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { clearUnansweredActions, getUnanswered } from '../../lib/unansweredActions';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
/** What a proxy sends: a page, not JSON. */
const page = (status: number): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => { throw new SyntaxError('Unexpected token <'); } }) as unknown as Response;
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
  /** The machines as the host has them; the page shows them as of the last discovery. */
  let machines: Record<string, { state: string; checkpoints: object[] | null }>;
  const read = () => json({
    vms: Object.entries(machines).map(([id, vm]) => ({ id: `guid-${id}`, name: id, ...vm })),
    total: 2,
    discovery: { outcome: 'stored', found: 2 },
  });
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
    clearUnansweredActions();
    window.location.hash = '#hyperv';
    window.localStorage.clear();
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
    action = () => json({ data: null });
    discovery = read;
    machines = { a: { state: 'Off', checkpoints: [] }, b: { state: 'Off', checkpoints: [] } };
    const vm = (id: string, vmName: string) => ({
      id: `vm-${id}`, vmId: `GUID-${id}`, vmName, deviceId: 'host-1', lastDiscoveredAt: '2026-04-01T10:00:00Z',
      ...machines[id], checkpoints: machines[id]!.checkpoints ?? [],
    });
    list = () => json({ vms: [vm('a', 'Alpha'), vm('b', 'Beta')] });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/hyperv/vms') return list();
      if (url === '/backup/hyperv/discovery-targets') return json({ data: [{ id: 'host-1', displayName: 'hv', eligible: true }] });
      return url.startsWith('/backup/hyperv/discover/') ? discovery() : action();
    });
  });
  const calls = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part));
  /** The list as a table; the phone's cards say the same once more. */
  const table = () => within(screen.getByRole('table'));
  /** Opens the details of a VM, in place of those of another; closes them when they are open. */
  const toggle = async (n: number) => {
    await screen.findByRole('table');
    const manage = table().getAllByRole('button', { name: 'Manage' })[n]!;
    const open = screen.queryByTestId('hyperv-vm-details');
    const title = open && within(open).getByRole('heading', { level: 2 }).textContent!;
    if (open) fireEvent.click(within(open).getByRole('button', { name: /close/i }));
    if (title && manage.closest('tr')!.textContent!.includes(title)) return;
    fireEvent.click(manage);
    await screen.findByTestId('hyperv-vm-details');
  };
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
      render(<HypervDashboard orgId="org-1" />);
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

    it('is not known when the API broke off (500 without a code)', async () => {
      action = () => json({ error: 'Internal Server Error' }, 500);
      render(<HypervDashboard orgId="org-1" />);
      await toggle(0);
      fireEvent.click(start());
      expect(await screen.findByTestId('hyperv-outcome-unknown')).toHaveTextContent('it is not known whether it ran');
      await waitFor(() => expect(calls('/discover/')).toHaveLength(1));
    });

    it('stays a failure when the API says so', async () => {
      action = () => json({ error: 'The VM has no such state', code: 'command_failed' }, 500);
      render(<HypervDashboard orgId="org-1" />);
      await toggle(0);
      fireEvent.click(start());
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The VM has no such state' })));
      await waitFor(() => expect(start()).toBeEnabled());
      expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull();
      expect(calls('/discover/')).toHaveLength(0);
    });

    /** Lets an action go without an answer, and the discovery after it too. */
    const lose = async (click: () => void) => {
      action = noAnswer;
      discovery = noAnswer;
      render(<HypervDashboard orgId="org-1" />);
      await toggle(0);
      click();
      if (screen.queryByTestId('hyperv-action-confirm')) fireEvent.click(screen.getByTestId('hyperv-action-confirm'));
      await screen.findByTestId('hyperv-outcome-unknown');
      await waitFor(() => expect(screen.getByTestId(/^hyperv-run-again-/)).toBeEnabled());
      discovery = read;
    };
    const askHost = async () => {
      const before = calls('/discover/').length;
      fireEvent.click(screen.getByRole('button', { name: 'Run discovery' }));
      await waitFor(() => expect(calls('/discover/')).toHaveLength(before + 1));
      await waitFor(() => expect(screen.getByRole('button', { name: /Discover VMs/ })).toBeEnabled());
      await wait(20);
    };
    const button = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
    // A new checkpoint is named by typing, one of the host's list is chosen.
    const checkpoint = (name: RegExp) => () => {
      const field = name.source.includes('Create') ? null : screen.queryByLabelText('Checkpoint');
      fireEvent.change(field ?? screen.getByLabelText(/Checkpoint name/i), { target: { value: 'PrePatch' } });
      button(name);
    };
    const cp = (id: string, name: string, createdAt = '2026-03-14T12:00:00Z') => ({ id, name, createdAt });
    const fresh = () => new Date().toISOString();

    it('keeps the action off while a discovery still shows the old state', async () => {
      await lose(() => button(/^Start$/));
      // The page says it also when the details are closed.
      await toggle(0);
      expect(screen.queryByTestId('hyperv-vm-details')).toBeNull();
      expect(screen.getByTestId('hyperv-outcome-unknown')).toHaveTextContent('on Alpha');
      await askHost();
      expect(screen.getByTestId('hyperv-outcome-unknown')).toHaveTextContent('until a new discovery shows its effect');
      await toggle(0);
      expect(start()).toBeDisabled();
      machines.a!.state = 'Running';
      await askHost();
      expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull();
      expect(calls('/vm-state/')).toHaveLength(1);
    });

    it.each([
      ['Start', 'Saved', 'Running'], ['Resume', 'Paused', 'Running'], ['Stop', 'Running', 'Off'],
      ['Force Stop', 'Running', 'Off'], ['Pause', 'Running', 'Paused'], ['Save', 'Running', 'Saved'],
    ])('%s: only the state it leads to clears it', async (name, before, after) => {
      machines.a!.state = before;
      await lose(() => button(new RegExp(`^${name}$`)));
      machines.a!.state = before === 'Running' && after !== 'Off' ? 'Off' : 'Unknown(32774)';
      await askHost();
      expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
      machines.a!.state = after;
      await askHost();
      expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull();
    });

    it('Create: only a new checkpoint with that name clears it', async () => {
      machines.a!.checkpoints = [cp('1', 'prepatch')];
      await lose(checkpoint(/^Create$/));
      await askHost();
      expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
      // One the page did not know, but older than the action: the list on screen was not complete.
      machines.a!.checkpoints = [cp('1', 'prepatch'), cp('0', 'PrePatch')];
      await askHost();
      expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
      machines.a!.checkpoints = [cp('1', 'prepatch'), cp('2', 'PrePatch', fresh())];
      await askHost();
      expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull();
    });

    it('Create: nothing is proven when the checkpoints on screen were already old', async () => {
      discovery = noAnswer;
      render(<HypervDashboard orgId="org-1" />);
      await toggle(0);
      button(/^Start$/); // carried out, but the host does not say what it looks like now
      await screen.findByTestId('hyperv-state-not-refreshed');
      await waitFor(() => expect(start()).toBeEnabled());
      action = noAnswer;
      checkpoint(/^Create$/)();
      await waitFor(() => expect(screen.getByTestId('hyperv-run-again-checkpoint-create')).toBeEnabled());
      machines.a!.checkpoints = [cp('2', 'PrePatch', fresh())];
      discovery = read;
      await askHost();
      expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
    });

    it('Create: after a second run without an answer, one new checkpoint can be that of the first', async () => {
      await lose(checkpoint(/^Create$/));
      await askHost(); // the first one still runs: nothing to see yet
      discovery = noAnswer;
      fireEvent.click(screen.getByTestId('hyperv-run-again-checkpoint-create'));
      fireEvent.click(screen.getByTestId('hyperv-action-confirm'));
      await waitFor(() => expect(calls('/checkpoints/')).toHaveLength(2));
      await waitFor(() => expect(screen.getByTestId('hyperv-run-again-checkpoint-create')).toBeEnabled());
      machines.a!.checkpoints = [cp('2', 'PrePatch', fresh())];
      discovery = read;
      await askHost();
      expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
    });

    it('Delete: only its absence clears it, not a list that is missing', async () => {
      machines.a!.checkpoints = [cp('1', 'PrePatch'), cp('2', 'Weekly')];
      await lose(checkpoint(/^Delete$/));
      await askHost();
      expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
      machines.a!.checkpoints = null;
      await askHost();
      expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
      machines.a!.checkpoints = [cp('2', 'Weekly')];
      await askHost();
      expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull();
    });

    it('Apply: no discovery clears it, and the question says what a second run loses', async () => {
      machines.a!.checkpoints = [cp('1', 'PrePatch')];
      await lose(checkpoint(/^Apply$/));
      for (const state of ['Off', 'Running']) {
        machines.a!.state = state;
        await askHost();
        expect(screen.getByTestId('hyperv-outcome-unknown')).toHaveTextContent('A discovery cannot show it');
      }
      button(/^Run "Apply checkpoint" again$/i);
      const dialog = screen.getByTestId('hyperv-action-dialog');
      expect(dialog).toHaveTextContent('may already have run');
      expect(dialog).toHaveTextContent('everything written to it since then is lost');
    });

    it.each([
      ['Start', 'Off', 'shut down since then starts once more'],
      ['Stop', 'Running', 'started again since then is shut down once more'],
      ['Force Stop', 'Running', 'started again since then is powered off once more'],
      ['Pause', 'Running', 'resumed since then is paused once more'],
      ['Resume', 'Paused', 'paused since then runs once more'],
      ['Save', 'Running', 'saved and stops running once more'],
    ])('%s: the question says that it may have run and what a second run does', async (name, state, consequence) => {
      machines.a!.state = state;
      await lose(() => button(new RegExp(`^${name}$`)));
      button(/^Run ".*" again$/);
      const dialog = screen.getByTestId('hyperv-action-dialog');
      expect(dialog).toHaveTextContent('may already have run');
      expect(dialog).toHaveTextContent(consequence);
    });

    it('says in the Force stop question that the guest may still be shutting down', async () => {
      machines.a!.state = 'Running';
      render(<HypervDashboard orgId="org-1" />);
      await toggle(0);
      button(/^Force Stop$/);
      expect(screen.getByTestId('hyperv-action-dialog')).not.toHaveTextContent('may still be shutting down');
      cleanup();
      window.location.hash = '';
      await lose(() => button(/^Stop$/));
      button(/^Force Stop$/);
      expect(screen.getByTestId('hyperv-action-dialog')).toHaveTextContent('the guest may still be shutting down');
    });

    it('runs again only after a yes, with the same checkpoint', async () => {
      action = noAnswer;
      discovery = noAnswer;
      render(<HypervDashboard orgId="org-1" />);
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
      expect(dialog).toHaveTextContent('may already have run');
      expect(dialog).toHaveTextContent('"PrePatch"');
      expect(calls('/checkpoints/')).toHaveLength(1);
      fireEvent.click(screen.getByTestId('hyperv-action-confirm'));
      await waitFor(() => expect(calls('/checkpoints/')).toHaveLength(2));
      expect(calls('/checkpoints/')[1]![1]).toMatchObject({ body: JSON.stringify({ action: 'apply', checkpointName: 'PrePatch' }) });
      // It has an answer now, even if the new state could not be read.
      expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull();
    });
  });

  it('keeps an action pending when its row is closed, another is opened and the list is refreshed', async () => {
    const running = defer();
    action = () => running.promise;
    render(<HypervDashboard orgId="org-1" />);
    await toggle(0);
    fireEvent.click(start());
    await toggle(0);
    expect(table().getByTestId('hyperv-action-running')).toHaveTextContent('Start');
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
    render(<HypervDashboard orgId="org-1" />);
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
    render(<HypervDashboard orgId="org-1" />);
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
    render(<HypervDashboard orgId="org-1" />);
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
    render(<HypervDashboard orgId="org-1" />);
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
    render(<HypervDashboard orgId="org-1" />);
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
    render(<HypervDashboard orgId="org-1" />);
    await toggle(0);
    const name = () => screen.getByLabelText(/Checkpoint name/i);
    fireEvent.change(name(), { target: { value: 'First' } });
    fireEvent.click(screen.getByRole('button', { name: /^Create$/ }));
    fireEvent.change(name(), { target: { value: 'Second' } });
    await running.settle(json({ data: null }));
    await waitFor(() => expect(start()).toBeEnabled());
    expect(name()).toHaveValue('Second');
  });

  describe('outlives the page (one browser tab)', () => {
    const show = async (orgId: string) => {
      cleanup();
      window.location.hash = '';
      render(<HypervDashboard orgId={orgId} />);
      await toggle(0);
    };

    it('keeps "not known" through a visit to another page, and shows it for no other organization', async () => {
      action = noAnswer;
      discovery = noAnswer;
      await show('org-1');
      fireEvent.click(start());
      await screen.findByTestId('hyperv-outcome-unknown');
      await waitFor(() => expect(screen.getByTestId('hyperv-run-again-start')).toBeEnabled());
      await show('org-2');
      expect(start()).toBeEnabled();
      expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull();
      expect(screen.queryByTestId('hyperv-state-not-refreshed')).toBeNull();
      await show('org-1');
      expect(start()).toBeDisabled();
      expect(screen.getByTestId('hyperv-outcome-unknown')).toBeTruthy();
      expect(screen.getByTestId('hyperv-state-not-refreshed')).toBeTruthy();
    });

    it('keeps "running" too, takes the answer that comes meanwhile, and asks in its own organization', async () => {
      const running = defer();
      action = () => running.promise;
      await show('org-1');
      fireEvent.click(start());
      await show('org-2');
      expect(start()).toBeEnabled();
      expect(screen.queryByTestId('hyperv-action-running')).toBeNull();
      await show('org-1');
      expect(table().getByTestId('hyperv-action-running')).toBeTruthy();
      expect(start()).toBeDisabled();
      await show('org-2');
      await running.settle(json({ data: null }));
      await waitFor(() => expect(calls('/discover/')).toHaveLength(1));
      expect(calls('/discover/')[0]![1]).toMatchObject({ orgIdOverride: 'org-1' });
      expect(calls('/vm-state/')[0]![1]).toMatchObject({ orgIdOverride: 'org-1' });
      await show('org-1');
      await waitFor(() => expect(start()).toBeEnabled());
    });

    it('asks a host once at a time also when the page was left and opened again', async () => {
      const first = defer();
      discovery = () => first.promise;
      await show('org-1');
      fireEvent.click(screen.getByRole('button', { name: /Discover VMs/ }));
      await show('org-1');
      fireEvent.click(screen.getByRole('button', { name: /Discover VMs/ }));
      await wait(20);
      expect(calls('/discover/')).toHaveLength(1);
      discovery = read;
      await first.settle(read());
      await waitFor(() => expect(calls('/discover/')).toHaveLength(2));
    });

    it('forgets everything at sign-out: no toast, no discovery for an answer that comes later', async () => {
      const running = defer();
      action = () => running.promise;
      await show('org-1');
      fireEvent.click(start());
      act(() => clearUnansweredActions());
      expect(start()).toBeEnabled();
      await running.settle(noAnswer());
      await wait(20);
      expect(showToast).not.toHaveBeenCalled();
      expect(calls('/discover/')).toHaveLength(0);
      expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull();
    });

    it('writes nothing after sign-out for an action that waited for its discovery', async () => {
      const first = defer();
      discovery = () => first.promise;
      await show('org-1');
      fireEvent.click(screen.getByRole('button', { name: /Discover VMs/ }));
      fireEvent.click(start());
      await waitFor(() => expect(calls('/vm-state/')).toHaveLength(1));
      await wait(20); // its own discovery waits for the first
      act(() => clearUnansweredActions());
      await first.settle(read());
      await wait(20);
      expect(calls('/discover/')).toHaveLength(1);
      expect(screen.queryByTestId('hyperv-state-not-refreshed')).toBeNull();
      expect(getUnanswered().staleHosts).toEqual([]);
    });
  });

  describe('two machines of the same name on two hosts', () => {
    const twin = (id: string, deviceId: string, name: string | null, state = 'Off') => ({
      id, vmId: `GUID-${id}`, vmName: 'dc-01', deviceId, deviceName: name, deviceHostname: name, state,
      checkpoints: [{ id: 'cp', name: 'Base', createdAt: '2026-03-14T12:00:00Z' }], lastDiscoveredAt: '2026-04-01T10:00:00Z',
    });
    let twins: object[];
    let targets: object[];
    beforeEach(() => {
      twins = [twin('one', 'host-1', 'hv-a'), twin('two', 'host-2', 'hv-b')];
      // host-2 has no Hyper-V backup policy, so it is no target.
      targets = [{ id: 'host-1', displayName: 'hv-a', status: 'online', eligible: true }];
      const served = fetchMock.getMockImplementation()!;
      list = () => json({ vms: twins });
      fetchMock.mockImplementation(async (input, init) => (input === '/backup/hyperv/discovery-targets' ? json({ data: targets }) : served(input, init)));
    });
    const rowsOf = () => table().getAllByRole('row').slice(1).map((row) => row.textContent!);
    const openOn = (host: string) => {
      const row = table().getAllByRole('row').find((one) => one.textContent!.includes(host))!;
      fireEvent.click(within(row).getByRole('button', { name: 'Manage' }));
      return screen.findByTestId('hyperv-vm-details');
    };

    it.each([['hv-a', 'host-1/one'], ['hv-b', 'host-2/two']])('sends Start to the one that was opened (%s), after a sort by host and a refresh in another order', async (host, address) => {
      action = () => new Promise(() => {});
      render(<HypervDashboard orgId="org-1" />);
      await screen.findByRole('table');
      const sort = () => fireEvent.click(within(table().getByRole('columnheader', { name: /Host/ })).getByRole('button'));
      sort();
      if (!rowsOf()[0]!.includes('hv-b')) sort();
      expect(rowsOf()[0]).toContain('hv-b');
      twins = [...twins].reverse();
      const before = calls('/hyperv/vms').length;
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await waitFor(() => expect(calls('/hyperv/vms')).toHaveLength(before + 1));
      await screen.findByRole('table');
      await openOn(host);
      fireEvent.click(start());
      await waitFor(() => expect(calls('/vm-state/')).toHaveLength(1));
      expect(calls('/vm-state/')[0]![0]).toBe(`/backup/hyperv/vm-state/${address}`);
    });

    it('names the host in the window, with a link, also without a backup policy and from the address', async () => {
      window.location.hash = '#hyperv&vm=two';
      targets = [];
      render(<HypervDashboard orgId="org-1" />);
      const host = await screen.findByTestId('hyperv-vm-host');
      expect(host).toHaveTextContent('hv-b');
      expect(within(host).getByRole('link', { name: 'hv-b' })).toHaveAttribute('href', '/devices/host-2');
    });

    it.each([['Stop', 'Stop dc-01 (on host hv-b)?'], ['Force Stop', 'dc-01 (on host hv-b)'], ['Apply', 'dc-01 (on host hv-b)'], ['Delete', 'dc-01 (on host hv-b)']])(
      'names the host in the question of %s', async (name, text) => {
        twins = [twin('one', 'host-1', 'hv-a', 'Running'), twin('two', 'host-2', 'hv-b', 'Running')];
        window.location.hash = '#hyperv&vm=two';
        render(<HypervDashboard orgId="org-1" />);
        await screen.findByTestId('hyperv-vm-details');
        fireEvent.change(screen.getByLabelText('Checkpoint'), { target: { value: 'Base' } });
        fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${name}$`) }));
        const question = screen.getByTestId('hyperv-action-dialog');
        expect(within(question).getByRole('heading')).toHaveTextContent('on host hv-b');
        expect(question).toHaveTextContent(text);
      });

    it('names the host while it waits, when no answer came, and before it runs again', async () => {
      const answer = defer();
      action = () => answer.promise;
      discovery = noAnswer;
      window.location.hash = '#hyperv&vm=two';
      render(<HypervDashboard orgId="org-1" />);
      await screen.findByTestId('hyperv-vm-details');
      fireEvent.click(start());
      expect(await screen.findAllByText('Waiting for "Start" on dc-01 (on host hv-b)...')).not.toHaveLength(0);
      await answer.settle(noAnswer());
      expect(await screen.findByTestId('hyperv-outcome-unknown')).toHaveTextContent('on dc-01 (on host hv-b)');
      expect(vi.mocked(showToast).mock.calls[0]![0].message).toContain('dc-01 (on host hv-b)');
      await waitFor(() => expect(screen.getByTestId('hyperv-run-again-start')).toBeEnabled());
      fireEvent.click(screen.getByTestId('hyperv-run-again-start'));
      expect(screen.getByTestId('hyperv-action-dialog')).toHaveTextContent('dc-01 (on host hv-b)');
      // The body of the request keeps the plain name.
      expect(calls('/vm-state/')[0]![1]!.body).toBe(JSON.stringify({ state: 'start' }));
    });

    it('says that the host is not online and switches the buttons off, until a new read says otherwise', async () => {
      targets = [{ id: 'host-2', displayName: 'hv-b', status: 'offline', eligible: false }];
      window.location.hash = '#hyperv&vm=two';
      render(<HypervDashboard orgId="org-1" />);
      const said = await screen.findByTestId('hyperv-host-not-online');
      expect(said).toHaveTextContent('The host hv-b is not online');
      expect(start()).toBeDisabled();
      expect(screen.getByRole('button', { name: /^Create$/ })).toBeDisabled();
      targets = [{ id: 'host-2', displayName: 'hv-b', status: 'online', eligible: true }];
      fireEvent.click(within(said).getByRole('button', { name: 'Refresh' }));
      await waitFor(() => expect(screen.queryByTestId('hyperv-host-not-online')).toBeNull());
      expect(start()).toBeEnabled();
    });

    it.each<[string, () => void]>([
      ['the host is no target', () => { targets = []; }],
      ['the targets could not be read', () => {
        const served = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (input, init) => (input === '/backup/hyperv/discovery-targets' ? json({}, 500) : served(input, init)));
      }],
    ])('says nothing of the state of the host when %s', async (_name, arrange) => {
      arrange();
      window.location.hash = '#hyperv&vm=two';
      render(<HypervDashboard orgId="org-1" />);
      await screen.findByTestId('hyperv-vm-details');
      expect(screen.queryByTestId('hyperv-host-not-online')).toBeNull();
      expect(start()).toBeEnabled();
    });

    it.each([
      ['may only read', [{ resource: 'organizations', action: 'read' }]],
      ['is not known yet', undefined],
    ])('shows the machines without power, checkpoints and discovery when the role %s', async (_name, permissions) => {
      useAuthStore.setState({ user: { id: 'u1', permissions } as never });
      window.location.hash = '#hyperv&vm=two';
      render(<HypervDashboard orgId="org-1" />);
      const details = await screen.findByTestId('hyperv-vm-details');
      expect(within(details).queryByRole('button', { name: /^(Start|Stop|Create|Apply|Delete)$/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /Discover/ })).toBeNull();
      expect(table().getAllByRole('button', { name: 'View details' })).toHaveLength(2);
      expect(table().queryByRole('button', { name: 'Manage' })).toBeNull();
    });
  });

  describe('a machine named by the address that is not there', () => {
    const notice = () => screen.queryByTestId('hyperv-linked-vm-not-found');
    it.each<[string, () => object[] | null]>([['others are', () => null], ['the list is empty', () => []]])('is said, and leaves the address, when %s', async (_name, vms) => {
      const empty = vms();
      if (empty) list = () => json({ vms: empty });
      window.location.hash = '#hyperv&vm=gone';
      render(<HypervDashboard orgId="org-1" />);
      expect(await screen.findByTestId('hyperv-linked-vm-not-found')).toHaveTextContent('The virtual machine of this link was not found');
      expect(window.location.hash).toMatch(/^#hyperv(?!.*vm=)/);
      fireEvent.click(within(notice()!).getByRole('button', { name: 'Close' }));
      expect(notice()).toBeNull();
    });

    it('is not said while the list is read, or when it could not be read', async () => {
      const answer = defer();
      list = () => answer.promise;
      window.location.hash = '#hyperv&vm=gone';
      render(<HypervDashboard orgId="org-1" />);
      await waitFor(() => expect(calls('/hyperv/vms')).toHaveLength(1));
      expect(notice()).toBeNull();
      await answer.settle(json({}, 500));
      await screen.findByRole('button', { name: 'Try again' });
      expect(notice()).toBeNull();
      expect(window.location.hash).toBe('#hyperv&vm=gone');
    });
  });
});

describe('HypervDashboard: the focus stays while a host is asked', () => {
  const targets = (eligible = true) => json({ data: [{ id: 'host-1', displayName: 'hv', eligible }] });
  const vm = { id: 'vm-a', vmId: 'GUID-a', vmName: 'Alpha', deviceId: 'host-1', state: 'Off', lastDiscoveredAt: '2026-04-01T10:00:00Z', checkpoints: [] };
  let vms: object[];
  let hosts: () => Response;
  let answer: ReturnType<typeof held<Response>>;
  const asked = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/discover/'));
  const stored = () => json({ vms: [], total: 1, discovery: { outcome: 'stored', found: 1 } });

  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
    clearUnansweredActions();
    window.location.hash = '#hyperv';
    vms = [vm];
    hosts = targets;
    answer = held<Response>();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/hyperv/vms') return json({ vms });
      if (url === '/backup/hyperv/discovery-targets') return hosts();
      if (url.includes('/discover/')) return answer.promise;
      throw new TypeError('Failed to fetch');
    });
  });
  const press = async (name: RegExp) => {
    render(<HypervDashboard orgId="org-1" />);
    const button = await screen.findByRole('button', { name });
    act(() => button.focus());
    fireEvent.click(button);
    return button;
  };

  it.each([
    ['the page with machines', /Discover VMs/, () => {}],
    ['the empty page', /Run discovery/, () => { vms = []; }],
  ])('on %s: two presses ask once, and the button keeps the focus', async (_name, name, prepare) => {
    prepare();
    const button = await press(name);
    fireEvent.click(button);
    expectWaiting(button);
    await act(async () => answer.answer(stored()));
    await waitFor(() => expectReady(button));
    expect(button).toHaveFocus();
    expect(asked()).toHaveLength(1);
  });

  it('a refused discovery leaves the focus on the button', async () => {
    const button = await press(/Discover VMs/);
    await act(async () => answer.answer(noAnswer()));
    await waitFor(() => expectReady(button));
    expect(button).toHaveFocus();
  });

  it('the first machines replace the empty page: the focus goes to the heading above them', async () => {
    vms = [];
    await press(/Run discovery/);
    vms = [vm];
    await act(async () => answer.answer(stored()));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Hyper-V Backup' })).toHaveFocus());
  });

  it('a host that went offline switches the button off: the focus goes to the heading, not to the page', async () => {
    const button = await press(/Discover VMs/);
    hosts = () => targets(false);
    await act(async () => answer.answer(noAnswer()));
    await waitFor(() => expect(button).toBeDisabled());
    expect(screen.getByRole('heading', { name: 'Hyper-V Backup' })).toHaveFocus();
  });

  it('a result is put into a region that was there before it', async () => {
    const button = await press(/Discover VMs/);
    const region = screen.getByTestId('hyperv-results');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    await act(async () => answer.answer(stored()));
    await waitFor(() => expect(region).toHaveTextContent('Hyper-V discovery completed.'));
    hosts = () => json({}, 500);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(region).toHaveTextContent('could not load Hyper-V discovery targets'));
    warn.mockRestore();
    expect(button).toBeInTheDocument();
  });

  it('the empty page has the region too, and it is the same one when the first machines are found', async () => {
    vms = [];
    await press(/Run discovery/);
    const region = screen.getByTestId('hyperv-results');
    expect(region).toBeEmptyDOMElement();
    vms = [vm];
    await act(async () => answer.answer(stored()));
    await screen.findByRole('heading', { name: 'Hyper-V Backup' });
    expect(screen.getByTestId('hyperv-results')).toBe(region);
    await waitFor(() => expect(region).toHaveTextContent('Hyper-V discovery completed.'));
  });

  it('leaves a person alone who went on meanwhile', async () => {
    await press(/Discover VMs/);
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    act(() => refresh.focus());
    hosts = () => targets(false);
    await act(async () => answer.answer(noAnswer()));
    await waitFor(() => expect(screen.getByRole('button', { name: /Discover VMs/ })).toBeDisabled());
    expect(refresh).toHaveFocus();
  });

  it('leaves the list its own rule: the search has the focus after the last filter was cleared', async () => {
    window.location.hash = '#hyperv&q=nothing';
    render(<HypervDashboard orgId="org-1" />);
    const clear = await screen.findByTestId('hyperv-vms-state-clear-filters');
    act(() => clear.focus());
    fireEvent.click(clear);
    await waitFor(() => expect(clear).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByLabelText(/^Search by VM/i)).toHaveFocus());
  });

  it('"ask the host again": the answer takes the question away, and the focus goes to the heading', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/hyperv/vms') return json({ vms });
      if (url === '/backup/hyperv/discovery-targets') return targets();
      if (url.includes('/discover/')) return asked().length === 1 ? noAnswer() : answer.promise;
      throw new TypeError('Failed to fetch');
    });
    window.location.hash = '#hyperv&vm=vm-a';
    render(<HypervDashboard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Start/ }));
    await screen.findByTestId('hyperv-outcome-unknown');
    fireEvent.click(within(screen.getByTestId('hyperv-vm-details')).getByRole('button', { name: /close/i }));
    await waitFor(() => expect(screen.queryByTestId('hyperv-vm-details')).toBeNull());
    const button = within(screen.getByTestId('hyperv-outcome-unknown')).getByRole('button');
    await waitFor(() => expectReady(button));
    act(() => button.focus());
    fireEvent.click(button);
    await act(async () => answer.answer(json({
      vms: [{ id: 'GUID-a', name: 'Alpha', state: 'Running', checkpoints: [] }], total: 1, discovery: { outcome: 'stored', found: 1 },
    })));
    await waitFor(() => expect(screen.queryByTestId('hyperv-outcome-unknown')).toBeNull());
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Hyper-V Backup' })).toHaveFocus());
  });

  it('"ask the host again": two presses ask once, and the button keeps the focus', async () => {
    window.location.hash = '#hyperv&vm=vm-a';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/hyperv/vms') return json({ vms });
      if (url === '/backup/hyperv/discovery-targets') return targets();
      // The question after the action gets no answer; the one that the person asks waits.
      if (url.includes('/discover/')) return asked().length === 1 ? noAnswer() : answer.promise;
      throw new TypeError('Failed to fetch');
    });
    render(<HypervDashboard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Start/ }));
    const button = within(await screen.findByTestId('hyperv-outcome-unknown')).getByRole('button');
    await waitFor(() => expectReady(button));
    act(() => button.focus());
    fireEvent.click(button);
    fireEvent.click(button);
    expectWaiting(button);
    await act(async () => answer.answer(noAnswer()));
    await waitFor(() => expectReady(button));
    expect(button).toHaveFocus();
    expect(asked()).toHaveLength(2);
  });
});
