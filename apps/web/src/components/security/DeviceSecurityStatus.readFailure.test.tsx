import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth: fetchMock }));

import DeviceSecurityStatus from './DeviceSecurityStatus';

const EMPTY = 'No device security data available.';
const respond = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const device = (deviceId: string, deviceName: string) => ({
  data: {
    deviceId, deviceName, provider: { name: 'Defender', vendor: 'Microsoft' }, providerVersion: '1', definitionsVersion: '1',
    definitionsUpdatedAt: null, lastScanAt: null, lastScanType: null, realTimeProtection: true, firewallEnabled: true,
    encryptionStatus: 'encrypted', status: 'protected', threatsDetected: 0,
  },
});

describe('DeviceSecurityStatus, failed read', () => {
  beforeEach(() => { fetchMock.mockReset(); });

  it.each([
    ['a 500', () => Promise.resolve(respond(500))],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says %s in place of the empty text, and Retry shows the status', async (_name, fail) => {
    fetchMock.mockImplementationOnce(fail);
    render(<DeviceSecurityStatus deviceId="dev-1" />);
    const error = await screen.findByTestId('device-security-status-error');
    expect(error).toHaveTextContent('The security status of this device could not be loaded');
    expect(screen.queryByText(EMPTY)).toBeNull();

    fetchMock.mockResolvedValueOnce(respond(200, device('dev-1', 'PC-01')));
    const retry = screen.getByTestId('device-security-status-error-retry');
    retry.focus();
    fireEvent.click(retry);
    // The loading state replaces the button: there is no second press.
    expect(screen.queryByTestId('device-security-status-error-retry')).toBeNull();
    expect(await screen.findByText('PC-01')).toBeInTheDocument();
    expect(screen.queryByTestId('device-security-status-error')).toBeNull();
    await waitFor(() => expect(document.activeElement).toHaveTextContent('Device Security Status'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('says a refusal without Retry', async () => {
    fetchMock.mockResolvedValue(respond(403));
    render(<DeviceSecurityStatus deviceId="dev-1" />);
    expect(await screen.findByTestId('device-security-status-denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it('keeps the empty text for a read that worked and brought nothing', async () => {
    fetchMock.mockResolvedValue(respond(200, { data: null }));
    render(<DeviceSecurityStatus deviceId="dev-1" />);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
  });

  // The server answers 404 for a decommissioned device, whose record still has the Security tab.
  it('a device without a status record (404) has no data, which is no fault', async () => {
    fetchMock.mockResolvedValue(respond(404, { error: 'Device not found' }));
    render(<DeviceSecurityStatus deviceId="dev-1" />);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    expect(screen.queryByTestId('device-security-status-error')).toBeNull();
  });

  it('never shows the status of another device, also when its answer comes late', async () => {
    let answerFirst: (res: Response) => void = () => {};
    fetchMock.mockImplementation((url: string) =>
      url.endsWith('dev-1')
        ? new Promise<Response>((resolve) => { answerFirst = resolve; })
        : Promise.resolve(respond(500)));
    const { rerender } = render(<DeviceSecurityStatus deviceId="dev-1" />);
    rerender(<DeviceSecurityStatus deviceId="dev-2" />);
    await screen.findByTestId('device-security-status-error');
    await act(async () => { answerFirst(respond(200, device('dev-1', 'PC-01'))); });
    expect(screen.queryByText('PC-01')).toBeNull();
    expect(screen.getByTestId('device-security-status-error')).toBeInTheDocument();
  });
});
