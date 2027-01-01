import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import DeviceIpHistoryTab from './DeviceIpHistoryTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

function entry(index: number) {
  return {
    id: `ip-${index}`,
    interfaceName: 'eth0',
    ipAddress: `192.0.2.${index}`,
    ipType: 'ipv4',
    assignmentType: 'dhcp',
    macAddress: null,
    subnetMask: '255.255.255.0',
    gateway: '192.0.2.1',
    dnsServers: [],
    firstSeen: '2026-12-01T00:00:00Z',
    lastSeen: '2026-12-02T00:00:00Z',
    isActive: true,
    deactivatedAt: null,
  };
}

describe('DeviceIpHistoryTab pagination (#14188)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives the previous and next page buttons accessible names', async () => {
    // PAGE_SIZE is 25, so 26 entries render the pagination controls.
    const data = Array.from({ length: 26 }, (_, index) => entry(index + 1));
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ deviceId: 'device-1', count: data.length, data }),
    } as unknown as Response);

    render(<DeviceIpHistoryTab deviceId="device-1" />);

    expect(await screen.findByRole('button', { name: 'Previous page' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'First Seen' })).toHaveAttribute('aria-sort', 'descending');
  });
});
