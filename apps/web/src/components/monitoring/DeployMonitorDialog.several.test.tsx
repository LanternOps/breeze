// Attaching several monitors to one configuration policy: from a selection of the list and from the recommended ones.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeployMonitorDialog from './DeployMonitorDialog';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const held = vi.hoisted(() => ({ partnerWide: true }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { canManagePartnerWide: held.partnerWide } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) => selector({ currentOrgId: 'org-a', organizations: [{ id: 'org-a', name: 'Acme' }] }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const DISK = { id: 'm-disk', name: 'Disk full', orgId: 'org-a' };
const CPU = { id: 'm-cpu', name: 'High CPU', orgId: null };
const OFFLINE = { id: 'm-off', name: 'Offline', orgId: null };

let answers: Record<string, () => Response | Promise<Response>>;
let features: unknown[];
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
  .map(([url, init]) => [String(url).split('/')[2], JSON.parse(String(init!.body))]);

beforeEach(() => {
  vi.clearAllMocks();
  answers = {};
  held.partnerWide = true;
  features = [];
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (init?.method === 'POST') return (answers[input.split('/')[2]!] ?? (() => json({ data: { configPolicyId: 'cp-new' } }, 201)))();
    if (input.endsWith('/features')) return json({ data: features });
    if (input.startsWith('/configuration-policies')) return json({ data: [{ id: 'cp-1', name: 'Servers', orgId: 'org-a' }, { id: 'cp-all', name: 'Everywhere', orgId: null }] });
    if (input.startsWith('/orgs/sites')) return json({ data: [{ id: 'site-1', name: 'HQ' }] });
    return json({ data: [] });
  });
});

function show(monitors = [CPU, DISK, OFFLINE]) {
  const onClose = vi.fn();
  const onDeployed = vi.fn();
  render(<DeployMonitorDialog monitors={monitors} open onClose={onClose} onDeployed={onDeployed} />);
  return { onClose, onDeployed };
}
const chooseServers = async () => {
  await screen.findByRole('option', { name: 'Servers (Acme)' });
  fireEvent.change(screen.getByTestId('deploy-monitor-existing-select'), { target: { value: 'cp-1' } });
};
const submit = () => fireEvent.click(screen.getByTestId('deploy-monitor-submit'));

describe('DeployMonitorDialog for several monitors', () => {
  it('names the monitors it is about to attach, and says how many it attached', async () => {
    const { onDeployed } = show();
    const dialog = screen.getByTestId('deploy-monitor-dialog');
    expect(dialog).toHaveTextContent('3 monitors');
    for (const name of ['Disk full', 'High CPU', 'Offline']) expect(dialog).toHaveTextContent(name);
    await chooseServers();
    submit();
    await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
    expect(posts()).toEqual([DISK, CPU, OFFLINE].map(({ id }) => [id, { configPolicyId: 'cp-1' }]));
    expect(showToast).toHaveBeenCalledOnce();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '3 monitors attached' }));
  });

  it('sends one after the other: each answer changes the policy that the next one is added to', async () => {
    let release: (r: Response) => void = () => {};
    answers['m-disk'] = () => new Promise((resolve) => { release = resolve; });
    const { onClose } = show();
    await chooseServers();
    submit();
    await waitFor(() => expect(posts()).toHaveLength(1));
    // It cannot be closed over the requests that are still to come.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => release(json({ data: { configPolicyId: 'cp-1' } }, 201)));
    await waitFor(() => expect(posts()).toHaveLength(3));
  });

  it('creates one policy and attaches the rest to it, owned by the organization of a monitor that has one', async () => {
    const { onDeployed } = show();
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'site' } });
    await screen.findByRole('option', { name: 'HQ' });
    fireEvent.change(screen.getByTestId('deploy-monitor-target-select'), { target: { value: 'site-1' } });
    submit();
    await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
    expect(posts()).toEqual([
      ['m-disk', { createPolicyFor: { level: 'site', targetId: 'site-1', name: 'Monitors — HQ' } }],
      ['m-cpu', { configPolicyId: 'cp-new' }],
      ['m-off', { configPolicyId: 'cp-new' }],
    ]);
  });

  it('a policy that cannot be created is said in the dialog, and nothing else is sent', async () => {
    answers['m-disk'] = () => json({ error: 'Not allowed here' }, 403);
    const { onDeployed } = show();
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    submit();
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-dialog')).toHaveTextContent('Not allowed here'));
    expect(posts()).toHaveLength(1);
    expect(onDeployed).not.toHaveBeenCalled();
  });

  it('names those that were refused, and does not count one that was attached before as a failure', async () => {
    answers['m-cpu'] = () => json({ error: 'MONITOR_NOT_ATTACHABLE' }, 400);
    answers['m-off'] = () => json({ error: 'Monitor already attached to this policy' }, 409);
    const { onDeployed } = show();
    await chooseServers();
    submit();
    await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
    expect(showToast).toHaveBeenCalledOnce();
    const toast = JSON.stringify(vi.mocked(showToast).mock.calls[0]![0]);
    expect(toast).toContain('"type":"warning"');
    expect(toast).toContain('High CPU');
    expect(toast).not.toContain('Offline');
  });

  it('names those that were refused with the reason the server gave', async () => {
    answers['m-off'] = () => json({ error: 'This monitor is locked' }, 400);
    const { onDeployed } = show();
    await chooseServers();
    submit();
    await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
    expect(JSON.stringify(vi.mocked(showToast).mock.calls[0]![0])).toContain('This monitor is locked');
  });

  it('says a refusal of the policy in the dialog, and sends no further monitor to it', async () => {
    answers['m-disk'] = () => json({ error: 'Not allowed here' }, 403);
    const { onDeployed } = show();
    await chooseServers();
    submit();
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-dialog')).toHaveTextContent('Not allowed here'));
    expect(posts()).toHaveLength(1);
    expect(onDeployed).not.toHaveBeenCalled();
    expect(screen.getByTestId('deploy-monitor-submit')).toBeEnabled();
  });

  it('offers no policy for all organizations, existing or new, to a person who cannot change one, and says why', async () => {
    held.partnerWide = false;
    show([CPU, OFFLINE]);
    expect(await screen.findByRole('option', { name: 'Everywhere (All organizations)' })).toBeDisabled();
    expect(screen.getByRole('option', { name: 'Servers (Acme)' })).toBeEnabled();
    expect(screen.getByTestId('deploy-monitor-mode-new')).toBeDisabled();
    expect(screen.getByTestId('deploy-monitor-partner-wide-refused')).toHaveTextContent('all organizations');
  });

  it('offers a new policy when one of the monitors has an organization, which then owns it', async () => {
    held.partnerWide = false;
    show();
    expect(screen.getByTestId('deploy-monitor-mode-new')).toBeEnabled();
  });

  it('keeps the dialog open when none could be attached', async () => {
    for (const id of ['m-disk', 'm-cpu', 'm-off']) answers[id] = () => json({ error: 'MONITOR_NOT_ATTACHABLE' }, 400);
    const { onDeployed } = show();
    await chooseServers();
    submit();
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-dialog')).toHaveTextContent('does not take them'));
    expect(onDeployed).not.toHaveBeenCalled();
    expect(screen.getByTestId('deploy-monitor-submit')).toBeEnabled();
  });

  it('writes nothing to a policy whose monitors come from a shared feature policy, and says so', async () => {
    features = [{ id: 'l', featureType: 'monitors', featurePolicyId: 'shared-1' }];
    show();
    await chooseServers();
    submit();
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-dialog')).toHaveTextContent('shared feature policy'));
    expect(posts()).toEqual([]);
  });

  it('says why monitors of two organizations cannot go to one policy', async () => {
    show([DISK, { ...CPU, orgId: 'org-b' }]);
    expect(screen.getByTestId('deploy-monitor-mixed-owners')).toHaveTextContent('different organizations');
    await chooseServers();
    expect(screen.getByTestId('deploy-monitor-submit')).toBeDisabled();
  });
});
