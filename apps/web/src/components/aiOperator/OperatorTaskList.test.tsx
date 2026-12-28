import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiOperatorTaskListItemDto } from '@breeze/shared';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

const applyOrgSwitchMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgSwitch')>()),
  applyOrgSwitch: applyOrgSwitchMock,
}));

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import OperatorTaskList from './OperatorTaskList';

const fetchMock = vi.mocked(fetchWithAuth);

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

function item(id: string, overrides: Partial<AiOperatorTaskListItemDto> = {}): AiOperatorTaskListItemDto {
  return {
    schemaVersion: 1, id, orgId: 'org-1', agent: { id: 'a', kind: 'helpdesk', name: 'Helpdesk' },
    workflowKey: 'identity_offboarding', workflowVersion: 3, mode: 'live', originKind: 'manual',
    objective: `Offboard person ${id}`, target: { deviceId: null, label: null, detachedAt: null, detachedReason: null },
    state: 'waiting', phase: 'plan', waitReason: 'approval', waitDependency: null, revision: 1, attemptOrdinal: 0,
    currentStepKey: 'effects', deadlineAt: null, nextWakeAt: null, outcome: null, outcomeDetail: null,
    handoffSummary: null, accountingRootTaskId: null, successorOfTaskId: null,
    createdAt: '2026-10-20T10:00:00.000Z', updatedAt: '2026-10-20T11:00:00.000Z', nextAction: 'approve_in_inbox',
    wisp: null,
    ...overrides,
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  window.location.hash = '';
});
afterEach(() => vi.clearAllMocks());

describe('OperatorTaskList', () => {
  it('lists org-wide tasks (no device filter) linking each row to its task page', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1'), item('t2')], nextCursor: null }));
    render(<OperatorTaskList />);
    expect(screen.getByTestId('operator-task-list-loading')).toBeInTheDocument();
    const row = await screen.findByTestId('operator-task-list-row-t1');
    expect(row).toHaveAttribute('href', '/operator/tasks/t1');
    expect(row).toHaveTextContent('Offboard person t1');
    expect(screen.getByTestId('operator-task-list-row-t2')).toBeInTheDocument();
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toBe('/ai/operator/tasks?limit=25');
    expect(url).not.toContain('deviceId');
  });

  it('pages with the server cursor and appends', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: 'CUR1' }))
      .mockResolvedValueOnce(json({ data: [item('t2')], nextCursor: null }));
    render(<OperatorTaskList />);
    fireEvent.click(await screen.findByTestId('operator-task-list-more'));
    expect(await screen.findByTestId('operator-task-list-row-t2')).toBeInTheDocument();
    expect(screen.getByTestId('operator-task-list-row-t1')).toBeInTheDocument();
    expect(String(fetchMock.mock.calls[1]![0])).toBe('/ai/operator/tasks?limit=25&cursor=CUR1');
    expect(screen.queryByTestId('operator-task-list-more')).not.toBeInTheDocument();
  });

  it('renders an error with a retry, and an empty state — never a blank panel', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'x' }, 500));
    render(<OperatorTaskList />);
    expect(await screen.findByTestId('operator-task-list-error')).toBeInTheDocument();
    fetchMock.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    fireEvent.click(screen.getByTestId('operator-task-list-retry'));
    expect(await screen.findByTestId('operator-task-list-empty')).toBeInTheDocument();
  });

  it('treats a wrong-shaped body as an error, not as "no tasks"', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: 'nope' }));
    render(<OperatorTaskList />);
    await waitFor(() => expect(screen.getByTestId('operator-task-list-error')).toBeInTheDocument());
  });
});

describe('OperatorTaskList rows', () => {
  it('names and links the device and the agent, and says what the task waits for', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [
      item('t1', { target: { deviceId: 'd1', label: 'WKS-042', detachedAt: null, detachedReason: null } }),
      item('t2', { state: 'completed', waitReason: null, target: { deviceId: null, label: 'Dana Example', detachedAt: null, detachedReason: null } }),
    ], nextCursor: null }));
    render(<OperatorTaskList />);
    const first = await screen.findByTestId('operator-task-list-item-t1');
    expect(within(first).getByRole('link', { name: 'WKS-042' })).toHaveAttribute('href', '/devices/d1');
    expect(within(first).getByRole('link', { name: 'Helpdesk' })).toHaveAttribute('href', '/settings/ai-agents#agent=a');
    expect(first).toHaveTextContent('Waiting for: Approval');
    // Links beside each other, never one inside the other.
    expect(first.querySelector('a a')).toBeNull();

    const second = screen.getByTestId('operator-task-list-item-t2');
    expect(second).toHaveTextContent('Dana Example');
    expect(within(second).queryByRole('link', { name: 'Dana Example' })).not.toBeInTheDocument();
    expect(second).not.toHaveTextContent('Waiting for');
  });
});

describe('OperatorTaskList device without a stored name', () => {
  it('links it with a word, not with its id', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [
      item('t1', { target: { deviceId: 'd1', label: null, detachedAt: null, detachedReason: null } }),
    ], nextCursor: null }));
    render(<OperatorTaskList />);
    const row = await screen.findByTestId('operator-task-list-item-t1');
    expect(within(row).getByRole('link', { name: 'Device' })).toHaveAttribute('href', '/devices/d1');
    expect(row).not.toHaveTextContent('d1');
  });
});

describe('OperatorTaskList organization', () => {
  it('names and links the organization of a task, and leaves an unknown one out', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Acme' }] as never });
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1'), item('t2', { orgId: 'org-9' })], nextCursor: null }));
    render(<OperatorTaskList />);
    const first = await screen.findByTestId('operator-task-list-item-t1');
    expect(within(first).getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
    expect(screen.getByTestId('operator-task-list-item-t2')).not.toHaveTextContent('org-9');
  });
});

describe('OperatorTaskList state filter', () => {
  const choose = (value: string) => fireEvent.change(screen.getByTestId('operator-task-list-state'), { target: { value } });
  const lastUrl = () => String(fetchMock.mock.calls.at(-1)![0]);

  it('asks the server for the chosen state, keeps it in the address beside the open tab, and pages with it', async () => {
    window.location.hash = '#tab=tasks';
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1'), item('t2', { state: 'completed' })], nextCursor: null }));
    render(<OperatorTaskList />);
    await screen.findByTestId('operator-task-list-row-t2');
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: 'CUR1' }));
    choose('waiting');
    await waitFor(() => expect(screen.queryByTestId('operator-task-list-row-t2')).not.toBeInTheDocument());
    expect(lastUrl()).toBe('/ai/operator/tasks?limit=25&state=waiting');
    expect(window.location.hash).toBe('#tab=tasks&state=waiting');
    fetchMock.mockResolvedValueOnce(json({ data: [item('t3')], nextCursor: null }));
    fireEvent.click(await screen.findByTestId('operator-task-list-more'));
    await screen.findByTestId('operator-task-list-row-t3');
    expect(lastUrl()).toBe('/ai/operator/tasks?limit=25&cursor=CUR1&state=waiting');
  });

  it('opens with the state a link names, and with every task when it names none that exists', async () => {
    window.location.hash = '#state=failed';
    fetchMock.mockResolvedValue(json({ data: [], nextCursor: null }));
    const { unmount } = render(<OperatorTaskList />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(lastUrl()).toContain('state=failed');
    expect(screen.getByTestId('operator-task-list-state')).toHaveValue('failed');
    unmount();
    window.location.hash = '#state=nonsense';
    render(<OperatorTaskList />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(lastUrl()).toBe('/ai/operator/tasks?limit=25');
  });

  it('says that no task matches, not that there are none, and shows all again', async () => {
    window.location.hash = '#state=failed';
    fetchMock.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    render(<OperatorTaskList />);
    const clear = await screen.findByTestId('operator-task-list-no-match-clear-filters');
    expect(screen.queryByTestId('operator-task-list-empty')).not.toBeInTheDocument();
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: null }));
    fireEvent.click(clear);
    expect(await screen.findByTestId('operator-task-list-row-t1')).toBeInTheDocument();
    expect(window.location.hash).not.toContain('state');
  });

  it('drops the answer for the previous state', async () => {
    let answer!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    render(<OperatorTaskList />);
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1', { state: 'failed' })], nextCursor: null }));
    choose('failed');
    await screen.findByTestId('operator-task-list-row-t1');
    await act(async () => answer(json({ data: [item('t2')], nextCursor: null })));
    expect(screen.queryByTestId('operator-task-list-row-t2')).not.toBeInTheDocument();
  });
});

describe('OperatorTaskList waiting and search', () => {
  const lastUrl = () => new URL(String(fetchMock.mock.calls.at(-1)![0]), 'http://x').searchParams;
  const asked = () => Object.fromEntries(lastUrl());
  const waiting = () => screen.getByRole('combobox', { name: 'Waiting for' });
  const search = () => screen.getByRole('textbox', { name: 'Search tasks by objective or target' });
  const type = (text: string) => {
    fireEvent.change(search(), { target: { value: text } });
    fireEvent.keyDown(search(), { key: 'Enter' });
  };

  it('offers what a person must act on as one choice, then each reason', async () => {
    fetchMock.mockResolvedValue(json({ data: [item('t1')], nextCursor: null }));
    render(<OperatorTaskList />);
    await screen.findByTestId('operator-task-list-row-t1');
    expect(asked()).toEqual({ limit: '25' });
    expect(within(waiting()).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Waiting or not', 'Waiting for a person', 'Waiting for: Approval', 'Waiting for: Information', 'Waiting for: Execution',
      'Waiting for: Device', 'Waiting for: Maintenance window', 'Waiting for: Verification window',
    ]);
    fireEvent.change(waiting(), { target: { value: 'person' } });
    await waitFor(() => expect(asked()).toEqual({ limit: '25', needsPerson: 'true' }));
    expect(window.location.hash).toBe('#waiting=person');
    fireEvent.change(waiting(), { target: { value: 'device' } });
    await waitFor(() => expect(asked()).toEqual({ limit: '25', waitReason: 'device' }));
    fireEvent.change(waiting(), { target: { value: '' } });
    await waitFor(() => expect(asked()).toEqual({ limit: '25' }));
    expect(window.location.hash).toBe('');
  });

  it('searches on the server, keeps the text in the address beside the rest, and starts at the first page', async () => {
    window.location.hash = '#tab=tasks&state=waiting';
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: 'CUR1' }));
    render(<OperatorTaskList />);
    fetchMock.mockResolvedValueOnce(json({ data: [item('t2')], nextCursor: 'CUR2' }));
    fireEvent.click(await screen.findByTestId('operator-task-list-more'));
    await screen.findByTestId('operator-task-list-row-t2');

    fetchMock.mockResolvedValueOnce(json({ data: [item('t3')], nextCursor: 'CUR3' }));
    type('print spooler ');
    await screen.findByTestId('operator-task-list-row-t3');
    expect(asked()).toEqual({ limit: '25', state: 'waiting', search: 'print spooler' });
    expect(screen.queryByTestId('operator-task-list-row-t1')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#tab=tasks&state=waiting&q=print%20spooler%20');
    // What was typed stays as it was typed.
    expect(search()).toHaveValue('print spooler ');

    fetchMock.mockResolvedValueOnce(json({ data: [item('t4')], nextCursor: null }));
    fireEvent.click(screen.getByTestId('operator-task-list-more'));
    await screen.findByTestId('operator-task-list-row-t4');
    expect(asked()).toEqual({ limit: '25', cursor: 'CUR3', state: 'waiting', search: 'print spooler' });
  });

  it('opens with what a link names, and leaves out what the server would refuse', async () => {
    fetchMock.mockResolvedValue(json({ data: [], nextCursor: null }));
    window.location.hash = '#waiting=information&q=Dana%20Example';
    const { unmount } = render(<OperatorTaskList />);
    await waitFor(() => expect(asked()).toEqual({ limit: '25', waitReason: 'information', search: 'Dana Example' }));
    expect(waiting()).toHaveValue('information');
    expect(search()).toHaveValue('Dana Example');
    unmount();
    window.location.hash = `#waiting=nonsense&q=%00${'x'.repeat(250)}`;
    render(<OperatorTaskList />);
    await waitFor(() => expect(asked()).toEqual({ limit: '25', search: 'x'.repeat(200) }));
    expect(waiting()).toHaveValue('');
  });

  it('a search of spaces only is none', async () => {
    window.location.hash = '#q=%20%20';
    fetchMock.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    render(<OperatorTaskList />);
    expect(await screen.findByTestId('operator-task-list-empty')).toBeInTheDocument();
    expect(asked()).toEqual({ limit: '25' });
  });

  it('drops the late answer of an update and of a next page once the search has changed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const late: Array<(res: Response) => void> = [];
      const pending = () => new Promise<Response>((resolve) => { late.push(resolve); });
      fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: 'CUR1' }));
      render(<OperatorTaskList />);
      await screen.findByTestId('operator-task-list-row-t1');

      fetchMock.mockImplementationOnce(pending);
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(late).toHaveLength(1);
      fetchMock.mockResolvedValueOnce(json({ data: [item('t2')], nextCursor: 'CUR2' }));
      type('spooler');
      await screen.findByTestId('operator-task-list-row-t2');
      fetchMock.mockImplementationOnce(pending);
      fireEvent.click(screen.getByTestId('operator-task-list-more'));
      expect(late).toHaveLength(2);
      fetchMock.mockResolvedValueOnce(json({ data: [item('t3')], nextCursor: null }));
      type('printer');
      await screen.findByTestId('operator-task-list-row-t3');

      await act(async () => { late.forEach((answer, n) => answer(json({ data: [item(`late${n}`)], nextCursor: 'OLD' }))); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getAllByTestId(/^operator-task-list-row-/).map((row) => row.textContent)).toEqual(['Offboard person t3']);
      expect(screen.queryByTestId('operator-task-list-more')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a live update asks for the same tasks', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      window.location.hash = '#waiting=person&q=spooler';
      fetchMock.mockImplementation(async () => json({ data: [item('t1')], nextCursor: null }));
      render(<OperatorTaskList />);
      await screen.findByTestId('operator-task-list-row-t1');
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.length).toBeGreaterThan(1);
      expect(new Set(urls)).toEqual(new Set(['/ai/operator/tasks?limit=25&needsPerson=true&search=spooler']));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['#waiting=approval', '#q=nothing'])('says that no task matches %s, and shows all again', async (hash) => {
    window.location.hash = hash;
    fetchMock.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    render(<OperatorTaskList />);
    const clear = await screen.findByTestId('operator-task-list-no-match-clear-filters');
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: null }));
    fireEvent.click(clear);
    await screen.findByTestId('operator-task-list-row-t1');
    expect(asked()).toEqual({ limit: '25' });
    expect(window.location.hash).toBe('');
    expect(search()).toHaveValue('');
  });
});

describe('OperatorTaskList live updates', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });
  const settle = () => act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
  const tick = async () => { await act(async () => { vi.advanceTimersByTime(10_000); }); await settle(); };

  it('reads the list again while a task is not finished, and stops once all are', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1', { state: 'running' })], nextCursor: null }));
    render(<OperatorTaskList />);
    await settle();
    expect(screen.getByTestId('operator-task-list-item-t1')).toHaveTextContent('Running');
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1', { state: 'completed', waitReason: null })], nextCursor: null }));
    await tick();
    expect(screen.getByTestId('operator-task-list-item-t1')).toHaveTextContent('Completed');
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('looks for new tasks at a slower pace when none is unfinished, also when there are none yet', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    render(<OperatorTaskList />);
    await settle();
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1', { state: 'completed', waitReason: null })], nextCursor: null }));
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await tick();
    await tick();
    expect(screen.getByTestId('operator-task-list-item-t1')).toBeInTheDocument();
    fetchMock.mockResolvedValueOnce(json({ data: [item('t2', { state: 'running' })], nextCursor: null }));
    await tick(); await tick(); await tick();
    expect(screen.getByTestId('operator-task-list-item-t2')).toHaveTextContent('Running');
  });

  it('goes on updating after the state is changed while more tasks were loading', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: 'CUR1' }));
    render(<OperatorTaskList />);
    await settle();
    fetchMock.mockReturnValueOnce(new Promise<Response>(() => {}));
    fireEvent.click(screen.getByTestId('operator-task-list-more'));
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: 'CUR1' }));
    fireEvent.change(screen.getByTestId('operator-task-list-state'), { target: { value: 'waiting' } });
    await settle();
    expect(screen.getByTestId('operator-task-list-more')).toBeEnabled();
    fetchMock.mockResolvedValueOnce(json({ data: [item('t4')], nextCursor: null }));
    await tick();
    expect(screen.getByTestId('operator-task-list-item-t4')).toBeInTheDocument();
  });

  it('lets a slow update finish instead of starting over at every tick', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1', { state: 'running' })], nextCursor: null }));
    render(<OperatorTaskList />);
    await settle();
    let answer!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    await tick();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    answer(json({ data: [item('t1', { state: 'completed', waitReason: null })], nextCursor: null }));
    await settle();
    expect(screen.getByTestId('operator-task-list-item-t1')).toHaveTextContent('Completed');
  });

  it('does not read while it is behind another tab of the page', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1', { state: 'running' })], nextCursor: null }));
    render(<OperatorTaskList active={false} />);
    await settle();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not read while the browser tab is hidden', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1', { state: 'running' })], nextCursor: null }));
    render(<OperatorTaskList />);
    await settle();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the rows and says how old they are when an update fails, until one works again', async () => {
    vi.setSystemTime(new Date('2026-10-20T12:00:00.000Z'));
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1', { state: 'running' })], nextCursor: null }));
    render(<OperatorTaskList />);
    await settle();
    fetchMock.mockResolvedValueOnce(json({ error: 'x' }, 500));
    await tick();
    expect(screen.getByTestId('operator-task-list-item-t1')).toBeInTheDocument();
    const note = screen.getByTestId('operator-task-list-refresh-failed');
    expect(note).toHaveTextContent('could not be updated');
    expect(note).toHaveTextContent('2026');
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1', { state: 'running' })], nextCursor: null }));
    fireEvent.click(screen.getByTestId('operator-task-list-refresh-retry'));
    await settle();
    expect(screen.queryByTestId('operator-task-list-refresh-failed')).not.toBeInTheDocument();
  });

  it('keeps the pages that were loaded', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ data: [item('t1', { state: 'running' })], nextCursor: 'CUR1' }))
      .mockResolvedValueOnce(json({ data: [item('t2')], nextCursor: 'CUR2' }));
    render(<OperatorTaskList />);
    await settle();
    fireEvent.click(screen.getByTestId('operator-task-list-more'));
    await settle();
    fetchMock
      .mockResolvedValueOnce(json({ data: [item('t0', { state: 'running' })], nextCursor: 'CURA' }))
      .mockResolvedValueOnce(json({ data: [item('t1'), item('t2')], nextCursor: 'CURB' }));
    await tick();
    expect(['t0', 't1', 't2'].map((id) => screen.queryByTestId(`operator-task-list-item-${id}`) !== null)).toEqual([true, true, true]);
    expect(String(fetchMock.mock.calls[3]![0])).toContain('cursor=CURA');
    expect(screen.getByTestId('operator-task-list-more')).toBeInTheDocument();
  });
});

describe('OperatorTaskList organization filter', () => {
  const lastUrl = () => String(fetchMock.mock.calls.at(-1)![0]);
  const orgs = [{ id: 'org-2', name: 'Zenith Dental' }, { id: 'org-1', name: 'Acme Corp' }] as Organization[];
  beforeEach(() => useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: orgs, organizationsLoaded: true }));
  afterEach(() => useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false }));

  it('shows the tasks of one organization, keeps the choice in the address and pages with it', async () => {
    window.location.hash = '#state=waiting';
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: null }));
    render(<OperatorTaskList />);
    await screen.findByTestId('operator-task-list-row-t1');
    const select = screen.getByRole('combobox', { name: 'Organization' });
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['All organizations', 'Acme Corp', 'Zenith Dental']);

    fetchMock.mockResolvedValueOnce(json({ data: [item('t2', { orgId: 'org-2' })], nextCursor: 'CUR1' }));
    fireEvent.change(select, { target: { value: 'org-2' } });
    await screen.findByTestId('operator-task-list-row-t2');
    expect(lastUrl()).toBe('/ai/operator/tasks?limit=25&state=waiting&orgId=org-2');
    expect(window.location.hash).toBe('#state=waiting&org=org-2');

    fetchMock.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    fireEvent.click(screen.getByTestId('operator-task-list-more'));
    await waitFor(() => expect(lastUrl()).toBe('/ai/operator/tasks?limit=25&cursor=CUR1&state=waiting&orgId=org-2'));
  });

  it('says that no task matches, and clears both filters', async () => {
    window.location.hash = '#org=org-2&state=failed';
    fetchMock.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    render(<OperatorTaskList />);
    await screen.findByTestId('operator-task-list-no-match');
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: null }));
    fireEvent.click(screen.getByTestId('operator-task-list-no-match-clear-filters'));
    await screen.findByTestId('operator-task-list-row-t1');
    expect(lastUrl()).toBe('/ai/operator/tasks?limit=25');
    expect(window.location.hash).toBe('');
  });

  it('leaves the choice to the header while one organization is selected there', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false });
    window.location.hash = '#org=org-2';
    fetchMock.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    render(<OperatorTaskList />);
    // Not "no match": no filter is in force.
    await screen.findByTestId('operator-task-list-empty');
    expect(screen.queryByTestId('operator-task-list-org')).toBeNull();
    expect(lastUrl()).toBe('/ai/operator/tasks?limit=25');
  });

  it('filters by nothing that it does not show, before the organizations are known', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false });
    window.location.hash = '#org=org-2';
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: null }));
    render(<OperatorTaskList />);
    await screen.findByTestId('operator-task-list-row-t1');
    expect(screen.queryByTestId('operator-task-list-org')).toBeNull();
    expect(lastUrl()).toBe('/ai/operator/tasks?limit=25');
  });

  it('a live update asks for the same organization', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      window.location.hash = '#org=org-2';
      fetchMock.mockImplementation(async () => json({ data: [item('t1', { state: 'running' })], nextCursor: null }));
      render(<OperatorTaskList />);
      await screen.findByTestId('operator-task-list-row-t1');
      await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.length).toBeGreaterThan(1);
      expect(new Set(urls)).toEqual(new Set(['/ai/operator/tasks?limit=25&orgId=org-2']));
    } finally {
      vi.useRealTimers();
    }
  });

  it('says that no task matches when the organization is the only filter', async () => {
    window.location.hash = '#org=org-2';
    fetchMock.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    render(<OperatorTaskList />);
    expect(await screen.findByTestId('operator-task-list-no-match')).toBeInTheDocument();
    expect(screen.queryByTestId('operator-task-list-empty')).toBeNull();
  });

  it.each([
    ['one the person may not see', 'org-9', 403, { error: 'Access to this organization denied' }],
    ['a malformed one', 'x', 400, { success: false, error: { name: 'ZodError' } }],
  ])('says that the organization of the address cannot be shown, and clears it: %s', async (_case, org, status, body) => {
    window.location.hash = `#state=waiting&org=${org}`;
    fetchMock.mockResolvedValueOnce(json(body, status));
    render(<OperatorTaskList />);
    const refused = await screen.findByTestId('operator-task-list-org-refused');
    expect(refused).toHaveTextContent('This organization cannot be shown.');
    expect(refused).not.toHaveTextContent('Access to this organization denied');
    expect(screen.queryByTestId('operator-task-list-error')).toBeNull();
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: null }));
    fireEvent.click(within(refused).getByRole('button', { name: 'Show all organizations' }));
    await screen.findByTestId('operator-task-list-row-t1');
    expect(lastUrl()).toBe('/ai/operator/tasks?limit=25&state=waiting');
    expect(window.location.hash).toBe('#state=waiting');
  });

  it('a refusal that is not about the organization keeps its own message', async () => {
    window.location.hash = '#org=org-2';
    fetchMock.mockResolvedValueOnce(json({ error: 'Permission denied' }, 403));
    render(<OperatorTaskList />);
    expect(await screen.findByTestId('operator-task-list-error')).toHaveTextContent('Permission denied');
  });

  it('says whose tasks are shown when the link is for another organization, and switches to that one', async () => {
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false });
    window.location.hash = '#org=org-2';
    fetchMock.mockResolvedValueOnce(json({ data: [item('t1')], nextCursor: null }));
    render(<OperatorTaskList />);
    const note = await screen.findByTestId('operator-task-list-link-org');
    expect(note).toHaveTextContent('This link is for Zenith Dental, but Acme Corp is selected in the header. You see Acme Corp.');
    fireEvent.click(within(note).getByRole('button', { name: 'Switch to Zenith Dental' }));
    expect(applyOrgSwitchMock).toHaveBeenCalledWith('org-2', 'Switched to Zenith Dental');
    fireEvent.click(within(note).getByRole('button', { name: 'Stay with Acme Corp' }));
    expect(screen.queryByTestId('operator-task-list-link-org')).toBeNull();
    expect(window.location.hash).toBe('');
  });
});
