/**
 * The device header's "Backup running" check names the device's own
 * organization (#13852): with the switcher on "All organizations" the request
 * carried none, and the backup jobs route answers 400 without one.
 */
import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetails from './DeviceDetails';
import type { Device } from './deviceTypes';
import { applyOrgId, fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return {
    ...actual,
    fetchWithAuth: vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'NOT FOUND',
      json: vi.fn().mockResolvedValue({}),
    }),
  };
});

vi.mock('../extensions/ExtensionSlotHost', () => ({
  useExtensionSlotDescriptors: () => [],
  default: () => null,
}));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const device = {
  id: 'device-1',
  hostname: 'edge-01',
  os: 'windows',
  osVersion: '11',
  status: 'online',
  cpuPercent: 12,
  ramPercent: 34,
  uptimeSeconds: 3600,
  lastSeen: '2026-02-09T10:00:00.000Z',
  orgId: 'org-b',
  orgName: 'Org B',
  siteId: 'site-1',
  siteName: 'HQ',
  agentVersion: '1.0.0',
  pendingReboot: false,
  displayName: 'Edge 01',
} as Device;

const RUNNING = '/backup/jobs?deviceId=device-1&status=running';

describe('DeviceDetails backup activity check', () => {
  beforeEach(() => {
    vi.mocked(fetchWithAuth).mockClear();
    useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
  });

  it('carries the device organization when the switcher is on All organizations', async () => {
    render(<DeviceDetails device={device} />);
    await waitFor(() => expect(vi.mocked(fetchWithAuth).mock.calls.some(([url]) => url === RUNNING)).toBe(true));
    const [url, init] = vi.mocked(fetchWithAuth).mock.calls.find(([u]) => u === RUNNING)!;
    // What fetchWithAuth sends with no organization in the switcher.
    const sent = applyOrgId(url, { ...(init as { orgIdOverride?: string }), ambient: null });
    expect(new URLSearchParams(sent.split('?')[1]).get('orgId')).toBe('org-b');
  });
});
