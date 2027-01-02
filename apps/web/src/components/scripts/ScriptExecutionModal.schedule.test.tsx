import '@/lib/i18n';

import { useState } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FLOW_PREFILL_STORAGE_PREFIX, flowPrefillKeyOf, readFlowPrefill } from '@/lib/flowPrefill';
import { navigateTo } from '@/lib/navigation';
import { ActionError } from '@/lib/runAction';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '../shared/Toast';
import ScriptExecutionModal from './ScriptExecutionModal';
import type { Script } from './ScriptList';
import type { ScriptParameter } from './ScriptFormSchema';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const navigateMock = vi.mocked(navigateTo);

type RunScript = Script & { parameters?: ScriptParameter[] };
const DAYS: ScriptParameter[] = [{ name: 'days', type: 'number', defaultValue: '7', required: true }];
const script = (change: Partial<RunScript> = {}): RunScript => ({
  id: 'sc-1', name: 'Clean', language: 'powershell', category: 'Maintenance', osTypes: ['windows'], runAs: 'system', orgId: null,
  createdAt: '2026-08-13T00:00:00.000Z', updatedAt: '2026-08-13T00:00:00.000Z', ...change,
});

/** Whose each device is. A device that is not here is gone. */
let owners: Record<string, string>;
let groupCount: number;
let refused: boolean;
/** Answers in place of `serve`; undefined lets the request through. */
let override: ((url: string) => Response | Promise<Response> | undefined) | null;
let groups: unknown[];
/** Holds the answer to `GET /devices/:id`. */
let gate: Promise<void> | null;
/** The reads of the organization made by a press. */
const ownerReads = () => fetchMock.mock.calls.map(([url]) => url)
  .filter((url) => /^\/devices\/d-/.test(url) || /^\/devices\/options\?orgId=[^&]+&limit=1&includeIds=/.test(url));

const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const option = (id: string) => ({
  id, hostname: `host-${id}`, displayName: id === 'd-1' ? 'Front desk' : null, osType: 'windows', status: 'online', siteId: 's-1', siteName: 'HQ',
});

async function serve(url: string, init?: RequestInit): Promise<Response> {
  const other = await override?.(url);
  if (other) return other;
  const { pathname, searchParams } = new URL(url, 'http://x');
  if (pathname === '/devices/options') {
    const orgId = searchParams.get('orgId');
    const ids = Object.keys(owners).filter((id) => !orgId || owners[id] === orgId);
    return respond({ data: ids.map(option), page: { nextCursor: null, returned: ids.length, total: ids.length, hasMore: false, observedAt: '' } });
  }
  if (/^\/devices\/d-/.test(pathname)) {
    await gate;
    const id = pathname.split('/')[2]!;
    return owners[id] ? respond({ id, orgId: owners[id], siteId: 's-1' }) : respond({ error: 'Device not found' }, 404);
  }
  if (pathname === '/scripts/group-target/preview') {
    const { target } = JSON.parse(String(init!.body)) as { target: { groupIds: string[] } };
    return respond({ data: {
      count: groupCount, maxTargets: 500, previewDigest: groupCount > 0 && groupCount <= 500 ? 'a'.repeat(64) : null,
      groups: target.groupIds.map((groupId) => ({ groupId, count: groupCount, refused, execution: { source: 'members', memberCount: groupCount } })),
      organizations: [], osTypes: [], outsideSites: 0,
    } });
  }
  if (pathname === '/device-groups') return respond({ data: groups });
  if (/^\/device-groups\/[^/]+\/devices$/.test(pathname)) return respond({ data: [] });
  return respond({ data: [] });
}

const READ = { resource: 'automations', action: 'read' };
const WRITE = { resource: 'automations', action: 'write' };
const EDIT_SCRIPTS = { resource: 'scripts', action: 'write' };
const person = (change: Record<string, unknown> = {}) =>
  useAuthStore.setState({ user: { id: 'user-1', permissions: [READ, WRITE, EDIT_SCRIPTS], canManagePartnerWide: true, ...change } as never });
const flows = (enabled: boolean) =>
  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: enabled }, loaded: true, load: async () => {} }));
const header = (currentOrgId: string | null) => act(() => { useOrgStore.setState({ currentOrgId, allOrgs: currentOrgId === null }); });

type Props = Parameters<typeof ScriptExecutionModal>[0];
const onExecute = vi.fn<Props['onExecute']>();
const onClose = vi.fn();
const modal = (props: Partial<Props> = {}) => <ScriptExecutionModal script={script()} isOpen onClose={onClose} onExecute={onExecute} {...props} />;

const scheduleButton = () => screen.getByTestId('script-run-schedule') as HTMLButtonElement;
const notices = () => screen.getByTestId('script-run-schedule-notices').textContent;
const runButton = (label = 'Execute') => screen.getByText(label).closest('button') as HTMLButtonElement;
const slots = () => Object.keys(sessionStorage).filter((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX));
const stored = () => readFlowPrefill(flowPrefillKeyOf(navigateMock.mock.calls[0]![0].split('#')[1]!)!, 'user-1')!.prefill;
const listed = () => screen.findByText('Front desk');
const press = async () => {
  fireEvent.click(scheduleButton());
  await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
};
/** Lets a wrongly started hand-off arrive. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const expectNoHandOff = async () => {
  await settle();
  expect(navigateMock).not.toHaveBeenCalled();
  expect(slots()).toEqual([]);
};
async function chooseGroups(...ids: string[]) {
  fireEvent.click(screen.getByTestId('run-target-mode-groups'));
  for (const id of ids) fireEvent.click(await screen.findByTestId(`group-checkbox-${id}`));
}

beforeEach(() => {
  sessionStorage.clear();
  onExecute.mockReset().mockResolvedValue({
    requestId: 'r', status: 'queued', targets: [{ requestedDeviceId: 'd-1', admission: 'admitted', executionId: 'e-1' }], warnings: ['note'],
  });
  onClose.mockReset();
  vi.mocked(showToast).mockReset();
  navigateMock.mockReset().mockResolvedValue('soft');
  owners = { 'd-1': 'org-b', 'd-2': 'org-b', 'd-3': 'org-c' };
  groupCount = 3;
  refused = false;
  override = null;
  gate = null;
  groups = [
    { id: 'g-1', name: 'Reception', type: 'static', orgId: 'org-b', ownerScope: 'organization', deviceCount: 2 },
    { id: 'g-2', name: 'Lab', type: 'static', orgId: 'org-c', ownerScope: 'organization', deviceCount: 2 },
    { id: 'g-p', name: 'Every server', type: 'dynamic', orgId: null, ownerScope: 'partner', deviceCount: 2 },
    { id: 'g-x', name: 'No owner told', type: 'static', deviceCount: 2 },
  ];
  fetchMock.mockReset().mockImplementation(serve as typeof fetchWithAuth);
  window.history.replaceState(null, '', '/scripts#q=clean');
  useOrgStore.setState({ currentOrgId: null, allOrgs: true });
  person();
  flows(true);
});
afterEach(() => vi.restoreAllMocks());

describe('Schedule… for devices', () => {
  it('Schedule… hands over the ticked devices, parameters and identity', async () => {
    render(modal({ script: script({ orgId: 'org-b', parameters: DAYS }) }));
    fireEvent.click(await listed());
    fireEvent.click(screen.getByText('host-d-2'));
    fireEvent.change(screen.getByDisplayValue('7'), { target: { value: '30' } });
    fireEvent.change(screen.getByDisplayValue('System'), { target: { value: 'user' } });
    await press();
    expect(stored()).toEqual({
      owner: { scope: 'organization', orgId: 'org-b' },
      script: { id: 'sc-1', name: 'Clean' },
      parameters: { days: 30 },
      runAs: 'user',
      target: { type: 'devices', items: [{ id: 'd-1', name: 'Front desk' }, { id: 'd-2', name: 'host-d-2' }] },
      siteId: 's-1',
      flowName: 'Clean on 2 devices',
      from: '/scripts#q=clean',
    });
    expect(onExecute).not.toHaveBeenCalled();
    // No question of the run either.
    expect(screen.queryByTestId('device-confirm-text')).toBeNull();
  });

  it('a script of one organization: that organization, whatever the header shows', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false });
    render(modal({ script: script({ orgId: 'org-b' }) }));
    fireEvent.click(await listed());
    await press();
    expect(stored().owner).toEqual({ scope: 'organization', orgId: 'org-b' });
    // The list was read for that organization, so nothing is left to ask.
    expect(ownerReads()).toEqual([]);
  });

  it('a partner-wide script with all organizations in the header: the organization is read on the press', async () => {
    render(modal());
    fireEvent.click(await listed());
    expect(ownerReads()).toEqual([]);
    await press();
    expect(ownerReads()).toEqual(['/devices/d-1', '/devices/options?orgId=org-b&limit=1&includeIds=d-1']);
    expect(stored().owner).toEqual({ scope: 'organization', orgId: 'org-b' });
  });

  it.each([['failed', 500], ['has not settled', null]])(
    'a list of the pinned organization that %s vouches for no device', async (_what, status) => {
      const view = render(modal({ orgId: 'org-b' }));
      fireEvent.click(await listed());
      // The options of org-b are still on screen when org-c is pinned, whose list does not come.
      override = (url) => (!url.startsWith('/devices/options?') || url.includes('limit=1&') ? undefined
        : status === null ? new Promise<Response>(() => {}) : respond({ error: 'boom' }, status));
      view.rerender(modal({ orgId: 'org-c' }));
      if (status) await screen.findByText('Unable to load devices.');
      await press();
      expect(ownerReads()[0]).toBe('/devices/d-1');
      expect(stored().owner).toEqual({ scope: 'organization', orgId: 'org-b' });
    });

  it('devices ticked before the header changed keep their own organization', async () => {
    // Not `/scripts`, where the header's organization does not apply.
    window.history.replaceState(null, '', '/devices/d-9#scripts');
    render(modal());
    fireEvent.click(await listed());
    header('org-c');
    await settle();
    await press();
    expect(stored()).toMatchObject({ owner: { scope: 'organization', orgId: 'org-b' }, target: { items: [{ id: 'd-1' }] } });
  });

  it("devices of the page's own list are asked for too: the page does not say whose they are", async () => {
    render(modal({
      orgId: 'org-c',
      devices: [{ id: 'd-1', hostname: 'pc', os: 'windows', status: 'online', siteId: 's-1', siteName: 'HQ' }],
      initialDeviceIds: ['d-1'],
    }));
    await press();
    expect(stored().owner).toEqual({ scope: 'organization', orgId: 'org-b' });
  });

  it('devices of two organizations: the reason appears after the press', async () => {
    render(modal());
    fireEvent.click(await listed());
    fireEvent.click(screen.getByText('host-d-3'));
    expect(scheduleButton().disabled).toBe(false);
    expect(notices()).toBe('');
    fireEvent.click(scheduleButton());
    await waitFor(() => expect(notices()).toContain('Some devices belong to another organization or are no longer available.'));
    await expectNoHandOff();
    // The run is as before.
    expect(runButton().getAttribute('aria-disabled')).toBeNull();
  });

  it('the answer goes away with the choice it was about', async () => {
    render(modal());
    fireEvent.click(await listed());
    fireEvent.click(screen.getByText('host-d-3'));
    fireEvent.click(scheduleButton());
    await waitFor(() => expect(notices()).toContain('Some devices'));
    fireEvent.click(screen.getByText('host-d-3'));
    expect(notices()).toBe('');
    fireEvent.click(screen.getByText('host-d-3'));
    expect(notices()).toBe('');
  });

  it('Run again: the earlier devices and values travel', async () => {
    render(modal({ script: script({ parameters: DAYS }), orgId: 'org-b', initialDeviceIds: ['d-2'], initialParameters: { days: 90, gone: 'x' } }));
    await screen.findByText('host-d-2');
    await press();
    expect(stored()).toMatchObject({
      owner: { scope: 'organization', orgId: 'org-b' }, parameters: { days: 90 }, target: { type: 'devices', items: [{ id: 'd-2', name: 'host-d-2' }] },
    });
    expect(stored().parameters).not.toHaveProperty('gone');
  });

  it('Run again with a choice that the script no longer offers: the field shows what travels', async () => {
    const mode: ScriptParameter[] = [{ name: 'mode', type: 'select', options: 'safe,fast' }];
    render(modal({ script: script({ parameters: mode }), orgId: 'org-b', initialDeviceIds: ['d-1'], initialParameters: { mode: 'legacy' } }));
    await listed();
    expect(screen.getByLabelText<HTMLSelectElement>('mode').selectedOptions[0]!.text).toBe('legacy (not in the list)');
    await press();
    expect(stored().parameters).toEqual({ mode: 'legacy' });
  });

  it.each([['pinned to an organization', 'org-b'], ['with nothing pinned', undefined]])(
    'Run again of a device that is gone, %s: the press says so and nothing is stored', async (_what, orgId) => {
      delete owners['d-2'];
      render(modal({ orgId, initialDeviceIds: ['d-1', 'd-2'] }));
      await listed();
      fireEvent.click(scheduleButton());
      await waitFor(() => expect(notices()).toContain('are no longer available'));
      await expectNoHandOff();
    });

  it('a device moved to another organization since the run is not taken for one of the pinned organization', async () => {
    owners['d-2'] = 'org-c';
    render(modal({ orgId: 'org-b', initialDeviceIds: ['d-1', 'd-2'] }));
    await listed();
    fireEvent.click(scheduleButton());
    await waitFor(() => expect(notices()).toContain('Some devices belong to another organization'));
    await expectNoHandOff();
  });
});

describe('Schedule… for groups', () => {
  it('Schedule… hands over the groups', async () => {
    render(modal());
    await chooseGroups('g-1');
    await screen.findByTestId('group-summary');
    await press();
    expect(stored()).toMatchObject({
      owner: { scope: 'organization', orgId: 'org-b' }, target: { type: 'groups', items: [{ id: 'g-1', name: 'Reception' }] }, flowName: 'Clean on Reception',
    });
    expect(onExecute).not.toHaveBeenCalled();
  });

  it.each([['linux', 'Each run of a schedule is marked as failed for devices whose system the script does not support.'], ['windows', '']])('a %s device in the group: what a schedule does with it is said', async (osType, said) => {
    groupCount = 2;
    override = (url) => (url === '/device-groups/g-1/devices'
      ? respond({ data: [{ deviceId: 'd-1', hostname: 'host-1', osType: 'windows', status: 'online' }, { deviceId: 'd-2', hostname: 'host-2', osType, status: 'online' }] })
      : undefined);
    render(modal());
    await chooseGroups('g-1');
    await waitFor(() => expect(screen.getByTestId('group-summary')).toHaveTextContent(osType === 'linux' ? /1 .*(can run|compatible|match)/i : /2 .*(can run|compatible|match)/i));
    expect(notices()).toBe(said);
  });

  it('the devices ticked before are not part of a choice of groups', async () => {
    render(modal());
    fireEvent.click(await listed());
    await chooseGroups('g-1');
    await press();
    expect(stored().target).toEqual({ type: 'groups', items: [{ id: 'g-1', name: 'Reception' }] });
  });

  it('a partner-wide group makes a partner-wide flow', async () => {
    render(modal());
    await chooseGroups('g-p');
    await press();
    expect(stored().owner).toEqual({ scope: 'partner' });
  });

  it.each<[string, string[], Record<string, unknown>, Partial<RunScript>, string]>([
    ['groups of two organizations', ['g-1', 'g-2'], {}, {}, 'A schedule belongs to one organization.'],
    ['a partner-wide group beside another', ['g-1', 'g-p'], {}, {}, 'A schedule belongs to one organization.'],
    ['a partner-wide group without that right', ['g-p'], { canManagePartnerWide: false }, {}, 'Only people who manage partner-wide items'],
    ['a partner-wide group and a script of one organization', ['g-p'], {}, { orgId: 'org-b' }, 'takes only partner-wide and built-in scripts'],
    ['a group of another organization than the script', ['g-2'], {}, { orgId: 'org-b' }, 'This script belongs to another organization'],
  ])('%s: disabled, with the reason', async (_what, ids, rights, change, reason) => {
    person(rights);
    render(modal({ script: script(change) }));
    await chooseGroups(...ids);
    await waitFor(() => expect(scheduleButton().disabled).toBe(true));
    expect(notices()).toContain(reason);
    expect(document.getElementById(scheduleButton().getAttribute('aria-describedby')!)!.textContent).toContain(reason);
  });

  it('a group whose organization is not told is never given to the one of the header', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false });
    render(modal({ orgId: 'org-a' }));
    await chooseGroups('g-x');
    fireEvent.click(scheduleButton());
    await waitFor(() => expect(notices()).toContain('could not be read'));
    await expectNoHandOff();
  });

  it('a group that is gone is taken out and named, and nothing is handed over; the next press takes the others', async () => {
    render(modal());
    await chooseGroups('g-1', 'g-2');
    // The owners differ, so Schedule… is off: two groups of one organization.
    groups = groups.map((group) => ({ ...(group as object), ...((group as { id: string }).id === 'g-2' ? { orgId: 'org-b' } : {}) }));
    fireEvent.click(screen.getByTestId('run-target-mode-devices'));
    await chooseGroups();
    await waitFor(() => expect(scheduleButton().disabled).toBe(false));
    groups = groups.slice(0, 1);
    scheduleButton().focus();
    fireEvent.click(scheduleButton());
    await waitFor(() => expect(notices()).toBe('This group no longer exists, or you have no access to it: Lab. It was taken out of your selection.'));
    expect(scheduleButton()).toHaveFocus();
    await expectNoHandOff();
    await press();
    expect(stored().target).toEqual({ type: 'groups', items: [{ id: 'g-1', name: 'Reception' }] });
  });

  it('a partner-wide group that is gone does not switch the button off while the rest is read', async () => {
    groups = [...groups, { id: 'g-q', name: 'Every laptop', type: 'static', orgId: null, ownerScope: 'partner', deviceCount: 1 }];
    useAuthStore.setState({ tokens: null });
    render(modal());
    await chooseGroups('g-p', 'g-q');
    await screen.findByTestId('group-summary');
    groups = groups.slice(0, 4);
    let members: (response: Response) => void = () => {};
    override = (url) => (url === '/device-groups/g-p/devices' ? new Promise((resolve) => { members = resolve; }) : undefined);
    fireEvent.click(scheduleButton());
    await waitFor(() => expect(screen.queryByTestId('group-checkbox-g-q')).toBeNull());
    await settle();
    expect(scheduleButton().disabled).toBe(false);
    expect(notices()).toBe('');
    await act(async () => members(respond({ data: [] })));
    await waitFor(() => expect(notices()).toContain('access to it: Every laptop.'));
  });

  it('the groups are read again on the press, and the button waits for it', async () => {
    render(modal());
    await chooseGroups('g-1');
    await screen.findByTestId('group-summary');
    groups = [{ ...(groups[0] as object), name: 'Front office' }];
    fireEvent.click(scheduleButton());
    expect(scheduleButton()).toHaveAttribute('aria-busy', 'true');
    expect(runButton()).toHaveAttribute('aria-disabled', 'true');
    await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
    expect(stored().target).toEqual({ type: 'groups', items: [{ id: 'g-1', name: 'Front office' }] });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('groups that cannot be read again are handed over as they were, and it is said', async () => {
    render(modal());
    await chooseGroups('g-1');
    await screen.findByTestId('group-summary');
    override = (url) => (url.startsWith('/device-groups?') || url === '/device-groups' ? respond({}, 500) : undefined);
    await press();
    expect(stored().target).toEqual({ type: 'groups', items: [{ id: 'g-1', name: 'Reception' }] });
    expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: 'The selected groups could not be read again and may have changed. The server decides which devices the script runs on.',
    });
  });

  it('groups that the server skips: the press says that no device is reached', async () => {
    refused = true;
    render(modal());
    await chooseGroups('g-1');
    await waitFor(() => expect(runButton().getAttribute('aria-disabled')).toBe('true'));
    fireEvent.click(scheduleButton());
    await waitFor(() => expect(notices()).toBe('The selected groups have no devices you can run a script on.'));
    await expectNoHandOff();
  });

  it('groups above the limit: running is disabled, Schedule… is on, with the line about the limit', async () => {
    groupCount = 1200;
    render(modal());
    await chooseGroups('g-p');
    await screen.findByTestId('group-over-cap');
    expect(runButton().getAttribute('aria-disabled')).toBe('true');
    expect(scheduleButton().disabled).toBe(false);
    expect(notices()).toContain('The limit of 500 counts for each organization when it runs.');
    await press();
    expect(stored().target.items).toEqual([{ id: 'g-p', name: 'Every server' }]);
  });

  it('groups without a device: the press says so', async () => {
    groupCount = 0;
    render(modal());
    await chooseGroups('g-1');
    await screen.findByTestId('group-no-devices');
    fireEvent.click(scheduleButton());
    await waitFor(() => expect(notices()).toBe('The selected groups have no devices you can run a script on.'));
    await expectNoHandOff();
  });
});

describe('Schedule… and the checks of a run', () => {
  it('nothing chosen, or a wrong parameter: no hand-off', async () => {
    render(modal({ script: script({ parameters: [{ name: 'path', type: 'string', required: true }] }) }));
    await listed();
    fireEvent.change(screen.getByRole('textbox', { name: /path/ }), { target: { value: 'C:\\Temp' } });
    fireEvent.click(scheduleButton());
    expect(notices()).toBe('Please select at least one device');
    fireEvent.click(await listed());
    expect(notices()).toBe('');
    fireEvent.change(screen.getByRole('textbox', { name: /path/ }), { target: { value: '' } });
    fireEvent.click(scheduleButton());
    expect(notices()).toMatch(/path/);
    await expectNoHandOff();
  });

  it('a filter that is not finished: no hand-off, as for a run', async () => {
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
    fireEvent.click(screen.getByText('Advanced Filters'));
    await screen.findByTestId('script-advanced-filter-incomplete');
    fireEvent.click(scheduleButton());
    expect(notices()).toContain('Finish every condition');
    await expectNoHandOff();
  });

  it('the refusal for an unfinished filter goes when the filter is closed', async () => {
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
    fireEvent.click(screen.getByText('Advanced Filters'));
    await screen.findByTestId('script-advanced-filter-incomplete');
    fireEvent.click(scheduleButton());
    expect(notices()).toContain('Finish every condition');
    fireEvent.click(screen.getByText('Advanced Filters'));
    expect(notices()).toBe('');
    await press();
  });

  it('a browser that stores nothing: the dialog stays and says so', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
    fireEvent.click(scheduleButton());
    await waitFor(() => expect(notices()).toBe('The browser did not store the choice, so the editor cannot open with it.'));
    expect(navigateMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('the answer goes away when the script is run instead', async () => {
    render(modal());
    fireEvent.click(await listed());
    fireEvent.click(screen.getByText('host-d-3'));
    fireEvent.click(scheduleButton());
    await waitFor(() => expect(notices()).toContain('Some devices'));
    fireEvent.click(runButton());
    expect(screen.getByTestId('device-confirm-text')).toBeTruthy();
    expect(notices()).toBe('');
  });

  it('more devices than a run takes: no hand-off', async () => {
    render(modal({ initialDeviceIds: Array.from({ length: 501 }, (_, i) => `d-x${i}`) }));
    fireEvent.click(scheduleButton());
    expect(notices()).toContain('501');
    await expectNoHandOff();
  });

  it('after a run was sent there is no Schedule…', async () => {
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
    let answer!: (result: Awaited<ReturnType<Props['onExecute']>>) => void;
    onExecute.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(runButton());
    expect(scheduleButton()).toBeTruthy();
    fireEvent.click(runButton('Confirm Execute'));
    expect(screen.queryByTestId('script-run-schedule')).toBeNull();
    await act(async () => answer({ requestId: 'r', status: 'queued', targets: [{ requestedDeviceId: 'd-1', admission: 'rejected' }] } as never));
    expect(screen.queryByTestId('script-run-schedule')).toBeNull();
    expect(screen.queryByTestId('script-run-schedule-notices')).toBeNull();
  });

  it('a run that was clearly refused can be scheduled, and the refusal is no longer shown', async () => {
    onExecute.mockRejectedValue(new ActionError('No such script', 404));
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
    fireEvent.click(runButton());
    fireEvent.click(runButton('Confirm Execute'));
    await screen.findByTestId('script-execute-error');
    await press();
    expect(screen.queryByTestId('script-execute-error')).toBeNull();
  });

  it('an open question of the run is closed by the press, so no later click answers it', async () => {
    navigateMock.mockResolvedValue('stayed');
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
    fireEvent.click(runButton());
    expect(runButton('Confirm Execute')).toBeTruthy();
    await press();
    await settle();
    expect(slots()).toEqual([]);
    expect(screen.queryByTestId('device-confirm-text')).toBeNull();
    fireEvent.click(runButton());
    expect(onExecute).not.toHaveBeenCalled();
  });
});

describe('Schedule… while it works', () => {
  it('holds the inputs and the run while the organization is read, and gives them back', async () => {
    let open!: () => void;
    gate = new Promise((resolve) => { open = resolve; });
    delete owners['d-2'];
    render(modal({ script: script({ parameters: DAYS }), initialDeviceIds: ['d-1', 'd-2'] }));
    await listed();
    scheduleButton().focus();
    fireEvent.click(scheduleButton());
    expect(notices()).toBe('Reading the organization of the devices…');
    expect(document.activeElement).toBe(scheduleButton());
    expect(screen.getByDisplayValue('7').matches(':disabled')).toBe(true);
    expect(screen.getByTestId('run-target-mode-groups').matches(':disabled')).toBe(true);
    expect(runButton().getAttribute('aria-disabled')).toBe('true');
    expect(scheduleButton().getAttribute('aria-disabled')).toBe('true');
    // A second press does not ask again.
    fireEvent.click(scheduleButton());
    await act(async () => { open(); });
    await waitFor(() => expect(notices()).toContain('no longer available'));
    expect(ownerReads().filter((url) => url === '/devices/d-1')).toHaveLength(1);
    expect(screen.getByDisplayValue('7').matches(':disabled')).toBe(false);
  });

  it.each<[string, (view: ReturnType<typeof render>) => void]>([
    ['the dialog is closed by its page', (view) => view.rerender(modal({ isOpen: false, initialDeviceIds: ['d-1'] }))],
    ['the dialog is taken away', (view) => view.unmount()],
    ['another script takes its place', (view) => view.rerender(modal({ script: script({ id: 'sc-2' }), initialDeviceIds: ['d-1'] }))],
    ['the header changes', () => header('org-c')],
  ])('opens nothing when %s meanwhile', async (_what, change) => {
    let open!: () => void;
    gate = new Promise((resolve) => { open = resolve; });
    const view = render(modal({ initialDeviceIds: ['d-1'] }));
    await listed();
    fireEvent.click(scheduleButton());
    change(view);
    await act(async () => { open(); });
    await expectNoHandOff();
  });

  it('says so when the header changes during the read and nothing opens', async () => {
    let open!: () => void;
    gate = new Promise((resolve) => { open = resolve; });
    render(modal({ initialDeviceIds: ['d-1'] }));
    await listed();
    fireEvent.click(scheduleButton());
    header('org-c');
    await act(async () => { open(); });
    await waitFor(() => expect(notices()).toContain('could not be read. Try again.'));
    await expectNoHandOff();
  });

  it('cannot be closed once the editor is opening, and can be when it did not open', async () => {
    let stay!: () => void;
    navigateMock.mockReturnValue(new Promise((resolve) => { stay = () => resolve('stayed'); }));
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
    await press();
    expect((screen.getByText('Cancel') as HTMLButtonElement).getAttribute('aria-disabled')).toBe('true');
    expect(runButton().getAttribute('aria-disabled')).toBe('true');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { stay(); });
    expect(notices()).toBe('');
    fireEvent.click(screen.getByText('Cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('can be closed while the organization is read, and the answer that comes then opens nothing', async () => {
    let open!: () => void;
    gate = new Promise((resolve) => { open = resolve; });
    function Page() {
      const [shown, setShown] = useState(true);
      return shown ? modal({ initialDeviceIds: ['d-1'], onClose: () => setShown(false) }) : <p>closed</p>;
    }
    render(<Page />);
    await listed();
    fireEvent.click(scheduleButton());
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.getByText('closed')).toBeTruthy();
    const before = ownerReads().length;
    await act(async () => { open(); });
    await waitFor(() => expect(ownerReads().length).toBeGreaterThan(before)); // the answer did arrive
    await expectNoHandOff();
  });

  it('a second tap where the first one was does nothing', async () => {
    navigateMock.mockResolvedValue('stayed');
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
    const tap = (target: Element, at: number) => {
      const init = { bubbles: true, cancelable: true, detail: 1, clientX: at, clientY: at };
      const event = Object.assign(new MouseEvent('click', init), { pointerType: 'touch' });
      act(() => { target.dispatchEvent(event); });
    };
    tap(scheduleButton(), 100);
    await settle();
    tap(runButton(), 105);
    expect(screen.queryByTestId('device-confirm-text')).toBeNull();
    tap(runButton(), 300);
    expect(screen.getByTestId('device-confirm-text')).toBeTruthy();
  });

  it('the second half of a double click does nothing where the buttons have moved', async () => {
    navigateMock.mockResolvedValue('stayed');
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
    fireEvent.click(scheduleButton(), { detail: 1 });
    await settle();
    fireEvent.click(runButton(), { detail: 2 });
    expect(screen.queryByTestId('device-confirm-text')).toBeNull();
    // A new press counts again.
    fireEvent.click(runButton(), { detail: 1 });
    expect(screen.getByTestId('device-confirm-text')).toBeTruthy();
  });
});

describe('the way back', () => {
  const openLinked = async (hash: string) => {
    window.history.replaceState(null, '', `/scripts${hash}`);
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
  };

  it("leads to the list without this dialog's own link, in the entry and in the browser's Back", async () => {
    await openLinked('#q=clean&run=sc-1');
    await press();
    expect(stored().from).toBe('/scripts#q=clean');
    expect(window.location.hash).toBe('#q=clean');
  });

  it('keeps the link of an open run, which is not this dialog', async () => {
    await openLinked('#run=e-77');
    await press();
    expect(stored().from).toBe('/scripts#run=e-77');
    expect(window.location.hash).toBe('#run=e-77');
  });

  it('does not bring the link back for a dialog that was closed meanwhile', async () => {
    let open!: () => void;
    gate = new Promise((resolve) => { open = resolve; });
    window.history.replaceState(null, '', '/scripts#run=sc-1');
    const view = render(modal({ initialDeviceIds: ['d-1'] }));
    await listed();
    fireEvent.click(scheduleButton());
    view.unmount();
    await act(async () => { open(); });
    await settle();
    expect(window.location.hash).toBe('');
  });

  it('keeps the link of the dialog that stays open', async () => {
    navigateMock.mockResolvedValue('stayed');
    await openLinked('#q=clean&run=sc-1');
    await press();
    await waitFor(() => expect(window.location.hash).toBe('#q=clean&run=sc-1'));
  });
});

describe('who sees Schedule…', () => {
  it('nobody while flows are off', async () => {
    flows(false);
    render(modal());
    await listed();
    expect(screen.queryByTestId('script-run-schedule')).toBeNull();
    expect(screen.queryByTestId('script-run-schedule-notices')).toBeNull();
  });

  it('without automations:write it is disabled, with the reason, and the run stays', async () => {
    person({ permissions: [EDIT_SCRIPTS] });
    render(modal({ orgId: 'org-b' }));
    fireEvent.click(await listed());
    expect(scheduleButton().disabled).toBe(true);
    expect(notices()).toBe('Scheduling needs the permission to change automations.');
    expect(runButton().getAttribute('aria-disabled')).toBeNull();
  });

  it('an elevated script: blocked for a person who may not choose an identity, else as the system', async () => {
    person({ permissions: [READ, WRITE] });
    const view = render(modal({ script: script({ runAs: 'elevated', orgId: 'org-b' }) }));
    fireEvent.click(await listed());
    expect(notices()).toContain('cannot run a script elevated');
    act(() => person());
    view.rerender(modal({ script: script({ runAs: 'elevated', orgId: 'org-b' }) }));
    await press();
    expect(stored().runAs).toBe('system');
  });
});
