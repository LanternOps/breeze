import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceBootPerformanceTab from './DeviceBootPerformanceTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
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
const NONE = () => json({ boots: [], summary: null });

let reads: ((r: Response) => void)[];
let posts: ((r: Response) => void)[];
const answer = (to: ((r: Response) => void)[], i: number, r: Response) => act(async () => { to[i]!(r); });
const refresh = () => screen.getByTestId('boot-performance-refresh');
const collect = () => screen.getByTestId('boot-performance-collect');

beforeEach(() => {
  reads = [];
  posts = [];
  vi.mocked(fetchWithAuth).mockReset().mockImplementation((_url, init) => new Promise<Response>((resolve) => {
    (init?.method === 'POST' ? posts : reads).push(resolve);
  }));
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

describe('Collect now', () => {
  it('keeps the focus while it runs, takes no second press, and says the result once', async () => {
    const user = await open(boots('Item A'));
    const region = screen.getByTestId('boot-performance-notice');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    await user.tab();
    await user.tab();
    expect(collect()).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    expect(posts).toHaveLength(1);
    expect(collect()).toHaveAttribute('aria-disabled', 'true');
    expect(collect()).toHaveFocus();
    await answer(posts, 0, json({}));
    expect(screen.getByTestId('boot-performance-notice')).toBe(region);
    expect(region).toHaveTextContent('Boot metrics collection triggered.');
    expect(reads).toHaveLength(2);
    expect(collect()).toHaveFocus();
    await answer(reads, 1, boots('Item B'));
    expect(collect()).toHaveFocus();
    expect(screen.getAllByText('Item B')[0]).toBeInTheDocument();
  });

  it('that is refused says why, reads nothing and keeps the focus', async () => {
    const user = await open(boots('Item A'));
    collect().focus();
    await user.keyboard('{Enter}');
    await answer(posts, 0, json({ error: 'The device is offline' }, 409));
    expect(screen.getByTestId('boot-performance-notice')).toHaveTextContent('The device is offline');
    expect(reads).toHaveLength(1);
    expect(collect()).toHaveFocus();
    expect(collect()).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('on the empty tab goes on to the same button once there are boots', async () => {
    const user = await open(NONE());
    expect(screen.getByTestId('boot-performance-empty')).toBeInTheDocument();
    await user.tab();
    await user.keyboard('{Enter}');
    await answer(posts, 0, json({}));
    await answer(reads, 1, boots('Item A'));
    expect(screen.queryByTestId('boot-performance-empty')).toBeNull();
    await waitFor(() => expect(collect()).toHaveFocus());
  });

  it('of one device says nothing on the tab of another', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<DeviceBootPerformanceTab deviceId="dev-1" />);
    await answer(reads, 0, boots('Item A'));
    collect().focus();
    await user.keyboard('{Enter}');
    rerender(<DeviceBootPerformanceTab deviceId="dev-2" />);
    await answer(reads, 1, boots('Item of 2'));
    await answer(posts, 0, json({ error: 'The device is offline' }, 409));
    expect(screen.getByTestId('boot-performance-notice')).toBeEmptyDOMElement();
    expect(collect()).not.toHaveAttribute('aria-disabled', 'true');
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
