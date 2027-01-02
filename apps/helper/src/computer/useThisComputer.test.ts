// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const chat = vi.hoisted(() => ({ state: 'connected' }));
vi.mock('../stores/chatStore', () => {
  const state = {
    agentConfig: { api_url: 'https://example.test', agent_id: 'agent-1', helper_version: '0.130.0' },
  };
  Object.defineProperty(state, 'connectionState', { get: () => chat.state });
  const useChatStore = Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(state) : state), {
    getState: () => state,
    setState: () => {},
  });
  return { useChatStore };
});

const win = vi.hoisted(() => ({ showing: true, shown: new Set<() => void>() }));
vi.mock('../requests/windowShowing', () => ({
  windowShowing: vi.fn(async () => win.showing),
  onWindowShown: vi.fn((cb: () => void) => {
    win.shown.add(cb);
    return () => win.shown.delete(cb);
  }),
}));

import { invoke } from '@tauri-apps/api/core';

import { THIS_COMPUTER_CACHE_KEY, resetThisComputerForTests, useThisComputer, type ThisComputer } from './useThisComputer';

const LOCAL: ThisComputer = {
  name: 'DANA-LT-042',
  account: { username: 'dlopez', realName: 'Dana Lopez' },
  ipAddresses: ['10.0.4.23'],
  osName: 'Windows',
  osVersion: '11 23H2',
  model: null,
  serial: null,
  lastRestart: '2026-12-01T08:14:00Z',
  storage: [{ mount: 'C:\\', totalBytes: 512e9, freeBytes: 120e9 }],
  memoryTotalBytes: 16 * 1024 ** 3,
};

function mockDevice(local: ThisComputer, server: (() => unknown) | 'offline') {
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'get_this_computer') return local;
    if (cmd === 'helper_fetch') {
      expect((args as { request: { url: string } }).request.url).toBe('https://example.test/api/v1/helper/device-info');
      if (server === 'offline') throw new Error('network down');
      return { status: 200, body: JSON.stringify(server()) };
    }
    throw new Error(`unexpected ${cmd}`);
  });
}

beforeEach(() => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  localStorage.clear();
  resetThisComputerForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.mocked(invoke).mockReset();
  vi.restoreAllMocks();
});

describe('useThisComputer', () => {
  it('the serial falls back to the server value and then to the last-known value offline', async () => {
    mockDevice(LOCAL, () => ({
      status: 'online',
      lastSeenAt: '2026-12-06T09:00:00.000Z',
      serialNumber: '5CG1234XYZ',
      model: 'HP EliteBook 840 G9',
    }));
    const first = renderHook(() => useThisComputer());
    await waitFor(() => expect(first.result.current.serial).toBe('5CG1234XYZ'));
    expect(first.result.current.model).toBe('HP EliteBook 840 G9');
    expect(first.result.current.connection).toBe('online');
    expect(first.result.current.lastCheckIn).toBe('2026-12-06T09:00:00.000Z');
    expect(first.result.current.local?.name).toBe('DANA-LT-042');
    first.unmount();

    // No connection: the local facts still load, the server ones come from the last answer.
    resetThisComputerForTests();
    mockDevice(LOCAL, 'offline');
    const offline = renderHook(() => useThisComputer());
    await waitFor(() => expect(offline.result.current.local?.name).toBe('DANA-LT-042'));
    await waitFor(() => expect(offline.result.current.connection).toBe('offline'));
    expect(offline.result.current.serial).toBe('5CG1234XYZ');
    expect(offline.result.current.model).toBe('HP EliteBook 840 G9');
    expect(offline.result.current.lastCheckIn).toBe('2026-12-06T09:00:00.000Z');
  });

  it('local values win over the server', async () => {
    mockDevice({ ...LOCAL, serial: 'C02XK0AAJGH5', model: 'MacBookPro18,3' }, () => ({
      status: 'online',
      serialNumber: 'SERVER-SERIAL',
      model: 'Server model',
    }));
    const { result } = renderHook(() => useThisComputer());
    await waitFor(() => expect(result.current.connection).toBe('online'));
    expect(result.current.serial).toBe('C02XK0AAJGH5');
    expect(result.current.model).toBe('MacBookPro18,3');
  });

  it('keeps only the server facts in the last-known cache, never ids or the token', async () => {
    mockDevice(LOCAL, () => ({
      id: 'device-1',
      agentId: 'agent-1',
      status: 'online',
      lastSeenAt: '2026-12-06T09:00:00.000Z',
      serialNumber: '5CG1234XYZ',
      model: null,
    }));
    const { result } = renderHook(() => useThisComputer());
    await waitFor(() => expect(result.current.serial).toBe('5CG1234XYZ'));
    const cached = JSON.parse(localStorage.getItem(THIS_COMPUTER_CACHE_KEY) ?? '{}');
    expect(Object.keys(cached).sort()).toEqual(['lastCheckIn', 'model', 'serial']);
  });

  it('ignores a malformed last-known cache', async () => {
    localStorage.setItem(THIS_COMPUTER_CACHE_KEY, '{"serial": 42, "model": ["x"]');
    mockDevice(LOCAL, 'offline');
    const { result } = renderHook(() => useThisComputer());
    await waitFor(() => expect(result.current.local).not.toBeNull());
    expect(result.current.serial).toBeNull();
    expect(result.current.model).toBeNull();
  });
});

describe('This computer is read again', () => {
  const at = (ip: string): ThisComputer => ({ ...LOCAL, ipAddresses: [ip] });
  const SERVER = () => ({ status: 'online', lastSeenAt: '2026-12-06T09:00:00.000Z' });
  const ip = (r: { current: { local: ThisComputer | null } }) => r.current.local?.ipAddresses[0];

  beforeEach(() => {
    chat.state = 'connected';
    vi.useFakeTimers();
    win.showing = true;
    win.shown.clear();
  });
  afterEach(() => vi.useRealTimers());
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it('when the window is shown, and a second show event at once reads nothing more', async () => {
    mockDevice(at('10.0.4.23'), SERVER);
    const { result } = renderHook(() => useThisComputer());
    await advance(0);
    expect(ip(result)).toBe('10.0.4.23');
    mockDevice(at('192.168.7.9'), SERVER);
    await advance(60_000);
    expect(ip(result)).toBe('10.0.4.23');
    vi.mocked(invoke).mockClear();
    await act(async () => {
      win.shown.forEach((cb) => cb());
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await advance(0);
    expect(ip(result)).toBe('192.168.7.9');
    expect(vi.mocked(invoke).mock.calls.filter(([c]) => c === 'get_this_computer')).toHaveLength(1);
  });

  it('when the network changes, and once more when the new address has had time to arrive', async () => {
    mockDevice(at('10.0.4.23'), SERVER);
    const { result } = renderHook(() => useThisComputer());
    await advance(0);
    mockDevice({ ...LOCAL, ipAddresses: [] }, 'offline');
    await act(async () => void window.dispatchEvent(new Event('online')));
    await advance(0);
    expect(ip(result)).toBeUndefined();
    expect(result.current.connection).toBe('offline');
    mockDevice(at('192.168.7.9'), SERVER);
    await advance(5_000);
    expect(ip(result)).toBe('192.168.7.9');
    expect(result.current.connection).toBe('online');
  });

  it('a network change behind a hidden window reads nothing', async () => {
    mockDevice(LOCAL, SERVER);
    renderHook(() => useThisComputer());
    await advance(0);
    vi.mocked(invoke).mockClear();
    win.showing = false;
    await act(async () => void window.dispatchEvent(new Event('online')));
    await advance(10_000);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('opening the tab again reads again', async () => {
    mockDevice(at('10.0.4.23'), SERVER);
    const first = renderHook(() => useThisComputer());
    await advance(0);
    first.unmount();
    mockDevice(at('192.168.7.9'), SERVER);
    const { result } = renderHook(() => useThisComputer());
    await advance(0);
    expect(ip(result)).toBe('192.168.7.9');
  });

  it('an older answer that arrives late does not replace the newer one', async () => {
    const reads: Array<(v: unknown) => void> = [];
    const fetches: Array<{ ok: (v: unknown) => void; fail: (e: Error) => void }> = [];
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'get_this_computer'
        ? new Promise((r) => reads.push(r))
        : new Promise((ok, fail) => fetches.push({ ok, fail })),
    );
    const { result } = renderHook(() => useThisComputer());
    await advance(3_000);
    expect(result.current.connection).toBe('unknown');
    await act(async () => win.shown.forEach((cb) => cb()));
    await advance(0);
    expect(reads).toHaveLength(2);
    await act(async () => {
      reads[1]!(at('192.168.7.9'));
      fetches[1]!.ok({ status: 200, body: JSON.stringify(SERVER()) });
    });
    await act(async () => {
      reads[0]!(at('10.0.4.23'));
      fetches[0]!.fail(new Error('network down'));
    });
    await advance(0);
    expect(ip(result)).toBe('192.168.7.9');
    expect(result.current.connection).toBe('online');
  });

  it('the connection is unknown until the server answers, again on each read, and when it answers with an error', async () => {
    mockDevice(LOCAL, 'offline');
    const { result } = renderHook(() => useThisComputer());
    expect(result.current.connection).toBe('unknown');
    await advance(3_000);
    expect(result.current.connection).toBe('offline');
    vi.mocked(invoke).mockImplementation(() => new Promise(() => {}));
    await act(async () => win.shown.forEach((cb) => cb()));
    expect(result.current.connection).toBe('unknown');
    await advance(3_000);
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'get_this_computer' ? LOCAL : { status: 500, body: '' }));
    await act(async () => win.shown.forEach((cb) => cb()));
    await advance(0);
    expect(result.current.connection).toBe('unknown');
  });

  it('"Connected" stays through a quick answer, and is taken back when the answer takes long', async () => {
    mockDevice(LOCAL, SERVER);
    const { result } = renderHook(() => useThisComputer());
    await advance(3_000);
    expect(result.current.connection).toBe('online');
    vi.mocked(invoke).mockImplementation(() => new Promise(() => {}));
    await act(async () => win.shown.forEach((cb) => cb()));
    expect(result.current.connection).toBe('online');
    await advance(1_000);
    expect(result.current.connection).toBe('unknown');
  });

  it('asks nothing while the agent token is awaited, asks when it is there, and is not "Offline" without one', async () => {
    chat.state = 'waiting-for-token';
    mockDevice(LOCAL, SERVER);
    const { result, rerender } = renderHook(() => useThisComputer());
    await advance(0);
    expect(result.current.connection).toBe('unknown');
    expect(vi.mocked(invoke).mock.calls.filter(([c]) => c === 'helper_fetch')).toHaveLength(0);
    chat.state = 'connected';
    rerender();
    await advance(0);
    expect(result.current.connection).toBe('online');
    chat.state = 'error';
    mockDevice(LOCAL, 'offline');
    await advance(3_000);
    await act(async () => win.shown.forEach((cb) => cb()));
    await advance(0);
    expect(result.current.connection).toBe('unknown');
  });

  it('a read that fails keeps the name but not the address', async () => {
    mockDevice(LOCAL, SERVER);
    const { result } = renderHook(() => useThisComputer());
    await advance(3_000);
    vi.mocked(invoke).mockRejectedValue(new Error('broken'));
    await act(async () => win.shown.forEach((cb) => cb()));
    await advance(0);
    expect(result.current.name).toBe('DANA-LT-042');
    expect(result.current.local?.ipAddresses).toEqual([]);
  });

  it('a speed change asks the server nothing; another address does', async () => {
    const network = new EventTarget();
    Object.defineProperty(navigator, 'connection', { value: network, configurable: true });
    mockDevice(at('10.0.4.23'), SERVER);
    const { result, unmount } = renderHook(() => useThisComputer());
    await advance(0);
    const asked = () => vi.mocked(invoke).mock.calls.filter(([c]) => c === 'helper_fetch').length;
    expect(asked()).toBe(1);
    network.dispatchEvent(new Event('change'));
    network.dispatchEvent(new Event('change'));
    await advance(1_000);
    expect(asked()).toBe(1);
    mockDevice(at('192.168.7.9'), SERVER);
    network.dispatchEvent(new Event('change'));
    await advance(1_000);
    expect(ip(result)).toBe('192.168.7.9');
    expect(asked()).toBe(2);
    unmount();
    delete (navigator as unknown as Record<string, unknown>).connection;
  });

  describe('until the server answers again', () => {
    const asked = () => vi.mocked(invoke).mock.calls.filter(([c]) => c === 'helper_fetch').length;
    const local = () => vi.mocked(invoke).mock.calls.filter(([c]) => c === 'get_this_computer').length;

    it('reads about every 30 seconds while the window shows, without blinking, and stops once online', async () => {
      mockDevice(LOCAL, 'offline');
      const { result } = renderHook(() => useThisComputer());
      await advance(0);
      expect(result.current.connection).toBe('offline');
      await advance(29_900);
      expect(asked()).toBe(1);
      let answer!: (v: unknown) => void;
      vi.mocked(invoke).mockImplementation(async (c) => (c === 'get_this_computer' ? LOCAL : new Promise((r) => (answer = r))));
      await advance(10_200);
      expect(asked()).toBe(2);
      expect(result.current.connection).toBe('offline'); // the last answer stands while it asks by itself
      await act(async () => answer({ status: 200, body: JSON.stringify(SERVER()) }));
      expect(result.current.connection).toBe('online');
      await advance(300_000);
      expect(asked()).toBe(2);
    });

    it('goes on after an error answer, never more often than every 30 seconds', async () => {
      vi.mocked(invoke).mockImplementation(async (c) => (c === 'get_this_computer' ? LOCAL : { status: 502, body: '' }));
      const { result } = renderHook(() => useThisComputer());
      await advance(300_000);
      expect(result.current.connection).toBe('unknown');
      expect(asked()).toBeGreaterThanOrEqual(8);
      expect(asked()).toBeLessThanOrEqual(11);
    });

    it('reads nothing behind a hidden window or page, and reads when it is shown', async () => {
      mockDevice(LOCAL, 'offline');
      const { result } = renderHook(() => useThisComputer());
      await advance(0);
      win.showing = false;
      await advance(300_000);
      expect(asked()).toBe(1);
      expect(local()).toBe(1);
      win.showing = true;
      await act(async () => win.shown.forEach((cb) => cb()));
      await advance(0);
      expect(asked()).toBe(2);
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      await advance(300_000);
      expect(asked()).toBe(2);
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      mockDevice(LOCAL, SERVER);
      await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
      await advance(0);
      expect(result.current.connection).toBe('online');
    });

    it('the second read after a network change is not made behind a window hidden meanwhile', async () => {
      mockDevice(LOCAL, SERVER);
      renderHook(() => useThisComputer());
      await advance(0);
      await act(async () => void window.dispatchEvent(new Event('online')));
      await advance(0);
      expect(asked()).toBe(2);
      win.showing = false;
      await advance(60_000);
      expect(asked()).toBe(2);
    });

    it('gives up on an answer after 30 seconds and asks again', async () => {
      vi.mocked(invoke).mockImplementation(async (c) => (c === 'get_this_computer' ? LOCAL : new Promise(() => {})));
      const { result } = renderHook(() => useThisComputer());
      await advance(29_900);
      expect(result.current.connection).toBe('unknown');
      await advance(200);
      expect(result.current.connection).toBe('offline');
      mockDevice(LOCAL, SERVER);
      await advance(40_100);
      expect(result.current.connection).toBe('online');
    });

    it('stops when the view goes away', async () => {
      mockDevice(LOCAL, 'offline');
      const { unmount } = renderHook(() => useThisComputer());
      await advance(0);
      unmount();
      await advance(300_000);
      expect(asked()).toBe(1);
    });
  });
});
