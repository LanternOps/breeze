/**
 * Tool Catalog W3 (#5218) PR B — the Flows list; Flows completion W01e (#12438)
 * adds the New flow entry to the manual editor.
 *
 * Pinned behaviours: partner-wide rows carry the shared "All orgs" ScopeBadge,
 * a FAILED load says so rather than claiming the tenant has no flows, and a
 * deployment with the flag off renders the not-found state without ever calling
 * the API.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ listFlows: vi.fn(), getFlow: vi.fn(), startFlowRun: vi.fn() }));
const nav = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo: nav }));
vi.mock('./api', () => api);
const gate = vi.hoisted(() => ({ value: { enabled: true, loaded: true } }));
vi.mock('../../stores/featuresStore', () => ({
  useFlowsGate: () => gate.value,
  useFeaturesStore: (sel: (s: unknown) => unknown) => sel({ loaded: gate.value.loaded, configOk: true, reloading: false }),
}));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  fetchWithAuth,
}));
const perms = vi.hoisted(() => ({ write: true }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => r === 'automations' && a === 'write' && perms.write }),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toast }));
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { ActionError } from '@/lib/runAction';

import FlowsPage from './FlowsPage';

function flow(overrides: Record<string, unknown> = {}) {
  return {
    id: '9f1c0f4e-0000-4000-8000-000000000001',
    slug: 'nightly_offline',
    name: 'Nightly offline report',
    ownerScope: 'organization',
    orgId: 'org-1',
    partnerId: null,
    status: 'draft',
    effectiveTier: 1,
    triggerType: 'schedule',
    definitionVersion: 1,
    updatedAt: '2026-10-20T02:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  gate.value = { enabled: true, loaded: true };
  perms.write = true;
  api.listFlows.mockResolvedValue({ flows: [flow()], total: 1 });
  useAuthStore.setState({
    user: { permissions: [{ resource: 'automations', action: 'write' }, { resource: 'automations', action: 'delete' }] },
  } as never);
});

describe('FlowsPage', () => {
  it('renders rows linking to the detail page, without a preview notice', async () => {
    render(<FlowsPage />);
    const row = await screen.findByTestId('flow-table-row-9f1c0f4e-0000-4000-8000-000000000001');
    expect(row.textContent).toContain('Nightly offline report');
    expect(row.querySelector('a')?.getAttribute('href')).toBe('/flows/9f1c0f4e-0000-4000-8000-000000000001');
    expect(screen.queryByTestId('flow-preview-notice')).toBeNull();
    expect(screen.queryByTestId('flow-empty')).toBeNull();
  });

  it('shows the shared partner-wide ("All orgs") scope badge for a partner-wide flow', async () => {
    api.listFlows.mockResolvedValue({
      flows: [flow({ id: 'f-partner', ownerScope: 'partner', orgId: null, partnerId: 'p-1' })],
      total: 1,
    });
    render(<FlowsPage />);
    await screen.findByTestId('flow-table-row-f-partner');
    const badges = screen.getAllByTestId('scope-badge');
    expect(badges.length).toBeGreaterThan(0);
    expect(badges[0].textContent).toMatch(/partner-wide/i);
  });

  it('badges a flow whose runs are being refused, and links the flow limits page (W05 #5220)', async () => {
    api.listFlows.mockResolvedValue({
      flows: [flow({ id: 'f-capped', lastAdmissionRefusal: { at: '2026-10-25T02:00:00.000Z', code: 'flow_monthly_cap_reached' } }), flow({ id: 'f-ok' })],
      total: 2,
    });
    render(<FlowsPage />);
    expect((await screen.findAllByTestId('flow-refused-f-capped')).length).toBeGreaterThan(0);
    expect(screen.queryAllByTestId('flow-refused-f-ok')).toHaveLength(0);
    expect(screen.getByTestId('flows-limits-link').getAttribute('href')).toBe('/settings/flow-limits');
  });

  it('shows the empty state only when the tenant genuinely has none', async () => {
    api.listFlows.mockResolvedValue({ flows: [], total: 0 });
    render(<FlowsPage />);
    expect(await screen.findByTestId('flow-empty')).toBeTruthy();
    expect(screen.queryByTestId('flow-error')).toBeNull();
  });

  // #12310: a new partner could not tell what Flows is or how to make one.
  it('the empty state says what a flow is, how to make one, and where Jobs are', async () => {
    api.listFlows.mockResolvedValue({ flows: [], total: 0 });
    render(<FlowsPage />);
    const empty = await screen.findByTestId('flow-empty');
    expect(empty.textContent).toMatch(/follows the same way on every run/i);
    expect(empty.textContent).toMatch(/Build one with New flow, ask Breeze AI to draft it/);
    expect(empty.textContent).toMatch(/move an existing job/i);
    expect(empty.querySelector('a[data-testid="flow-empty-jobs-link"]')?.getAttribute('href')).toBe('/jobs');
  });

  it('New flow links /flows/new with write access only', async () => {
    const { unmount } = render(<FlowsPage />);
    await screen.findByTestId('flow-table-row-9f1c0f4e-0000-4000-8000-000000000001');
    const link = screen.getByTestId('flows-new');
    expect(link.getAttribute('href')).toBe('/flows/new');
    expect(link.textContent).toBe('New flow');
    unmount();

    perms.write = false;
    render(<FlowsPage />);
    await screen.findByTestId('flow-table-row-9f1c0f4e-0000-4000-8000-000000000001');
    expect(screen.queryByTestId('flows-new')).toBeNull();
  });

  it('a FAILED load says so instead of claiming there are no flows', async () => {
    api.listFlows.mockRejectedValue(new Error('network'));
    render(<FlowsPage />);
    expect(await screen.findByTestId('flow-state-error')).toBeTruthy();
    expect(screen.queryByTestId('flow-empty')).toBeNull();
  });

  it.each([
    ['a server fault', new ActionError('boom', 500)],
    ['a network error', new TypeError('Failed to fetch')],
  ])('%s offers a Retry that reads the list again', async (_name, failure) => {
    api.listFlows.mockRejectedValueOnce(failure).mockResolvedValue({ flows: [flow()], total: 1 });
    render(<FlowsPage />);
    const state = await screen.findByTestId('flow-state-error');
    // The list's own words, made when they are drawn: a sentence made at the failure would keep its language.
    expect(state).toHaveTextContent('The list could not be loaded');
    fireEvent.click(within(state).getByRole('button'));
    expect((await screen.findAllByTestId(/^flow-table-row-/)).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('flow-state-error')).toBeNull();
    expect(api.listFlows).toHaveBeenCalledTimes(2);
  });

  it('a refusal says that access is missing, not that the load failed, and offers no Retry', async () => {
    api.listFlows.mockRejectedValue(new ActionError('no', 403, undefined, { error: 'no' }));
    render(<FlowsPage />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-state-error')).toBeNull();
    expect(screen.queryByTestId('flow-empty')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('renders the not-found state and makes no request when the flag is off', () => {
    gate.value = { enabled: false, loaded: true };
    render(<FlowsPage />);
    expect(screen.getByTestId('flow-not-found')).toBeTruthy();
    expect(api.listFlows).not.toHaveBeenCalled();
  });
});

describe('FlowsPage — a flow with several triggers (#13824)', () => {
  it('lists every trigger kind', async () => {
    api.listFlows.mockResolvedValue({ flows: [flow({ triggerTypes: ['schedule', 'event'] })], total: 1 });
    render(<FlowsPage />);
    expect((await screen.findAllByText('Schedule, Event')).length).toBeGreaterThan(0);
  });

  it('says that this version does not know a start, not its raw word (#15671)', async () => {
    api.listFlows.mockResolvedValue({ flows: [flow({ triggerTypes: ['schedule', 'once'] })], total: 1 });
    render(<FlowsPage />);
    expect((await screen.findAllByText('Schedule, A start this version does not know')).length).toBeGreaterThan(0);
  });
});

describe('FlowsPage — the shared list (#14661)', () => {
  it('pages on the server through GET /flows limit and offset', async () => {
    render(<FlowsPage />);
    await screen.findByTestId('flow-table-row-9f1c0f4e-0000-4000-8000-000000000001');
    expect(api.listFlows).toHaveBeenCalledWith(expect.objectContaining({ limit: expect.any(Number), offset: 0 }));
  });

  it('ticking a draft offers Enable and Delete draft in the bar, and Delete draft confirms before sending the listed version', async () => {
    fetchWithAuth.mockResolvedValue(
      new Response(JSON.stringify({ batchId: 'b', total: 1, succeeded: 1, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [] }), { status: 200 }),
    );
    api.listFlows.mockResolvedValue({ flows: [flow({ definitionVersion: 4 })], total: 1 });
    const user = userEvent.setup();
    render(<FlowsPage />);
    await screen.findByTestId('flow-table-row-9f1c0f4e-0000-4000-8000-000000000001');
    await user.click(screen.getByTestId('flow-table-select-9f1c0f4e-0000-4000-8000-000000000001'));
    expect(screen.getByTestId('flow-bulk-action-enable')).toBeTruthy();
    await user.click(screen.getByTestId('flow-bulk-action-delete_draft'));
    expect(fetchWithAuth).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId('flow-delete-draft-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(JSON.parse(fetchWithAuth.mock.calls[0]![1].body)).toEqual({
      action: 'delete_draft',
      items: [{ id: '9f1c0f4e-0000-4000-8000-000000000001', expectedVersion: 4 }],
    });
  });

  it('Enable in the row menu opens the enable dialog of the record and sends nothing by itself', async () => {
    const id = '9f1c0f4e-0000-4000-8000-000000000001';
    api.getFlow.mockResolvedValue({
      flow: {
        ...flow({ effectiveTier: 3 }),
        definition: { version: 1, name: 'n', inputs: [], trigger: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }, steps: [] },
        preApprovalEligibility: { fix: { eligible: true } },
        preApprovedStepIds: [],
      },
      validation: { valid: true, effectiveTier: 3, issues: [], steps: [{ id: 'fix', tool: 'run_script', tier: 3 }] },
    });
    const user = userEvent.setup();
    render(<FlowsPage />);
    await screen.findByTestId(`flow-table-row-${id}`);
    await user.click(screen.getAllByRole('button', { name: /Nightly offline report/ })[0]!);
    await user.click(await screen.findByTestId(new RegExp(`action-enable-${id}`)));
    expect(await screen.findByTestId('flow-enable-preapprove-fix')).toBeInTheDocument();
    expect(api.getFlow).toHaveBeenCalledWith(id);
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});

describe('FlowsPage — what a row offers', () => {
  const id = '9f1c0f4e-0000-4000-8000-000000000001';
  const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
    await screen.findByTestId(`flow-table-row-${id}`);
    await user.click(screen.getAllByRole('button', { name: /Nightly offline report/ })[0]!);
  };
  const item = (action: string) => screen.queryByTestId(new RegExp(`action-${action}-${id}$`));
  const record = (over: Record<string, unknown> = {}, definition: Record<string, unknown> = { version: 1, name: 'n', inputs: [], trigger: { type: 'manual' }, steps: [] }) => ({
    flow: { ...flow({ status: 'enabled', ...over }), definition, preApprovalEligibility: {}, preApprovedStepIds: [] },
    validation: { valid: true, effectiveTier: 1, issues: [], steps: [] },
  });

  it('Edit opens the editor and View runs the Runs tab of this flow', async () => {
    const user = userEvent.setup();
    render(<FlowsPage />);
    await openMenu(user);
    expect(item('edit')).toHaveAttribute('href', `/flows/${id}/edit`);
    expect(item('runs')).toHaveTextContent('View runs');
    expect(item('runs')).toHaveAttribute('href', `/flows/${id}#runs`);
  });

  it('Run now asks in the dialog of the record, names the flow, and sends nothing before Start run', async () => {
    api.listFlows.mockResolvedValue({ flows: [flow({ status: 'enabled' })], total: 1 });
    api.getFlow.mockResolvedValue(record());
    api.startFlowRun.mockResolvedValue({ runId: 'r-9', duplicate: false });
    const user = userEvent.setup();
    render(<FlowsPage />);
    await openMenu(user);
    await user.click(item('run_now')!);
    expect(await screen.findByTestId('flow-run-dialog')).toHaveTextContent('Nightly offline report');
    expect(api.startFlowRun).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('flow-run-submit'));
    expect(api.startFlowRun).toHaveBeenCalledExactlyOnceWith(id, { inputs: {} });
    await waitFor(() => expect(nav).toHaveBeenLastCalledWith('/flows/runs/r-9'));
  });

  it('a draft cannot be run, and the row says why', async () => {
    const user = userEvent.setup();
    render(<FlowsPage />);
    await openMenu(user);
    expect(item('run_now')).toHaveAttribute('aria-disabled', 'true');
    expect(item('run_now')).toHaveTextContent('Not enabled');
  });

  it('an older flow that only its trigger starts opens no dialog', async () => {
    api.listFlows.mockResolvedValue({ flows: [flow({ status: 'enabled' })], total: 1 });
    api.getFlow.mockResolvedValue(record({}, { version: 1, name: 'n', inputs: [], trigger: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }, steps: [] }));
    const user = userEvent.setup();
    render(<FlowsPage />);
    await openMenu(user);
    await user.click(item('run_now')!);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/does not run manually/) })));
    expect(screen.queryByTestId('flow-run-dialog')).toBeNull();
  });

  it('without write access a row offers neither Edit nor Run now, but the runs', async () => {
    perms.write = false;
    useAuthStore.setState({ user: { permissions: [{ resource: 'automations', action: 'read' }] } } as never);
    const user = userEvent.setup();
    render(<FlowsPage />);
    await openMenu(user);
    expect(item('runs')).toBeInTheDocument();
    expect(item('edit')).toBeNull();
    expect(item('run_now')).toBeNull();
  });

  it('a flow for all organizations is not offered for editing to someone who may not change it', async () => {
    api.listFlows.mockResolvedValue({ flows: [flow({ ownerScope: 'partner', orgId: null, partnerId: 'p-1' })], total: 1 });
    const user = userEvent.setup();
    render(<FlowsPage />);
    await openMenu(user);
    expect(item('open')).toBeInTheDocument();
    expect(item('edit')).toBeNull();
  });

  describe('Run now, when its answer is late', () => {
    const other = 'f-other';
    const openLate = async () => {
      api.listFlows.mockResolvedValue({ flows: [flow({ status: 'enabled' }), flow({ id: other, name: 'Other flow', status: 'enabled' })], total: 2 });
      let answer!: () => void;
      api.getFlow.mockReturnValue(new Promise((resolve) => { answer = () => resolve(record()); }));
      const user = userEvent.setup();
      render(<FlowsPage />);
      await openMenu(user);
      await user.click(item('run_now')!);
      await user.click(screen.getAllByRole('button', { name: /Other flow/ })[0]!);
      return { user, answer: () => act(async () => answer()) };
    };

    it('opens no second dialog over the question about another flow', async () => {
      const { user, answer } = await openLate();
      await user.click(screen.getByTestId(new RegExp(`action-disable-${other}$`)));
      expect(screen.getByTestId('flow-disable-confirm')).toBeInTheDocument();
      await answer();
      expect(screen.queryByTestId('flow-run-dialog')).toBeNull();
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
    });

    it('opens nothing while the page goes to another flow', async () => {
      const { user, answer } = await openLate();
      await user.click(screen.getByTestId(new RegExp(`action-edit-${other}$`)));
      await answer();
      expect(screen.queryByTestId('flow-run-dialog')).toBeNull();
    });
  });

  it('a change of the organization while the start is under way keeps the dialog for its answer, and sends once', async () => {
    api.listFlows.mockResolvedValue({ flows: [flow({ status: 'enabled' })], total: 1 });
    api.getFlow.mockResolvedValue(record());
    let refuse!: () => void;
    api.startFlowRun.mockReturnValue(new Promise((_, reject) => { refuse = () => reject(new ActionError('x', 409, undefined, { error: 'not_enabled' })); }));
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'First org', status: 'active' }, { id: 'org-2', name: 'Second org', status: 'active' }] } as never);
    const user = userEvent.setup();
    render(<FlowsPage />);
    await openMenu(user);
    await user.click(item('run_now')!);
    await user.click(await screen.findByTestId('flow-run-submit'));
    await act(async () => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    expect(screen.getByTestId('flow-run-dialog')).toHaveTextContent('First org');
    await act(async () => refuse());
    expect(screen.getByTestId('flow-run-not-enabled')).toBeInTheDocument();
    expect(api.startFlowRun).toHaveBeenCalledOnce();
    // Answered: the next change of the list takes it away.
    await act(async () => useOrgStore.setState({ currentOrgId: 'org-1' } as never));
    expect(screen.queryByTestId('flow-run-dialog')).toBeNull();
  });
});
