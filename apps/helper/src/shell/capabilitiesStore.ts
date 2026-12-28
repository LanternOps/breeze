import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';

import { helperRequest } from '../lib/helperFetch';
import { useChatStore } from '../stores/chatStore';
import type { AssistCapabilities } from './tabs';

/*
 * What this Assist may offer (#13240 W02, spec §3.1). Two sources:
 *  - the server (`GET /helper/config`: assistant on/off/paused, requests,
 *    first tab). Its last answer is kept in localStorage so the window opens
 *    right with no connection; refreshed on start, on reconnect and every
 *    five minutes (the reconnect and the first interval wait a random 0-60 s,
 *    so a fleet that reconnects together does not refresh in the same
 *    seconds), with at most one refresh in flight;
 *  - the policy the agent wrote to helper_config.yaml (`get_helper_config`):
 *    the assistant switch and the device-info switch, which hold offline.
 * The assistant switch on the device always wins; nothing here opens a window.
 */

type FirstTab = AssistCapabilities['firstTab'];

export interface ServerCapabilities {
  assistant: AssistCapabilities['assistant'];
  requests: AssistCapabilities['requests'];
  firstTab: FirstTab;
}

export interface LocalAssistConfig {
  assistantEnabled: boolean;
  firstTab: FirstTab | null;
  /** The This computer tab (the policy's device-info switch). */
  computer: boolean;
}

export const CAPABILITIES_CACHE_KEY = 'breeze-assist-capabilities';
export const CAPABILITIES_REFRESH_MS = 5 * 60 * 1000;
/** The random spread on the reconnect refresh and the first interval tick. */
export const CAPABILITIES_JITTER_MS = 60 * 1000;

const FIRST_TABS: readonly FirstTab[] = ['home', 'assistant', 'requests', 'computer'];
const ASSISTANT_STATES: readonly ServerCapabilities['assistant'][] = ['on', 'off', 'paused'];

const firstTabOrNull = (v: unknown): FirstTab | null =>
  FIRST_TABS.includes(v as FirstTab) ? (v as FirstTab) : null;

/** The capability fields of a `/helper/config` body, or null from a server that sends none. */
export function parseServerCapabilities(body: unknown): ServerCapabilities | null {
  const b = (body ?? {}) as { assistant?: { state?: unknown }; requests?: { state?: unknown }; firstTab?: unknown };
  if (b.assistant === undefined && b.requests === undefined && b.firstTab === undefined) return null;
  const assistant = b.assistant?.state;
  return {
    assistant: ASSISTANT_STATES.includes(assistant as ServerCapabilities['assistant'])
      ? (assistant as ServerCapabilities['assistant'])
      : 'on',
    requests: b.requests?.state === 'on' ? 'on' : 'off',
    firstTab: firstTabOrNull(b.firstTab) ?? 'home',
  };
}

function parseLocal(raw: unknown): LocalAssistConfig {
  const r = (raw ?? {}) as { assistant_enabled?: unknown; first_tab?: unknown; show_device_info?: unknown };
  return {
    assistantEnabled: r.assistant_enabled !== false,
    firstTab: firstTabOrNull(r.first_tab),
    computer: r.show_device_info !== false,
  };
}

/** The shell's capabilities from what is known (either source may be missing). */
export function composeCapabilities(
  server: ServerCapabilities | null,
  local: LocalAssistConfig | null,
  files: boolean,
): AssistCapabilities {
  return {
    assistant: local?.assistantEnabled === false ? 'off' : (server?.assistant ?? 'on'),
    requests: server?.requests ?? 'off',
    files,
    computer: local?.computer ?? true,
    firstTab: server?.firstTab ?? local?.firstTab ?? 'home',
  };
}

/** The stored answer (flat `ServerCapabilities`), or null when absent or malformed. */
function readCache(): ServerCapabilities | null {
  try {
    const raw = JSON.parse(localStorage.getItem(CAPABILITIES_CACHE_KEY) ?? 'null') as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return null;
    return parseServerCapabilities({
      assistant: { state: raw.assistant },
      requests: { state: raw.requests },
      firstTab: raw.firstTab,
    });
  } catch {
    return null;
  }
}

const inTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

interface CapabilitiesState {
  server: ServerCapabilities | null;
  /** A refresh has finished at least once in this window (answered or failed). */
  answered: boolean;
  local: LocalAssistConfig | null;
  refresh: () => Promise<void>;
  loadLocal: () => Promise<void>;
}

/** The refresh in flight, shared by every caller until it settles. */
let refreshing: Promise<void> | null = null;

export const useCapabilitiesStore = create<CapabilitiesState>((set) => ({
  server: readCache(),
  answered: false,
  local: null,

  refresh: () => refreshServer(),

  loadLocal: async () => {
    if (!inTauri()) return;
    try {
      set({ local: parseLocal(await invoke<unknown>('get_helper_config')) });
    } catch (err) {
      console.warn('[assist] could not read the Assist settings on this computer', err);
    }
  },
}));

/** One refresh at a time; `answered` once it has finished, either way. */
function refreshServer(): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = fetchServerCapabilities(useCapabilitiesStore.setState).finally(() => {
    refreshing = null;
    useCapabilitiesStore.setState({ answered: true });
  });
  return refreshing;
}

async function fetchServerCapabilities(set: (partial: Partial<CapabilitiesState>) => void): Promise<void> {
  const config = useChatStore.getState().agentConfig;
  if (!inTauri() || !config) return;
  try {
    const res = await helperRequest(config, `${config.api_url.replace(/\/$/, '')}/api/v1/helper/config`, {
      method: 'GET',
    });
    if (!res.ok) throw new Error(`helper config ${res.status}`);
    const server = parseServerCapabilities(JSON.parse(res.body));
    if (!server) return; // an older server: keep what is known
    set({ server });
    // A 403 assistant_off marked the chat; an answer with the assistant on
    // (turned back on) lifts it.
    if (server.assistant !== 'off' && useChatStore.getState().assistantOff) {
      useChatStore.setState({ assistantOff: false });
    }
    try {
      localStorage.setItem(CAPABILITIES_CACHE_KEY, JSON.stringify(server));
    } catch (err) {
      console.warn('[assist] could not keep the capabilities', err);
    }
  } catch (err) {
    // Keep the last-known answer: a dropped connection must not change the tabs.
    console.warn('[assist] could not refresh the capabilities', err);
  }
}

/**
 * Refresh now, then every five minutes from a jittered first tick, and a
 * jittered moment after the connection to the agent comes back (one pending
 * reconnect refresh at a time). `random` is the source for the jitter
 * (0 <= r < 1). Returns the stop function.
 */
export function startCapabilitiesRefresh({ random = Math.random }: { random?: () => number } = {}): () => void {
  const jitter = () => Math.floor(Math.min(Math.max(random(), 0), 1) * CAPABILITIES_JITTER_MS);
  const tick = () => {
    const { refresh, loadLocal } = useCapabilitiesStore.getState();
    void loadLocal();
    void refresh();
  };
  tick();
  let interval: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    tick();
    interval = setInterval(tick, CAPABILITIES_REFRESH_MS);
  }, CAPABILITIES_REFRESH_MS + jitter());
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  const subscribe = (useChatStore as { subscribe?: typeof useChatStore.subscribe }).subscribe;
  const unsubscribe = subscribe?.((state, prev) => {
    // An assistant route refused with 403 assistant_off: this one device
    // learns the new policy now (both sources), not at the next tick.
    if (state.assistantOff && !prev.assistantOff) tick();
    if (state.connectionState !== 'connected' || prev.connectionState === 'connected' || reconnect) return;
    reconnect = setTimeout(() => {
      reconnect = undefined;
      tick();
    }, jitter());
  });
  return () => {
    clearTimeout(first);
    clearInterval(interval);
    clearTimeout(reconnect);
    unsubscribe?.();
  };
}

/** How long an action that depends on the capabilities waits for the first answer. */
export const CAPABILITIES_WAIT_MS = 5_000;

/**
 * Resolves once a refresh has finished in this window, or after `ms`
 * (an unreachable server must not hold the action back: it then uses what
 * is known).
 */
export function waitForCapabilities(ms: number = CAPABILITIES_WAIT_MS): Promise<void> {
  if (useCapabilitiesStore.getState().answered) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      stop();
      resolve();
    };
    const timer = setTimeout(done, ms);
    const stop = useCapabilitiesStore.subscribe((state) => {
      if (state.answered) done();
    });
  });
}

/** Test seam: forget what is known (and the stored answer, unless `keepStorage`). */
export function resetCapabilitiesForTests({ keepStorage = false }: { keepStorage?: boolean } = {}): void {
  if (!keepStorage) {
    try {
      localStorage.removeItem(CAPABILITIES_CACHE_KEY);
    } catch {
      /* storage unavailable */
    }
  }
  refreshing = null;
  useCapabilitiesStore.setState({
    server: readCache(),
    local: null,
    answered: false,
    refresh: () => refreshServer(),
  });
}
