import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// What stays ticked after Approve, Deny or Clear: only what was done is
// unticked, whatever was ticked while the answer was on its way.

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toast }));
vi.mock('./DeviceDrawer', () => ({ default: () => null }));

import SoftwareInventory from './SoftwareInventory';
import { resetTitleRemovalSummaryForTests } from './removal/TitleRemovalStatus';
import { titleRowId } from './titles/types';
import { LIST_READ_LIMIT_MS } from '../shared/list/useListData';

const ORG = '11111111-2222-4333-8444-555566667777';
const OTHER_ORG = '22222222-2222-4333-8444-555566667777';
const NAMES = ['Zoom', 'Slack', 'Teams', 'Webex'];
const json = (body: unknown, status = 200) =>
  ({ ok: status < 300, status, json: async () => body }) as unknown as Response;
type Outcome = 'succeeded' | 'unchanged' | 'skipped' | 'failed';

let status: Record<string, string>;
let outcomes: Record<string, Outcome>;
let codes: Record<string, string>;
let hold: Promise<void> | null;
let holdList: Promise<void> | null;
let total: number;
let writable: boolean;
let listFails: boolean;
/** No answer, and an error once the signal says so, as the network does. */
let listSilent: boolean;
const keyOf = (name: string) => ({ name, vendor: 'Vendor' });
const lists = () => fetchMock.mock.calls.filter(([url]) => /^\/software-inventory(\?|$)/.test(url)).length;

beforeEach(() => {
  resetTitleRemovalSummaryForTests();
  useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
  window.localStorage.clear();
  useOrgStore.setState({
    currentOrgId: ORG, allOrgs: false, organizations: [{ id: ORG, name: 'Org One' }] as never, organizationsLoaded: true, error: null,
  });
  window.history.replaceState(null, '', '/software-inventory#inventory');
  status = {};
  outcomes = {};
  codes = {};
  toast.mockReset();
  hold = holdList = null;
  total = NAMES.length;
  writable = true;
  listFails = listSilent = false;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: { body?: string; signal?: AbortSignal }) => {
    if (url === '/software-inventory/bulk') {
      const { titles, action } = JSON.parse(init!.body!);
      if (hold) await hold;
      const results = titles.map((id: { name: string }) => ({ id, outcome: outcomes[id.name] ?? 'succeeded', ...(codes[id.name] ? { code: codes[id.name] } : {}) }));
      for (const r of results) if (r.outcome === 'succeeded') status[r.id.name] = action === 'approve' ? 'allowed' : 'blocked';
      const count = (o: Outcome) => results.filter((r: { outcome: Outcome }) => r.outcome === o).length;
      return json({
        batchId: 'b', total: titles.length, succeeded: count('succeeded'), unchanged: count('unchanged'),
        skipped: count('skipped'), failed: count('failed'), skippedReasons: Object.fromEntries(Object.values(codes).map((code) => [code, Object.values(codes).filter((c) => c === code).length])), results,
      });
    }
    if (url === '/software-inventory/query/targets') {
      return json({
        eligibleIds: NAMES.map(keyOf), eligibleCount: NAMES.length, maxTargets: 1000, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [],
      });
    }
    if (url === '/software-inventory/removals/summary') return json({ data: {}, keepRemovingAllowed: writable });
    if (url.startsWith('/software-inventory')) {
      const rows = NAMES.map((name) => ({
        ...keyOf(name), deviceCount: 2, versions: [], firstSeen: null, lastSeen: null, policyStatus: status[name] ?? 'no_policy', allowedRequired: false,
      }));
      if (listSilent) return new Promise((_resolve, reject) => { init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)); });
      if (listFails) return json({ error: 'down' }, 500);
      const wait = holdList;
      if (wait) await wait;
      return json({ data: rows, pagination: { total } });
    }
    return json({});
  });
});

const box = async (name: string) => {
  const table = await screen.findByTestId('software-titles-table');
  return within(table).findByTestId(`software-titles-table-select-${titleRowId(keyOf(name))}`) as Promise<HTMLInputElement>;
};
const tick = async (...names: string[]) => { for (const name of names) fireEvent.click(await box(name)); };
const ticked = async () => {
  const all = await Promise.all(NAMES.map(async (name) => ((await box(name)).checked ? name : null)));
  return all.filter(Boolean);
};
const press = async (action: string) => fireEvent.click(await screen.findByTestId(`software-titles-bulk-action-${action}`));
const approveTicked = async () => {
  await press('approve');
  fireEvent.click(await screen.findByTestId('software-titles-ticked-confirm-submit'));
};
const statusShown = (name: string, text: string) =>
  waitFor(async () => expect((await box(name)).closest('tr')).toHaveTextContent(text));

describe('ticks after a change', () => {
  it('keeps the ticks made while the first answer was on its way', async () => {
    let answer!: () => void;
    hold = new Promise((resolve) => { answer = resolve; });
    render(<SoftwareInventory />);
    await tick('Zoom', 'Slack');
    await approveTicked();
    await tick('Teams', 'Webex');
    await act(async () => { answer(); });
    await statusShown('Zoom', 'Allowed');
    expect(await ticked()).toEqual(['Teams', 'Webex']);
  });

  it('keeps what was refused ticked', async () => {
    outcomes = { Slack: 'failed', Teams: 'skipped', Webex: 'unchanged' };
    render(<SoftwareInventory />);
    await tick(...NAMES);
    await approveTicked();
    await statusShown('Zoom', 'Allowed');
    expect(await ticked()).toEqual(['Slack', 'Teams']);
  });

  it('names what was refused; a title that is gone loses its tick, and the message says how many stay', async () => {
    outcomes = { Slack: 'failed', Teams: 'skipped' };
    codes = { Teams: 'NOT_FOUND' };
    render(<SoftwareInventory />);
    await tick(...NAMES);
    await approveTicked();
    await statusShown('Zoom', 'Allowed');
    expect(await ticked()).toEqual(['Slack']);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.lastCall![0].detail).toMatch(/1 skipped: .+ \(Teams\) · 1 could not be changed \(Slack\) · 1 of the 2 not done is still selected/);
  });

  it('unticks everything once all matching titles were changed', async () => {
    total = 120;
    render(<SoftwareInventory />);
    await box('Zoom');
    fireEvent.click(screen.getByTestId('software-titles-table-select-page'));
    fireEvent.click(await screen.findByTestId('software-titles-select-all-matching'));
    await waitFor(() => expect(screen.getByTestId('software-titles-bulk-action-approve')).not.toHaveAttribute('aria-disabled', 'true'));
    await press('approve');
    fireEvent.click(await screen.findByTestId('software-titles-bulk-confirm-submit'));
    await statusShown('Zoom', 'Allowed');
    await waitFor(async () => expect(await ticked()).toEqual([]));
  });

  it('shows the new status also when the list was being read during the change', async () => {
    render(<SoftwareInventory />);
    await tick('Zoom', 'Slack');
    let release!: () => void;
    const before = lists();
    holdList = new Promise((resolve) => { release = resolve; });
    fireEvent.click(within(screen.getByRole('columnheader', { name: /vendor/i })).getByRole('button'));
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
    await approveTicked();
    await waitFor(() => expect(status.Zoom).toBe('allowed'));
    const held = lists();
    holdList = null;
    await act(async () => { release(); });
    await statusShown('Zoom', 'Allowed');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    // Besides the read that was under way, one for the change.
    expect(lists()).toBe(held + 1);
  });

  it('leaves the ticks of another organization alone when the answer comes after the switch', async () => {
    let answer!: () => void;
    hold = new Promise((resolve) => { answer = resolve; });
    render(<SoftwareInventory />);
    await tick('Zoom', 'Slack');
    await approveTicked();
    act(() => {
      useOrgStore.setState({ currentOrgId: OTHER_ORG, organizations: [{ id: ORG, name: 'Org One' }, { id: OTHER_ORG, name: 'Org Two' }] as never });
    });
    await waitFor(async () => expect(await ticked()).toEqual([]));
    await tick('Zoom', 'Webex');
    await act(async () => { answer(); });
    await waitFor(() => expect(status.Zoom).toBe('allowed'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(await ticked()).toEqual(['Zoom', 'Webex']);
  });

  it('says so when the rows cannot be read after the change, instead of showing the old status', async () => {
    render(<SoftwareInventory />);
    await tick('Zoom', 'Slack');
    listFails = true;
    await approveTicked();
    expect(await screen.findByTestId('software-titles-state-error')).toBeInTheDocument();
  });

  it('does not keep the old status either when the read after the change gets no answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<SoftwareInventory />);
      await tick('Zoom', 'Slack');
      const before = lists();
      listSilent = true;
      await approveTicked();
      await waitFor(() => expect(lists()).toBe(before + 1));
      listSilent = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(LIST_READ_LIMIT_MS); });
      await statusShown('Zoom', 'Allowed');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a person who is limited to some sites', () => {
  it('is not offered Approve, Deny and Clear Status, and reads why', async () => {
    writable = false;
    status = { Zoom: 'allowed' };
    render(<SoftwareInventory />);
    expect(await screen.findByTestId('software-titles-site-limited')).toHaveTextContent('limited to some of its sites');
    const table = screen.getByTestId('software-titles-table');
    expect(within(table).getByText('Zoom')).toBeInTheDocument();
    // The right to write devices offers nothing else on a title.
    expect(within(table).queryByTestId(`software-titles-menu-${titleRowId(keyOf('Zoom'))}`)).toBeNull();
    expect(within(table).queryAllByRole('checkbox')).toEqual([]);
  });

  it('says nothing of that to a person who may change them', async () => {
    render(<SoftwareInventory />);
    await box('Zoom');
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/software-inventory/removals/summary')).toBe(true));
    expect(screen.queryByTestId('software-titles-site-limited')).toBeNull();
  });
});
