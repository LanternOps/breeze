import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

import { helperRequest } from '../lib/helperFetch';
import { useChatStore } from '../stores/chatStore';

/*
 * This computer (#13240 W02, spec §3.6), shared by the tab and Home's card.
 * The facts are read on the computer (Rust `get_this_computer`), so both work
 * with no connection. The server fills what the OS does not let a normal
 * account read (the serial on Windows and Linux, a model name) and gives the
 * last check-in; its last answer is kept so those survive going offline.
 * Local values always win.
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

export interface ThisComputerState {
  local: ThisComputer | null;
  /** The computer name: local, else the server's record. */
  name: string | null;
  /** "Windows 11 23H2": local, else the server's record. */
  system: string | null;
  serial: string | null;
  model: string | null;
  lastCheckIn: string | null;
  /** The server answered just now. */
  online: boolean;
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

let localCached: ThisComputer | null = null;
let localPending: Promise<ThisComputer | null> | null = null;

/** The local facts, read once per window and shared; a failure is retried on the next mount. */
function loadLocal(): Promise<ThisComputer | null> {
  if (localCached) return Promise.resolve(localCached);
  if (!localPending) {
    localPending = invoke<unknown>('get_this_computer')
      .then((raw) => (localCached = localFromWire(raw)))
      .catch((err) => {
        console.warn('[assist] could not read this computer', err);
        localPending = null;
        return null;
      });
  }
  return localPending;
}

/** Test seam: forget the shared local read. */
export function resetThisComputerForTests(): void {
  localCached = null;
  localPending = null;
}

export function useThisComputer(): ThisComputerState {
  const agentConfig = useChatStore((s) => s.agentConfig);
  const [local, setLocal] = useState<ThisComputer | null>(localCached);
  const [localDone, setLocalDone] = useState(!!localCached || !inTauri());
  const [server, setServer] = useState<ServerFacts | null>(null);
  const [serverDone, setServerDone] = useState(!agentConfig);
  const [online, setOnline] = useState(false);
  const [lastKnown, setLastKnown] = useState<LastKnown>(readLastKnown);

  useEffect(() => {
    if (!inTauri()) return;
    let live = true;
    void loadLocal().then((facts) => {
      if (!live) return;
      setLocal(facts);
      setLocalDone(true);
    });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (!agentConfig) return;
    let live = true;
    const url = `${agentConfig.api_url.replace(/\/$/, '')}/api/v1/helper/device-info`;
    helperRequest(agentConfig, url, { method: 'GET' })
      .then((res) => {
        if (!res.ok) throw new Error(`device-info ${res.status}`);
        const data = JSON.parse(res.body) as Record<string, unknown>;
        const facts: ServerFacts = {
          hostname: text(data.hostname) ?? text(data.displayName),
          system: text(`${text(data.osType) ?? ''} ${text(data.osVersion) ?? ''}`),
          serial: text(data.serialNumber, 100),
          model: text(data.model),
          lastCheckIn: text(data.lastSeenAt, 64),
        };
        if (!live) return;
        setServer(facts);
        setOnline(true);
        setLastKnown((prev) => {
          const next: LastKnown = {
            serial: facts.serial ?? prev.serial,
            model: facts.model ?? prev.model,
            lastCheckIn: facts.lastCheckIn ?? prev.lastCheckIn,
          };
          writeLastKnown(next);
          return next;
        });
      })
      .catch((err) => {
        if (!live) return;
        console.warn('[assist] could not load device info', err);
        setOnline(false);
      })
      .finally(() => {
        if (live) setServerDone(true);
      });
    return () => {
      live = false;
    };
  }, [agentConfig]);

  const localSystem = local ? `${local.osName} ${local.osVersion}`.trim() : '';
  return {
    local,
    name: local?.name || server?.hostname || null,
    system: localSystem || server?.system || null,
    serial: local?.serial ?? server?.serial ?? lastKnown.serial,
    model: local?.model ?? server?.model ?? lastKnown.model,
    lastCheckIn: server?.lastCheckIn ?? lastKnown.lastCheckIn,
    online,
    loading: !localDone && !serverDone,
    failed: localDone && serverDone && !local && !server,
  };
}
