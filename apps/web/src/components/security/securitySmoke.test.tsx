import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceSecurityStatus from './DeviceSecurityStatus';
import SecurityScanManager from './SecurityScanManager';
import ThreatsPage from './threats/ThreatsPage';
import { exampleAnswer, exampleRow } from './threats/threatsTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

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

  it('loads the threats and quarantines one', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
    const threat = exampleRow('breeze', { title: 'Trojan:Win32/Emotet' });
    fetchWithAuthMock.mockImplementation(async (input) =>
      makeJsonResponse(String(input).startsWith('/security/findings') ? exampleAnswer([threat]) : { data: { id: threat.id } }));

    render(<ThreatsPage />);

    fireEvent.click(await within(await screen.findByTestId('findings-table')).findByRole('checkbox', { name: /Trojan:Win32\/Emotet/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Quarantine' }));
    fireEvent.click(await screen.findByTestId('threat-action-confirm'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(`/security/threats/${threat.id}/quarantine`, expect.objectContaining({ method: 'POST' }));
    });
  });
});
