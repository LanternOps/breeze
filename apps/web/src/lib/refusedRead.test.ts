import { beforeEach, describe, expect, it, vi } from 'vitest';

type Right = { resource: string; action: string };
const store = vi.hoisted(() => ({ state: { sessionGeneration: 0, user: null as { permissions?: { resource: string; action: string }[] } | null }, read: vi.fn() }));
vi.mock('../stores/auth', () => ({ useAuthStore: { getState: () => store.state }, fetchAndApplyPreferences: store.read }));

import { isRefused } from './refusedRead';

const DEVICES: Right = { resource: 'devices', action: 'read' };
const SITES: Right = { resource: 'sites', action: 'read' };
/** What the server answers when it is asked for the rights; null: it does not answer. */
const serverSays = (permissions: Right[] | null) => store.read.mockImplementation(async () => { if (permissions) store.state.user = { permissions }; });

beforeEach(() => {
  store.read.mockReset();
  store.state.sessionGeneration += 1;
});

describe('isRefused', () => {
  it.each([[[SITES]], [[{ resource: '*', action: '*' }]], [undefined]])('with %j the server decides, at once', (permissions) => {
    store.state.user = { permissions };
    expect(isRefused('sites', 'read')).toBe(false);
    expect(store.read).not.toHaveBeenCalled();
  });

  it('has a stored "no" confirmed, once for all who ask at the same time', async () => {
    store.state.user = { permissions: [DEVICES] };
    serverSays([DEVICES]);
    expect(await Promise.all([isRefused('sites', 'read'), isRefused('organizations', 'read')])).toEqual([true, true]);
    expect(store.read).toHaveBeenCalledTimes(1);
  });

  it('asks again later, so that a right given in the meantime counts without a reload', async () => {
    store.state.user = { permissions: [DEVICES] };
    serverSays([DEVICES]);
    expect(await isRefused('sites', 'read')).toBe(true);
    serverSays([DEVICES, SITES]);
    expect(await isRefused('sites', 'read')).toBe(false);
  });

  it('leaves it to the server when the answer does not come', async () => {
    vi.useFakeTimers();
    store.state.user = { permissions: [DEVICES] };
    store.read.mockReturnValue(new Promise(() => {}));
    const refused = isRefused('sites', 'read');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await refused).toBe(false);
    vi.useRealTimers();
  });

  it('takes the newer list when the role was changed since the sign-in', async () => {
    store.state.user = { permissions: [DEVICES] };
    serverSays([DEVICES, SITES]);
    expect(await isRefused('sites', 'read')).toBe(false);
  });

  it('leaves it to the server when nothing confirms it', async () => {
    store.state.user = { permissions: [DEVICES] };
    serverSays(null);
    expect(await isRefused('sites', 'read')).toBe(false);
  });
});
