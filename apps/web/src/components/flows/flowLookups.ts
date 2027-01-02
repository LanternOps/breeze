import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllScripts } from '../../lib/scriptsFetch';
import { registerLogoutHook } from '../../stores/logoutHooks';
import type { ScriptParameter } from '../scripts/ScriptFormSchema';

export interface ScriptRow { id: string; name: string; orgId?: string | null; parameters?: ScriptParameter[] | null }
export interface ChannelRow { id: string; name: string; type: string; orgId?: string | null }
/** Whose entries: one organization, null for every organization, undefined for the one the header shows. */
export type FlowLookupOrg = string | null | undefined;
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

async function fetchChannels(orgId: FlowLookupOrg): Promise<ChannelRow[]> {
  const out: ChannelRow[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetchWithAuth(`/alerts/channels?limit=${PAGE_SIZE}&page=${page}`, { orgIdOverride: orgId });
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

async function fetchScripts(orgId: FlowLookupOrg): Promise<ScriptRow[]> {
  try {
    // Built-in scripts are valid step targets, so they must resolve to names too.
    return valid((await fetchAllScripts<ScriptRow>({ includeSystem: true, fetcher: (url) => fetchWithAuth(url, { orgIdOverride: orgId }) })).data);
  } catch (err) {
    throw typeof (err as Response)?.status === 'number' ? new FlowLookupError('/scripts', (err as Response).status) : err; // fetchAllScripts throws the failed Response
  }
}

const loaders: { [K in FlowLookupKind]: (orgId: FlowLookupOrg) => Promise<Rows[K]> } = { scripts: fetchScripts, channels: fetchChannels };
const entries = new Map<string, { at: number; promise: Promise<unknown> }>();

/** One shared, deduplicated list per kind and organization. A failure is not cached, so the next caller retries. */
export function loadFlowLookup<K extends FlowLookupKind>(kind: K, orgId?: FlowLookupOrg): Promise<Rows[K]> {
  const key = `${kind}:${orgId === undefined ? 'header' : orgId ?? 'all'}`;
  const hit = entries.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise as Promise<Rows[K]>;
  const promise = loaders[kind](orgId);
  void promise.then((rows) => { for (const row of rows) if (row.orgId) owners.set(row.id, row.orgId); }, () => undefined);
  const entry = { at: Date.now(), promise };
  entries.set(key, entry);
  promise.catch(() => {
    if (entries.get(key) === entry) entries.delete(key);
  });
  return promise;
}

/** The organization of each listed script and channel. Only ids: kept when the lists are read again. */
const owners = new Map<string, string>();
/** The organization a script or channel belongs to, when a list said so. */
export const flowLookupOwner = (id: string): string | undefined => owners.get(id);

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
  /** `failed` because access is missing: the same read would be refused again. */
  denied: boolean;
  loaded: boolean;
}

const NO_ROWS: never[] = [];
const none = <K extends FlowLookupKind>(): FlowLookupState<K> => ({ rows: NO_ROWS as unknown as Rows[K], failed: false, denied: false, loaded: false });

/**
 * Subscribes to a shared lookup. Loads on mount and again when the tab regains focus;
 * the TTL keeps that from refetching every time. A failed refresh keeps the last rows.
 * `onError` must be a stable reference. Rows of another `orgId` than the current one are never answered.
 */
export function useFlowLookup<K extends FlowLookupKind>(kind: K, enabled: boolean, onError: (reason: unknown) => void, orgId?: FlowLookupOrg): FlowLookupState<K> & { reload(): Promise<void> } {
  const [state, setState] = useState<FlowLookupState<K> & { orgId: FlowLookupOrg }>({ ...none<K>(), orgId });
  const loadRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let latest = 0; // a slow earlier load must not overwrite a newer one
    const load = () => {
      const mine = ++latest;
      return loadFlowLookup(kind, orgId).then(
        (rows) => { if (!cancelled && mine === latest) setState({ rows, failed: false, denied: false, loaded: true, orgId }); },
        (reason) => {
          if (cancelled || mine !== latest) return;
          onError(reason);
          setState((s) => (s.loaded && s.orgId === orgId ? s : { ...none<K>(), failed: true, denied: isDenied(reason), orgId }));
        },
      );
    };
    loadRef.current = load;
    void load();
    const onVisible = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      loadRef.current = null;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [kind, enabled, onError, orgId]);

  const reload = useCallback(async () => { await loadRef.current?.(); }, []);
  return { ...(state.orgId === orgId ? state : none<K>()), reload };
}
