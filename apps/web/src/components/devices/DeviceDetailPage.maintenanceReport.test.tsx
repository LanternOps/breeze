import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetailPage from './DeviceDetailPage';
import type { Device } from './deviceTypes';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: () => vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./DeviceDetails', () => ({ default: ({ device }: { device: Device }) => <span data-testid="stored-status">{device.status}</span> }));
vi.mock('../remote/ActiveSessionsBanner', () => ({ default: () => null }));
vi.mock('./ChangeSiteModal', () => ({ default: () => null }));
vi.mock('./MoveDeviceOrgDialog', () => ({ default: () => null }));
vi.mock('./ScriptPickerModal', () => ({ default: () => null }));

const ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const mockFetch = vi.mocked(fetchWithAuth);

/** What the server has stored for the device; `null` answers with an outage. */
let stored: { status: string; seenAgoMs: number } | null;
const reads = () => mockFetch.mock.calls.filter(([url]) => url === `/devices/${ID}`).length;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function open(device: { status: string; seenAgoMs: number }) {
  stored = device;
  render(<DeviceDetailPage deviceId={ID} />);
  await pass(0);
  expect(screen.getByTestId('stored-status')).toHaveTextContent(device.status);
  expect(reads()).toBe(1);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mockFetch.mockImplementation(async (url) => {
    if (url !== `/devices/${ID}`) return Response.json({}, { status: 404 });
    if (!stored) return Response.json({}, { status: 503 });
    return Response.json({
      id: ID, hostname: 'edge-01', osType: 'windows', orgId: 'org-1', siteId: 'site-1',
      status: stored.status, lastSeenAt: new Date(Date.now() - stored.seenAgoMs).toISOString(),
    });
  });
});
afterEach(() => { vi.useRealTimers(); });

describe('the page of a device that was just put into maintenance', () => {
  it('reads the device again until it has reported, and then no more', async () => {
    await open({ status: 'maintenance', seenAgoMs: 20_000 });
    await pass(60_000);
    expect(reads()).toBe(2);
    stored = { status: 'online', seenAgoMs: 5_000 };
    await pass(60_000);
    expect(screen.getByTestId('stored-status')).toHaveTextContent('online');
    await pass(600_000);
    expect(reads()).toBe(3);
  });

  it('keeps the device and says nothing when such a read fails', async () => {
    await open({ status: 'maintenance', seenAgoMs: 20_000 });
    stored = null;
    await pass(60_000);
    expect(reads()).toBe(2);
    expect(screen.getByTestId('stored-status')).toHaveTextContent('maintenance');
    expect(showToast).not.toHaveBeenCalled();
  });

  it.each([
    ['is not connected', { status: 'maintenance', seenAgoMs: 3_600_000 }],
    ['is online', { status: 'online', seenAgoMs: 5_000 }],
  ])('reads nothing by itself for a device that %s', async (_name, device) => {
    await open(device);
    await pass(600_000);
    expect(reads()).toBe(1);
  });
});
