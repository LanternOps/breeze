import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DeviceVolumeHistoryResponse } from '@breeze/shared';
import { i18n, loadLocale } from '@/lib/i18n';

const scrollWithinNearest = vi.hoisted(() => vi.fn<typeof import('@/lib/scrollWithin').scrollWithinNearest>(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

// recharts' ResponsiveContainer needs ResizeObserver, which jsdom does not provide.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as any).ResizeObserver = (globalThis as any).ResizeObserver ?? ResizeObserverStub;

import DeviceStorageCard from './DeviceStorageCard';
import { EMPTY_FIXTURE, MAC_FIXTURE, WINDOWS_FIXTURE, withForecast } from './storageFixtures';

const [C_VOL, D_VOL] = WINDOWS_FIXTURE.data;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));

const okJson = (payload: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(payload) }) as Response;
const failed = (status: number) => ({ ok: false, status, json: () => Promise.resolve({ error: 'x' }) }) as Response;

function deferred(): { promise: Promise<Response>; resolve: (r: Response) => void } {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const blocks = () => screen.getAllByTestId('device-storage-volume');

async function renderWith(payload: DeviceVolumeHistoryResponse, props: { focused?: boolean } = {}) {
  fetchWithAuth.mockResolvedValue(okJson(payload));
  render(<DeviceStorageCard deviceId="dev-1" {...props} />);
  if (payload.data.length > 0) await screen.findAllByTestId('device-storage-volume');
  else await screen.findByTestId('device-storage-empty');
}

describe('DeviceStorageCard', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    fetchWithAuth.mockReset();
    window.location.hash = '';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('requests 90 days by default and renders one block per volume in response order', async () => {
    await renderWith(WINDOWS_FIXTURE);
    expect(fetchWithAuth).toHaveBeenCalledWith('/devices/dev-1/disks/history?range=90d', expect.anything());
    expect(blocks().map((b) => b.getAttribute('data-volume-key'))).toEqual(['C:\\', 'D:\\']);
    expect(screen.getByTestId('device-storage-card')).toBeInTheDocument();
    expect(screen.getByTestId('device-storage-range-90d')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('device-storage-range-30d')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('device-storage-range-all')).toHaveTextContent('All');
  });

  it('opens with the range of the address, and writes another choice there', async () => {
    window.location.hash = '#performance/storage&perfRange=7d&storageRange=1y';
    await renderWith(WINDOWS_FIXTURE);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenLastCalledWith('/devices/dev-1/disks/history?range=1y', expect.anything()));
    expect(screen.getByRole('button', { name: '1y' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole('button', { name: '30d' }));
    expect(window.location.hash).toBe('#performance/storage&perfRange=7d&storageRange=30d');
  });

  it("shows the system drive's pace, date range, need and the estimated marks", async () => {
    await renderWith(WINDOWS_FIXTURE);
    const c = within(blocks()[0]);
    expect(c.getByTestId('device-storage-forecast')).toHaveTextContent(
      /Filling at 4.3 GB a month · full around Dec 2027 \(Sep 2027 to Apr 2028\)/,
    );
    expect(c.getByTestId('device-storage-forecast')).toHaveTextContent(
      'Estimate: uses system-drive metrics from before recording began',
    );
    expect(c.getByTestId('device-storage-need')).toHaveTextContent(
      'At this pace: 237 GB needed in 1 year, 338 GB in 3 years',
    );
    expect(c.getByTestId('device-storage-estimated-note')).toHaveTextContent(
      /Estimated from system-drive metrics before Nov 20, 2026/,
    );
    expect(c.getByText('187 GB used · 51 GB free')).toBeInTheDocument();
    expect(c.getByTestId('device-storage-chart')).toBeInTheDocument();
  });

  it('a new volume says when its trend arrives and shows no need line', async () => {
    await renderWith(WINDOWS_FIXTURE);
    const d = within(blocks()[1]);
    expect(d.getByTestId('device-storage-forecast')).toHaveTextContent(
      /Recording since Dec 3, 2026 · trend available in about 3 weeks/,
    );
    expect(d.getByTestId('device-storage-forecast')).not.toHaveTextContent('Estimate');
    expect(d.queryByTestId('device-storage-need')).toBeNull();
    expect(d.queryByTestId('device-storage-estimated-note')).toBeNull();
  });

  it('an APFS volume that shares a container names the volume that carries the forecast', async () => {
    await renderWith(MAC_FIXTURE);
    const root = within(blocks()[1]);
    expect(blocks()[1]).toHaveAttribute('data-volume-key', '/');
    expect(root.getByTestId('device-storage-forecast')).toHaveTextContent(
      'Shares space with /System/Volumes/Data, whose forecast covers both',
    );
    expect(root.queryByTestId('device-storage-need')).toBeNull();
    expect(within(blocks()[0]).getByTestId('device-storage-forecast')).toHaveTextContent('Stable · -15.2 GB a month');
  });

  it('a shared volume whose carrier is not in the response gets the generic sentence', async () => {
    const orphan: DeviceVolumeHistoryResponse = {
      ...MAC_FIXTURE,
      data: [{ ...MAC_FIXTURE.data[1], sharesCapacityWith: 'vol-elsewhere' }],
    };
    await renderWith(orphan);
    expect(within(blocks()[0]).getByTestId('device-storage-forecast')).toHaveTextContent(
      'Shares space with another volume on this disk',
    );
  });

  it('an empty response shows the empty sentence', async () => {
    await renderWith(EMPTY_FIXTURE);
    expect(screen.getByTestId('device-storage-empty')).toHaveTextContent(
      "No volume history yet. It starts with the device's next disk report.",
    );
    expect(screen.queryByTestId('device-storage-volume')).toBeNull();
  });

  it('a volume with no points in the range says so instead of drawing empty axes', async () => {
    await renderWith({ ...WINDOWS_FIXTURE, data: [{ ...WINDOWS_FIXTURE.data[0], series: [] }] });
    const c = within(blocks()[0]);
    expect(c.getByText('No history in this range.')).toBeInTheDocument();
    expect(c.queryByTestId('device-storage-chart')).toBeNull();
  });

  it('a failed request shows an error with Retry, and Retry refetches', async () => {
    fetchWithAuth.mockResolvedValueOnce(failed(500)).mockResolvedValueOnce(okJson(WINDOWS_FIXTURE));
    render(<DeviceStorageCard deviceId="dev-1" />);
    const error = await screen.findByTestId('device-storage-error');
    expect(error).toHaveTextContent('Could not load storage history.');
    expect(screen.getByTestId('device-storage-card')).toContainElement(error);
    // The range buttons stay usable on error.
    expect(screen.getByTestId('device-storage-range-1y')).toBeInTheDocument();
    await userEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    await screen.findAllByTestId('device-storage-volume');
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('device-storage-error')).toBeNull();
  });

  it('a response that is not the C3 shape is an error, not a blank card', async () => {
    fetchWithAuth.mockResolvedValue(okJson({ data: 'nope' }));
    render(<DeviceStorageCard deviceId="dev-1" />);
    expect(await screen.findByTestId('device-storage-error')).toBeInTheDocument();
  });

  it('a 403 is shown inside the card as the same error line', async () => {
    fetchWithAuth.mockResolvedValue(failed(403));
    render(<DeviceStorageCard deviceId="dev-1" />);
    expect(await screen.findByTestId('device-storage-error')).toHaveTextContent('Could not load storage history.');
  });

  it('switching range cancels the earlier request; its late response is ignored', async () => {
    const first = deferred();
    const second = deferred();
    fetchWithAuth.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<DeviceStorageCard deviceId="dev-1" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(1));
    const firstSignal = (fetchWithAuth.mock.calls[0][1] as RequestInit).signal!;

    // Buttons stay mounted while loading.
    await userEvent.click(screen.getByTestId('device-storage-range-1y'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(2));
    expect(fetchWithAuth.mock.calls[1][0]).toBe('/devices/dev-1/disks/history?range=1y');
    expect(firstSignal.aborted).toBe(true);
    expect(screen.getByTestId('device-storage-range-1y')).toHaveAttribute('aria-pressed', 'true');

    await act(async () => {
      second.resolve(okJson(WINDOWS_FIXTURE));
    });
    await screen.findAllByTestId('device-storage-volume');
    await act(async () => {
      first.resolve(okJson(MAC_FIXTURE));
    });
    expect(blocks().map((b) => b.getAttribute('data-volume-key'))).toEqual(['C:\\', 'D:\\']);
  });

  it('a late failure of a superseded request does not replace the newer data', async () => {
    let rejectFirst!: (e: Error) => void;
    const first = new Promise<Response>((_, rej) => {
      rejectFirst = rej;
    });
    fetchWithAuth.mockReturnValueOnce(first).mockResolvedValueOnce(okJson(WINDOWS_FIXTURE));
    render(<DeviceStorageCard deviceId="dev-1" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByTestId('device-storage-range-30d'));
    await screen.findAllByTestId('device-storage-volume');
    await act(async () => {
      rejectFirst(new Error('late failure'));
    });
    expect(screen.queryByTestId('device-storage-error')).toBeNull();
    expect(blocks()).toHaveLength(2);
  });

  it('a volume with nothing it can plot says so instead of drawing empty axes', async () => {
    // Estimated points only and no capacity known: no line can be drawn.
    const onlyEstimated: DeviceVolumeHistoryResponse = {
      ...WINDOWS_FIXTURE,
      data: [
        {
          ...WINDOWS_FIXTURE.data[0],
          current: null,
          forecast: null,
          series: WINDOWS_FIXTURE.data[0].series.filter((p) => p.estimated),
        },
      ],
    };
    await renderWith(onlyEstimated);
    const c = within(blocks()[0]);
    expect(c.getByText('No history in this range.')).toBeInTheDocument();
    expect(c.queryByTestId('device-storage-chart')).toBeNull();
  });

  it('prints a multi-terabyte drive with two decimals', async () => {
    const TiB = 2 ** 40;
    const total = Math.round(1.819 * TiB);
    const big = { ...D_VOL, current: { totalBytes: total, usedBytes: total - 2 ** 30, freeBytes: 2 ** 30 } };
    await renderWith({ ...WINDOWS_FIXTURE, data: [big] });
    const block = within(blocks()[0]);
    expect(block.getByTestId('device-storage-usage')).toHaveTextContent(/^1\.82 TB used · 1 GB free$/);
  });

  it('prints sizes with the UI locale separators (de-DE)', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      const total = Math.round(1.819 * 2 ** 40);
      const big = { ...D_VOL, current: { totalBytes: total, usedBytes: total - 2 ** 30, freeBytes: 2 ** 30 } };
      await renderWith({ ...WINDOWS_FIXTURE, data: [big] });
      const text = within(blocks()[0]).getByTestId('device-storage-usage').textContent ?? '';
      expect(text).toContain('1,82 TB');
      expect(text).not.toContain('1.82');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('a volume with no current figures shows its latest recorded figures with their date and a muted bar', async () => {
    const stale = withForecast({ ...C_VOL, current: null }, { state: 'stale', paceBytesPerDay: null, projectedFullOn: null });
    await renderWith({ ...WINDOWS_FIXTURE, data: [stale, D_VOL] });
    const [c, d] = blocks().map((b) => within(b));
    // Latest recorded point in the fixture: 2026-11-22, 238 GB with 51 GB free.
    expect(c.getByTestId('device-storage-usage')).toHaveTextContent(/^187 GB used · 51 GB free · as of Nov 22, 2026$/);
    expect(c.getByTestId('device-storage-usage-bar')).toHaveAttribute('data-muted', 'true');
    // A volume with a current row keeps the accent bar and no date.
    expect(d.getByTestId('device-storage-usage')).toHaveTextContent(/^410 GB used · [\d.,]+ (GB|TB) free$/);
    expect(d.getByTestId('device-storage-usage')).not.toHaveTextContent('as of');
    expect(d.getByTestId('device-storage-usage-bar')).toHaveAttribute('data-muted', 'false');
  });

  // Each sentence kind reaches its own key (the model picks the kind; this pins the key wiring).
  it.each([
    ['growing', withForecast(C_VOL, { earliestFullOn: '2027-11-20', latestFullOn: '2027-12-10' }), 'Filling at 4.3 GB a month · full around Dec 2027'],
    ['growingEarliest', withForecast(C_VOL, { latestFullOn: null }), 'Filling at 4.3 GB a month · full around Dec 2027 (as early as Sep 2027)'],
    ['fullNow', withForecast(C_VOL, { projectedFullOn: '2026-12-03' }), 'Full now · filling at 4.3 GB a month'],
    ['variable', withForecast(C_VOL, { state: 'variable', projectedFullOn: null, earliestFullOn: null, latestFullOn: null }), 'No steady trend'],
    ['variableEarliest', withForecast(C_VOL, { state: 'variable', projectedFullOn: null, earliestFullOn: '2027-01-15', latestFullOn: null }), 'No steady trend · could fill as early as Jan 15, 2027'],
    ['stableNoChange', withForecast(C_VOL, { state: 'stable', paceBytesPerDay: 0, projectedFullOn: null }), 'Stable · no measurable change'],
    ['stale', withForecast(C_VOL, { state: 'stale', paceBytesPerDay: null, projectedFullOn: null }), 'No usage recorded since Nov 22, 2026'],
    ['insufficientDays (one)', withForecast(D_VOL, { daysUntilTrend: 1 }), 'Recording since Dec 3, 2026 · trend available in about 1 day'],
    ['insufficientDays (other)', withForecast(D_VOL, { daysUntilTrend: 9 }), 'Recording since Dec 3, 2026 · trend available in about 9 days'],  ])('renders the %s sentence', async (_name, volume, text) => {
    await renderWith({ ...WINDOWS_FIXTURE, data: [{ ...volume, forecast: { ...volume.forecast!, usesEstimatedHistory: false } }] });
    expect(within(blocks()[0]).getByTestId('device-storage-forecast')).toHaveTextContent(new RegExp(`^${escapeRe(text)}$`));
  });

  describe('focus', () => {
    it('scrolls itself into view when focused', async () => {
      await renderWith(WINDOWS_FIXTURE, { focused: true });
      await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledTimes(1));
      expect(scrollWithinNearest.mock.calls[0][0]).toBe(screen.getByTestId('device-storage-card'));
      expect(scrollWithinNearest).toHaveBeenCalledWith(screen.getByTestId('device-storage-card'), { block: 'start', behavior: 'smooth' });
    });

    it('does not scroll when not focused, and scrolls again only on a new focus', async () => {
      fetchWithAuth.mockResolvedValue(okJson(WINDOWS_FIXTURE));
      const { rerender } = render(<DeviceStorageCard deviceId="dev-1" />);
      await screen.findAllByTestId('device-storage-volume');
      expect(scrollWithinNearest).not.toHaveBeenCalled();
      rerender(<DeviceStorageCard deviceId="dev-1" focused />);
      await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledTimes(1));
      await userEvent.click(screen.getByTestId('device-storage-range-30d'));
      await screen.findAllByTestId('device-storage-volume');
      expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
      rerender(<DeviceStorageCard deviceId="dev-1" focused={false} />);
      rerender(<DeviceStorageCard deviceId="dev-1" focused />);
      await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledTimes(2));
    });
  });
});
