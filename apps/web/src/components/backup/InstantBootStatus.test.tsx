import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InstantBootStatus from './InstantBootStatus';
import { fetchWithAuth } from '../../stores/auth';
import { i18n, loadLocale } from '../../lib/i18n';
import { useFeaturesStore } from '../../stores/featuresStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('InstantBootStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Instant boot is a hidden feature in the feature maturity registry; these tests preview it.
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['backup_instant_boot'] });
  });

  it('links the host, and says in the language of the person that the read failed (SF3, SF9)', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ data: [{ id: 'b1', vmName: 'VM', status: 'completed', hostDeviceId: 'host-1', hostDeviceName: 'HV-01' }] }));
    const { unmount } = render(<InstantBootStatus />);
    expect(await screen.findByRole('link', { name: 'HV-01' })).toHaveAttribute('href', '/devices/host-1');
    unmount();
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    try {
      fetchMock.mockResolvedValueOnce(makeJsonResponse({}, false));
      render(<InstantBootStatus />);
      expect(await screen.findByText('Der Status der Sofortstarts konnte nicht geladen werden.')).toBeTruthy();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  it('not previewed: renders nothing and never requests the active instant boots', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [] }));

    const { container } = render(<InstantBootStatus />);

    expect(container.innerHTML).toBe('');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).not.toHaveBeenCalledWith('/backup/restore/instant-boot/active');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the empty state when there are no active instant boots', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ data: [] }));

    render(<InstantBootStatus />);

    await screen.findByText(/No active instant boots/i);
    expect(fetchMock).toHaveBeenCalledWith('/backup/restore/instant-boot/active');
    expect(screen.queryByText(/Complete Migration/i)).toBeNull();
  });

  it('renders read-only instant boot status rows and hides unsupported completion controls', async () => {
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        data: [
          {
            id: 'boot-1',
            vmName: 'Recovered VM',
            status: 'running',
            hostDeviceId: 'device-1',
            hostDeviceName: 'hyperv-01',
            syncProgress: 42,
          },
        ],
      })
    );

    render(<InstantBootStatus />);

    await waitFor(() => expect(screen.getByText('Recovered VM')).toBeTruthy());
    expect(screen.getByText(/Background sync/i)).toBeTruthy();
    expect(screen.getByText(/Migration completion controls remain hidden/i)).toBeTruthy();
    expect(screen.queryByText(/Complete Migration/i)).toBeNull();
  });

  it('shows the state in the language of the person', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: ['booting', 'running', 'completed', 'failed'].map((status) => (
      { id: status, vmName: `vm-${status}`, status, hostDeviceId: 'host-0001' })) }));
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      render(<InstantBootStatus />);
      expect(await screen.findByText('Wird gestartet')).toBeTruthy();
      for (const word of ['Wird ausgeführt', 'Abgeschlossen', 'Fehlgeschlagen']) expect(screen.getByText(word)).toBeTruthy();
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
