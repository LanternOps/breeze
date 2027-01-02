import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceBootPerformanceTab from './DeviceBootPerformanceTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
// recharts measures its container; jsdom has no layout.
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()), ResponsiveContainer: () => null,
}));

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const boots = (item: string) => json({
  summary: null,
  boots: [{
    id: 'boot-1', bootTimestamp: '2026-09-20T08:00:00Z', biosSeconds: 5, osLoaderSeconds: 3, desktopReadySeconds: 20,
    totalBootSeconds: 28, startupItemCount: 1,
    startupItems: [{ itemId: 'i1', name: item, type: 'service', path: '', enabled: true, cpuTimeMs: 10, diskIoBytes: 0, impactScore: 3 }],
  }],
});

let reads: ((r: Response) => void)[];
const answer = (to: ((r: Response) => void)[], i: number, r: Response) => act(async () => { to[i]!(r); });
const refresh = () => screen.getByTestId('boot-performance-refresh');

beforeEach(() => {
  reads = [];
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(() => new Promise<Response>((resolve) => { reads.push(resolve); }));
});

async function open(first: Response) {
  const user = userEvent.setup();
  render(<DeviceBootPerformanceTab deviceId="dev-1" />);
  await answer(reads, 0, first);
  return user;
}

describe('Refresh on the Boot performance tab', () => {
  it('keeps the tab and the focus while it reads, and takes no second press', async () => {
    const user = await open(boots('Item A'));
    await user.tab();
    expect(refresh()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(reads).toHaveLength(2);
    expect(screen.getAllByText('Item A')[0]).toBeInTheDocument();
    expect(refresh()).toHaveFocus();
    expect(refresh()).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(reads).toHaveLength(2);
    await answer(reads, 1, boots('Item B'));
    expect(screen.getAllByText('Item B')[0]).toBeInTheDocument();
    expect(screen.queryByText('Item A')).toBeNull();
    expect(refresh()).toHaveFocus();
  });

  it('that fails keeps the boots and says so', async () => {
    const user = await open(boots('Item A'));
    await user.tab();
    await user.keyboard('{Enter}');
    await answer(reads, 1, json({ error: 'no' }, 500));
    expect(screen.getAllByText('Item A')[0]).toBeInTheDocument();
    expect(screen.getByTestId('boot-performance-stale')).toBeInTheDocument();
    expect(refresh()).toHaveFocus();
  });
});

it('the late answer of another device is not drawn', async () => {
  const { rerender } = render(<DeviceBootPerformanceTab deviceId="dev-1" />);
  rerender(<DeviceBootPerformanceTab deviceId="dev-2" />);
  await answer(reads, 1, boots('Item of 2'));
  await answer(reads, 0, boots('Item of 1'));
  expect(screen.getAllByText('Item of 2')[0]).toBeInTheDocument();
  expect(screen.queryByText('Item of 1')).toBeNull();
});
