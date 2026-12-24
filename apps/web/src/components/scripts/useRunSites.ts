import { useEffect, useState } from 'react';
import { fetchAllSites } from '@/lib/fetchAllSites';
import type { Script } from './ScriptList';
import type { Site } from './ScriptExecutionModal';

const NONE: Site[] = [];

/**
 * The sites the run dialog offers for a script: those of its own organization,
 * because it runs nowhere else. A script of all organizations is offered those
 * of the organization in the header, or of all of them. Null: no dialog is open.
 */
export function useRunSites(script: Pick<Script, 'id' | 'orgId'> | null): Site[] {
  const [read, setRead] = useState<{ key: string; sites: Site[] } | null>(null);
  const orgId = script?.orgId ?? undefined;
  const key = script ? orgId ?? 'all' : null;
  useEffect(() => {
    if (key === null) return;
    let stale = false;
    fetchAllSites<Site>(orgId ? `/orgs/sites?organizationId=${orgId}` : '/orgs/sites')
      .then((sites) => { if (!stale) setRead({ key, sites }); })
      // Without them the dialog has no choice of sites, and lists every device it may.
      .catch((err: unknown) => console.warn('[useRunSites] could not read the sites', err));
    return () => { stale = true; };
  }, [key, orgId]);
  return read !== null && read.key === key ? read.sites : NONE;
}
