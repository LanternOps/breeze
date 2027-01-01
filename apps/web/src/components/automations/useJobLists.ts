import { useCallback, useEffect, useState } from 'react';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { readWholeList } from '@/lib/readWholeList';
import { fetchWithAuth } from '../../stores/auth';
import type { ScriptParameter } from '../scripts/ScriptFormSchema';

export type Site = { id: string; name: string; orgId?: string | null };
export type Group = { id: string; name: string; orgId?: string | null };
// `runAs` (#4888): `GET /scripts` returns the saved run
// context — surfaced on the type so the run_script
// action's control can name the default it inherits ("Script default
// (System)") the way the other launch surfaces do.
export type Script = {
  id: string;
  name: string;
  orgId?: string | null;
  runAs?: 'system' | 'user' | 'elevated';
  parameters?: ScriptParameter[] | null;
};
export type SoftwareCatalogItem = { id: string; name: string; vendor?: string; orgId?: string | null };

interface Rows {
  sites: Site[];
  groups: Group[];
  scripts: Script[];
  softwareCatalog: SoftwareCatalogItem[];
}
const NONE: Rows = { sites: [], groups: [], scripts: [], softwareCatalog: [] };

/**
 * The lists that come in pages. Their rows are offered after each page, also
 * while it is `loading` and after an `error`. `truncated`: rows can be missing
 * from a finished one; `changed` when that is because the list changed while
 * it was read. `total`: what the server counted, once it has said so.
 */
type Paged = 'scripts' | 'softwareCatalog';
export type PagedState = { status: 'loading' | 'error' | 'success'; truncated: boolean; changed?: boolean; total?: number };
const PAGED = {
  scripts: { path: '/scripts', query: '&includeContent=false', aliasKey: 'scripts' },
  softwareCatalog: { path: '/software/catalog', query: '', aliasKey: 'catalog' },
} as const;
const LOADING: Record<Paged, PagedState> = {
  scripts: { status: 'loading', truncated: false },
  softwareCatalog: { status: 'loading', truncated: false },
};

async function readList(path: string, aliasKey: string, orgIdOverride: string | null | undefined) {
  const response = await fetchWithAuth(path, { orgIdOverride });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  const body = await response.json();
  return body.data ?? body[aliasKey] ?? [];
}

async function readPages<T extends { id: string }>(
  key: Paged,
  orgIdOverride: string | null | undefined,
  wanted: () => boolean,
  onPage: (rows: T[], total: number | undefined) => void,
) {
  const { path, query, aliasKey } = PAGED[key];
  return readWholeList<T>(async (page, limit) => {
    const response = await fetchWithAuth(`${path}?page=${page}&limit=${limit}${query}`, { orgIdOverride });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return response.json();
  }, { id: (row) => row.id, aliasKeys: [aliasKey], wanted, onPage });
}

/**
 * The stored entries that the list does not hold, read one by one for their
 * names. One that cannot be read is left out: the form then shows its id.
 */
export function useStoredEntries<T extends { id: string; name: string }>(
  key: Paged,
  ids: string[],
  list: { rows: T[]; status: PagedState['status'] },
  orgId: string | null | undefined,
): T[] {
  const [entries, setEntries] = useState<T[]>([]);
  const missing = list.status === 'loading'
    ? ''
    : [...new Set(ids)].filter((id) => !list.rows.some((row) => row.id === id)).join('\n');
  useEffect(() => {
    setEntries([]);
    if (!missing) return;
    let active = true;
    for (const id of missing.split('\n')) {
      fetchWithAuth(`${PAGED[key].path}/${encodeURIComponent(id)}`, { orgIdOverride: orgId })
        .then(async (response) => {
          if (!response.ok) return;
          const body = await response.json();
          const entry = body?.data ?? body;
          if (active && entry?.id === id && typeof entry.name === 'string') setEntries((prev) => [...prev, entry]);
        })
        .catch((err: unknown) => console.warn('[useStoredEntries] read failed', err));
    }
    return () => { active = false; };
  }, [key, missing, orgId]);
  return entries;
}

/**
 * What the job form offers besides channels. `orgId` is the organization it is
 * read for: null reads every organization, undefined the one the header shows.
 * Rows of one organization are never answered for another. `failed` is true
 * when any of the lists could not be read.
 */
export function useJobLists(orgId: string | null | undefined): Rows & {
  failed: boolean;
  paged: Record<Paged, PagedState>;
  reload: () => void;
} {
  const [state, setState] = useState<{ orgId: typeof orgId; rows: Rows; failed: boolean; paged: typeof LOADING }>(
    { orgId, rows: NONE, failed: false, paged: LOADING },
  );
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let active = true;
    setState((prev) => (prev.orgId === orgId
      ? { ...prev, failed: false, paged: LOADING }
      : { orgId, rows: NONE, failed: false, paged: LOADING }));
    const read = <K extends keyof Rows>(key: K, rows: Promise<Rows[K]>) => {
      rows.then(
        (list) => { if (active) setState((prev) => ({ ...prev, rows: { ...prev.rows, [key]: list } })); },
        (err: unknown) => {
          if (!active) return;
          console.warn('[useJobLists] list read failed', err);
          setState((prev) => ({ ...prev, failed: true }));
        },
      );
    };
    read('sites', fetchAllSites<Site>('/orgs/sites', { orgIdOverride: orgId }));
    read('groups', readList('/groups', 'groups', orgId));
    const readPaged = <K extends Paged>(key: K) => {
      const now = (paged: Partial<PagedState>) => {
        if (active) setState((prev) => ({ ...prev, paged: { ...prev.paged, [key]: { ...prev.paged[key], ...paged } } }));
      };
      read(key, readPages<Rows[K][number]>(key, orgId, () => active, (rows, total) => {
        now({ total });
        // Never fewer than are offered already (Retry).
        setState((prev) => (rows.length < prev.rows[key].length ? prev : { ...prev, rows: { ...prev.rows, [key]: rows } }));
      }).then(
        (answer) => {
          now({ status: 'success', truncated: answer?.end !== 'complete', changed: answer?.end === 'changed' });
          return (answer?.rows ?? []) as Rows[K];
        },
        (err: unknown) => {
          now({ status: 'error' });
          throw err;
        },
      ));
    };
    readPaged('scripts');
    readPaged('softwareCatalog');
    return () => { active = false; };
  }, [orgId, attempt]);

  const current = state.orgId === orgId;
  return { ...(current ? state.rows : NONE), failed: current && state.failed, paged: current ? state.paged : LOADING, reload };
}
