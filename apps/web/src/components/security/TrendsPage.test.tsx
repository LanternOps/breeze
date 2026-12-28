import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
// jsdom has no size, so the real chart draws nothing: these draw what the axis and the tooltip are told to write.
vi.mock('recharts', () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Nothing = () => null;
  return {
    CartesianGrid: Nothing, Legend: Nothing, Line: Nothing, YAxis: Nothing, LineChart: Box, ResponsiveContainer: Box,
    XAxis: ({ tickFormatter }: { tickFormatter?: (v: string) => string }) => <p data-testid="axis">{tickFormatter?.('2026-12-01') ?? '2026-12-01'}</p>,
    Tooltip: ({ labelFormatter }: { labelFormatter?: (v: string) => string }) => <p data-testid="tooltip">{labelFormatter?.('2026-12-01') ?? '2026-12-01'}</p>,
  };
});

import { formatDate } from '@/lib/dateTimeFormat';
import TrendsPage from './TrendsPage';

const serve = (trend: string) => fetchWithAuth.mockResolvedValue({
  ok: true,
  status: 200,
  json: async () => ({ data: { period: '30d', dataPoints: [{ timestamp: '2026-12-01', overall: 80 }], summary: { current: 80, previous: 80, change: 0, trend } } }),
});

describe('TrendsPage', () => {
  beforeEach(() => {
    fetchWithAuth.mockReset();
    window.history.replaceState(null, '', '/security/trends');
  });

  it.each([['stable', 'lucide-minus'], ['improving', 'lucide-trending-up'], ['declining', 'lucide-trending-down']])('draws a %s trend with its own sign', async (trend, icon) => {
    serve(trend);
    render(<TrendsPage />);
    expect((await screen.findByTestId('security-trends-current-score')).querySelector('svg')!.getAttribute('class')).toContain(icon);
  });

  it('writes the days of the chart in the user\'s date format', async () => {
    serve('stable');
    render(<TrendsPage />);
    const day = formatDate(new Date(2026, 11, 1));
    expect(await screen.findByTestId('axis')).toHaveTextContent(day);
    expect(screen.getByTestId('tooltip')).toHaveTextContent(day);
  });

  it('keeps the period in the address', async () => {
    window.history.replaceState(null, '', '/security/trends#90d');
    serve('stable');
    render(<TrendsPage />);
    await waitFor(() => expect(fetchWithAuth.mock.lastCall?.[0]).toBe('/security/trends?period=90d'));
    fireEvent.click(screen.getByRole('button', { name: '7 Days' }));
    await waitFor(() => expect(fetchWithAuth.mock.lastCall?.[0]).toBe('/security/trends?period=7d'));
    expect(window.location.hash).toBe('#7d');
  });
});
