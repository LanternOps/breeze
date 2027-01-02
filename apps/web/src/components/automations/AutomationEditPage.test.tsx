import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const { getJwtClaimsMock, orgState } = vi.hoisted(() => ({
  getJwtClaimsMock: vi.fn<() => { scope: 'system' | 'partner' | 'organization' | null; partnerId: string | null; orgId: string | null }>(
    () => ({ scope: 'partner', partnerId: 'p-1', orgId: null }),
  ),
  orgState: {
    current: {
      currentOrgId: null as string | null,
      allOrgs: true,
      error: null as string | null,
      organizationsLoaded: true,
      organizations: [{ id: 'org-1', name: 'Acme' }],
    },
  },
}));
vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: getJwtClaimsMock, useJwtClaims: () => ({ status: 'resolved', claims: getJwtClaimsMock() }) };
});
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (state: typeof orgState.current) => unknown) =>
    selector ? selector(orgState.current) : orgState.current,
}));

const flowsGate = vi.hoisted(() => ({ value: { enabled: false, loaded: true } }));
vi.mock('../../stores/featuresStore', () => ({ useFlowsGate: () => flowsGate.value }));
import AutomationEditPage from './AutomationEditPage';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = 200): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const baseAutomation = {
  id: 'automation-1',
  name: 'Triage critical alerts',
  description: 'Handles incoming critical alerts',
  trigger: { type: 'event', eventType: 'alert.triggered' },
  conditions: [],
  onFailure: 'stop',
  notificationTargets: { channelIds: [] },
};

function mockEndpoints(automation: unknown) {
  fetchMock.mockImplementation((url: string) => {
    if (url === '/automations/automation-1') {
      return Promise.resolve(json({ automation }));
    }
    if (url.startsWith('/alerts/channels')) {
      const data = ['c1', 'c2', 'c3'].map((id) => ({ id, name: `Channel ${id}`, type: 'email' }));
      return Promise.resolve(json({ data, pagination: { page: 1, limit: 100, total: 3 } }));
    }
    return Promise.resolve(json({ data: [] }));
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  getJwtClaimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
  orgState.current = {
    currentOrgId: null,
    allOrgs: true,
    error: null,
    organizationsLoaded: true,
    organizations: [{ id: 'org-1', name: 'Acme' }],
  };
});

describe('AutomationEditPage back link (#7158 a11y)', () => {
  it('gives the icon-only back-to-automations link an accessible name', async () => {
    mockEndpoints({ ...baseAutomation, managedByAgentId: null, actions: [] });

    render(<AutomationEditPage automationId="automation-1" />);

    expect(await screen.findByRole('link', { name: 'Back to Jobs' })).toHaveAttribute('href', '/jobs');
  });
});

describe('AutomationEditPage managed automations', () => {
  it('renders a read-only notice instead of the editor for a managed automation', async () => {
    mockEndpoints({
      ...baseAutomation,
      managedByAgentId: 'agent-1',
      actions: [{ type: 'ai_triage' }],
    });

    render(<AutomationEditPage automationId="automation-1" />);

    expect(await screen.findByTestId('automation-managed-notice')).toBeInTheDocument();
    expect(screen.getByText('Managed by AI agent')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save Changes/i })).toBeNull();
  });

  it('renders the editor for an unmanaged automation', async () => {
    mockEndpoints({
      ...baseAutomation,
      managedByAgentId: null,
      actions: [{ type: 'run_script', scriptId: 's1' }],
    });

    render(<AutomationEditPage automationId="automation-1" />);

    expect(await screen.findByRole('button', { name: /Save Changes/i })).toBeInTheDocument();
    expect(screen.queryByTestId('automation-managed-notice')).toBeNull();
  });
});

describe('AutomationEditPage monitor-managed automations (#5287)', () => {
  it('renders a read-only banner with a link to the monitor instead of the editor', async () => {
    mockEndpoints({
      ...baseAutomation,
      managedByMonitorId: 'monitor-1',
      actions: [{ type: 'run_script', scriptId: 's1' }],
    });

    render(<AutomationEditPage automationId="automation-1" />);

    expect(await screen.findByTestId('automation-managed-notice')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save Changes/i })).toBeNull();

    const link = screen.getByTestId('automation-managed-monitor-link');
    expect(link).toHaveAttribute('href', '/alerts/monitors/monitor-1');
  });

  it('takes priority over the agent-managed banner when both are somehow set', async () => {
    mockEndpoints({
      ...baseAutomation,
      managedByAgentId: 'agent-1',
      managedByMonitorId: 'monitor-1',
      actions: [{ type: 'ai_triage' }],
    });

    render(<AutomationEditPage automationId="automation-1" />);

    expect(await screen.findByTestId('automation-managed-monitor-link')).toBeInTheDocument();
    expect(screen.queryByText('Managed by AI agent')).toBeNull();
  });
});

/**
 * #4888 — the run-context override has to survive the last hop.
 *
 * `buildActionPayload` reconstructs every action field by field rather than
 * spreading the form values, so a field added to the form and not added there
 * is dropped between the operator clicking Save and the request leaving the
 * browser — silently, with no error and the UI still showing the selection.
 * That is exactly the bug #4888 was filed for, one layer below where a
 * component-level test on `AutomationForm`'s `onSubmit` can see it. These
 * assert on the actual PUT body.
 */
describe('AutomationEditPage — run_script run context (#4888)', () => {
  function putBody(): Record<string, unknown> {
    const call = fetchMock.mock.calls.find(
      ([url, init]) => url === '/automations/automation-1' && (init as RequestInit | undefined)?.method === 'PUT',
    )!;
    return JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>;
  }

  async function editAndSave(action: Record<string, unknown>, mutate?: () => void) {
    mockEndpoints({ ...baseAutomation, managedByAgentId: null, actions: [action] });
    render(<AutomationEditPage automationId="automation-1" />);
    const save = await screen.findByRole('button', { name: /Save Changes/i });
    mutate?.();
    fireEvent.click(save);
    await waitFor(() => expect(putBody()).toBeTruthy());
  }

  it('sends the chosen run context in the PUT body', async () => {
    await editAndSave({ type: 'run_script', scriptId: 's1' }, () => {
      fireEvent.change(screen.getByTestId('action-0-run-as-select'), { target: { value: 'user' } });
    });

    expect((putBody().actions as Array<Record<string, unknown>>)[0]).toMatchObject({
      type: 'run_script',
      scriptId: 's1',
      runAs: 'user',
    });
  });

  it('omits runAs entirely while the action is on "Script default"', async () => {
    await editAndSave({ type: 'run_script', scriptId: 's1' });

    // Omitted, NOT sent as 'system': the launch-time enum cannot express
    // `elevated`, so a concrete value here would silently downgrade an
    // elevated script.
    expect((putBody().actions as Array<Record<string, unknown>>)[0]).not.toHaveProperty('runAs');
  });

  it('reads a stored override back into the form and round-trips it untouched', async () => {
    await editAndSave({ type: 'run_script', scriptId: 's1', runAs: 'user' });

    expect((screen.getByTestId('action-0-run-as-select') as HTMLSelectElement).value).toBe('user');
    expect((putBody().actions as Array<Record<string, unknown>>)[0]).toMatchObject({ runAs: 'user' });
  });

  /**
   * `elevated` is a legal stored value that this control cannot hand out.
   * Opening such an automation for an unrelated edit must not downgrade it —
   * the select shows it (disabled) and the save preserves it.
   */
  it('preserves a stored elevated override through an unrelated edit', async () => {
    await editAndSave({ type: 'run_script', scriptId: 's1', runAs: 'elevated' });

    expect((screen.getByTestId('action-0-run-as-select') as HTMLSelectElement).value).toBe('elevated');
    expect((putBody().actions as Array<Record<string, unknown>>)[0]).toMatchObject({ runAs: 'elevated' });
  });

  /**
   * #5128 W4 — `whenOffline` is the second field to go through the field-by-field
   * `buildActionPayload`, so it carries exactly the drop risk the block comment
   * above describes. `AutomationForm.test.tsx` asserts on that component's own
   * `onSubmit` prop, which is one layer ABOVE where such a drop happens; these
   * assert on the PUT body that actually leaves the browser.
   */
  it('sends the chosen offline behaviour in the PUT body (run_script)', async () => {
    await editAndSave({ type: 'run_script', scriptId: 's1' }, () => {
      fireEvent.change(screen.getByTestId('action-0-when-offline-select'), { target: { value: 'skip' } });
    });

    expect((putBody().actions as Array<Record<string, unknown>>)[0]).toMatchObject({
      type: 'run_script',
      whenOffline: 'skip',
    });
  });

  it('sends the chosen offline behaviour in the PUT body (execute_command)', async () => {
    await editAndSave({ type: 'execute_command', command: 'whoami' }, () => {
      fireEvent.change(screen.getByTestId('action-0-when-offline-select'), { target: { value: 'skip' } });
    });

    expect((putBody().actions as Array<Record<string, unknown>>)[0]).toMatchObject({
      type: 'execute_command',
      command: 'whoami',
      whenOffline: 'skip',
    });
  });

  it('omits whenOffline entirely for an automation authored before the field existed', async () => {
    await editAndSave({ type: 'run_script', scriptId: 's1' });

    // The control SHOWS Queue (the server's default), but the payload must not
    // gain a field the operator never chose — a pre-#5128 action has to
    // round-trip byte-identically through an unrelated edit.
    expect((screen.getByTestId('action-0-when-offline-select') as HTMLSelectElement).value).toBe('queue');
    expect((putBody().actions as Array<Record<string, unknown>>)[0]).not.toHaveProperty('whenOffline');
  });

  it('reads a stored skip back into the form and round-trips it through an unrelated edit', async () => {
    await editAndSave({ type: 'run_script', scriptId: 's1', whenOffline: 'skip' });

    expect((screen.getByTestId('action-0-when-offline-select') as HTMLSelectElement).value).toBe('skip');
    expect((putBody().actions as Array<Record<string, unknown>>)[0]).toMatchObject({ whenOffline: 'skip' });
  });
});

describe('AutomationEditPage — alert workflow filter round-trip (#6367 W05c2)', () => {
  it('preserves the loaded filter on an unrelated edit', async () => {
    const filter = { ruleId: 'r1', severity: ['critical'], kind: ['cpu'] };
    mockEndpoints({
      ...baseAutomation,
      trigger: { ...baseAutomation.trigger, filter },
      actions: [{ type: 'execute_command', command: 'echo test' }],
    });

    render(<AutomationEditPage automationId="automation-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /Save Changes/i }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')).toBe(true));

    const call = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')!;
    expect(JSON.parse(String((call[1] as RequestInit).body)).trigger.filter).toEqual(filter);
  });
});

describe('AutomationEditPage — Jobs moving to Flows (#5221 W06)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    flowsGate.value = { enabled: false, loaded: true };
  });

  it('switched row is read-only with a flow link', async () => {
    mockEndpoints({ ...baseAutomation, conversion: { id: 'c-1', state: 'switched', flowId: 'f-1' } });
    render(<AutomationEditPage automationId="automation-1" />);
    const link = await screen.findByTestId('automation-moved-flow-link');
    expect(link.getAttribute('href')).toBe('/flows/f-1');
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
  });

  it('a shadow conversion keeps the editor (editing resets the shadow server-side)', async () => {
    mockEndpoints({ ...baseAutomation, conversion: { id: 'c-1', state: 'shadow', flowId: 'f-1' } });
    render(<AutomationEditPage automationId="automation-1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/automations/automation-1'));
    expect(screen.queryByTestId('automation-moved-notice')).toBeNull();
  });

  // #12310: a flow can only be drafted in AI chat, so /jobs/new is the form
  // whether Flows is on or off.
  it.each([[true], [false]])('/jobs/new renders the Job form (Flows on: %s)', async (enabled) => {
    flowsGate.value = { enabled, loaded: true };
    fetchMock.mockImplementation(() => Promise.resolve(json({ data: [] })));
    const { container } = render(<AutomationEditPage isNew />);
    await waitFor(() => expect(container.querySelector('form')).not.toBeNull());
    expect(screen.queryByTestId('automation-new-opens-flows')).toBeNull();
    expect(container.querySelector('a[href="/flows"]')).toBeNull();
  });
});

/** The body of the one write to `url`. */
function sentBody(method: 'PUT' | 'POST'): Record<string, unknown> {
  const call = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === method);
  if (!call) throw new Error(`no ${method} was sent`);
  return JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>;
}

async function renameAndSave(name: string) {
  fireEvent.change(await screen.findByLabelText('Job name'), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
  await waitFor(() => expect(sentBody('PUT')).toBeTruthy());
}

describe('AutomationEditPage — the time zone of a schedule', () => {
  const zoneSpy = () =>
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      timeZone: 'America/Denver', locale: 'en-US', calendar: 'gregory', numberingSystem: 'latn',
    } as Intl.ResolvedDateTimeFormatOptions);
  let spy: ReturnType<typeof zoneSpy>;
  beforeEach(() => { spy = zoneSpy(); });
  afterEach(() => { spy.mockRestore(); });

  const scheduled = (trigger: Record<string, unknown>) => ({
    ...baseAutomation,
    trigger: { type: 'schedule', cronExpression: '0 2 * * *', ...trigger },
    actions: [{ type: 'run_script', scriptId: 's1' }],
  });

  it('shows the stored zone beside the schedule', async () => {
    mockEndpoints(scheduled({ timezone: 'Europe/Berlin' }));
    render(<AutomationEditPage automationId="automation-1" />);
    expect(await screen.findByTestId('automation-schedule-timezone')).toHaveTextContent('Europe/Berlin');
  });

  it('keeps the stored zone when something else is changed', async () => {
    mockEndpoints(scheduled({ timezone: 'Europe/Berlin' }));
    render(<AutomationEditPage automationId="automation-1" />);
    await renameAndSave('Renamed');
    expect(sentBody('PUT').trigger).toEqual({ type: 'schedule', cronExpression: '0 2 * * *', timezone: 'Europe/Berlin' });
  });

  it('a stored schedule without a zone runs in UTC, so UTC is shown and saved', async () => {
    mockEndpoints(scheduled({}));
    render(<AutomationEditPage automationId="automation-1" />);
    expect(await screen.findByTestId('automation-schedule-timezone')).toHaveTextContent('UTC');

    await renameAndSave('Renamed');
    expect(sentBody('PUT').trigger).toMatchObject({ timezone: 'UTC' });
  });

  describe('a stored zone the browser does not know', () => {
    const unknown = scheduled({ timezone: 'Mars/Olympus' });
    const puts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');

    it('is named, and the job is not saved until a zone is chosen', async () => {
      mockEndpoints(unknown);
      render(<AutomationEditPage automationId="automation-1" />);
      expect(await screen.findByTestId('automation-timezone-select-invalid')).toHaveTextContent('Mars/Olympus');

      fireEvent.change(screen.getByLabelText('Job name'), { target: { value: 'Renamed' } });
      fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
      await waitFor(() => expect(screen.getByTestId('automation-timezone-select-trigger')).toHaveFocus());
      expect(screen.getByTestId('automation-timezone-select-trigger')).toHaveAccessibleName('Time zone: Mars/Olympus');
      expect(puts()).toHaveLength(0);

      fireEvent.click(screen.getByTestId('automation-timezone-select-trigger'));
      fireEvent.click(screen.getByTestId('automation-timezone-select-option-Europe/Berlin'));
      expect(screen.queryByTestId('automation-timezone-select-invalid')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
      await waitFor(() => expect(sentBody('PUT').trigger).toEqual({
        type: 'schedule', cronExpression: '0 2 * * *', timezone: 'Europe/Berlin',
      }));
    });

    it('does not hold back a job that no longer runs on a schedule', async () => {
      mockEndpoints(unknown);
      render(<AutomationEditPage automationId="automation-1" />);
      fireEvent.click(await screen.findByRole('button', { name: /^Manual/ }));
      await renameAndSave('By hand');
      expect(sentBody('PUT').trigger).toEqual({ type: 'manual' });
    });
  });

  it('a new job takes the zone of the browser and shows it', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ data: [] })));
    render(<AutomationEditPage isNew />);
    fireEvent.click(await screen.findByRole('button', { name: /^Schedule/ }));
    expect(screen.getByTestId('automation-schedule-timezone')).toHaveTextContent('America/Denver');

    fireEvent.change(screen.getByLabelText('Job name'), { target: { value: 'Nightly' } });
    fireEvent.click(screen.getByRole('button', { name: /Create/i }));
    await waitFor(() => expect(sentBody('POST').trigger).toMatchObject({ type: 'schedule', timezone: 'America/Denver' }));
  });

  it('a job that had no schedule takes the zone of the browser when it gets one', async () => {
    mockEndpoints({ ...baseAutomation, trigger: { type: 'manual' }, actions: [{ type: 'run_script', scriptId: 's1' }] });
    render(<AutomationEditPage automationId="automation-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /^Schedule/ }));
    fireEvent.change(screen.getByLabelText('Cron Expression'), { target: { value: '0 9 * * *' } });

    await renameAndSave('Now scheduled');
    expect(sentBody('PUT').trigger).toEqual({ type: 'schedule', cronExpression: '0 9 * * *', timezone: 'America/Denver' });
  });
});

describe('AutomationEditPage — what the form does not show survives a save', () => {
  const runScript = {
    type: 'run_script', scriptId: 's1', parameters: { path: 'C:\\Temp', retries: 3, force: true }, runAs: 'elevated', whenOffline: 'skip',
  };
  const notification = {
    type: 'send_notification', notificationChannelId: 'c1', title: 'Cleanup done', message: 'All went well', severity: 'low',
  };
  const alert = { type: 'create_alert', alertSeverity: 'high', alertMessage: 'Disk is full', alertTitle: 'Disk' };
  const command = { type: 'execute_command', command: 'Restart-Service Spooler', shell: 'powershell', whenOffline: 'queue' };
  const deploy = { type: 'deploy_software', catalogId: 'k1' };

  const fullJob = {
    ...baseAutomation,
    trigger: { type: 'schedule', cronExpression: '0 2 * * *', timezone: 'Europe/Berlin' },
    conditions: { type: 'all' },
    actions: [runScript, notification, alert, command, deploy],
    onFailure: 'notify',
    notificationTargets: { channelIds: ['c1', 'c2', 'c3'], emails: ['oncall@example.com'] },
  };
  const actionsSent = () => sentBody('PUT').actions as Array<Record<string, unknown>>;

  it('a job with every field, renamed, is sent as it was stored apart from the name', async () => {
    mockEndpoints(fullJob);
    render(<AutomationEditPage automationId="automation-1" />);
    await renameAndSave('Renamed');
    const { name, description, trigger, conditions, actions, onFailure, notificationTargets } = { ...fullJob, name: 'Renamed' };
    expect(sentBody('PUT')).toEqual({ name, description, trigger, conditions, actions, onFailure, notificationTargets });
  });

  it('a webhook job keeps its address and sends no secret it was not given', async () => {
    mockEndpoints({
      ...fullJob,
      trigger: {
        type: 'webhook', webhookUrl: 'https://hooks.example.com/job',
        secret: { redacted: true, hasSecret: true, masked: '********' },
      },
    });
    render(<AutomationEditPage automationId="automation-1" />);
    await renameAndSave('Renamed');
    expect(sentBody('PUT').trigger).toEqual({ type: 'webhook', webhookUrl: 'https://hooks.example.com/job' });
  });

  it('an old webhook job without a secret says that it needs one before it is saved', async () => {
    mockEndpoints({ ...fullJob, trigger: { type: 'webhook', webhookUrl: 'https://hooks.example.com/job' } });
    render(<AutomationEditPage automationId="automation-1" />);
    expect(await screen.findByLabelText(/Webhook Secret/)).toBeRequired();
  });

  it('a webhook job with a stored secret does not ask for it again', async () => {
    mockEndpoints({ ...fullJob, trigger: { type: 'webhook', webhookUrl: 'https://hooks.example.com/job', secret: { redacted: true, hasSecret: true, masked: '********' } } });
    render(<AutomationEditPage automationId="automation-1" />);
    expect(await screen.findByLabelText(/Webhook Secret/)).not.toBeRequired();
  });

  it('removing an action leaves each other action with its own fields', async () => {
    mockEndpoints({ ...fullJob, actions: [runScript, notification, { ...notification, title: 'Second', message: 'Other text' }, command] });
    render(<AutomationEditPage automationId="automation-1" />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Remove action' }))[1]!);
    await renameAndSave('Renamed');
    expect(actionsSent()).toEqual([runScript, { ...notification, title: 'Second', message: 'Other text' }, command]);
  });

  it('an action added after a removal takes nothing from the removed one', async () => {
    mockEndpoints({ ...fullJob, actions: [deploy, runScript] });
    render(<AutomationEditPage automationId="automation-1" />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Remove action' }))[1]!);
    fireEvent.click(screen.getByRole('button', { name: 'Add Action' }));
    await renameAndSave('Renamed');
    expect(actionsSent()[0]).toEqual(deploy);
    expect(actionsSent()[1]).not.toHaveProperty('parameters');
    expect(actionsSent()[1]).not.toHaveProperty('runAs');
  });

  it('a changed action type drops what belongs to the old type and leaves the other actions alone', async () => {
    mockEndpoints({ ...fullJob, actions: [runScript, notification] });
    render(<AutomationEditPage automationId="automation-1" />);
    fireEvent.change((await screen.findAllByLabelText('Action type'))[0]!, { target: { value: 'execute_command' } });
    fireEvent.change(screen.getByPlaceholderText('systemctl restart nginx'), { target: { value: 'whoami' } });
    await renameAndSave('Renamed');
    expect(actionsSent()).toEqual([{ type: 'execute_command', command: 'whoami', whenOffline: 'skip' }, notification]);
  });

  it('an action type changed there and back is as it was stored', async () => {
    mockEndpoints({ ...fullJob, actions: [notification] });
    render(<AutomationEditPage automationId="automation-1" />);
    const type = (await screen.findAllByLabelText('Action type'))[0]!;
    fireEvent.change(type, { target: { value: 'create_alert' } });
    fireEvent.change(type, { target: { value: 'send_notification' } });
    await renameAndSave('Renamed');
    expect(actionsSent()).toEqual([notification]);
  });

  it('clearing a field the form does show is not undone by the stored value', async () => {
    mockEndpoints({ ...fullJob, actions: [{ ...runScript, runAs: 'user' }] });
    render(<AutomationEditPage automationId="automation-1" />);
    fireEvent.change(await screen.findByTestId('action-0-run-as-select'), { target: { value: '' } });
    await renameAndSave('Renamed');
    expect(actionsSent()[0]).not.toHaveProperty('runAs');
    expect(actionsSent()[0]).toMatchObject({ parameters: runScript.parameters });
  });

  describe('failure channels after the first', () => {
    function mockJobAndChannels(channelIds: string[]) {
      fetchMock.mockImplementation((url: string) => {
        if (url === '/automations/automation-1') return Promise.resolve(json({ automation: fullJob }));
        if (url.startsWith('/alerts/channels')) {
          return Promise.resolve(json({ data: channelIds.map((id) => ({ id, name: `Channel ${id}`, type: 'email' })) }));
        }
        return Promise.resolve(json({ data: [] }));
      });
    }
    const listed = () => screen.getByTestId('automation-other-failure-channels');

    it('are listed, and another first channel replaces only the first', async () => {
      mockJobAndChannels(['c1', 'c2', 'c3', 'c9']);
      render(<AutomationEditPage automationId="automation-1" />);
      expect(await screen.findByText('Channel c2')).toBeInTheDocument();
      expect(listed()).toHaveTextContent('Channel c3');
      fireEvent.change(screen.getByTestId('automation-failure-channel'), { target: { value: 'c9' } });
      await renameAndSave('Renamed');
      expect(sentBody('PUT').notificationTargets).toEqual({ channelIds: ['c9', 'c2', 'c3'], emails: ['oncall@example.com'] });
    });

    it('one of them chosen as the first is no longer listed below it', async () => {
      mockJobAndChannels(['c1', 'c2', 'c3']);
      render(<AutomationEditPage automationId="automation-1" />);
      await screen.findByText('Channel c2');
      fireEvent.change(screen.getByTestId('automation-failure-channel'), { target: { value: 'c2' } });
      expect(listed()).not.toHaveTextContent('Channel c2');
      expect(listed()).toHaveTextContent('Channel c3');
    });

    // The server refuses a job that names a deleted channel, so it must be possible to take one off.
    it('a channel that no longer exists is listed and can be taken off', async () => {
      mockJobAndChannels(['c1', 'c3']);
      render(<AutomationEditPage automationId="automation-1" />);
      expect(await screen.findByText('Channel c3')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Stop notifying c2 (not in the list)' }));
      await renameAndSave('Renamed');
      expect(sentBody('PUT').notificationTargets).toEqual({ channelIds: ['c1', 'c3'], emails: ['oncall@example.com'] });
    });
  });

  describe('clearing who is told about a failure', () => {
    const NEEDS_CHANNEL = /needs a channel/;
    const save = () => fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    const puts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');

    async function open(job: Partial<typeof fullJob>, channelIds: string[]) {
      fetchMock.mockImplementation((url: string) => {
        if (url === '/automations/automation-1') return Promise.resolve(json({ automation: { ...fullJob, ...job } }));
        if (url.startsWith('/alerts/channels')) {
          return Promise.resolve(json({ data: channelIds.map((id) => ({ id, name: `Channel ${id}`, type: 'email' })) }));
        }
        return Promise.resolve(json({ data: [] }));
      });
      render(<AutomationEditPage automationId="automation-1" />);
      await screen.findByLabelText('Job name');
    }

    it('with every channel taken off, "notify" is refused before saving and "stop" clears them', async () => {
      await open({ notificationTargets: { channelIds: ['c1', 'c2'], emails: [] } }, ['c1', 'c2']);
      await screen.findByText('Channel c2');
      fireEvent.change(screen.getByTestId('automation-failure-channel'), { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: 'Stop notifying Channel c2' }));
      save();
      expect(await screen.findByText(NEEDS_CHANNEL)).toBeInTheDocument();
      expect(puts()).toHaveLength(0);

      fireEvent.click(screen.getByRole('button', { name: /^Stop Execution/ }));
      save();
      await waitFor(() => expect(sentBody('PUT')).toMatchObject({ onFailure: 'stop', notificationTargets: null }));
    });

    it('a first channel that no longer exists is named, and "stop" clears it', async () => {
      await open({ notificationTargets: { channelIds: ['gone'], emails: [] } }, ['c1']);
      const select = screen.getByTestId<HTMLSelectElement>('automation-failure-channel');
      await waitFor(() => expect(select).toHaveTextContent('Channel c1'));
      expect(select.selectedOptions[0]).toHaveTextContent('gone (not in the list)');

      fireEvent.click(screen.getByRole('button', { name: /^Stop Execution/ }));
      save();
      await waitFor(() => expect(sentBody('PUT')).toMatchObject({ onFailure: 'stop', notificationTargets: null }));
    });

    it('a chosen channel answers the refusal', async () => {
      await open({ notificationTargets: { channelIds: ['gone'], emails: [] } }, ['c1']);
      const select = screen.getByTestId('automation-failure-channel');
      await waitFor(() => expect(select).toHaveTextContent('Channel c1'));
      fireEvent.change(select, { target: { value: '' } });
      save();
      expect(await screen.findByText(NEEDS_CHANNEL)).toBeInTheDocument();
      fireEvent.change(select, { target: { value: 'c1' } });
      await waitFor(() => expect(screen.queryByText(NEEDS_CHANNEL)).not.toBeInTheDocument());
      save();
      await waitFor(() => expect(sentBody('PUT').notificationTargets).toEqual({ channelIds: ['c1'], emails: [] }));
    });

    // Not in use and not on screen: an unrelated edit leaves them alone.
    it('a job that already stops keeps its stored channels when it is renamed', async () => {
      await open({ onFailure: 'stop', notificationTargets: { channelIds: ['c1'], emails: [] } }, ['c1']);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/^\/alerts\/channels/)));
      await renameAndSave('Renamed');
      expect(sentBody('PUT')).not.toHaveProperty('notificationTargets');
    });

    it('a job that already stops is saved without a stored channel that no longer exists', async () => {
      await open({ onFailure: 'stop', notificationTargets: { channelIds: ['gone'], emails: [] } }, ['c1']);
      // The list must be read before it can say that a channel is gone.
      await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/^\/alerts\/channels/)));
      await act(async () => {});
      await renameAndSave('Renamed');
      expect(sentBody('PUT').notificationTargets).toBeNull();
    });
  });
});
