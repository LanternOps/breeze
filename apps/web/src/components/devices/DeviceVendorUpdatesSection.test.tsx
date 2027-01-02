import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchMock }));

import DeviceVendorUpdatesSection from './DeviceVendorUpdatesSection';
import { announceOemRunQueued } from './vendorUpdatesApi';

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const CLOSED = { bios: 'closed', firmware: 'closed', driver: 'closed', application: 'closed' };

const ok = (body: unknown): Response => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

function lastRun(over: Record<string, unknown> = {}) {
  return {
    lane: 'dell',
    applicability: 'applicable',
    toolVersion: '5.7.2',
    lastOutcome: 'success_reboot_required',
    lastErrorCode: null,
    lastAttemptAt: '2026-11-05T01:00:00.000Z',
    lastSuccessAt: '2026-11-05T01:30:00.000Z',
    installedCount: 2,
    failedCount: 1,
    rebootRequired: true,
    rebootPendingSince: '2026-11-05T01:30:00.000Z',
    biosVersionBefore: '1.20.0',
    biosVersionAfter: null,
    bitlockerAfter: null,
    verifiedAt: null,
    ...over,
  };
}

function run(id: string, over: Record<string, unknown> = {}) {
  return {
    commandId: id,
    trigger: 'on_demand',
    status: 'completed',
    outcome: 'success_reboot_required',
    errorCode: null,
    toolVersion: '5.7.2',
    rebootRequired: true,
    rebootControlled: true,
    items: [
      { title: 'BIOS update', category: 'bios', version: '1.21.0', result: 'installed' },
      { title: 'Dock firmware', category: 'firmware', version: '3.0', result: 'failed' },
    ],
    skippedCategories: [],
    createdAt: '2026-11-05T01:00:00.000Z',
    completedAt: '2026-11-05T01:30:00.000Z',
    actor: { id: 'u-1', name: 'A Tech', email: 'tech@example.com' },
    ...over,
  };
}

function answer(status: Record<string, unknown>, history: { runs: unknown[]; total: number } = { runs: [], total: 0 }) {
  fetchMock.mockImplementation(async (path: string) =>
    path.includes('/oem-updates/status') ? ok(status) : ok(history));
}

const statusBody = (over: Record<string, unknown> = {}) => ({
  displayState: 'waiting_for_reboot',
  lane: 'dell',
  status: lastRun(),
  gates: CLOSED,
  ...over,
});

const section = () => screen.findByTestId('device-vendor-updates');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('DeviceVendorUpdatesSection', () => {
  it('renders last run, outcome, tool version, installed items, reboot state', async () => {
    answer(statusBody(), { runs: [run('run-1')], total: 1 });
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    const last = within(root).getByTestId('vendor-updates-last-run');
    expect(last).toHaveTextContent(/Success, restart needed/i);
    expect(last).toHaveTextContent('5.7.2');
    expect(within(root).getByTestId('vendor-updates-installed-count')).toHaveTextContent('2');
    expect(within(root).getByTestId('vendor-updates-failed-count')).toHaveTextContent('1');
    expect(within(root).getByTestId('vendor-updates-reboot-state')).toHaveTextContent(/restart/i);
    const row = await within(root).findByTestId('vendor-updates-run-run-1');
    expect(row).toHaveTextContent('BIOS update');
    expect(row).toHaveTextContent('1.21.0');
    expect(row).toHaveTextContent('Dock firmware');
    expect(row).toHaveTextContent('A Tech');
  });

  it('names failing / not_supported / not_managed as the Patches tab does', async () => {
    const expected: Record<string, string> = { failing: 'Failing', not_supported: 'Not supported', not_managed: 'Not managed' };
    for (const [displayState, label] of Object.entries(expected)) {
      answer(statusBody({ displayState }));
      const { unmount } = render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
      const state = within(await section()).getByTestId('vendor-updates-state');
      expect(state).toHaveTextContent(label);
      unmount();
    }
  });

  it('each display state has its own copy', async () => {
    const seen = new Map<string, string>();
    for (const displayState of ['up_to_date', 'overdue', 'failing', 'not_supported', 'not_managed', 'waiting_for_reboot', 'reboot_overdue']) {
      answer(statusBody({ displayState }));
      const { unmount } = render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
      const state = within(await section()).getByTestId('vendor-updates-state');
      expect(state.getAttribute('data-state')).toBe(displayState);
      const text = state.textContent ?? '';
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(/vendorUpdates\./);
      seen.set(displayState, text);
      unmount();
    }
    expect(new Set(seen.values()).size).toBe(7);
  });

  // #14713: a policy does schedule vendor updates here, it just never runs this vendor's.
  describe('not managed although a policy is assigned', () => {
    const state = async (over: Record<string, unknown>) => {
      answer(statusBody({ displayState: 'not_managed', status: null, ...over }));
      const { unmount } = render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
      const text = within(await section()).getByTestId('vendor-updates-state').textContent ?? '';
      unmount();
      return text;
    };

    it('Never restart: names the policy and the choice, not a missing policy', async () => {
      const text = await state({ notRunReason: 'restart_never' });
      expect(text).toContain('Not managed');
      expect(text).toContain('The assigned policy does not run Dell updates, because it is set to Never restart.');
      expect(text).not.toMatch(/No policy schedules/);
    });

    it('a window too short: names the shortest one that works', async () => {
      const text = await state({ notRunReason: 'window_too_short' });
      expect(text).toContain('The assigned policy does not run Dell updates, because its window is shorter than 3 hours.');
      expect(text).not.toMatch(/No policy schedules/);
    });

    it('a manufacturer Breeze does not support yet: names the policy and when its updates run', async () => {
      const text = await state({ notRunReason: 'vendor_not_available', policyName: 'Workstations' });
      expect(text).toContain('The policy “Workstations” schedules Dell updates. They run once Breeze supports this manufacturer.');
      expect(text).not.toMatch(/No policy schedules|on demand/);
      expect(await state({ notRunReason: 'vendor_not_available' })).toContain('The assigned policy schedules Dell updates.');
    });

    it('offers a run on demand only while a category is open', async () => {
      const closed = await state({ notRunReason: null });
      expect(closed).toContain('No policy schedules vendor updates here, and Breeze does not run Dell updates yet.');
      expect(closed).not.toMatch(/on demand/);
      expect(await state({ notRunReason: null, gates: { ...CLOSED, driver: 'open' } })).toMatch(/You can still run them on demand/);
    });

    it.each([
      ['no reason', { notRunReason: null }],
      ['an API older than the reason', {}],
      ['a reason this console does not know', { notRunReason: 'something_new' }],
    ])('%s keeps the plain wording', async (_name, over) => {
      expect(await state(over)).toMatch(/No policy schedules vendor updates here/);
    });

    it('a restart still owed keeps its own wording', async () => {
      const text = await state({ displayState: 'waiting_for_reboot', status: lastRun(), notRunReason: 'restart_never' });
      expect(text).toMatch(/take effect after the next restart/);
      expect(text).not.toMatch(/Never restart/);
    });
  });

  // The note #14711 put in the Run now dialog and the policy editor.
  it('Dell: says the vendor tool restarts the device by itself; other vendors do not', async () => {
    answer(statusBody());
    const { unmount } = render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    expect(within(await section()).getByTestId('vendor-updates-restart-note')).toHaveTextContent(
      'When nobody is signed in, the Dell tool restarts the device within a few minutes of the install, without the countdown.',
    );
    unmount();
    answer(statusBody({ lane: 'hp', status: lastRun({ lane: 'hp' }) }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    expect(within(await section()).queryByTestId('vendor-updates-restart-note')).toBeNull();
  });

  it('no restart note when no lane can run on the device', async () => {
    answer(statusBody({ lane: null }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    expect(within(await section()).queryByTestId('vendor-updates-restart-note')).toBeNull();
  });

  it('blocked_no_recovery_key names the fix', async () => {
    answer(statusBody({ displayState: 'failing', status: lastRun({ lastOutcome: 'blocked_no_recovery_key', rebootRequired: false, rebootPendingSince: null }) }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const help = within(await section()).getByTestId('vendor-updates-outcome-help');
    expect(help).toHaveTextContent(/BitLocker recovery key/i);
    expect(help).toHaveTextContent(/run vendor updates again/i);
  });

  it.each([
    ['blocked_on_battery', /AC power/i],
    ['blocked_reboot_pending', /once it has restarted/i],
    ['tool_unavailable', /tool/i],
    ['not_supported', /model/i],
    ['interrupted', /stopped before/i],
    ['retry_later', /try again/i],
    ['failed', /did not finish/i],
    ['partial', /some updates/i],
  ])('%s says what to do', async (lastOutcome, help) => {
    answer(statusBody({ displayState: 'failing', status: lastRun({ lastOutcome }) }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    expect(within(await section()).getByTestId('vendor-updates-outcome-help')).toHaveTextContent(help);
  });

  // #12267: the agent refused because the vendor tool is not in manual-updates mode. The
  // generic tool_unavailable copy would send the tech after a missing tool instead.
  it.each([
    ['vendor_schedule_not_manual', /not in manual-updates mode/i, /dcu-cli \/configure -scheduleManual/],
    ['vendor_schedule_policy_not_manual', /set by policy/i, /policy/i],
    ['vendor_schedule_unreadable', /schedule unreadable/i, /could not read/i],
    ['vendor_schedule_policy_unknown', /unrecognised policy/i, /cannot interpret/i],
    ['vendor_tool_not_installed', /tool not installed/i, /is not installed on this device/i],
  ])('%s names the cause and the fix, on the last run and in history', async (code, label, help) => {
    answer(
      statusBody({
        displayState: 'failing',
        status: lastRun({ lastOutcome: 'tool_unavailable', lastErrorCode: code, rebootRequired: false, rebootPendingSince: null }),
      }),
      { runs: [run('run-1', { outcome: 'tool_unavailable', errorCode: code, items: [] })], total: 1 },
    );
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    const lastRunBlock = within(root).getByTestId('vendor-updates-last-run');
    expect(lastRunBlock).toHaveTextContent(label);
    expect(lastRunBlock).not.toHaveTextContent(/Tool unavailable/);
    const helpText = within(root).getByTestId('vendor-updates-outcome-help');
    expect(helpText).toHaveTextContent(help);
    expect(helpText).not.toHaveTextContent(/could not be fetched/);
    expect(await within(root).findByTestId('vendor-updates-run-run-1')).toHaveTextContent(label);
  });

  it('a tool-config code on another outcome keeps that outcome\'s copy', async () => {
    answer(statusBody({ displayState: 'failing', status: lastRun({ lastOutcome: 'failed', lastErrorCode: 'vendor_schedule_not_manual' }) }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    expect(within(root).getByTestId('vendor-updates-last-run')).not.toHaveTextContent(/manual-updates mode/);
    expect(within(root).getByTestId('vendor-updates-outcome-help')).toHaveTextContent(/did not finish/);
  });

  it('another tool_unavailable code keeps the generic copy', async () => {
    answer(statusBody({ displayState: 'failing', status: lastRun({ lastOutcome: 'tool_unavailable', lastErrorCode: 'tool_absent' }) }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    expect(within(root).getByTestId('vendor-updates-last-run')).toHaveTextContent(/Tool unavailable/);
    expect(within(root).getByTestId('vendor-updates-outcome-help')).toHaveTextContent(/could not be fetched/);
  });

  it('a clean outcome adds no help text', async () => {
    answer(statusBody({ displayState: 'not_managed', status: lastRun({ lastOutcome: 'success', rebootRequired: false, rebootPendingSince: null }) }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    expect(within(await section()).queryByTestId('vendor-updates-outcome-help')).toBeNull();
  });

  // #14541: a BIOS update the restart did not apply reads failed, with the reason.
  it('a BIOS version unchanged after the restart says why, naming the display where the model needs one', async () => {
    answer(
      statusBody({ displayState: 'failing', status: lastRun({ lastOutcome: 'failed', lastErrorCode: 'bios_unchanged_needs_display' }) }),
      {
        runs: [run('run-1', {
          outcome: 'failed',
          errorCode: 'bios_unchanged_needs_display',
          items: [{ title: 'BIOS update', category: 'bios', version: '1.32.0', result: 'failed' }],
        })],
        total: 1,
      },
    );
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    expect(within(root).getByTestId('vendor-updates-outcome-help')).toHaveTextContent(/display is attached/);
    expect(within(root).getByTestId('vendor-updates-outcome-help')).not.toHaveTextContent(/did not finish/);
    const row = await within(root).findByTestId('vendor-updates-run-run-1');
    expect(within(row).getByTestId('vendor-updates-run-reason')).toHaveTextContent(/display is attached/);
  });

  it('the plain unchanged-BIOS reason names no display', async () => {
    answer(
      statusBody({ displayState: 'failing', status: lastRun({ lastOutcome: 'partial', lastErrorCode: 'bios_unchanged_after_restart' }) }),
      { runs: [run('run-1', { outcome: 'partial', errorCode: 'bios_unchanged_after_restart' })], total: 1 },
    );
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    const help = within(root).getByTestId('vendor-updates-outcome-help');
    expect(help).toHaveTextContent(/did not change after the restart/);
    expect(help).not.toHaveTextContent(/display/);
    const row = await within(root).findByTestId('vendor-updates-run-run-1');
    expect(within(row).getByTestId('vendor-updates-run-reason')).toHaveTextContent(/did not change after the restart/);
  });

  it('a run with another error code shows no reason line', async () => {
    answer(statusBody(), { runs: [run('run-1', { outcome: 'failed', errorCode: 'updates_failed' })], total: 1 });
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const row = await within(await section()).findByTestId('vendor-updates-run-run-1');
    expect(within(row).queryByTestId('vendor-updates-run-reason')).toBeNull();
  });

  it('shows the error code when the run reported one', async () => {
    answer(statusBody({ displayState: 'failing', status: lastRun({ lastOutcome: 'failed', lastErrorCode: 'result_unparseable' }) }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    expect(within(await section()).getByTestId('vendor-updates-last-run')).toHaveTextContent('result_unparseable');
  });

  it('unsupported category shows why it is closed', async () => {
    answer(statusBody({ gates: { ...CLOSED, driver: 'open' } }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    const bios = within(root).getByTestId('vendor-updates-category-bios');
    expect(bios.getAttribute('data-gate')).toBe('closed');
    expect(bios).toHaveTextContent(/not available yet/i);
    expect(bios).toHaveTextContent(/Dell/);
    const driver = within(root).getByTestId('vendor-updates-category-driver');
    expect(driver.getAttribute('data-gate')).toBe('open');
    expect(driver).not.toHaveTextContent(/not available yet/i);
  });

  it('empty state without a status row', async () => {
    answer(statusBody({ displayState: 'not_managed', status: null }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    expect(within(root).getByTestId('vendor-updates-empty')).toBeInTheDocument();
    expect(within(root).queryByTestId('vendor-updates-last-run')).toBeNull();
    expect(within(root).queryByTestId('vendor-updates-history')).toBeNull();
  });

  it('renders nothing when no lane applies and nothing has run: the feature stays out of sight', async () => {
    answer(statusBody({ displayState: 'not_managed', lane: null, status: null }));
    const { container } = render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('vendor-updates-loading')).toBeNull());
    expect(container).toBeEmptyDOMElement();
  });

  it('still shows a past run after the feature is turned off, without the gate list', async () => {
    answer(statusBody({ lane: null }), { runs: [run('run-1')], total: 1 });
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    expect(within(root).getByTestId('vendor-updates-last-run')).toBeInTheDocument();
    expect(within(root).queryByTestId('vendor-updates-category-bios')).toBeNull();
  });

  it('does not offer a run on demand when no lane can run one', async () => {
    answer(statusBody({ displayState: 'not_managed', lane: null }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const state = within(await section()).getByTestId('vendor-updates-state');
    expect(state).not.toHaveTextContent(/on demand/i);
    expect(state).toHaveTextContent(/not available/i);
  });

  it('history paginates', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.includes('/oem-updates/status')) return ok(statusBody());
      return path.includes('offset=5')
        ? ok({ runs: [run('run-6')], total: 6 })
        : ok({ runs: ['run-1', 'run-2', 'run-3', 'run-4', 'run-5'].map((id) => run(id)), total: 6 });
    });
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    await within(root).findByTestId('vendor-updates-run-run-1');
    const previous = within(root).getByTestId('vendor-updates-history-previous');
    const next = within(root).getByTestId('vendor-updates-history-next');
    expect(previous).toHaveAttribute('aria-disabled', 'true');
    expect(next).not.toHaveAttribute('aria-disabled');

    await userEvent.click(next);
    await within(root).findByTestId('vendor-updates-run-run-6');
    expect(within(root).queryByTestId('vendor-updates-run-run-1')).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(`/devices/${DEVICE_ID}/oem-updates/history?limit=5&offset=5`);
    // The pressed button keeps the focus and does nothing any more.
    expect(next).toHaveFocus();
    expect(next).toBeEnabled();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    const reads = fetchMock.mock.calls.length;
    await userEvent.click(next);
    expect(fetchMock).toHaveBeenCalledTimes(reads);

    await userEvent.click(within(root).getByTestId('vendor-updates-history-previous'));
    await within(root).findByTestId('vendor-updates-run-run-1');
  });

  it('no pager when one page holds everything', async () => {
    answer(statusBody(), { runs: [run('run-1')], total: 1 });
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    await within(root).findByTestId('vendor-updates-run-run-1');
    expect(within(root).queryByTestId('vendor-updates-history-next')).toBeNull();
  });

  it('a run with no readable result, no actor and a schedule says so', async () => {
    answer(statusBody(), {
      runs: [run('run-1', { outcome: null, items: [], actor: null, trigger: 'scheduled', toolVersion: null })],
      total: 1,
    });
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const row = await within(await section()).findByTestId('vendor-updates-run-run-1');
    expect(row).toHaveTextContent(/no readable result/i);
    expect(row).toHaveTextContent(/schedule/i);
  });

  it('a failed status read says so and can retry', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) } as Response);
    fetchMock.mockImplementation(async (path: string) =>
      path.includes('/oem-updates/status') ? ok(statusBody()) : ok({ runs: [], total: 0 }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const error = await screen.findByTestId('vendor-updates-error');
    await userEvent.click(within(error).getByTestId('vendor-updates-retry'));
    expect(await section()).toBeInTheDocument();
  });

  it('an answer that is not JSON says so and can retry, and the focus stays with the section', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<!doctype html>', { status: 200 }));
    fetchMock.mockImplementation(async (path: string) =>
      path.includes('/oem-updates/status') ? ok(statusBody()) : ok({ runs: [], total: 0 }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    await userEvent.click(await screen.findByTestId('vendor-updates-retry'));
    expect(await section()).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toHaveTextContent('Vendor updates'));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('keeps the focus in its place when Retry finds that no lane applies', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) } as Response);
    answer(statusBody({ lane: null, status: null }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    await userEvent.click(await screen.findByTestId('vendor-updates-retry'));
    await waitFor(() => expect(screen.queryByTestId('vendor-updates-error')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('vendor-updates-loading')).toBeNull());
    await waitFor(() => expect(document.activeElement).toHaveAttribute('aria-label', 'Vendor updates'));
  });

  it.each([401, 403, 404])('a %i renders nothing: not this user\'s to see, or the session ended', async (status) => {
    fetchMock.mockResolvedValue({ ok: false, status, json: async () => ({}) } as Response);
    const { container } = render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('vendor-updates-loading')).toBeNull());
    expect(container).toBeEmptyDOMElement();
  });

  it('a failed history read leaves the last run on screen and says so', async () => {
    fetchMock.mockImplementation(async (path: string) =>
      path.includes('/oem-updates/status')
        ? ok(statusBody())
        : ({ ok: false, status: 500, json: async () => ({}) } as Response));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    expect(within(root).getByTestId('vendor-updates-last-run')).toBeInTheDocument();
    expect(await within(root).findByTestId('vendor-updates-history-error')).toBeInTheDocument();
  });

  it("a late answer for the previous device never lands on this one", async () => {
    const OTHER = '22222222-2222-4222-8222-222222222222';
    let releaseFirst: (value: Response) => void = () => undefined;
    fetchMock.mockImplementation((path: string) => {
      if (path === `/devices/${DEVICE_ID}/oem-updates/status`) {
        return new Promise<Response>((resolve) => { releaseFirst = resolve; });
      }
      return Promise.resolve(path.includes('/oem-updates/status')
        ? ok(statusBody({ displayState: 'reboot_overdue' }))
        : ok({ runs: [], total: 0 }));
    });
    const { rerender } = render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    rerender(<DeviceVendorUpdatesSection deviceId={OTHER} />);
    const root = await section();
    expect(within(root).getByTestId('vendor-updates-state').getAttribute('data-state')).toBe('reboot_overdue');

    releaseFirst(ok(statusBody({ displayState: 'up_to_date' })));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(within(root).getByTestId('vendor-updates-state').getAttribute('data-state')).toBe('reboot_overdue');
  });

  it('paging while a refresh is in flight loses neither: the state lands and the page stays', async () => {
    let releaseStatus: (value: Response) => void = () => undefined;
    const history = async (path: string) => ok(path.includes('offset=5')
      ? { runs: [run('run-6')], total: 6 }
      : { runs: ['run-1', 'run-2', 'run-3', 'run-4', 'run-5'].map((id) => run(id)), total: 6 });
    fetchMock.mockImplementation(async (path: string) =>
      path.includes('/oem-updates/status') ? ok(statusBody()) : history(path));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    await within(root).findByTestId('vendor-updates-run-run-1');

    fetchMock.mockImplementation((path: string) => path.includes('/oem-updates/status')
      ? new Promise<Response>((resolve) => { releaseStatus = resolve; })
      : history(path));
    await userEvent.click(within(root).getByTestId('vendor-updates-refresh'));
    await userEvent.click(within(root).getByTestId('vendor-updates-history-next'));
    await within(root).findByTestId('vendor-updates-run-run-6');

    releaseStatus(ok(statusBody({ displayState: 'reboot_overdue' })));
    await waitFor(() =>
      expect(within(root).getByTestId('vendor-updates-state').getAttribute('data-state')).toBe('reboot_overdue'));
    expect(await within(root).findByTestId('vendor-updates-run-run-6')).toBeInTheDocument();
  });

  it('reads again when a run is queued for this device, and not for another', async () => {
    answer(statusBody({ displayState: 'not_managed', status: null }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    expect(within(root).getByTestId('vendor-updates-empty')).toBeInTheDocument();

    answer(statusBody({ displayState: 'not_managed', status: lastRun({ lastOutcome: null }) }), { runs: [run('run-1', { outcome: null, items: [] })], total: 1 });
    const statusReads = () => fetchMock.mock.calls.filter(([path]) => String(path).includes('/oem-updates/status')).length;
    const before = statusReads();

    announceOemRunQueued('33333333-3333-4333-8333-333333333333');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(statusReads()).toBe(before);

    announceOemRunQueued(DEVICE_ID);
    await within(root).findByTestId('vendor-updates-last-run');
    expect(statusReads()).toBe(before + 1);
  });

  it('a queued run goes back to the first page, where it will be', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.includes('/oem-updates/status')) return ok(statusBody());
      return path.includes('offset=5')
        ? ok({ runs: [run('run-6')], total: 6 })
        : ok({ runs: ['run-1', 'run-2', 'run-3', 'run-4', 'run-5'].map((id) => run(id)), total: 6 });
    });
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    await within(root).findByTestId('vendor-updates-run-run-1');
    await userEvent.click(within(root).getByTestId('vendor-updates-history-next'));
    await within(root).findByTestId('vendor-updates-run-run-6');

    announceOemRunQueued(DEVICE_ID);
    await within(root).findByTestId('vendor-updates-run-run-1');
  });

  it('refresh reads the state again', async () => {
    answer(statusBody({ displayState: 'waiting_for_reboot' }), { runs: [], total: 0 });
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    answer(statusBody({ displayState: 'reboot_overdue' }), { runs: [], total: 0 });
    await userEvent.click(within(root).getByTestId('vendor-updates-refresh'));
    await waitFor(() =>
      expect(within(root).getByTestId('vendor-updates-state').getAttribute('data-state')).toBe('reboot_overdue'));
  });
});

// Observe-first (#11065): a vendor canary partner's read-only observations share
// the history list as `Observed` rows, even before any run has written a status.
describe('DeviceVendorUpdatesSection: observations', () => {
  const observed = (id: string, observation: Record<string, unknown> | null, over: Record<string, unknown> = {}) => run(id, {
    kind: 'observe',
    observation,
    outcome: null,
    toolVersion: null,
    items: [],
    ...over,
  });

  it('loads history for an observe lane with no run on record, and shows an Observed row', async () => {
    answer(
      statusBody({ displayState: 'not_managed', lane: 'lenovo', observe: true, status: null }),
      { runs: [observed('obs-1', { lane: 'lenovo', verdict: 'observed', tools: ['lenovo_client_update', 'lenovo_system_update'], conflicts: [] })], total: 1 },
    );
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const root = await section();
    const row = await within(root).findByTestId('vendor-updates-run-obs-1');
    expect(row).toHaveAttribute('data-kind', 'observe');
    expect(row).toHaveTextContent('Observed');
    expect(within(row).getByTestId('vendor-updates-observation-verdict')).toHaveTextContent('Lenovo: read-only check finished');
    expect(within(row).getByTestId('vendor-updates-observation-tools')).toHaveTextContent('Lenovo.Client.Update, Lenovo System Update');
  });

  it('a consumer HP reads as unsupported, and no tools found says so', async () => {
    answer(
      statusBody({ displayState: 'not_managed', lane: 'hp', observe: true, status: null }),
      { runs: [observed('obs-2', { lane: 'hp', verdict: 'platform_unsupported', tools: [], conflicts: ['hp_support_assistant'] })], total: 1 },
    );
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const row = await within(await section()).findByTestId('vendor-updates-run-obs-2');
    expect(within(row).getByTestId('vendor-updates-observation-verdict')).toHaveTextContent(/HP: this model is not supported/);
    expect(within(row).getByTestId('vendor-updates-observation-tools')).toHaveTextContent('No vendor tools found');
  });

  it('a pending observation shows the row with no verdict yet', async () => {
    answer(
      statusBody({ displayState: 'not_managed', lane: 'lenovo', observe: true, status: null }),
      { runs: [observed('obs-3', null, { status: 'pending', completedAt: null })], total: 1 },
    );
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    const row = await within(await section()).findByTestId('vendor-updates-run-obs-3');
    expect(row).toHaveTextContent('Observed');
    expect(within(row).queryByTestId('vendor-updates-observation-verdict')).toBeNull();
  });

  it('without observe and without a run on record, history is not asked for', async () => {
    answer(statusBody({ displayState: 'not_managed', lane: 'dell', status: null }));
    render(<DeviceVendorUpdatesSection deviceId={DEVICE_ID} />);
    await section();
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes('/history'))).toBe(false);
  });
});
