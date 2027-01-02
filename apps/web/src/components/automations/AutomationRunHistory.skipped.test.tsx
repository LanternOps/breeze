import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTOMATION_RUN_SKIP_REASONS } from '@breeze/shared';

import AutomationRunHistory, { type AutomationRun } from './AutomationRunHistory';
import { toRunHistoryRun } from './automationRunData';
import { fetchWithAuth } from '@/stores/auth';
import { parseListHash } from '@/components/shared/list/useListHashState';
const decodeFilterFromHash = (hash: string) => parseListHash(hash).filter;
import { referencedGroupId } from '@/components/devices/deviceGroupMenuData';
import { readAdmissionStateFromHash } from '@/components/devices/admissions/admissionHash';
import { i18n } from '@/lib/i18n';
import scripts from '@/locales/en/scripts.json';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500) =>
  ({ ok, status, json: async () => payload }) as unknown as Response;

const run = (over: Partial<AutomationRun> = {}): AutomationRun => ({
  id: 'run-1',
  automationId: 'a-1',
  automationName: 'Nightly',
  triggeredBy: 'schedule',
  startedAt: new Date().toISOString(),
  status: 'skipped',
  devicesTotal: 0,
  devicesSuccess: 0,
  devicesFailed: 0,
  devicesSkipped: 0,
  deviceResults: [],
  ...over,
});

const apiRun = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  status: 'success',
  triggeredBy: 'schedule:2026-01-01',
  startedAt: '2026-01-01T06:00:00.000Z',
  devicesTargeted: 2,
  devicesSucceeded: 2,
  devicesFailed: 0,
  ...over,
});

const reasonCopy = scripts.automationRunHistory.skipReason as Record<string, string>;
const noop = () => {};

beforeEach(async () => {
  await i18n.changeLanguage('en');
  fetchMock.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('AutomationRunHistory — skipped runs', () => {
  it.each(AUTOMATION_RUN_SKIP_REASONS)('shows "Skipped" and the reason for %s', (reason) => {
    render(<AutomationRunHistory runs={[run({ skipReason: reason })]} isOpen onClose={noop} />);
    expect(screen.getByTestId('run-status')).toHaveTextContent('Skipped');
    expect(reasonCopy[reason]).toBeTruthy();
    expect(screen.getByTestId('run-skip-reason')).toHaveTextContent(reasonCopy[reason]!);
    // A skipped run is not presented as a run that passed on zero devices.
    expect(screen.queryByText('0 passed')).not.toBeInTheDocument();
  });

  it('shows no reason line for a reason this build does not know', () => {
    render(<AutomationRunHistory runs={[run({ skipReason: 'something_new' })]} isOpen onClose={noop} />);
    expect(screen.queryByTestId('run-skip-reason')).not.toBeInTheDocument();
  });

  it('shows the number of proposals not admitted and the item name when recorded', () => {
    render(
      <AutomationRunHistory
        runs={[run({ devicesNotAdmitted: 13, itemName: 'Disk cleanup' })]}
        isOpen
        onClose={noop}
      />,
    );
    expect(screen.getByTestId('run-not-admitted')).toHaveTextContent('13 proposals not admitted');
    expect(screen.getByTestId('run-item-name')).toHaveTextContent('Disk cleanup');
  });

  it('links the not-admitted count to the review list when the host names the group', () => {
    render(
      <AutomationRunHistory
        runs={[run({ devicesNotAdmitted: 13 })]}
        reviewGroupIdForRun={() => 'g-9'}
        isOpen
        onClose={noop}
      />,
    );
    const link = screen.getByRole('link', { name: '13 proposals not admitted' });
    const hash = link.getAttribute('href')!.slice('/devices'.length);
    expect(referencedGroupId(decodeFilterFromHash(hash))).toBe('g-9');
    expect(readAdmissionStateFromHash(hash)).toBe('proposed');
  });

  it('keeps the not-admitted count plain text when no group is named', () => {
    render(
      <AutomationRunHistory
        runs={[run({ devicesNotAdmitted: 13 })]}
        reviewGroupIdForRun={() => null}
        isOpen
        onClose={noop}
      />,
    );
    expect(screen.queryByRole('link', { name: /not admitted/ })).toBeNull();
    expect(screen.getByTestId('run-not-admitted')).toHaveTextContent('13 proposals not admitted');
  });

  it('offers a Skipped status filter', () => {
    render(
      <AutomationRunHistory
        runs={[run(), run({ id: 'run-2', status: 'success' })]}
        isOpen
        onClose={noop}
      />,
    );
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'skipped' } });
    expect(screen.getAllByTestId('run-status')).toHaveLength(1);
  });

  it('uses the shared empty state', () => {
    render(<AutomationRunHistory runs={[]} isOpen onClose={noop} />);
    expect(screen.getByTestId('run-history-empty')).toHaveTextContent('No run history available.');
  });
});

describe('toRunHistoryRun', () => {
  const owner = { id: 'a-1', name: 'Nightly' };

  it('keeps skipReason, devicesNotAdmitted and itemName', () => {
    const parsed = toRunHistoryRun(
      apiRun('r', { status: 'skipped', skipReason: 'policy_inactive', devicesNotAdmitted: 3, itemName: 'Cleanup' }),
      owner,
    );
    expect(parsed).toMatchObject({
      status: 'skipped',
      skipReason: 'policy_inactive',
      devicesNotAdmitted: 3,
      itemName: 'Cleanup',
    });
  });

  it('reads a config-policy event trigger as an event', () => {
    expect(toRunHistoryRun(apiRun('r', { triggeredBy: 'config-policy-event:device.online' }), owner).triggeredBy)
      .toBe('event');
  });
});

describe('AutomationRunHistory — loading from a source', () => {
  it('requests the next cursor on "Load more" for a config-policy item', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ data: [apiRun('r1')], pagination: { limit: 25, nextCursor: 'r1' } }))
      .mockResolvedValueOnce(json({ data: [apiRun('r2')], pagination: { limit: 25, nextCursor: null } }));
    render(
      <AutomationRunHistory
        source={{ kind: 'config_policy_item', policyId: 'p-1', itemKey: 'k-1', itemName: 'Cleanup' }}
        isOpen
        onClose={noop}
      />,
    );
    fireEvent.click(await screen.findByTestId('run-history-load-more'));
    await waitFor(() => expect(screen.getAllByTestId('run-status')).toHaveLength(2));
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/configuration-policies/p-1/automation-runs?itemKey=k-1',
      '/configuration-policies/p-1/automation-runs?itemKey=k-1&cursor=r1',
    ]);
    expect(screen.queryByTestId('run-history-load-more')).not.toBeInTheDocument();
    expect(screen.getByText('Cleanup')).toBeInTheDocument();
  });

  it('requests the next page on "Load more" for an automation', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ data: [apiRun('r1')], pagination: { page: 1, limit: 1, total: 2 } }))
      .mockResolvedValueOnce(json({ data: [apiRun('r2')], pagination: { page: 2, limit: 1, total: 2 } }));
    render(<AutomationRunHistory source={{ kind: 'automation', id: 'a-1' }} isOpen onClose={noop} />);
    fireEvent.click(await screen.findByTestId('run-history-load-more'));
    await waitFor(() => expect(screen.getAllByTestId('run-status')).toHaveLength(2));
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/automations/a-1/runs',
      '/automations/a-1/runs?page=2',
    ]);
    expect(screen.queryByTestId('run-history-load-more')).not.toBeInTheDocument();
  });

  it('keeps the loaded runs and says so when "Load more" fails', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ data: [apiRun('r1')], pagination: { nextCursor: 'r1' } }))
      .mockResolvedValueOnce(json({ error: 'x' }, false));
    render(<AutomationRunHistory source={{ kind: 'config_policy', policyId: 'p-1' }} isOpen onClose={noop} />);
    fireEvent.click(await screen.findByTestId('run-history-load-more'));
    expect(await screen.findByTestId('run-history-error')).toBeInTheDocument();
    expect(screen.getAllByTestId('run-status')).toHaveLength(1);
    expect(screen.getByTestId('run-history-load-more')).toBeEnabled();
  });

  it('starts again from the first page when the cursor is no longer valid', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ data: [apiRun('r1')], pagination: { nextCursor: 'r1' } }))
      .mockResolvedValueOnce(json({ code: 'invalid_cursor' }, false, 400))
      .mockResolvedValueOnce(json({ data: [apiRun('r9')], pagination: { nextCursor: null } }));
    render(<AutomationRunHistory source={{ kind: 'config_policy', policyId: 'p-1' }} isOpen onClose={noop} />);
    fireEvent.click(await screen.findByTestId('run-history-load-more'));
    await waitFor(() => expect(screen.queryByTestId('run-history-load-more')).not.toBeInTheDocument());
    expect(screen.getAllByTestId('run-status')).toHaveLength(1);
    expect(fetchMock.mock.calls[2]![0]).toBe('/configuration-policies/p-1/automation-runs');
  });

  it('shows an error, not an empty history, when the first load fails', async () => {
    fetchMock.mockResolvedValue(json({ error: 'x' }, false));
    render(<AutomationRunHistory source={{ kind: 'config_policy', policyId: 'p-1' }} isOpen onClose={noop} />);
    expect(await screen.findByTestId('run-history-error')).toBeInTheDocument();
    expect(screen.queryByTestId('run-history-empty')).not.toBeInTheDocument();
  });

  it('offers no "Cancel run" on a running config-policy run', async () => {
    fetchMock.mockResolvedValue(json({ data: [apiRun('r1', { status: 'running' })], pagination: { nextCursor: null } }));
    render(
      <AutomationRunHistory
        source={{ kind: 'config_policy', policyId: 'p-1' }}
        permissions={[{ resource: 'automations', action: 'write' }]}
        isOpen
        onClose={noop}
      />,
    );
    await screen.findByTestId('run-status');
    expect(screen.queryByTestId('cancel-run')).not.toBeInTheDocument();
  });

  it('refreshes while a run is running, keeping older loaded runs', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(json({ data: [apiRun('r2', { status: 'running' })], pagination: { nextCursor: 'r2' } }))
      .mockResolvedValueOnce(json({ data: [apiRun('r1')], pagination: { nextCursor: null } }))
      .mockResolvedValue(json({ data: [apiRun('r2')], pagination: { nextCursor: 'r2' } }));
    render(<AutomationRunHistory source={{ kind: 'config_policy', policyId: 'p-1' }} isOpen onClose={noop} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByTestId('run-history-load-more'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(screen.getAllByTestId('run-status')).toHaveLength(2);
    expect(screen.getAllByTestId('run-status').map((el) => el.textContent)).toEqual(['Success', 'Success']);
    expect(screen.queryByTestId('run-history-load-more')).not.toBeInTheDocument();
    const calls = fetchMock.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it('keeps reading a cancelled run until its last device is finished, then stops', async () => {
    vi.useFakeTimers();
    let answer = { status: 'cancelled', devicesTargeted: 3, devicesSucceeded: 1, devicesCancelled: 0, completedAt: null as string | null };
    fetchMock.mockImplementation(async () => json({ data: [apiRun('r1', answer)], pagination: { page: 1, limit: 20, total: 1 } }));
    render(<AutomationRunHistory source={{ kind: 'automation', id: 'a-1' }} isOpen onClose={noop} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.queryByText('1 cancelled')).toBeNull();
    answer = { ...answer, devicesCancelled: 1 };
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(screen.getByText('1 cancelled')).toBeInTheDocument();
    answer = { ...answer, devicesCancelled: 2, completedAt: '2026-01-01T06:05:00.000Z' };
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(screen.getByText('2 cancelled')).toBeInTheDocument();
    const calls = fetchMock.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it('reads a cancelled run on an older page too while its devices are being stopped', async () => {
    vi.useFakeTimers();
    let stopped = 0;
    fetchMock.mockImplementation(async (url) => (String(url) === '/automations/a-1/runs'
      ? json({ data: [apiRun('new', { completedAt: '2026-01-01T06:05:00.000Z' })], pagination: { page: 1, limit: 1, total: 2 } })
      : json({ data: [apiRun('old', { status: 'cancelled', devicesSucceeded: 0, devicesCancelled: stopped })], pagination: { page: 2, limit: 1, total: 2 } })));
    render(<AutomationRunHistory source={{ kind: 'automation', id: 'a-1' }} isOpen onClose={noop} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByTestId('run-history-load-more'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    stopped = 1;
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(screen.getByText('1 cancelled')).toBeInTheDocument();
  });

  it('updates a running run on an older page after "Cancel run"', async () => {
    let cancelled = false;
    fetchMock.mockImplementation(async (url) => {
      const path = String(url);
      if (path === '/automations/runs/old/cancel') {
        cancelled = true;
        return json({ success: true, executionsStopped: 0, uncancellableActions: [] });
      }
      if (path === '/automations/a-1/runs') {
        return json({ data: [apiRun('new')], pagination: { page: 1, limit: 1, total: 2 } });
      }
      return json({
        data: [apiRun('old', { status: cancelled ? 'cancelled' : 'running' })],
        pagination: { page: 2, limit: 1, total: 2 },
      });
    });
    render(
      <AutomationRunHistory
        source={{ kind: 'automation', id: 'a-1' }}
        permissions={[{ resource: 'automations', action: 'write' }]}
        isOpen
        onClose={noop}
      />,
    );
    fireEvent.click(await screen.findByTestId('run-history-load-more'));
    fireEvent.click(await screen.findByTestId('cancel-run'));
    fireEvent.click(await screen.findByTestId('confirm-cancel-run'));
    await waitFor(() => expect(screen.queryByTestId('cancel-run')).not.toBeInTheDocument());
    expect(screen.getAllByTestId('run-status').map((el) => el.textContent)).toEqual(['Success', 'Cancelled']);
  });

  it('shows a run once when a newer run shifts the numbered pages', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ data: [apiRun('r2')], pagination: { page: 1, limit: 1, total: 2 } }))
      .mockResolvedValueOnce(json({ data: [apiRun('r2'), apiRun('r1')], pagination: { page: 2, limit: 1, total: 3 } }));
    render(<AutomationRunHistory source={{ kind: 'automation', id: 'a-1' }} isOpen onClose={noop} />);
    fireEvent.click(await screen.findByTestId('run-history-load-more'));
    await waitFor(() => expect(screen.getAllByTestId('run-status')).toHaveLength(2));
  });

  it('loads the per-device detail of an expanded run', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url) === '/automations/runs/r1'
        ? json({ deviceResults: [{ deviceId: 'd-1', deviceName: 'WS-01', status: 'success' }] })
        : json({ data: [apiRun('r1')], pagination: { nextCursor: null } }),
    );
    render(<AutomationRunHistory source={{ kind: 'config_policy', policyId: 'p-1' }} isOpen onClose={noop} />);
    fireEvent.click((await screen.findByTestId('run-status')).closest('button')!);
    expect(await screen.findByText('WS-01')).toBeInTheDocument();
  });

  it('keeps polling after a refresh that could not reach an older running run', async () => {
    vi.useFakeTimers();
    let olderFails = false;
    fetchMock.mockImplementation(async (url) => {
      if (String(url) === '/automations/a-1/runs') {
        return json({ data: [apiRun('new')], pagination: { page: 1, limit: 1, total: 2 } });
      }
      if (olderFails) return json({}, false);
      return json({ data: [apiRun('old', { status: 'running' })], pagination: { page: 2, limit: 1, total: 2 } });
    });
    render(<AutomationRunHistory source={{ kind: 'automation', id: 'a-1' }} isOpen onClose={noop} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByTestId('run-history-load-more'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    olderFails = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    const calls = fetchMock.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
  });

  it('does not claim there is no history when the filter matches none of the loaded runs', () => {
    render(<AutomationRunHistory runs={[run({ status: 'success' })]} isOpen onClose={noop} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'skipped' } });
    expect(screen.getByTestId('run-history-empty')).toHaveTextContent('No loaded runs have this status.');
  });

  it('says permission is missing, with no retry, when the list answers 403', async () => {
    fetchMock.mockResolvedValue(json({ error: 'Permission denied' }, false, 403));
    render(<AutomationRunHistory source={{ kind: 'config_policy', policyId: 'p-1' }} isOpen onClose={noop} />);
    expect(await screen.findByTestId('run-history-error')).toHaveTextContent(
      "You don't have permission to view run history.",
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('keeps the cancelled device count', () => {
    expect(toRunHistoryRun(apiRun('r', { devicesCancelled: 2 }), { id: 'a', name: 'n' }).devicesCancelled).toBe(2);
  });
});

describe('AutomationRunHistory — duration line (#14316)', () => {
  const startedAt = '2026-01-01T06:00:00.000Z';
  const expand = () => fireEvent.click(screen.getByTestId('run-status').closest('button')!);

  it.each([
    ['zero', '2026-01-01T06:00:00.000Z'],
    ['negative', '2026-01-01T05:59:59.000Z'],
  ])('a skipped run with a %s duration shows no duration line and no bare 0', (_name, completedAt) => {
    const { container } = render(
      <AutomationRunHistory runs={[run({ startedAt, completedAt, skipReason: AUTOMATION_RUN_SKIP_REASONS[0] })]} isOpen onClose={noop} />,
    );
    expand();
    expect(screen.queryByText(/Duration:/)).not.toBeInTheDocument();
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const bare: string[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.textContent?.trim() === '0') bare.push('0');
    expect(bare).toEqual([]);
  });

  it('a skipped run that has a positive duration still shows none', () => {
    render(<AutomationRunHistory runs={[run({ startedAt, completedAt: '2026-01-01T06:00:00.040Z' })]} isOpen onClose={noop} />);
    expand();
    expect(screen.queryByText(/Duration:/)).not.toBeInTheDocument();
  });

  it('a finished run with a positive duration shows it', () => {
    render(<AutomationRunHistory runs={[run({ status: 'success', startedAt, completedAt: '2026-01-01T06:00:05.000Z' })]} isOpen onClose={noop} />);
    expand();
    expect(screen.getByText(/Duration:/)).toBeInTheDocument();
  });

  it('a finished run with a negative duration shows none', () => {
    render(<AutomationRunHistory runs={[run({ status: 'success', startedAt, completedAt: '2026-01-01T05:59:58.000Z' })]} isOpen onClose={noop} />);
    expand();
    expect(screen.queryByText(/Duration:/)).not.toBeInTheDocument();
  });
});
