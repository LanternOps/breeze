import type { ReactNode } from 'react';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DevicePerformanceGraphs from './DevicePerformanceGraphs';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));

// jsdom has no layout, so recharts draws nothing there. These stand-ins write
// what the chart would: the axis label at each value, and a tooltip row per series.
vi.mock('recharts', async () => {
  const { Children, isValidElement } = await import('react');
  type Props = Record<string, any>;
  const AreaChart = ({ data, children }: { data: Props[]; children: ReactNode }) => {
    const parts = Children.toArray(children).filter(isValidElement).map((c) => ({ type: c.type, props: c.props as Props }));
    const series = parts.filter((p) => p.type === Area).map((p) => p.props);
    const axis = parts.find((p) => p.type === YAxis)!.props;
    const tooltip = parts.find((p) => p.type === Tooltip)!.props;
    return (
      <div data-testid="area-chart">
        {series.map((s) => {
          const value = data[0]![s.dataKey];
          const [shown, name] = tooltip.formatter(value, s.name);
          return <p key={s.dataKey}>{`${name} | axis ${axis.tickFormatter(value)} | tooltip ${shown} | fits ${value <= axis.domain[1]}`}</p>;
        })}
      </div>
    );
  };
  const Area = () => null;
  const YAxis = () => null;
  const Tooltip = () => null;
  const nothing = () => null;
  return {
    AreaChart, Area, YAxis, Tooltip,
    LineChart: nothing, Line: nothing, XAxis: nothing, CartesianGrid: nothing, Legend: nothing,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  };
});

// 1,250,000 bytes per second is a 10 Mbps line in full use; 6,250 is 50 Kbps.
const POINT = {
  timestamp: '2026-12-01T10:00:00.000Z', cpu: 1, ram: 1, disk: 1,
  diskActivityAvailable: true, diskReadBps: 1_250_000, diskWriteBps: 6_250, diskReadOps: 0, diskWriteOps: 0,
  bandwidthInBps: 1_250_000, bandwidthOutBps: 6_250,
};

describe('Network Bandwidth speaks of bits; the API answers bytes', () => {
  beforeEach(() => {
    fetchWithAuth.mockResolvedValue({ ok: true, json: () => Promise.resolve({ data: [POINT] }) });
  });

  it('on the axis and in the tooltip', async () => {
    render(<DevicePerformanceGraphs deviceId="dev-1" />);
    const [network] = await screen.findAllByTestId('area-chart');
    expect(network).toHaveTextContent('Download | axis 10M | tooltip 10.0 Mbps | fits true');
    expect(network).toHaveTextContent('Upload | axis 50K | tooltip 50.0 Kbps | fits true');
  });

  it('on the cards under the chart', async () => {
    render(<DevicePerformanceGraphs deviceId="dev-1" />);
    expect(await screen.findByText('10.0 Mbps')).toBeInTheDocument();
    expect(screen.getByText('50.0 Kbps')).toBeInTheDocument();
  });

  it('and Disk Activity stays in bytes', async () => {
    render(<DevicePerformanceGraphs deviceId="dev-1" />);
    const disk = (await screen.findAllByTestId('area-chart'))[1]!;
    expect(disk).toHaveTextContent('tooltip 1.3 MB/s');
    expect(disk).toHaveTextContent('tooltip 6.3 KB/s');
  });
});
