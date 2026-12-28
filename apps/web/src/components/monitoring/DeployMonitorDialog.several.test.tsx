// Attaching several monitors to one configuration policy: from a selection of the list and from the recommended ones.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeployMonitorDialog from './DeployMonitorDialog';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';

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
const report = () => screen.findByTestId('deploy-monitor-report');
const createForOrganization = () => {
  fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
  fireEvent.change(screen.getByTestId('deploy-monitor-policy-name'), { target: { value: 'Basics' } });
  submit();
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
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '3 monitors attached to “Servers”' }));
  });

  it('sends one after the other: each answer changes the policy that the next one is added to', async () => {
    let release: (r: Response) => void = () => {};
    answers['m-disk'] = () => new Promise((resolve) => { release = resolve; });
    show();
    await chooseServers();
    submit();
    await waitFor(() => expect(posts()).toHaveLength(1));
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
    show();
    await chooseServers();
    submit();
    const said = await report();
    expect(said).toHaveTextContent('1 of 3 monitors attached to “Servers”');
    expect(said).toHaveTextContent('High CPU: This configuration policy does not take them');
    expect(said).toHaveTextContent('Attached before: Offline');
    expect(said).not.toHaveTextContent('Not sent');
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
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/configuration-policies'))).toBe(true));
    expect(screen.queryByRole('option', { name: /Servers/ })).toBeNull();
    expect(screen.queryByTestId('deploy-monitor-no-policy-fits')).toBeNull();
    expect(screen.getByTestId('deploy-monitor-submit')).toBeDisabled();
  });

  describe('a run that does not get to the end', () => {
    const lost = () => { throw new TypeError('Failed to fetch'); };

    it.each([
      ['too many requests', () => json({ error: 'Too many requests' }, 429), 'High CPU: Too many requests'],
      ['no answer', lost, 'High CPU: The server did not answer. The monitor may be attached all the same.'],
      ['a gateway error', () => json({ error: 'Bad gateway' }, 503), 'High CPU: The server did not answer.'],
      ['a policy that is gone', () => json({ error: 'Configuration policy not found' }, 404), 'High CPU: The configuration policy does not exist any more'],
    ])('stops at %s, and names the monitors that were not sent', async (_name, answer, reason) => {
      answers['m-cpu'] = answer;
      show([DISK, CPU, OFFLINE, { id: 'm-ram', name: 'Memory', orgId: null }]);
      await chooseServers();
      submit();
      const said = await report();
      expect(posts().map(([id]) => id)).toEqual(['m-disk', 'm-cpu']);
      expect(said).toHaveTextContent('1 of 4 monitors attached to “Servers”');
      expect(said).toHaveTextContent(reason);
      expect(said).toHaveTextContent('Not sent: Offline, Memory');
    });

    it('a repeat sends only those that are left, and the page reads its list again when the dialog is left', async () => {
      answers['m-cpu'] = () => json({ error: 'Too many requests' }, 429);
      const { onClose, onDeployed } = show();
      await chooseServers();
      submit();
      await report();
      expect(onDeployed).not.toHaveBeenCalled();
      expect(screen.getByTestId('deploy-monitor-dialog')).toHaveTextContent('2 monitors');
      submit();
      await waitFor(() => expect(posts().map(([id]) => id)).toEqual(['m-disk', 'm-cpu', 'm-cpu']));
      await report();
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(onDeployed).toHaveBeenCalledOnce();
      expect(onClose).not.toHaveBeenCalled();
    });

    it('does not offer the policy that is gone again', async () => {
      answers['m-disk'] = () => json({ error: 'Configuration policy not found' }, 404);
      show();
      await chooseServers();
      submit();
      await report();
      expect(screen.getByTestId('deploy-monitor-existing-select')).toHaveValue('');
      expect(screen.getByTestId('deploy-monitor-submit')).toBeDisabled();
    });

    it('says nothing in the dialog when the session ended, and sends nothing more', async () => {
      answers['m-disk'] = () => json({}, 401);
      const { onDeployed } = show();
      await chooseServers();
      submit();
      await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
      await waitFor(() => expect(screen.getByTestId('deploy-monitor-submit')).toBeEnabled());
      expect(posts()).toHaveLength(1);
      expect(screen.queryByTestId('deploy-monitor-report')).toBeNull();
      expect(showToast).not.toHaveBeenCalled();
      expect(onDeployed).not.toHaveBeenCalled();
    });

    it('lists every reason with the names it belongs to when none was attached', async () => {
      answers['m-disk'] = () => json({ error: 'This monitor is locked' }, 400);
      answers['m-cpu'] = () => json({ error: 'MONITOR_NOT_ATTACHABLE' }, 400);
      answers['m-off'] = () => json({ error: 'This monitor is locked' }, 400);
      show();
      await chooseServers();
      submit();
      const said = await report();
      expect(said).toHaveAttribute('role', 'alert');
      expect(said).toHaveTextContent('No monitor was attached.');
      expect(said).toHaveTextContent('Disk full, Offline: This monitor is locked');
      expect(said).toHaveTextContent('High CPU: This configuration policy does not take them');
    });
  });

  describe('Cancel during a run', () => {
    it('shows how far it is, stops after the request that is running, and says what was attached', async () => {
      let release: (r: Response) => void = () => {};
      answers['m-cpu'] = () => new Promise((resolve) => { release = resolve; });
      const { onClose, onDeployed } = show();
      await chooseServers();
      submit();
      await waitFor(() => expect(posts()).toHaveLength(2));
      expect(screen.getByTestId('deploy-monitor-progress')).toHaveTextContent('1 of 3');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.getByRole('button', { name: 'Stopping…' })).toBeDisabled();
      expect(onDeployed).not.toHaveBeenCalled();
      await act(async () => release(json({ data: { configPolicyId: 'cp-1' } }, 201)));
      await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
      expect(posts()).toHaveLength(2);
      expect(onClose).not.toHaveBeenCalled();
      expect(showToast).toHaveBeenCalledOnce();
      expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: '2 of 3 monitors attached to “Servers”', detail: 'Not sent: Offline' });
    });

    it('sends no more when the dialog goes from under the run', async () => {
      let release: (r: Response) => void = () => {};
      answers['m-disk'] = () => new Promise((resolve) => { release = resolve; });
      const view = render(<DeployMonitorDialog monitors={[DISK, CPU]} open onClose={vi.fn()} onDeployed={vi.fn()} />);
      await chooseServers();
      submit();
      await waitFor(() => expect(posts()).toHaveLength(1));
      view.unmount();
      await act(async () => release(json({ data: { configPolicyId: 'cp-1' } }, 201)));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: '1 of 2 monitors attached to “Servers”' })));
      expect(posts()).toHaveLength(1);
    });
  });

  it('after a cancel during the check of a policy that is then refused, the dialog closes, and nothing was sent', async () => {
    let release: (r: Response) => void = () => {};
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => (url.endsWith('/features') ? new Promise<Response>((resolve) => { release = resolve; }) : answer(url, init)));
    const { onClose } = show();
    await chooseServers();
    submit();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => release(json({ data: [{ id: 'l', featureType: 'monitors', featurePolicyId: 'shared-1' }] })));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(posts()).toEqual([]);
    // The page may keep the dialog: it can be used again.
    fetchMock.mockImplementation(answer);
    submit();
    await waitFor(() => expect(posts()).toHaveLength(3));
  });

  it.each([
    ['no answer', () => { throw new TypeError('Failed to fetch'); }],
    ['a monitor that is gone', () => json({ error: 'Monitor not found' }, 404)],
  ])('after %s the page reads its list again, although nothing is known to be attached', async (_name, answer) => {
    for (const id of ['m-disk', 'm-cpu', 'm-off']) answers[id] = answer;
    const { onClose, onDeployed } = show();
    await chooseServers();
    submit();
    await report();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onDeployed).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  describe('a new policy', () => {
    it('lists the policy under its real owner when a monitor for all organizations created it', async () => {
      answers['m-disk'] = () => json({ error: 'Monitor not found' }, 404);
      answers['m-off'] = () => json({ error: 'Too many requests' }, 429);
      show();
      createForOrganization();
      await report();
      expect(screen.getByRole('option', { name: 'Basics (All organizations)' })).toBeInTheDocument();
    });

    it('says that the policy may exist after a gateway error too', async () => {
      answers['m-disk'] = () => json({ error: 'Bad gateway' }, 502);
      show();
      createForOrganization();
      expect(await report()).toHaveTextContent('look for it among the existing ones before you create another');
      expect(posts()).toHaveLength(1);
    });

    it('goes to the existing policies when the answer does not name the one it created', async () => {
      answers['m-disk'] = () => json({ data: {} }, 201);
      show();
      createForOrganization();
      await report();
      expect(posts()).toHaveLength(1);
      expect(screen.getByTestId('deploy-monitor-mode-existing')).toBeChecked();
    });

    it('names a monitor that was deleted meanwhile, and creates the policy with the next one', async () => {
      answers['m-disk'] = () => json({ error: 'Monitor not found' }, 404);
      const { onDeployed } = show();
      createForOrganization();
      await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
      expect(posts()).toEqual([
        ['m-disk', { createPolicyFor: { level: 'organization', targetId: 'org-a', name: 'Basics' } }],
        ['m-cpu', { createPolicyFor: { level: 'organization', targetId: 'org-a', name: 'Basics' } }],
        ['m-off', { configPolicyId: 'cp-new' }],
      ]);
      expect(showToast).toHaveBeenCalledWith({
        type: 'warning', message: '2 of 3 monitors attached to “Basics”', detail: 'Disk full: The monitor does not exist any more.',
      });
    });

    it('names the policy after a part of them, and the repeat goes to that policy', async () => {
      answers['m-cpu'] = () => json({ error: 'Too many requests' }, 429);
      const { onDeployed } = show();
      createForOrganization();
      expect(await report()).toHaveTextContent('1 of 3 monitors attached to “Basics”');
      expect(screen.getByTestId('deploy-monitor-mode-existing')).toBeChecked();
      expect(screen.getByRole('option', { name: 'Basics (Acme)' })).toBeInTheDocument();
      delete answers['m-cpu'];
      submit();
      await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
      expect(posts().slice(2)).toEqual([['m-cpu', { configPolicyId: 'cp-new' }], ['m-off', { configPolicyId: 'cp-new' }]]);
      expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '2 monitors attached to “Basics”' });
    });

    it('uses the policy that was created although it did not take its first monitor', async () => {
      answers['m-disk'] = () => json({ error: 'MONITOR_NOT_ATTACHABLE', configPolicyId: 'cp-new' }, 400);
      show();
      createForOrganization();
      await report();
      expect(posts().slice(1)).toEqual([['m-cpu', { configPolicyId: 'cp-new' }], ['m-off', { configPolicyId: 'cp-new' }]]);
    });

    it('without an answer says that the policy may exist, and creates no second one by itself', async () => {
      answers['m-disk'] = () => { throw new TypeError('Failed to fetch'); };
      show();
      createForOrganization();
      expect(await report()).toHaveTextContent('look for it among the existing ones before you create another');
      expect(posts()).toHaveLength(1);
    });

    it('is named after the organization, not after the first of the monitors', async () => {
      const { onDeployed } = show();
      fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
      submit();
      await waitFor(() => expect(onDeployed).toHaveBeenCalledOnce());
      expect(posts()[0]![1]).toEqual({ createPolicyFor: { level: 'organization', targetId: 'org-a', name: 'Monitors — Acme' } });
    });
  });

  it('leaves out the policies that cannot take one of them', async () => {
    show();
    await screen.findByRole('option', { name: 'Servers (Acme)' });
    expect(screen.queryByRole('option', { name: /Everywhere/ })).toBeNull();
  });
});
