/**
 * Every action of the device record, against the real page and the real action
 * row (#14902): what is offered in which state and to whom, why it is disabled,
 * the question it asks, the request it sends and what it says afterwards. The
 * table is `deviceActionsTable.fixture.ts`. It was written against the menus
 * the shared menu replaced; only `MORE_TRIGGER` changed with them.
 */
import { flushSync } from 'react-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import type { Device } from './deviceTypes';
import { ACTION_TABLE, ALL_PERMISSIONS, type ActionRow, type StateId } from './deviceActionsTable.fixture';

const h = vi.hoisted(() => ({
  phone: false,
  denied: new Set<string>(),
  operator: false,
  toast: vi.fn(),
  navigate: vi.fn(),
  fetch: vi.fn(),
  // {"scope":"partner"}
  token: 'x.eyJzY29wZSI6InBhcnRuZXIifQ.x',
}));
const can = (resource: string, action: string) => !h.denied.has(`${resource}:${action}`);

vi.mock('../../stores/auth', () => {
  const state = { tokens: { accessToken: h.token }, user: undefined };
  const useAuthStore = Object.assign((sel: (s: unknown) => unknown) => sel(state), {
    getState: () => state, subscribe: () => () => {}, setState: () => {},
  });
  return { fetchWithAuth: h.fetch, registerOrgIdProvider: vi.fn(), useAuthStore };
});
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [...h.denied], can }),
  hasPermission: (_p: unknown, r: string, a: string) => can(r, a),
}));
vi.mock('@/lib/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/featureFlags')>()),
  ENABLE_ENDPOINT_MESSAGING: true,
}));
vi.mock('@/lib/useMediaQuery', () => ({ useMediaQuery: () => h.phone }));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: () => vi.fn() }));
vi.mock('../../stores/featuresStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/featuresStore')>()),
  useAiOperatorTasksGate: () => ({ enabled: h.operator, loaded: true }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: h.navigate }));
vi.mock('../shared/Toast', () => ({ showToast: h.toast }));
vi.mock('../remote/ActiveSessionsBanner', () => ({ default: () => null }));
vi.mock('../layout/Breadcrumbs', () => ({ default: () => null }));
vi.mock('./DeviceDetails', async () => {
  const { default: DeviceActions } = await vi.importActual<typeof import('./DeviceActions')>('./DeviceActions');
  return {
    default: ({ device, onAction }: { device: Device; onAction: (action: string, device: Device) => void }) => (
      <DeviceActions device={device} onAction={onAction} extraActions={<button type="button">Ask Wisp</button>} />
    ),
  };
});
// Both load lists of their own; that they open for the device on the page is what counts here.
vi.mock('./MoveDeviceOrgDialog', () => ({
  default: ({ open, device }: { open: boolean; device: { hostname: string } }) =>
    open ? <div role="dialog">Move {device.hostname} to another organization</div> : null,
}));
vi.mock('./ScriptPickerModal', () => ({
  default: ({ isOpen, onSelect, deviceHostname }: {
    isOpen: boolean; deviceHostname: string;
    onSelect: (script: { id: string; name: string }, runAs: 'system') => void;
  }) => isOpen ? (
    <div role="dialog">
      Pick a script for {deviceHostname}
      <button type="button" onClick={() => void onSelect({ id: 'script-1', name: 'Cleanup' }, 'system')}>Choose Cleanup</button>
    </div>
  ) : null,
}));

import DeviceDetailPage from './DeviceDetailPage';

/** How the menu that holds the rest of the actions is opened: the one thing #14902 changed here. */
const MORE_TRIGGER = { wide: 'device-actions-menu', phone: 'device-actions-menu' };

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const HOSTNAMES: Record<string, string> = { [ID]: 'alpha-01', [OTHER_ID]: 'beta-02' };

const STATE_FIELDS: Record<StateId, object> = {
  online: { status: 'online' },
  isolated: { status: 'online' },
  offline: { status: 'offline' },
  silent: { status: 'offline', watchdogStatus: 'failover', watchdogLastSeen: new Date().toISOString() },
  maintenance: { status: 'maintenance' },
  decommissioned: { status: 'decommissioned' },
};
const STATES = Object.keys(STATE_FIELDS) as StateId[];

interface Sent { method: string; path: string; body: unknown }
let sent: Sent[] = [];

function serve(state: StateId, os: 'windows' | 'macos' = 'windows') {
  const answers: Record<string, unknown> = {
    'commands': { command: { id: 'c1', delivery: 'live' } },
    'restore': { success: true },
    'maintenance': { success: true },
    'homebrew-bootstrap': { success: true },
    'agent-recovery': { success: true },
    'force-reboot': { success: true },
    'oem-updates/run': { success: true, commandId: 'c2' },
    'network-isolation': { success: true },
  };
  h.fetch.mockImplementation(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    if (method !== 'GET') {
      sent.push({ method, path: url, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
      if (String(init.body).includes('"wake"')) return Response.json({ relay: { hostname: 'relay-01' }, broadcast: '10.0.0.255' });
      if (url.startsWith('/remote/sessions/stale')) return Response.json({ cleaned: 2 });
      if (url.startsWith('/scripts/')) {
        return Response.json({ requestId: 'r', status: 'queued', targets: [{ requestedDeviceId: ID, admission: 'admitted', executionId: 'e1' }] });
      }
      return Response.json(answers[url.split('/').slice(3).join('/')] ?? { success: true });
    }
    const id = url.split('/')[2] ?? ID;
    if (url.endsWith('/network-isolation')) {
      return Response.json({
        episodes: state === 'isolated'
          ? [{ id: 'iso-1', deviceId: id, incidentId: null, state: 'verified', expiresAt: new Date(Date.now() + 3.6e6).toISOString() }] : [],
        startEligibility: state === 'decommissioned'
          ? { allowed: false, reason: 'device_lifecycle' } : { allowed: state !== 'isolated', reason: null },
      });
    }
    if (url.endsWith('/oem-updates/status')) {
      return Response.json({ displayState: 'up_to_date', lane: 'hp', status: null, gates: { bios: 'open' } });
    }
    if (url === '/devices/removal-config') return Response.json({ uninstallDrainWindowHours: 72 });
    if (url.startsWith('/orgs/sites')) return Response.json({ data: [{ id: 'site-1', name: 'HQ' }, { id: 'site-2', name: 'Branch' }] });
    if (url.endsWith('/assist-recipients')) return Response.json({ available: false, reason: 'no_recipient', recipients: [] });
    if (/^\/devices\/[^/]+$/.test(url)) {
      return Response.json({
        id, hostname: HOSTNAMES[id], osType: os, osVersion: '11', orgId: 'org-1', orgName: 'Org One', siteId: 'site-1',
        siteName: 'HQ', agentVersion: '0.140.0', wakeAvailability: { show: true, mode: 'always', state: 'ready' }, ...STATE_FIELDS[state],
      });
    }
    return Response.json({}, { status: 404 });
  });
}

/** The words drawn first in a control: its label, before any line that explains it. */
function labelOf(el: Element): string {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode.textContent?.trim();
    if (text) return text;
  }
  return el.getAttribute('aria-label') ?? '';
}
const isDisabled = (el: Element) => el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';
/** Everything that explains a control: its title, its description and the text under its label. */
function explanation(el: Element): string {
  const described = (el.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '');
  return [el.getAttribute('title') ?? '', ...described, el.textContent ?? ''].join(' | ');
}

const bar = () => screen.getByTestId('device-header-actions');
const moreTrigger = () => screen.queryByTestId(h.phone ? MORE_TRIGGER.phone : MORE_TRIGGER.wide);
const powerTrigger = () => (h.phone ? null : screen.queryByTestId('device-power-menu'));
const menuControls = () => [...screen.getByRole('menu').querySelectorAll('button, a')];

/** Lets the reads a menu starts (isolation) and the page's own settle. */
const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); });

async function openPage(state: StateId, os?: 'macos') {
  serve(state, os);
  const view = render(<DeviceDetailPage deviceId={ID} />);
  await screen.findByTestId('device-header-actions');
  await settle();
  return view;
}

type Found = { disabled: boolean; why: string };
/** Every action on offer, by label, from the row and from each menu. */
async function offered(): Promise<Map<string, Found>> {
  const found = new Map<string, Found>();
  const note = (el: Element) => {
    const label = labelOf(el);
    expect(found.has(label), `"${label}" is offered once`).toBe(false);
    found.set(label, { disabled: isDisabled(el), why: explanation(el) });
  };
  const triggers = [powerTrigger(), moreTrigger()];
  bar().querySelectorAll('button').forEach((el) => {
    if (!triggers.includes(el) && labelOf(el) !== 'Ask Wisp') note(el);
  });
  for (const trigger of triggers) {
    if (!trigger || isDisabled(trigger)) continue;
    fireEvent.click(trigger);
    await settle();
    menuControls().forEach(note);
    fireEvent.click(trigger);
    expect(screen.queryByRole('menu')).toBeNull();
  }
  return found;
}

/** Presses the action called `label`, opening the menu that holds it. */
async function choose(label: string) {
  const inRow = [...bar().querySelectorAll('button')].find((el) => labelOf(el) === label);
  if (inRow) {
    fireEvent.click(inRow);
    return settle();
  }
  for (const trigger of [powerTrigger(), moreTrigger()]) {
    if (!trigger || isDisabled(trigger)) continue;
    fireEvent.click(trigger);
    await settle();
    const item = menuControls().find((el) => labelOf(el) === label);
    if (item) {
      fireEvent.click(item);
      return settle();
    }
    fireEvent.click(trigger);
  }
  throw new Error(`"${label}" is not offered`);
}

const rowsFor = (os: 'windows' | 'macos') => ACTION_TABLE.filter((row) =>
  os === 'macos' ? row.label !== 'Run vendor updates' && row.label !== 'Reboot in safe mode' : row.os !== 'macos');

/** The rows of the table a user with `denied` sees for this device, with the reason each is disabled. */
function expectedOffer(state: StateId, os: 'windows' | 'macos'): Map<string, string | null> {
  const expected = new Map<string, string | null>();
  for (const row of rowsFor(os)) {
    const reason = row.offer[state];
    if (reason === undefined) continue;
    const missing = row.permissions.some((p) => h.denied.has(p));
    if (missing && row.withoutPermission === undefined) continue;
    if (row.power && !h.phone && !STATE_IS_ONLINE.has(state)) continue;
    expected.set(row.label, missing ? row.withoutPermission! : reason);
  }
  return expected;
}
const STATE_IS_ONLINE = new Set<StateId>(['online', 'isolated']);

async function expectTable(state: StateId, os: 'windows' | 'macos' = 'windows') {
  const found = await offered();
  const expected = expectedOffer(state, os);
  expect([...found.keys()].sort()).toEqual([...expected.keys()].sort());
  for (const [label, reason] of expected) {
    const { disabled, why } = found.get(label)!;
    expect({ label, disabled }).toEqual({ label, disabled: reason !== null });
    // The wide menu greyed Refresh out without saying why; DeviceActions.menuA11y.test.tsx asks for the reason now.
    if (reason !== null && !(label === 'Refresh' && !h.phone)) expect(why, label).toContain(reason);
  }
}

beforeEach(() => {
  sent = [];
  h.phone = false;
  h.operator = false;
  h.denied.clear();
  h.toast.mockClear();
  h.navigate.mockClear();
  window.location.hash = '';
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe.each(['wide', 'phone'] as const)('%s screen: what is offered', (width) => {
  beforeEach(() => { h.phone = width === 'phone'; });

  it.each(STATES)('a device that is %s', async (state) => {
    await openPage(state);
    await expectTable(state);
  });

  it('a Mac', async () => {
    await openPage('online', 'macos');
    await expectTable('online', 'macos');
  });

  it.each(ALL_PERMISSIONS)('a user without %s', async (permission) => {
    h.denied.add(permission);
    await openPage('online');
    await expectTable('online');
    cleanup();
    await openPage('decommissioned');
    await expectTable('decommissioned');
    cleanup();
    await openPage('offline');
    await expectTable('offline');
  });

  it('a user with no permission is offered only Connect Desktop, disabled', async () => {
    ALL_PERMISSIONS.forEach((p) => h.denied.add(p));
    await openPage('online');
    expect([...(await offered()).keys()]).toEqual(['Connect Desktop']);
  });

  it('Start an AI task, where that feature is on', async () => {
    h.operator = true;
    await openPage('online');
    expect((await offered()).get('Start an AI task')?.disabled).toBe(false);
    await choose('Start an AI task');
    expect(screen.getByRole('dialog')).toHaveTextContent('alpha-01');
    expect(sent).toEqual([]);
  });

  it('Force reboot and vendor updates name the agent version they need', async () => {
    serve('online');
    const answer = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const response = await answer(url, init);
      return url === `/devices/${ID}` ? Response.json({ ...(await response.json()), agentVersion: '0.100.0' }) : response;
    });
    render(<DeviceDetailPage deviceId={ID} />);
    await screen.findByTestId('device-header-actions');
    await settle();
    const found = await offered();
    expect(found.get('Force reboot now')).toMatchObject({ disabled: true, why: expect.stringContaining('0.125.0') });
    expect(found.get('Run vendor updates')).toMatchObject({ disabled: true, why: expect.stringContaining('0.127.0') });
  });

  it('a policy that turns off remote tools and remote desktop disables both and is named', async () => {
    serve('online');
    const answer = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const response = await answer(url, init);
      return url === `/devices/${ID}`
        ? Response.json({ ...(await response.json()), remoteAccessPolicy: { remoteTools: false, webrtcDesktop: false, policyName: 'Locked Down' } })
        : response;
    });
    render(<DeviceDetailPage deviceId={ID} />);
    await screen.findByTestId('device-header-actions');
    await settle();
    const found = await offered();
    expect(found.get('Remote Tools')).toMatchObject({ disabled: true, why: expect.stringContaining('Remote tools disabled by policy "Locked Down"') });
    expect(found.get('Desktop Unavailable')).toMatchObject({ disabled: true, why: expect.stringContaining('Remote desktop is disabled by policy "Locked Down"') });
  });
});

interface Run {
  label: string;
  state?: StateId;
  os?: 'macos';
  /** The words of the question; none = it runs at once. */
  asks?: string[];
  /** Answers the question. */
  answer?: () => void | Promise<void>;
  sends?: Sent;
  /** The first message shown afterwards. */
  says?: { type: string; message: string };
  goesTo?: string;
  hash?: string;
}

const press = (name: string) => () => {
  const buttons = within(screen.getByRole('dialog')).getAllByRole('button', { name });
  fireEvent.click(buttons.at(-1)!);
};
const byTestId = (id: string) => { fireEvent.click(screen.getByTestId(id)); };
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const command = (type: string): Sent => ({ method: 'POST', path: `/devices/${ID}/commands`, body: { type } });

const RUNS: Run[] = [
  {
    label: 'Wake', state: 'offline', sends: command('wake'),
    says: { type: 'success', message: 'Wake packet sent to alpha-01 via relay-01 (10.0.0.255). Watching for it to come online…' },
  },
  {
    label: 'Run script', asks: ['Pick a script for alpha-01'], answer: press('Choose Cleanup'),
    sends: { method: 'POST', path: '/scripts/script-1/execute', body: { deviceIds: [ID], runAs: 'system' } },
    says: { type: 'success', message: 'Script "Cleanup" queued for alpha-01' }, hash: '#scripts/e1',
  },
  { label: 'Remote Tools', goesTo: `/remote/tools?deviceId=${ID}&deviceName=alpha-01&os=windows` },
  {
    label: 'Reboot',
    asks: ['Reboot Device', 'Are you sure you want to reboot alpha-01? This will temporarily disconnect the device and any active sessions.'],
    answer: press('Reboot'), sends: command('reboot'), says: { type: 'success', message: 'Reboot command sent to alpha-01' },
  },
  {
    label: 'Reboot in safe mode',
    asks: ['Reboot to Safe Mode', 'Are you sure you want to reboot alpha-01 into Safe Mode with Networking? The device will boot into a minimal Windows environment with network access.'],
    answer: () => { byTestId('restart-bitlocker-none'); press('Reboot to Safe Mode')(); },
    sends: { ...command('reboot_safe_mode'), body: { type: 'reboot_safe_mode', bitLockerChoice: 'none' } },
    says: { type: 'success', message: 'Reboot to Safe Mode command sent to alpha-01' },
  },
  {
    label: 'Shut down',
    asks: ['Shutdown Device', 'Are you sure you want to shutdown alpha-01? The device will go offline and will need to be manually powered on again.'],
    answer: press('Shutdown'), sends: command('shutdown'), says: { type: 'success', message: 'Shutdown command sent to alpha-01' },
  },
  {
    label: 'Force reboot now', asks: ['alpha-01', 'shutdown'],
    answer: () => { type('force-reboot-hostname', 'alpha-01'); byTestId('force-reboot-confirm'); },
    sends: { method: 'POST', path: `/devices/${ID}/force-reboot`, body: {} },
    says: { type: 'success', message: 'Force reboot queued for alpha-01. It runs as soon as nothing else is running on the device.' },
  },
  {
    label: 'Isolate from network…', asks: ['Isolate from network', 'Block network traffic except the Breeze management plane.'],
    answer: () => { type('isolation-reason', 'malware'); type('isolation-incident-title', 'Outbreak'); fireEvent.submit(screen.getByTestId('isolation-dialog')); },
    sends: {
      method: 'POST', path: `/devices/${ID}/network-isolation`,
      body: { reason: 'malware', ttlHours: 72, remoteRelay: false, createIncident: { title: 'Outbreak', severity: 'p2' } },
    },
    says: { type: 'success', message: 'Network isolation requested' },
  },
  {
    label: 'Release isolation…', state: 'isolated', asks: ['Release network isolation', 'Request removal of Breeze isolation rules.'],
    answer: () => { type('isolation-reason', 'cleaned'); fireEvent.submit(screen.getByTestId('isolation-dialog')); },
    sends: { method: 'POST', path: `/devices/${ID}/network-isolation/iso-1/release`, body: { reason: 'cleaned' } },
    says: { type: 'success', message: 'Isolation release requested' },
  },
  {
    label: 'Refresh', sends: command('refresh_inventory'),
    says: { type: 'success', message: 'Inventory refresh requested for alpha-01. Fresh data in 1–2 minutes.' },
  },
  {
    label: 'Run vendor updates', asks: ['Runs the HP update tool on alpha-01 now. It can install drivers and applications, and flash BIOS and firmware.'],
    answer: () => { byTestId('run-vendor-updates-reboot-when-finished'); byTestId('run-vendor-updates-confirm'); },
    sends: { method: 'POST', path: `/devices/${ID}/oem-updates/run`, body: { reboot: 'when_finished' } },
    says: { type: 'success', message: 'Vendor updates started on alpha-01.' },
  },
  { label: 'Deploy software', goesTo: `/software#deploy=${ID}` },
  {
    label: 'Install Homebrew', os: 'macos', asks: ['Install Homebrew', 'Installs Homebrew as the currently signed-in user using a pinned, checksum-verified copy of the official installer.'],
    answer: press('Install Homebrew'), sends: { method: 'POST', path: `/devices/${ID}/homebrew-bootstrap`, body: undefined },
    says: { type: 'success', message: 'Homebrew install queued for alpha-01. It runs as the signed-in console user.' },
  },
  {
    label: 'Clear Sessions', asks: ['Clear Sessions', 'Clear your own stalled remote sessions for alpha-01?'],
    answer: press('Clear Sessions'), sends: { method: 'DELETE', path: `/remote/sessions/stale?deviceId=${ID}`, body: undefined },
    says: { type: 'success', message: 'Cleared 2 sessions for alpha-01' },
  },
  {
    label: 'Restart agent', state: 'silent',
    asks: ['Restart the Breeze agent?', 'Ask the watchdog on alpha-01 to restart the Breeze agent service.', 'Watchdog last reported'],
    answer: press('Restart agent'), sends: { method: 'POST', path: `/devices/${ID}/agent-recovery`, body: { action: 'restart_agent' } },
    says: { type: 'success', message: 'Agent restart requested for alpha-01. The watchdog runs it on its next check-in.' },
  },
  { label: 'Start chat', asks: ['Nobody has used Breeze Assist on this device in the last 30 days.'] },
  { label: 'Move to Organization', asks: ['Move alpha-01 to another organization'] },
  { label: 'Edit details', hash: '#details' },
  {
    label: 'Move to site', asks: ['alpha-01', 'to a different site within'],
    answer: () => { fireEvent.change(screen.getByRole('combobox'), { target: { value: 'site-2' } }); fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button').at(-1)!); },
    sends: { method: 'PATCH', path: `/devices/${ID}`, body: { siteId: 'site-2', expectedSiteId: 'site-1' } },
    says: { type: 'success', message: 'alpha-01 moved to new site' },
  },
  {
    label: 'Start maintenance', asks: ['Records a maintenance window on alpha-01 and notes who started it.'],
    answer: () => { type('maintenance-reason', 'patching'); byTestId('maintenance-submit'); },
    sends: { method: 'POST', path: `/devices/${ID}/maintenance`, body: { enable: true, reason: 'patching', durationHours: 4 } },
    says: { type: 'success', message: 'alpha-01 put into maintenance mode' },
  },
  {
    label: 'End maintenance', state: 'maintenance', asks: ['End maintenance for alpha-01?'], answer: press('End maintenance'),
    sends: { method: 'POST', path: `/devices/${ID}/maintenance`, body: { enable: false } },
    says: { type: 'success', message: 'alpha-01 taken out of maintenance mode' },
  },
  {
    label: 'Remove', asks: ['Remove alpha-01?', 'What should happen to the Breeze agent?'],
    answer: () => { byTestId('remove-choice-leave'); byTestId('device-actions-remove-confirm'); },
    sends: { method: 'DELETE', path: `/devices/${ID}`, body: { uninstallAgent: false } },
    says: { type: 'undo', message: 'Removing "alpha-01"...' },
  },
  {
    label: 'Restore', state: 'decommissioned', sends: { method: 'POST', path: `/devices/${ID}/restore`, body: undefined },
    says: { type: 'success', message: 'alpha-01 has been restored' },
  },
  {
    label: 'Delete permanently', state: 'decommissioned', asks: ['Delete alpha-01 permanently?', 'It cannot be undone.'],
    answer: () => byTestId('detail-permanent-delete-confirm'),
    sends: { method: 'DELETE', path: `/devices/${ID}/permanent`, body: undefined },
    says: { type: 'undo', message: 'Permanently deleting "alpha-01"...' },
  },
];

describe.each(['wide', 'phone'] as const)('%s screen: what each action does', (width) => {
  beforeEach(() => { h.phone = width === 'phone'; });

  it('every action of the table is run here, but Connect Desktop, which has its own tests', () => {
    const run = new Set([...RUNS.map((r) => r.label), 'Connect Desktop', 'Run script when online']);
    expect(ACTION_TABLE.map((row: ActionRow) => row.label).filter((label) => !run.has(label))).toEqual([]);
  });

  it.each(RUNS)('$label', async ({ label, state = 'online', os, asks, answer, sends, says, goesTo, hash }) => {
    await openPage(state, os);
    await choose(label);
    if (asks) {
      const dialog = await screen.findByRole('dialog');
      for (const words of asks) await waitFor(() => expect(dialog).toHaveTextContent(words));
      expect(sent, 'nothing is sent before the answer').toEqual([]);
      expect(h.toast).not.toHaveBeenCalled();
    } else {
      expect(screen.queryByRole('dialog')).toBeNull();
    }
    // Remove and Delete permanently wait 5 seconds for Undo before they send anything.
    if (says?.type === 'undo') vi.useFakeTimers();
    await act(async () => { await answer?.(); });
    if (says?.type === 'undo') {
      await act(async () => { await vi.advanceTimersByTimeAsync(4_900); });
      expect(sent, 'nothing is sent while Undo is shown').toEqual([]);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      vi.useRealTimers();
    }
    if (sends) await waitFor(() => expect(sent).toEqual([sends]));
    else expect(sent).toEqual([]);
    if (says) {
      await waitFor(() => expect(h.toast).toHaveBeenCalled());
      expect(h.toast.mock.calls[0]![0]).toMatchObject(says);
    }
    if (goesTo) expect(h.navigate).toHaveBeenCalledWith(goesTo);
    if (hash) await waitFor(() => expect(window.location.hash).toBe(hash));
  });

  it('Connect Desktop starts a session for this device without a question', async () => {
    await openPage('online');
    await choose('Connect Desktop');
    await waitFor(() => expect(sent[0]).toEqual({ method: 'POST', path: '/remote/sessions', body: { deviceId: ID, type: 'desktop' } }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a question that is dismissed sends nothing', async () => {
    await openPage('online');
    for (const label of ['Reboot', 'Clear Sessions', 'Restart agent', 'Remove']) {
      await choose(label);
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('dialog')).toBeNull();
    }
    expect(sent).toEqual([]);
    expect(h.toast).not.toHaveBeenCalled();
  });
});

// Two rules of #14902 for actions that reach a real machine.
async function showOther(view: ReturnType<typeof render>) {
  view.rerender(<DeviceDetailPage deviceId={OTHER_ID} />);
  await waitFor(() => expect(h.fetch.mock.calls.some(([url]) => url === `/devices/${OTHER_ID}`)).toBe(true));
  await settle();
  await screen.findByTestId('device-header-actions');
}

describe.each(['wide', 'phone'] as const)('%s screen: one press, one device', (width) => {
  beforeEach(() => { h.phone = width === 'phone'; });

  describe('a double click', () => {
    /** Sends every click and submit a second time: React has drawn the first, no answer has come back. */
    let repeating = false;
    const again = (event: Event) => {
      const el = event.target as HTMLElement;
      if (repeating || el.closest('input, select, textarea, [aria-haspopup="menu"]')) return;
      repeating = true;
      flushSync(() => {});
      if (event.type === 'submit') fireEvent.submit(el);
      else fireEvent.click(el);
      repeating = false;
    };
    beforeEach(() => { window.addEventListener('click', again); window.addEventListener('submit', again); });
    afterEach(() => { window.removeEventListener('click', again); window.removeEventListener('submit', again); });

    it.each(RUNS.filter(({ sends }) => sends))('on $label sends one request', async ({ label, state = 'online', os, asks, answer, sends, says }) => {
      await openPage(state, os);
      await choose(label);
      if (asks) await screen.findByRole('dialog');
      if (says?.type === 'undo') vi.useFakeTimers();
      await act(async () => { await answer?.(); });
      if (says?.type === 'undo') {
        await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
        vi.useRealTimers();
      }
      await waitFor(() => expect(sent.length).toBeGreaterThan(0));
      await settle();
      expect(sent).toEqual([sends]);
    });

    it('on Connect Desktop starts one session', async () => {
      await openPage('online');
      await choose('Connect Desktop');
      await settle();
      expect(sent.filter(({ path }) => path === '/remote/sessions')).toHaveLength(1);
    });
  });

  it.each(RUNS.filter(({ asks }) => asks))('$label: the question closes when the page shows another device', async ({ label, state = 'online', os }) => {
    const view = await openPage(state, os);
    await choose(label);
    await screen.findByRole('dialog');
    await showOther(view);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sent).toEqual([]);
  });

  it('an action chosen after the page changed device reaches the device it shows', async () => {
    const view = await openPage('online');
    await choose('Reboot');
    await showOther(view);
    await choose('Reboot');
    press('Reboot')();
    await waitFor(() => expect(sent).toEqual([{ method: 'POST', path: `/devices/${OTHER_ID}/commands`, body: { type: 'reboot' } }]));
  });
});
