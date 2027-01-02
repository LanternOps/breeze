import { act, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

// Recharts draws nothing at jsdom's zero size, so render the series names and
// the pie's legend labels as plain text instead.
vi.mock('recharts', () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ResponsiveContainer: Box,
    BarChart: ({ data, children }: { data: Array<Record<string, unknown>>; children?: ReactNode }) => (
      <div>{data.map((entry, n) => <i key={n} data-testid="category">{String(entry.name ?? entry.date)}</i>)}{children}</div>
    ),
    PieChart: Box,
    CartesianGrid: () => null,
    XAxis: () => null,
    YAxis: () => null,
    Tooltip: () => null,
    Legend: () => null,
    Cell: () => null,
    Bar: ({ name }: { name?: string }) => <span data-testid="series">{name}</span>,
    Pie: ({ data, nameKey }: { data: Array<Record<string, unknown>>; nameKey: string }) => (
      <ul>
        {data.map((entry) => (
          <li key={String(entry[nameKey])} data-testid="pie-slice">{String(entry[nameKey])}</li>
        ))}
      </ul>
    ),
  };
});

import { i18n, loadLocale } from '@/lib/i18n';
import { shortName, ToolExecutionAnalytics } from './ToolExecutionAnalytics';
import type { ToolExecData } from './AiRiskDashboard';

const DATA: ToolExecData = {
  summary: {
    total: 6,
    byStatus: { completed: 3, failed: 1, rejected: 1, mystery: 1 },
    byTool: [{ toolName: 'run_script', count: 6, avgDurationMs: 100, successRate: 0.5 }],
  },
  timeSeries: [{ date: '2026-10-25', completed: 3, failed: 1, rejected: 1 }],
  executions: [],
};

// #10198: a person's Deny on an AI action reads "Denied" (#10157); the chart
// series and the status pie used to say "Rejected" / raw "rejected".
describe('ToolExecutionAnalytics decision vocabulary (#10198)', () => {
  it('names the over-time series with translated labels, Denied for rejected', () => {
    render(<ToolExecutionAnalytics data={DATA} loading={false} />);
    const series = screen.getAllByTestId('series').map((el) => el.textContent);
    expect(series).toEqual(expect.arrayContaining(['Completed', 'Failed', 'Denied']));
    expect(series).not.toContain('Rejected');
  });

  it('labels status pie slices, falling back to the raw status for unknown values', () => {
    render(<ToolExecutionAnalytics data={DATA} loading={false} />);
    const slices = screen.getAllByTestId('pie-slice').map((el) => el.textContent);
    expect(slices).toEqual(['Completed', 'Failed', 'Denied', 'mystery']);
  });

  it('has one translated word for a call the platform stopped, in both charts', async () => {
    const stopped = { ...DATA, summary: { ...DATA.summary, byStatus: { refused: 2 } } };
    const words = () => [screen.getAllByTestId('series').map((el) => el.textContent), screen.getByTestId('pie-slice').textContent];
    const { rerender } = render(<ToolExecutionAnalytics data={stopped} loading={false} />);
    expect(words()[0]).toContain('Stopped');
    expect(words()[0]).not.toContain('Refused');
    expect(words()[1]).toBe('Stopped');

    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    rerender(<ToolExecutionAnalytics data={stopped} loading={false} />);
    await waitFor(() => expect(words()[1]).toBe('Gestoppt'));
    // Both charts of the tools name them in German too.
    expect(screen.getAllByTestId('category').map((el) => el.textContent)).toEqual(['2026-10-25', 'Skript ausführen', 'Skript ausführen']);
    expect(words()[0]).toContain('Gestoppt');
    await act(async () => { await i18n.changeLanguage('en'); });
  });
});

describe('the name of a tool on an axis', () => {
  it('stays in one line: a long one is cut, a short one is whole', () => {
    expect(shortName('Run a script')).toBe('Run\u00a0a\u00a0script');
    expect(shortName('Zuweisung einer Konfigurationsrichtlinie entfernen')).toBe('Zuweisung\u00a0einer\u00a0Konfigu…');
  });
});
