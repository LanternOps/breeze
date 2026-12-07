// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const chat = vi.hoisted(() => {
  let state: Record<string, unknown> = {
    agentConfig: { api_url: 'https://example.test', agent_id: 'agent-1' },
    connectionState: 'connected',
  };
  const listeners = new Set<(s: Record<string, unknown>, prev: Record<string, unknown>) => void>();
  return {
    getState: () => state,
    set(partial: Record<string, unknown>) {
      const prev = state;
      state = { ...state, ...partial };
      listeners.forEach((l) => l(state, prev));
    },
    subscribe(l: (s: Record<string, unknown>, prev: Record<string, unknown>) => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
});
vi.mock('../stores/chatStore', () => {
  const useChatStore = Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel(chat.getState()) : chat.getState()), {
    getState: chat.getState,
    setState: chat.set,
    subscribe: chat.subscribe,
  });
  return { useChatStore };
});

import { invoke } from '@tauri-apps/api/core';

import {
  CAPABILITIES_CACHE_KEY,
  CAPABILITIES_JITTER_MS,
  CAPABILITIES_REFRESH_MS,
  composeCapabilities,
  parseServerCapabilities,
  resetCapabilitiesForTests,
  startCapabilitiesRefresh,
  useCapabilitiesStore,
} from './capabilitiesStore';

function mockDevice(config: unknown | 'offline', local: Record<string, unknown> = {}) {
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'get_helper_config') return { show_device_info: true, assistant_enabled: true, first_tab: 'home', ...local };
    if (cmd === 'helper_fetch') {
      expect((args as { request: { url: string } }).request.url).toBe('https://example.test/api/v1/helper/config');
      if (config === 'offline') throw new Error('network down');
      return { status: 200, body: JSON.stringify(config) };
    }
    throw new Error(`unexpected ${cmd}`);
  });
}

beforeEach(() => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  localStorage.clear();
  resetCapabilitiesForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.mocked(invoke).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('parseServerCapabilities', () => {
  it('reads the three fields and ignores anything else', () => {
    expect(
      parseServerCapabilities({ assistant: { state: 'paused' }, requests: { state: 'off' }, firstTab: 'computer', enabled: true }),
    ).toEqual({ assistant: 'paused', requests: 'off', firstTab: 'computer' });
  });

  it('is null for an older server that sends none of them', () => {
    expect(parseServerCapabilities({ enabled: true, permissionLevel: 'basic' })).toBeNull();
  });

  it('defaults a value it does not know', () => {
    expect(parseServerCapabilities({ assistant: { state: 'maybe' }, requests: { state: 1 }, firstTab: 'files' })).toEqual({
      assistant: 'on',
      requests: 'off',
      firstTab: 'home',
    });
  });
});

describe('composeCapabilities', () => {
  it('the policy switch on the device turns the assistant off whatever the server says', () => {
    const caps = composeCapabilities(
      { assistant: 'on', requests: 'off', firstTab: 'assistant' },
      { assistantEnabled: false, firstTab: null, computer: true },
      false,
    );
    expect(caps.assistant).toBe('off');
  });

  it('the first tab is the server\'s, else the device config\'s, else home', () => {
    const local = { assistantEnabled: true, firstTab: 'computer' as const, computer: true };
    expect(composeCapabilities({ assistant: 'on', requests: 'off', firstTab: 'assistant' }, local, false).firstTab).toBe('assistant');
    expect(composeCapabilities(null, local, false).firstTab).toBe('computer');
    expect(composeCapabilities(null, null, false).firstTab).toBe('home');
  });

  it('with nothing known: the assistant on, requests off, This computer shown', () => {
    expect(composeCapabilities(null, null, true)).toEqual({
      assistant: 'on',
      requests: 'off',
      files: true,
      computer: true,
      firstTab: 'home',
    });
  });

  it('the This computer tab follows the device-info switch', () => {
    expect(composeCapabilities(null, { assistantEnabled: true, firstTab: null, computer: false }, false).computer).toBe(false);
  });
});

describe('capabilities store', () => {
  it('keeps the last answer and reads it back on the next start', async () => {
    mockDevice({ assistant: { state: 'paused' }, requests: { state: 'off' }, firstTab: 'computer' });
    await useCapabilitiesStore.getState().refresh();
    expect(useCapabilitiesStore.getState().server).toEqual({ assistant: 'paused', requests: 'off', firstTab: 'computer' });
    expect(JSON.parse(localStorage.getItem(CAPABILITIES_CACHE_KEY)!)).toEqual({
      assistant: 'paused',
      requests: 'off',
      firstTab: 'computer',
    });

    resetCapabilitiesForTests({ keepStorage: true });
    expect(useCapabilitiesStore.getState().server).toEqual({ assistant: 'paused', requests: 'off', firstTab: 'computer' });
  });

  it('a failed refresh keeps the last-known answer', async () => {
    mockDevice({ assistant: { state: 'off' }, requests: { state: 'off' }, firstTab: 'home' });
    await useCapabilitiesStore.getState().refresh();
    mockDevice('offline');
    await useCapabilitiesStore.getState().refresh();
    expect(useCapabilitiesStore.getState().server?.assistant).toBe('off');
  });

  it('reads the device config written by the agent', async () => {
    mockDevice('offline', { assistant_enabled: false, first_tab: 'computer', show_device_info: false });
    await useCapabilitiesStore.getState().loadLocal();
    expect(useCapabilitiesStore.getState().local).toEqual({ assistantEnabled: false, firstTab: 'computer', computer: false });
  });

  it('refreshes on start, every five minutes and on reconnect, with jitter after the start', async () => {
    vi.useFakeTimers();
    mockDevice({ assistant: { state: 'on' }, requests: { state: 'off' }, firstTab: 'home' });
    const fetches = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'helper_fetch').length;
    // The injected random source: half of the 60 s jitter window.
    const stop = startCapabilitiesRefresh({ random: () => 0.5 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetches()).toBe(1);
    expect(CAPABILITIES_REFRESH_MS).toBe(5 * 60 * 1000);
    expect(CAPABILITIES_JITTER_MS).toBe(60 * 1000);
    // The first interval tick waits five minutes plus the jitter.
    await vi.advanceTimersByTimeAsync(CAPABILITIES_REFRESH_MS);
    expect(fetches()).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetches()).toBe(2);
    // ...then every five minutes.
    await vi.advanceTimersByTimeAsync(CAPABILITIES_REFRESH_MS);
    expect(fetches()).toBe(3);
    // A reconnect refreshes after the jitter, not in the same second as the fleet.
    chat.set({ connectionState: 'error' });
    chat.set({ connectionState: 'connected' });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetches()).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetches()).toBe(4);
    stop();
    await vi.advanceTimersByTimeAsync(CAPABILITIES_REFRESH_MS * 2);
    expect(fetches()).toBe(4);
    // A refresh reads; it never surfaces the window.
    const commands = new Set(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd));
    expect([...commands].sort()).toEqual(['get_helper_config', 'helper_fetch']);
  });

  it('a connection that flaps schedules one reconnect refresh, and stop cancels it', async () => {
    vi.useFakeTimers();
    mockDevice({ assistant: { state: 'on' }, requests: { state: 'off' }, firstTab: 'home' });
    const fetches = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'helper_fetch').length;
    const stop = startCapabilitiesRefresh({ random: () => 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetches()).toBe(1);
    stop();
    const stop2 = startCapabilitiesRefresh({ random: () => 0.99 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetches()).toBe(2);
    for (let i = 0; i < 3; i++) {
      chat.set({ connectionState: 'error' });
      chat.set({ connectionState: 'connected' });
    }
    await vi.advanceTimersByTimeAsync(CAPABILITIES_JITTER_MS);
    expect(fetches()).toBe(3);
    chat.set({ connectionState: 'error' });
    chat.set({ connectionState: 'connected' });
    stop2();
    await vi.advanceTimersByTimeAsync(CAPABILITIES_JITTER_MS);
    expect(fetches()).toBe(3);
  });

  it('never runs two refreshes at once', async () => {
    let release: (v: unknown) => void = () => {};
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === 'helper_fetch') {
        await new Promise((r) => (release = r));
        return { status: 200, body: JSON.stringify({ assistant: { state: 'off' } }) };
      }
      return {};
    });
    const fetches = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'helper_fetch').length;
    const a = useCapabilitiesStore.getState().refresh();
    const b = useCapabilitiesStore.getState().refresh();
    await Promise.resolve();
    expect(fetches()).toBe(1);
    release(undefined);
    await Promise.all([a, b]);
    expect(useCapabilitiesStore.getState().server?.assistant).toBe('off');
    // Once it has settled, the next refresh fetches again.
    const c = useCapabilitiesStore.getState().refresh();
    await vi.waitFor(() => expect(fetches()).toBe(2));
    release(undefined);
    await c;
  });

  it('a 403 assistant_off from an assistant route refreshes both sources at once', async () => {
    vi.useFakeTimers();
    mockDevice({ assistant: { state: 'off' }, requests: { state: 'off' }, firstTab: 'home' });
    const calls = (name: string) => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === name).length;
    const stop = startCapabilitiesRefresh({ random: () => 0.5 });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls('helper_fetch')).toBe(1);
    expect(calls('get_helper_config')).toBe(1);
    chat.set({ assistantOff: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls('helper_fetch')).toBe(2);
    expect(calls('get_helper_config')).toBe(2);
    expect(useCapabilitiesStore.getState().server?.assistant).toBe('off');
    stop();
    chat.set({ assistantOff: false });
  });

  it('a later answer with the assistant on clears the assistant-off mark', async () => {
    chat.set({ assistantOff: true });
    mockDevice({ assistant: { state: 'on' }, requests: { state: 'off' }, firstTab: 'home' });
    await useCapabilitiesStore.getState().refresh();
    expect(chat.getState().assistantOff).toBe(false);
    chat.set({ assistantOff: true });
    mockDevice({ assistant: { state: 'off' }, requests: { state: 'off' }, firstTab: 'home' });
    await useCapabilitiesStore.getState().refresh();
    expect(chat.getState().assistantOff).toBe(true);
    chat.set({ assistantOff: false });
  });

  it('never fetches outside Tauri or before the agent config is known', async () => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    await useCapabilitiesStore.getState().refresh();
    expect(invoke).not.toHaveBeenCalled();
  });
});
