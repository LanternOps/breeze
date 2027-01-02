import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { StorageRunwayResponse } from '@breeze/shared';

import { expectReady, expectWaiting, held } from '@/testUtils/waitingButton';
import { orgScopeChanged } from '../../lib/orgScopeStamp';
import StorageRunway from './StorageRunway';
// The real serialised `GET /analytics/storage-runway` body, written by the API
// integration test from a Postgres read. Never edit it by hand.
import fixtureJson from './__fixtures__/storageRunwayResponse.json';

const fixture = fixtureJson as StorageRunwayResponse;
const [VOL_1, VOL_2, VOL_3] = fixture.data;

const fetchWithAuth = vi.fn();
const session = vi.hoisted(() => ({ scope: 'partner', permissions: [{ resource: '*', action: '*' }] }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) =>
    select({ user: { permissions: session.permissions }, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: session.scope }))}.x` } }),
}));

const scrollWithinNearest = vi.hoisted(() => vi.fn<(el: HTMLElement) => boolean>());
vi.mock('../../lib/scrollWithin', () => ({ scrollWithinNearest }));

const okJson = (payload: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(payload) }) as Response;
const failed = (status: number) => ({ ok: false, status, json: () => Promise.resolve({ error: 'x' }) }) as Response;

function deferred(): { promise: Promise<Response>; resolve: (r: Response) => void } {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const url = (withinDays: string, page = 1) => `/analytics/storage-runway?withinDays=${withinDays}&page=${page}&limit=25`;
const requestedUrls = () => fetchWithAuth.mock.calls.map((call) => call[0]);
const rows = () => screen.getAllByTestId('storage-runway-row');
const rowFor = (volumeId: string) => {
  const row = rows().find((r) => r.getAttribute('data-volume-id') === volumeId);
  if (!row) throw new Error(`no row for ${volumeId}`);
  return row;
};

async function renderWith(payload: unknown, refreshToken = 0) {
  fetchWithAuth.mockResolvedValue(okJson(payload));
  const view = render(<StorageRunway refreshToken={refreshToken} />);
  await waitFor(() => expect(screen.queryByTestId('storage-runway-loading')).not.toBeInTheDocument());
  return view;
}

describe('StorageRunway', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    fetchWithAuth.mockReset();
    Object.assign(session, { scope: 'partner', permissions: [{ resource: '*', action: '*' }] });
    window.history.replaceState(null, '', '/analytics');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('requests 90 days on mount and again for each window', async () => {
    await renderWith(fixture);
    expect(screen.getByTestId('analytics-storage-runway')).toHaveTextContent('Storage runway');
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth.mock.calls[0][0]).toBe(url('90'));
    expect(screen.getByTestId('storage-runway-window-90')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('storage-runway-window-30')).toHaveAttribute('aria-pressed', 'false');

    const user = userEvent.setup();
    await user.click(screen.getByTestId('storage-runway-window-30'));
    await waitFor(() => expect(requestedUrls()).toContain(url('30')));
    expect(screen.getByTestId('storage-runway-window-30')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('storage-runway-window-90')).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getByTestId('storage-runway-window-180'));
    await waitFor(() => expect(requestedUrls()).toContain(url('180')));
    await user.click(screen.getByTestId('storage-runway-window-all'));
    await waitFor(() => expect(requestedUrls()).toContain(url('all')));
    expect(screen.getByTestId('storage-runway-window-all')).toHaveTextContent('All growing');
    expect(screen.getByTestId('storage-runway-window-all')).toHaveAttribute('aria-pressed', 'true');
  });

  it('accepts the real API response whole', async () => {
    await renderWith(fixture);
    expect(rows().map((r) => r.getAttribute('data-volume-id'))).toEqual(['vol-1', 'vol-2', 'vol-3']);
    expect(screen.queryByTestId('storage-runway-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('storage-runway-empty')).not.toBeInTheDocument();
  });

  it('renders a row per volume, linking to the device Storage card', async () => {
    await renderWith(fixture);
    const row = within(rowFor(VOL_1.volumeId));
    const deviceLink = row.getByRole('link', { name: 'SRV-01' });
    expect(deviceLink).toHaveAttribute('href', '/devices/dev-1#performance/storage');
    expect(rowFor(VOL_1.volumeId)).toHaveTextContent('Org A');
    expect(rowFor(VOL_1.volumeId)).toHaveTextContent('D:');
    expect(rowFor(VOL_1.volumeId)).toHaveTextContent('1.79 TB / 1.8 TB');
    expect(rowFor(VOL_1.volumeId)).toHaveTextContent('+144.6 GB/mo');
    expect(rowFor(VOL_2.volumeId)).toHaveTextContent('229.6 GB / 238 GB');
    expect(rowFor(VOL_3.volumeId)).toHaveTextContent('7.1 TB / 8 TB');
    expect(rowFor(VOL_3.volumeId)).toHaveTextContent('Org B');
    expect(rowFor(VOL_3.volumeId)).toHaveTextContent('/volume1');
  });

  it('leads from the organization and the site of a volume to their pages', async () => {
    await renderWith({ ...fixture, data: [{ ...VOL_1, siteId: 'site-1', siteName: 'Main office' }] });
    const row = within(rowFor(VOL_1.volumeId));
    expect(row.getByRole('link', { name: 'Org A' })).toHaveAttribute('href', `/organizations/${VOL_1.orgId}`);
    expect(row.getByRole('link', { name: 'Main office' })).toHaveAttribute('href', '/sites/site-1');
  });

  it('names them as text to a person who may open neither', async () => {
    session.permissions = [{ resource: 'devices', action: 'read' }];
    await renderWith({ ...fixture, data: [{ ...VOL_1, siteId: 'site-1', siteName: 'Main office' }] });
    const row = within(rowFor(VOL_1.volumeId));
    expect(row.getByText('Org A')).toBeInTheDocument();
    expect(row.getByText('Main office')).toBeInTheDocument();
    expect(row.getAllByRole('link').map((link) => link.textContent)).toEqual(['SRV-01']);
  });

  it('prints terabyte sizes and paces with two decimals', async () => {
    const TiB = 2 ** 40;
    const big = {
      ...VOL_1,
      totalBytes: Math.round(1.819 * TiB),
      freeBytes: 2 ** 30,
      paceBytesPerDay: (1.25 * TiB) / 30.4375,
    };
    await renderWith({ ...fixture, data: [big] });
    const row = rowFor(VOL_1.volumeId);
    expect(row).toHaveTextContent('1.82 TB / 1.82 TB');
    expect(row).toHaveTextContent('+1.25 TB/mo');
  });

  it('marks a row that used estimated history', async () => {
    await renderWith(fixture);
    const marker = within(rowFor(VOL_2.volumeId)).getByTestId('storage-runway-estimated');
    expect(marker).toHaveTextContent('Estimated');
    expect(marker.getAttribute('title')).toMatch(/estimated/i);
    expect(within(rowFor(VOL_1.volumeId)).queryByTestId('storage-runway-estimated')).not.toBeInTheDocument();
    expect(within(rowFor(VOL_3.volumeId)).queryByTestId('storage-runway-estimated')).not.toBeInTheDocument();
  });

  it('projected dates: past, within 90 days, beyond 90 days', async () => {
    await renderWith(fixture);
    const past = rowFor(VOL_1.volumeId);
    expect(past).toHaveTextContent('Dec 1, 2026');
    expect(past).toHaveTextContent('(due now)');
    expect(past).not.toHaveTextContent('(in');

    const soon = rowFor(VOL_2.volumeId);
    expect(soon).toHaveTextContent('Jan 14, 2027 (in 42 days)');
    expect(soon).not.toHaveTextContent('(due now)');

    const later = rowFor(VOL_3.volumeId);
    // Month and year only: no day of the month.
    expect(within(later).getByTestId('storage-runway-projected')).toHaveTextContent(/^Apr 2027$/);
    expect(later).not.toHaveTextContent('(in');
    expect(later).not.toHaveTextContent('(due now)');
  });

  it('says "due now", not "in 0 days", for a volume projected to fill today', async () => {
    await renderWith({ ...fixture, data: [{ ...VOL_2, projectedFullOn: '2026-12-03' }] });
    expect(rowFor(VOL_2.volumeId)).toHaveTextContent('Dec 3, 2026 (due now)');
    expect(rowFor(VOL_2.volumeId)).not.toHaveTextContent('(in');
  });

  it('says "in 1 day" for a volume projected to fill tomorrow', async () => {
    await renderWith({ ...fixture, data: [{ ...VOL_2, projectedFullOn: '2026-12-04' }] });
    expect(rowFor(VOL_2.volumeId)).toHaveTextContent('(in 1 day)');
  });

  it('shows "as of" on a row computed more than a day ago, and nothing on a fresh row', async () => {
    await renderWith(fixture);
    const asOf = within(rowFor(VOL_3.volumeId)).getByTestId('storage-runway-as-of');
    expect(asOf).toHaveTextContent('as of Nov 28, 2026');
    expect(within(rowFor(VOL_1.volumeId)).queryByTestId('storage-runway-as-of')).not.toBeInTheDocument();
    expect(within(rowFor(VOL_2.volumeId)).queryByTestId('storage-runway-as-of')).not.toBeInTheDocument();
  });

  it('shows nothing extra on a row computed yesterday', async () => {
    await renderWith({ ...fixture, data: [{ ...VOL_3, computedFor: '2026-12-02' }] });
    expect(within(rowFor(VOL_3.volumeId)).queryByTestId('storage-runway-as-of')).not.toBeInTheDocument();
  });

  it('counts days in UTC, not in the browser time zone', async () => {
    // 00:30 UTC on Dec 4 is still the afternoon of Dec 3 in Los Angeles: the list goes by the UTC day.
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      vi.setSystemTime(new Date('2026-12-04T00:30:00Z'));
      expect(new Date().getDate()).toBe(3); // the local day really is a day behind
      await renderWith({
        ...fixture,
        data: [
          { ...VOL_1, projectedFullOn: '2026-12-04', computedFor: '2026-12-03' },
          { ...VOL_2, projectedFullOn: '2026-12-05', computedFor: '2026-12-02' },
        ],
      });
      expect(rowFor(VOL_1.volumeId)).toHaveTextContent('Dec 4, 2026 (due now)');
      expect(rowFor(VOL_2.volumeId)).toHaveTextContent('Dec 5, 2026 (in 1 day)');
      expect(within(rowFor(VOL_1.volumeId)).queryByTestId('storage-runway-as-of')).not.toBeInTheDocument();
      expect(within(rowFor(VOL_2.volumeId)).getByTestId('storage-runway-as-of')).toHaveTextContent('as of Dec 2, 2026');
    } finally {
      process.env.TZ = previousTz;
    }
  });

  it('shows the empty state with the gathering count', async () => {
    const view = await renderWith({ ...fixture, data: [], pagination: { ...fixture.pagination, total: 0 }, gatheringCount: 3 });
    const empty = screen.getByTestId('storage-runway-empty');
    expect(empty).toHaveTextContent('No volumes are projected to fill in this window');
    expect(empty).toHaveTextContent('3 volumes still gathering history');
    expect(screen.queryByTestId('storage-runway-error')).not.toBeInTheDocument();
    view.unmount();

    await renderWith({ ...fixture, data: [], pagination: { ...fixture.pagination, total: 0 }, gatheringCount: 1 });
    expect(screen.getByTestId('storage-runway-empty')).toHaveTextContent('1 volume still gathering history');
    expect(screen.getByTestId('storage-runway-empty')).not.toHaveTextContent('1 volumes');
  });

  it('omits the gathering line when no volume is gathering history', async () => {
    await renderWith({ ...fixture, data: [], pagination: { ...fixture.pagination, total: 0 }, gatheringCount: 0 });
    expect(screen.getByTestId('storage-runway-empty')).not.toHaveTextContent('gathering');
  });

  describe('a failed request shows the error, not the empty state', () => {
    async function expectError() {
      await screen.findByTestId('storage-runway-error');
      expect(screen.queryByTestId('storage-runway-empty')).not.toBeInTheDocument();
      expect(screen.queryByTestId('storage-runway-row')).not.toBeInTheDocument();
    }

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('on a 500', async () => {
      fetchWithAuth.mockResolvedValue(failed(500));
      render(<StorageRunway refreshToken={0} />);
      await expectError();
    });

    it('on a 403 as "Access denied", without Retry', async () => {
      fetchWithAuth.mockResolvedValue(failed(403));
      render(<StorageRunway refreshToken={0} />);
      await expectError();
      expect(screen.getByTestId('storage-runway-error')).toHaveTextContent('Access denied');
      expect(within(screen.getByTestId('storage-runway-error')).queryByRole('button')).toBeNull();
    });

    it('on a network error', async () => {
      fetchWithAuth.mockRejectedValue(new TypeError('Failed to fetch'));
      render(<StorageRunway refreshToken={0} />);
      await expectError();
    });

    it('on a body with one malformed row', async () => {
      fetchWithAuth.mockResolvedValue(
        okJson({ ...fixture, data: [VOL_1, { ...VOL_2, totalBytes: String(VOL_2.totalBytes) }, VOL_3] }),
      );
      render(<StorageRunway refreshToken={0} />);
      await expectError();
    });

    it.each([
      ['a row missing computedFor', { ...fixture, data: [{ ...VOL_1, computedFor: undefined }] }],
      ['a day that is not YYYY-MM-DD', { ...fixture, data: [{ ...VOL_1, projectedFullOn: '2026-12-01T00:00:00Z' }] }],
      ['a non-finite pace', { ...fixture, data: [{ ...VOL_1, paceBytesPerDay: null }] }],
      ['a string usesEstimatedHistory', { ...fixture, data: [{ ...VOL_1, usesEstimatedHistory: 'false' }] }],
      ['a missing gatheringCount', { data: fixture.data, pagination: fixture.pagination }],
      ['a missing pagination', { data: [], gatheringCount: 0 }],
      ['an empty body', null],
    ])('on %s', async (_label, payload) => {
      fetchWithAuth.mockResolvedValue(okJson(payload));
      render(<StorageRunway refreshToken={0} />);
      await expectError();
    });

    it('and Retry requests again', async () => {
      fetchWithAuth.mockResolvedValueOnce(failed(500)).mockResolvedValueOnce(okJson(fixture));
      render(<StorageRunway refreshToken={0} />);
      await screen.findByTestId('storage-runway-error');
      await userEvent.setup().click(within(screen.getByTestId('storage-runway-error')).getByRole('button'));
      await waitFor(() => expect(rows()).toHaveLength(3));
      expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    });
  });

  it('pages forward and back', async () => {
    // 60 volumes: the fixture's rows repeated under distinct ids, 25 a page.
    const all = Array.from({ length: 60 }, (_, i) => ({ ...fixture.data[i % 3], volumeId: `vol-p${i + 1}` }));
    const pageOf = (page: number) => ({
      ...fixture,
      data: all.slice((page - 1) * 25, page * 25),
      pagination: { page, limit: 25, total: 60 },
    });
    fetchWithAuth.mockImplementation((requested: string) => {
      const page = Number(new URL(requested, 'http://x').searchParams.get('page'));
      return Promise.resolve(okJson(pageOf(page)));
    });
    render(<StorageRunway refreshToken={0} />);
    await waitFor(() => expect(rows()).toHaveLength(25));
    const user = userEvent.setup();

    expect(screen.getByTestId('storage-runway-prev')).toHaveAttribute('aria-disabled', 'true');
    expectReady(screen.getByTestId('storage-runway-next'));
    expect(screen.getByTestId('storage-runway-paging')).toHaveTextContent('1–25 of 60');

    await user.click(screen.getByTestId('storage-runway-next'));
    await waitFor(() => expect(screen.getByTestId('storage-runway-paging')).toHaveTextContent('26–50 of 60'));
    expect(requestedUrls()).toContain(url('90', 2));

    await user.click(screen.getByTestId('storage-runway-next'));
    await waitFor(() => expect(screen.getByTestId('storage-runway-paging')).toHaveTextContent('51–60 of 60'));
    expect(rows()).toHaveLength(10);
    expect(rows()[0]).toHaveAttribute('data-volume-id', 'vol-p51');
    expect(screen.getByTestId('storage-runway-next')).toHaveAttribute('aria-disabled', 'true');
    expectReady(screen.getByTestId('storage-runway-prev'));

    await user.click(screen.getByTestId('storage-runway-prev'));
    await waitFor(() => expect(screen.getByTestId('storage-runway-paging')).toHaveTextContent('26–50 of 60'));
    await user.click(screen.getByTestId('storage-runway-prev'));
    await waitFor(() => expect(screen.getByTestId('storage-runway-paging')).toHaveTextContent('1–25 of 60'));
    expect(requestedUrls().at(-1)).toBe(url('90', 1));
    expect(screen.getByTestId('storage-runway-prev')).toHaveAttribute('aria-disabled', 'true');
  });

  it('opens the window and page the address names, and keeps the choice there', async () => {
    window.history.replaceState(null, '', '/analytics#capacity&range=7d&within=180&page=2');
    fetchWithAuth.mockResolvedValue(okJson({ ...fixture, pagination: { page: 2, limit: 25, total: 60 } }));
    render(<StorageRunway refreshToken={0} />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(requestedUrls()).toEqual([url('180', 2)]);
    expect(screen.getByTestId('storage-runway-window-180')).toHaveAttribute('aria-pressed', 'true');

    const user = userEvent.setup();
    await user.click(screen.getByTestId('storage-runway-next'));
    expect(window.location.hash).toBe('#capacity&range=7d&within=180&page=3');
    await waitFor(() => expect(rows()).toHaveLength(3));
    await user.click(screen.getByTestId('storage-runway-window-30'));
    expect(window.location.hash).toBe('#capacity&range=7d&within=30');
  });

  it('a later page that comes back empty returns to page 1', async () => {
    // Page 2 existed when the user clicked Next, but the rows were gone by the time it loaded.
    fetchWithAuth.mockImplementation((requested: string) => {
      const page = Number(new URL(requested, 'http://x').searchParams.get('page'));
      if (page === 1) return Promise.resolve(okJson({ ...fixture, pagination: { page: 1, limit: 25, total: 30 } }));
      return Promise.resolve(okJson({ ...fixture, data: [], pagination: { page, limit: 25, total: 3 } }));
    });
    render(<StorageRunway refreshToken={0} />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    await userEvent.setup().click(screen.getByTestId('storage-runway-next'));
    await waitFor(() => expect(requestedUrls().at(-1)).toBe(url('90', 1)));
    expect(requestedUrls()).toEqual([url('90', 1), url('90', 2), url('90', 1)]);
    await waitFor(() => expect(rows()).toHaveLength(3));
  });

  it('changing the window goes back to page 1', async () => {
    fetchWithAuth.mockImplementation(() =>
      Promise.resolve(okJson({ ...fixture, pagination: { page: 1, limit: 25, total: 60 } })),
    );
    render(<StorageRunway refreshToken={0} />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    const user = userEvent.setup();
    await user.click(screen.getByTestId('storage-runway-next'));
    await waitFor(() => expect(requestedUrls()).toContain(url('90', 2)));
    await waitFor(() => expect(rows()).toHaveLength(3));
    await user.click(screen.getByTestId('storage-runway-window-180'));
    await waitFor(() => expect(requestedUrls().at(-1)).toBe(url('180', 1)));
  });

  it('hides paging when everything fits on one page', async () => {
    await renderWith(fixture);
    expect(screen.queryByTestId('storage-runway-next')).not.toBeInTheDocument();
    expect(screen.queryByTestId('storage-runway-prev')).not.toBeInTheDocument();
  });

  it('refetches when refreshToken changes', async () => {
    const view = await renderWith(fixture, 0);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    view.rerender(<StorageRunway refreshToken={1} />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(2));
    expect(fetchWithAuth.mock.calls[1][0]).toBe(url('90'));
    await waitFor(() => expect(rows()).toHaveLength(3));
  });

  it('ignores a slow earlier response that lands after a newer one', async () => {
    const slow = deferred();
    fetchWithAuth.mockImplementation((requested: string) =>
      requested.includes('withinDays=90') ? slow.promise : Promise.resolve(okJson({ ...fixture, data: [VOL_3] })),
    );
    render(<StorageRunway refreshToken={0} />);
    await userEvent.setup().click(screen.getByTestId('storage-runway-window-30'));
    await waitFor(() => expect(rows()).toHaveLength(1));

    slow.resolve(okJson(fixture));
    await new Promise((r) => setTimeout(r, 0));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveAttribute('data-volume-id', 'vol-3');
  });

  it('large values do not wrap', async () => {
    await renderWith(fixture);
    for (const id of ['storage-runway-used', 'storage-runway-pace', 'storage-runway-projected']) {
      const cell = within(rowFor(VOL_1.volumeId)).getByTestId(id);
      expect(cell).toHaveClass('whitespace-nowrap');
      expect(cell).toHaveClass('tabular-nums');
    }
  });

  describe('turning the page keeps the list and the focus', () => {
    const pageOf = (page: number, total = 60) => ({
      ...fixture,
      data: [{ ...VOL_1, volumeId: `vol-p${page}` }],
      pagination: { page, limit: 25, total },
    });
    const shownRows = () => rows().map((r) => r.getAttribute('data-volume-id'));
    const next = () => screen.getByTestId('storage-runway-next');

    async function turnByKey(answerOf: Promise<Response>, total = 60) {
      fetchWithAuth.mockResolvedValueOnce(okJson(pageOf(1, total))).mockReturnValueOnce(answerOf);
      const view = render(<StorageRunway refreshToken={0} />);
      await waitFor(() => expect(shownRows()).toEqual(['vol-p1']));
      const user = userEvent.setup();
      next().focus();
      await user.keyboard('{Enter}');
      return { user, view };
    }

    it('the rows and the button stay until the next ones are there, and the range is read out', async () => {
      const slow = held<Response>();
      const { user } = await turnByKey(slow.promise);
      const range = screen.getByRole('status');
      expect(range).toHaveTextContent('1–1 of 60');
      expect(shownRows()).toEqual(['vol-p1']);
      expect(screen.queryByTestId('storage-runway-loading')).toBeNull();
      expectWaiting(next());
      await user.keyboard('{Enter}');
      expect(fetchWithAuth).toHaveBeenCalledTimes(2);
      await act(async () => slow.answer(okJson(pageOf(2))));
      expect(shownRows()).toEqual(['vol-p2']);
      expect(screen.getByRole('status')).toBe(range);
      expect(range).toHaveTextContent('26–26 of 60');
      expect(next()).toHaveFocus();
      expectReady(next());
    });

    it('on the last page the focus stays on Next, which says that it is off', async () => {
      await turnByKey(Promise.resolve(okJson(pageOf(2, 30))), 30);
      await waitFor(() => expect(shownRows()).toEqual(['vol-p2']));
      expectWaiting(next());
    });

    describe('a page with fewer rows', () => {
      /** The frame is 800 px high; the button stands at `top`, which follows the rows. */
      function stage(topOf: (rows: (string | null)[]) => number) {
        const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 100, width: 100, x: 0, y: top }) as DOMRect;
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
          return this === next() ? rect(topOf(shownRows()), 36) : rect(0, 800);
        });
        scrollWithinNearest.mockClear();
      }
      afterEach(() => vi.restoreAllMocks());

      it('brings the pressed button back once its rows are drawn', async () => {
        const slow = held<Response>();
        stage((shown) => (shown[0] === 'vol-p2' ? -250 : 700));
        await turnByKey(slow.promise, 30);
        expect(scrollWithinNearest).not.toHaveBeenCalled();
        await act(async () => slow.answer(okJson(pageOf(2, 30))));
        expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
        expect(scrollWithinNearest.mock.calls[0]![0]).toBe(next());
      });

      it('also when only a part of it could be seen, or the focus is on what holds it', async () => {
        const slow = held<Response>();
        stage((shown) => (shown[0] === 'vol-p2' ? -250 : 750));
        const { view } = await turnByKey(slow.promise, 30);
        view.container.tabIndex = -1;
        view.container.focus();
        await act(async () => slow.answer(okJson(pageOf(2, 30))));
        expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
      });

      it('moves nothing while the button can be seen', async () => {
        stage(() => 700);
        await turnByKey(Promise.resolve(okJson(pageOf(2, 30))), 30);
        await waitFor(() => expect(shownRows()).toEqual(['vol-p2']));
        expect(scrollWithinNearest).not.toHaveBeenCalled();
      });

      it('leaves who scrolled away or went on meanwhile where they are', async () => {
        const slow = held<Response>();
        let scrolledTo = 700;
        stage((shown) => (shown[0] === 'vol-p2' ? -250 : scrolledTo));
        const { view } = await turnByKey(slow.promise, 30);
        scrolledTo = 1900;
        await act(async () => slow.answer(okJson(pageOf(2, 30))));
        expect(scrollWithinNearest).not.toHaveBeenCalled();
        view.unmount();

        window.history.replaceState(null, '', '/analytics');
        const other = held<Response>();
        scrolledTo = 700;
        await turnByKey(other.promise, 30);
        screen.getByTestId('storage-runway-window-30').focus();
        await act(async () => other.answer(okJson(pageOf(2, 30))));
        expect(shownRows()).toEqual(['vol-p2']);
        expect(scrollWithinNearest).not.toHaveBeenCalled();
      });
    });

    it('a failed page is said above the rows, and Next asks for it again', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { user } = await turnByKey(Promise.resolve(failed(500)));
      expect(await screen.findByTestId('storage-runway-stale')).toHaveTextContent('Could not load the storage runway.');
      expect(shownRows()).toEqual(['vol-p1']);
      expect(next()).toHaveFocus();
      fetchWithAuth.mockResolvedValueOnce(okJson(pageOf(2)));
      await user.keyboard('{Enter}');
      await waitFor(() => expect(shownRows()).toEqual(['vol-p2']));
      expect(requestedUrls()).toEqual([url('90', 1), url('90', 2), url('90', 2)]);
      expect(screen.queryByTestId('storage-runway-stale')).toBeNull();
    });

    it('a page that fails again is said again', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { user } = await turnByKey(Promise.resolve(failed(500)));
      const first = await screen.findByTestId('storage-runway-stale');
      fetchWithAuth.mockResolvedValueOnce(failed(500));
      await user.keyboard('{Enter}');
      await waitFor(() => expect(screen.getByTestId('storage-runway-stale')).not.toBe(first));
      // Its own Retry keeps the focus through that.
      fetchWithAuth.mockResolvedValueOnce(failed(500));
      screen.getByTestId('storage-runway-stale-retry').focus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(4));
      await waitFor(() => expectReady(screen.getByTestId('storage-runway-stale-retry')));
      await waitFor(() => expect(screen.getByTestId('storage-runway-stale-retry')).toHaveFocus());
    });

    it('a change of the organization alone does not leave a list that loads for ever', async () => {
      const { user } = await turnByKey(Promise.resolve(okJson(pageOf(2))));
      await waitFor(() => expect(shownRows()).toEqual(['vol-p2']));
      // As the switcher does when it picks the first organization by itself; any render can follow.
      orgScopeChanged();
      fetchWithAuth.mockResolvedValue(okJson(pageOf(3)));
      await user.click(next());
      await waitFor(() => expect(shownRows()).toEqual(['vol-p3']));
      orgScopeChanged();
      await user.click(screen.getByTestId('storage-runway-window-30'));
      await user.click(screen.getByTestId('storage-runway-window-90'));
      await waitFor(() => expect(shownRows()).toEqual(['vol-p3']));
    });

    it('an answer that began before the organization was chosen is still shown', async () => {
      const slow = held<Response>();
      fetchWithAuth.mockReturnValueOnce(slow.promise);
      render(<StorageRunway refreshToken={0} />);
      orgScopeChanged();
      await act(async () => slow.answer(okJson(pageOf(1))));
      expect(shownRows()).toEqual(['vol-p1']);
    });

    it('a refusal takes the rows away', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await turnByKey(Promise.resolve(failed(403)));
      expect(await screen.findByTestId('storage-runway-error')).toHaveTextContent('Access denied');
      expect(screen.queryByTestId('storage-runway-row')).toBeNull();
    });

    it('rows of another window or another organization are not shown as the new ones', async () => {
      const { user, view } = await turnByKey(Promise.resolve(okJson(pageOf(2))));
      await waitFor(() => expect(shownRows()).toEqual(['vol-p2']));
      fetchWithAuth.mockReturnValue(new Promise(() => {}));
      await user.click(screen.getByTestId('storage-runway-window-30'));
      expect(screen.queryByTestId('storage-runway-row')).toBeNull();
      expect(screen.getByTestId('storage-runway-loading')).toBeInTheDocument();

      fetchWithAuth.mockResolvedValue(okJson(pageOf(1)));
      await user.click(screen.getByTestId('storage-runway-window-90'));
      await waitFor(() => expect(shownRows()).toEqual(['vol-p1']));
      fetchWithAuth.mockReturnValue(new Promise(() => {}));
      orgScopeChanged();
      view.rerender(<StorageRunway refreshToken={1} />);
      await waitFor(() => expect(screen.queryByTestId('storage-runway-row')).toBeNull());
    });
  });
});
