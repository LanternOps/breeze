import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import DeviceBootPerformanceTab from './DeviceBootPerformanceTab';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
// jsdom gives the chart no size, and then recharts draws nothing.
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>();
  const { cloneElement } = await import('react');
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) =>
      cloneElement(children as React.ReactElement<{ width: number; height: number }>, { width: 800, height: 300 }),
  };
});

const fetchMock = vi.mocked(fetchWithAuth);
const item = (type: string) => ({ itemId: type, name: `program ${type}`, type, path: '', enabled: true, cpuTimeMs: 1, diskIoBytes: 1, impactScore: 1 });
const boot = (types: string[], seconds: number | null = 5) => ({
  id: 'b1', bootTimestamp: '2026-03-03T08:00:00.000Z', biosSeconds: seconds, osLoaderSeconds: seconds, desktopReadySeconds: seconds,
  totalBootSeconds: 20, startupItemCount: types.length, startupItems: types.map(item),
});
const sends = (boots: unknown[]) => fetchMock.mockImplementation(async () => new Response(JSON.stringify({ boots, summary: null }), { status: 200 }));

beforeEach(() => fetchMock.mockReset());

describe('the kind of a start program', () => {
  // What the agents of the three systems send (`BootStartupItem` in the API).
  it.each([
    ['service', 'Service'],
    ['run_key', 'Registry'],
    ['startup_folder', 'Startup Folder'],
    ['login_item', 'Login Item'],
    ['launch_agent', 'Launch Agent'],
    ['launch_daemon', 'Launch Daemon'],
    ['systemd', 'systemd'],
    ['cron', 'Cron Job'],
    ['init_d', 'init.d Script'],
    ['browser_helper_object', 'browser helper object'],
  ])('%s reads "%s"', async (type, word) => {
    sends([boot([type])]);
    render(<DeviceBootPerformanceTab deviceId="d1" />);
    expect((await screen.findAllByText(word)).length).toBeGreaterThan(0);
  });
});

describe('the legend of the chart', () => {
  it.each([
    ['with phases', 5, ['BIOS', 'OS Loader', 'Desktop Ready', 'Total Time']],
    ['without', null, ['Total Boot Time']],
  ] as const)('is written in the colour of the secondary text, %s', async (_name, seconds, words) => {
    sends([boot([], seconds), { ...boot([], seconds), id: 'b2', bootTimestamp: '2026-03-02T08:00:00.000Z' }]);
    const { container } = render(<DeviceBootPerformanceTab deviceId="d1" />);
    await vi.waitFor(() => expect(container.querySelectorAll('.recharts-legend-item')).toHaveLength(words.length));
    const items = [...container.querySelectorAll('.recharts-legend-item')];
    expect(items.map((el) => el.textContent).sort()).toEqual([...words].sort());
    for (const el of items) {
      const word = el.querySelector('.text-muted-foreground');
      expect(word?.textContent).toBe(el.textContent);
      // The sign beside it keeps the colour of its line.
      expect(el.querySelector('svg [stroke^="#"]')).not.toBeNull();
    }
  });
});
