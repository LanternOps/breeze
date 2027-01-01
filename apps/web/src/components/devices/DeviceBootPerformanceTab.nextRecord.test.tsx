import { i18n, loadLocale } from '@/lib/i18n';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceBootPerformanceTab from './DeviceBootPerformanceTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

const seriesNames = vi.hoisted(() => vi.fn());
// recharts measures its container; jsdom has no layout.
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    AreaChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    Area: ({ name }: { name: string }) => { seriesNames(name); return null; },
    Line: ({ name }: { name: string }) => { seriesNames(name); return null; },
    XAxis: () => null, YAxis: () => null, Tooltip: () => null, Legend: () => null, CartesianGrid: () => null,
  };
});

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const DEVICE_ID = '11111111-1111-1111-1111-111111111111';

const jsonResponse = (payload: unknown): Response =>
  ({ ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const BOOT = {
  id: 'boot-1',
  bootTimestamp: '2026-09-20T08:00:00Z',
  biosSeconds: 5,
  osLoaderSeconds: 3,
  desktopReadySeconds: 20,
  totalBootSeconds: 28,
  startupItemCount: 1,
  startupItems: [
    { name: 'Agent', type: 'service', path: 'C:\\agent.exe', enabled: true, cpuTimeMs: 10, diskIoBytes: 0, impactScore: 3 },
  ],
};

describe('DeviceBootPerformanceTab — when the next record comes', () => {
  beforeEach(() => vi.clearAllMocks());

  // The command behind "Collect Now" returned its result to the click alone:
  // nothing stored it and the tab never showed it (the agent itself records a
  // start once, 2 to 10 minutes after it). So there is no button, for anyone.
  it.each([
    ['with boot history', { boots: [BOOT], summary: null }, 'boot-performance-refresh'],
    ['with no boot history yet', { boots: [], summary: null }, 'boot-performance-empty'],
  ])('offers no collection and says when a start is recorded (%s)', async (_label, payload, ready) => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse(payload));
    render(<DeviceBootPerformanceTab deviceId={DEVICE_ID} />);
    await screen.findByTestId(ready);
    expect(screen.queryByTestId('boot-performance-collect')).toBeNull();
    expect(screen.queryByRole('button', { name: /collect/i })).toBeNull();
    expect(screen.getByText(/2 to 10 minutes after/i)).toBeInTheDocument();
  });
});

describe('DeviceBootPerformanceTab — the chart speaks the language of the page', () => {
  it('names the phases of the boot in German', async () => {
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ boots: [BOOT, { ...BOOT, id: 'boot-2', bootTimestamp: '2026-09-21T08:00:00Z' }], summary: null }));
    render(<DeviceBootPerformanceTab deviceId={DEVICE_ID} />);
    const names = () => seriesNames.mock.calls.map(([name]) => name);
    await waitFor(() => expect(names()).toEqual(expect.arrayContaining(['BIOS', 'Betriebssystem-Loader', 'Bereit für den Desktop', 'Gesamtzeit'])));
    expect(names()).not.toContain('Desktop Ready');
    await act(async () => { await i18n.changeLanguage('en'); });
  });
});
