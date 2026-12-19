import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('./DeviceDrawer', () => ({
  default: (props: { softwareName: string; vendor?: string | null; onClose: () => void }) => (
    <div data-testid="drawer">
      {props.softwareName}|{props.vendor ?? ''}
      <button type="button" onClick={props.onClose}>close-drawer</button>
    </div>
  ),
}));

import SoftwareInventory from './SoftwareInventory';

const row = { name: 'Chrome', vendor: 'Google LLC', deviceCount: 3, versions: [], firstSeen: null, lastSeen: null, policyStatus: 'no_policy' };

describe('SoftwareInventory drawer state in the hash', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [row], pagination: { total: 1 } }),
    } as unknown as Response);
    window.history.replaceState(null, '', '/software#inventory');
  });

  it('writes the open application to the hash and removes it on close', async () => {
    render(<SoftwareInventory />);
    fireEvent.click(await screen.findByRole('button', { name: 'Chrome' }));
    expect(screen.getByTestId('drawer')).toHaveTextContent('Chrome|Google LLC');
    expect(window.location.hash).toBe('#inventory&app=Chrome&vendor=Google%20LLC');
    fireEvent.click(screen.getByText('close-drawer'));
    await waitFor(() => expect(screen.queryByTestId('drawer')).not.toBeInTheDocument());
    expect(window.location.hash).toBe('#inventory');
  });

  it('opens the drawer from a link', async () => {
    window.history.replaceState(null, '', '/software#inventory&app=Edge');
    render(<SoftwareInventory />);
    expect(await screen.findByTestId('drawer')).toHaveTextContent('Edge|');
  });
});
