import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceCompare from './DeviceCompare';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

// The page is a hidden feature: every case below covers it once previewed, except the gate cases.
beforeEach(() => {
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['device_compare'] });
});
const response = (payload: unknown): Response => ({
  ok: true,
  status: 200,
  json: vi.fn().mockResolvedValue(payload),
}) as unknown as Response;

describe('DeviceCompare feature gate', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(response({ data: [] }));
  });

  it('renders the not-found panel and requests nothing while hidden', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    render(<DeviceCompare />);
    expect(await screen.findByTestId('feature-gate-not-found')).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).toBeNull(); // no Devices / Compare trail over the not-found panel
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders nothing and requests nothing while /config is still loading', () => {
    useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [] });
    const { container } = render(<DeviceCompare />);
    expect(container.innerHTML).toBe('');
    // Only the /config read that settles the gate may go out.
    expect(fetchMock.mock.calls.every(([input]) => String(input) === '/config')).toBe(true);
  });
});

describe('DeviceCompare option source', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input) => {
      if (String(input).startsWith('/devices/options?')) return response({
        data: [{ id: 'device-1', hostname: 'zzz-compare-device', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }],
        page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
      });
      return response({ data: [] });
    });
  });

  it('loads comparison choices from the server option contract', async () => {
    render(<DeviceCompare />);
    expect(await screen.findByText('zzz-compare-device')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith('/devices/options?'))).toBe(true);
    expect(fetchMock.mock.calls.some(([input]) => /^\/devices(?:\?|$)/.test(String(input)))).toBe(false);
  });
});

describe('DeviceCompare metrics time-range select accessible name (#7156)', () => {
  beforeEach(() => {
    // The component reads/writes `?ids=` via window.history on mount/selection
    // change, and jsdom's window.location persists across tests in this file —
    // reset it so a prior test's single-device selection doesn't leak in and
    // short-circuit this test's two-device auto-select.
    window.history.replaceState({}, '', '/');
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/devices/options?')) return response({
        data: [
          { id: 'device-1', hostname: 'device-a', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null },
          { id: 'device-2', hostname: 'device-b', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null },
        ],
        page: { nextCursor: null, returned: 2, total: 2, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
      });
      if (url.startsWith('/devices/device-1') || url.startsWith('/devices/device-2')) {
        return response({ data: { id: url.includes('device-1') ? 'device-1' : 'device-2', hostname: 'device', osType: 'windows', status: 'online' } });
      }
      return response({ data: [] });
    });
  });

  it('gives the metrics time-range select a real accessible name once two devices auto-select', async () => {
    render(<DeviceCompare />);
    expect(await screen.findByRole('combobox', { name: 'Time range' })).toBeInTheDocument();
  });
});
