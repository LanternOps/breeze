import '@/lib/i18n';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DRDashboard from './DRDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const state = vi.hoisted(() => ({
  orgId: 'org-1',
  permissions: [{ resource: '*', action: '*' }],
}));
vi.mock('@/hooks/useOrgScope', () => {
  const scope = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: state.orgId, org: null, error: null });
  return { useOrgScope: scope, getOrgScope: scope, orgScopeKey: () => state.orgId };
});
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select({ user: { id: 'user-me', permissions: state.permissions } }), {
    getState: () => ({ user: { id: 'user-me', permissions: state.permissions }, updateUser: () => {} }),
  }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./DRPlanEditor', () => ({
  default: ({ open, planId }: { open: boolean; planId: string | null }) => (open ? <div>Editing {planId}</div> : null),
}));
vi.mock('./DRExecutionView', () => ({
  default: ({ executionId, onClose }: { executionId: string | null; onClose: () => void }) =>
    (executionId ? <div>Viewing {executionId}<button type="button" onClick={onClose}>Close view</button></div> : null),
}));
vi.mock('../shared/Dialog', () => ({
  armGestureTailGuard: vi.fn(),
  armTouchTailGuard: vi.fn(),
  Dialog: ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) =>
    (open ? <div role="dialog" aria-label={title}>{children}</div> : null),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const HQ = '11111111-1111-4111-8111-111111111111';
const LAB = '22222222-2222-4222-8222-222222222222';
const plan = (id: string, name: string, status = 'active', description: string | null = null) => ({
  id, name, description, status, rpoTargetMinutes: 15, rtoTargetMinutes: 60,
  createdAt: '2026-03-29T00:00:00.000Z', updatedAt: '2026-03-29T00:00:00.000Z',
});
const execution = (id: string, planId: string, extra: Record<string, unknown> = {}) => ({
  id, planId, executionType: 'failover', status: 'completed', startedAt: null, completedAt: null, initiatedBy: null,
  createdAt: '2026-03-29T00:00:00.000Z', ...extra,
});
const LIST = '/dr/executions?limit=100';
const list = (...rows: unknown[]) => () => json({ data: rows, page: { hasMore: false, nextCursor: null } });
const REBUILD = { commandType: 'BARE_METAL_REBUILD' };

let answers: Record<string, () => Response | Promise<Response>>;
const calls = (url: string, method = 'GET') =>
  fetchMock.mock.calls.filter(([input, init]) => String(input) === url && ((init as RequestInit)?.method ?? 'GET') === method).length;
const plansTable = () => within(screen.getByRole('table', { name: 'Plans' }));
const executionsTable = () => within(screen.getByRole('table', { name: 'Executions' }));
const executionsTableOnceDrawn = async (text: string) => {
  await waitFor(() => expect(executionsTable().getByText(text)).toBeInTheDocument());
  return executionsTable().getByText(text);
};
const planRow = (name: string) => within(plansTable().getByText(name).closest('tr')!);
const openTab = async (name: string) => fireEvent.click(await screen.findByRole('tab', { name }));
const menuOf = (name: string) => {
  fireEvent.click(planRow(name).getByRole('button', { name: new RegExp(`${name}`) }));
  return within(screen.getByRole('menu'));
};
/** The address without the order, page and size that the lists keep beside the keys of the page. */
const ownHash = () => {
  const rest = window.location.hash.slice(1).split('&').filter((part) => !/^(plans|runs)\./.test(part)).join('&');
  return rest && `#${rest}`;
};
/** An address as a link or a bookmark opens it. */
const go = (hash: string) => act(async () => {
  window.location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});

beforeEach(() => {
  vi.clearAllMocks();
  state.orgId = 'org-1';
  state.permissions = [{ resource: '*', action: '*' }];
  window.history.replaceState(null, '', '/dr');
  answers = {
    '/dr/plans': () => json({ data: [plan(HQ, 'Head office', 'active', 'All of the main site'), plan(LAB, 'Lab', 'archived')] }),
    [`/dr/plans/${HQ}`]: () => json({ data: { groups: [
      { id: 'g-1', name: 'One', devices: ['d-1', 'd-2'], restoreConfig: REBUILD },
      { id: 'g-2', name: 'Two', devices: ['d-2', 'd-3'], restoreConfig: REBUILD },
    ] } }),
    [`/dr/plans/${LAB}`]: () => json({ data: { groups: [] } }),
    [LIST]: list(execution('e-1', HQ), execution('e-2', LAB, { status: 'aborted', executionType: 'rehearsal' })),
  };
  fetchMock.mockImplementation(async (input) => answers[String(input)]?.() ?? json({}, 404));
});

describe('status and type in words (F19)', () => {
  it('names a status and does not draw an archived plan as a failure', async () => {
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    expect(planRow('Head office').getByText('Active')).toBeInTheDocument();
    const archived = planRow('Lab').getByText('Archived');
    expect(archived.className).not.toMatch(/destructive/);
    expect(plansTable().queryByText('archived')).toBeNull();

    await openTab('Executions');
    expect(executionsTable().getByText('Aborted')).toBeInTheDocument();
    expect(executionsTable().getByText('Rehearsal')).toBeInTheDocument();
    expect(executionsTable().getByText('Failover')).toBeInTheDocument();
  });
});

describe('who started an execution (F14)', () => {
  const startedBy = (id: string) => within(executionsTable().getByTestId(`dr-executions-table-row-${id}`));
  beforeEach(() => {
    answers[LIST] = list(
      execution('e-1', HQ, { initiatedBy: 'user-ann' }),
      execution('e-2', HQ, { initiatedBy: 'user-me' }),
      execution('e-3', HQ),
      execution('e-4', HQ, { initiatedBy: 'user-gone' }),
    );
    answers['/users/user-ann'] = () => json({ id: 'user-ann', name: 'Ann Example', email: 'ann@example.test' });
  });

  it('names the person instead of a piece of an id', async () => {
    render(<DRDashboard />);
    await openTab('Executions');
    expect(await executionsTable().findByText('Ann Example')).toBeInTheDocument();
    expect(startedBy('e-2').getByText('You')).toBeInTheDocument();
    expect(startedBy('e-3').getByText('System')).toBeInTheDocument();
    expect(startedBy('e-4').getByText('Unknown user')).toBeInTheDocument();
    expect(executionsTable().queryByText(/^user-/)).toBeNull();
  });

  it('does not call a person unknown whose name could not be read', async () => {
    answers['/users/user-ann'] = () => json({}, 500);
    render(<DRDashboard />);
    await openTab('Executions');
    await waitFor(() => expect(startedBy('e-1').getByText('Name could not be loaded')).toBeInTheDocument());
    expect(startedBy('e-4').getByText('Unknown user')).toBeInTheDocument();
  });

  it('asks for no name the viewer may not read', async () => {
    state.permissions = [{ resource: 'devices', action: 'read' }];
    render(<DRDashboard />);
    await openTab('Executions');
    expect(startedBy('e-1').getByText('Another user')).toBeInTheDocument();
    expect(startedBy('e-2').getByText('You')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/users/'))).toBe(false);
  });
});

describe('archiving a plan (F15)', () => {
  it('asks first with the plan and its devices, archives it once, and says so', async () => {
    let archived = false;
    answers['/dr/plans'] = () => json({ data: [plan(HQ, 'Head office', archived ? 'archived' : 'active')] });
    fetchMock.mockImplementation(async (input, init) => {
      if ((init as RequestInit)?.method === 'DELETE') { archived = true; return json({ data: {} }); }
      return answers[String(input)]?.() ?? json({}, 404);
    });
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    await waitFor(() => expect(planRow('Head office').getByTestId('dr-plan-group-count')).toHaveTextContent('2'));
    fireEvent.click(menuOf('Head office').getByRole('menuitem', { name: 'Archive' }));
    const question = within(await screen.findByRole('dialog', { name: 'Archive this plan?' }));
    expect(question.getByText(/Head office.*3 devices/)).toBeInTheDocument();
    expect(calls(`/dr/plans/${HQ}`, 'DELETE')).toBe(0);

    fireEvent.click(question.getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(planRow('Head office').getByText('Archived')).toBeInTheDocument());
    expect(calls(`/dr/plans/${HQ}`, 'DELETE')).toBe(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('gives the reason of a refusal in the question, which stays open', async () => {
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    fetchMock.mockImplementation(async () => json({ error: 'server words', code: 'dr_plan_execution_in_progress' }, 409));
    fireEvent.click(menuOf('Head office').getByRole('menuitem', { name: 'Archive' }));
    const question = within(await screen.findByRole('dialog', { name: 'Archive this plan?' }));
    fireEvent.click(question.getByRole('button', { name: 'Archive' }));
    expect(await question.findByRole('alert')).toHaveTextContent(/execution of this plan is under way/);
  });

  it.each<[string, string, RegExp | null]>([
    ['is done when the plan is archived all the same', 'archived', null],
    ['is offered again when the plan is not archived', 'active', /No answer came.*not archived/],
    ['only checks again while it is not known', 'unread', /not known whether the plan was archived/],
  ])('without an answer: %s', async (_case, stored, says) => {
    let now = stored;
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    fireEvent.click(menuOf('Head office').getByRole('menuitem', { name: 'Archive' }));
    const question = within(await screen.findByRole('dialog', { name: 'Archive this plan?' }));
    fetchMock.mockImplementation(async (input, init) => {
      if ((init as RequestInit)?.method === 'DELETE') throw new TypeError('Failed to fetch');
      if (String(input) !== `/dr/plans/${HQ}`) return answers[String(input)]?.() ?? json({}, 404);
      return now === 'unread' ? json({}, 500) : json({ data: { ...plan(HQ, 'Head office', now), groups: [] } });
    });
    fireEvent.click(question.getByRole('button', { name: 'Archive' }));
    if (says) {
      expect(await question.findByRole('alert')).toHaveTextContent(says);
      now = 'archived';
      fireEvent.click(question.getByRole('button', { name: stored === 'unread' ? 'Check again' : 'Archive' }));
    }
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls(`/dr/plans/${HQ}`, 'DELETE')).toBe(stored === 'active' ? 2 : 1);
  });

  it('is not offered for a plan that is archived already', async () => {
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    expect(menuOf('Lab').queryByRole('menuitem', { name: 'Archive' })).toBeNull();
  });
});

describe('finding a plan or an execution (F16)', () => {
  it('searches the plans by name and description, filters by status, and can clear both', async () => {
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    const search = screen.getByRole('textbox', { name: 'Search plans' });
    fireEvent.change(search, { target: { value: 'MAIN site' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(plansTable().getByText('Head office')).toBeInTheDocument();
    expect(plansTable().queryByText('Lab')).toBeNull();

    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'archived' } });
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText(/No recovery plans yet/)).toBeNull();
    expect(ownHash()).toBe('#q=MAIN%20site&status=archived');
    fireEvent.click(screen.getByRole('button', { name: /Clear filters/ }));
    expect(plansTable().getByText('Lab')).toBeInTheDocument();
    expect(plansTable().getByText('Head office')).toBeInTheDocument();
    expect(ownHash()).toBe('');
  });

  it('asks the server for the executions of one plan and one status, also for older ones', async () => {
    const filtered = `${LIST}&planId=${HQ}&status=failed`;
    answers[`${LIST}&planId=${HQ}`] = list(execution('e-1', HQ));
    answers[filtered] = () => json({ data: [execution('e-8', HQ, { status: 'failed' })], page: { hasMore: true, nextCursor: 'c-1' } });
    answers[`${filtered}&cursor=c-1`] = list(execution('e-7', HQ, { status: 'failed' }));
    render(<DRDashboard />);
    await openTab('Executions');
    fireEvent.change(screen.getByRole('combobox', { name: 'Plan' }), { target: { value: HQ } });
    await waitFor(() => expect(executionsTable().queryByTestId('dr-executions-table-row-e-2')).toBeNull());
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'failed' } });
    expect(await screen.findAllByText('Failed')).not.toHaveLength(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByTestId('dr-executions-table-row-e-7')).toBeInTheDocument();
    expect(ownHash()).toBe(`#executions&plan=${HQ}&status=failed`);
    // A filter does not read every plan again.
    expect(calls('/dr/plans')).toBe(1);
  });

  it('drops the late answer of a filter that was left', async () => {
    let late!: (response: Response) => void;
    answers[`${LIST}&status=failed`] = () => new Promise<Response>((resolve) => { late = resolve; });
    render(<DRDashboard />);
    await openTab('Executions');
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'failed' } });
    expect(screen.queryByRole('table', { name: 'Executions' })).toBeNull();
    let present!: (response: Response) => void;
    answers[LIST] = () => new Promise<Response>((resolve) => { present = resolve; });
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: '' } });
    await act(async () => late(list(execution('e-9', HQ, { status: 'failed' }))()));
    expect(screen.queryByTestId('dr-executions-table-row-e-9')).toBeNull();
    await act(async () => present(list(execution('e-1', HQ))()));
    expect(screen.getByTestId('dr-executions-table-row-e-1')).toBeInTheDocument();
  });

  it('says that no execution matches, not that none was ever launched', async () => {
    answers[`${LIST}&status=failed`] = list();
    render(<DRDashboard />);
    await openTab('Executions');
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'failed' } });
    fireEvent.click(await screen.findByRole('button', { name: /Clear filters/ }));
    expect(await screen.findByTestId('dr-executions-table-row-e-1')).toBeInTheDocument();
  });

  it('opens the executions of a plan from its row', async () => {
    answers[`${LIST}&planId=${HQ}`] = list(execution('e-1', HQ));
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    fireEvent.click(menuOf('Head office').getByRole('menuitem', { name: 'Show executions' }));
    expect(await screen.findByTestId('dr-executions-table-row-e-1')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Plan' })).toHaveValue(HQ);
    expect(screen.queryByTestId('dr-executions-table-row-e-2')).toBeNull();
  });
});

describe('on a phone', () => {
  it('draws a plan and an execution as cards that carry their actions', async () => {
    render(<DRDashboard />);
    const card = within(await screen.findByTestId(`dr-plans-cards-card-${HQ}`));
    expect(card.getByRole('button', { name: 'Execute' })).toBeInTheDocument();
    expect(card.getByRole('button', { name: /Head office/ })).toBeInTheDocument();
    await openTab('Executions');
    fireEvent.click(within(await screen.findByTestId('dr-executions-cards-card-e-1')).getByRole('button', { name: /^View/ }));
    expect(await screen.findByText('Viewing e-1')).toBeInTheDocument();
  });
});

describe('two reads of the same list', () => {
  const deferred = () => {
    let answer!: (response: Response) => void;
    return { response: new Promise<Response>((resolve) => { answer = resolve; }), answer: (r: Response) => act(async () => answer(r)) };
  };

  it('never lets the older answer of the executions replace the newer one', async () => {
    render(<DRDashboard />);
    await openTab('Executions');
    await screen.findByTestId('dr-executions-table-row-e-1');
    const [older, newer] = [deferred(), deferred()];
    for (const read of [older, newer]) {
      answers[LIST] = () => read.response;
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    }
    await newer.answer(list(execution('e-1', HQ, { status: 'aborted' }))());
    await older.answer(list(execution('e-1', HQ, { status: 'running' }))());
    expect(executionsTable().getByText('Aborted')).toBeInTheDocument();
    expect(executionsTable().queryByText('Running')).toBeNull();
  });

  it('never lets the older answer of the plans replace the newer one', async () => {
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    const [older, newer] = [deferred(), deferred()];
    for (const read of [older, newer]) {
      answers['/dr/plans'] = () => read.response;
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    }
    await newer.answer(json({ data: [plan(HQ, 'Renamed')] }));
    await older.answer(json({ data: [plan(HQ, 'Head office')] }));
    expect(plansTable().getByText('Renamed')).toBeInTheDocument();
  });

  it('keeps the group counts that are still being read when a refresh fails', async () => {
    const size = deferred();
    answers[`/dr/plans/${HQ}`] = () => size.response;
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    answers['/dr/plans'] = () => json({}, 503);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByTestId('dr-plans-stale');
    await size.answer(json({ data: { groups: [{ id: 'g-1', name: 'One', devices: ['d-1'], restoreConfig: REBUILD }] } }));
    await waitFor(() => expect(planRow('Head office').getByTestId('dr-plan-group-count')).toHaveTextContent('1'));
  });
});

describe('the address', () => {
  it('goes Back from an open execution to the filtered list it was opened from', async () => {
    answers[`${LIST}&planId=${HQ}`] = list(execution('e-1', HQ));
    window.history.replaceState(null, '', `/dr#executions&plan=${HQ}`);
    render(<DRDashboard />);
    fireEvent.click(within(await screen.findByTestId('dr-executions-table-row-e-1')).getByRole('button', { name: /^View/ }));
    await waitFor(() => expect(ownHash()).toBe(`#executions/e-1&plan=${HQ}`));
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByText('Viewing e-1')).toBeNull());
    expect(ownHash()).toBe(`#executions&plan=${HQ}`);
    expect(screen.getByRole('combobox', { name: 'Plan' })).toHaveValue(HQ);
  });

  it('opens the execution it names, and Close leaves the list as it was', async () => {
    window.history.replaceState(null, '', '/dr#executions/e-1');
    render(<DRDashboard />);
    expect(await screen.findByText('Viewing e-1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close view' }));
    expect(screen.queryByText('Viewing e-1')).toBeNull();
    expect(ownHash()).toBe('#executions');

    fireEvent.click(within(executionsTable().getByTestId('dr-executions-table-row-e-2')).getByRole('button', { name: /^View/ }));
    expect(await screen.findByText('Viewing e-2')).toBeInTheDocument();
    expect(ownHash()).toBe('#executions/e-2');
    await go('executions');
    expect(screen.queryByText('Viewing e-2')).toBeNull();
  });

  it('reads the list once, with the filter it was opened with', async () => {
    answers[`${LIST}&planId=${HQ}`] = list(execution('e-1', HQ));
    window.history.replaceState(null, '', `/dr#executions&plan=${HQ}`);
    render(<DRDashboard />);
    await screen.findByTestId('dr-executions-table-row-e-1');
    expect(calls(LIST)).toBe(0);
    expect(calls(`${LIST}&planId=${HQ}`)).toBe(1);
  });

  it('asks nothing of the server that it would refuse', async () => {
    window.history.replaceState(null, '', '/dr#executions/..%2Fplans%2Fx&plan=nonsense&status=nonsense');
    render(<DRDashboard />);
    await screen.findByTestId('dr-executions-table-row-e-1');
    expect(calls(LIST)).toBe(1);
    expect(screen.queryByText(/^Viewing/)).toBeNull();
  });
});

describe('the plan an execution names', () => {
  it('leads from the list to exactly that plan, and Back returns', async () => {
    answers['/dr/plans'] = () => json({ data: [plan(HQ, 'Head office'), plan(LAB, 'Head office annex')] });
    render(<DRDashboard />);
    await openTab('Executions');
    const row = within(await screen.findByTestId('dr-executions-table-row-e-1'));
    const link = await row.findByRole('link', { name: 'Head office' });
    expect(link).toHaveAttribute('href', `#plan=${HQ}`);
    fireEvent.click(link);
    await screen.findByRole('table', { name: 'Plans' });
    expect(plansTable().getByText('Head office')).toBeInTheDocument();
    expect(plansTable().queryByText('Head office annex')).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Plan' }), { target: { value: '' } });
    expect(plansTable().getByText('Head office annex')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Plan' })).toBeNull();
    act(() => window.history.back());
    expect(await screen.findByRole('table', { name: 'Executions' })).toBeInTheDocument();
  });

  it('is text for an archived plan and for one that is gone, each saying so', async () => {
    const GONE = '33333333-3333-4333-8333-333333333333';
    answers[LIST] = list(execution('e-1', LAB), execution('e-2', GONE));
    render(<DRDashboard />);
    await openTab('Executions');
    expect(await executionsTable().findByText('Lab (archived)')).toBeInTheDocument();
    expect(executionsTable().getByText('33333333 (no longer available)')).toBeInTheDocument();
    expect(executionsTable().queryAllByRole('link')).toHaveLength(0);
  });

  it('is looked for once more before it is called gone: the plan may be newer than the list', async () => {
    const NEW = '44444444-4444-4444-8444-444444444444';
    let created = false;
    answers['/dr/plans'] = () => json({ data: created ? [plan(HQ, 'Head office'), plan(NEW, 'New site')] : [plan(HQ, 'Head office')] });
    render(<DRDashboard />);
    await openTab('Executions');
    created = true;
    answers[LIST] = list(execution('e-9', NEW));
    // The list alone is read again, as after a start or by itself.
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'failed' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: '' } });
    expect(await executionsTableOnceDrawn('New site')).toBeInTheDocument();
    expect(calls('/dr/plans')).toBeLessThanOrEqual(3);
  });

  it('is not called gone when the plans could not be read', async () => {
    answers['/dr/plans'] = () => json({}, 500);
    render(<DRDashboard />);
    await openTab('Executions');
    expect(await executionsTable().findAllByText(/Name could not be loaded/)).toHaveLength(2);
  });

  it('shows every plan for a link that names none of them', async () => {
    window.history.replaceState(null, '', '/dr#plan=33333333-3333-4333-8333-333333333333');
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    expect(plansTable().getByText('Head office')).toBeInTheDocument();
    expect(plansTable().getByText('Lab')).toBeInTheDocument();
  });
});

describe('a word this page does not know', () => {
  it('is called unknown, not shown as if it were one of its own', async () => {
    answers[LIST] = list(execution('e-1', HQ, { status: 'paused', executionType: 'drill' }));
    render(<DRDashboard />);
    await openTab('Executions');
    expect(executionsTable().getByText('Unknown (paused)')).toBeInTheDocument();
    expect(executionsTable().getByText('Unknown (drill)')).toBeInTheDocument();
  });
});

describe('another organization', () => {
  it.each([
    ['done', () => json({ data: {} })],
    ['refused', () => json({ error: 'server words' }, 409)],
    ['without an answer', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('is told nothing of an archival that ends after it was chosen: %s', async (_case, end) => {
    let settle!: (response: Response | Promise<Response>) => void;
    const view = render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    fireEvent.click(menuOf('Head office').getByRole('menuitem', { name: 'Archive' }));
    const question = within(await screen.findByRole('dialog', { name: 'Archive this plan?' }));
    fetchMock.mockImplementation(async (input, init) => {
      if ((init as RequestInit)?.method === 'DELETE') return new Promise<Response>((resolve) => { settle = resolve; });
      return answers[String(input)]?.() ?? json({}, 404);
    });
    fireEvent.click(question.getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(settle).toBeDefined());
    answers['/dr/plans'] = () => json({ data: [plan(LAB, 'Other customer')] });
    state.orgId = 'org-2';
    view.rerender(<DRDashboard />);
    await waitFor(() => expect(plansTable().getByText('Other customer')).toBeInTheDocument());
    const asked = calls(`/dr/plans/${HQ}`);
    await act(async () => settle(end()));
    expect(showToast).not.toHaveBeenCalled();
    expect(calls(`/dr/plans/${HQ}`)).toBe(asked);
  });

  it('keeps nothing of the former one: no rows, no filter, no late answer, no open question', async () => {
    let late!: (response: Response) => void;
    const view = render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    fireEvent.click(menuOf('Head office').getByRole('menuitem', { name: 'Archive' }));
    answers['/dr/plans'] = () => new Promise<Response>((resolve) => { late = resolve; });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    window.history.replaceState(null, '', `/dr#executions/e-1&plan=${HQ}`);

    answers['/dr/plans'] = () => json({ data: [plan(LAB, 'Other customer')] });
    answers[LIST] = list();
    state.orgId = 'org-2';
    view.rerender(<DRDashboard />);
    await waitFor(() => expect(ownHash()).toBe('#executions'));
    await act(async () => late(json({ data: [plan(HQ, 'Head office')] })));
    await openTab('Plans');
    expect(plansTable().getByText('Other customer')).toBeInTheDocument();
    expect(screen.queryByText('Head office')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls(`${LIST}&planId=${HQ}`)).toBe(0);
  });
});

describe('what the server would refuse for a missing permission is not offered', () => {
  it('offers a reader no change and no start', async () => {
    state.permissions = [{ resource: 'devices', action: 'read' }];
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    for (const name of ['Create Plan', 'Execute']) expect(screen.queryByRole('button', { name })).toBeNull();
    const menu = menuOf('Head office');
    expect(menu.getByRole('menuitem', { name: 'Show executions' })).toBeInTheDocument();
    for (const name of ['Edit', 'Archive']) expect(menu.queryByRole('menuitem', { name })).toBeNull();
  });

  it('says why a plan with a rebuild group cannot be started without the backup permission', async () => {
    state.permissions = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' }];
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    expect(await plansTable().findByText(/needs the backup write permission/)).toBeInTheDocument();
    fireEvent.click(planRow('Head office').getByRole('button', { name: 'Execute' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the start of a run says what it reaches', () => {
  const options = (...devices: Array<[string, string]>) => json({
    data: devices.map(([id, status]) => ({ id, hostname: id, displayName: null, osType: 'linux', status, siteId: null, siteName: null })),
    page: { nextCursor: null, returned: devices.length, total: devices.length, hasMore: false, observedAt: '' },
  });
  const openExecute = async () => {
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    await waitFor(() => expect(planRow('Head office').getByTestId('dr-plan-group-count')).toHaveTextContent('2'));
    fireEvent.click(planRow('Head office').getByRole('button', { name: 'Execute' }));
  };

  it('names the plan, the number of devices and the rehearsal', async () => {
    await openExecute();
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/Rehearsal.*Head office.*3 devices/)).toBeInTheDocument();
    expect(dialog.getByText(/Nothing is restored onto the devices of the plan/)).toBeInTheDocument();
  });

  it('says that the number of devices is not known, before a rehearsal and before archiving', async () => {
    answers[`/dr/plans/${HQ}`] = () => json({}, 500);
    render(<DRDashboard />);
    await screen.findByTestId('dr-plan-groups-failed');
    fireEvent.click(planRow('Head office').getByRole('button', { name: 'Execute' }));
    const start = within(await screen.findByRole('dialog'));
    expect(start.getByText('Rehearsal, plan "Head office". The number of its devices is not known.')).toBeInTheDocument();
    expect(start.getByText(/Nothing is restored onto the devices of the plan/)).toBeInTheDocument();
    fireEvent.click(start.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(menuOf('Head office').getByRole('menuitem', { name: 'Archive' }));
    const archive = within(await screen.findByRole('dialog', { name: 'Archive this plan?' }));
    expect(archive.getByText('Plan "Head office". The number of its devices is not known.')).toBeInTheDocument();
  });

  it('says before a failover how many of the devices are offline', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/devices/options')) return options(['d-1', 'online'], ['d-2', 'offline'], ['d-3', 'offline'], ['d-9', 'offline']);
      if (url === `/dr/plans/${HQ}`) {
        return json({ data: { ...plan(HQ, 'Head office'), groups: [{ id: 'g-1', name: 'One', devices: ['d-1', 'd-2', 'd-3'], restoreConfig: REBUILD }] } });
      }
      return answers[url]?.() ?? json({}, 404);
    });
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    fireEvent.click(planRow('Head office').getByRole('button', { name: 'Execute' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Failover/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('2 of them are offline now.')).toBeInTheDocument();
  });

  it('says so when it cannot tell which devices are offline', async () => {
    answers[`/dr/plans/${HQ}`] = () => json({ data: { ...plan(HQ, 'Head office'), groups: [{ id: 'g-1', name: 'One', devices: ['d-1'], restoreConfig: REBUILD }] } });
    render(<DRDashboard />);
    await screen.findByRole('table', { name: 'Plans' });
    fireEvent.click(planRow('Head office').getByRole('button', { name: 'Execute' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Failover/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(/could not be checked/)).toBeInTheDocument();
  });
});
