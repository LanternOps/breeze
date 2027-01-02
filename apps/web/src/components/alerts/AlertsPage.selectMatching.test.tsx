import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { fetchWithAuth } from '../../stores/auth';

const showToast = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
const everyOrg = vi.hoisted(() => ({ on: false }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      orgScope: 'current', currentOrgId: everyOrg.on ? null : 'org-1', allOrgs: everyOrg.on, error: null,
      organizationsLoaded: true, organizations: [], serviceManagementMode: 'off',
    }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const idOf = (n: number) => `5d4c3b2a-1111-4222-8333-${String(n).padStart(12, '0')}`;
const make = (n: number, over: Record<string, unknown> = {}) => ({
  id: idOf(n), title: `Alert ${n}`, message: 'm', severity: 'critical', status: 'active',
  deviceId: 'd1', deviceName: 'SRV-01', triggeredAt: '2026-08-24T16:00:00Z', ...over,
});

let all: ReturnType<typeof make>[];
/** Answers the read of the whole filtered set (100 a page); the list itself reads 10. */
let onMatching: ((rows: unknown) => Response | Promise<Response>) | null;
/** The read just before a bulk action is sent: its window is the time of the chosen alerts. */
let onCheck: (params: URLSearchParams) => Response | Promise<Response>;
let onPost: (body: { action: string; alertIds: string[] }) => Response;
const bodies = () => fetchMock.mock.calls
  .filter(([, init]) => init?.method === 'POST')
  .map(([, init]) => JSON.parse(String(init!.body)) as { action: string; alertIds: string[] });
const matchingReads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => /^\/alerts\?.*limit=100/.test(url));

beforeEach(() => {
  vi.clearAllMocks();
  everyOrg.on = false;
  window.location.hash = '#size=10';
  all = Array.from({ length: 34 }, (_, i) => make(i + 1));
  onMatching = null;
  onCheck = () => json({ data: all, pagination: { total: all.length } });
  onPost = ({ alertIds }) => json({ updated: alertIds.length, skipped: 0, failed: 0 });
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') return onPost(JSON.parse(String(init.body)));
    if (url.startsWith('/alerts?')) {
      const params = new URLSearchParams(url.split('?')[1]);
      if (params.has('endDate')) return onCheck(params);
      const limit = Number(params.get('limit'));
      const start = (Number(params.get('page')) - 1) * limit;
      const body = { data: all.slice(start, start + limit), pagination: { total: all.length } };
      return limit === 100 && onMatching ? onMatching(body) : json(body);
    }
    if (url.startsWith('/devices/options?')) return json({ data: [], page: { total: 1 } });
    if (url.startsWith('/alerts/summary')) return json({ total: all.length, openBySeverity: {} });
    return json({ data: [] });
  });
});

const box = (n: number) => screen.getByRole('checkbox', { name: `Select Alert ${n}` });
const tickPage = async () => {
  await screen.findByTestId(`alert-row-${idOf(1)}`);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select all alerts' }));
};
const offer = () => screen.queryByTestId('alert-select-matching');
const selectAll = async () => {
  await tickPage();
  fireEvent.click(screen.getByTestId('alert-select-matching'));
  await screen.findByText(`${Math.min(all.length, 100)} selected`);
};
const bulk = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Bulk Actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name }));
};

describe('AlertsPage: select all of the filtered set', () => {
  it('offers the rest of the filter once the page is ticked, and only then', async () => {
    render(<AlertsPage />);
    await screen.findByTestId(`alert-row-${idOf(1)}`);
    fireEvent.click(box(1));
    expect(offer()).toBeNull();
    await tickPage();
    expect(screen.getByText('10 selected')).toBeInTheDocument();
    expect(offer()).toHaveTextContent('Select all 34 matching');
  });

  it('asks with the whole number, says how many are not on the page, and sends every one', async () => {
    render(<AlertsPage />);
    await selectAll();
    bulk('Resolve');
    const dialog = await screen.findByRole('dialog', { name: 'Resolve 34 alerts?' });
    expect(dialog).toHaveTextContent('24 of them are not on this page.');
    expect(bodies()).toEqual([]);
    fireEvent.click(within(dialog).getByTestId('bulk-confirm'));
    await waitFor(() => expect(bodies()).toEqual([{ action: 'resolve', alertIds: all.map((a) => a.id) }]));
    await waitFor(() => expect(screen.queryByText(/ selected$/)).toBeNull());
  });

  it('reads the set with the filter of the list', async () => {
    window.location.hash = '#size=10&q=disk';
    render(<AlertsPage />);
    await selectAll();
    expect(matchingReads()).toHaveLength(1);
    expect(matchingReads()[0]).toContain('search=disk');
    expect(matchingReads()[0]).toContain('page=1');
  });

  it('a row unticked afterwards is left out', async () => {
    render(<AlertsPage />);
    await selectAll();
    fireEvent.click(box(3));
    expect(screen.getByText('33 selected')).toBeInTheDocument();
    bulk('Dismiss permanently');
    fireEvent.click(await screen.findByTestId('bulk-confirm'));
    await waitFor(() => expect(bodies()[0]?.alertIds).toEqual(all.map((a) => a.id).filter((id) => id !== idOf(3))));
  });

  it('with more than one action takes, offers the newest 100 and never sends more', async () => {
    all = Array.from({ length: 140 }, (_, i) => make(i + 1));
    render(<AlertsPage />);
    await tickPage();
    expect(offer()).toHaveTextContent('Select the newest 100 of 140 matching');
    fireEvent.click(offer()!);
    await screen.findByText('100 selected');
    bulk('Acknowledge');
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Acknowledge 100 alerts?' })).getByTestId('bulk-confirm'));
    await waitFor(() => expect(bodies()[0]?.alertIds).toEqual(all.slice(0, 100).map((a) => a.id)));
  });

  it('a failed read says so and leaves the page ticked', async () => {
    onMatching = () => json({ error: 'x' }, 500);
    render(<AlertsPage />);
    await tickPage();
    fireEvent.click(offer()!);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: "Couldn't select the other alerts. Only this page is selected." }));
    expect(screen.getByText('10 selected')).toBeInTheDocument();
    expect(offer()).toBeEnabled();
  });

  it('an answer that comes after the selection was changed selects nothing', async () => {
    let answer!: () => void;
    onMatching = (body) => new Promise<Response>((r) => { answer = () => r(json(body)); });
    render(<AlertsPage />);
    await tickPage();
    fireEvent.click(offer()!);
    await waitFor(() => expect(matchingReads()).toHaveLength(1));
    fireEvent.click(box(2));
    answer();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('9 selected')).toBeInTheDocument();
  });

  it('another page drops the selection', async () => {
    render(<AlertsPage />);
    await selectAll();
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    await screen.findByTestId(`alert-row-${idOf(11)}`);
    expect(screen.queryByText(/ selected$/)).toBeNull();
    expect(box(11)).not.toBeChecked();
  });

  it('an answer that comes after the next page was asked for selects nothing', async () => {
    let answer!: () => void;
    let page2!: () => void;
    onMatching = (body) => new Promise<Response>((r) => { answer = () => r(json(body)); });
    render(<AlertsPage />);
    await tickPage();
    fireEvent.click(offer()!);
    await waitFor(() => expect(matchingReads()).toHaveLength(1));
    const usual = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => (/^\/alerts\?.*page=2/.test(String(input))
      ? new Promise<Response>((r) => { page2 = () => void Promise.resolve(usual(input, init)).then(r); })
      : usual(input, init)));
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    await waitFor(() => expect(page2).toBeTypeOf('function'));
    answer();
    await new Promise((r) => setTimeout(r, 20));
    page2();
    await screen.findByTestId(`alert-row-${idOf(11)}`);
    expect(screen.queryByText(/ selected$/)).toBeNull();
    expect(box(11)).not.toBeChecked();
  });

  it('from a page that is not among the newest 100, ticking a row starts a selection of that page', async () => {
    window.location.hash = '#size=10&page=12';
    all = Array.from({ length: 140 }, (_, i) => make(i + 1));
    render(<AlertsPage />);
    await screen.findByTestId(`alert-row-${idOf(111)}`);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all alerts' }));
    fireEvent.click(offer()!);
    await screen.findByText('100 selected');
    expect(box(111)).not.toBeChecked();

    fireEvent.click(box(111));
    expect(await screen.findByText('1 selected')).toBeInTheDocument();
    bulk('Resolve');
    // The question is about that one alert.
    expect(await screen.findByRole('dialog', { name: 'Resolve this alert?' })).toHaveTextContent('Alert 111');
  });

  it('ticking the page again after one row was left out keeps the alerts of the other pages', async () => {
    render(<AlertsPage />);
    await selectAll();
    fireEvent.click(box(3));
    expect(screen.getByText('33 selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all alerts' }));
    expect(screen.getByText('34 selected')).toBeInTheDocument();
  });

  it('a refused action keeps the selection for another try', async () => {
    onPost = () => json({ error: 'no' }, 500);
    render(<AlertsPage />);
    await selectAll();
    bulk('Resolve');
    fireEvent.click(await screen.findByTestId('bulk-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(await screen.findByText('34 selected')).toBeInTheDocument();
  });

  describe('an alert that somebody else changed after it was chosen', () => {
    const dismissAll = async () => {
      render(<AlertsPage />);
      await selectAll();
      bulk('Dismiss permanently');
      fireEvent.click(await screen.findByTestId('bulk-confirm'));
    };

    it('on another page: is not dismissed, and the answer says how many were left out', async () => {
      // 30 was resolved, 31 left the filter.
      onCheck = () => {
        const now = all.filter((a) => a.id !== idOf(31)).map((a) => (a.id === idOf(30) ? { ...a, status: 'resolved' } : a));
        return json({ data: now, pagination: { total: now.length } });
      };
      await dismissAll();
      await waitFor(() => expect(bodies()).toHaveLength(1));
      expect(bodies()[0]!.alertIds).toEqual(all.map((a) => a.id).filter((id) => ![idOf(30), idOf(31)].includes(id)));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        message: '32 alerts dismissed', detail: '2 left out: changed by someone else (Alert 30, Alert 31)',
      })));
    });

    it('nothing is sent when none is as it was', async () => {
      onCheck = () => json({ data: all.map((a) => ({ ...a, status: 'resolved' })), pagination: { total: 34 } });
      await dismissAll();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith({
        type: 'warning', message: 'Nothing was sent: these alerts were changed by someone else in the meantime.',
        detail: 'Alert 1, Alert 2, Alert 3 and 31 more · 10 of the 34 not done are still selected.',
      }));
      expect(bodies()).toEqual([]);
      // Those of the page, which now shows what became of them.
      expect(await screen.findByText('10 selected')).toBeInTheDocument();
    });

    it('on this page: it was not sent, so its tick stays', async () => {
      onCheck = () => json({ data: all.map((a) => (a.id === idOf(2) ? { ...a, status: 'acknowledged' } : a)), pagination: { total: 34 } });
      await dismissAll();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        message: '33 alerts dismissed', detail: '1 left out: changed by someone else (Alert 2) · The one not done is still selected.',
      })));
      expect(await screen.findByText('1 selected')).toBeInTheDocument();
      expect(box(2)).toBeChecked();
    });

    it('nothing is sent when that cannot be read, and the selection stays', async () => {
      onCheck = () => json({ error: 'x' }, 500);
      await dismissAll();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: "Nothing was sent: Breeze couldn't check whether the alerts have changed. Try again." }));
      expect(bodies()).toEqual([]);
      expect(screen.getByText('34 selected')).toBeInTheDocument();
    });

    it('reads only the time of the chosen alerts, with the filter of the list', async () => {
      window.location.hash = '#size=10&severity=critical';
      all = all.map((a, i) => ({ ...a, triggeredAt: new Date(Date.UTC(2026, 7, 24, 16) - i * 60_000).toISOString() }));
      let asked!: URLSearchParams;
      onCheck = (params) => { asked = params; return json({ data: all, pagination: { total: 34 } }); };
      await dismissAll();
      await waitFor(() => expect(bodies()).toHaveLength(1));
      expect(asked.get('severity')).toBe('critical');
      expect(asked.get('startDate')).toBe(all[33]!.triggeredAt);
      // The database keeps finer time than the answer gives.
      expect(asked.get('endDate')).toBe(new Date(Date.parse(all[0]!.triggeredAt) + 1).toISOString());
    });
  });

  it('after a partial failure exactly the failed alerts stay chosen, on every page, for a second try', async () => {
    const failed = [idOf(4), idOf(20), idOf(33)];
    onPost = () => json({ updated: 31, skipped: 0, failed: 3, failedIds: failed });
    render(<AlertsPage />);
    await selectAll();
    bulk('Suppress');
    fireEvent.click(await screen.findByTestId('suppress-confirm'));
    expect(await screen.findByText('3 selected')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Bulk Actions' })).toBeEnabled());
    expect(box(4)).toBeChecked();
    expect(box(5)).not.toBeChecked();
    // One more of the page joins them.
    fireEvent.click(box(5));
    expect(screen.getByText('4 selected')).toBeInTheDocument();
    bulk('Suppress');
    expect(await screen.findByTestId('bulk-other-pages')).toHaveTextContent('2 of them are not on this page.');
    fireEvent.click(screen.getByTestId('suppress-confirm'));
    await waitFor(() => expect(bodies()).toHaveLength(2));
    expect([...bodies()[1]!.alertIds].sort()).toEqual([...failed, idOf(5)].sort());
  });

  it('names what was refused, with the customer when all are in view, and says what is still selected', async () => {
    everyOrg.on = true;
    all = all.map((a) => ({ ...a, orgId: 'o', orgName: 'Customer A' }));
    onPost = () => json({ updated: 31, skipped: 1, failed: 2, skippedIds: [idOf(6)], failedIds: [idOf(4), idOf(20)] });
    render(<AlertsPage />);
    await selectAll();
    bulk('Resolve');
    fireEvent.click(await screen.findByTestId('bulk-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledExactlyOnceWith({
      type: 'warning', message: '31 alerts resolved',
      detail: '1 skipped (Alert 6 (Customer A)) · 2 failed (Alert 4 (Customer A), Alert 20 (Customer A)) · 2 of the 3 not done are still selected.',
    }));
    expect(await screen.findByText('2 selected')).toBeInTheDocument();
  });

  it('no bulk action can start while the other alerts are being read', async () => {
    let answer!: () => void;
    onMatching = (body) => new Promise<Response>((r) => { answer = () => r(json(body)); });
    render(<AlertsPage />);
    await tickPage();
    fireEvent.click(offer()!);
    await waitFor(() => expect(matchingReads()).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Bulk Actions' })).toBeDisabled();
    answer();
    await screen.findByText('34 selected');
    expect(screen.getByRole('button', { name: 'Bulk Actions' })).toBeEnabled();
  });
});
