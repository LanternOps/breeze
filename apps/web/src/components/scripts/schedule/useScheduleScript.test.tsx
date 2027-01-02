import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { FLOW_PREFILL_STORAGE_PREFIX, flowPrefillKeyOf, readFlowPrefill, readListSelection } from '@/lib/flowPrefill';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useOrgStore } from '@/stores/orgStore';
import type { ScheduleRequest } from './scheduleRules';
import { useScheduleScript, type ScheduleOptions } from './useScheduleScript';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
const fetchMock = vi.mocked(fetchWithAuth);
const navigateMock = vi.mocked(navigateTo);

const READ = { resource: 'automations', action: 'read' };
const WRITE = { resource: 'automations', action: 'write' };
const EDIT_SCRIPTS = { resource: 'scripts', action: 'write' };
const person = (change: Record<string, unknown> = {}) =>
  useAuthStore.setState({ user: { id: 'user-1', permissions: [READ, WRITE, EDIT_SCRIPTS], canManagePartnerWide: true, ...change } as never });
const flows = (enabled: boolean, loaded = true) =>
  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: enabled }, loaded, load: async () => {} }));
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
/** An API where d1 is a device of org-c. */
const serve = async (url: string) => (url.startsWith('/devices/options?')
  ? answer({ data: [{ id: 'd1', hostname: 'PC-1', displayName: null, siteId: 'site-7' }] })
  : answer({ id: 'd1', orgId: 'org-c', siteId: 'site-7' }));
const slots = () => Object.keys(sessionStorage).filter((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX));

const request = (change: Partial<ScheduleRequest> = {}): ScheduleRequest => ({
  script: { id: 's1', name: 'Clean', orgId: null, runAs: 'system' },
  runAs: 'system',
  target: { type: 'devices', devices: [{ id: 'd1', name: 'PC-1', orgId: 'org-b', siteId: 'site-1' }] },
  ...change,
});
/** The dialog is open. */
const open = { isCurrent: () => true };
const unknownDevice: ScheduleRequest['target'] = { type: 'devices', devices: [{ id: 'd1', name: 'PC-1' }] };
const partnerGroup: ScheduleRequest['target'] = { type: 'groups', groups: [{ id: 'g1', name: 'Servers', orgId: null, partnerWide: true }] };

const stored = () => readFlowPrefill(flowPrefillKeyOf(navigateMock.mock.calls[0]![0].split('#')[1]!)!, 'user-1')!.prefill;

beforeEach(() => {
  sessionStorage.clear();
  fetchMock.mockReset();
  navigateMock.mockReset().mockResolvedValue('soft');
  window.history.replaceState(null, '', '/devices?view=all#q=os%3Awindows');
  useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false });
  person();
  flows(true);
});
afterEach(() => vi.restoreAllMocks());

describe('useScheduleScript: is there a button', () => {
  it('not available while flows are off or not known', () => {
    flows(false);
    const { result } = renderHook(() => useScheduleScript());
    expect(result.current.available).toBe(false);
    act(() => flows(true, false));
    expect(result.current.available).toBe(false);
    act(() => flows(true));
    expect(result.current.available).toBe(true);
  });

  it('not available while the permissions are not read: no reason is claimed that may be wrong', () => {
    person({ permissions: undefined });
    const { result } = renderHook(() => useScheduleScript());
    expect(result.current.available).toBe(false);
  });

  it('stores nothing when it is pressed while it is not available', async () => {
    flows(false);
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request(), open)).toBe(false));
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('without automations:write the button is there, blocked, and a press stores nothing', async () => {
    person({ permissions: [READ, EDIT_SCRIPTS] });
    const { result } = renderHook(() => useScheduleScript());
    expect(result.current.available).toBe(true);
    expect(result.current.blockFor(request().script, request().target)).toBe('no_permission');
    await act(async () => expect(await result.current.schedule(request({ target: unknownDevice }), open)).toBe(false));
    expect(result.current.message).toBe('Scheduling needs the permission to change automations.');
    expect(slots()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('writing alone is not enough: the pages of a flow cannot be read then', () => {
    person({ permissions: [WRITE, EDIT_SCRIPTS] });
    const { result } = renderHook(() => useScheduleScript());
    expect(result.current.available).toBe(true);
    expect(result.current.blockFor(request().script, request().target)).toBe('no_permission');
  });

  it.each([[false], [undefined]])('a partner-wide group is blocked while the right to partner-wide items is %s', (canManagePartnerWide) => {
    person({ canManagePartnerWide });
    const { result } = renderHook(() => useScheduleScript());
    expect(result.current.blockFor(request().script, partnerGroup)).toBe('partner_forbidden');
  });

  it('an elevated script is blocked for a person who may not edit scripts', () => {
    person({ permissions: [READ, WRITE] });
    const { result } = renderHook(() => useScheduleScript());
    expect(result.current.blockFor({ ...request().script, runAs: 'elevated' }, request().target)).toBe('elevated');
  });
});

describe('useScheduleScript: the hand-off', () => {
  it('stores, then navigates; the owner is the one of the devices, not of the header', async () => {
    const { result } = renderHook(() => useScheduleScript());
    navigateMock.mockImplementation(async () => {
      expect(slots()).toHaveLength(1);
      return 'soft';
    });
    await act(async () => expect(await result.current.schedule(request({ parameters: { days: 7 }, runAs: 'user' }), open)).toBe(true));
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(navigateMock.mock.calls[0]![0]).toMatch(/^\/flows\/new#from=@[0-9a-f]{32}$/);
    expect(stored()).toEqual({
      owner: { scope: 'organization', orgId: 'org-b' },
      script: { id: 's1', name: 'Clean' },
      parameters: { days: 7 },
      runAs: 'user',
      target: { type: 'devices', items: [{ id: 'd1', name: 'PC-1' }] },
      siteId: 'site-1',
      flowName: 'Clean on PC-1',
      from: '/devices?view=all#q=os%3Awindows',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.message).toBeNull();
  });

  it('is busy until the page is left, without a word about a read that there was not', async () => {
    let arrive!: () => void;
    navigateMock.mockReturnValue(new Promise((resolve) => { arrive = () => resolve('soft'); }));
    const { result } = renderHook(() => useScheduleScript());
    let left!: Promise<boolean>;
    act(() => { left = result.current.schedule(request(), open); });
    await waitFor(() => expect(navigateMock).toHaveBeenCalled());
    expect(result.current.busy).toBe(true);
    expect(result.current.message).toBeNull();
    await act(async () => { arrive(); await left; });
    expect(result.current.busy).toBe(false);
  });

  /** A press whose navigation waits until `settle`; its dialog is closed meanwhile. */
  const leaving = async () => {
    let settle!: (mode: 'soft' | 'stayed') => void;
    navigateMock.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
    let isOpen = true;
    const hook = renderHook(() => useScheduleScript());
    let left!: Promise<boolean>;
    act(() => { left = hook.result.current.schedule(request(), { isCurrent: () => isOpen }); });
    await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
    isOpen = false;
    return { ...hook, settle: async (mode: 'soft' | 'stayed') => { await act(async () => { settle(mode); await left; }); return left; } };
  };

  it('while the page is being left no other press counts, from the same place or another one', async () => {
    const { result, settle } = await leaving();
    const other = renderHook(() => useScheduleScript());
    for (const place of [result, other.result]) {
      await act(async () => expect(await place.current.schedule(request(), open)).toBe(false));
    }
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(slots()).toHaveLength(1);
    expect(await settle('soft')).toBe(true);
  });

  it('a navigation that the person cancels frees the button again', async () => {
    const { result, settle } = await leaving();
    expect(await settle('stayed')).toBe(false);
    expect(slots()).toEqual([]);
    await act(async () => expect(await result.current.schedule(request(), open)).toBe(true));
    expect(slots()).toHaveLength(1);
  });

  it('a navigation that fails frees the button again', async () => {
    navigateMock.mockRejectedValueOnce(new Error('no'));
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => { await expect(result.current.schedule(request(), open)).rejects.toThrow('no'); });
    await act(async () => expect(await result.current.schedule(request(), open)).toBe(true));
  });

  it('the way back does not name an earlier choice', async () => {
    window.history.replaceState(null, '', `/devices#q=x&from=@${'a'.repeat(32)}&page=2`);
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => { await result.current.schedule(request(), open); });
    expect(stored().from).toBe('/devices#q=x&page=2');
  });

  it('an identity that the person may no longer choose: says so, stores nothing; the own one goes on', async () => {
    const { result } = renderHook(() => useScheduleScript());
    act(() => person({ permissions: [READ, WRITE] }));
    await act(async () => expect(await result.current.schedule(request({ runAs: 'user' }), open)).toBe(false));
    expect(result.current.message).toBe("You can no longer choose the identity. Take the script's own.");
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
    await act(async () => expect(await result.current.schedule(request(), open)).toBe(true));
    expect(stored()).not.toHaveProperty('runAs');
  });

  it('counts several devices in the name', async () => {
    const { result } = renderHook(() => useScheduleScript());
    const devices = ['d1', 'd2'].map((id) => ({ id, name: id, orgId: 'org-b' }));
    await act(async () => { await result.current.schedule(request({ target: { type: 'devices', devices } }), open); });
    expect(stored().flowName).toBe('Clean on 2 devices');
  });

  it('a partner-wide group makes a partner-wide flow', async () => {
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => { await result.current.schedule(request({ target: partnerGroup }), open); });
    expect(stored()).toMatchObject({ owner: { scope: 'partner' }, target: { type: 'groups', items: [{ id: 'g1', name: 'Servers' }] } });
  });

  it('hands the key to keepKey before it navigates, and stores the ticks with the choice', async () => {
    const { result } = renderHook(() => useScheduleScript());
    const order: string[] = [];
    let kept = '';
    navigateMock.mockImplementation(async () => { order.push('navigate'); return 'soft'; });
    const keepKey = (key: string) => { kept = key; order.push('keep'); };
    await act(async () => { await result.current.schedule(request(), { ...open, listSelection: { v: 1 }, keepKey }); });
    expect(order).toEqual(['keep', 'navigate']);
    expect(readListSelection(kept, 'user-1')).toEqual({ v: 1 });
  });

  it('a refused store keeps the page and says so', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    const keepKey = vi.fn();
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request(), { ...open, keepKey })).toBe(false));
    expect(result.current.message).toBe('The browser did not store the choice, so the editor cannot open with it.');
    expect(result.current.busy).toBe(false);
    expect(keepKey).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it.each([[{ list: ['a'] }], [{ n: Number.NaN }], [{ o: {} }], [{ x: null }]])(
    'a parameter that the entry cannot hold keeps the page and says so: %o', async (parameters) => {
      const { result } = renderHook(() => useScheduleScript());
      await act(async () => expect(await result.current.schedule(request({ parameters }), open)).toBe(false));
      expect(result.current.message).toMatch(/did not store the choice/);
      expect(navigateMock).not.toHaveBeenCalled();
    });

  it('a person who stays because of unsaved work leaves no entry behind', async () => {
    navigateMock.mockResolvedValue('stayed');
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request(), open)).toBe(false));
    expect(slots()).toEqual([]);
  });

  it('goes on when keepKey fails: only the ticks are lost', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request(), { ...open, keepKey: () => { throw new Error('no'); } })).toBe(true));
    expect(navigateMock).toHaveBeenCalledTimes(1);
  });
});

describe('useScheduleScript: an organization that no page showed', () => {
  it('reads it on the press', async () => {
    fetchMock.mockImplementation(serve);
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request({ target: unknownDevice }), open)).toBe(true));
    expect(stored()).toMatchObject({ owner: { scope: 'organization', orgId: 'org-c' }, siteId: 'site-7' });
  });

  it('devices that are not available: says what is known, stores nothing', async () => {
    fetchMock.mockImplementation(serve);
    const { result } = renderHook(() => useScheduleScript());
    const target: ScheduleRequest['target'] = { type: 'devices', devices: [{ id: 'd1', name: 'A' }, { id: 'd2', name: 'B' }] };
    await act(async () => expect(await result.current.schedule(request({ target }), open)).toBe(false));
    expect(result.current.message)
      .toBe('Some devices belong to another organization or are no longer available. Choose the devices again.');
    expect(slots()).toEqual([]);
  });

  it('a script of another organization than the one that was read: says the reason, stores nothing', async () => {
    fetchMock.mockImplementation(serve);
    const { result } = renderHook(() => useScheduleScript());
    const script = { ...request().script, orgId: 'org-a' };
    expect(result.current.blockFor(script, unknownDevice)).toBeNull();
    await act(async () => expect(await result.current.schedule(request({ script, target: unknownDevice }), open)).toBe(false));
    expect(result.current.message).toBe('This script belongs to another organization than the chosen devices or groups.');
    expect(slots()).toEqual([]);
  });

  it('a failed read never falls back to the organization of the header, and a new press can work', async () => {
    fetchMock.mockResolvedValueOnce(answer({}, 500));
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request({ target: unknownDevice }), open)).toBe(false));
    expect(result.current.message).toBe('The organization of the devices could not be read. Try again.');
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
    fetchMock.mockImplementation(serve);
    await act(async () => expect(await result.current.schedule(request({ target: unknownDevice }), open)).toBe(true));
    expect(result.current.message).toBeNull();
  });

  it('a group without a known organization is not scheduled either', async () => {
    const { result } = renderHook(() => useScheduleScript());
    const target: ScheduleRequest['target'] = { type: 'groups', groups: [{ id: 'g1', name: 'G', partnerWide: false }] };
    await act(async () => expect(await result.current.schedule(request({ target }), open)).toBe(false));
    expect(result.current.message).toMatch(/could not be read/);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  /** A press whose read waits until `arrive`. */
  const waiting = async (opts: ScheduleOptions = open, change: Partial<ScheduleRequest> = {}) => {
    let arrive!: (response: Response) => void;
    fetchMock.mockImplementation(serve).mockReturnValueOnce(new Promise((resolve) => { arrive = resolve; }));
    const hook = renderHook(() => useScheduleScript());
    let left!: Promise<boolean>;
    act(() => { left = hook.result.current.schedule(request({ target: unknownDevice, ...change }), opts); });
    await waitFor(() => expect(hook.result.current.busy).toBe(true));
    return { ...hook, finish: async () => { arrive(answer({ orgId: 'org-c' })); await act(async () => { await left; }); return left; } };
  };

  it('a second press while reading does nothing', async () => {
    const { result, finish } = await waiting();
    expect(result.current.message).toBe('Reading the organization of the devices…');
    await act(async () => expect(await result.current.schedule(request(), open)).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
    expect(await finish()).toBe(true);
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(result.current.busy).toBe(false);
  });

  it('opens nothing after the dialog was closed', async () => {
    let isOpen = true;
    const { finish } = await waiting({ isCurrent: () => isOpen });
    isOpen = false;
    expect(await finish()).toBe(false);
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('a press in the next dialog counts, although the read of the closed one still waits', async () => {
    let isOpen = true;
    const { result, finish } = await waiting({ isCurrent: () => isOpen });
    isOpen = false;
    await act(async () => expect(await result.current.schedule(request(), open)).toBe(true));
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(stored().owner).toEqual({ scope: 'organization', orgId: 'org-b' });
    expect(result.current.busy).toBe(false);
    expect(await finish()).toBe(false);
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(slots()).toHaveLength(1);
    expect(result.current.message).toBeNull();
  });

  it('opens nothing after flows were switched off', async () => {
    const { finish } = await waiting();
    act(() => flows(false));
    expect(await finish()).toBe(false);
    expect(slots()).toEqual([]);
  });

  it('opens nothing after the page is gone', async () => {
    const { unmount, finish } = await waiting();
    unmount();
    expect(await finish()).toBe(false);
    expect(slots()).toEqual([]);
  });

  it('opens nothing after the header went to another organization', async () => {
    const { result, finish } = await waiting();
    act(() => useOrgStore.setState({ currentOrgId: 'org-z' }));
    expect(await finish()).toBe(false);
    expect(slots()).toEqual([]);
    // The dialog is still there, so it says what became of the press.
    expect(result.current.message).toBe('The organization of the devices could not be read. Try again.');
    expect(result.current.busy).toBe(false);
  });

  it('stores nothing when another place has begun to leave the page while it read', async () => {
    const { finish } = await waiting();
    let settle!: () => void;
    navigateMock.mockReturnValueOnce(new Promise((resolve) => { settle = () => resolve('soft'); }));
    const other = renderHook(() => useScheduleScript());
    let left!: Promise<boolean>;
    act(() => { left = other.result.current.schedule(request(), open); });
    await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
    expect(await finish()).toBe(false);
    expect(slots()).toHaveLength(1);
    await act(async () => { settle(); expect(await left).toBe(true); });
    expect(navigateMock).toHaveBeenCalledTimes(1);
  });

  it('says nothing about it once the dialog is closed', async () => {
    let isOpen = true;
    const { result, finish } = await waiting({ isCurrent: () => isOpen });
    act(() => useOrgStore.setState({ currentOrgId: 'org-z' }));
    isOpen = false;
    expect(await finish()).toBe(false);
    expect(result.current.message).toBeNull();
  });

  it('opens nothing when the person may no longer choose the identity by then', async () => {
    const { result, finish } = await waiting(open, { runAs: 'user' });
    act(() => person({ permissions: [READ, WRITE] }));
    expect(await finish()).toBe(false);
    expect(result.current.message).toBe("You can no longer choose the identity. Take the script's own.");
    expect(slots()).toEqual([]);
  });

  it('opens nothing for another person, or without the permission by then', async () => {
    const first = await waiting();
    act(() => person({ id: 'user-2' }));
    expect(await first.finish()).toBe(false);
    first.unmount();
    act(() => person());
    const second = await waiting();
    act(() => person({ permissions: [] }));
    expect(await second.finish()).toBe(false);
    expect(second.result.current.message).toMatch(/needs the permission/);
    expect(slots()).toEqual([]);
  });
});
