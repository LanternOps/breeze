/** Tool Catalog W5 (#5220) D4 — built-in step rendering in the flow step list. */
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowStepList } from './FlowStepList';
import { resetFlowLookups } from './flowLookups';
import { runLogoutHooks } from '../../stores/logoutHooks';
import { useOrgStore } from '../../stores/orgStore';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth, registerOrgIdProvider: vi.fn() }));

const SCRIPT_ID = '22222222-2222-4222-8222-222222222222';
const CHANNEL_ID = '11111111-1111-4111-8111-111111111111';
const json = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

beforeEach(() => {
  resetFlowLookups();
  fetchWithAuth.mockReset();
  // Default: lists unavailable, so steps fall back to the id.
  fetchWithAuth.mockResolvedValue(json({}, false));
});

const orgStoreBefore = useOrgStore.getState();
afterEach(() => useOrgStore.setState(orgStoreBefore, true));

const step = (id: string, tool: string, input: Record<string, unknown>) =>
  ({ id, tool, input, approval: 'default', onFailure: 'stop', timeoutSec: 60 }) as never;
const summary = (id: string, tool: string, tier: 1 | 2 | 3) =>
  ({ id, tool, source: 'builtin', tier, approval: 'default' }) as never;

describe('FlowStepList built-in steps', () => {
  it('notify shows the built-in label and the literal channel id', () => {
    render(
      <FlowStepList
        steps={[step('tell', 'notify', { channelId: '11111111-1111-4111-8111-111111111111', message: 'hi' })]}
        summaries={[summary('tell', 'notify', 3)]}
      />,
    );
    const el = screen.getByTestId('flow-step-builtin-tell');
    expect(screen.getByTestId('flow-step-tell-tool').textContent).toBe('Send a notice');
    expect(el.textContent).toContain('Channel: 11111111-1111-4111-8111-111111111111');
  });

  it('http_request shows method, origin, tier and the anonymous note', () => {
    render(
      <FlowStepList
        steps={[step('call', 'http_request', { method: 'GET', url: 'https://api.example.com/v1/x?y=1' })]}
        summaries={[summary('call', 'http_request', 2)]}
      />,
    );
    const el = screen.getByTestId('flow-step-builtin-call');
    expect(screen.getByTestId('flow-step-call-tool').textContent).toBe('Call an outside API');
    expect(el.textContent).toContain('GET https://api.example.com');
    expect(el.textContent).not.toContain('/v1/x');
    expect(el.textContent).toContain('Anonymous (no credentials)');
    expect(screen.getByTestId('flow-step-call-tier').textContent).toContain('2');
  });

  it('http_request with a templated url shows it raw', () => {
    render(
      <FlowStepList
        steps={[step('call', 'http_request', { method: 'POST', url: '{{ inputs.url }}' })]}
        summaries={[summary('call', 'http_request', 3)]}
      />,
    );
    expect(screen.getByTestId('flow-step-builtin-call').textContent).toContain('POST {{ inputs.url }}');
  });

  it('ai shows its tools and the output schema top-level fields', () => {
    render(
      <FlowStepList
        steps={[
          step('ask', 'ai', {
            prompt: 'p',
            tools: ['query_devices', 'get_device_details'],
            output: { type: 'object', properties: { verdict: { type: 'string' }, score: { type: 'number' } } },
          }),
        ]}
        summaries={[summary('ask', 'ai', 1)]}
      />,
    );
    const el = screen.getByTestId('flow-step-builtin-ask');
    expect(screen.getByTestId('flow-step-ask-tool').textContent).toBe('Ask the AI');
    expect(el.textContent).toContain('Tools: query_devices, get_device_details');
    expect(el.textContent).toContain('Result fields: verdict, score');
  });

  it('ai with no tools says so', () => {
    render(<FlowStepList steps={[step('ask', 'ai', { prompt: 'p', tools: [] })]} summaries={[summary('ask', 'ai', 1)]} />);
    expect(screen.getByTestId('flow-step-builtin-ask').textContent).toContain('No tools');
  });

  it('run_script_on_targets shows the script, the device set and the offline policy (#5221)', () => {
    render(
      <FlowStepList
        steps={[
          step('a0_run_script', 'run_script_on_targets', { scriptId: 's-1', target: { type: 'groups', groupIds: ['g'] }, whenOffline: 'queue' }),
          step('a1_run_script', 'run_script_on_targets', { scriptId: 's-2', fromStep: { stepId: 'a0_run_script', set: 'succeeded' }, whenOffline: 'skip' }),
        ]}
        summaries={[summary('a0_run_script', 'run_script_on_targets', 3), summary('a1_run_script', 'run_script_on_targets', 3)]}
        compact
      />,
    );
    const first = screen.getByTestId('flow-step-builtin-a0_run_script').textContent;
    expect(screen.getByTestId('flow-step-a0_run_script-tool').textContent).toBe('Run a script on devices');
    expect(first).toContain('Script s-1');
    expect(first).toContain('Device groups');
    expect(first).toContain('Offline devices: queued');
    const second = screen.getByTestId('flow-step-builtin-a1_run_script').textContent;
    expect(second).toContain('Devices that succeeded in a0_run_script');
    expect(second).toContain('Offline devices: skipped');
  });

  it('resolve_targets names the triggering device; create_alert its severity (#5221)', () => {
    render(
      <FlowStepList
        steps={[
          step('targets', 'resolve_targets', { deviceIds: ['{{trigger.device.id}}'] }),
          step('a0_alert', 'create_alert', { deviceId: '{{item.id}}', severity: 'high', message: 'm' }),
        ]}
        summaries={[summary('targets', 'resolve_targets', 1), summary('a0_alert', 'create_alert', 2)]}
        compact
      />,
    );
    expect(screen.getByTestId('flow-step-builtin-targets').textContent).toContain('The device from the event');
    expect(screen.getByTestId('flow-step-a0_alert-tool').textContent).toBe('Raise an alert');
    expect(screen.getByTestId('flow-step-builtin-a0_alert').textContent).toContain('Severity High');
  });
});

describe('FlowStepList step badges and defaults (#9937)', () => {
  it('labels a step whose tool did not resolve as an unknown tool, not a core tool', () => {
    render(
      <FlowStepList
        steps={[step('bogus', 'not_a_real_tool', {})]}
        summaries={[{ id: 'bogus', tool: 'not_a_real_tool', source: 'unknown', tier: null, approval: 'default' }]}
      />,
    );
    expect(screen.getByTestId('flow-step-bogus-source').textContent).toBe('Unknown tool');
    expect(screen.queryByText('Core tool')).toBeNull();
  });

  it('still labels a resolved core tool as a core tool', () => {
    render(
      <FlowStepList
        steps={[step('read', 'get_device_details', {})]}
        summaries={[{ id: 'read', tool: 'get_device_details', source: 'core', tier: 1, approval: 'default' }]}
      />,
    );
    expect(screen.getByTestId('flow-step-read-source').textContent).toBe('Core tool');
  });

  it('shows the schema defaults when a stored step omits onFailure and timeoutSec', () => {
    const bare = { id: 'clean', tool: 'run_script', input: {}, approval: 'default' } as never;
    render(<FlowStepList steps={[bare]} summaries={[summary('clean', 'run_script', 3)]} />);
    expect(screen.getByTestId('flow-step-clean-on-failure').textContent).toBe('Stop');
    expect(screen.getByTestId('flow-step-clean-timeout').textContent).toBe('5 minutes');
  });

  it('shows the stored onFailure and timeoutSec when present', () => {
    const custom = { id: 'go', tool: 'run_script', input: {}, approval: 'default', onFailure: 'continue', timeoutSec: 900 } as never;
    render(<FlowStepList steps={[custom]} summaries={[summary('go', 'run_script', 3)]} />);
    expect(screen.getByTestId('flow-step-go-on-failure').textContent).toBe('Continue');
    expect(screen.getByTestId('flow-step-go-timeout').textContent).toBe('15 minutes');
  });
});

describe('FlowStepList names instead of ids', () => {
  const lists = () =>
    fetchWithAuth.mockImplementation(async (url: string) =>
      url.startsWith('/scripts')
        ? json({ data: [{ id: SCRIPT_ID, name: 'Clear temp files' }] })
        : json({ data: [{ id: CHANNEL_ID, name: 'Ops Slack', type: 'slack' }] }),
    );

  it('shows the script name, keeping the id on hover', async () => {
    lists();
    render(
      <FlowStepList
        steps={[step('run', 'run_script_on_targets', { scriptId: SCRIPT_ID, target: { type: 'all' } })]}
        summaries={[summary('run', 'run_script_on_targets', 3)]}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Script Clear temp files'));
    expect(screen.getByTestId('flow-step-builtin-run').textContent).not.toContain(SCRIPT_ID);
    expect(screen.getByTitle(SCRIPT_ID)).toBeTruthy();
  });

  it('links the script and the channel that the viewer can read, and leaves the others as text', async () => {
    lists();
    const other = '99999999-2222-4222-8222-222222222222';
    render(
      <FlowStepList
        steps={[
          step('run', 'run_script_on_targets', { scriptId: SCRIPT_ID, target: { type: 'all' } }),
          step('gone', 'run_script_on_targets', { scriptId: other, target: { type: 'all' } }),
          step('tell', 'notify', { channelId: CHANNEL_ID, message: 'hi' }),
        ]}
        summaries={[summary('run', 'run_script_on_targets', 3), summary('gone', 'run_script_on_targets', 3), summary('tell', 'notify', 3)]}
      />,
    );
    const script = await screen.findByTestId('script-record-link');
    expect(script).toHaveAttribute('href', `/scripts/${SCRIPT_ID}`);
    expect(script.textContent).toBe('Clear temp files');
    const channel = await screen.findByTestId('notificationChannel-record-link');
    expect(channel).toHaveAttribute('href', `/alerts/delivery#channel=${CHANNEL_ID}`);
    // The delivery page opens the form of the channel that this address names (`useRecordForm('channel')`).
    expect(channel.textContent).toBe('Ops Slack');
    expect(screen.getByTestId('flow-step-builtin-tell').textContent).toContain('Channel: Ops Slack');
    expect(screen.queryByText('Open delivery settings')).toBeNull();
    expect(screen.getAllByTestId('script-record-link')).toHaveLength(1);
    expect(screen.getByTestId('flow-step-builtin-gone').textContent).toContain('A script that was deleted or that you cannot see');
  });

  // The delivery page opens a channel only under its own scope: its organization, or all organizations for one of the MSP.
  it.each([
    ['of one organization, with all chosen', 'org-a', null, 'Acme'],
    ['of one organization, with another chosen', 'org-a', 'org-b', 'Acme'],
    ['of the MSP, with one organization chosen', null, 'org-b', 'All organizations'],
  ])('a channel %s is a name with what to choose, not a link that opens nothing', async (_name, owner, current, choose) => {
    useOrgStore.setState({ currentOrgId: current, allOrgs: current === null, organizations: [{ id: 'org-a', name: 'Acme' }, { id: 'org-b', name: 'Beta' }] as never });
    fetchWithAuth.mockResolvedValue(json({ data: [{ id: CHANNEL_ID, name: 'Ops Slack', type: 'slack', orgId: owner }] }));
    render(<FlowStepList steps={[step('tell', 'notify', { channelId: CHANNEL_ID, message: 'hi' })]} summaries={[summary('tell', 'notify', 3)]} />);
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-tell').textContent).toContain('Channel: Ops Slack'));
    expect(screen.queryByTestId('notificationChannel-record-link')).toBeNull();
    expect(screen.getByTestId('flow-step-channel-scope').textContent).toContain(choose);
  });

  it.each([['its organization', 'org-a'], ['all organizations, for one of the MSP', null]])('a channel is a link with %s chosen', async (_name, owner) => {
    useOrgStore.setState({ currentOrgId: owner, allOrgs: owner === null, organizations: [{ id: 'org-a', name: 'Acme' }] as never });
    fetchWithAuth.mockResolvedValue(json({ data: [{ id: CHANNEL_ID, name: 'Ops Slack', type: 'slack', orgId: owner }] }));
    render(<FlowStepList steps={[step('tell', 'notify', { channelId: CHANNEL_ID, message: 'hi' })]} summaries={[summary('tell', 'notify', 3)]} />);
    expect(await screen.findByTestId('notificationChannel-record-link')).toHaveAttribute('href', `/alerts/delivery#channel=${CHANNEL_ID}`);
    expect(screen.queryByTestId('flow-step-channel-scope')).toBeNull();
  });

  it('links the script of a run_script step, and leaves a value from the run as text', async () => {
    lists();
    render(
      <FlowStepList
        steps={[
          step('run', 'run_script', { scriptId: SCRIPT_ID, deviceIds: ['d'] }),
          step('dyn', 'run_script', { scriptId: '{{ inputs.script }}', deviceIds: ['d'] }),
        ]}
        summaries={[summary('run', 'run_script', 3), summary('dyn', 'run_script', 3)]}
      />,
    );
    expect(await screen.findByTestId('script-record-link')).toHaveAttribute('href', `/scripts/${SCRIPT_ID}`);
    expect(screen.getByTestId('flow-step-script-run').textContent).toBe('Script Clear temp files');
    expect(screen.getByTestId('flow-step-script-dyn').textContent).toBe('Script {{ inputs.script }}');
  });

  it('links nothing when the lists are refused', async () => {
    render(<FlowStepList steps={[step('tell', 'notify', { channelId: CHANNEL_ID, message: 'hi' })]} summaries={[summary('tell', 'notify', 3)]} />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(screen.queryByTestId('notificationChannel-record-link')).toBeNull();
  });

  it('resolves a built-in script name by asking for system scripts', async () => {
    fetchWithAuth.mockImplementation(async (url: string) =>
      url.startsWith('/scripts') && url.includes('includeSystem=true') ? json({ data: [{ id: SCRIPT_ID, name: 'Flush DNS Cache' }] }) : json({ data: [] }),
    );
    render(
      <FlowStepList
        steps={[step('run', 'run_script_on_targets', { scriptId: SCRIPT_ID, target: { type: 'all' } })]}
        summaries={[summary('run', 'run_script_on_targets', 3)]}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Flush DNS Cache'));
  });

  it('shows the channel name, keeping the id on hover', async () => {
    lists();
    render(
      <FlowStepList
        steps={[step('tell', 'notify', { channelId: CHANNEL_ID, message: 'hi' })]}
        summaries={[summary('tell', 'notify', 3)]}
        compact
      />,
    );
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-tell').textContent).toContain('Channel: Ops Slack'));
    expect(screen.getByTitle(CHANNEL_ID)).toBeTruthy();
  });

  const runStep = () => (
    <FlowStepList
      steps={[step('run', 'run_script_on_targets', { scriptId: SCRIPT_ID, target: { type: 'all' } })]}
      summaries={[summary('run', 'run_script_on_targets', 3)]}
    />
  );

  it('falls back to the id, and says so in the console, when the list fails to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(runStep());
    await waitFor(() => expect(warn).toHaveBeenCalled()); // the warn fires only after the rejection settled
    expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain(`Script ${SCRIPT_ID}`);
    warn.mockRestore();
  });

  it('stays quiet when the viewer is not allowed to read the list (403)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchWithAuth.mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });
    render(runStep());
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(warn).not.toHaveBeenCalled();
    expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain(`Script ${SCRIPT_ID}`);
    warn.mockRestore();
  });

  it('says that the script is not there when the list loads but does not contain it, with the id on hover', async () => {
    fetchWithAuth.mockResolvedValue(json({ data: [{ id: 'other', name: 'Other' }] }));
    render(runStep());
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('A script that was deleted or that you cannot see'));
    expect(screen.getByTitle(SCRIPT_ID)).toBeTruthy();
  });

  it('follows pagination so a script beyond the first page still resolves', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, name: `S${i}` }));
    fetchWithAuth.mockImplementation(async (url: string) =>
      url.includes('page=2') ? json({ data: [{ id: SCRIPT_ID, name: 'Old script' }] }) : json({ data: full }),
    );
    render(runStep());
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Script Old script'));
  });

  it('asks for built-in scripts too, so their names resolve', async () => {
    lists();
    render(runStep());
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Clear temp files'));
    expect(fetchWithAuth.mock.calls[0][0]).toContain('includeSystem=true');
  });

  it('fetches each list once for several step lists on one page', async () => {
    lists();
    render(
      <>
        {runStep()}
        {runStep()}
        {runStep()}
      </>,
    );
    await waitFor(() => expect(screen.getAllByTestId('flow-step-builtin-run')[2].textContent).toContain('Clear temp files'));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('shows a renamed script when the tab regains focus after the cache expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let name = 'Old name';
      fetchWithAuth.mockImplementation(async () => json({ data: [{ id: SCRIPT_ID, name }] }));
      render(runStep());
      await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Script Old name'));
      name = 'New name';
      vi.setSystemTime(Date.now() + 60_000);
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Script New name'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cache a failed load, so the next list retries', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = render(runStep());
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    first.unmount();
    lists();
    render(runStep());
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Clear temp files'));
  });

  it('drops cached names on logout', async () => {
    lists();
    const first = render(runStep());
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Clear temp files'));
    first.unmount();
    runLogoutHooks();
    render(runStep());
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(2));
  });

  it('drops cached names when the organization changes', async () => {
    lists();
    const first = render(runStep());
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Clear temp files'));
    first.unmount();
    await vi.dynamicImportSettled();
    useOrgStore.setState({ currentOrgId: 'org-b' });
    render(runStep());
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(2));
  });

  it('keeps the script name when only the channel list fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchWithAuth.mockImplementation(async (url: string) =>
      url.startsWith('/scripts') ? json({ data: [{ id: SCRIPT_ID, name: 'Clear temp files' }] }) : json({}, false),
    );
    render(
      <FlowStepList
        steps={[
          step('run', 'run_script_on_targets', { scriptId: SCRIPT_ID, target: { type: 'all' } }),
          step('tell', 'notify', { channelId: CHANNEL_ID, message: 'hi' }),
        ]}
        summaries={[summary('run', 'run_script_on_targets', 3), summary('tell', 'notify', 3)]}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Script Clear temp files'));
    expect(screen.getByTestId('flow-step-builtin-tell').textContent).toContain(`Channel: ${CHANNEL_ID}`);
  });

  it('fetches only the list a flow needs', async () => {
    lists();
    render(
      <FlowStepList
        steps={[step('tell', 'notify', { channelId: CHANNEL_ID, message: 'hi' })]}
        summaries={[summary('tell', 'notify', 3)]}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-tell').textContent).toContain('Ops Slack'));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth.mock.calls[0][0]).toContain('/alerts/channels');
  });

  it('renders a name with special characters literally', async () => {
    fetchWithAuth.mockResolvedValue(json({ data: [{ id: SCRIPT_ID, name: 'A & B <x>' }] }));
    render(runStep());
    await waitFor(() => expect(screen.getByTestId('flow-step-builtin-run').textContent).toContain('Script A & B <x>'));
  });

  it('does not fetch lists for a flow with no script or channel step', () => {
    render(
      <FlowStepList
        steps={[step('call', 'http_request', { method: 'GET', url: 'https://a.example' })]}
        summaries={[summary('call', 'http_request', 2)]}
      />,
    );
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });
});
