/**
 * A device record stays open while the header stands on another organization or
 * on "All organizations". Every request of its tabs names the device's own
 * organization; one that does not, asks for the wrong customer or is refused.
 *
 * This drives the real `fetchWithAuth`, which adds the header's organization,
 * and looks at the addresses that go out.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetails, { type CoreTab } from './DeviceDetails';
import type { Device } from './deviceTypes';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

vi.mock('../extensions/ExtensionSlotHost', () => ({
  useExtensionSlotDescriptors: () => [],
  default: () => null,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn(), loginPathWithNext: () => '/login' }));

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ORG = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG = '33333333-3333-4333-8333-333333333333';

const device = {
  id: DEVICE_ID,
  agentId: 'agent-1',
  hostname: 'edge-01',
  displayName: 'Edge 01',
  os: 'windows',
  osVersion: '11',
  status: 'online',
  cpuPercent: 12,
  ramPercent: 34,
  uptimeSeconds: 3600,
  lastSeen: new Date().toISOString(),
  orgId: DEVICE_ORG,
  orgName: 'Device Org',
  siteId: '44444444-4444-4444-8444-444444444444',
  siteName: 'HQ',
  agentVersion: '1.0.0',
  pendingReboot: false,
  linkGroupId: '55555555-5555-4555-8555-555555555555',
  hostsWorkloads: true,
} as unknown as Device;

/** One entry per tab: a new tab does not compile until it stands here. */
const TABS: Record<CoreTab, true> = {
  overview: true, details: true, hardware: true, software: true, patches: true, vulnerabilities: true,
  security: true, management: true, 'effective-config': true, onedrive: true, alerts: true, anomalies: true,
  scripts: true, performance: true, eventlog: true, topology: true, monitoring: true, compliance: true,
  activities: true, connections: true, filesystem: true, 'ip-history': true, 'change-history': true,
  'boot-performance': true, playbooks: true, peripherals: true, workloads: true, 'system-restore': true,
  backup: true, 'linked-profiles': true, tickets: true, 'operator-tasks': true,
};

/** Requests that belong to no organization: the device names itself, or the read is the user's, the partner's or the product's. */
const NAMES_NO_ORG: readonly RegExp[] = [
  new RegExp(`^/devices/${DEVICE_ID}(/|$)`),
  new RegExp(`^/onedrive/devices/${DEVICE_ID}/state$`),
  /^\/(auth|users\/me|extensions|config$|config\/preview-features|config\/features|partner\/me|orgs\/partners|orgs\/organizations|system|ticket-config$)(\/|$)/,
];

interface Sent { method: string; path: string; orgId: string | null }
let sent: Sent[] = [];

/** Just enough of an answer for the parts that read on after a first one. */
function answer(path: string): unknown {
  if (path === `/devices/${DEVICE_ID}`) return { ...device, osType: 'windows' };
  if (path === '/config/ml-feature-flags') return { mlFeatureFlags: {} };
  if (path === `/devices/${DEVICE_ID}/billing`) return { lines: [] };
  if (path === `/devices/${DEVICE_ID}/hardware-health`) return { error: 'no_hardware_health' };
  if (path === `/configuration-policies/effective/${DEVICE_ID}`) return { features: {}, inheritanceChain: [] };
  if (path.endsWith('/recovery-keys')) return { data: { device: { os: 'windows' }, keys: [], accessHistory: [] } };
  if (path === `/backup/status/${DEVICE_ID}`) return { data: { protected: true, activeJobs: [] } };
  return { data: [] };
}

const wrong = () => sent
  .filter((r) => !NAMES_NO_ORG.some((pattern) => pattern.test(r.path)))
  .filter((r) => r.orgId !== DEVICE_ORG)
  .map((r) => `${r.method} ${r.path} asked for ${r.orgId ?? 'no organization'}`);

beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    sent.push({ method: init?.method ?? 'GET', path, orgId: url.searchParams.get('orgId') });
    return new Response(JSON.stringify(answer(path)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  useAuthStore.setState({
    // Every right: a tab without one is not there, and its link opens the overview.
    user: { id: 'user-1', email: 'tech@example.com', name: 'Tech', mfaEnabled: false, permissions: [{ resource: '*', action: '*' }] } as never,
    tokens: { accessToken: 'token', expiresInSeconds: 3600 } as never,
    isAuthenticated: true,
    isLoading: false,
  });
});

afterEach(() => {
  cleanup();
  window.location.hash = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const HEADERS = [
  { name: 'another organization', state: { currentOrgId: OTHER_ORG, allOrgs: false } },
  { name: 'All organizations', state: { currentOrgId: null, allOrgs: true } },
] as const;

/** Lazy parts and reads that follow a first answer. */
async function settle(): Promise<void> {
  let seen = -1;
  for (let i = 0; i < 40 && (seen !== sent.length || i < 6); i += 1) {
    seen = sent.length;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
  }
}

describe.each(HEADERS)('the record of a device, with $name in the header', ({ state }) => {
  beforeEach(() => {
    useOrgStore.setState({ ...state, organizationsLoaded: true, error: null } as never);
  });

  it.each(Object.keys(TABS))('the %s tab asks for the device\'s organization', async (tab) => {
    window.location.hash = tab;
    render(<DeviceDetails device={device} />);
    await settle();
    expect(window.location.hash).toMatch(new RegExp(`^#${tab}\\b`));
    expect(sent.length).toBeGreaterThan(0);
    expect(wrong()).toEqual([]);
  });
});

describe('the actions of the record', () => {
  beforeEach(() => {
    useOrgStore.setState({ currentOrgId: OTHER_ORG, allOrgs: false, organizationsLoaded: true, error: null } as never);
  });

  it('starts a backup in the device\'s organization', async () => {
    window.location.hash = 'backup';
    render(<DeviceDetails device={device} />);
    await settle();
    fireEvent.click(await screen.findByRole('button', { name: 'Run backup now' }));
    await waitFor(() => expect(sent).toContainEqual({ method: 'POST', path: `/backup/jobs/run/${DEVICE_ID}`, orgId: DEVICE_ORG }));
    expect(wrong()).toEqual([]);
  });
});
