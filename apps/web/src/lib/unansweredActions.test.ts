import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VmActionRequest } from './unansweredActions';

const KEY = 'breeze.unansweredActions.v1';
const request: VmActionRequest = { vmId: 'vm-a', deviceId: 'host-1', vmName: 'Alpha', hostVmId: 'GUID-A', key: 'start' };

describe('unansweredActions', () => {
  let store: typeof import('./unansweredActions');
  /** A new page in the same browser tab: the memory is gone, sessionStorage is not. */
  const reload = async () => {
    vi.resetModules();
    store = await import('./unansweredActions');
  };
  beforeEach(async () => {
    vi.useFakeTimers({ now: new Date('2026-04-01T10:00:00Z') });
    sessionStorage.clear();
    await reload();
  });
  afterEach(() => {
    store.clearUnansweredActions();
    vi.useRealTimers();
  });
  const statuses = () => store.getUnanswered().actions.map((action) => action.status);

  it('turns "running" into "not known" when its time is up, and tells the page', () => {
    const listener = vi.fn();
    store.subscribeUnanswered(listener);
    store.beginVmAction('org-1', request, 60_000);
    vi.advanceTimersByTime(59_000);
    expect(statuses()).toEqual(['running']);
    listener.mockClear();
    vi.advanceTimersByTime(2_000);
    expect(statuses()).toEqual(['unknown']);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('keeps both through a reload, and the time goes on', async () => {
    store.settleVmAction(store.beginVmAction('org-1', { ...request, vmId: 'vm-b' }, 60_000)!, 'unknown');
    store.beginVmAction('org-1', request, 60_000);
    vi.advanceTimersByTime(30_000);
    await reload();
    expect(statuses()).toEqual(['unknown', 'running']);
    // The page that waited for the discovery is gone.
    expect(store.getUnanswered().actions.map((action) => action.refreshing)).toEqual([false, false]);
    vi.advanceTimersByTime(31_000);
    expect(statuses()).toEqual(['unknown', 'unknown']);
    await reload();
    expect(statuses()).toEqual(['unknown', 'unknown']);
  });

  it('is "not known" at once when the time was up before the page came back', async () => {
    store.beginVmAction('org-1', request, 60_000);
    vi.clearAllTimers();
    vi.setSystemTime(new Date('2026-04-01T12:00:00Z'));
    await reload();
    expect(statuses()).toEqual(['unknown']);
  });

  it('takes a late answer after the limit, and none after sign-out', () => {
    const at = store.beginVmAction('org-1', request, 1_000)!;
    vi.advanceTimersByTime(2_000);
    expect(store.settleVmAction(at, 'done')).toBe(true);
    store.endVmActionRefresh(at);
    expect(statuses()).toEqual([]);
    const next = store.beginVmAction('org-1', request, 1_000)!;
    store.clearUnansweredActions();
    expect(store.settleVmAction(next, 'unknown')).toBe(false);
    expect(statuses()).toEqual([]);
  });

  it('runs one action of a machine at a time, also until its state was read again', () => {
    const at = store.beginVmAction('org-1', request, 60_000)!;
    expect(store.beginVmAction('org-1', { ...request, key: 'save' }, 60_000)).toBeNull();
    expect(store.beginVmAction('org-2', request, 60_000)).not.toBeNull();
    store.settleVmAction(at, 'done');
    expect(store.beginVmAction('org-1', { ...request, key: 'save' }, 60_000)).toBeNull();
    store.endVmActionRefresh(at);
    expect(store.beginVmAction('org-1', { ...request, key: 'save' }, 60_000)).not.toBeNull();
  });

  it('keeps one entry per action when it is run again without an answer', () => {
    const lose = () => {
      const at = store.beginVmAction('org-1', request, 60_000)!;
      store.settleVmAction(at, 'unknown');
      store.endVmActionRefresh(at);
    };
    lose();
    lose();
    expect(statuses()).toEqual(['unknown']);
    store.beginVmAction('org-1', request, 60_000);
    vi.advanceTimersByTime(61_000);
    expect(statuses()).toEqual(['unknown']);
  });

  it('a late answer of the first run leaves the second one alone', () => {
    const first = store.beginVmAction('org-1', request, 1_000)!;
    vi.advanceTimersByTime(2_000);
    const second = store.beginVmAction('org-1', request, 60_000)!;
    expect(store.settleVmAction(first, 'done')).toBe(true);
    store.endVmActionRefresh(first);
    expect(store.getUnanswered().actions).toMatchObject([{ at: second, status: 'running' }]);
    expect(store.settleVmAction(second, 'unknown')).toBe(true);
  });

  describe('what a discovery shows', () => {
    const lose = (action: Partial<VmActionRequest>) => {
      const at = store.beginVmAction('org-1', { ...request, ...action }, 60_000)!;
      store.settleVmAction(at, 'unknown');
      store.endVmActionRefresh(at);
    };
    const isClearedBy = (vm: object, { org = 'org-1', host = 'host-1', askedAt = store.nextMoment() } = {}) => {
      store.applyDiscovery(org, host, askedAt, [{ id: 'other', state: 'Running' }, { id: 'guid-a', ...vm }]);
      const cleared = statuses().length === 0;
      return cleared;
    };

    it.each([
      ['start', 'Running'], ['resume', 'Running'], ['stop', 'Off'], ['force_stop', 'Off'], ['pause', 'Paused'], ['save', 'Saved'],
    ] as const)('%s is done only when the machine is %s', (key, wanted) => {
      lose({ key });
      for (const state of ['Running', 'Off', 'Paused', 'Saved', 'Starting', 'Stopping', 'Unknown(32771)', undefined]) {
        if (state !== wanted) expect(isClearedBy({ state }), String(state)).toBe(false);
      }
      expect(isClearedBy({ state: wanted })).toBe(true);
    });

    const now = () => `/Date(${Date.now()})/`;
    const cp = (id: string, name: string, children: object[] = [], createdAt = now()) => ({ id, name, createdAt, children });
    it('a create is done when a new checkpoint has the name', () => {
      lose({ key: 'checkpoint-create', checkpointName: 'Nightly', knownCheckpointIds: ['1'] });
      expect(isClearedBy({ checkpoints: null })).toBe(false);
      expect(isClearedBy({ checkpoints: [cp('1', 'Nightly'), cp('2', 'Weekly')] })).toBe(false);
      expect(isClearedBy({ checkpoints: [cp('', 'Nightly')] })).toBe(false);
      // Older than the action, so the list from before was not complete; or of an unknown age.
      expect(isClearedBy({ checkpoints: [cp('9', 'Nightly', [], '2026-03-25T10:00:00Z')] })).toBe(false);
      expect(isClearedBy({ checkpoints: [cp('9', 'Nightly', [], 'soon')] })).toBe(false);
      expect(isClearedBy({ checkpoints: [cp('1', 'Nightly', [cp('3', 'nightly')])] })).toBe(true);
    });
    it('a create is never proven when it is not known which checkpoints there were', () => {
      lose({ key: 'checkpoint-create', checkpointName: 'Nightly' });
      expect(isClearedBy({ checkpoints: [cp('3', 'Nightly')] })).toBe(false);
    });
    it('a delete is done when no checkpoint has the name; a missing list says nothing', () => {
      lose({ key: 'checkpoint-delete', checkpointName: 'Nightly' });
      expect(isClearedBy({ checkpoints: null })).toBe(false);
      expect(isClearedBy({})).toBe(false);
      expect(isClearedBy({ checkpoints: [cp('2', 'Weekly', [cp('1', 'NIGHTLY')])] })).toBe(false);
      expect(isClearedBy({ checkpoints: [cp('2', 'Weekly')] })).toBe(true);
    });
    it('an apply shows nothing', () => {
      lose({ key: 'checkpoint-apply', checkpointName: 'Nightly' });
      expect(isClearedBy({ state: 'Running', checkpoints: [] })).toBe(false);
      expect(isClearedBy({ state: 'Off', checkpoints: [cp('1', 'Nightly')] })).toBe(false);
    });

    it('counts only for its own machine, host and organization, and only when asked after the action', () => {
      const before = store.nextMoment();
      lose({ key: 'start' });
      expect(isClearedBy({ state: 'Running' }, { askedAt: before })).toBe(false);
      expect(isClearedBy({ state: 'Running' }, { org: 'org-2' })).toBe(false);
      expect(isClearedBy({ state: 'Running' }, { host: 'host-2' })).toBe(false);
      expect(isClearedBy({ id: 'guid-b', state: 'Running' })).toBe(false);
      expect(isClearedBy({ state: 'Running' })).toBe(true);
    });
    it('says nothing about a machine whose id on the host is not known', () => {
      lose({ hostVmId: undefined });
      store.applyDiscovery('org-1', 'host-1', store.nextMoment(), [{ state: 'Running' }]);
      expect(statuses()).toEqual(['unknown']);
    });
  });

  describe('sign-out and sign-in', () => {
    const fill = () => {
      store.beginVmAction('org-1', request, 60_000);
      store.beginRestoreStart('org-1', 'files', 'SRV01', 60_000);
      store.setHostStale('org-1', 'host-1', true);
    };
    const isEmpty = () => Object.values(store.getUnanswered()).every((list) => list.length === 0);

    it('is cleared when the user signs out', async () => {
      const { useAuthStore } = await import('../stores/auth');
      fill();
      expect(isEmpty()).toBe(false);
      useAuthStore.getState().logout();
      expect(isEmpty()).toBe(true);
      expect(sessionStorage.getItem(KEY)).toBeNull();
      await reload();
      expect(isEmpty()).toBe(true);
    }, 20_000);

    it('is dropped when another user signs in without a sign-out, and kept for the same one', async () => {
      const { useAuthStore } = await import('../stores/auth');
      const signIn = (id: string) => useAuthStore.getState().login({ id, email: '', name: '' } as never, { accessToken: 'x' } as never);
      signIn('user-1');
      fill();
      signIn('user-1');
      expect(isEmpty()).toBe(false);
      signIn('user-2');
      expect(isEmpty()).toBe(true);
    }, 20_000);

    it('is dropped when the page opens for another user than the one who left it', async () => {
      const { useAuthStore } = await import('../stores/auth');
      const open = (id: string) => useAuthStore.getState().setUser({ id, email: '', name: '' } as never);
      open('user-1');
      fill();
      await reload();
      await (async () => (await import('../stores/auth')).useAuthStore.getState().setUser({ id: 'user-1' } as never))();
      expect(isEmpty()).toBe(false);
      await reload();
      await (async () => (await import('../stores/auth')).useAuthStore.getState().setUser({ id: 'user-2' } as never))();
      expect(isEmpty()).toBe(true);
    }, 20_000);
  });

  it('works without storage, and ignores what it cannot read', async () => {
    sessionStorage.setItem(KEY, '{"actions":[{"orgId":1},null],"restores":"x"}');
    await reload();
    expect(store.getUnanswered().actions).toEqual([]);
    sessionStorage.setItem(KEY, 'not json');
    await reload();
    const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    store.beginVmAction('org-1', request, 60_000);
    expect(statuses()).toEqual(['running']);
    blocked.mockRestore();
  });

  it('keeps a restore start until its answer comes; without one it becomes "not known"', async () => {
    const at = store.beginRestoreStart('org-1', 'files', 'SRV01', 60_000)!;
    await reload();
    const statusOf = () => store.getUnanswered().restores.map((start) => start.status);
    expect(store.getUnanswered().restores).toMatchObject([{ orgId: 'org-1', kind: 'files', device: 'SRV01', at, status: 'running' }]);
    // One at a time per organization and wizard.
    expect(store.beginRestoreStart('org-1', 'files', 'SRV02', 60_000)).toBeNull();
    expect(store.beginRestoreStart('org-1', 'vm', 'SRV02', 60_000)).not.toBeNull();
    vi.advanceTimersByTime(61_000);
    expect(statusOf()).toEqual(['unknown', 'unknown']);
    store.endRestoreStart(at);
    expect(statusOf()).toEqual(['unknown']);
    const next = store.beginRestoreStart('org-1', 'files', 'SRV01', 60_000)!;
    store.loseRestoreStart(next);
    expect(statusOf()).toEqual(['unknown', 'unknown']);
  });
});
