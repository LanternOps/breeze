import { readAs } from '@/__tests__/readerSettings';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatAxisLabel } from './ChartWidget';
import QueryBuilder, { type QueryResult } from './QueryBuilder';
import { fetchWithAuth } from '../../stores/auth';

// #10077: `/analytics/query` returns `interval: 'day'` buckets as UTC-midnight
// instants (`2026-10-22T00:00:00.000Z`). A day bucket is a calendar date, so
// it must label as Oct 22 in every zone — not Oct 21 west of UTC.
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const ZONES = ['America/Los_Angeles', 'Europe/Berlin'] as const;
const shortDate = (y: number, m: number, d: number) =>
  new Date(y, m, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

const originalTz = process.env.TZ;
afterEach(() => {
  // Assigning `undefined` would set the literal string "undefined" (an invalid zone → UTC).
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const dayBucketResponse = (timestamps: string[]): Response =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({
      series: [
        {
          metric: 'CPU Utilization',
          data: timestamps.map((timestamp, i) => ({ timestamp, value: 10 + i }))
        }
      ]
    })
  }) as unknown as Response;

describe('a query that fails', () => {
  const run = () => {
    render(<QueryBuilder deviceIds={['dev-1']} onQueryResult={() => {}} />);
    fireEvent.click(screen.getByRole('button'));
  };
  beforeEach(() => {
    fetchMock.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it.each<[string, () => void]>([
    ['an answer without a reason', () => fetchMock.mockResolvedValueOnce({ ok: false, status: 502, statusText: 'Bad Gateway', json: async () => { throw new SyntaxError('x'); } } as unknown as Response)],
    ['no answer', () => fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))],
  ])('with %s says so in the words of the page', async (_what, fail) => {
    fail();
    run();
    expect(await screen.findByText('Failed to execute query')).toBeInTheDocument();
    expect(screen.queryByText(/Bad Gateway|Failed to fetch/)).toBeNull();
  });

  it('keeps the reason that the server gives', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 400, statusText: 'x', json: async () => ({ error: 'Too many devices' }) } as unknown as Response);
    run();
    expect(await screen.findByText('Too many devices')).toBeInTheDocument();
  });
});

async function runQuery(timeRange: '1h' | '24h' | '7d' | '30d'): Promise<QueryResult> {
  const onQueryResult = vi.fn<(result: QueryResult) => void>();
  render(
    <QueryBuilder
      deviceIds={['dev-1']}
      value={{ metricType: 'performance', metricName: 'CPU Utilization', aggregation: 'avg', timeRange }}
      onQueryResult={onQueryResult}
    />
  );
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(onQueryResult).toHaveBeenCalledTimes(1));
  return onQueryResult.mock.calls[0][0];
}

describe.each(ZONES)('Query Builder day buckets keep their calendar date (TZ=%s, #10077)', zone => {
  beforeEach(() => {
    process.env.TZ = zone;
    fetchMock.mockReset();
  });

  it('the zone switch took effect (guards against a vacuous pass under UTC)', () => {
    const offset = new Date(2026, 9, 22).getTimezoneOffset();
    expect(offset).toBe(zone === 'America/Los_Angeles' ? 420 : -120);
  });

  it('formatAxisLabel renders a bare YYYY-MM-DD as that calendar day', () => {
    expect(formatAxisLabel('2026-10-22')).toBe(shortDate(2026, 9, 22));
    expect(formatAxisLabel('2026-01-01')).toBe(shortDate(2026, 0, 1));
  });

  it('formatAxisLabel still renders a full instant in local time', () => {
    const instant = '2026-10-22T12:00:00.000Z';
    expect(formatAxisLabel(instant)).toBe(
      new Date(instant).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    );
  });

  it.each(['7d', '30d'] as const)('a %s query hands the chart date-only day buckets that label as the bucket date', async range => {
    fetchMock.mockResolvedValueOnce(
      dayBucketResponse(['2026-10-22T00:00:00.000Z', '2026-10-23T00:00:00.000Z', '2026-10-25T00:00:00Z'])
    );
    const result = await runQuery(range);

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.interval).toBe('day');
    expect(result.interval).toBe('day');

    const data = (result.series[0] as { data: Array<{ timestamp: string }> }).data;
    expect(data.map(p => p.timestamp)).toEqual(['2026-10-22', '2026-10-23', '2026-10-25']);
    expect(data.map(p => formatAxisLabel(p.timestamp))).toEqual([
      shortDate(2026, 9, 22),
      shortDate(2026, 9, 23),
      shortDate(2026, 9, 25)
    ]);
  });

  it.each([
    ['24h', 'hour'],
    ['1h', 'minute']
  ] as const)('a %s query (%s interval) keeps instant timestamps', async (range, interval) => {
    fetchMock.mockResolvedValueOnce(dayBucketResponse(['2026-10-22T07:00:00.000Z']));
    const result = await runQuery(range);
    expect(result.interval).toBe(interval);
    const data = (result.series[0] as { data: Array<{ timestamp: string }> }).data;
    expect(data[0].timestamp).toBe('2026-10-22T07:00:00.000Z');
  });
});

describe('formatAxisLabel in the language of the console', () => {
  readAs();

  it('labels a plain day with that day, west of Greenwich', () => {
    expect(formatAxisLabel('2026-10-22')).toBe('22. Okt.');
  });
});
