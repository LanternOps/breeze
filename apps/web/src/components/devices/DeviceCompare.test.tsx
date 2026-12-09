import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceCompare from './DeviceCompare';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { isFeatureVisibleForPage } from '../../lib/featureMaturity.server';
import { resetPartnerPreviewsCache, setPartnerPreviewsSignedIn } from '../../lib/partnerPreviewsCache';
import { PREVIEW_HINT_COOKIE, clearPreviewHintCookie } from '../../lib/previewHintCookie';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

// The shipped previewable list may not hold device_compare yet; these cases cover the page once it does.
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['asset_circuits', 'device_compare'] as const),
  };
});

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

  describe('a hand-edited preview hint', () => {
    afterEach(() => {
      clearPreviewHintCookie();
      setPartnerPreviewsSignedIn(false);
      vi.unstubAllEnvs();
    });

    it('a hand-edited hint with no grant: the compare page mounts the not-found panel and DeviceCompare sends no request', async () => {
      // Partner B is signed in with no grant, and the server previews nothing.
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
      setPartnerPreviewsSignedIn(true);
      resetPartnerPreviewsCache();
      useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [], serverPreviewFeatures: [], partnerPreviews: [] });
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/config') return response({ previewFeatures: [] });
        if (url === '/config/preview-features') return response({ previewFeatures: [], partnerPreviews: [] });
        return response({ data: [] });
      });
      // The hint was edited by hand to list device_compare.
      document.cookie = `${PREVIEW_HINT_COOKIE}=device_compare; Path=/; SameSite=Lax`;
      const astroCookies = {
        get: (name: string) => {
          const part = document.cookie.split('; ').find((c) => c.startsWith(`${name}=`));
          return part ? { value: part.slice(name.length + 1) } : undefined;
        },
      };

      // The web server serves the page shell on the hint alone...
      expect(isFeatureVisibleForPage('device_compare', astroCookies)).toBe(true);
      // ...and the island decides from the server's answers.
      render(<DeviceCompare />);
      expect(await screen.findByTestId('feature-gate-not-found')).toBeInTheDocument();
      await waitFor(() => expect(useFeaturesStore.getState().partnerPreviewsSettled).toBe(true));
      expect(screen.queryByRole('navigation')).toBeNull();
      const urls = fetchMock.mock.calls.map(([input]) => String(input)).sort();
      expect(urls).toEqual(['/config', '/config/preview-features']);
    });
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
