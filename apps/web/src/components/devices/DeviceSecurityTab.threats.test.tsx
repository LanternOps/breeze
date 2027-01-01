/**
 * The threat list beside the other blocks of a device's Security tab, and its
 * place in the address of the device record.
 */
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { _forgetSentActionsForTests } from '../security/threats/findingActions';
import { filterOf } from '../security/threats/findingFilters';
import { EXAMPLE_DEVICE, EXAMPLE_ORG, exampleAnswer, exampleDetail, exampleRow } from '../security/threats/threatsTestKit';
import type { Device } from './deviceTypes';

vi.mock('../../lib/featureFlags', async (orig) => ({
  ...(await orig<typeof import('../../lib/featureFlags')>()),
  ENABLE_ENDPOINT_AV_FEATURES: true,
  ENABLE_EDR_INTEGRATIONS: true,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn(async () => undefined) }));
vi.mock('../extensions/ExtensionSlotHost', () => ({ useExtensionSlotDescriptors: () => [], default: () => null }));

const DEVICE = EXAMPLE_DEVICE.id;
const ORG = EXAMPLE_ORG.id;
const T = '2026-12-01T10:00:00.000Z';
const BREEZE = exampleRow('breeze');

type Reply = { status: number; body: unknown } | Promise<never>;
const sent: Array<{ method: string; path: string; search: string; body?: string }> = [];
const server = {
  action: null as Promise<void> | null,
  findings: (): Reply => ({ status: 200, body: exampleAnswer([BREEZE]) }),
};
const ANSWERS: Record<string, unknown> = {
  [`/devices/${DEVICE}`]: { id: DEVICE, hostname: 'pc-01', osType: 'windows' },
  '/security/status': { data: { deviceId: DEVICE, deviceName: 'pc-01', provider: null, definitionsUpdatedAt: null, lastScanAt: null, realTimeProtection: true, firewallEnabled: true, encryptionStatus: 'encrypted', status: 'protected', threatsDetected: 0 } },
  [`/security/status/${DEVICE}`]: { data: { deviceId: DEVICE, deviceName: 'pc-01', provider: null, definitionsUpdatedAt: null, lastScanAt: null, realTimeProtection: true, firewallEnabled: true, encryptionStatus: 'encrypted', status: 'protected', threatsDetected: 0 } },
  [`/security/findings/breeze/${BREEZE.id}`]: { data: exampleDetail(BREEZE) },
  '/config/ml-feature-flags': { mlFeatureFlags: {} },
  [`/devices/${DEVICE}/hardware-health`]: { error: 'no_hardware_health' },
  [`/security/encryption/devices/${DEVICE}/recovery-keys`]: { data: { device: { id: DEVICE, hostname: 'pc-01', os: 'windows' }, keys: [], accessHistory: [] } },
  [`/security/scans/${DEVICE}`]: { data: [{ id: 'scan-1', scanType: 'quick', status: 'queued', startedAt: null, finishedAt: null, threatsFound: 0, queueExpiresAt: T }] },
  '/s1/device-status': { data: { deviceId: DEVICE, active: true } },
  '/edr/security-agents/coverage': { summary: [], data: [], pagination: { limit: 50, offset: 0, total: 0 } },
  '/edr/endpoints': { data: [{ id: 'e1', orgId: ORG, connectionId: 'c1', provider: 'bitdefender', hostname: 'pc-01', health: 'healthy', online: true, isolationState: 'not_isolated', lastSeenAt: T }] },
  '/edr/actions': { data: [{ id: 'a1', action: 'scan', status: 'succeeded', requestedAt: T, requestedByName: 'Tech' }] },
};
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: async (path: string, init: { method?: string; body?: string; beforeSend?(): void; onAnswer?(status: number): void } = {}) => {
    const url = new URL(path, 'http://x');
    sent.push({ method: init.method ?? 'GET', path: url.pathname, search: url.search, body: init.body });
    init.beforeSend?.();
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (init.method === 'POST') await server.action;
    const reply = url.pathname === '/security/findings' ? await server.findings()
      : url.pathname === '/incidents' ? { status: 201, body: { id: 'incident-1' } }
        : init.method === 'POST' ? { status: 200, body: { data: { id: url.pathname.split('/')[3] } } }
        : { status: 200, body: ANSWERS[url.pathname] ?? { data: [] } };
    init.onAnswer?.(reply.status);
    return { ok: reply.status < 400, status: reply.status, statusText: '', json: async () => reply.body } as Response;
  },
}));

import DeviceDetails from './DeviceDetails';
import DeviceSecurityTab from './DeviceSecurityTab';

const settle = async () => {
  let seen = -1;
  for (let i = 0; i < 40 && (seen !== sent.length || i < 6); i += 1) {
    seen = sent.length;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
};
const count = (path: string) => sent.filter((each) => each.path === path).length;
const signIn = (...permissions: string[]) => useAuthStore.setState({
  user: { id: 'u1', permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })) } as never, preferencesUnread: false,
} as never);
const show = async () => {
  render(<DeviceSecurityTab deviceId={DEVICE} orgId={ORG} />);
  await settle();
};
const inTable = () => within(screen.getByTestId('device-findings-table'));

beforeEach(() => {
  sent.length = 0;
  server.action = null;
  window.history.replaceState(null, '', `/devices/${DEVICE}#security`);
  localStorage.clear();
  signIn('*:*');
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [EXAMPLE_ORG] } as never);
  server.findings = () => ({ status: 200, body: exampleAnswer([BREEZE]) });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  _forgetSentActionsForTests();
  useAuthStore.setState({ user: null } as never);
  vi.restoreAllMocks();
});

describe('what reads what again', () => {
  it('an action of the list: the list and the action history, not the scans', async () => {
    await show();
    const before = { list: count('/security/findings'), history: count('/edr/actions'), scans: count(`/security/scans/${DEVICE}`) };
    fireEvent.click(inTable().getByRole('button', { name: `Actions for ${BREEZE.title}` }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Quarantine' }));
    fireEvent.click(await screen.findByTestId('threat-action-confirm'));
    await settle();
    expect({ list: count('/security/findings'), history: count('/edr/actions'), scans: count(`/security/scans/${DEVICE}`) })
      .toEqual({ list: before.list + 1, history: before.history + 1, scans: before.scans });
  });

  it.each(['isolate', 'unisolate'])('%s changes no row: the list is not read again', async (action) => {
    await show();
    fireEvent.click(screen.getByTestId(`edr-${action}-btn`));
    fireEvent.click(screen.getByTestId(`edr-${action}-confirm`));
    await settle();
    expect(sent.filter(({ path }) => path === '/s1/isolate').map(({ body }) => JSON.parse(body!)))
      .toEqual([{ orgId: ORG, deviceIds: [DEVICE], isolate: action === 'isolate' }]);
    expect(screen.queryByTestId(`edr-${action}-confirm`)).toBeNull();
    expect(count('/security/findings')).toBe(1);
  });

  it('Refresh: the list and the scans, once each', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await settle();
    expect(count('/security/findings')).toBe(2);
    expect(count(`/security/scans/${DEVICE}`)).toBe(2);
  });
});

describe('Refresh takes nothing away', () => {
  const refresh = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await settle();
  };

  it('a ticked threat stays ticked', async () => {
    await show();
    fireEvent.click(inTable().getByRole('checkbox', { name: `Select ${BREEZE.title}` }));
    await refresh();
    expect(count('/security/findings')).toBe(2);
    expect(inTable().getByRole('checkbox', { name: `Select ${BREEZE.title}` })).toBeChecked();
  });

  it('an incident that is being created is still known, and its answer reads the list again', async () => {
    await show();
    let answer = () => {};
    server.action = new Promise<void>((resolve) => { answer = resolve; });
    const menu = () => fireEvent.click(inTable().getByRole('button', { name: `Actions for ${BREEZE.title}` }));
    menu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Create incident' }));
    fireEvent.click(await screen.findByTestId('promotion-confirm'));
    await settle();
    await refresh();
    menu();
    expect(await screen.findByRole('menuitem', { name: /Create incident/ })).toHaveAttribute('aria-disabled', 'true');
    const before = count('/security/findings');
    answer();
    await settle();
    expect(count('/security/findings')).toBe(before + 1);
    expect(sent.filter(({ method }) => method === 'POST')).toHaveLength(1);
  });
});

describe('a list that is opened while an action is sent reads again when it is answered', () => {
  const quarantine = async () => {
    let answer = () => {};
    server.action = new Promise<void>((resolve) => { answer = resolve; });
    fireEvent.click(inTable().getByRole('button', { name: `Actions for ${BREEZE.title}` }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Quarantine' }));
    fireEvent.click(await screen.findByTestId('threat-action-confirm'));
    await settle();
    server.findings = () => ({ status: 200, body: exampleAnswer([]) });
    return answer;
  };

  it('after Refresh', async () => {
    await show();
    const answer = await quarantine();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await settle();
    const before = count('/security/findings');
    answer();
    await settle();
    expect(count('/security/findings')).toBe(before + 1);
  });

  it('after another tab and back', async () => {
    await show();
    const answer = await quarantine();
    cleanup();
    await show();
    const before = count('/security/findings');
    answer();
    await settle();
    expect(count('/security/findings')).toBe(before + 1);
  });
});

it('without devices:execute nothing on the tab starts a command', async () => {
  signIn('devices:read');
  await show();
  expect(inTable().getByText(BREEZE.title)).toBeInTheDocument();
  expect(screen.getByTestId('scan-waiting-scan-1')).toBeInTheDocument();
  expect(inTable().queryByRole('button', { name: `Actions for ${BREEZE.title}` })).toBeNull();
  for (const id of ['edr-isolate-btn', 'edr-unisolate-btn', 'scan-cancel-scan-1']) expect(screen.queryByTestId(id)).toBeNull();
  for (const name of ['Run full scan', 'Quick scan']) expect(screen.queryByRole('button', { name })).toBeNull();
});

it('Review threats goes to the list on the same tab, with the focus on it', async () => {
  await show();
  fireEvent.click(screen.getByRole('button', { name: 'Review threats' }));
  expect(screen.getByRole('region', { name: 'Threats on this device' })).toHaveFocus();
  expect(screen.getByTestId('device-threats')).toHaveFocus();
  expect(window.location.hash).toMatch(/^#security(&|$)/);
});

describe('whatever the list shows, the rest of the tab works', () => {
  const NO_ROUTE = 'This server does not have the combined threat list yet. Try again after the update.';
  const states: Array<{ name: string; reply: () => Reply; hash?: string; text: RegExp | string; retry?: boolean; busy?: boolean }> = [
    { name: 'loading', reply: () => new Promise<never>(() => {}), text: 'Threats on this device', busy: true },
    { name: 'empty', reply: () => ({ status: 200, body: exampleAnswer([]) }), text: /No open threats/ },
    {
      name: 'no match', reply: () => ({ status: 200, body: exampleAnswer([]) }), text: /No threats match/,
      hash: `#security&findings.filters=${encodeURIComponent(encodeListFilter(filterOf({ severity: ['critical'] }))!)}`,
    },
    { name: 'no access', reply: () => ({ status: 403, body: { error: 'Forbidden' } }), text: /access|permission/i },
    { name: 'failed', reply: () => ({ status: 500, body: null }), text: 'The threats could not be loaded', retry: true },
    { name: 'a server without the route', reply: () => ({ status: 404, body: { error: 'Not found' } }), text: NO_ROUTE, retry: true },
  ];
  it.each(states)('$name', async ({ reply, hash, text, retry = false, busy = false }) => {
    server.findings = reply;
    if (hash) window.location.hash = hash;
    await show();
    const block = screen.getByTestId('device-threats');
    expect(block).toHaveTextContent('Threats on this device');
    expect(block).toHaveTextContent(text);
    if (busy) await within(block).findByRole('status', { name: /loading/i });
    else expect(block.querySelector('[data-state-loading]')).toBeNull();
    expect(within(block).queryByTestId('device-findings-state-retry') !== null).toBe(retry);
    expect(screen.getByTestId('edr-isolate-btn')).toBeEnabled();
    expect(screen.getByTestId('edr-action-history')).toBeInTheDocument();
    expect(screen.getByTestId('scan-cancel-scan-1')).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Run full scan' }));
    await waitFor(() => expect(count(`/security/scan/${DEVICE}`)).toBe(1));
  });
});

describe('the address of the device record', () => {
  const device = {
    id: DEVICE, hostname: 'pc-01', displayName: 'Front desk', os: 'windows', osVersion: '11', status: 'online', cpuPercent: 1, ramPercent: 1,
    lastSeen: T, orgId: ORG, orgName: EXAMPLE_ORG.name, siteId: EXAMPLE_DEVICE.siteId, siteName: EXAMPLE_DEVICE.siteName, agentVersion: '1.0.0',
  } as unknown as Device;
  const filters = encodeURIComponent(encodeListFilter(filterOf({ severity: ['high'] }))!);
  const last = () => Object.fromEntries(new URLSearchParams(sent.filter(({ path }) => path === '/security/findings').at(-1)!.search));
  const OWN = { severity: 'high', sort: 'detectedAt', dir: 'asc', deviceId: DEVICE, orgId: ORG };
  const open = async () => {
    render(<DeviceDetails device={device} />);
    await settle();
  };
  const goTo = async (tab: string) => {
    const before = window.location.hash;
    fireEvent.click(screen.getAllByRole('tab', { name: tab })[0]!);
    await settle();
    expect(window.location.hash).not.toBe(before);
  };

  it('a sorted and filtered list is the same after a reload, and after another tab', async () => {
    window.location.hash = `#security&findings.filters=${filters}`;
    await open();
    fireEvent.click(inTable().getByRole('button', { name: /Found/ }));
    await settle();
    expect(last()).toMatchObject(OWN);
    expect(window.location.hash).toMatch(/^#security&/);

    cleanup();
    await open();
    expect(screen.getByTestId('device-threats')).toBeInTheDocument();
    expect(last()).toMatchObject(OWN);

    await goTo('Overview');
    expect(screen.queryByTestId('device-threats')).toBeNull();
    const here = window.location.hash;
    window.location.hash = here.replace(/^#[^&]*/, '#security');
    await settle();
    expect(screen.getByTestId('device-threats')).toBeInTheDocument();
    expect(last()).toMatchObject(OWN);
  });

  it('an open threat stays on the tab, and closing it leaves the list as it was', async () => {
    window.location.hash = `#security&findings.filters=${filters}`;
    await open();
    fireEvent.click(inTable().getByTestId(`finding-open-${BREEZE.key}`));
    await settle();
    expect(window.location.hash).toMatch(/^#security&.*open=/);
    expect(screen.getByTestId('device-threats')).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId('finding-drawer')).getAllByRole('button', { name: /close/i })[0]!);
    await settle();
    expect(window.location.hash).toMatch(/^#security&/);
    expect(window.location.hash).not.toContain('open=');
    expect(window.location.hash).toContain('findings.filters=');
  });
});
