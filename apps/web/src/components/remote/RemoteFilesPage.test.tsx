import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RemoteFilesPage from './RemoteFilesPage';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./FileManager', () => ({ default: () => <div data-testid="file-manager" /> }));

const DEVICE = {
  id: 'device-1', hostname: 'pc-9', displayName: 'Front desk', osType: 'windows', osVersion: '11', status: 'online',
  orgId: 'org-1', orgName: 'Contoso',
};
const answer = (body: unknown, status = 200) =>
  vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify(body), { status }));

describe('RemoteFilesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A partner's person with every right; what others see is in RemoteDeviceLine.test.tsx.
    useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] }, tokens: { accessToken: `x.${btoa('{"scope":"partner"}')}.x` } } as never);
  });

  it.each(['online', 'offline'])('names an %s device and its organization as links', async (status) => {
    answer({ ...DEVICE, status });
    render(<RemoteFilesPage deviceId="device-1" />);
    const line = await screen.findByTestId('remote-device-line');
    expect(line.querySelector('a[href="/devices/device-1"]')).toHaveTextContent('Front desk');
    expect(line.querySelector('a[href="/organizations/org-1"]')).toHaveTextContent('Contoso');
    expect(line).toHaveTextContent('pc-9');
  });

  it.each(['online', 'offline'])('names the button that goes back from an %s device', async (status) => {
    answer({ ...DEVICE, status });
    render(<RemoteFilesPage deviceId="device-1" />);
    expect(await screen.findByRole('button', { name: 'Back' })).toBeInTheDocument();
  });
});
