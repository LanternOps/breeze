import { cloneElement, type ReactElement } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import DeviceCompare from './DeviceCompare';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';

// The other DeviceCompare tests replace recharts. This one draws with the real library, at a fixed size.
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({ children }: { children: ReactElement<{ width: number; height: number }> }) =>
    cloneElement(children, { width: 800, height: 300 }),
}));

it('draws one run per unbroken stretch, one legend entry per recorded device, and nothing for the others', async () => {
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['device_compare'] });
  window.history.replaceState({}, '', '/devices/compare?ids=a,b,c');
  const now = Date.now();
  const samples = (...minutesAgo: number[]) => minutesAgo.map((minutes) => ({
    timestamp: new Date(now - minutes * 60_000).toISOString(), cpuPercent: 40, ramPercent: 50, diskPercent: 60,
  }));
  const metrics: Record<string, unknown[]> = {
    a: samples(1, 2, 3, 120, 121, 122), // two runs with a silence between them
    b: samples(30), // a single sample
    c: [],
  };
  vi.mocked(fetchWithAuth).mockImplementation(async (input) => {
    const [, , id, part] = String(input).split('?')[0]!.split('/');
    const body = id === 'options'
      ? { data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false } }
      : part === 'software' ? { data: [], pagination: { total: 0 } }
        : part === 'patches' ? { data: { patches: [] } }
          : { id, hostname: `host-${id}`, osType: 'linux', recentMetrics: metrics[id!] };
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });

  const { container } = render(<DeviceCompare timezone="UTC" />);
  await screen.findByText('Performance comparison');
  const curves = () => [...container.querySelectorAll('.recharts-line path.recharts-line-curve')];
  await waitFor(() => expect(curves().length).toBeGreaterThanOrEqual(2));
  // Three samples per run; the silence is not bridged, so no path holds all six.
  const points = curves().map((path) => (path.getAttribute('d') ?? '').match(/[MLC]/g)?.length ?? 0);
  expect(Math.max(...points)).toBeLessThanOrEqual(3);
  expect(container.querySelectorAll('.recharts-line-dots circle')).toHaveLength(1); // the single sample stays visible
  const legend = [...container.querySelectorAll('.recharts-legend-item-text')].map((item) => item.textContent);
  expect(legend).toEqual(['host-a', 'host-b']);
  expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toContain('host-c: no data in the last 24 hours.');

  const ticks = [...container.querySelectorAll('svg text')].map((item) => item.textContent).filter((label) => label?.includes(':'));
  expect(ticks).toHaveLength(7); // the axis spans the whole chosen range
});
