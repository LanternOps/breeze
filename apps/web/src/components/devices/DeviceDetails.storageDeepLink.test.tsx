/**
 * Disk space over time (#13090, contract C6): `#performance/storage` opens the
 * Performance tab with the Storage card focused, below the performance charts.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetails, { performanceSectionFromHash } from './DeviceDetails';
import type { Device } from './deviceTypes';
import {
  installAstroClientRouterStandIn,
  type ClientRouterStandIn,
} from '../../__tests__/astroClientRouterStandIn';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: fetchWithAuthMock };
});

const useExtensionSlotDescriptorsMock = vi.hoisted(() => vi.fn());
vi.mock('../extensions/ExtensionSlotHost', () => ({
  useExtensionSlotDescriptors: (...a: unknown[]) => useExtensionSlotDescriptorsMock(...a),
  default: () => <div data-testid="extension-slot-host-stub" />,
}));

vi.mock('./storage/DeviceStorageCard', () => ({
  default: ({ deviceId, focused }: { deviceId: string; focused?: boolean }) => (
    <div data-testid="device-storage-card" data-device-id={deviceId} data-focused={String(!!focused)} />
  ),
}));
vi.mock('./DevicePerformanceGraphs', () => ({
  default: () => <div data-testid="performance-graphs-stub" />,
}));
vi.mock('./DeviceAnomaliesPanel', () => ({
  default: () => <div data-testid="anomalies-panel-stub" />,
}));

const device: Device = {
  id: 'device-1',
  hostname: 'edge-01',
  os: 'windows',
  osVersion: '11',
  status: 'online',
  cpuPercent: 12,
  ramPercent: 34,
  uptimeSeconds: 3600,
  lastSeen: '2026-02-09T10:00:00.000Z',
  orgId: 'org-1',
  orgName: 'Org One',
  siteId: 'site-1',
  siteName: 'HQ',
  agentVersion: '1.0.0',
  pendingReboot: false,
  displayName: 'Edge 01',
} as Device;

const notFound = (): Response =>
  ({ ok: false, status: 404, statusText: 'NOT FOUND', json: vi.fn().mockResolvedValue({}) }) as unknown as Response;

let router: ClientRouterStandIn;

beforeEach(() => {
  window.location.hash = '';
  useExtensionSlotDescriptorsMock.mockReturnValue([]);
  fetchWithAuthMock.mockImplementation(() => Promise.resolve(notFound()));
  router = installAstroClientRouterStandIn();
});

afterEach(() => {
  router.uninstall();
  window.location.hash = '';
});

function navigate(hash: string) {
  act(() => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

describe('performanceSectionFromHash', () => {
  it.each([
    ['performance/storage', 'storage'],
    ['performance/storage&storageRange=1y', 'storage'],
    ['performance', undefined],
    ['performance&perfRange=7d', undefined],
    ['hardware/storage', undefined],
    ['performance/other', undefined],
    ['', undefined],
  ])('performanceSectionFromHash(%s) = %s', (hash, out) => {
    expect(performanceSectionFromHash(hash)).toBe(out);
  });
});

describe('DeviceDetails Storage card deep link', () => {
  it('#performance/storage opens Performance with the Storage card focused, below the charts', async () => {
    window.location.hash = '#performance/storage';
    render(<DeviceDetails device={device} />);
    const card = await screen.findByTestId('device-storage-card');
    expect(card).toHaveAttribute('data-focused', 'true');
    expect(card).toHaveAttribute('data-device-id', 'device-1');
    const graphs = screen.getByTestId('performance-graphs-stub');
    const anomalies = screen.getByTestId('anomalies-panel-stub');
    expect(graphs.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.compareDocumentPosition(anomalies) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('#performance shows the card unfocused', async () => {
    window.location.hash = '#performance';
    render(<DeviceDetails device={device} />);
    expect(await screen.findByTestId('device-storage-card')).toHaveAttribute('data-focused', 'false');
  });

  it('switching tabs and back clears the focus', async () => {
    window.location.hash = '#performance/storage';
    render(<DeviceDetails device={device} />);
    expect(await screen.findByTestId('device-storage-card')).toHaveAttribute('data-focused', 'true');
    navigate('#hardware');
    await waitFor(() => expect(screen.queryByTestId('device-storage-card')).toBeNull());
    navigate('#performance');
    expect(await screen.findByTestId('device-storage-card')).toHaveAttribute('data-focused', 'false');
  });

  it('switchTab (a tab click) clears the focus', async () => {
    window.location.hash = '#performance/storage';
    render(<DeviceDetails device={device} />);
    expect(await screen.findByTestId('device-storage-card')).toHaveAttribute('data-focused', 'true');
    // Performance sits in the "More" menu of the tab bar.
    fireEvent.click(screen.getByTestId('device-tab-more'));
    fireEvent.click(screen.getByTestId('device-tab-performance'));
    await waitFor(() =>
      expect(screen.getByTestId('device-storage-card')).toHaveAttribute('data-focused', 'false'),
    );
    expect(window.location.hash).toBe('#performance');
  });

  it('the ranges of the tab leave the address with it', async () => {
    window.location.hash = '#performance&perfRange=7d&storageRange=1y';
    render(<DeviceDetails device={device} />);
    await screen.findByTestId('device-storage-card');
    fireEvent.click(screen.getByTestId('device-tab-overview'));
    await waitFor(() => expect(screen.queryByTestId('device-storage-card')).toBeNull());
    expect(window.location.hash).not.toMatch(/perfRange|storageRange/);
  });

  it('the card is not on Overview', async () => {
    render(<DeviceDetails device={device} />);
    await screen.findAllByTestId('performance-graphs-stub');
    expect(screen.queryByTestId('device-storage-card')).toBeNull();
  });
});
