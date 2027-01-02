import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

let mockCurrentOrgId: string | null = '0a000000-0000-4000-8000-000000000001';
const organizations = [{ id: '0a000000-0000-4000-8000-000000000001', name: 'Acme Corp' }, { id: '0a000000-0000-4000-8000-000000000002', name: 'Zenith Dental' }];
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign(
    (selector: (s: unknown) => unknown) =>
      selector({ currentOrgId: mockCurrentOrgId, allOrgs: mockCurrentOrgId === null, organizations, organizationsLoaded: true, error: null }),
    { getState: () => ({ currentOrgId: mockCurrentOrgId }) },
  ),
}));

let mayReadDevices = true;
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string) => resource !== 'devices' || mayReadDevices }),
}));

import type { FilterCondition } from '@breeze/shared';
import RunsListPage from './RunsListPage';
import { fetchWithAuth } from '../../stores/auth';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { addFilter, chip, inAddress } from './runFilterTestKit';

const fetchMock = vi.mocked(fetchWithAuth);
const DEVICE = '11111111-1111-4111-8111-111111111111';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const run = (id: string, over: Record<string, unknown> = {}) => ({
  schemaVersion: 1, id, agentId: 'a0000000-0000-4000-8000-000000000001', agentName: 'Triage', orgId: '0a000000-0000-4000-8000-000000000001', orgName: 'Acme Corp', deviceId: null,
  status: 'completed', triggerKind: 'alert', profile: 'full', runVerdict: 'remediated', queuedAt: '2026-08-20T10:00:00.000Z',
  startedAt: null, finishedAt: null, costCents: 0, findingsToReview: 0, summaryExcerpt: null, ...over,
});

/** The answer to the runs list; a test replaces it. */
let runsAnswer: (url: string) => Response | Promise<Response>;
const runsUrls = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/ai/agents/runs'));
const lastParams = () => Object.fromEntries(new URLSearchParams(runsUrls().at(-1)!.split('?')[1]));
const link = (...conditions: FilterCondition[]) => `filters=${encodeListFilter({ operator: 'AND', conditions })}`;
const open = (hash = '') => {
  window.history.pushState({}, '', `/ai-agents/runs${hash && `#${hash}`}`);
  return render(<RunsListPage />);
};
const go = (hash: string) => {
  window.history.pushState({}, '', `/ai-agents/runs#${hash}`);
  fireEvent(window, new Event('hashchange'));
};
const COUNTED = 'counted=ticketsTriaged&from=2026-12-01&to=2026-12-30';

beforeEach(() => {
  mockCurrentOrgId = '0a000000-0000-4000-8000-000000000001';
  mayReadDevices = true;
  localStorage.clear();
  runsAnswer = () => json({ data: [run('r1')], nextCursor: null });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/ai/agents/runs')) return runsAnswer(url);
    if (url.startsWith('/ai/agents')) return json({ data: [{ id: 'a0000000-0000-4000-8000-000000000001', name: 'Triage', kind: 'triage' }] });
    if (url.startsWith('/devices/options')) {
      return json({ data: [{ id: DEVICE, hostname: 'WS-01', displayName: 'Front desk', status: 'online', osType: 'windows', orgId: '0a000000-0000-4000-8000-000000000001', siteId: 's-1' }], page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } });
    }
    return json({ data: [] });
  });
});
afterEach(() => {
  vi.useRealTimers();
  window.history.pushState({}, '', '/');
});

describe('filters of the runs list', () => {
  it('shows only the runs of a trigger, and a reload shows the same', async () => {
    const { unmount } = open();
    await screen.findByTestId('runs-list-row-r1');
    addFilter('triggerKind', 'ticket');
    await waitFor(() => expect(lastParams()).toEqual({ limit: '25', triggerKind: 'ticket' }));
    expect(chip('triggerKind')).toHaveTextContent('Trigger is Ticket');
    unmount();
    fetchMock.mockClear();
    render(<RunsListPage />);
    await screen.findByTestId('runs-list-row-r1');
    expect(runsUrls()).toEqual(['/ai/agents/runs?limit=25&triggerKind=ticket']);
  });

  it('shows the runs with no verdict', async () => {
    open();
    await screen.findByTestId('runs-list-row-r1');
    addFilter('verdict', 'none');
    await waitFor(() => expect(lastParams()).toEqual({ limit: '25', verdict: 'none' }));
    expect(chip('verdict')).toHaveTextContent('Verdict is No verdict');
  });

  it('asks for several triggers at once', async () => {
    open(link({ field: 'triggerKind', operator: 'in', value: ['alert', 'ticket'] }));
    await screen.findByTestId('runs-list-row-r1');
    expect(lastParams()).toEqual({ limit: '25', triggerKind: 'alert,ticket' });
  });

  it('finds a device by its name and shows its runs', async () => {
    open();
    await screen.findByTestId('runs-list-row-r1');
    fireEvent.click(screen.getByTestId('runs-filter-add'));
    fireEvent.click(screen.getByTestId('runs-filter-field-deviceId'));
    fireEvent.click(await screen.findByRole('radio', { name: /Front desk/ }));
    fireEvent.click(screen.getByTestId('runs-filter-chip-deviceId-apply'));
    await waitFor(() => expect(lastParams()).toEqual({ limit: '25', deviceId: DEVICE }));
    await waitFor(() => expect(chip('deviceId')).toHaveTextContent('Device is Front desk'));
  });

  it('opens with the device of the address, by its name', async () => {
    open(`device=${DEVICE}`);
    await screen.findByTestId('runs-list-row-r1');
    expect(runsUrls()).toEqual([`/ai/agents/runs?limit=25&deviceId=${DEVICE}`]);
    await waitFor(() => expect(chip('deviceId')).toHaveTextContent('Device is Front desk'));
  });

  it('offers no device to a person who may not read devices', async () => {
    mayReadDevices = false;
    open();
    await screen.findByTestId('runs-list-row-r1');
    fireEvent.click(screen.getByTestId('runs-filter-add'));
    expect(screen.getByTestId('runs-filter-field-verdict')).toBeInTheDocument();
    expect(screen.queryByTestId('runs-filter-field-deviceId')).toBeNull();
  });

  it('counts the last 24 hours, 7 and 30 days back from the time of each read, one at a time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date('2026-12-31T12:00:00.000Z') });
    open();
    await screen.findByTestId('runs-list-row-r1');
    fireEvent.click(screen.getByRole('button', { name: 'Last 24 hours' }));
    await waitFor(() => expect(lastParams().queuedFrom).toMatch(/^2026-12-30T12:00/));
    expect(lastParams()).not.toHaveProperty('queuedTo');
    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(lastParams().queuedFrom).toMatch(/^2026-12-24T12:00/));
    fireEvent.click(screen.getByRole('button', { name: 'Last 30 days' }));
    await waitFor(() => expect(lastParams().queuedFrom).toMatch(/^2026-12-01T12:00/));
    expect(Object.keys(inAddress())).toEqual(['queuedAt']);

    vi.setSystemTime(new Date('2026-12-31T18:00:00.000Z'));
    go(link({ field: 'queuedAt', operator: 'withinLast', value: { amount: 1, unit: 'days' } }));
    await waitFor(() => expect(lastParams().queuedFrom).toMatch(/^2026-12-30T18:00/));
  });

  it('takes a range of days, the last day included', async () => {
    open(link({ field: 'queuedAt', operator: 'between', value: { from: '2026-12-01', to: '2026-12-03' } }));
    await screen.findByTestId('runs-list-row-r1');
    expect(lastParams()).toEqual({
      limit: '25',
      queuedFrom: new Date(2026, 11, 1).toISOString(),
      queuedTo: new Date(2026, 11, 4).toISOString(),
    });
    expect(chip('queuedAt')).toHaveTextContent('2026-12-01 – 2026-12-03');
  });

  it('sends every filter with Load more', async () => {
    runsAnswer = () => json({ data: [run('r1')], nextCursor: 'CUR' });
    open(link({ field: 'triggerKind', operator: 'equals', value: 'alert' }, { field: 'verdict', operator: 'equals', value: 'partial' }));
    fireEvent.click(await screen.findByTestId('runs-list-load-more'));
    await waitFor(() => expect(lastParams()).toEqual({ limit: '25', triggerKind: 'alert', verdict: 'partial', cursor: 'CUR' }));
  });

  it.each([
    ['trigger', link({ field: 'triggerKind', operator: 'equals', value: 'alert' })],
    ['verdict', link({ field: 'verdict', operator: 'equals', value: 'partial' })],
    ['device', `device=${DEVICE}`],
    ['date', link({ field: 'queuedAt', operator: 'withinLast', value: { amount: 1, unit: 'days' } })],
    ['impact figure', COUNTED],
  ])('with a filter on the %s, an empty list names the filters and offers to clear them, and no idle poll adds a run', async (_what, hash) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    runsAnswer = () => json({ data: [], nextCursor: null });
    open(hash);
    expect(await screen.findByTestId('runs-list-empty')).toHaveTextContent('No runs match these filters.');
    const reads = runsUrls().length;
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(runsUrls()).toHaveLength(reads);
    fireEvent.click(within(screen.getByTestId('runs-list-empty')).getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(lastParams()).toEqual({ limit: '25' }));
    expect(window.location.hash).toBe('');
  });

  it('drops the late answer of the former filter', async () => {
    let late: (r: Response) => void = () => {};
    runsAnswer = (url) => (url.includes('triggerKind=alert')
      ? new Promise<Response>((resolve) => { late = resolve; })
      : json({ data: [run('new')], nextCursor: null }));
    open(link({ field: 'triggerKind', operator: 'equals', value: 'alert' }));
    await waitFor(() => expect(runsUrls()).toHaveLength(1));
    go(link({ field: 'triggerKind', operator: 'equals', value: 'ticket' }));
    await screen.findByTestId('runs-list-row-new');
    await act(async () => late(json({ data: [run('old')], nextCursor: 'CUR' })));
    expect(screen.queryByTestId('runs-list-row-old')).toBeNull();
    expect(screen.queryByTestId('runs-list-load-more')).toBeNull();
  });

  it.each([
    ['a device that is no id', 'device=WS-01'],
    ['an agent that is no id', 'agent=x'],
    ['an agent that is no id beside another filter', 'agent=x&status=failed'],
    ['an organization that is no id', 'org=x'],
    ['an agent compared in a way the list cannot', link({ field: 'agentId', operator: 'contains', value: 'Triage' })],
    ['a range that ends past the last year', link({ field: 'queuedAt', operator: 'between', value: { from: '2026-12-01', to: '9999-12-31' } })],
    ['a trigger nobody knows', link({ field: 'triggerKind', operator: 'equals', value: 'moon' })],
    ['two conditions on one field', link({ field: 'verdict', operator: 'equals', value: 'partial' }, { field: 'verdict', operator: 'equals', value: 'none' })],
    ['a counter nobody knows', 'counted=everything&from=2026-12-01&to=2026-12-30'],
    ['a counter without its days', 'counted=ticketsTriaged'],
    ['more days than can be asked for', 'counted=ticketsTriaged&from=2026-01-01&to=2026-12-30'],
    ['a day that does not exist', 'counted=ticketsTriaged&from=2026-02-31&to=2026-03-30'],
  ])('reads nothing for %s in the address, says so, and lists all runs once it is cleared', async (_what, hash) => {
    open(hash);
    await screen.findByTestId('runs-list-filter-unreadable');
    // Also once the agents are known.
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    const state = screen.getByTestId('runs-list-filter-unreadable');
    expect(runsUrls()).toEqual([]);
    expect(screen.queryByTestId('runs-list-empty')).toBeNull();
    fireEvent.click(within(state).getByRole('button'));
    await screen.findByTestId('runs-list-row-r1');
    expect(runsUrls()).toEqual(['/ai/agents/runs?limit=25']);
    expect(window.location.hash).toBe('');
  });
});

describe('an organization of the address that is no id, with one selected in the header', () => {
  it('is shown as the filter that cannot be applied, and taking it away lists the runs', async () => {
    open('status=failed&org=x');
    await screen.findByTestId('runs-list-filter-unreadable');
    // Not as a link to another organization: no runs are shown.
    expect(screen.queryByTestId('runs-list-link-org')).toBeNull();
    expect(runsUrls()).toEqual([]);
    fireEvent.click(screen.getByTestId('runs-filter-chip-orgId-remove'));
    await screen.findByTestId('runs-list-row-r1');
    expect(runsUrls()).toEqual(['/ai/agents/runs?limit=25&status=failed']);
    expect(inAddress()).toEqual({ status: 'failed' });
  });
});

describe('a range of days over a change of the clocks', () => {
  const zone = process.env.TZ;
  beforeEach(() => { process.env.TZ = 'America/Denver'; });
  afterEach(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });

  it.each([
    ['to summer time', '2026-03-07', '2026-03-08', '2026-03-07T07:00:00.000Z', '2026-03-09T06:00:00.000Z'],
    ['back to winter time', '2026-10-31', '2026-11-01', '2026-10-31T06:00:00.000Z', '2026-11-02T07:00:00.000Z'],
  ])('asks from local midnight to local midnight: %s', async (_what, from, to, queuedFrom, queuedTo) => {
    open();
    await screen.findByTestId('runs-list-row-r1');
    fireEvent.click(screen.getByTestId('runs-filter-add'));
    fireEvent.click(screen.getByTestId('runs-filter-field-queuedAt'));
    if (!screen.queryByTestId('runs-filter-chip-queuedAt-editor')) fireEvent.click(chip('queuedAt')!);
    const editor = within(screen.getByTestId('runs-filter-chip-queuedAt-editor'));
    fireEvent.change(editor.getAllByRole('combobox')[0]!, { target: { value: 'between' } });
    fireEvent.change(editor.getByTestId('value-range-from'), { target: { value: from } });
    fireEvent.change(editor.getByTestId('value-range-to'), { target: { value: to } });
    fireEvent.click(screen.getByTestId('runs-filter-chip-queuedAt-apply'));
    await waitFor(() => expect(lastParams()).toEqual({ limit: '25', queuedFrom, queuedTo }));
  });
});

describe('Back, and a Stop under way', () => {
  it('Back to the former filter stays on the page, and shows its runs', async () => {
    // As in the browser: this script runs ahead of the router.
    // eslint-disable-next-line no-new-func -- our own committed file
    new Function(readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8'))();
    const router = vi.fn();
    window.history.replaceState({ index: 0 }, '', '/');
    window.history.pushState({ index: 1 }, '', '/ai-agents/runs#status=failed');
    window.addEventListener('popstate', router);
    try {
      render(<RunsListPage />);
      await waitFor(() => expect(lastParams()).toMatchObject({ status: 'failed' }));
      window.history.pushState({ index: 2 }, '', '/ai-agents/runs#status=completed');
      fireEvent(window, new Event('hashchange'));
      await waitFor(() => expect(lastParams()).toMatchObject({ status: 'completed' }));
      act(() => window.history.back());
      await waitFor(() => expect(lastParams()).toMatchObject({ status: 'failed' }));
      expect(router).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('popstate', router);
    }
  });

  it.each([
    ['cannot be asked for', 'device=WS-01'],
    ['is another one', 'status=failed'],
  ])('a Stop that ends after the filter changed brings no run of the former one back: the new filter %s', async (_what, next) => {
    let stopped: (r: Response) => void = () => {};
    let later: (r: Response) => void = () => {};
    runsAnswer = (url) => (url.includes('status=failed')
      ? new Promise<Response>((resolve) => { later = resolve; })
      : json({ data: [run('former', { status: 'running' })], nextCursor: null }));
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => (String(url).endsWith('/cancel')
      ? new Promise<Response>((resolve) => { stopped = resolve; })
      : base(url, init)));
    open('status=running');
    fireEvent.click(await screen.findByTestId('runs-list-row-stop-former'));
    fireEvent.click(await screen.findByTestId('run-stop-confirm'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(true));
    go(next);
    await waitFor(() => expect(screen.queryByTestId('runs-list-row-former')).toBeNull());
    await act(async () => { stopped(json({ data: { status: 'cancelled' } })); await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    expect(screen.queryByTestId('runs-list-row-former')).toBeNull();
    if (next !== 'status=failed') return;
    await act(async () => later(json({ data: [run('failed-one', { status: 'failed' })], nextCursor: null })));
    expect(await screen.findByTestId('runs-list-row-failed-one')).toBeInTheDocument();
    expect(screen.queryByTestId('runs-list-loading')).toBeNull();
  });
});

describe('the runs an impact figure counted', () => {
  it('are asked for as the figure counts them, and named in words', async () => {
    open(COUNTED);
    await screen.findByTestId('runs-list-row-r1');
    expect(runsUrls()).toEqual(['/ai/agents/runs?limit=25&counted=ticketsTriaged&fromDay=2026-12-01&toDay=2026-12-30']);
    expect(screen.getByTestId('runs-list-counted')).toHaveTextContent('Runs that triaged a ticket, Dec 1 to Dec 30, 2026');
  });

  it.each([
    ['narrativesDelivered', 'Runs that delivered a weekly report'],
    ['fleetDesignsDelivered', 'Runs that delivered a fleet design'],
  ])('%s is named too', async (counter, words) => {
    open(`counted=${counter}&from=2026-12-01&to=2026-12-30`);
    expect(await screen.findByTestId('runs-list-counted')).toHaveTextContent(words);
  });

  it('can be let go, and keep the other filters', async () => {
    open(`${COUNTED}&status=completed`);
    const shown = await screen.findByTestId('runs-list-counted');
    fireEvent.click(within(shown).getByRole('button'));
    await waitFor(() => expect(lastParams()).toEqual({ limit: '25', status: 'completed' }));
    expect(screen.queryByTestId('runs-list-counted')).toBeNull();
    expect(window.location.hash).not.toMatch(/counted|from=|to=/);
    expect(inAddress()).toEqual({ status: 'completed' });
  });

  it('stay when another filter is added, and both are asked for', async () => {
    open(COUNTED);
    await screen.findByTestId('runs-list-row-r1');
    addFilter('verdict', 'partial');
    await waitFor(() => expect(lastParams()).toEqual({ limit: '25', verdict: 'partial', counted: 'ticketsTriaged', fromDay: '2026-12-01', toDay: '2026-12-30' }));
    expect(screen.getByTestId('runs-list-counted')).toBeInTheDocument();
  });

  it('go with all filters on Clear filters', async () => {
    open(`${COUNTED}&status=completed`);
    await screen.findByTestId('runs-list-row-r1');
    fireEvent.click(screen.getByTestId('runs-list-clear-filters'));
    await waitFor(() => expect(lastParams()).toEqual({ limit: '25' }));
    expect(window.location.hash).toBe('');
  });

  it('stay through the switch to the organization of the link', async () => {
    open(`${COUNTED}&org=0a000000-0000-4000-8000-000000000002`);
    expect(await screen.findByTestId('runs-list-link-org')).toHaveTextContent('Zenith Dental');
    // The filters beside it can be changed without losing the organization of the link.
    addFilter('status', 'completed');
    await waitFor(() => expect(lastParams()).toMatchObject({ status: 'completed' }));
    expect(lastParams()).not.toHaveProperty('orgId');
    expect(screen.getByTestId('runs-list-link-org')).toBeInTheDocument();
    mockCurrentOrgId = '0a000000-0000-4000-8000-000000000002';
    const kept = new URLSearchParams(orgSwitchKeptHash()!);
    expect(kept.get('counted')).toBe('ticketsTriaged');
    expect(kept.has('org')).toBe(false);
  });
});
