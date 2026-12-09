import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllScripts } from '../../lib/scriptsFetch';
import { registerLogoutHook } from '../../stores/logoutHooks';

export interface ScriptRow { id: string; name: string }
export interface ChannelRow { id: string; name: string; type: string }
export type FlowLookupKind = 'scripts' | 'channels';

interface Rows { scripts: ScriptRow[]; channels: ChannelRow[] }

/** Long enough to share one fetch across a page's cards, short enough that a rename shows up on the next refocus. */
const TTL_MS = 15_000;
const PAGE_SIZE = 100; // the API's maximum
const MAX_PAGES = 20;

export class FlowLookupError extends Error {
  constructor(path: string, readonly status: number) {
    super(`${path} answered ${status}`);
  }
}

const valid = <T extends { id: string; name: string }>(rows: T[]) => rows.filter((r) => typeof r?.id === 'string' && typeof r.name === 'string');

async function fetchChannels(): Promise<ChannelRow[]> {
  const out: ChannelRow[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetchWithAuth(`/alerts/channels?limit=${PAGE_SIZE}&page=${page}`);
    if (!res.ok) throw new FlowLookupError('/alerts/channels', res.status);
    const body = (await res.json()) as Record<string, unknown>;
    const key = ['data', 'channels'].find((k) => Array.isArray(body[k]));
    if (!key) throw new Error('/alerts/channels returned an unexpected shape');
    const rows = body[key] as ChannelRow[];
    out.push(...valid(rows));
    const total = (body.pagination as { total?: unknown } | undefined)?.total;
    if (rows.length === 0 || typeof total !== 'number' || page * PAGE_SIZE >= total) return out;
  }
  console.warn(`[flowLookups] /alerts/channels has more than ${MAX_PAGES * PAGE_SIZE} rows; the rest show ids`);
  return out;
}

async function fetchScripts(): Promise<ScriptRow[]> {
  try {
    // Built-in scripts are valid step targets, so they must resolve to names too.
    return valid((await fetchAllScripts<ScriptRow>({ includeSystem: true })).data);
  } catch (err) {
    throw typeof (err as Response)?.status === 'number' ? new FlowLookupError('/scripts', (err as Response).status) : err; // fetchAllScripts throws the failed Response
  }
}

const loaders: { [K in FlowLookupKind]: () => Promise<Rows[K]> } = { scripts: fetchScripts, channels: fetchChannels };
const entries = new Map<FlowLookupKind, { at: number; promise: Promise<unknown> }>();

/** One shared, deduplicated list per kind. A failure is not cached, so the next caller retries. */
export function loadFlowLookup<K extends FlowLookupKind>(kind: K): Promise<Rows[K]> {
  const hit = entries.get(kind);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise as Promise<Rows[K]>;
  const promise = loaders[kind]();
  const entry = { at: Date.now(), promise };
  entries.set(kind, entry);
  promise.catch(() => {
    if (entries.get(kind) === entry) entries.delete(kind);
  });
  return promise;
}

export function resetFlowLookups(): void {
  entries.clear();
}

// Names are tenant data: neither the next session nor another org's scope may see them.
registerLogoutHook(resetFlowLookups);
// Lazy, as customFieldDefinitions does, so this module does not pull orgStore into every importer.
void import('../../stores/orgStore')
  .then(({ useOrgStore }) =>
    useOrgStore.subscribe((state, prev) => {
      if (state.currentOrgId !== prev.currentOrgId || state.currentPartnerId !== prev.currentPartnerId || state.allOrgs !== prev.allOrgs) resetFlowLookups();
    }),
  )
  .catch((err) => console.error('Failed to subscribe flow lookups to org scope changes:', err));

/** 401/403 is an expected state for a viewer without read access to the list. */
export const isDenied = (reason: unknown) => reason instanceof FlowLookupError && (reason.status === 401 || reason.status === 403);

export interface FlowLookupState<K extends FlowLookupKind> {
  rows: Rows[K];
  /** The list could not be loaded (as opposed to being empty). A failed refresh of a loaded list keeps the rows and is not a failure. */
  failed: boolean;
  loaded: boolean;
}

/**
 * Subscribes to a shared lookup. Loads on mount and again when the tab regains focus;
 * the TTL keeps that from refetching every time. A failed refresh keeps the last rows.
 * `onError` must be a stable reference.
 */
export function useFlowLookup<K extends FlowLookupKind>(kind: K, enabled: boolean, onError: (reason: unknown) => void): FlowLookupState<K> {
  const [state, setState] = useState<FlowLookupState<K>>({ rows: [] as unknown as Rows[K], failed: false, loaded: false });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let latest = 0; // a slow earlier load must not overwrite a newer one
    const load = () => {
      const mine = ++latest;
      return loadFlowLookup(kind).then(
        (rows) => { if (!cancelled && mine === latest) setState({ rows, failed: false, loaded: true }); },
        (reason) => {
          if (cancelled || mine !== latest) return;
          onError(reason);
          setState((s) => (s.loaded ? s : { ...s, failed: true }));
        },
      );
    };
    void load();
    const onVisible = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [kind, enabled, onError]);

  return state;
}
