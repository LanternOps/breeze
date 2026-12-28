import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { FLOW_PREFILL_STORAGE_PREFIX, flowPrefillKeyOf, readFlowPrefill, readListSelection } from '@/lib/flowPrefill';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { useOrgStore } from '@/stores/orgStore';
import type { ScheduleRequest } from './scheduleRules';
import { useScheduleScript } from './useScheduleScript';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
const fetchMock = vi.mocked(fetchWithAuth);
const navigateMock = vi.mocked(navigateTo);

const WRITE = { resource: 'automations', action: 'write' };
const EDIT_SCRIPTS = { resource: 'scripts', action: 'write' };
const person = (change: Record<string, unknown> = {}) =>
  useAuthStore.setState({ user: { id: 'user-1', permissions: [WRITE, EDIT_SCRIPTS], canManagePartnerWide: true, ...change } as never });
const flows = (enabled: boolean, loaded = true) =>
  useFeaturesStore.setState((s) => ({ features: { ...s.features, flows: enabled }, loaded, load: async () => {} }));
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const slots = () => Object.keys(sessionStorage).filter((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX));

const request = (change: Partial<ScheduleRequest> = {}): ScheduleRequest => ({
  script: { id: 's1', name: 'Clean', orgId: null, runAs: 'system' },
  runAs: 'system',
  target: { type: 'devices', devices: [{ id: 'd1', name: 'PC-1', orgId: 'org-b', siteId: 'site-1' }] },
  ...change,
});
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
    await act(async () => expect(await result.current.schedule(request())).toBe(false));
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('without automations:write the button is there, blocked, and a press stores nothing', async () => {
    person({ permissions: [{ resource: 'automations', action: 'read' }, EDIT_SCRIPTS] });
    const { result } = renderHook(() => useScheduleScript());
    expect(result.current.available).toBe(true);
    expect(result.current.blockFor(request().script, request().target)).toBe('no_permission');
    await act(async () => expect(await result.current.schedule(request({ target: unknownDevice }))).toBe(false));
    expect(result.current.message).toBe('Scheduling needs the permission to change automations.');
    expect(slots()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([[false], [undefined]])('a partner-wide group is blocked while the right to partner-wide items is %s', (canManagePartnerWide) => {
    person({ canManagePartnerWide });
    const { result } = renderHook(() => useScheduleScript());
    expect(result.current.blockFor(request().script, partnerGroup)).toBe('partner_forbidden');
  });

  it('an elevated script is blocked for a person who may not edit scripts', () => {
    person({ permissions: [WRITE] });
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
    await act(async () => expect(await result.current.schedule(request({ parameters: { days: 7 }, runAs: 'user' }))).toBe(true));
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
    act(() => { left = result.current.schedule(request()); });
    await waitFor(() => expect(navigateMock).toHaveBeenCalled());
    expect(result.current.busy).toBe(true);
    expect(result.current.message).toBeNull();
    await act(async () => { arrive(); await left; });
    expect(result.current.busy).toBe(false);
  });

  it('the way back does not name an earlier choice', async () => {
    window.history.replaceState(null, '', `/devices#q=x&from=@${'a'.repeat(32)}&page=2`);
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => { await result.current.schedule(request()); });
    expect(stored().from).toBe('/devices#q=x&page=2');
  });

  it('counts several devices in the name', async () => {
    const { result } = renderHook(() => useScheduleScript());
    const devices = ['d1', 'd2'].map((id) => ({ id, name: id, orgId: 'org-b' }));
    await act(async () => { await result.current.schedule(request({ target: { type: 'devices', devices } })); });
    expect(stored().flowName).toBe('Clean on 2 devices');
  });

  it('a partner-wide group makes a partner-wide flow', async () => {
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => { await result.current.schedule(request({ target: partnerGroup })); });
    expect(stored()).toMatchObject({ owner: { scope: 'partner' }, target: { type: 'groups', items: [{ id: 'g1', name: 'Servers' }] } });
  });

  it('hands the key to keepKey before it navigates, and stores the ticks with the choice', async () => {
    const { result } = renderHook(() => useScheduleScript());
    const order: string[] = [];
    let kept = '';
    navigateMock.mockImplementation(async () => { order.push('navigate'); return 'soft'; });
    const keepKey = (key: string) => { kept = key; order.push('keep'); };
    await act(async () => { await result.current.schedule(request(), { listSelection: { v: 1 }, keepKey }); });
    expect(order).toEqual(['keep', 'navigate']);
    expect(readListSelection(kept, 'user-1')).toEqual({ v: 1 });
  });

  it('a refused store keeps the page and says so', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    const keepKey = vi.fn();
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request(), { keepKey })).toBe(false));
    expect(result.current.message).toBe('The browser did not store the choice, so the editor cannot open with it.');
    expect(result.current.busy).toBe(false);
    expect(keepKey).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it.each([[{ list: ['a'] }], [{ n: Number.NaN }], [{ o: {} }], [{ x: null }]])(
    'a parameter that the entry cannot hold keeps the page and says so: %o', async (parameters) => {
      const { result } = renderHook(() => useScheduleScript());
      await act(async () => expect(await result.current.schedule(request({ parameters }))).toBe(false));
      expect(result.current.message).toMatch(/did not store the choice/);
      expect(navigateMock).not.toHaveBeenCalled();
    });

  it('a person who stays because of unsaved work leaves no entry behind', async () => {
    navigateMock.mockResolvedValue('stayed');
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request())).toBe(false));
    expect(slots()).toEqual([]);
  });

  it('goes on when keepKey fails: only the ticks are lost', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request(), { keepKey: () => { throw new Error('no'); } })).toBe(true));
    expect(navigateMock).toHaveBeenCalledTimes(1);
  });
});

describe('useScheduleScript: an organization that no page showed', () => {
  it('reads it on the press', async () => {
    fetchMock.mockResolvedValue(answer({ id: 'd1', orgId: 'org-c', siteId: 'site-7' }));
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request({ target: unknownDevice }))).toBe(true));
    expect(stored()).toMatchObject({ owner: { scope: 'organization', orgId: 'org-c' }, siteId: 'site-7' });
  });

  it('several organizations: says the reason, stores nothing', async () => {
    fetchMock.mockResolvedValueOnce(answer({ orgId: 'org-c' })).mockResolvedValue(answer({ data: [] }));
    const { result } = renderHook(() => useScheduleScript());
    const target: ScheduleRequest['target'] = { type: 'devices', devices: [{ id: 'd1', name: 'A' }, { id: 'd2', name: 'B' }] };
    await act(async () => expect(await result.current.schedule(request({ target }))).toBe(false));
    expect(result.current.message).toMatch(/^A schedule belongs to one organization\./);
    expect(slots()).toEqual([]);
  });

  it('a failed read never falls back to the organization of the header, and a new press can work', async () => {
    fetchMock.mockResolvedValueOnce(answer({}, 500));
    const { result } = renderHook(() => useScheduleScript());
    await act(async () => expect(await result.current.schedule(request({ target: unknownDevice }))).toBe(false));
    expect(result.current.message).toBe('The organization of the devices could not be read. Try again.');
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(answer({ orgId: 'org-c' }));
    await act(async () => expect(await result.current.schedule(request({ target: unknownDevice }))).toBe(true));
    expect(result.current.message).toBeNull();
  });

  it('a group without a known organization is not scheduled either', async () => {
    const { result } = renderHook(() => useScheduleScript());
    const target: ScheduleRequest['target'] = { type: 'groups', groups: [{ id: 'g1', name: 'G', partnerWide: false }] };
    await act(async () => expect(await result.current.schedule(request({ target }))).toBe(false));
    expect(result.current.message).toMatch(/could not be read/);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  /** A press whose read waits until `arrive`. */
  const waiting = async (opts?: Parameters<ReturnType<typeof useScheduleScript>['schedule']>[1]) => {
    let arrive!: (response: Response) => void;
    fetchMock.mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    const hook = renderHook(() => useScheduleScript());
    let left!: Promise<boolean>;
    act(() => { left = hook.result.current.schedule(request({ target: unknownDevice }), opts); });
    await waitFor(() => expect(hook.result.current.busy).toBe(true));
    return { ...hook, finish: async () => { arrive(answer({ orgId: 'org-c' })); await act(async () => { await left; }); return left; } };
  };

  it('a second press while reading does nothing', async () => {
    const { result, finish } = await waiting();
    expect(result.current.message).toBe('Reading the organization of the devices…');
    await act(async () => expect(await result.current.schedule(request())).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(navigateMock).not.toHaveBeenCalled();
    expect(await finish()).toBe(true);
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(result.current.busy).toBe(false);
  });

  it('opens nothing after the dialog was closed', async () => {
    let open = true;
    const { finish } = await waiting({ isCurrent: () => open });
    open = false;
    expect(await finish()).toBe(false);
    expect(slots()).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('a press in the next dialog counts, although the read of the closed one still waits', async () => {
    let open = true;
    const { result, finish } = await waiting({ isCurrent: () => open });
    open = false;
    await act(async () => expect(await result.current.schedule(request())).toBe(true));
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
    const { finish } = await waiting();
    act(() => useOrgStore.setState({ currentOrgId: 'org-z' }));
    expect(await finish()).toBe(false);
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
