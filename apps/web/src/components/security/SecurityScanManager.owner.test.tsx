/** Which customer the device of a scan belongs to. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { answer, serve, type Handler } from './readStatesTestKit';
import SecurityScanManager from './SecurityScanManager';

const north = 'Association of Independent Municipal Waterworks, Northern Region';
const south = 'Association of Independent Municipal Waterworks, Southern Region';
const device = (id: string, orgId: string) => ({ id, hostname: 'FRONTDESK-01', displayName: null, osType: 'windows', status: 'online', siteId: 's', siteName: 'Main Office', orgId });

function show(orgNames: string[], scan: Handler = () => answer({ id: 's1' })) {
  useOrgStore.setState({ currentOrgId: null, organizations: orgNames.map((name, index) => ({ id: `o${index + 1}`, name })) } as never);
  serve(fetchWithAuth, {
    '/devices/options': () => answer({
      data: [device('d1', 'o1'), device('d2', orgNames.length > 1 ? 'o2' : 'o1')],
      page: { hasMore: false, nextCursor: null, total: 2, limit: 50 },
    }),
    '/security/scan/': scan,
  });
  render(<SecurityScanManager />);
}

beforeEach(() => {
  window.location.hash = '';
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
});

describe('whose device a scan is for', () => {
  it('names the one chosen device with its customer above "Start scan", and says no name for two', async () => {
    show([north, south]);
    const boxes = await screen.findAllByRole('checkbox', { name: /FRONTDESK-01/ });
    expect(screen.queryByTestId('scan-chosen-device')).toBeNull();
    fireEvent.click(boxes[1]!);
    await waitFor(() => expect(screen.getByTestId('scan-chosen-device')).toHaveTextContent(`FRONTDESK-01 (${south})`));
    fireEvent.click(boxes[0]!);
    await waitFor(() => expect(screen.queryByTestId('scan-chosen-device')).toBeNull());
  });

  it('names the customer of each device in the list of started scans', async () => {
    show([north, south], () => new Promise<Response>(() => {}));
    for (const box of await screen.findAllByRole('checkbox', { name: /FRONTDESK-01/ })) fireEvent.click(box);
    const start = screen.getByRole('button', { name: 'Start scan' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    expect(await screen.findByText(`FRONTDESK-01 (${north})`)).toBeInTheDocument();
    expect(screen.getByText(`FRONTDESK-01 (${south})`)).toBeInTheDocument();
  });

  it('with one customer names the device alone', async () => {
    show([north]);
    fireEvent.click((await screen.findAllByRole('checkbox', { name: /FRONTDESK-01/ }))[0]!);
    await waitFor(() => expect(screen.getByTestId('scan-chosen-device').textContent).toBe('FRONTDESK-01'));
  });
});
