/**
 * Which blocks the Security tab of a device has, and which requests it sends,
 * in each combination of the two build switches: `ENABLE_ENDPOINT_AV_FEATURES`
 * (scans) and `ENABLE_EDR_INTEGRATIONS` (the EDR panel).
 */
import '@/lib/i18n';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';

const flags = vi.hoisted(() => ({ av: true, edr: true }));
vi.mock('../../lib/featureFlags', async (orig) => ({
  ...(await orig<typeof import('../../lib/featureFlags')>()),
  get ENABLE_ENDPOINT_AV_FEATURES() { return flags.av; },
  get ENABLE_EDR_INTEGRATIONS() { return flags.edr; },
}));

const sent: string[] = [];
const DEVICE = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const T = '2026-12-01T10:00:00.000Z';

const endpoint = {
  id: 'e1', orgId: ORG, connectionId: 'c1', tenantId: 't1', tenantName: null, provider: 'bitdefender', vendorEndpointId: 'v1',
  hostname: 'pc-01', fqdn: null, osPlatform: 'windows', osName: null, agentVersion: '7', health: 'healthy', online: true,
  isolationState: 'not_isolated', lastSeenAt: T, breezeDeviceId: DEVICE, deviceMatchSource: 'auto_hostname',
};
const ANSWERS: Record<string, unknown> = {
  [`/security/status/${DEVICE}`]: { data: { deviceId: DEVICE, deviceName: 'pc-01', provider: null, encryptionStatus: 'encrypted', status: 'protected', threatsDetected: 0 } },
  [`/security/encryption/devices/${DEVICE}/recovery-keys`]: { data: { device: { id: DEVICE, hostname: 'pc-01', os: 'windows' }, keys: [], accessHistory: [] } },
  '/s1/device-status': { data: { deviceId: DEVICE, active: true } },
  '/edr/security-agents/coverage': {
    summary: [], pagination: { limit: 50, offset: 0, total: 1 },
    data: [{ id: 'cov1', orgId: ORG, deviceId: DEVICE, deviceName: 'pc-01', vendor: 'huntress', state: 'gap', reasonCode: null, detail: null, lastEvaluatedAt: T, stateChangedAt: T }],
  },
  '/edr/endpoints': { data: [endpoint] },
  '/edr/actions': { data: [{ id: 'a1', action: 'scan', status: 'succeeded', requestedAt: T, requestedByName: 'Tech' }] },
};

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: async (path: string, init?: { method?: string }) => {
    sent.push(`${init?.method ?? 'GET'} ${path}`);
    const body = ANSWERS[path.split('?')[0]!] ?? { data: [], pagination: { limit: 50, offset: 0, total: 0 }, total: 0 };
    return { ok: true, status: 200, statusText: 'OK', json: async () => body } as Response;
  },
}));

import DeviceSecurityTab from './DeviceSecurityTab';

const heading = (text: string) => () => screen.queryByRole('heading', { name: text });
const BLOCKS: Record<string, () => HTMLElement | null> = {
  status: heading('Device Security Status'),
  recoveryKeys: heading('Recovery Keys'),
  tpmKey: () => screen.queryByTestId('tpm-key-panel'),
  edrPanel: () => screen.queryByTestId('device-edr-panel'),
  isolate: () => screen.queryByTestId('edr-isolate-btn'),
  release: () => screen.queryByTestId('edr-unisolate-btn'),
  s1Threats: heading('SentinelOne Threats'),
  huntressIncidents: heading('Huntress Incidents'),
  agentCoverage: () => screen.queryByTestId('device-security-agent-coverage'),
  endpointCards: () => screen.queryByTestId('device-edr-endpoint-e1'),
  actionHistory: () => screen.queryByTestId('edr-action-history'),
  fullScan: () => screen.queryByRole('button', { name: 'Run full scan' }),
  quickScan: () => screen.queryByRole('button', { name: 'Quick scan' }),
  breezeThreats: heading('Recent Threats'),
  scanHistory: heading('Recent Scans'),
};

const ALWAYS = ['status', 'recoveryKeys', 'tpmKey'];
const EDR = ['edrPanel', 'isolate', 'release', 's1Threats', 'huntressIncidents', 'agentCoverage', 'endpointCards', 'actionHistory'];
const AV = ['fullScan', 'quickScan', 'breezeThreats', 'scanHistory'];

const ALWAYS_READS = [
  `GET /security/status/${DEVICE}`,
  `GET /security/encryption/devices/${DEVICE}/recovery-keys`,
  `GET /devices/${DEVICE}/tpm-baseline`,
];
const EDR_READS = [
  `GET /s1/device-status?orgId=${ORG}&deviceId=${DEVICE}`,
  `GET /edr/security-agents/coverage?orgId=${ORG}&deviceId=${DEVICE}&limit=50`,
  `GET /edr/endpoints?orgId=${ORG}&deviceId=${DEVICE}&state=linked`,
  `GET /edr/actions?deviceId=${DEVICE}&limit=10`,
  `GET /s1/threats?limit=50&orgId=${ORG}&deviceId=${DEVICE}`,
  `GET /huntress/incidents?limit=50&orgId=${ORG}&deviceId=${DEVICE}`,
  `GET /edr/detections?orgId=${ORG}&deviceId=${DEVICE}&status=open&limit=50`,
];
const AV_READS = [`GET /security/threats/${DEVICE}?limit=10`, `GET /security/scans/${DEVICE}?limit=10`];

const settle = async () => {
  let seen = -1;
  for (let i = 0; i < 30 && (seen !== sent.length || i < 5); i += 1) {
    seen = sent.length;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
};

beforeEach(() => {
  sent.length = 0;
  window.history.replaceState(null, '', `/devices/${DEVICE}#security`);
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false } as never);
});
afterEach(() => {
  cleanup();
  useAuthStore.setState({ user: null } as never);
  Object.assign(flags, { av: true, edr: true });
});

describe('the Security tab of a device', () => {
  it.each([
    { av: true, edr: true, blocks: [...ALWAYS, ...EDR, ...AV], reads: [...ALWAYS_READS, ...EDR_READS, ...AV_READS] },
    { av: true, edr: false, blocks: [...ALWAYS, ...AV], reads: [...ALWAYS_READS, ...AV_READS] },
    { av: false, edr: true, blocks: [...ALWAYS, ...EDR], reads: [...ALWAYS_READS, ...EDR_READS] },
    { av: false, edr: false, blocks: ALWAYS, reads: ALWAYS_READS },
  ])('scans $av, EDR $edr: its blocks and its requests', async ({ av, edr, blocks, reads }) => {
    Object.assign(flags, { av, edr });
    render(<DeviceSecurityTab deviceId={DEVICE} orgId={ORG} />);
    await settle();
    expect(Object.keys(BLOCKS).filter((name) => BLOCKS[name]!() !== null)).toEqual(Object.keys(BLOCKS).filter((name) => blocks.includes(name)));
    expect([...sent].sort()).toEqual([...reads].sort());
  });
});
