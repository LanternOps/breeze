import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  // Keep the real store: AutomationsPage reads useAuthStore via usePermissions().
  return { ...actual, fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn() };
});
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import AutomationsPage from './AutomationsPage';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'X', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const AUTOMATION = {
  id: 'automation-1',
  name: 'Nightly cleanup',
  orgId: 'org-1',
  enabled: true,
  trigger: { type: 'manual' },
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
};

function routeFetch(mutation: { status: number; payload: unknown }) {
  fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    if (!init?.method && String(input).startsWith('/automations?')) {
      return jsonResponse({ data: [AUTOMATION] });
    }
    return jsonResponse(mutation.payload, mutation.status);
  });
}

const listFetches = () =>
  fetchMock.mock.calls.filter(([url, init]) => String(url).startsWith('/automations?') && !init?.method).length;

async function openDeleteDialog() {
  render(<AutomationsPage />);
  await screen.findByText('Nightly cleanup');
  fireEvent.click(screen.getByTestId('automation-menu-automation-1'));
  // As in a browser: the press takes the focus to the item, which then goes with its menu.
  screen.getByTestId('automation-delete-automation-1').focus();
  fireEvent.click(screen.getByTestId('automation-delete-automation-1'));
  await screen.findByRole('heading', { name: 'Delete job' });
  const dialog = screen.getByRole('dialog', { name: 'Delete job' });
  return within(dialog).getByRole('button', { name: 'Delete' });
}

const currentTab = () => document.querySelector('nav [aria-current="page"]')?.getAttribute('data-testid');

beforeEach(() => {
  fetchMock.mockReset();
  toastMock.mockReset();
  vi.mocked(navigateTo).mockReset();
  // Like the real one for an address on this page: only the hash changes.
  vi.mocked(navigateTo).mockImplementation(async (path) => {
    window.location.hash = path.split('#')[1] ?? '';
    return 'soft';
  });
  window.location.hash = '';
});

describe('AutomationsPage delete confirmation (#3531)', () => {
  it('delete failure: toasts, keeps the modal open, does not refetch the list', async () => {
    routeFetch({ status: 500, payload: { error: 'Delete blew up' } });
    const confirm = await openDeleteDialog();
    expect(listFetches()).toBe(1);

    fireEvent.click(confirm);

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Delete blew up' })),
    );
    expect(fetchMock).toHaveBeenCalledWith('/automations/automation-1', expect.objectContaining({ method: 'DELETE' }));
    expect(screen.getByRole('heading', { name: 'Delete job' })).toBeInTheDocument();
    expect(listFetches()).toBe(1);
  });

  it('delete failure (403) toasts the server reason and keeps the modal open', async () => {
    routeFetch({ status: 403, payload: { error: 'Insufficient permissions' } });
    fireEvent.click(await openDeleteDialog());

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Insufficient permissions' }),
      ),
    );
    expect(screen.getByRole('heading', { name: 'Delete job' })).toBeInTheDocument();
    expect(listFetches()).toBe(1);
  });

  it('names the job; Escape deletes nothing and gives the focus back', async () => {
    routeFetch({ status: 200, payload: { success: true } });
    const confirm = await openDeleteDialog();
    expect(screen.getByRole('dialog', { name: 'Delete job' })).toHaveTextContent('Delete “Nightly cleanup”? This action cannot be undone.');
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    fireEvent.keyDown(confirm, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('automation-menu-automation-1')).toHaveFocus();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('stays open, and sends once, while the job is being deleted', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'DELETE'
      ? new Promise<Response>((done) => { answer = done; })
      : jsonResponse({ data: [AUTOMATION] })));
    const confirm = await openDeleteDialog();
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Delete job' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
    await act(async () => answer(jsonResponse({ success: true })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('delete success: refetches and closes the modal', async () => {
    routeFetch({ status: 200, payload: { success: true } });
    fireEvent.click(await openDeleteDialog());

    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Delete job' })).toBeNull());
    expect(listFetches()).toBe(2);
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('run-now failure: toasts and does not refetch', async () => {
    routeFetch({ status: 500, payload: { error: 'Trigger blew up' } });
    render(<AutomationsPage />);
    await screen.findByText('Nightly cleanup');

    fireEvent.click(screen.getByTestId('automation-run-automation-1'));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Trigger blew up' })),
    );
    expect(fetchMock).toHaveBeenCalledWith('/automations/automation-1/trigger', expect.objectContaining({ method: 'POST' }));
    expect(listFetches()).toBe(1);
  });

  describe('run now says what happened', () => {
    const RUN = { id: 'run-7', automationId: 'automation-1', status: 'running', triggeredBy: 'manual', startedAt: '2026-09-02T00:00:00.000Z', devicesTargeted: 1 };
    const OTHER = { ...RUN, id: 'run-6', status: 'completed', startedAt: '2026-09-01T00:00:00.000Z' };
    const runNow = async (trigger: () => Response | Promise<Response>) => {
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') return trigger();
        if (String(url).startsWith('/automations?')) return jsonResponse({ data: [AUTOMATION] });
        if (url.startsWith('/automations/automation-1/runs')) return jsonResponse({ data: [RUN, OTHER], pagination: { total: 2 } });
        if (url.startsWith('/automations/runs/')) return jsonResponse({ ...RUN, deviceResults: [] });
        return jsonResponse({ data: [] });
      });
      render(<AutomationsPage />);
      await screen.findByText('Nightly cleanup');
      fireEvent.click(screen.getByTestId('automation-run-automation-1'));
      await waitFor(() => expect(toastMock).toHaveBeenCalled());
      return toastMock.mock.calls[0]![0];
    };

    it('started: names the job, keeps the list on screen and links to that run', async () => {
      const toast = await runNow(() => jsonResponse({ message: 'Automation triggered', run: RUN }));
      expect(toast).toMatchObject({ type: 'success', message: 'Run of “Nightly cleanup” started.', action: { label: 'View run' } });
      expect(screen.getByText('Nightly cleanup')).toBeInTheDocument();
      await waitFor(() => expect(listFetches()).toBe(2));

      act(() => toast.action!.onClick());
      // The run that was started is open, the others are not.
      await waitFor(() => expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/automations/runs/run-7'));
      expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/automations/runs/run-6');
      expect(await screen.findByText('Device Results')).toBeInTheDocument();
    });

    it('no device to run on: says so, and links to the skipped run (#14024)', async () => {
      const toast = await runNow(() => jsonResponse({ run: { ...RUN, status: 'skipped', devicesTargeted: 0 } }));
      expect(toast).toMatchObject({
        type: 'warning',
        message: '“Nightly cleanup” ran on no device: its target has none right now.',
        action: { label: 'View run' },
      });
    });

    it.each(['started', 'no answer'])('its link still works from another page (%s)', async (outcome) => {
      const toast = await runNow(() => jsonResponse(outcome === 'started' ? { run: RUN } : null, outcome === 'started' ? 200 : 504));
      cleanup();
      toast.action!.onClick();
      expect(navigateTo).toHaveBeenCalledWith(outcome === 'started' ? '/jobs#runs-automation-1/run-7' : '/jobs#runs-automation-1');
    });

    it('the address of a run opens it, and closing the history leaves that address', async () => {
      await runNow(() => jsonResponse({ run: RUN }));
      cleanup();
      window.location.hash = '#runs-automation-1/run-7';
      render(<AutomationsPage />);
      expect(await screen.findByText('Device Results')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('heading', { name: 'Run History' }).parentElement!.nextElementSibling!);
      expect(screen.queryByText('Device Results')).toBeNull();
      expect(window.location.hash).toBe('#all');
    });

    it('keeps the tab, and the list behind the window, from before the link was pressed', async () => {
      window.location.hash = '#on-demand';
      const toast = await runNow(() => jsonResponse({ run: RUN }));
      act(() => toast.action!.onClick());
      const heading = await screen.findByRole('heading', { name: 'Run History' });
      expect(currentTab()).toBe('automations-tab-on-demand');
      fireEvent.click(heading.parentElement!.nextElementSibling!);
      expect(window.location.hash).toBe('#on-demand');
    });

    it('a second click while the request is open starts no second run, and the button says so', async () => {
      let answer!: (response: Response) => void;
      const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').length;
      fetchMock.mockImplementation((input, init) => {
        if (init?.method === 'POST') return new Promise<Response>((resolve) => { answer = resolve; });
        return Promise.resolve(jsonResponse({ data: String(input).startsWith('/automations?') ? [AUTOMATION, { ...AUTOMATION, id: 'automation-2', name: 'Other' }] : [] }));
      });
      render(<AutomationsPage />);
      const button = await screen.findByTestId('automation-run-automation-1');
      act(() => { button.click(); button.click(); }); // before the page can draw the first click
      expect(posts()).toBe(1);
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleName('Starting…');
      const other = screen.getByTestId('automation-run-automation-2');
      expect(other).toBeEnabled();
      await act(async () => answer(jsonResponse({ run: RUN })));
      expect(button).toBeEnabled();
      expect(button).toHaveAccessibleName('Run “Nightly cleanup” now');
    });

    it('a run that was never sent, because the session could not be renewed, is no "may have started"', async () => {
      const toast = await runNow(() => Promise.reject(Object.assign(new Error('x'), { name: 'AuthThrottledError' })));
      expect(toast).toMatchObject({ type: 'error', message: 'Failed to run the job' });
    });

    it('refused: says the reason of the server', async () => {
      const toast = await runNow(() => jsonResponse({ error: 'Cannot trigger disabled automation' }, 400));
      expect(toast).toMatchObject({ type: 'error', message: 'Cannot trigger disabled automation' });
      expect(toastMock).toHaveBeenCalledTimes(1);
    });

    it('refused for a job an AI agent owns: says that, not the machine token', async () => {
      const toast = await runNow(() => jsonResponse({ error: 'automation_managed_by_agent', agentId: 'agent-1' }, 409));
      expect(toast).toMatchObject({ type: 'error', message: expect.stringMatching(/AI agent/) });
      expect(toast.message).not.toContain('_');
    });

    it.each([
      ['the connection broke', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['a gateway answered', () => jsonResponse(null, 504)],
    ])('no answer (%s): says that it may have started and links to the history', async (_case, trigger) => {
      const toast = await runNow(trigger);
      expect(toast).toMatchObject({ type: 'warning', message: expect.stringMatching(/may have started/), action: { label: 'View run history' } });
      expect(toastMock).toHaveBeenCalledTimes(1);
      act(() => toast.action!.onClick());
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/automations/automation-1/runs'))).toBe(true));
    });
  });

  it('toggle failure: toasts and leaves the switch in its previous state', async () => {
    routeFetch({ status: 500, payload: { error: 'Toggle blew up' } });
    render(<AutomationsPage />);
    await screen.findByText('Nightly cleanup');
    const toggle = screen.getByTestId('automation-toggle-automation-1');
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Toggle blew up' })),
    );
    expect(screen.getByTestId('automation-toggle-automation-1')).toBeChecked();
  });
});

describe('AutomationsPage turning on a job whose filter no run uses', () => {
  it('names the fields in the reader\'s words and says what to use instead', async () => {
    routeFetch({ status: 400, payload: { error: 'server text (hostname, software.installed)', code: 'TARGET_FILTER_REFUSED', fields: ['hostname', 'software.installed'] } });
    render(<AutomationsPage />);
    await screen.findByText('Nightly cleanup');
    fireEvent.click(screen.getByTestId('automation-toggle-automation-1'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/\(Hostname, Software installed\).*device group/) })));
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('server text') }));
  });
});

describe('AutomationsPage run history', () => {
  const list = () => routeFetch({ status: 200, payload: { data: [], pagination: { page: 1, limit: 50, total: 0 } } });
  const goTo = (hash: string) => act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });

  it.each(['on-demand', 'webhooks'])('stays on the tab %s: opened, closed, and with Back', async (tab) => {
    list();
    window.location.hash = `#${tab}`;
    render(<AutomationsPage />);
    await waitFor(() => expect(currentTab()).toBe(`automations-tab-${tab}`));
    await goTo('#runs-automation-1'); // a link, or Forward
    const heading = await screen.findByRole('heading', { name: 'Run History' });
    expect(currentTab()).toBe(`automations-tab-${tab}`);
    expect(screen.queryByTestId('automation-run-automation-1') !== null).toBe(tab === 'on-demand');
    fireEvent.click(heading.parentElement!.nextElementSibling!);
    expect(window.location.hash).toBe(`#${tab}`);
    await goTo('#runs-automation-1');
    await goTo(`#${tab}`); // Back
    expect(screen.queryByRole('heading', { name: 'Run History' })).toBeNull();
    expect(currentTab()).toBe(`automations-tab-${tab}`);
  });

  it('opens the history from the row menu and reads that automation\'s runs', async () => {
    routeFetch({ status: 200, payload: { data: [], pagination: { page: 1, limit: 50, total: 0 } } });
    render(<AutomationsPage />);
    await screen.findByText('Nightly cleanup');
    fireEvent.click(screen.getByTestId('automation-menu-automation-1'));
    fireEvent.click(screen.getByRole('button', { name: /history/i }));
    expect(await screen.findByTestId('run-history-empty')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/automations/automation-1/runs');
  });
});

describe('AutomationsPage: what a person is told', () => {
  it('the switch has the name of its job, and the toast says what happened to it', async () => {
    routeFetch({ status: 200, payload: { success: true } });
    render(<AutomationsPage />);
    const toggle = await screen.findByRole('switch', { name: '“Nightly cleanup” is enabled' });
    expect(screen.getByRole('button', { name: 'Edit “Nightly cleanup”' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'More actions for “Nightly cleanup”' })).toBeInTheDocument();
    fireEvent.click(toggle);
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '“Nightly cleanup” disabled' })));
  });

  it('a deleted job is named, and the number on the tab is read again', async () => {
    routeFetch({ status: 200, payload: { success: true } });
    const again = vi.fn();
    window.addEventListener('breeze:jobs-changed', again);
    fireEvent.click(await openDeleteDialog());
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '“Nightly cleanup” deleted' })));
    expect(again).toHaveBeenCalledTimes(1);
    window.removeEventListener('breeze:jobs-changed', again);
  });

  it.each([
    [[{ id: 'f-1', name: 'Nightly cleanup' }], '“Nightly cleanup” deleted. The flow it was moved back from is disabled.'],
    [[{ id: 'f-1', name: 'Nightly cleanup' }, { id: 'f-2', name: 'Nightly cleanup' }], '“Nightly cleanup” deleted. The 2 flows it was moved back from are disabled.'],
    [[], '“Nightly cleanup” deleted'],
  ])('says when a deleted job took its flow with it: %j', async (disabledFlows, message) => {
    routeFetch({ status: 200, payload: { success: true, disabledFlows } });
    fireEvent.click(await openDeleteDialog());
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message })));
  });

  it('a read that is denied says "Access denied" and offers no Retry; another failure offers it', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'Permission denied' }, 403));
    const { unmount } = render(<AutomationsPage />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry|try again/i })).toBeNull();
    expect(screen.queryByRole('link', { name: 'New job' })).toBeNull();
    unmount();
    fetchMock.mockImplementation(async () => jsonResponse({}, 500));
    render(<AutomationsPage />);
    expect(await screen.findByText('Failed to load the jobs')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry|try again/i })).toBeInTheDocument();
  });

  it('counts the jobs as the tab does, and names the others beside them', async () => {
    fetchMock.mockImplementation(async (input: string | URL | Request) => String(input).startsWith('/automations?')
      ? jsonResponse({ data: [AUTOMATION, { ...AUTOMATION, id: 'a2', conversion: { id: 'c1', flowId: 'f1', state: 'switched' } }, { ...AUTOMATION, id: 'a3', managedByAgentId: 'agent-1' }] })
      : jsonResponse({}));
    render(<AutomationsPage />);
    expect(await screen.findByTestId('automations-summary')).toHaveTextContent('1 of 1 jobs · 1 more moved to Flows · 1 more managed by an AI agent');
  });
});
