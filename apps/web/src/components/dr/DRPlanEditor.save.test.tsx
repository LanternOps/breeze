import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DRPlanEditor from './DRPlanEditor';
import DRDashboard from './DRDashboard';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null }),
  getOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null }),
}));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest: vi.fn() }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { id: 'user-me', permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const deviceOptions = {
  data: [{ id: 'd-1', hostname: 'srv-01', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }],
  page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' },
};

const group = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `group-${n}`,
  name: `Tier ${n}`,
  sequence: n - 1,
  dependsOnGroupId: null,
  devices: ['d-1'],
  estimatedDurationMinutes: 30,
  restoreConfig: { commandType: 'hyperv_restore' },
  ...extra,
});
const plan = (groups: unknown[] = [group(1)], extra: Record<string, unknown> = {}) => ({
  id: 'plan-1', name: 'Plan A', description: 'What it covers', status: 'draft',
  rpoTargetMinutes: 60, rtoTargetMinutes: 240, createdAt: '2026-03-29T00:00:00.000Z', updatedAt: '2026-03-29T00:00:00.000Z',
  groups, ...extra,
});

type Handler = (method: string, body: any) => Response | Promise<Response>;
type Call = { method: string; url: string; body: any };
/** Routes by exact path; records every write in order. */
function serve(handlers: Record<string, Handler>): Call[] {
  const writes: Call[] = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.startsWith('/devices/options')) return json(deviceOptions);
    if (method !== 'GET') writes.push({ method, url, body });
    const handler = handlers[url.split('?')[0]!];
    return handler ? handler(method, body) : json({ error: 'not found' }, 404);
  });
  return writes;
}

const saveButton = () => screen.getByText('Save plan').closest('button')!;
async function save() {
  await waitFor(() => expect(saveButton()).not.toBeDisabled());
  fireEvent.click(saveButton());
}

/** Fill the last group card of the form. */
async function fillGroup(index: number, name: string) {
  const card = () => screen.getAllByRole('article')[index]!;
  fireEvent.change(within(card()).getByPlaceholderText('Core services'), { target: { value: name } });
  fireEvent.change(within(card()).getByTestId('dr-group-step-type'), { target: { value: 'hyperv_restore' } });
  const row = await within(card()).findByText('srv-01');
  fireEvent.click(row.closest('label')!.querySelector('input')!);
}

const dependencySelect = (index: number) =>
  within(screen.getAllByRole('article')[index]!).getByLabelText('Dependency') as HTMLSelectElement;

beforeEach(() => {
  window.location.hash = '';
});

describe('saving a new recovery plan (#14917 F1)', () => {
  it('sends the plan and all its groups in one request', async () => {
    const writes = serve({ '/dr/plans': () => json({ data: { id: 'plan-1' } }, 201) });
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(await screen.findByLabelText('Plan name'), { target: { value: 'Head office' } });
    fireEvent.change(screen.getByLabelText('RPO target'), { target: { value: '' } });
    await fillGroup(0, 'Tier 1');
    fireEvent.click(screen.getByRole('button', { name: /add group/i }));
    await fillGroup(1, 'Tier 2');
    fireEvent.change(dependencySelect(1), { target: { value: dependencySelect(1).options[1]!.value } });
    await save();

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      method: 'POST',
      url: '/dr/plans',
      body: {
        name: 'Head office', description: null, rpoTargetMinutes: null, rtoTargetMinutes: 240,
        groups: [
          { name: 'Tier 1', sequence: 0, dependsOnIndex: null, devices: ['d-1'], estimatedDurationMinutes: null, restoreConfig: { commandType: 'hyperv_restore' } },
          { name: 'Tier 2', sequence: 1, dependsOnIndex: 0, devices: ['d-1'] },
        ],
      },
    });
    expect(writes[0]!.body.groups[1]).not.toHaveProperty('dependsOnGroupId');
  });

  it('keeps the form after a refusal, and the next save makes the one plan', async () => {
    let refuse = true;
    const writes = serve({
      '/dr/plans': (method) => {
        if (method === 'GET') return json({ data: [] });
        return refuse ? json({ error: 'group refused' }, 400) : json({ data: { id: 'plan-1' } }, 201);
      },
      '/dr/executions': () => json({ data: [] }),
    });
    render(<DRDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create Plan' }));
    fireEvent.change(await screen.findByLabelText('Plan name'), { target: { value: 'Head office' } });
    await fillGroup(0, 'Tier 1');
    await save();

    expect(await screen.findByText('group refused')).toBeInTheDocument();
    expect((screen.getByLabelText('Plan name') as HTMLInputElement).value).toBe('Head office');

    refuse = false;
    await save();
    await waitFor(() => expect(screen.queryByLabelText('Plan name')).toBeNull());
    expect(writes.map((call) => `${call.method} ${call.url}`)).toEqual(['POST /dr/plans', 'POST /dr/plans']);
  });
});

describe('saving changes to a recovery plan (#14917 F1, F2)', () => {
  it('keeps the editor open on the plan when one group fails, and then writes only what is missing', async () => {
    let failSecond = true;
    const writes = serve({
      '/dr/plans': () => json({ data: [plan()] }),
      '/dr/executions': () => json({ data: [] }),
      '/dr/plans/plan-1': () => json({ data: plan() }),
      '/dr/plans/plan-1/groups/group-1': () => json({ data: group(1) }),
      '/dr/plans/plan-1/groups/new-2': () => json({ data: group(2, { id: 'new-2' }) }),
      '/dr/plans/plan-1/groups': (_method, body) => {
        if (body.name === 'Tier 2') return json({ data: { id: 'new-2' } }, 201);
        return failSecond ? json({ error: 'third refused' }, 400) : json({ data: { id: 'new-3' } }, 201);
      },
    });
    render(<DRDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: /Plan A/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.change(await screen.findByLabelText('Plan name'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: /add group/i }));
    await fillGroup(1, 'Tier 2');
    fireEvent.click(screen.getByRole('button', { name: /add group/i }));
    await fillGroup(2, 'Tier 3');
    await save();

    expect(await screen.findByText(/Part of this plan was saved.*third refused/i)).toBeInTheDocument();
    await waitFor(() => expect(saveButton()).not.toBeDisabled());
    expect((screen.getByLabelText('Plan name') as HTMLInputElement).value).toBe('Renamed');
    expect(screen.getAllByRole('article')).toHaveLength(3);

    failSecond = false;
    await save();
    await waitFor(() => expect(screen.queryByLabelText('Plan name')).toBeNull());
    const created = writes.filter((call) => call.method === 'POST').map((call) => call.body.name);
    // Tier 2 exists after the first save and has not changed since: it is never made twice, nor written again.
    expect(created).toEqual(['Tier 2', 'Tier 3', 'Tier 3']);
    expect(writes.some((call) => call.url.endsWith('/groups/new-2'))).toBe(false);
  });

  it('does not remove a group a second time after a save that failed later', async () => {
    let refuse = true;
    const writes = serve({
      '/dr/plans/plan-1': () => json({ data: plan([group(1), group(2), group(3)]) }),
      '/dr/plans/plan-1/groups/group-1': () => json({ data: group(1) }),
      '/dr/plans/plan-1/groups/group-2': () => (refuse ? json({ error: 'busy' }, 409) : json({ success: true })),
      '/dr/plans/plan-1/groups/group-3': () => json({ success: true }),
    });
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    await screen.findByLabelText('Plan name');
    fireEvent.click(screen.getAllByRole('button', { name: /remove (recovery )?group/i })[2]!);
    fireEvent.click(screen.getAllByRole('button', { name: /remove (recovery )?group/i })[1]!);
    await save();
    await screen.findByText(/busy/);
    refuse = false;
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    const removed = writes.filter((call) => call.method === 'DELETE').map((call) => call.url.split('/').pop());
    // The last group goes first, so none is removed while another still depends on it.
    expect(removed).toEqual(['group-3', 'group-2', 'group-2']);
  });

  it('counts a group that is already gone as removed', async () => {
    serve({
      '/dr/plans/plan-1': () => json({ data: plan([group(1), group(2)]) }),
      '/dr/plans/plan-1/groups/group-1': () => json({ data: group(1) }),
      '/dr/plans/plan-1/groups/group-2': () => json({ error: 'Group not found' }, 404),
    });
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(2));
    fireEvent.click(within(screen.getAllByRole('article')[1]!).getByRole('button', { name: /remove/i }));
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('cannot be closed while it is being saved', async () => {
    let answer!: (response: Response) => void;
    serve({
      '/dr/plans/plan-1': (method) =>
        (method === 'GET' ? json({ data: plan() }) : new Promise<Response>((resolve) => { answer = resolve; })),
      '/dr/plans/plan-1/groups/group-1': () => json({ data: group(1) }),
    });
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId="plan-1" onClose={onClose} onSaved={onSaved} />);
    await screen.findByDisplayValue('Plan A');
    await save();
    await waitFor(() => expect(answer).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    // The dialog listens on its own panel, where the focus is.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    answer(json({ data: plan() }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('clears an emptied description, target, dependency and duration', async () => {
    const writes = serve({
      '/dr/plans/plan-1': () => json({ data: plan([group(1), group(2, { dependsOnGroupId: 'group-1' })]) }),
      '/dr/plans/plan-1/groups/group-1': () => json({ data: group(1) }),
      '/dr/plans/plan-1/groups/group-2': () => json({ data: group(2) }),
    });
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(await screen.findByLabelText('Description'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('RPO target'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('RTO target'), { target: { value: '' } });
    expect(dependencySelect(1).value).toBe('group-1');
    fireEvent.change(dependencySelect(1), { target: { value: '' } });
    fireEvent.change(within(screen.getAllByRole('article')[1]!).getByPlaceholderText('45'), { target: { value: '' } });
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    expect(writes.find((call) => call.url === '/dr/plans/plan-1')!.body).toMatchObject({
      description: null, rpoTargetMinutes: null, rtoTargetMinutes: null,
    });
    expect(writes.find((call) => call.url.endsWith('/group-2'))!.body).toMatchObject({
      dependsOnGroupId: null, estimatedDurationMinutes: null,
    });
  });

  it('writes the status only when it was changed here, so a plan archived meanwhile stays archived', async () => {
    const writes = serve({ '/dr/plans/plan-1': () => json({ data: plan() }) });
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(await screen.findByLabelText('Description'), { target: { value: 'Corrected' } });
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(writes[0]!.body).toMatchObject({ description: 'Corrected' });
    expect(writes[0]!.body).not.toHaveProperty('status');

    fireEvent.change(screen.getByDisplayValue('Draft'), { target: { value: 'active' } });
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
    expect(writes[1]!.body).toMatchObject({ status: 'active' });
  });

  it('drops the dependency on a group that is removed', async () => {
    const writes = serve({
      '/dr/plans/plan-1': () => json({ data: plan([group(1), group(2, { dependsOnGroupId: 'group-1' })]) }),
      '/dr/plans/plan-1/groups/group-1': () => json({ success: true }),
      '/dr/plans/plan-1/groups/group-2': () => json({ data: group(2) }),
    });
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    await screen.findByLabelText('Plan name');
    fireEvent.click(screen.getAllByRole('button', { name: /remove (recovery )?group/i })[0]!);
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(writes.map((call) => `${call.method} ${call.url.split('/').pop()}`)).toEqual([
      'PATCH plan-1', 'PATCH group-2', 'DELETE group-1',
    ]);
    expect(writes[1]!.body.dependsOnGroupId).toBeNull();
  });
});

describe('a recovery plan that cannot be read (#14917 F6)', () => {
  it('shows no form and no Save until the plan is read', async () => {
    let broken = true;
    serve({
      '/dr/plans/plan-1': () => json({ data: plan() }),
      '/dr/plans/plan-2': () => (broken ? json({}, 500) : json({ data: plan([group(1)], { id: 'plan-2', name: 'Plan B' }) })),
    });
    const props = { onClose: vi.fn(), onSaved: vi.fn() };
    const view = render(<DRPlanEditor open planId="plan-1" {...props} />);
    expect(((await screen.findByLabelText('Plan name')) as HTMLInputElement).value).toBe('Plan A');
    await waitFor(() => expect(saveButton()).not.toBeDisabled());

    view.rerender(<DRPlanEditor open planId="plan-2" {...props} />);
    expect(screen.queryByDisplayValue('Plan A')).toBeNull();
    expect(await screen.findByText('This recovery plan could not be loaded.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Plan name')).toBeNull();
    expect(saveButton()).toBeDisabled();

    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByDisplayValue('Plan B')).toBeInTheDocument();
  });
});
