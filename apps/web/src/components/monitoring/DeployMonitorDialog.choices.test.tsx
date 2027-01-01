import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeployMonitorDialog from './DeployMonitorDialog';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';

const state = vi.hoisted(() => ({ user: { canManagePartnerWide: true as boolean | undefined }, org: 'org-a' as string | null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: typeof state) => unknown) => selector(state),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) => selector({ currentOrgId: state.org, organizations: [{ id: 'org-a', name: 'Acme' }] }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
type Policy = { id: string; name: string; orgId: string | null; status: string };
const ACTIVE: Policy = { id: 'cp-1', name: 'Servers', orgId: 'org-a', status: 'active' };
const INACTIVE: Policy = { id: 'cp-2', name: 'New one', orgId: 'org-a', status: 'inactive' };
const ARCHIVED: Policy = { id: 'cp-3', name: 'Old one', orgId: 'org-a', status: 'archived' };

const answerPolicies = (policies: () => Response | Promise<Response>) => fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
  if (init?.method === 'POST') return json({ data: { configPolicyId: 'cp-new' } }, 201);
  if (input.includes('/features')) return json({ data: [] });
  if (input.startsWith('/configuration-policies')) return policies();
  return json({ data: [] });
});
/** As the API does it: a `status` in the address leaves the others out. */
const serve = (...policies: Policy[]) => {
  answerPolicies(() => json({ data: [] }));
  const before = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (!input.startsWith('/configuration-policies?')) return before(input, init);
    const status = new URL(input, 'http://x.example.com').searchParams.get('status');
    return json({ data: policies.filter((policy) => !status || policy.status === status) });
  });
};
const posted = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(init!.body as string));
const onDeployed = vi.fn();
const dialog = (props: Partial<Parameters<typeof DeployMonitorDialog>[0]> = {}) =>
  render(<DeployMonitorDialog monitorId="m1" orgId={null} open onClose={vi.fn()} onDeployed={onDeployed} {...props} />);
const levels = () => [...screen.getByTestId('deploy-monitor-level-select').querySelectorAll('option')].map((o) => o.value);

beforeEach(() => {
  vi.clearAllMocks();
  state.user.canManagePartnerWide = true;
  state.org = 'org-a';
  serve(ACTIVE);
});

describe('a new policy for all organizations', () => {
  it('can be made with a monitor of all organizations, and needs no organization to be chosen', async () => {
    state.org = null;
    dialog();
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    // The wide one is never the first choice.
    expect(screen.getByTestId('deploy-monitor-level-select')).toHaveValue('organization');
    expect(screen.getByTestId('deploy-monitor-submit')).toBeDisabled();
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'partner' } });
    expect(screen.getByTestId('deploy-monitor-policy-name')).toHaveValue('Monitors — All organizations');
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
    await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
    expect(posted()).toEqual([{ createPolicyFor: { level: 'partner', name: 'Monitors — All organizations' } }]);
  });

  it('does not keep that name for one organization', () => {
    dialog();
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'partner' } });
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'organization' } });
    expect(screen.getByTestId('deploy-monitor-policy-name')).toHaveValue('');
  });

  it('does not keep that name either when the monitor picked next is of one organization', async () => {
    fetchMock.mockImplementation(async (input: string) => json({ data: input === '/monitor-definitions'
      ? [{ id: 'm1', name: 'CPU', orgId: null }, { id: 'm2', name: 'Own', orgId: 'org-a' }] : [] }));
    dialog({ monitorId: undefined, preselectedGroupId: 'g1' });
    await screen.findByRole('option', { name: /CPU/ });
    fireEvent.change(screen.getByTestId('deploy-monitor-monitor-select'), { target: { value: 'm1' } });
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'partner' } });
    fireEvent.change(screen.getByTestId('deploy-monitor-monitor-select'), { target: { value: 'm2' } });
    expect(screen.getByTestId('deploy-monitor-level-select')).toHaveValue('organization');
    expect(screen.getByTestId('deploy-monitor-policy-name')).toHaveValue('');
  });

  it('opened again, starts afresh and not on a second policy', async () => {
    const props = { monitorId: 'm1', orgId: null, onClose: vi.fn(), onDeployed };
    serve();
    const view = render(<DeployMonitorDialog {...props} open />);
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-mode-new')).toBeChecked());
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'partner' } });
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
    await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
    view.rerender(<DeployMonitorDialog {...props} open={false} />);
    serve(ACTIVE);
    view.rerender(<DeployMonitorDialog {...props} open />);
    await screen.findByRole('option', { name: 'Servers (Acme)' });
    expect(screen.getByTestId('deploy-monitor-mode-existing')).toBeChecked();
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    expect(screen.getByTestId('deploy-monitor-level-select')).toHaveValue('organization');
  });

  it('is not offered for a monitor of one organization', () => {
    dialog({ orgId: 'org-a' });
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    expect(levels()).toEqual(['organization', 'site', 'device_group']);
  });

  it('cannot be chosen by a person who may not change policies for all', () => {
    state.user.canManagePartnerWide = false;
    dialog();
    expect(screen.getByTestId('deploy-monitor-mode-new')).toBeDisabled();
  });

  it('is offered for several only when all of them are of all organizations', async () => {
    const monitors = [{ id: 'm1', name: 'CPU', orgId: null }, { id: 'm2', name: 'Disk', orgId: null }];
    const { unmount } = dialog({ monitorId: undefined, monitors });
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'partner' } });
    fireEvent.change(screen.getByTestId('deploy-monitor-policy-name'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
    await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
    // The first creates the policy, the second goes to it.
    expect(posted()).toEqual([
      { createPolicyFor: { level: 'partner', name: 'Monitors — All organizations' } }, { configPolicyId: 'cp-new' },
    ]);
    unmount();
    dialog({ monitorId: undefined, monitors: [...monitors, { id: 'm3', name: 'Own', orgId: 'org-a' }] });
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    expect(levels()).not.toContain('partner');
  });
});

describe('the existing policies', () => {
  it('offers an inactive one and says that it is inactive, never an archived one', async () => {
    serve(ACTIVE, INACTIVE, ARCHIVED);
    dialog();
    expect(await screen.findByRole('option', { name: 'New one (Acme, inactive)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Servers (Acme)' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Old one/ })).toBeNull();
  });

  it('says for an inactive one that nothing is watched yet, before and after, with the way to it', async () => {
    serve(ACTIVE, INACTIVE);
    dialog();
    await screen.findByRole('option', { name: /New one/ });
    const select = screen.getByTestId('deploy-monitor-existing-select');
    fireEvent.change(select, { target: { value: 'cp-1' } });
    expect(screen.getByTestId('deploy-monitor-inactive')).toBeEmptyDOMElement();
    fireEvent.change(select, { target: { value: 'cp-2' } });
    expect(screen.getByTestId('deploy-monitor-inactive')).toHaveTextContent('Nothing is watched until it is active.');
    expect(screen.getByRole('link', { name: 'Open the configuration policy' })).toHaveAttribute('href', '/configuration-policies/cp-2');
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
    await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
    expect(showToast).toHaveBeenCalledOnce();
    const toast = vi.mocked(showToast).mock.calls[0]![0];
    expect(toast).toMatchObject({ type: 'warning', message: 'Monitor attached', detail: expect.stringContaining('Nothing is watched until it is active.') });
    toast.action!.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/configuration-policies/cp-2');
  });

  it('says the same after several', async () => {
    serve(INACTIVE);
    dialog({ monitorId: undefined, monitors: [{ id: 'm1', name: 'CPU', orgId: null }, { id: 'm2', name: 'Disk', orgId: null }] });
    await screen.findByRole('option', { name: /New one/ });
    fireEvent.change(screen.getByTestId('deploy-monitor-existing-select'), { target: { value: 'cp-2' } });
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
    await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', detail: expect.stringContaining('Nothing is watched until it is active.') }));
  });

  it('starts on a new one when there is none', async () => {
    serve(ARCHIVED);
    dialog();
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-mode-new')).toBeChecked());
  });

  it.each([
    ['the list could not be read', true, () => json({}, 500)],
    ['the person may not make one', false, () => json({ data: [] })],
  ])('stays on the existing ones when %s', async (_label, may, answer) => {
    state.user.canManagePartnerWide = may;
    answerPolicies(answer);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    dialog();
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.startsWith('/configuration-policies'))).toBe(true));
    await act(async () => {});
    expect(screen.getByTestId('deploy-monitor-mode-existing')).toBeChecked();
  });

  it('a late answer does not change what the person chose', async () => {
    let arrive!: () => void;
    answerPolicies(() => new Promise<Response>((resolve) => { arrive = () => resolve(json({ data: [] })); }));
    dialog();
    fireEvent.focus(screen.getByTestId('deploy-monitor-existing-select'));
    await act(async () => arrive());
    expect(screen.getByTestId('deploy-monitor-mode-existing')).toBeChecked();
  });
});
