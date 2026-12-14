import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const preview = vi.hoisted(() => ({ available: false, settled: true }));
vi.mock('../devices/list/useDeviceListPreview', () => ({
  useDeviceListPreview: () => ({ available: preview.available, settled: preview.settled }),
}));
vi.mock('./ApplicationDevicesDrawer', () => ({
  default: (props: { softwareName: string; vendor?: string | null }) => (
    <div data-testid="new-drawer">{props.softwareName}|{props.vendor ?? ''}</div>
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
    expect(screen.getByTestId('new-drawer')).toHaveTextContent('Chrome|Google LLC');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the existing drawer when the preview is off', async () => {
    render(<DeviceDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    expect(screen.queryByTestId('new-drawer')).not.toBeInTheDocument();
    expect(await screen.findByText('Devices with Chrome')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/software-inventory/Chrome/devices'));
  });
});
