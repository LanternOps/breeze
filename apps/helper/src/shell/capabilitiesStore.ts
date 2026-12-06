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
 *    five minutes;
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
  local: LocalAssistConfig | null;
  refresh: () => Promise<void>;
  loadLocal: () => Promise<void>;
}

export const useCapabilitiesStore = create<CapabilitiesState>((set) => ({
  server: readCache(),
  local: null,

  refresh: async () => {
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
      try {
        localStorage.setItem(CAPABILITIES_CACHE_KEY, JSON.stringify(server));
      } catch (err) {
        console.warn('[assist] could not keep the capabilities', err);
      }
    } catch (err) {
      // Keep the last-known answer: a dropped connection must not change the tabs.
      console.warn('[assist] could not refresh the capabilities', err);
    }
  },

  loadLocal: async () => {
    if (!inTauri()) return;
    try {
      set({ local: parseLocal(await invoke<unknown>('get_helper_config')) });
    } catch (err) {
      console.warn('[assist] could not read the Assist settings on this computer', err);
    }
  },
}));

/**
 * Refresh now, every five minutes, and whenever the connection to the agent
 * comes back. Returns the stop function.
 */
export function startCapabilitiesRefresh(): () => void {
  const tick = () => {
    const { refresh, loadLocal } = useCapabilitiesStore.getState();
    void loadLocal();
    void refresh();
  };
  tick();
  const timer = setInterval(tick, CAPABILITIES_REFRESH_MS);
  const subscribe = (useChatStore as { subscribe?: typeof useChatStore.subscribe }).subscribe;
  const unsubscribe = subscribe?.((state, prev) => {
    if (state.connectionState === 'connected' && prev.connectionState !== 'connected') tick();
  });
  return () => {
    clearInterval(timer);
    unsubscribe?.();
  };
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
  useCapabilitiesStore.setState({ server: readCache(), local: null });
}
