import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

import { helperRequest, type AgentConfig } from '../lib/helperFetch';
import { REQUEST_TIMEOUT_MS } from '../requests/requestsStore';
import { showingNow, tryLater } from '../requests/tryLater';
import { onWindowShown } from '../requests/windowShowing';
import { useChatStore } from '../stores/chatStore';

/*
 * This computer (#13240 W02, spec §3.6), shared by the tab and Home's card.
 * The facts are read on the computer (Rust `get_this_computer`), so both work
 * with no connection. The server fills what the OS does not let a normal
 * account read (the serial on Windows and Linux, a model name) and gives the
 * last check-in; its last answer is kept so those survive going offline.
 * Local values always win.
 *
 * A laptop sleeps and wakes in another network while this window is only
 * hidden, so both are read again each time the view opens, the window is
 * shown, or the network changes while it is showing. Until the server answers,
 * they are read again every 30 to 40 seconds while the window shows
 * (`tryLater`); the next read after a good answer needs one of those events.
 */

/** Rust `this_computer::ThisComputer` (a Rust test pins the keys). */
export interface ThisComputer {
  name: string;
  account: { username: string; realName: string | null };
  ipAddresses: string[];
  osName: string;
  osVersion: string;
  model: string | null;
  serial: string | null;
  lastRestart: string | null;
  storage: Array<{ mount: string; totalBytes: number; freeBytes: number }>;
  memoryTotalBytes: number;
}

export type Connection = 'unknown' | 'online' | 'offline';

export interface ThisComputerState {
  local: ThisComputer | null;
  /** The computer name: local, else the server's record. */
  name: string | null;
  /** "Windows 11 23H2": local, else the server's record. */
  system: string | null;
  serial: string | null;
  model: string | null;
  lastCheckIn: string | null;
  /**
   * `unknown` until the server answers, and when its answer was an error or
   * nothing could be asked. "Offline" is taken back as a read starts, except
   * one that repeats by itself, where the last answer stands until the next;
   * "online" only when the answer takes longer than `UNKNOWN_AFTER_MS`.
   */
  connection: Connection;
  loading: boolean;
  /** Neither the computer nor the server gave anything. */
  failed: boolean;
}

/** The server facts kept for offline use. Nothing else is stored. */
export const THIS_COMPUTER_CACHE_KEY = 'breeze-assist-this-computer';

interface LastKnown {
  serial: string | null;
  model: string | null;
  lastCheckIn: string | null;
}

interface ServerFacts extends LastKnown {
  hostname: string | null;
  system: string | null;
}

const EMPTY_LAST_KNOWN: LastKnown = { serial: null, model: null, lastCheckIn: null };

const text = (v: unknown, max = 255): string | null =>
  typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null;

function readLastKnown(): LastKnown {
  try {
    const raw = JSON.parse(localStorage.getItem(THIS_COMPUTER_CACHE_KEY) ?? 'null') as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return EMPTY_LAST_KNOWN;
    return { serial: text(raw.serial, 100), model: text(raw.model), lastCheckIn: text(raw.lastCheckIn, 64) };
  } catch {
    return EMPTY_LAST_KNOWN;
  }
}

function writeLastKnown(facts: LastKnown): void {
  try {
    localStorage.setItem(THIS_COMPUTER_CACHE_KEY, JSON.stringify(facts));
  } catch (err) {
    console.warn('[assist] could not keep the last-known computer details', err);
  }
}

function localFromWire(raw: unknown): ThisComputer | null {
  const r = raw as Partial<ThisComputer> | null;
  if (!r || typeof r !== 'object' || typeof r.name !== 'string') return null;
  const account = r.account as { username?: unknown; realName?: unknown } | undefined;
  return {
    name: r.name,
    account: {
      username: typeof account?.username === 'string' ? account.username : '',
      realName: typeof account?.realName === 'string' ? account.realName : null,
    },
    ipAddresses: Array.isArray(r.ipAddresses) ? r.ipAddresses.filter((a): a is string => typeof a === 'string') : [],
    osName: typeof r.osName === 'string' ? r.osName : '',
    osVersion: typeof r.osVersion === 'string' ? r.osVersion : '',
    model: text(r.model),
    serial: text(r.serial, 100),
    lastRestart: text(r.lastRestart, 64),
    storage: Array.isArray(r.storage)
      ? r.storage.filter(
          (v): v is ThisComputer['storage'][number] =>
            !!v && typeof v.mount === 'string' && Number.isFinite(v.totalBytes) && Number.isFinite(v.freeBytes),
        )
      : [],
    memoryTotalBytes: Number.isFinite(r.memoryTotalBytes) ? (r.memoryTotalBytes as number) : 0,
  };
}

const inTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** The last local facts, to show at once while a view that opens reads them again. */
let localCached: ThisComputer | null = null;
let localNewest: Promise<ThisComputer | null> | null = null;

/** Read the local facts now. A read that a newer one overtook answers with the newer one's facts. */
function readLocal(): Promise<ThisComputer | null> {
  const read: Promise<ThisComputer | null> = invoke<unknown>('get_this_computer')
    .then(localFromWire)
    .catch((err) => {
      console.warn('[assist] could not read this computer', err);
      // What was read before still holds, except the addresses: a wrong one is worse than none.
      return localCached && { ...localCached, ipAddresses: [] };
    })
    .then((facts) => {
      if (localNewest && localNewest !== read) return localNewest;
      return (localCached = facts);
    });
  localNewest = read;
  return read;
}

/** Test seam: forget the shared local read. */
export function resetThisComputerForTests(): void {
  localCached = null;
  localNewest = null;
}

/** `device-info`, given up after the time a request may take: a stalled one must not hold the next back. */
async function askServer(config: AgentConfig): ReturnType<typeof helperRequest> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      helperRequest(config, `${config.api_url.replace(/\/$/, '')}/api/v1/helper/device-info`, { method: 'GET' }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), REQUEST_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** One press on the tray can report "shown" twice (focus and visibility): the second reads nothing. */
const SHOWN_AGAIN_MS = 2_000;
/** A network change is reported before the new address is always there: read once more after this. */
const NETWORK_SETTLE_MS = 5_000;
/** A quick answer does not make "Connected" blink each time the window is shown. */
const UNKNOWN_AFTER_MS = 1_000;
/** One look at the addresses for a burst of `connection` changes. */
const HINT_MS = 1_000;

/**
 * Calls `shown` when the window or page is shown, `changed` when the network
 * goes or comes back, and `hint` when it may have changed: `connection` also
 * reports mere speed changes. Returns the stop function.
 */
function watch(shown: () => void, changed: () => void, hint: () => void): () => void {
  const onVisible = () => {
    if (document.visibilityState !== 'hidden') shown();
  };
  // Not in every webview (macOS has none); there, online/offline and showing the window remain.
  const network = (navigator as Navigator & { connection?: EventTarget }).connection;
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', changed);
  window.addEventListener('offline', changed);
  network?.addEventListener?.('change', hint);
  const stopShown = onWindowShown(shown);
  return () => {
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', changed);
    window.removeEventListener('offline', changed);
    network?.removeEventListener?.('change', hint);
    stopShown();
  };
}

export function useThisComputer(): ThisComputerState {
  const agentConfig = useChatStore((s) => s.agentConfig);
  // Until the agent has handed over its token nothing can be asked; when it has, the effect reads.
  const waitingForToken = useChatStore((s) => s.connectionState === 'waiting-for-token');
  const [local, setLocal] = useState<ThisComputer | null>(localCached);
  const [localDone, setLocalDone] = useState(!!localCached || !inTauri());
  const [server, setServer] = useState<ServerFacts | null>(null);
  const [serverDone, setServerDone] = useState(!agentConfig);
  const [connection, setConnection] = useState<Connection>('unknown');
  const [lastKnown, setLastKnown] = useState<LastKnown>(readLastKnown);

  useEffect(() => {
    let live = true;
    /** Only the newest read may answer: an older one can arrive later. */
    let newest = 0;
    let lastRead = 0;
    let settle: ReturnType<typeof setTimeout> | undefined;
    let unknown: ReturnType<typeof setTimeout> | undefined;
    let hinted: ReturnType<typeof setTimeout> | undefined;
    let stopLater: (() => void) | undefined;

    const readServer = async (wanted: () => boolean, repeated: boolean) => {
      clearTimeout(unknown);
      if (!agentConfig || waitingForToken) {
        setConnection('unknown');
        return;
      }
      if (!repeated) {
        setConnection((now) => (now === 'online' ? now : 'unknown'));
        unknown = setTimeout(() => setConnection('unknown'), UNKNOWN_AFTER_MS);
      }
      let answered = false;
      try {
        const res = await askServer(agentConfig);
        answered = true;
        if (!res.ok) throw new Error(`device-info ${res.status}`);
        const data = JSON.parse(res.body) as Record<string, unknown>;
        const facts: ServerFacts = {
          hostname: text(data.hostname) ?? text(data.displayName),
          system: text(`${text(data.osType) ?? ''} ${text(data.osVersion) ?? ''}`),
          serial: text(data.serialNumber, 100),
          model: text(data.model),
          lastCheckIn: text(data.lastSeenAt, 64),
        };
        if (!wanted()) return;
        clearTimeout(unknown);
        setServer(facts);
        setConnection('online');
        setLastKnown((prev) => {
          const next: LastKnown = {
            serial: facts.serial ?? prev.serial,
            model: facts.model ?? prev.model,
            lastCheckIn: facts.lastCheckIn ?? prev.lastCheckIn,
          };
          writeLastKnown(next);
          return next;
        });
      } catch (err) {
        if (!wanted()) return;
        console.warn('[assist] could not load device info', err);
        clearTimeout(unknown);
        // An error answer came over a working network, and without a token
        // nothing was sent: neither is "Offline".
        const sent = !['error', 'connecting', 'waiting-for-token'].includes(useChatStore.getState().connectionState);
        setConnection(answered || !sent ? 'unknown' : 'offline');
        // Behind a hidden window this ends; showing it reads again.
        stopLater = tryLater(() => read(true));
      } finally {
        if (wanted()) setServerDone(true);
      }
    };

    const read = (repeated = false) => {
      stopLater?.();
      const mine = ++newest;
      const wanted = () => live && mine === newest;
      lastRead = Date.now();
      if (inTauri()) {
        void readLocal().then((facts) => {
          if (!wanted()) return;
          setLocal(facts);
          setLocalDone(true);
        });
      }
      void readServer(wanted, repeated);
    };

    read();
    const stop = watch(
      () => {
        if (Date.now() - lastRead >= SHOWN_AGAIN_MS) read();
      },
      () =>
        void showingNow().then((showing) => {
          // Behind a hidden window nothing is read: showing it reads.
          if (!live || !showing) return;
          read();
          clearTimeout(settle);
          settle = setTimeout(() => {
            void showingNow().then((still) => {
              if (live && still) read();
            });
          }, NETWORK_SETTLE_MS);
        }),
      () => {
        if (!inTauri()) return;
        clearTimeout(hinted);
        hinted = setTimeout(async () => {
          if (!(await showingNow())) return;
          const before = localCached?.ipAddresses.join();
          const facts = await readLocal();
          // Only other addresses mean another network: then the server is asked too.
          if (live && facts?.ipAddresses.join() !== before) read();
        }, HINT_MS);
      },
    );
    return () => {
      live = false;
      clearTimeout(settle);
      clearTimeout(unknown);
      clearTimeout(hinted);
      stopLater?.();
      stop();
    };
  }, [agentConfig, waitingForToken]);

  const localSystem = local ? `${local.osName} ${local.osVersion}`.trim() : '';
  return {
    local,
    name: local?.name || server?.hostname || null,
    system: localSystem || server?.system || null,
    serial: local?.serial ?? server?.serial ?? lastKnown.serial,
    model: local?.model ?? server?.model ?? lastKnown.model,
    lastCheckIn: server?.lastCheckIn ?? lastKnown.lastCheckIn,
    connection,
    loading: !localDone && !serverDone,
    failed: localDone && serverDone && !local && !server,
  };
}
