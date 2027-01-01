/** Tool Catalog W4 (#5219) review fixes — run timeline body cache + pending state. */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getFlowRunStep: vi.fn() }));
vi.mock('./api', () => api);
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { id: 'me' } }),
}));
const perms = vi.hoisted(() => ({ users: true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (r: string, a: string) => r === 'users' && a === 'read' && perms.users }) }));

const scrollWithinNearest = vi.hoisted(() => vi.fn<(el: HTMLElement) => boolean>());
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

import { resetFlowLookups } from './flowLookups';
import { FlowRunTimeline } from './FlowRunTimeline';

const definition = {
  version: 1, name: 'n', trigger: { type: 'manual' }, inputs: [],
  steps: [
    { id: 'list', tool: 'query_devices', input: {}, approval: 'default', onFailure: 'stop', timeoutSec: 60 },
    { id: 'final', tool: 'manage_tickets', input: {}, approval: 'default', onFailure: 'stop', timeoutSec: 60 },
  ],
} as never;

const row = (over: Record<string, unknown> = {}) => ({
  id: 'row-list', stepId: 'list', itemIndex: null, attempt: 1, tool: 'query_devices', toolSource: 'core', tier: 1,
  status: 'running', outputTruncated: false, bodiesPruned: false, errorCode: null, error: null,
  startedAt: '2026-10-20T02:00:00.000Z', finishedAt: null, durationMs: null,
  approvalMode: 'none', actionIntentId: null, approvedByUserId: null, aiUsage: null, ...over,
}) as never;

const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data });

const body = (output: unknown) => ({ ...(row() as object), renderedInput: {}, output });

beforeEach(() => {
  api.getFlowRunStep.mockReset();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockResolvedValue(json({ data: [] }));
  resetFlowLookups();
  scrollWithinNearest.mockReset();
  perms.users = true;
  window.history.replaceState(null, '', '/flows/runs/r1');
});

describe('FlowRunTimeline', () => {
  it('re-fetches an expanded step body when its status changes', async () => {
    api.getFlowRunStep.mockResolvedValueOnce(body(null)).mockResolvedValueOnce(body({ count: 7 }));
    const { rerender } = render(<FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row()]} />);
    await userEvent.setup().click(screen.getByTestId('flow-run-step-toggle-row-list'));
    await waitFor(() => expect(screen.getByTestId('flow-run-step-body-row-list').textContent).toContain('null'));
    rerender(
      <FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row({ status: 'completed', finishedAt: '2026-10-20T02:00:02.000Z', durationMs: 2000 })]} />,
    );
    await waitFor(() => expect(screen.getByTestId('flow-run-step-body-row-list').textContent).toContain('"count": 7'));
    expect(api.getFlowRunStep).toHaveBeenCalledTimes(2);
  });

  it('does not re-fetch when the row is unchanged on a re-render', async () => {
    api.getFlowRunStep.mockResolvedValue(body(null));
    const { rerender } = render(<FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row()]} />);
    await userEvent.setup().click(screen.getByTestId('flow-run-step-toggle-row-list'));
    await screen.findByTestId('flow-run-step-body-row-list');
    rerender(<FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row()]} />);
    expect(api.getFlowRunStep).toHaveBeenCalledTimes(1);
  });

  it('a failed load does not cache: the next expand retries', async () => {
    api.getFlowRunStep.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(body({ ok: 1 }));
    render(<FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row({ status: 'completed' })]} />);
    const user = userEvent.setup();
    const toggle = screen.getByTestId('flow-run-step-toggle-row-list');
    await user.click(toggle);
    await screen.findByTestId('flow-run-step-error-row-list');
    await user.click(toggle); // collapse
    await user.click(toggle); // expand again -> retry
    await screen.findByTestId('flow-run-step-body-row-list');
    expect(api.getFlowRunStep).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a server fault', Object.assign(new Error('boom'), { status: 500 })],
    ['a network error', new TypeError('Failed to fetch')],
  ])('%s offers Retry in the step, which reads it again and takes no second press meanwhile', async (_name, failure) => {
    let answer!: (value: unknown) => void;
    api.getFlowRunStep.mockRejectedValueOnce(failure).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    render(<FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row({ status: 'completed' })]} />);
    const user = userEvent.setup();
    await user.click(screen.getByTestId('flow-run-step-toggle-row-list'));
    const retry = await screen.findByTestId('flow-run-step-retry-row-list');
    await user.click(retry);
    await user.click(retry);
    expect(api.getFlowRunStep).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(retry);
    answer(body({ ok: 1 }));
    await screen.findByTestId('flow-run-step-body-row-list');
    expect(screen.queryByTestId('flow-run-step-error-row-list')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('a refused step says that access is missing, without Retry', async () => {
    api.getFlowRunStep.mockRejectedValue(Object.assign(new Error('no'), { status: 403 }));
    render(<FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row({ status: 'completed' })]} />);
    await userEvent.setup().click(screen.getByTestId('flow-run-step-toggle-row-list'));
    expect((await screen.findByTestId('flow-run-step-denied-row-list')).textContent).toMatch(/access/i);
    expect(screen.queryByTestId('flow-run-step-retry-row-list')).toBeNull();
  });

  it('an unreached step in an active run says Pending; in a finished run, Not reached', () => {
    const { rerender } = render(<FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row()]} runActive />);
    expect(screen.getByTestId('flow-run-step-final').textContent).toContain('Pending');
    expect(screen.getByTestId('flow-run-step-final').textContent).not.toContain('Not reached');
    rerender(<FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row({ status: 'completed' })]} runActive={false} />);
    expect(screen.getByTestId('flow-run-step-final').textContent).toContain('Not reached');
  });

  it('overlapping items render as one group', () => {
    const fe = {
      version: 1, name: 'n', trigger: { type: 'manual' }, inputs: [],
      steps: [{ id: 'each', tool: 'manage_tags', input: {}, forEach: { items: 'x', as: 'item', maxItems: 10, concurrency: 3 }, approval: 'default', onFailure: 'stop', timeoutSec: 60 }],
    } as never;
    const item = (n: number, start: string, end: string) =>
      row({ id: `i${n}`, stepId: 'each', itemIndex: n, status: 'completed', startedAt: start, finishedAt: end, durationMs: 1000 });
    render(
      <FlowRunTimeline
        runId="r1"
        orgId="org-1"
        definition={fe}
        steps={[
          item(0, '2026-10-20T02:00:00.000Z', '2026-10-20T02:00:05.000Z'),
          item(1, '2026-10-20T02:00:01.000Z', '2026-10-20T02:00:06.000Z'),
          item(2, '2026-10-20T02:00:10.000Z', '2026-10-20T02:00:11.000Z'),
        ]}
      />,
    );
    const groups = screen.getAllByTestId('flow-run-parallel-group');
    expect(groups).toHaveLength(1);
    expect(groups[0].textContent).toContain('2 items ran in parallel');
    expect(groups[0].querySelectorAll('[data-testid^="flow-run-item-"]')).toHaveLength(2);
    expect(screen.getByTestId('flow-run-item-i2')).toBeTruthy();
  });

  it('retry attempts of one item are not parallel items: the group counts distinct items and rows sort by (item, attempt)', () => {
    const fe = {
      version: 1, name: 'n', trigger: { type: 'manual' }, inputs: [],
      steps: [{ id: 'each', tool: 'manage_tags', input: {}, forEach: { items: 'x', as: 'item', maxItems: 10, concurrency: 3 }, approval: 'default', onFailure: 'stop', timeoutSec: 60 }],
    } as never;
    const att = (id: string, n: number, attempt: number, start: string, end: string) =>
      row({ id, stepId: 'each', itemIndex: n, attempt, status: 'completed', startedAt: start, finishedAt: end, durationMs: 1000 });
    render(
      <FlowRunTimeline
        runId="r1"
        orgId="org-1"
        definition={fe}
        steps={[
          att('i1a1', 1, 1, '2026-10-20T02:00:01.000Z', '2026-10-20T02:00:06.000Z'),
          att('i0a2', 0, 2, '2026-10-20T02:00:03.000Z', '2026-10-20T02:00:05.000Z'),
          att('i0a1', 0, 1, '2026-10-20T02:00:00.000Z', '2026-10-20T02:00:02.000Z'),
        ]}
      />,
    );
    const groups = screen.getAllByTestId('flow-run-parallel-group');
    expect(groups).toHaveLength(1);
    expect(groups[0].textContent).toContain('2 items ran in parallel');
    const ids = [...groups[0].querySelectorAll('[data-testid^="flow-run-item-"]')].map((n) => n.getAttribute('data-testid'));
    expect(ids).toEqual(['flow-run-item-i0a1', 'flow-run-item-i0a2', 'flow-run-item-i1a1']);
  });

  it('two attempts of a single item render as plain rows, not a parallel group', () => {
    const fe = {
      version: 1, name: 'n', trigger: { type: 'manual' }, inputs: [],
      steps: [{ id: 'each', tool: 'manage_tags', input: {}, forEach: { items: 'x', as: 'item', maxItems: 10, concurrency: 3 }, approval: 'default', onFailure: 'stop', timeoutSec: 60 }],
    } as never;
    const att = (id: string, attempt: number, start: string, end: string) =>
      row({ id, stepId: 'each', itemIndex: 0, attempt, status: 'completed', startedAt: start, finishedAt: end, durationMs: 1000 });
    render(
      <FlowRunTimeline
        runId="r1"
        orgId="org-1"
        definition={fe}
        steps={[att('a1', 1, '2026-10-20T02:00:00.000Z', '2026-10-20T02:00:02.000Z'), att('a2', 2, '2026-10-20T02:00:01.000Z', '2026-10-20T02:00:03.000Z')]}
      />,
    );
    expect(screen.queryByTestId('flow-run-parallel-group')).toBeNull();
    expect(screen.getByTestId('flow-run-item-a1')).toBeTruthy();
    expect(screen.getByTestId('flow-run-item-a2')).toBeTruthy();
  });

  it('a row with aiUsage shows tokens and dollars', () => {
    render(
      <FlowRunTimeline runId="r1" orgId="org-1" definition={definition}
        steps={[row({ status: 'completed', aiUsage: { inputTokens: 120, outputTokens: 30, costCents: 3 } })]} />,
    );
    const el = screen.getByTestId('flow-run-step-aiusage-row-list');
    expect(el.textContent).toContain('120');
    expect(el.textContent).toContain('30');
    expect(el.textContent).toContain('$0.03');
  });

  it('an expanded http_request row shows the HTTP status from its loaded output', async () => {
    const http = {
      version: 1, name: 'n', trigger: { type: 'manual' }, inputs: [],
      steps: [{ id: 'call', tool: 'http_request', input: {}, approval: 'default', onFailure: 'stop', timeoutSec: 60 }],
    } as never;
    const r = row({ id: 'row-call', stepId: 'call', tool: 'http_request', status: 'completed' });
    api.getFlowRunStep.mockResolvedValue({ ...(r as object), renderedInput: {}, output: { status: 503, headers: {}, body: '' } });
    render(<FlowRunTimeline runId="r1" orgId="org-1" definition={http} steps={[r]} />);
    expect(screen.queryByTestId('flow-run-step-httpstatus-row-call')).toBeNull();
    await userEvent.setup().click(screen.getByTestId('flow-run-step-toggle-row-call'));
    const el = await screen.findByTestId('flow-run-step-httpstatus-row-call');
    expect(el.textContent).toContain('HTTP 503');
  });

  describe('who approved a step', () => {
    const approved = (by: string) => render(
      <FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row({ status: 'completed', approvalMode: 'intent', approvedByUserId: by })]} />,
    );

    it('is named', async () => {
      fetchWithAuth.mockImplementation(async (url: string) => json(url === '/users/u-7' ? { id: 'u-7', name: 'Dana Approver' } : { data: [] }));
      approved('u-7');
      const line = screen.getByTestId('flow-run-step-approver-row-list');
      await waitFor(() => expect(line.textContent).toBe('Approved by Dana Approver'));
      expect(line).toHaveAttribute('title', 'u-7');
    });

    it('is "you" for the viewer, without a read', () => {
      approved('me');
      expect(screen.getByTestId('flow-run-step-approver-row-list').textContent).toBe('Approved by you');
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });

    it('without a name is another user, not an id', async () => {
      fetchWithAuth.mockResolvedValue(json({}, 404));
      approved('u-7');
      await waitFor(() => expect(screen.getByTestId('flow-run-step-approver-row-list').textContent).toBe('Approved by another user (name not available)'));
    });

    it('stays on screen while another approver is read, and a server fault is logged', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchWithAuth.mockImplementation(async (url: string) => (url === '/users/u-7' ? json({ name: 'Dana Approver' }) : json({}, 500)));
      const { rerender } = approved('u-7');
      await waitFor(() => expect(screen.getByTestId('flow-run-step-approver-row-list').textContent).toBe('Approved by Dana Approver'));
      rerender(
        <FlowRunTimeline runId="r1" orgId="org-1" definition={definition}
          steps={[row({ status: 'completed', approvedByUserId: 'u-7' }), row({ id: 'row-2', attempt: 2, status: 'completed', approvedByUserId: 'u-8' })]} />,
      );
      expect(screen.getByTestId('flow-run-step-approver-row-list').textContent).toBe('Approved by Dana Approver');
      await waitFor(() => expect(screen.getByTestId('flow-run-step-approver-row-2').textContent).toContain('another user'));
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('is not asked for by a viewer who may not read users', () => {
      perms.users = false;
      approved('u-7');
      expect(screen.getByTestId('flow-run-step-approver-row-list').textContent).toBe('Approved by another user (name not available)');
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });
  });

  it.each([
    [0, 'less than $0.01'],
    [0.4, 'less than $0.01'],
    [123456, '$1,234.56'],
  ])('a cost of %s cents reads "%s"', (costCents, text) => {
    render(
      <FlowRunTimeline runId="r1" orgId="org-1" definition={definition}
        steps={[row({ status: 'completed', aiUsage: { inputTokens: 1200, outputTokens: 30, costCents } })]} />,
    );
    expect(screen.getByTestId('flow-run-step-aiusage-row-list').textContent).toBe(`AI: 1,200 in, 30 out tokens, ${text}`);
  });

  it('an AI step that used nothing cost nothing', () => {
    render(
      <FlowRunTimeline runId="r1" orgId="org-1" definition={definition}
        steps={[row({ status: 'failed', aiUsage: { inputTokens: 0, outputTokens: 0, costCents: 0 } })]} />,
    );
    expect(screen.getByTestId('flow-run-step-aiusage-row-list').textContent).toContain('$0.00');
  });

  describe('the script and the devices of a step', () => {
    const SCRIPT = '11111111-2222-4222-8222-222222222222';
    const dev = (n: number) => `${String(n).padStart(8, '0')}-3333-4333-8333-333333333333`;
    const names = () => fetchWithAuth.mockImplementation(async (url: string) =>
      url.startsWith('/scripts') ? json({ data: [{ id: SCRIPT, name: 'Clear temp files' }] })
        : url.startsWith('/devices/options') ? json({ data: [1, 2, 3].map((n) => ({ id: dev(n), hostname: `PC-${n}` })) })
          : json({ data: [] }));
    const open = async (renderedInput: unknown, output: unknown, tool = 'run_script_on_targets', items: unknown[] = []) => {
      api.getFlowRunStep.mockResolvedValue({ ...(row() as object), renderedInput, output });
      render(<FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={[row({ status: 'completed', tool }), ...items] as never} />);
      await userEvent.setup().click(screen.getByTestId('flow-run-step-toggle-row-list'));
      return screen.findByTestId('flow-run-step-body-row-list');
    };

    it('are links by name, above the raw input', async () => {
      names();
      const shown = await open({ scriptId: SCRIPT, deviceIds: [dev(1), dev(2)] }, { ok: true });
      await waitFor(() => expect(within(shown).getByTestId('script-record-link').textContent).toBe('Clear temp files'));
      expect(within(shown).getByTestId('script-record-link')).toHaveAttribute('href', `/scripts/${SCRIPT}`);
      await waitFor(() => expect(within(shown).getAllByTestId('device-record-link').map((a) => [a.textContent, a.getAttribute('href')]))
        .toEqual([['PC-1', `/devices/${dev(1)}`], ['PC-2', `/devices/${dev(2)}`]]));
      // The organization of the run, whichever one the header shows.
      for (const [url, init] of fetchWithAuth.mock.calls) expect([url, init?.orgIdOverride]).toEqual([url, 'org-1']);
    });

    // The server's sets: `dispatched` is every attempt, `succeeded` is sent (also to a device that is offline and
    // has not run it yet), `failed` could not be sent and holds the skipped ones too.
    it('are listed by where the script was sent, which does not say that it worked', async () => {
      names();
      const shown = await open(
        { scriptId: SCRIPT, deviceIds: [dev(1), dev(2), dev(3), dev(4)] },
        { dispatchedDeviceIds: [dev(1), dev(2), dev(3), dev(4)], succeededDeviceIds: [dev(1), dev(4)], failedDeviceIds: [dev(2), dev(3)], skippedOfflineDeviceIds: [dev(3)] },
      );
      await waitFor(() => expect(within(shown).getByTestId('flow-run-step-devices-sent').textContent).toMatch(/^Sent to:PC-1/));
      expect(within(shown).getByTestId('flow-run-step-devices-failed').textContent).toBe('Could not be sent to:PC-2');
      expect(within(shown).getByTestId('flow-run-step-devices-skipped').textContent).toBe('Skipped, offline:PC-3');
      expect(within(shown).queryByTestId('flow-run-step-devices-all')).toBeNull();
    });

    it('says that the result of the script stands with the script, and links to its runs', async () => {
      names();
      const shown = await open({ scriptId: SCRIPT, deviceIds: [dev(1)] }, { dispatchedDeviceIds: [dev(1)], succeededDeviceIds: [dev(1)], failedDeviceIds: [], skippedOfflineDeviceIds: [] });
      const result = within(shown).getByTestId('flow-run-step-script-result');
      expect(result).toHaveTextContent('This step only shows that the script was sent. The result is in the runs of the script.');
      expect(await within(result).findByRole('link', { name: 'See all runs of this script' })).toHaveAttribute('href', `/scripts/${SCRIPT}/executions`);
    });

    it('a script that is gone has no link to its runs', async () => {
      fetchWithAuth.mockImplementation(async () => json({ data: [] }));
      const shown = await open({ scriptId: SCRIPT, deviceIds: [dev(1)] }, { dispatchedDeviceIds: [dev(1)], succeededDeviceIds: [dev(1)], failedDeviceIds: [], skippedOfflineDeviceIds: [] });
      await waitFor(() => expect(within(shown).getByTestId('flow-run-step-script').textContent).not.toMatch(/Loading/));
      expect(within(within(shown).getByTestId('flow-run-step-script-result')).queryByRole('link')).toBeNull();
    });

    it.each([
      ['reached no device', { dispatchedDeviceIds: [dev(1)], succeededDeviceIds: [], failedDeviceIds: [dev(1)], skippedOfflineDeviceIds: [] }, 'run_script_on_targets'],
      ['only finds devices', { dispatchedDeviceIds: [dev(1)], succeededDeviceIds: [dev(1)], failedDeviceIds: [], skippedOfflineDeviceIds: [] }, 'resolve_targets'],
    ])('a step that %s promises no result', async (_name, output, tool) => {
      names();
      const shown = await open({ scriptId: SCRIPT, deviceIds: [dev(1)] }, output, tool);
      await waitFor(() => expect(within(shown).getByTestId('script-record-link')).toBeInTheDocument());
      expect(within(shown).queryByTestId('flow-run-step-script-result')).toBeNull();
    });

    const item = (itemIndex: number, status: string) => row({ id: `item-${itemIndex}`, itemIndex, status, tool: 'run_script_on_targets' });

    // The server counts a device in a maintenance window as succeeded; only its own row, at its place in the set, says skipped.
    it('that a maintenance window left out are not said to have got the script', async () => {
      names();
      const shown = await open(
        { scriptId: SCRIPT, deviceIds: [dev(1), dev(2), dev(3)] },
        { dispatchedDeviceIds: [dev(1), dev(2), dev(3)], succeededDeviceIds: [dev(1), dev(2)], failedDeviceIds: [dev(3)], skippedOfflineDeviceIds: [dev(3)], count: 3 },
        'run_script_on_targets', [item(0, 'completed'), item(1, 'skipped'), item(2, 'skipped')],
      );
      await waitFor(() => expect(within(shown).getByTestId('flow-run-step-devices-sent').textContent).toBe('Sent to:PC-1'));
      expect(within(shown).getByTestId('flow-run-step-devices-leftOut').textContent).toBe('Left out, maintenance window:PC-2');
      expect(within(shown).getByTestId('flow-run-step-devices-skipped').textContent).toBe('Skipped, offline:PC-3');
    });

    it('of a run cancelled in between: which one was left out is not known, and not claimed', async () => {
      names();
      const shown = await open(
        { scriptId: SCRIPT },
        { dispatchedDeviceIds: [dev(1), dev(3)], succeededDeviceIds: [dev(1), dev(3)], failedDeviceIds: [], skippedOfflineDeviceIds: [], count: 3 },
        'run_script_on_targets', [item(0, 'completed'), item(2, 'skipped')],
      );
      await waitFor(() => expect(within(shown).getByTestId('flow-run-step-devices-sentOrLeftOut').textContent).toBe('Sent to, or left out for a maintenance window:PC-1PC-3'));
      expect(within(shown).queryByTestId('flow-run-step-devices-sent')).toBeNull();
    });

    it.each([['skipped', 'leftOut'], ['skipped_offline', 'skipped'], ['failed', 'failed'], ['queued', 'sent']])(
      'the row of one device with the outcome %s says so', async (outcome, group) => {
        names();
        const shown = await open({ scriptId: SCRIPT, deviceId: dev(1) }, { deviceId: dev(1), outcome });
        await waitFor(() => expect(within(shown).getByTestId(`flow-run-step-devices-${group}`).textContent).toContain('PC-1'));
        expect(within(shown).queryByTestId('flow-run-step-devices-all')).toBeNull();
      });

    it.each(['resolve_targets', 'run_script_on_targets'])('an empty result of %s is none, not the devices that were asked for', async (tool) => {
      names();
      const shown = await open({ deviceIds: [dev(1)] }, { dispatchedDeviceIds: [], succeededDeviceIds: [], failedDeviceIds: [], skippedOfflineDeviceIds: [], count: 0 }, tool);
      expect(within(shown).getByTestId('flow-run-step-devices-all').textContent).toBe('Devices:None');
      expect(within(shown).queryByTestId('device-record-link')).toBeNull();
    });

    it('of a step that only finds devices are not said to have got anything', async () => {
      names();
      const shown = await open({ target: { type: 'all' } }, { dispatchedDeviceIds: [dev(1)], succeededDeviceIds: [dev(1)], failedDeviceIds: [], skippedOfflineDeviceIds: [] }, 'resolve_targets');
      await waitFor(() => expect(within(shown).getByTestId('flow-run-step-devices-all').textContent).toBe('Devices:PC-1'));
      expect(within(shown).queryByTestId('flow-run-step-devices-sent')).toBeNull();
    });

    it('a long list says how many more there are', async () => {
      names();
      const shown = await open({ deviceIds: Array.from({ length: 30 }, (_, i) => dev(i + 1)) }, null);
      await waitFor(() => expect(within(shown).getAllByTestId('device-record-link')).toHaveLength(20));
      expect(within(shown).getByTestId('flow-run-step-devices-all').textContent).toContain('and 10 more, see the data below');
    });

    it('a step with neither shows only its data, and asks for no names', async () => {
      const shown = await open({ message: 'hi', deviceId: 'not an id' }, 'text');
      expect(within(shown).queryByTestId('flow-run-step-records-row-list')).toBeNull();
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });
  });

  describe('the open step in the address', () => {
    const two = [row({ status: 'completed' }), row({ id: 'row-b', attempt: 2, status: 'failed' })];
    const view = () => render(<FlowRunTimeline runId="r1" orgId="org-1" definition={definition} steps={two} />);

    it('is written when a step is opened and taken out when it is closed; other parts of the address stay', async () => {
      window.history.replaceState(null, '', '/flows/runs/r1#x=1');
      api.getFlowRunStep.mockResolvedValue(body(null));
      view();
      const user = userEvent.setup();
      await user.click(screen.getByTestId('flow-run-step-toggle-row-b'));
      expect(window.location.hash).toBe('#x=1&step=row-b');
      await user.click(screen.getByTestId('flow-run-step-toggle-row-list'));
      expect(window.location.hash).toBe('#x=1&step=row-b,row-list');
      await user.click(screen.getByTestId('flow-run-step-toggle-row-b'));
      expect(window.location.hash).toBe('#x=1&step=row-list');
      await user.click(screen.getByTestId('flow-run-step-toggle-row-list'));
      expect(window.location.hash).toBe('#x=1');
    });

    it('follows the address when it changes on the open page', async () => {
      api.getFlowRunStep.mockResolvedValue(body(null));
      view();
      act(() => {
        window.history.replaceState(null, '', '/flows/runs/r1#step=row-b');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      expect(await screen.findByTestId('flow-run-step-body-row-b')).toBeTruthy();
    });

    it('is brought into view when a link opened it, and stays where it is when a click did', async () => {
      window.history.replaceState(null, '', '/flows/runs/r1#step=row-b');
      api.getFlowRunStep.mockResolvedValue(body(null));
      view();
      await screen.findByTestId('flow-run-step-body-row-b');
      expect(scrollWithinNearest.mock.calls.map(([el]) => el.getAttribute('data-testid'))).toEqual(['flow-run-row-row-b']);
      await userEvent.setup().click(screen.getByTestId('flow-run-step-toggle-row-list'));
      expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
    });
  });
});
