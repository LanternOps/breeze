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
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select({ user: { id: 'user-me', permissions: [{ resource: '*', action: '*' }] } }), {
    getState: () => ({ user: { id: 'user-me', permissions: [{ resource: '*', action: '*' }] }, updateUser: () => {} }),
  }),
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
  const row = await within(card()).findByText('srv-01');
  fireEvent.click(row.closest('label')!.querySelector('input')!);
  // The step that needs no recovery source (#11822). It lists the devices again, as rebuild hosts.
  fireEvent.change(within(card()).getByTestId('dr-group-step-type'), { target: { value: 'BARE_METAL_REBUILD' } });
}

const dependencySelect = (index: number) =>
  within(screen.getAllByRole('article')[index]!).getByLabelText('Dependency') as HTMLSelectElement;

beforeEach(() => {
  window.location.hash = '';
});

describe('saving a new recovery plan (#14917 F1)', () => {
  it('sends the plan and all its groups in one request', async () => {
    const writes = serve({ '/dr/plans': () => json({ data: { id: 'plan-1', groups: [group(1), group(2)] } }, 201) });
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
          { name: 'Tier 1', sequence: 0, dependsOnIndex: null, devices: ['d-1'], estimatedDurationMinutes: null, restoreConfig: { commandType: 'BARE_METAL_REBUILD' } },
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
        return refuse ? json({ error: 'group refused' }, 400) : json({ data: { id: 'plan-1', groups: [group(1)] } }, 201);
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

describe('a server that saves the plan but not its groups', () => {
  it('says so, and the next save adds the groups to that plan instead of making a second one', async () => {
    const writes = serve({
      '/dr/plans': () => json({ data: { id: 'plan-1', name: 'Head office' } }, 201),
      '/dr/plans/plan-1': () => json({ data: plan([]) }),
      '/dr/plans/plan-1/groups': () => json({ data: { id: 'group-1' } }, 201),
    });
    const [onSaved, onPartialSave] = [vi.fn(), vi.fn()];
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={onSaved} onPartialSave={onPartialSave} />);
    fireEvent.change(await screen.findByLabelText('Plan name'), { target: { value: 'Head office' } });
    await fillGroup(0, 'Tier 1');
    await save();
    expect(await screen.findByText(/The plan was saved without its groups/)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onPartialSave).toHaveBeenCalled();
    expect(screen.getByDisplayValue('Tier 1')).toBeInTheDocument();

    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(writes.map((call) => `${call.method} ${call.url}`)).toEqual(['POST /dr/plans', 'PATCH /dr/plans/plan-1', 'POST /dr/plans/plan-1/groups']);
    expect(writes[2]!.body).toMatchObject({ name: 'Tier 1', devices: ['d-1'] });
  });

  it('adds nothing twice when the groups were saved and only the answer left them out', async () => {
    const writes: Call[] = serve({
      '/dr/plans': () => json({ data: { id: 'plan-1' } }, 201),
      '/dr/plans/plan-1': () => json({ data: plan([group(1, { estimatedDurationMinutes: null, restoreConfig: writes[0]!.body.groups[0].restoreConfig })]) }),
    });
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={onSaved} />);
    fireEvent.change(await screen.findByLabelText('Plan name'), { target: { value: 'Head office' } });
    await fillGroup(0, 'Tier 1');
    await save();
    await screen.findByText(/The plan was saved without its groups/);
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(writes.map((call) => call.method)).toEqual(['POST', 'PATCH']);
  });
});

describe('a save that got no answer', () => {
  const lost = (): Response => { throw new TypeError('Failed to fetch'); };
  const open = async () => {
    const [onSaved, onPartialSave] = [vi.fn(), vi.fn()];
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} onPartialSave={onPartialSave} />);
    await screen.findByLabelText('Plan name');
    return { onSaved, onPartialSave };
  };
  const setStatus = (value: string) => fireEvent.change(screen.getByLabelText('Status'), { target: { value } });

  it('sends Archived although the form knew it as archived, when the lost save had activated the plan', async () => {
    let stored = 'archived';
    let answers = false;
    const writes = serve({
      '/dr/plans/plan-1': (method, body) => {
        if (method === 'GET') return json({ data: plan([group(1)], { status: stored }) });
        stored = body.status ?? stored;
        return answers ? json({ data: plan() }) : lost();
      },
    });
    const { onSaved, onPartialSave } = await open();
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Typed' } });
    setStatus('active');
    await save();
    expect(await screen.findByText(/No answer came.*What you entered is kept/)).toBeInTheDocument();
    expect(onPartialSave).toHaveBeenCalled();

    answers = true;
    setStatus('archived');
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(stored).toBe('archived');
    expect(writes.at(-1)!.body).toMatchObject({ status: 'archived', description: 'Typed' });
  });

  it('does not take back a status that somebody else has set meanwhile', async () => {
    let stored = 'draft';
    let answers = false;
    const writes = serve({
      '/dr/plans/plan-1': (method) => (method === 'GET' ? json({ data: plan([group(1)], { status: stored }) }) : answers ? json({ data: plan() }) : lost()),
    });
    const { onSaved } = await open();
    await save();
    await screen.findByText(/No answer came/);
    stored = 'archived';
    answers = true;
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(writes.at(-1)!.body).not.toHaveProperty('status');
  });

  it('makes a group once whose creation was not answered', async () => {
    const groupsNow: unknown[] = [group(1)];
    const writes = serve({
      '/dr/plans/plan-1': () => json({ data: plan(groupsNow) }),
      '/dr/plans/plan-1/groups': (_method, body) => { groupsNow.push(group(2, { ...body, id: 'new-2', estimatedDurationMinutes: null })); return lost(); },
      '/dr/plans/plan-1/groups/new-2': () => json({ data: {} }),
    });
    const { onSaved } = await open();
    fireEvent.click(screen.getByRole('button', { name: /add group/i }));
    await fillGroup(1, 'Tier 2');
    await save();
    await screen.findByText(/No answer came/);
    // One that somebody else added in the meantime is left alone.
    groupsNow.push(group(3, { name: 'Theirs' }));
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(writes.filter((call) => call.url.includes('/groups')).map((call) => call.method)).toEqual(['POST']);
  });

  it('sends nothing while the stored plan cannot be read, and keeps the form', async () => {
    let readable = true;
    const writes = serve({
      '/dr/plans/plan-1': (method) => (method === 'GET' ? (readable ? json({ data: plan() }) : json({}, 500)) : lost()),
    });
    await open();
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Typed' } });
    await save();
    await screen.findByText(/No answer came/);
    readable = false;
    await save();
    expect(await screen.findByText(/stored plan could not be read.*Nothing was sent/)).toBeInTheDocument();
    expect(screen.getByLabelText('Description')).toHaveValue('Typed');
    expect(writes).toHaveLength(1);
  });

  it('does not say that a new plan failed, and points to the list', async () => {
    serve({ '/dr/plans': lost });
    const onPartialSave = vi.fn();
    render(<DRPlanEditor open planId={null} onClose={vi.fn()} onSaved={vi.fn()} onPartialSave={onPartialSave} />);
    fireEvent.change(await screen.findByLabelText('Plan name'), { target: { value: 'Head office' } });
    await fillGroup(0, 'Tier 1');
    await save();
    expect(await screen.findByText(/No answer came.*The plan may have been created/)).toBeInTheDocument();
    expect(onPartialSave).toHaveBeenCalled();
  });
});

describe('a group that depends on a group that runs later', () => {
  const wrong = () => plan([group(1, { dependsOnGroupId: 'group-2' }), group(2)]);
  const open = async (groups: () => unknown) => {
    const stored = groups;
    const writes = serve({
      '/dr/plans/plan-1': () => json({ data: stored() }),
      ...Object.fromEntries([1, 2, 3, 4].map((n) => [`/dr/plans/plan-1/groups/group-${n}`, () => json({ data: {} })])),
    });
    const onSaved = vi.fn();
    render(<DRPlanEditor open planId="plan-1" onClose={vi.fn()} onSaved={onSaved} />);
    await screen.findByLabelText('Plan name');
    return { writes, onSaved };
  };
  const move = (index: number, name: string) => fireEvent.click(screen.getAllByRole('button', { name })[index]!);

  it('opens, says what is wrong at the group, and is not saved until it is right', async () => {
    const { writes, onSaved } = await open(wrong);
    expect(dependencySelect(0)).toHaveValue('group-2');
    expect(within(screen.getAllByRole('article')[0]!).getByText(/"Tier 1" depends on "Tier 2", which runs after it/)).toBeInTheDocument();
    await save();
    await waitFor(() => expect(screen.getAllByText(/"Tier 1" depends on "Tier 2"/)).toHaveLength(2));
    expect(writes).toEqual([]);

    // Moved into the right order, the dependency stays.
    move(1, 'Move group up');
    expect(screen.queryByText(/which runs after it/)).toBeInTheDocument(); // the message of the refused save
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(writes.slice(1).map((call) => [call.url.split('/').pop(), call.body])).toEqual([['group-2', { sequence: 0 }], ['group-1', { sequence: 1 }]]);
  });

  it('shows a dependency between groups of one order number, which is fine', async () => {
    await open(() => plan([group(1, { sequence: 0, dependsOnGroupId: 'group-2' }), group(2, { sequence: 0 })]));
    expect(screen.queryByText(/which runs after it/)).toBeNull();
    expect(screen.getAllByPlaceholderText('Core services').map((input) => (input as HTMLInputElement).value)).toEqual(['Tier 2', 'Tier 1']);
  });

  // The server checks each write against what is stored at that moment.
  it('writes a new order so that no group is ever stored before the one it depends on', async () => {
    const orders = new Map([['group-1', { sequence: 0, dep: null as string | null }], ['group-2', { sequence: 1, dep: 'group-1' as string | null }],
      ['group-3', { sequence: 2, dep: null }], ['group-4', { sequence: 3, dep: null }]]);
    const { writes, onSaved } = await open(() => plan([group(1), group(2, { dependsOnGroupId: 'group-1' }), group(3), group(4)]));
    // Tier 1 and its dependent Tier 2 go behind the other two.
    for (const [index, times] of [[1, 2], [0, 2]] as const) for (let n = 0; n < times; n += 1) move(index + n, 'Move group down');
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    for (const { url, body } of writes.slice(1)) {
      const at = orders.get(url.split('/').pop()!)!;
      if (body.sequence !== undefined) at.sequence = body.sequence;
      if (body.dependsOnGroupId !== undefined) at.dep = body.dependsOnGroupId;
      for (const { sequence, dep } of orders.values()) if (dep) expect(orders.get(dep)!.sequence).toBeLessThanOrEqual(sequence);
    }
    expect(Object.fromEntries([...orders].map(([id, order]) => [id, order.sequence]))).toEqual({ 'group-3': 0, 'group-4': 1, 'group-1': 2, 'group-2': 3 });
    expect(orders.get('group-2')!.dep).toBe('group-1');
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
