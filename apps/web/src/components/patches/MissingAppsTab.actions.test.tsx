import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { DeviceAction } from '../devices/list/deviceActions';
import '@/lib/i18n';

// Reinstall, Re-check and Dismiss for the rows of the Missing apps list (F18).

const hosted = vi.hoisted(() => ({ list: null as null | Record<string, any> }));
vi.mock('../devices/DevicesPage', () => ({
  HostedDeviceList: (props: { list: Record<string, any> }) => {
    hosted.list = props.list;
    return <div data-testid={props.list.testId} />;
  },
}));
vi.mock('../devices/list/DeviceListScopeGate', () => ({
  DeviceListScopeGate: ({ children }: { children: (c: unknown) => unknown }) => <>{children({ scope: 'all' })}</>,
}));
const api = vi.hoisted(() => ({ list: vi.fn(), repair: vi.fn(), recheck: vi.fn(), dismiss: vi.fn() }));
vi.mock('@/lib/api/brokenInstalls', () => ({
  listBrokenInstalls: api.list, repairBrokenInstall: api.repair, recheckBrokenInstall: api.recheck, dismissBrokenInstall: api.dismiss,
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toast }));

import MissingAppsTab from './MissingAppsTab';
import { forgetSentForTests } from './useMissingAppsActions';
import { useOrgStore } from '@/stores/orgStore';
import { encodeListFilter } from '../shared/list/useListHashState';

const row = (n: number, over: Record<string, unknown> = {}): DeviceRow =>
  ({
    id: `d${n}`, rowId: `agent:d${n}`, class: 'agent', hostname: `host-${n}`, displayName: null, orgName: 'Alpha',
    projections: { brokenInstall: { count: 1, packages: 'Zoom.Zoom', packageId: 'Zoom.Zoom', fromVersion: '1', failedVersion: '2' } },
    ...over,
  }) as unknown as DeviceRow;
const record = (id: string, over: Record<string, unknown> = {}) => ({
  id, provider: 'winget', packageId: 'Zoom.Zoom', displayName: 'Zoom', status: 'open', fromVersion: '1', failedVersion: '2',
  restoreResult: null, openedAt: '2026-12-19T00:00:00Z', closedAt: null, lastVerifiedAt: null, nextVerifyAt: null, alertId: null, ...over,
});
const answer = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as unknown as Response;
const ok = () => answer(200, { success: true });

const action = (id: string) => (hosted.list!.pageActions as DeviceAction[]).find((a) => a.id === `broken-install-${id}`)!;
async function start(id: string, rows: DeviceRow[]) {
  act(() => hosted.list!.onRowsLoaded(rows));
  await act(async () => { await action(id).run({ mode: 'ids', ids: rows.map((r) => r.rowId) } as never); });
  return screen.findByRole('dialog');
}
const confirm = () => fireEvent.click(screen.getByTestId('missing-apps-confirm-button'));
const ready = () => waitFor(() => expect(screen.getByTestId('missing-apps-confirm-button')).toHaveAttribute('aria-disabled', 'false'));

let view: ReturnType<typeof render>;
beforeEach(() => {
  vi.clearAllMocks();
  forgetSentForTests();
  useOrgStore.setState({ currentOrgId: null } as never);
  api.list.mockImplementation(async (deviceId: string) => [record(`r-${deviceId}`)]);
  api.repair.mockImplementation(async () => ok());
  api.recheck.mockImplementation(async () => ok());
  api.dismiss.mockImplementation(async () => ok());
  view = render(<MissingAppsTab />);
});

describe('Missing apps actions: what is offered', () => {
  it('offers the three on a row and on ticked rows, only with devices:execute and only for ticked rows', () => {
    for (const id of ['reinstall', 'recheck', 'dismiss']) {
      const a = action(id);
      expect(a.surfaces.sort(), id).toEqual(['bulk', 'row']);
      expect(a.permission, id).toBe('devices:execute');
      // The server takes one record at a time: nothing here can act on rows that were not read.
      expect(a.matching, id).toBe(false);
      expect(a.maxTargets, id).toBe(100);
      expect(a.appliesTo(row(1)), id).toBe(true);
      expect(a.visibleFor!(row(1, { class: 'network', projections: {} })), id).toBe(false);
      expect(a.appliesToFacts, id).toBeTypeOf('function');
    }
    expect(['reinstall', 'recheck', 'dismiss'].map((id) => action(id).label)).toEqual(['Reinstall', 'Re-check', 'Dismiss']);
  });
});

describe('Missing apps actions: one question, then the device page\'s requests', () => {
  it('names the number of devices and the app, and sends once per device', async () => {
    const dialog = await start('reinstall', [row(1), row(2)]);
    await waitFor(() => expect(dialog.textContent).toContain('Reinstall Zoom on 2 devices?'));
    expect(api.repair).not.toHaveBeenCalled();
    await ready();
    confirm();
    confirm();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.repair.mock.calls).toEqual([['d1', 'r-d1', 'previous'], ['d2', 'r-d2', 'previous']]);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Reinstall queued on 2 devices. The devices will report the results.' }));
    expect(screen.queryByTestId('missing-apps-result')).toBeNull();
    // The list reads again.
    expect(hosted.list!.refreshKey).toBe(1);
  });

  it('Re-check and Dismiss go to their own requests; Dismiss says what it means', async () => {
    await start('recheck', [row(1)]);
    await ready();
    confirm();
    await waitFor(() => expect(api.recheck).toHaveBeenCalledWith('d1', 'r-d1'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const dialog = await start('dismiss', [row(1)]);
    await waitFor(() => expect(dialog.textContent).toContain('Dismiss the alert about Zoom on 1 device?'));
    expect(dialog.textContent).toContain('The app was meant to be removed.');
    await ready();
    confirm();
    await waitFor(() => expect(api.dismiss).toHaveBeenCalledWith('d1', 'r-d1'));
  });

  it('cancelling sends nothing', async () => {
    const dialog = await start('dismiss', [row(1)]);
    await ready();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.dismiss).not.toHaveBeenCalled();
  });
});

describe('Missing apps actions: more than one app', () => {
  beforeEach(() => {
    api.list.mockImplementation(async (deviceId: string) =>
      deviceId === 'd1' ? [record('r1'), record('r2', { packageId: 'Git.Git', displayName: null })] : [record('r3')]);
  });

  it('asks which apps, and sends only the chosen one', async () => {
    const dialog = await start('recheck', [row(1), row(2)]);
    const git = await within(dialog).findByRole('checkbox', { name: /Git\.Git.*1 device/ });
    expect(within(dialog).getByRole('checkbox', { name: /Zoom.*2 devices/ })).not.toBeChecked();
    expect(git).not.toBeChecked();
    expect(screen.getByTestId('missing-apps-confirm-button')).toHaveAttribute('aria-disabled', 'true');
    confirm();
    expect(api.recheck).not.toHaveBeenCalled();
    fireEvent.click(git);
    await waitFor(() => expect(dialog.textContent).toContain('Re-check Git.Git on 1 device?'));
    confirm();
    await waitFor(() => expect(api.recheck.mock.calls).toEqual([['d1', 'r2']]));
  });

  it('does not ask when each device is missing one app, and names every app', async () => {
    api.list.mockImplementation(async (deviceId: string) =>
      [deviceId === 'd1' ? record('r1') : record('r2', { packageId: 'Git.Git', displayName: null })]);
    const dialog = await start('recheck', [row(1), row(2)]);
    await waitFor(() => expect(dialog.textContent).toMatch(/Re-check (Git\.Git, Zoom|Zoom, Git\.Git) on 2 devices\?/));
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
  });
});

describe('Missing apps actions: what is left out', () => {
  it('Reinstall leaves out an app whose earlier version is not known, and says so', async () => {
    api.list.mockImplementation(async (deviceId: string) => [record(`r-${deviceId}`, deviceId === 'd2' ? { fromVersion: null } : {})]);
    const dialog = await start('reinstall', [row(1), row(2)]);
    await waitFor(() => expect(dialog.textContent).toContain('Reinstall Zoom on 1 device?'));
    expect(dialog.textContent).toContain('the version before the update is not known: host-2 (Zoom)');
    await ready();
    confirm();
    await waitFor(() => expect(api.repair.mock.calls).toEqual([['d1', 'r-d1', 'previous']]));
  });

  it('names a device whose records cannot be read, and one with nothing open any more', async () => {
    api.list.mockImplementation(async (deviceId: string) => {
      if (deviceId === 'd2') throw new Error('boom');
      return [record(`r-${deviceId}`, deviceId === 'd3' ? { status: 'recovered' } : {})];
    });
    const dialog = await start('recheck', [row(1), row(2), row(3)]);
    await waitFor(() => expect(dialog.textContent).toContain('Re-check Zoom on 1 device?'));
    expect(dialog.textContent).toContain('1 device could not be read and is left out: host-2.');
    expect(dialog.textContent).toContain('1 device is no longer missing an app.');
  });

  it('cannot be confirmed when nothing is left', async () => {
    api.list.mockResolvedValue([]);
    const dialog = await start('recheck', [row(1)]);
    await waitFor(() => expect(dialog.textContent).toContain('There is nothing to do on the selected devices.'));
    confirm();
    expect(api.recheck).not.toHaveBeenCalled();
  });
});

describe('Missing apps actions: the result', () => {
  it('names each device and app that failed, with the device page\'s reason', async () => {
    api.repair.mockImplementation(async (deviceId: string) => (deviceId === 'd2' ? answer(409, { error: 'old', code: 'agent_too_old' }) : ok()));
    await start('reinstall', [row(1), row(2), row(3)]);
    await ready();
    confirm();
    const result = await screen.findByTestId('missing-apps-result');
    expect(result.textContent).toContain('Reinstall queued on 2 devices.');
    expect(result.textContent).toContain('Not done on: host-2 (Zoom)');
    expect(result.textContent).toContain('Update the Breeze agent on this device to repair from here.');
    expect(toast).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('missing-apps-result-dismiss'));
    expect(screen.queryByTestId('missing-apps-result')).toBeNull();
  });

  it('stops after the server asks for a two-factor session: every other request would be refused too', async () => {
    api.repair.mockImplementation(async () => answer(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    await start('reinstall', [row(1), row(2), row(3)]);
    await ready();
    confirm();
    const result = await screen.findByTestId('missing-apps-result');
    expect(api.repair).toHaveBeenCalledTimes(1);
    expect(result.textContent).toContain('host-1 (Zoom), host-2 (Zoom), host-3 (Zoom)');
    expect(result.textContent).toContain('two-factor');
  });

  it.each([
    ['the connection was lost', async () => { throw new TypeError('Failed to fetch'); }],
    ['a gateway answered', async () => answer(504, null)],
    ['the answer was not the API\'s', async () => answer(200, null)],
  ])('does not send again what may have been done (%s)', async (_name, lost) => {
    api.recheck.mockImplementation(async (deviceId: string) => (deviceId === 'd1' ? lost() : ok()));
    await start('recheck', [row(1), row(2)]);
    await ready();
    confirm();
    const result = await screen.findByTestId('missing-apps-result');
    expect(result.textContent).toContain('No answer came back for these.');
    expect(within(result).getByTestId('missing-apps-result-unknown').textContent).toContain('host-1 (Zoom)');
    expect(result.textContent).toContain('Re-check queued on 1 device.');
    expect(toast).not.toHaveBeenCalled();
    // The record is still open. Asking again leaves both out: one queued, one perhaps.
    const dialog = await start('recheck', [row(1), row(2)]);
    await waitFor(() => expect(dialog.textContent).toContain('already sent from this page: host-1 (Zoom), host-2 (Zoom)'));
    confirm();
    expect(api.recheck).toHaveBeenCalledTimes(2);
  });

  it('a repair that was queued is not queued again by a re-check, but the alert can still be dismissed', async () => {
    await start('reinstall', [row(1)]);
    await ready();
    confirm();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const again = await start('recheck', [row(1)]);
    await waitFor(() => expect(again.textContent).toContain('There is nothing to do'));
    fireEvent.click(within(again).getByRole('button', { name: 'Cancel' }));
    await start('dismiss', [row(1)]);
    await ready();
    confirm();
    await waitFor(() => expect(api.dismiss).toHaveBeenCalledTimes(1));
  });

  it('a question asked for one organization is not answered in another', async () => {
    await start('dismiss', [row(1)]);
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.dismiss).not.toHaveBeenCalled();
  });

  it('nor under another filter of the list', async () => {
    await start('dismiss', [row(1)]);
    const filter = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
    act(() => {
      window.history.replaceState(null, '', `/patches#missing-apps&missing.filters=${encodeListFilter(filter as never)}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    window.history.replaceState(null, '', '/patches');
    expect(api.dismiss).not.toHaveBeenCalled();
  });

  it('a second action waits until the first is sent, and says so', async () => {
    let answered!: () => void;
    api.repair.mockImplementation(() => new Promise((resolve) => { answered = () => resolve(ok()); }));
    await start('reinstall', [row(1)]);
    await ready();
    confirm();
    await waitFor(() => expect(api.repair).toHaveBeenCalledTimes(1));
    await act(async () => { await action('dismiss').run({ mode: 'ids', ids: ['agent:d1'] } as never); });
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('still being sent') }));
    expect(api.list).toHaveBeenCalledTimes(1);
    await act(async () => answered());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Missing apps actions: requests that were never sent', () => {
  const named = (name: string) => Object.assign(new Error('session'), { name });

  it.each(['AuthRefreshUnavailableError', 'AuthThrottledError'])('are told as not done, stop the rest, and can be sent again (%s)', async (name) => {
    api.repair.mockRejectedValueOnce(named(name));
    await start('reinstall', [row(1), row(2)]);
    await ready();
    confirm();
    const result = await screen.findByTestId('missing-apps-result');
    expect(result.textContent).toContain('Not done on: host-1 (Zoom), host-2 (Zoom)');
    expect(result.textContent).toContain('You are still signed in');
    expect(within(result).queryByTestId('missing-apps-result-unknown')).toBeNull();
    // Without a session every other request would fail the same way.
    expect(api.repair).toHaveBeenCalledTimes(1);
    const dialog = await start('reinstall', [row(1), row(2)]);
    await waitFor(() => expect(dialog.textContent).toContain('Reinstall Zoom on 2 devices?'));
    await ready();
    confirm();
    await waitFor(() => expect(api.repair).toHaveBeenCalledTimes(3));
  });

  it('a session that ended leaves the message to the sign-in page', async () => {
    api.repair.mockRejectedValueOnce(named('AuthSessionExpiredError'));
    await start('reinstall', [row(1), row(2)]);
    await ready();
    confirm();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.repair).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('missing-apps-result')).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it('names an app whose earlier command has not finished on the device', async () => {
    api.repair.mockImplementation(async () => answer(409, { error: 'server words', code: 'already_queued', commandId: 'c1' }));
    await start('reinstall', [row(1)]);
    await ready();
    confirm();
    const result = await screen.findByTestId('missing-apps-result');
    expect(result.textContent).toContain('Not done on: host-1 (Zoom)');
    expect(result.textContent).toContain('has not finished on the device yet');
  });
});

describe('Missing apps actions: the words of the question', () => {
  it('Reinstall says which version comes back, how, and what an offline device does', async () => {
    const dialog = await start('reinstall', [row(1)]);
    await ready();
    expect(dialog.textContent).toContain('Each device gets back the version it had before the update.');
    expect(dialog.textContent).toContain('installed in the background');
    expect(dialog.textContent).toContain('offline');
  });

  it('what was already sent can be sent again after the page is loaded again, and the question says so', async () => {
    await start('reinstall', [row(1)]);
    await ready();
    confirm();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const dialog = await start('reinstall', [row(1)]);
    await waitFor(() => expect(dialog.textContent).toContain('already sent from this page: host-1 (Zoom)'));
    expect(dialog.textContent).toContain('reload this page');
  });
});

describe('Missing apps actions: leaving the tab', () => {
  it('what may have been sent is still not sent again after coming back', async () => {
    api.repair.mockImplementation(async () => answer(504, null));
    await start('reinstall', [row(1)]);
    await ready();
    confirm();
    await screen.findByTestId('missing-apps-result');
    view.unmount();
    view = render(<MissingAppsTab />);
    const dialog = await start('reinstall', [row(1)]);
    await waitFor(() => expect(dialog.textContent).toContain('already sent from this page: host-1 (Zoom)'));
    confirm();
    expect(api.repair).toHaveBeenCalledTimes(1);
  });

  it('once the device has reported and the app is still missing, it can be sent again', async () => {
    await start('recheck', [row(1)]);
    await ready();
    confirm();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    api.list.mockResolvedValue([record('r-d1', { lastVerifiedAt: '2026-12-24T00:00:00Z' })]);
    await start('reinstall', [row(1)]);
    await ready();
    confirm();
    await waitFor(() => expect(api.repair).toHaveBeenCalledTimes(1));
  });

  it('requests still under way are not sent by a second question, and what failed is told on the next page', async () => {
    let refuse!: () => void;
    api.repair.mockImplementation((deviceId: string) =>
      deviceId === 'd1' ? new Promise((resolve) => { refuse = () => resolve(answer(409, { error: 'old', code: 'agent_too_old' })); }) : Promise.resolve(ok()));
    await start('reinstall', [row(1), row(2)]);
    await ready();
    confirm();
    await waitFor(() => expect(api.repair).toHaveBeenCalledTimes(1));
    view.unmount();
    view = render(<MissingAppsTab />);
    const dialog = await start('reinstall', [row(1), row(2)]);
    await waitFor(() => expect(dialog.textContent).toContain('already sent from this page: host-1 (Zoom), host-2 (Zoom)'));
    await act(async () => refuse());
    await waitFor(() => expect(toast).toHaveBeenCalledWith({
      type: 'warning',
      message: '1 action on missing apps failed or got no answer. Open Missing apps to see which apps are still missing.',
    }));
    expect(api.repair.mock.calls.map(([deviceId]) => deviceId)).toEqual(['d1', 'd2']);
  });
});
