import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const preview = vi.hoisted(() => ({ available: false, settled: true }));
vi.mock('../devices/list/useDeviceListPreview', () => ({
  useDeviceListPreview: () => ({ available: preview.available, settled: preview.settled }),
}));
vi.mock('./ApplicationDevicesDrawer', () => ({
  default: (props: { softwareName: string; vendor?: string | null; siteId?: string }) => (
    <div data-testid="new-drawer">{props.softwareName}|{props.vendor ?? ''}|site:{props.siteId ?? 'none'}</div>
  ),
}));
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchMock }));

import DeviceDrawer from './DeviceDrawer';

const okEmpty = () =>
  ({ ok: true, status: 200, json: async () => ({ data: [], pagination: { total: 0 } }) }) as unknown as Response;

describe('DeviceDrawer gate', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(okEmpty());
    preview.available = false;
    preview.settled = true;
  });

  it('reads nothing until the preview answer is known', () => {
    preview.settled = false;
    render(<DeviceDrawer softwareName="Chrome" onClose={() => {}} />);
    expect(screen.queryByTestId('new-drawer')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('mounts the shared device list drawer when the preview is on, with no legacy read', () => {
    preview.available = true;
    render(<DeviceDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    expect(screen.getByTestId('new-drawer')).toHaveTextContent('Chrome|Google LLC|site:none');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the existing drawer when the preview is off', async () => {
    render(<DeviceDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    expect(screen.queryByTestId('new-drawer')).not.toBeInTheDocument();
    expect(await screen.findByText('Devices with Chrome')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/software-inventory/Chrome/devices'));
  });

  describe('on one site (#14521)', () => {
    const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    it('the drawer request carries siteId', async () => {
      render(<DeviceDrawer softwareName="Chrome" vendor="Google LLC" siteId={SITE} onClose={() => {}} />);
      await screen.findByText('Devices with Chrome');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://x');
      expect(url.pathname).toBe('/software-inventory/Chrome/devices');
      expect(url.searchParams.get('siteId')).toBe(SITE);
      expect(url.searchParams.get('vendor')).toBe('Google LLC');
    });

    it('without a site the request carries none', async () => {
      render(<DeviceDrawer softwareName="Chrome" onClose={() => {}} />);
      await screen.findByText('Devices with Chrome');
      expect(String(fetchMock.mock.calls[0][0])).not.toContain('siteId');
    });

    it.each([403, 404])('a %i shows the no-access state, not "no devices"', async (status) => {
      fetchMock.mockResolvedValue({ ok: false, status, json: async () => ({ error: 'x' }) } as unknown as Response);
      render(<DeviceDrawer softwareName="Chrome" siteId={SITE} onClose={() => {}} />);
      expect(await screen.findByTestId('software-drawer-site-error')).toBeInTheDocument();
      expect(screen.queryByText(/no devices found/i)).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('passes the site to the shared device list drawer', () => {
      preview.available = true;
      render(<DeviceDrawer softwareName="Chrome" siteId={SITE} onClose={() => {}} />);
      expect(screen.getByTestId('new-drawer')).toHaveTextContent(`site:${SITE}`);
    });
  });
});
