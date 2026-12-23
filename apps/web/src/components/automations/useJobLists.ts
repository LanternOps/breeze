import { useCallback, useEffect, useState } from 'react';
import { fetchAllSites } from '@/lib/fetchAllSites';
import { fetchWithAuth } from '../../stores/auth';

export type Site = { id: string; name: string; orgId?: string | null };
export type Group = { id: string; name: string; orgId?: string | null };
// `runAs` (#4888): `GET /scripts` selects whole rows, so the saved run
// context is already on the wire — surfaced on the type so the run_script
// action's control can name the default it inherits ("Script default
// (System)") the way the other launch surfaces do.
export type Script = { id: string; name: string; orgId?: string | null; runAs?: 'system' | 'user' | 'elevated' };
export type SoftwareCatalogItem = { id: string; name: string; vendor?: string; orgId?: string | null };

interface Rows {
  sites: Site[];
  groups: Group[];
  scripts: Script[];
  softwareCatalog: SoftwareCatalogItem[];
}
const NONE: Rows = { sites: [], groups: [], scripts: [], softwareCatalog: [] };

async function readList(path: string, aliasKey: string, orgIdOverride: string | null | undefined) {
  const response = await fetchWithAuth(path, { orgIdOverride });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  const body = await response.json();
  return body.data ?? body[aliasKey] ?? [];
}

/**
 * What the job form offers besides channels. `orgId` is the organization it is
 * read for: null reads every organization, undefined the one the header shows.
 * Rows of one organization are never answered for another. `failed` is true
 * when any of the lists could not be read.
 */
export function useJobLists(orgId: string | null | undefined): Rows & { failed: boolean; reload: () => void } {
  const [state, setState] = useState<{ orgId: typeof orgId; rows: Rows; failed: boolean }>({ orgId, rows: NONE, failed: false });
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let active = true;
    setState((prev) => (prev.orgId === orgId ? { ...prev, failed: false } : { orgId, rows: NONE, failed: false }));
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
    read('scripts', readList('/scripts', 'scripts', orgId));
    read('softwareCatalog', readList('/software/catalog', 'catalog', orgId));
    return () => { active = false; };
  }, [orgId, attempt]);

  const current = state.orgId === orgId;
  return { ...(current ? state.rows : NONE), failed: current && state.failed, reload };
}
