import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceSecurityStatus from './DeviceSecurityStatus';
import SecurityScanManager from './SecurityScanManager';
import ThreatList from './ThreatList';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn()
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

describe('security UI smoke', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queues a scan from SecurityScanManager', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
    const byUrl = async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('/devices/options')) {
        return makeJsonResponse({
          data: [{ id: 'dev-1', hostname: 'FIN-WS-014', displayName: null, osType: 'windows', status: 'online', siteId: 's', orgId: 'o' }],
          page: { hasMore: false, nextCursor: null, total: 1, limit: 50 }
        });
      }
      if (url.startsWith('/security/scan/')) return makeJsonResponse({ data: { id: 'scan-1' } }, true, 202);
      return makeJsonResponse({ data: [] });
    };
    fetchWithAuthMock.mockImplementation(byUrl);

    render(<SecurityScanManager />);

    await screen.findByText('FIN-WS-014');

    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[0]);
    fireEvent.click(screen.getByRole('button', { name: /start scan/i }));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/security/scan/dev-1', expect.objectContaining({ method: 'POST' }));
    });
  });

  it('loads DeviceSecurityStatus and runs quick scan', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse({ data: [{ deviceId: 'dev-1' }] }))
      .mockResolvedValueOnce(makeJsonResponse({
        data: {
          deviceId: 'dev-1',
          deviceName: 'FIN-WS-014',
          provider: { name: 'Microsoft Defender', vendor: 'Microsoft' },
          providerVersion: '1.0',
          definitionsVersion: '1.0',
          definitionsUpdatedAt: new Date().toISOString(),
          lastScanAt: new Date().toISOString(),
          lastScanType: 'quick',
          realTimeProtection: true,
          firewallEnabled: true,
          encryptionStatus: 'encrypted',
          status: 'protected',
          threatsDetected: 0
        }
      }))
      .mockResolvedValueOnce(makeJsonResponse({ data: { id: 'scan-2' } }, true, 202))
      .mockResolvedValueOnce(makeJsonResponse({ data: [{ deviceId: 'dev-1' }] }))
      .mockResolvedValueOnce(makeJsonResponse({
        data: {
          deviceId: 'dev-1',
          deviceName: 'FIN-WS-014',
          provider: { name: 'Microsoft Defender', vendor: 'Microsoft' },
          providerVersion: '1.0',
          definitionsVersion: '1.0',
          definitionsUpdatedAt: new Date().toISOString(),
          lastScanAt: new Date().toISOString(),
          lastScanType: 'quick',
          realTimeProtection: true,
          firewallEnabled: true,
          encryptionStatus: 'encrypted',
          status: 'protected',
          threatsDetected: 0
        }
      }));

    render(<DeviceSecurityStatus showAvActions />);

    await screen.findByText(/FIN-WS-014/i);
    fireEvent.click(screen.getByRole('button', { name: /quick scan/i }));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/security/scan/dev-1', expect.objectContaining({ method: 'POST' }));
    });
  });

  it('loads ThreatList and executes quarantine action', async () => {
    const threatPayload = {
      data: [
        {
          id: 'thr-1',
          deviceId: 'dev-1',
          deviceName: 'FIN-WS-014',
          name: 'Trojan:Win32/Emotet',
          category: 'trojan',
          severity: 'critical',
          status: 'active',
          detectedAt: new Date().toISOString(),
          filePath: 'C:\\malware.exe'
        }
      ]
    };

    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse(threatPayload))
      .mockResolvedValueOnce(makeJsonResponse({ data: { id: 'thr-1' } }))
      .mockResolvedValueOnce(makeJsonResponse(threatPayload));

    render(<ThreatList />);

    // ThreatList now renders both a desktop table and a mobile card list, so the
    // threat name and row checkboxes appear twice. Scope to the desktop surface.
    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    await desktop.findByText(/Trojan:Win32\/Emotet/i);

    const checkboxes = desktop.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByRole('button', { name: /quarantine selected/i }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/security/threats/thr-1/quarantine', expect.objectContaining({ method: 'POST' }));
    });
  });
});
