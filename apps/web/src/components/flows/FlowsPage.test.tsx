/**
 * Tool Catalog W3 (#5218) PR B — the Flows list; Flows completion W01e (#12438)
 * adds the New automation entry to the manual editor.
 *
 * Pinned behaviours: partner-wide rows carry the shared "All orgs" ScopeBadge,
 * a FAILED load says so rather than claiming the tenant has no flows, and a
 * deployment with the flag off renders the not-found state without ever calling
 * the API.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ listFlows: vi.fn(), getFlow: vi.fn() }));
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
import { useAuthStore } from '../../stores/auth';
import { ActionError } from '@/lib/runAction';

import { encodeListFilter } from '../shared/list/useListHashState';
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

  it('a filter in the link holds the list: its request takes none', async () => {
    window.history.replaceState(null, '', `/flows#filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'draft' }] })}`);
    render(<FlowsPage />);
    expect(await screen.findByTestId('flow-state-unreadable')).toBeInTheDocument();
    expect(api.listFlows).not.toHaveBeenCalled();
    window.history.replaceState(null, '', '/flows');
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
    expect(empty.textContent).toMatch(/ask Breeze AI to draft it/i);
    expect(empty.textContent).toMatch(/move an existing job/i);
    expect(empty.querySelector('a[data-testid="flow-empty-jobs-link"]')?.getAttribute('href')).toBe('/jobs');
  });

  it.each([
    ['with flows', [flow()], 'flow-table-row-9f1c0f4e-0000-4000-8000-000000000001'],
    ['with none', [], 'flow-empty'],
  ] as const)('marks the page as a preview %s', async (_label, flows, settled) => {
    api.listFlows.mockResolvedValue({ flows: [...flows], total: flows.length });
    render(<FlowsPage />);
    await screen.findByTestId(settled);
    expect(screen.getByTestId('flows-preview-tag').textContent).toBe('Preview');
  });

  it('New automation links /flows/new with write access only', async () => {
    const { unmount } = render(<FlowsPage />);
    await screen.findByTestId('flow-table-row-9f1c0f4e-0000-4000-8000-000000000001');
    const link = screen.getByTestId('flows-new');
    expect(link.getAttribute('href')).toBe('/flows/new');
    expect(link.textContent).toBe('New Automation');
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
    expect(state).toHaveTextContent('Could not load flows.');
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
