import { i18n, loadLocale } from '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeployMonitorDialog from './DeployMonitorDialog';
import { fetchWithAuth } from '../../stores/auth';

// `canManagePartnerWide` as /users/me reports it (the server's canManagePartnerWidePolicies).
const authState = vi.hoisted(() => ({ user: { canManagePartnerWide: true as boolean | undefined } }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: typeof authState) => unknown) => selector(authState),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) => selector({ currentOrgId: 'org-store-1', organizations: [{ id: 'org-a', name: 'Acme' }, { id: 'org-b', name: 'Globex' }] }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

describe('DeployMonitorDialog (#5289)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.user.canManagePartnerWide = true;
    fetchMock.mockImplementation(async (input: string) => {
      if (input.startsWith('/configuration-policies')) return json({ data: [{ id: 'cp1', name: 'Site Policy' }] });
      if (input.startsWith('/orgs/sites')) return json({ data: [{ id: 'site-1', name: 'HQ' }] });
      if (input.startsWith('/groups')) return json({ data: [{ id: 'group-1', name: 'Workstations' }] });
      return json({ data: [] });
    });
  });

  it('posts { configPolicyId } for the existing-policy path', async () => {
    const onDeployed = vi.fn();
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({}, true, 201);
      if (input.startsWith('/configuration-policies')) return json({ data: [{ id: 'cp1', name: 'Site Policy' }] });
      return json({ data: [] });
    });
    render(<DeployMonitorDialog monitorId="m1" open onClose={vi.fn()} onDeployed={onDeployed} />);
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-existing-select')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('deploy-monitor-existing-select'), { target: { value: 'cp1' } });
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));

    await waitFor(() => expect(onDeployed).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([, init]) => (init as RequestInit)?.method === 'POST');
    const body = JSON.parse((call![1] as RequestInit).body as string);
    expect(body).toEqual({ configPolicyId: 'cp1' });
  });

  it('names the owner of each policy, so that two with the same name can be told apart', async () => {
    fetchMock.mockImplementation(async (input: string) => json({ data: input.startsWith('/configuration-policies') ? [
      { id: 'cp1', name: 'Servers', orgId: 'org-a', partnerId: null },
      { id: 'cp2', name: 'Servers', orgId: 'org-b', partnerId: null },
      { id: 'cp3', name: 'Servers', orgId: null, partnerId: 'p-1' },
      { id: 'cp4', name: 'Servers', orgId: 'org-x', partnerId: null },
    ] : [] }));
    render(<DeployMonitorDialog monitorId="m1" open onClose={vi.fn()} onDeployed={vi.fn()} />);
    const select = await screen.findByTestId('deploy-monitor-existing-select');
    await waitFor(() => expect([...select.querySelectorAll('option')].slice(1).map((option) => option.textContent)).toEqual([
      'Servers (Acme)', 'Servers (Globex)', 'Servers (All organizations)', 'Servers (Unknown organization)',
    ]));
  });

  it('says in words why a policy refuses the monitor', async () => {
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({ error: 'MONITOR_NOT_ATTACHABLE' }, false, 400);
      return json({ data: input.startsWith('/configuration-policies') ? [{ id: 'cp3', name: 'Servers', orgId: 'org-a', partnerId: null }] : [] });
    });
    render(<DeployMonitorDialog monitorId="m1" orgId="org-a" open onClose={vi.fn()} onDeployed={vi.fn()} />);
    await screen.findByRole('option', { name: /Servers/ });
    fireEvent.change(screen.getByTestId('deploy-monitor-existing-select'), { target: { value: 'cp3' } });
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
    const dialog = screen.getByTestId('deploy-monitor-dialog');
    await waitFor(() => expect(dialog).toHaveTextContent('This monitor cannot be attached to that configuration policy.'));
    expect(dialog).not.toHaveTextContent('MONITOR_NOT_ATTACHABLE');
    expect(screen.getByRole('alert')).toHaveTextContent('This monitor cannot be attached');
  });

  it('leaves out the policies that cannot take the monitor, and says so when there is no other', async () => {
    const policies = [
      { id: 'cp1', name: 'Own', orgId: 'org-a' }, { id: 'cp2', name: 'Foreign', orgId: 'org-b' }, { id: 'cp3', name: 'Everywhere', orgId: null },
    ];
    const serve = (list: typeof policies) => fetchMock.mockImplementation(async (input: string) => json({ data: input.startsWith('/configuration-policies') ? list : [] }));
    serve(policies);
    const { unmount } = render(<DeployMonitorDialog monitorId="m1" orgId="org-a" open onClose={vi.fn()} onDeployed={vi.fn()} />);
    await screen.findByRole('option', { name: 'Own (Acme)' });
    expect(screen.queryByRole('option', { name: /Foreign|Everywhere/ })).toBeNull();
    expect(screen.queryByTestId('deploy-monitor-no-policy-fits')).toBeNull();
    unmount();
    serve(policies.slice(1));
    render(<DeployMonitorDialog monitorId="m1" orgId="org-a" open onClose={vi.fn()} onDeployed={vi.fn()} />);
    expect(await screen.findByTestId('deploy-monitor-no-policy-fits')).toHaveTextContent('No configuration policy can take this');
  });

  it('has the header, body and footer of a dialog, and the title that the menu says', async () => {
    render(<DeployMonitorDialog monitorId="m1" open onClose={vi.fn()} onDeployed={vi.fn()} />);
    const title = screen.getByRole('heading', { name: 'Attach to configuration policy' });
    // jsdom has no layout: the spacing is in the classes.
    expect(title.parentElement).toHaveClass('border-b', 'px-6', 'py-4');
    expect(screen.getByTestId('deploy-monitor-mode-new').closest('fieldset')).toHaveClass('px-6', 'py-4', 'overflow-y-auto');
    expect(screen.getByTestId('deploy-monitor-submit').parentElement).toHaveClass('border-t', 'px-6', 'py-4');
  });

  it('does not create a policy for all organizations for a person who may not', async () => {
    authState.user.canManagePartnerWide = false;
    fetchMock.mockImplementation(async (input: string) => json({ data: input.startsWith('/monitor-definitions') ? [{ id: 'm-all', name: 'CPU load', orgId: null }]
      : input.startsWith('/groups') ? [{ id: 'group-1', name: 'Workstations' }] : [] }));
    render(<DeployMonitorDialog preselectedGroupId="group-1" open onClose={vi.fn()} onDeployed={vi.fn()} />);
    await screen.findByRole('option', { name: 'CPU load' });
    fireEvent.change(screen.getByTestId('deploy-monitor-monitor-select'), { target: { value: 'm-all' } });
    // Everything is chosen; only the owner of the new policy stands against it.
    expect(screen.getByTestId('deploy-monitor-target-select')).toHaveValue('group-1');
    expect(screen.getByTestId('deploy-monitor-submit')).toBeDisabled();
  });

  it('posts { createPolicyFor } for the create-new-policy path', async () => {
    const onDeployed = vi.fn();
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({}, true, 201);
      if (input.startsWith('/orgs/sites')) return json({ data: [{ id: 'site-1', name: 'HQ' }] });
      return json({ data: [] });
    });
    render(<DeployMonitorDialog monitorId="m1" open onClose={vi.fn()} onDeployed={onDeployed} />);
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-mode-new')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'site' } });
    fireEvent.change(screen.getByTestId('deploy-monitor-target-select'), { target: { value: 'site-1' } });
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));

    await waitFor(() => expect(onDeployed).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([, init]) => (init as RequestInit)?.method === 'POST');
    const body = JSON.parse((call![1] as RequestInit).body as string);
    expect(body.createPolicyFor).toEqual({ level: 'site', targetId: 'site-1', name: 'Monitors — HQ' });
  });

  it('lets the suggested name be cleared, and suggests again when it is opened again', async () => {
    const dialog = (open: boolean) => <DeployMonitorDialog monitorId="m1" open={open} onClose={vi.fn()} onDeployed={vi.fn()} />;
    const { rerender } = render(dialog(true));
    fireEvent.click(await screen.findByTestId('deploy-monitor-mode-new'));
    const chooseSite = async () => {
      fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'site' } });
      await screen.findByRole('option', { name: 'HQ' });
      fireEvent.change(screen.getByTestId('deploy-monitor-target-select'), { target: { value: 'site-1' } });
    };
    await chooseSite();
    const name = () => screen.getByTestId('deploy-monitor-policy-name');
    expect(name()).toHaveValue('Monitors — HQ');
    fireEvent.change(name(), { target: { value: 'M' } });
    fireEvent.change(name(), { target: { value: '' } });
    expect(name()).toHaveValue('');
    fireEvent.change(name(), { target: { value: 'Berlin' } });
    rerender(dialog(false));
    rerender(dialog(true));
    await screen.findByTestId('deploy-monitor-mode-new');
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    await chooseSite();
    expect(name()).toHaveValue('Monitors — HQ');
  });

  it('keeps the name that was typed when another target is chosen, and suggests one in the language of the page', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      render(<DeployMonitorDialog monitorId="m1" open onClose={vi.fn()} onDeployed={vi.fn()} />);
      fireEvent.click(await screen.findByTestId('deploy-monitor-mode-new'));
      fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'site' } });
      await screen.findByRole('option', { name: 'HQ' });
      fireEvent.change(screen.getByTestId('deploy-monitor-target-select'), { target: { value: 'site-1' } });
      expect(screen.getByTestId('deploy-monitor-policy-name')).toHaveValue('Monitore – HQ');
      fireEvent.change(screen.getByTestId('deploy-monitor-policy-name'), { target: { value: 'Zentrale' } });
      fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'device_group' } });
      await screen.findByRole('option', { name: 'Workstations' });
      fireEvent.change(screen.getByTestId('deploy-monitor-target-select'), { target: { value: 'group-1' } });
      expect(screen.getByTestId('deploy-monitor-policy-name')).toHaveValue('Zentrale');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('sends the monitor org id as targetId at organization level for an org-owned monitor', async () => {
    const onDeployed = vi.fn();
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({}, true, 201);
      return json({ data: [] });
    });
    render(<DeployMonitorDialog monitorId="m1" orgId="monitor-org-1" open onClose={vi.fn()} onDeployed={onDeployed} />);
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-mode-new')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    // Level defaults to 'organization' — submit without touching the target select.
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));

    await waitFor(() => expect(onDeployed).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([, init]) => (init as RequestInit)?.method === 'POST');
    const body = JSON.parse((call![1] as RequestInit).body as string);
    expect(body.createPolicyFor.targetId).toBe('monitor-org-1');
    expect(body.createPolicyFor.targetId).toMatch(/./); // non-empty — regression for the 400 Invalid UUID bug
  });

  it('falls back to the selected org from the store for a partner-wide monitor', async () => {
    const onDeployed = vi.fn();
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({}, true, 201);
      return json({ data: [] });
    });
    render(<DeployMonitorDialog monitorId="m1" orgId={null} open onClose={vi.fn()} onDeployed={onDeployed} />);
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-mode-new')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    fireEvent.click(screen.getByTestId('deploy-monitor-submit'));

    await waitFor(() => expect(onDeployed).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([, init]) => (init as RequestInit)?.method === 'POST');
    const body = JSON.parse((call![1] as RequestInit).body as string);
    expect(body.createPolicyFor.targetId).toBe('org-store-1');
  });
  it('loads both ownership scopes for a partner-wide monitor and preserves both optgroups', async () => {
    fetchMock.mockImplementation(async (url) => json({ data: url.startsWith('/groups') ? [
      { id: 'partner-g', name: 'All servers', ownerScope: 'partner' },
      { id: 'org-g', name: 'Office servers', ownerScope: 'organization' },
    ] : [] }));
    render(<DeployMonitorDialog monitorId="m1" orgId={null} open onClose={vi.fn()} onDeployed={vi.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/groups?ownerScope=all'));
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'device_group' } });
    expect(await screen.findByRole('group', { name: 'All orgs (partner-wide)' })).toHaveTextContent('All servers');
    expect(screen.getByRole('group', { name: 'Organization groups' })).toHaveTextContent('Office servers');
  });

  it.each(['response', 'network'] as const)('shows an inline groups error for a %s failure', async (failure) => {
    fetchMock.mockImplementation(async (url) => {
      if (url.startsWith('/groups')) {
        if (failure === 'network') throw new Error('Network unavailable');
        return json({}, false, 502);
      }
      return json({ data: [] });
    });
    render(<DeployMonitorDialog monitorId="m1" open onClose={vi.fn()} onDeployed={vi.fn()} />);
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'device_group' } });
    expect(await screen.findByTestId('deploy-monitor-groups-error')).toHaveTextContent("Couldn't load device groups.");
    expect(screen.getByTestId('deploy-monitor-groups-error')).toHaveClass('text-destructive');
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'site' } });
    expect(screen.queryByTestId('deploy-monitor-groups-error')).not.toBeInTheDocument();
  });

  it('keeps an empty successful groups response free of errors', async () => {
    fetchMock.mockResolvedValue(json({ data: [] }));
    render(<DeployMonitorDialog monitorId="m1" open onClose={vi.fn()} onDeployed={vi.fn()} />);
    fireEvent.click(screen.getByTestId('deploy-monitor-mode-new'));
    fireEvent.change(screen.getByTestId('deploy-monitor-level-select'), { target: { value: 'device_group' } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/groups?ownerScope=all'));
    expect(screen.queryByTestId('deploy-monitor-groups-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('deploy-monitor-target-select').children).toHaveLength(1);
  });

  it('keeps the plain groups endpoint for an org-owned monitor', async () => {
    render(<DeployMonitorDialog monitorId="m1" orgId="org1" open onClose={vi.fn()} onDeployed={vi.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/groups'));
    expect(fetchMock).not.toHaveBeenCalledWith('/groups?ownerScope=all');
  });

  describe('opened from a group (preselectedGroupId)', () => {
    const monitors = [
      { id: 'm-org', name: 'Disk space', orgId: 'org1' },
      { id: 'm-partner', name: 'CPU load', orgId: null },
    ];
    beforeEach(() => {
      fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
        if (init?.method === 'POST') return json({}, true, 201);
        if (input.startsWith('/monitor-definitions')) return json({ data: monitors });
        if (input.startsWith('/groups')) return json({ data: [{ id: 'group-1', name: 'Workstations', ownerScope: 'organization' }] });
        return json({ data: [] });
      });
    });

    it('opens on a new policy for the device group with that group selected', async () => {
      render(<DeployMonitorDialog preselectedGroupId="group-1" open onClose={vi.fn()} onDeployed={vi.fn()} />);
      expect(screen.getByTestId('deploy-monitor-mode-new')).toBeChecked();
      expect(screen.getByTestId('deploy-monitor-level-select')).toHaveValue('device_group');
      await waitFor(() => expect(screen.getByTestId('deploy-monitor-target-select')).toHaveValue('group-1'));
    });

    it('asks which monitor to deploy and attaches the chosen one to the group', async () => {
      const onDeployed = vi.fn();
      render(<DeployMonitorDialog preselectedGroupId="group-1" open onClose={vi.fn()} onDeployed={onDeployed} />);
      const picker = await screen.findByTestId('deploy-monitor-monitor-select');
      expect(fetchMock).toHaveBeenCalledWith('/monitor-definitions');
      expect(screen.getByTestId('deploy-monitor-submit')).toBeDisabled();
      await waitFor(() => expect(picker.querySelectorAll('option')).toHaveLength(3));
      fireEvent.change(picker, { target: { value: 'm-org' } });
      await waitFor(() => expect(screen.getByTestId('deploy-monitor-target-select')).toHaveValue('group-1'));
      fireEvent.click(screen.getByTestId('deploy-monitor-submit'));

      await waitFor(() => expect(onDeployed).toHaveBeenCalled());
      const call = fetchMock.mock.calls.find(([, init]) => (init as RequestInit)?.method === 'POST');
      expect(call![0]).toBe('/monitor-definitions/m-org/attachments');
      expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({
        createPolicyFor: { level: 'device_group', targetId: 'group-1', name: 'Monitors — Workstations' },
      });
    });

    describe('offers only monitors the server accepts on the group', () => {
      const owned = [
        { id: 'm-org1', name: 'Disk space', orgId: 'org1' },
        { id: 'm-org2', name: 'Memory', orgId: 'org2' },
        { id: 'm-partner', name: 'CPU load', orgId: null },
      ];
      const serveMonitors = (list: typeof owned) => fetchMock.mockImplementation(async (input: string) => {
        if (input.startsWith('/monitor-definitions')) return json({ data: list });
        if (input.startsWith('/groups')) return json({ data: [{ id: 'group-1', name: 'Workstations', ownerScope: 'organization' }] });
        return json({ data: [] });
      });
      const optionValues = (picker: HTMLElement) =>
        Array.from(picker.querySelectorAll('option')).map((option) => option.value).filter(Boolean);

      it('lists only partner-wide monitors for a partner-wide group', async () => {
        serveMonitors(owned);
        render(<DeployMonitorDialog preselectedGroupId="group-1" preselectedGroupOwner={{ ownerScope: 'partner', orgId: null }} open onClose={vi.fn()} onDeployed={vi.fn()} />);
        const picker = await screen.findByTestId('deploy-monitor-monitor-select');
        await waitFor(() => expect(optionValues(picker)).toEqual(['m-partner']));
      });

      it("lists the group organization's monitors and partner-wide monitors for an organization group", async () => {
        serveMonitors(owned);
        render(<DeployMonitorDialog preselectedGroupId="group-1" preselectedGroupOwner={{ ownerScope: 'organization', orgId: 'org1' }} open onClose={vi.fn()} onDeployed={vi.fn()} />);
        const picker = await screen.findByTestId('deploy-monitor-monitor-select');
        await waitFor(() => expect(optionValues(picker)).toEqual(['m-org1', 'm-partner']));
      });

      it('leaves out partner-wide monitors, and says so, for a caller who may not deploy them (#13450)', async () => {
        authState.user.canManagePartnerWide = false;
        serveMonitors(owned);
        render(<DeployMonitorDialog preselectedGroupId="group-1" preselectedGroupOwner={{ ownerScope: 'organization', orgId: 'org1' }} open onClose={vi.fn()} onDeployed={vi.fn()} />);
        const picker = await screen.findByTestId('deploy-monitor-monitor-select');
        await waitFor(() => expect(optionValues(picker)).toEqual(['m-org1']));
        expect(screen.getByTestId('deploy-monitor-partner-wide-hidden')).toHaveTextContent(
          i18n.t('monitoring:deploy.partnerWideMonitorsHidden'),
        );
      });

      it('says nothing about partner-wide monitors to a caller who may deploy them', async () => {
        serveMonitors(owned);
        render(<DeployMonitorDialog preselectedGroupId="group-1" preselectedGroupOwner={{ ownerScope: 'organization', orgId: 'org1' }} open onClose={vi.fn()} onDeployed={vi.fn()} />);
        const picker = await screen.findByTestId('deploy-monitor-monitor-select');
        await waitFor(() => expect(optionValues(picker)).toEqual(['m-org1', 'm-partner']));
        expect(screen.queryByTestId('deploy-monitor-partner-wide-hidden')).not.toBeInTheDocument();
      });

      it('says why no monitor is offered for a partner-wide group', async () => {
        serveMonitors(owned.filter((monitor) => monitor.orgId !== null));
        render(<DeployMonitorDialog preselectedGroupId="group-1" preselectedGroupOwner={{ ownerScope: 'partner', orgId: null }} open onClose={vi.fn()} onDeployed={vi.fn()} />);
        expect(await screen.findByTestId('deploy-monitor-no-monitors')).toHaveTextContent(
          i18n.t('monitoring:deploy.noMonitorsForPartnerGroup'),
        );
      });

      it('says why no monitor is offered for an organization group', async () => {
        serveMonitors(owned.filter((monitor) => monitor.orgId === 'org2'));
        render(<DeployMonitorDialog preselectedGroupId="group-1" preselectedGroupOwner={{ ownerScope: 'organization', orgId: 'org1' }} open onClose={vi.fn()} onDeployed={vi.fn()} />);
        expect(await screen.findByTestId('deploy-monitor-no-monitors')).toHaveTextContent(
          i18n.t('monitoring:deploy.noMonitorsForOrganizationGroup'),
        );
      });
    });

    it('shows no monitor picker when the monitor is given', async () => {
      render(<DeployMonitorDialog monitorId="m1" open onClose={vi.fn()} onDeployed={vi.fn()} />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(screen.queryByTestId('deploy-monitor-monitor-select')).not.toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalledWith('/monitor-definitions');
    });
  });
});

describe('DeployMonitorDialog policy list (#14905)', () => {
  const policies = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `cp${i + 1}`, name: `Policy ${i + 1}` }));
  /** 25 per answer by default and at most 100, as the API pages policies. */
  const pageOf = (url: string, count: number) => {
    const query = new URL(url, 'http://x').searchParams;
    const limit = Math.min(100, Number(query.get('limit') ?? 25));
    const page = Number(query.get('page') ?? 1);
    return json({ data: policies(count).slice((page - 1) * limit, page * limit), pagination: { page, limit, total: count } });
  };
  const open = () => render(<DeployMonitorDialog monitorId="m1" open onClose={vi.fn()} onDeployed={vi.fn()} />);

  beforeEach(() => vi.clearAllMocks());

  it('offers the policies of every page', async () => {
    fetchMock.mockImplementation(async (input: string) =>
      input.startsWith('/configuration-policies') ? pageOf(input, 130) : json({ data: [] }));
    open();
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-existing-select')).toHaveTextContent('Policy 130'));
    expect(screen.getByTestId('deploy-monitor-existing-select').querySelectorAll('option')).toHaveLength(131);
  });

  it('says that the policies could not be loaded, with Retry', async () => {
    let failing = true;
    fetchMock.mockImplementation(async (input: string) => {
      if (!input.startsWith('/configuration-policies')) return json({ data: [] });
      return failing ? json({}, false, 500) : pageOf(input, 1);
    });
    open();
    expect(await screen.findByTestId('deploy-monitor-policies-failed')).toHaveAttribute('role', 'alert');
    failing = false;
    fireEvent.click(screen.getByTestId('deploy-monitor-policies-retry'));
    await waitFor(() => expect(screen.getByTestId('deploy-monitor-existing-select')).toHaveTextContent('Policy 1'));
    expect(screen.queryByTestId('deploy-monitor-policies-failed')).toBeNull();
  });
});
