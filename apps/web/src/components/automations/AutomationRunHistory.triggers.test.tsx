import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AutomationRunHistory, { EventRateLimitNote, type RunHistorySource } from './AutomationRunHistory';
import { toRunHistoryRun } from './automationRunData';
import { fetchWithAuth } from '@/stores/auth';
import { i18n } from '@/lib/i18n';
import type { AutomationRunTriggerRef, AutomationTriggerCounter, AutomationTriggerCounters } from '@breeze/shared';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;

const SCHEDULE_ID = '11111111-1111-4111-8111-111111111111';
const EVENT_ID = '22222222-2222-4222-8222-222222222222';
const noop = () => {};

const source: RunHistorySource = {
  kind: 'config_policy_item',
  policyId: 'p-1',
  itemKey: 'k-1',
  itemName: 'Cleanup',
  triggers: [
    { id: SCHEDULE_ID, kind: 'schedule', cron: '15 6 * * *', timezone: 'UTC' },
    { id: EVENT_ID, kind: 'event', eventType: 'device.online' },
  ],
};

// Typed from the shared run-list shapes, so a rename there breaks these mocks.
const apiRun = (id: string, over: Partial<AutomationRunTriggerRef> & Record<string, unknown> = {}) => ({
  id,
  status: 'success',
  triggeredBy: 'schedule:2026-01-01',
  startedAt: '2026-01-01T06:00:00.000Z',
  devicesTargeted: 2,
  devicesSucceeded: 2,
  devicesFailed: 0,
  ...over,
});

const today = () => new Date().toISOString().slice(0, 10);

function serve(runs: unknown[], triggerCounters: AutomationTriggerCounters = []) {
  fetchMock.mockResolvedValue(json({ data: runs, pagination: { limit: 50, nextCursor: null }, triggerCounters }));
}

// A body the shared type forbids, for the malformed-input tests.
function serveRaw(runs: unknown[], triggerCounters: unknown) {
  fetchMock.mockResolvedValue(json({ data: runs, pagination: { limit: 50, nextCursor: null }, triggerCounters }));
}

const counter = (over: Partial<AutomationTriggerCounter>): AutomationTriggerCounter => ({
  triggerKey: EVENT_ID,
  day: '2026-01-01',
  covered: 0,
  dropped: 0,
  ...over,
});

const baseRuns = () => [
  apiRun('run-s', { triggerKind: 'schedule', triggerKey: SCHEDULE_ID }),
  apiRun('run-e', { triggeredBy: 'config-policy-event:x', triggerKind: 'event', triggerKey: EVENT_ID }),
];

beforeEach(async () => {
  await i18n.changeLanguage('en');
  fetchMock.mockReset();
});

describe('AutomationRunHistory triggers', () => {
  it('maps the trigger fields and tolerates legacy rows', () => {
    const mapped = toRunHistoryRun(apiRun('r', { triggerKind: 'event', triggerKey: EVENT_ID }), { id: '', name: '' });
    expect(mapped.triggerKind).toBe('event');
    expect(mapped.triggerKey).toBe(EVENT_ID);
    const legacy = toRunHistoryRun(apiRun('r2', { triggerKind: null, triggerKey: null }), { id: '', name: '' });
    expect(legacy.triggerKind).toBeNull();
    expect(legacy.triggerKey).toBeNull();
  });

  it('labels each run with its trigger', async () => {
    serve(baseRuns());
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('run-trigger')).toHaveLength(2));
    const labels = screen.getAllByTestId('run-trigger').map((el) => el.textContent);
    expect(labels.some((l) => l?.includes('Schedule, daily 06:15'))).toBe(true);
    expect(labels.some((l) => l?.includes('Came online'))).toBe(true);
  });

  it('labels manual, webhook and unknown triggers', async () => {
    serve([
      apiRun('a', { triggerKind: 'manual', triggerKey: null }),
      apiRun('b', { triggerKind: 'webhook', triggerKey: null }),
      apiRun('c', { triggerKind: null, triggerKey: null }),
    ]);
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('run-trigger')).toHaveLength(3));
    const labels = screen.getAllByTestId('run-trigger').map((el) => el.textContent ?? '');
    expect(labels[0]).toContain('Manual');
    expect(labels[1]).toContain('Webhook');
    expect(labels[2]).toContain('Unknown trigger');
  });

  it('shows a non-daily cron as its expression', async () => {
    serve([apiRun('a', { triggerKind: 'schedule', triggerKey: SCHEDULE_ID })]);
    const custom: RunHistorySource = {
      ...source,
      triggers: [{ id: SCHEDULE_ID, kind: 'schedule', cron: '0 0 * * 0' }],
    } as RunHistorySource;
    render(<AutomationRunHistory source={custom} isOpen onClose={noop} />);
    await waitFor(() => expect(screen.getByTestId('run-trigger')).toHaveTextContent('Schedule, 0 0 * * 0'));
  });

  it('filters the loaded runs by trigger', async () => {
    serve(baseRuns());
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    await waitFor(() => expect(screen.getAllByTestId('run-trigger')).toHaveLength(2));
    fireEvent.change(screen.getByTestId('run-trigger-filter'), { target: { value: EVENT_ID } });
    const rows = screen.getAllByTestId('run-trigger');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('Came online');
    fireEvent.change(screen.getByTestId('run-trigger-filter'), { target: { value: 'all' } });
    expect(screen.getAllByTestId('run-trigger')).toHaveLength(2);
  });

  it('shows per-trigger counters for the last 7 days, only for non-zero triggers', async () => {
    serve(baseRuns(), [
      { triggerKey: EVENT_ID, day: '2026-01-01', covered: 10, dropped: 1 },
      { triggerKey: EVENT_ID, day: '2026-01-02', covered: 5, dropped: 1 },
      { triggerKey: SCHEDULE_ID, day: '2026-01-02', covered: 0, dropped: 0 },
    ]);
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    const lines = await screen.findAllByTestId('trigger-counters');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveTextContent('Came online');
    expect(lines[0]).toHaveTextContent('Covered 15, dropped 2 events in the last 7 days');
  });

  it('warns when events were dropped today', async () => {
    serve(baseRuns(), [{ triggerKey: EVENT_ID, day: today(), covered: 3, dropped: 4 }]);
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    expect(await screen.findByTestId('event-rate-limit-warning')).toHaveTextContent(
      'Events were dropped by the rate limit in the last day',
    );
  });

  it('shows no warning when nothing was dropped today', async () => {
    serve(baseRuns(), [
      { triggerKey: EVENT_ID, day: today(), covered: 3, dropped: 0 },
      { triggerKey: EVENT_ID, day: '2020-01-01', covered: 3, dropped: 9 },
    ]);
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    await screen.findAllByTestId('run-trigger');
    expect(screen.queryByTestId('event-rate-limit-warning')).not.toBeInTheDocument();
  });

  it('renders legacy rows without trigger fields or counters', async () => {
    serve([apiRun('old')]);
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    const cell = await screen.findByTestId('run-trigger');
    expect(within(cell).queryByText('undefined')).not.toBeInTheDocument();
    expect(screen.queryByTestId('trigger-counters')).not.toBeInTheDocument();
    expect(screen.queryByTestId('event-rate-limit-warning')).not.toBeInTheDocument();
  });

  it('shows no trigger column or filter for an automation source', async () => {
    serve([apiRun('a')]);
    render(<AutomationRunHistory source={{ kind: 'automation', id: 'a-1' }} isOpen onClose={noop} />);
    await screen.findByTestId('run-status');
    expect(screen.queryByTestId('run-trigger')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-trigger-filter')).not.toBeInTheDocument();
  });

  it('exports an event rate limit note', () => {
    render(<EventRateLimitNote />);
    expect(screen.getByTestId('event-rate-limit-note')).toHaveTextContent(/rate limit/i);
  });

  it('says the counters are not available when the API has none (no Redis), not zero drops', async () => {
    serve(baseRuns(), null);
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    expect(await screen.findByTestId('trigger-counters-unavailable')).toHaveTextContent('not available');
    expect(screen.queryByTestId('trigger-counters')).not.toBeInTheDocument();
    expect(screen.queryByTestId('event-rate-limit-warning')).not.toBeInTheDocument();
  });

  it('does not say unavailable when the counters are an empty list', async () => {
    serve(baseRuns(), []);
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    await screen.findAllByTestId('run-trigger');
    expect(screen.queryByTestId('trigger-counters-unavailable')).not.toBeInTheDocument();
  });

  it.each([
    ['a non-list', { oops: true }],
    ['an entry without a day', [{ triggerKey: EVENT_ID, covered: 1, dropped: 9 }]],
    ['an entry with a non-numeric count', [{ triggerKey: EVENT_ID, day: '2026-01-01', covered: 1, dropped: '9' }]],
  ])('reads %s as not available, never as no drops', async (_name, raw) => {
    serveRaw(baseRuns(), raw);
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    expect(await screen.findByTestId('trigger-counters-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('trigger-counters')).not.toBeInTheDocument();
  });

  it('keeps a counter list that is valid when its zero days are listed', async () => {
    serve(baseRuns(), [counter({ day: today(), covered: 2, dropped: 0 })]);
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    expect(await screen.findAllByTestId('trigger-counters')).toHaveLength(1);
    expect(screen.queryByTestId('trigger-counters-unavailable')).not.toBeInTheDocument();
  });

  it('labels the trigger filter as covering the loaded runs while older pages remain', async () => {
    fetchMock.mockResolvedValue(
      json({ data: baseRuns(), pagination: { limit: 50, nextCursor: 'run-e' }, triggerCounters: [] }),
    );
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    expect(await screen.findByTestId('run-trigger-filter-note')).toHaveTextContent('runs loaded so far');
  });

  it('shows no filter note when every run is loaded', async () => {
    serve(baseRuns());
    render(<AutomationRunHistory source={source} isOpen onClose={noop} />);
    await screen.findAllByTestId('run-trigger');
    expect(screen.queryByTestId('run-trigger-filter-note')).not.toBeInTheDocument();
  });
});
