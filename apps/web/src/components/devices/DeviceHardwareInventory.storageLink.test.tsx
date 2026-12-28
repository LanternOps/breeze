import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DeviceHardwareInventory from './DeviceHardwareInventory';
import {
  installAstroClientRouterStandIn,
  type ClientRouterStandIn,
} from '../../__tests__/astroClientRouterStandIn';

vi.mock('./AssetCircuitCard', () => ({ default: () => null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async (url: string) =>
    new Response(
      JSON.stringify(
        url.endsWith('/hardware-health')
          ? { error: 'no_hardware_health' }
          : {
              cpuModel: 'CPU model',
              networkAdapters: [],
              disks: [{ name: 'C:', sizeGb: 200, usedGb: 150, health: 'healthy' }],
            },
      ),
      { status: 200 },
    ),
  ),
}));

let router: ClientRouterStandIn;
beforeEach(() => {
  window.location.hash = '';
  router = installAstroClientRouterStandIn();
});
afterEach(() => {
  router.uninstall();
  window.location.hash = '';
});

// Disk space over time (#13090): the Hardware tab's disk list links to the
// Storage card on the Performance tab (contract C6).
it('the Disk Drives card links to the Storage card', async () => {
  render(<DeviceHardwareInventory deviceId="22222222-2222-4222-8222-222222222222" />);
  const link = await screen.findByTestId('hardware-disks-storage-link');
  expect(link).toHaveAttribute('href', '#performance/storage');
  expect(link).toHaveTextContent('Storage history');
  await userEvent.click(link);
  expect(window.location.hash).toBe('#performance/storage');
  expect(router.intercepted).toHaveLength(0);
});
