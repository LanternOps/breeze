import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchAllSites } from '@/lib/fetchAllSites';
import type { Script } from './ScriptList';
import type { Site } from './ScriptExecutionModal';

const NONE: Site[] = [];

/** Spread onto `ScriptExecutionModal`. */
export interface RunSites {
  sites: Site[];
  /** Set when the sites could not be read: the dialog says so and offers this. */
  onRetrySites?: () => Promise<void>;
}

/**
 * The sites the run dialog offers for a script: those of its own organization,
 * because it runs nowhere else. A script of all organizations is offered those
 * of the organization in the header, or of all of them. Null: no dialog is open.
 */
export function useRunSites(script: Pick<Script, 'id' | 'orgId'> | null): RunSites {
  const [read, setRead] = useState<{ key: string; sites: Site[] | null } | null>(null);
  const orgId = script?.orgId ?? undefined;
  const key = script ? orgId ?? 'all' : null;
  const seq = useRef(0); // an older answer never replaces a newer one
  const load = useCallback(async () => {
    const mine = ++seq.current;
    if (key === null) return;
    let sites: Site[] | null = null;
    try {
      sites = await fetchAllSites<Site>(orgId ? `/orgs/sites?organizationId=${orgId}` : '/orgs/sites');
    } catch (err) {
      console.warn('[useRunSites] could not read the sites', err);
    }
    if (mine === seq.current) setRead({ key, sites });
  }, [key, orgId]);
  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, [load]);
  const mine = read !== null && read.key === key ? read : null;
  return { sites: mine?.sites ?? NONE, onRetrySites: mine?.sites === null ? load : undefined };
}
