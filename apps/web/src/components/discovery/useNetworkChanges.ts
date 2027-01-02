import { useCallback, useEffect, useRef, useState } from 'react';
import { useLive } from '@/hooks/useLive';
import { fetchWithAuth } from '../../stores/auth';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { readChanges, readMoreChanges, type LoadedChanges } from './networkChangePages';

export interface ChangeProfile {
  id: string;
  name: string;
  siteId: string | null;
  recordsChanges: boolean;
}

function mapProfile(row: Record<string, unknown>): ChangeProfile | null {
  if (typeof row.id !== 'string' || typeof row.name !== 'string' || !row.id || !row.name) return null;
  // A profile records discovery-scan change events only when the master
  // Alerting switch is on AND at least one recording sub-toggle is set: the
  // worker gates each insert on `enabled && alertOn{New,Changed,...}`
  // (assetApproval.ts), so `enabled: true` with every sub-toggle off still
  // records nothing. Mirror that here so the hint stays accurate.
  const alert = row.alertSettings && typeof row.alertSettings === 'object' ? (row.alertSettings as Record<string, unknown>) : null;
  return {
    id: row.id,
    name: row.name,
    siteId: typeof row.siteId === 'string' ? row.siteId : null,
    recordsChanges: alert?.enabled === true && [alert.alertOnNew, alert.alertOnChanged, alert.alertOnDisappeared].includes(true),
  };
}

const NO_PROFILES: ChangeProfile[] = [];

/** The profiles of the organization, for their names and for whether they record changes at all. */
export function useChangeProfiles(orgId: string | null, readsHeld: boolean) {
  const [profiles, setProfiles] = useState<ChangeProfile[]>(NO_PROFILES);
  const [state, setState] = useState<'loading' | 'known' | 'failed'>('loading');
  const [error, setError] = useState<LoadError | null>(null);
  const latest = useRef(0);

  const read = useCallback(async () => {
    const request = ++latest.current;
    setState('loading');
    setError(null);
    if (readsHeld) return;
    try {
      const response = await fetchWithAuth(`/discovery/profiles${orgId ? `?${new URLSearchParams({ orgId })}` : ''}`);
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw loadErrorFromStatus(response.status, payload);
      const rows: Record<string, unknown>[] | null = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : null;
      if (!rows) throw new Error('/discovery/profiles came without a list');
      if (request !== latest.current) return;
      setProfiles(rows.map(mapProfile).filter((profile): profile is ChangeProfile => profile !== null));
      setState('known');
    } catch (failure) {
      if (request !== latest.current) return;
      setState('failed');
      setError(loadErrorFromThrown(failure));
    }
  }, [orgId, readsHeld]);

  useEffect(() => {
    // The names of another organization's profiles say nothing here.
    setProfiles(NO_PROFILES);
    void read();
  }, [read]);

  return { profiles, state, error, read };
}

interface ChangesToRead {
  /** The filters to read with; null while they are not known or cannot be applied: nothing is read then. */
  query: string | null;
  /** The organization and site: rows of another one are never shown while this one's load. */
  scope: string;
}

/** The changes that are loaded: the first page, and as many more as were asked for. */
export function useNetworkChanges({ query, scope }: ChangesToRead) {
  // Null until a read of this organization and site answered.
  const [loaded, setLoaded] = useState<LoadedChanges | null>(null);
  const loadedRef = useRef<LoadedChanges | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<LoadError | null>(null);
  const latest = useRef(0);
  const shownScope = useRef(scope);
  const live = useLive();

  const show = useCallback((next: LoadedChanges | null) => {
    loadedRef.current = next;
    setLoaded(next);
  }, []);

  const read = useCallback(async () => {
    if (!live.current) return;
    // Only the latest request may set rows: an answer for an earlier filter
    // (another site) must not land after the filter moved on.
    const request = ++latest.current;
    setLoading(true);
    setMoreError(null);
    if (query === null) {
      setError(null);
      show(null);
      return;
    }
    if (shownScope.current !== scope) {
      shownScope.current = scope;
      show(null);
    }
    // The same list again (a refresh, or after an action) comes back as long as it was.
    const same = loadedRef.current?.key === query ? loadedRef.current : null;
    // Rows that could not be read again say so until they could.
    if (!same) setError(null);
    try {
      const next = await readChanges(query, same?.read);
      if (request !== latest.current) return;
      show(next);
      setError(null);
    } catch (failure) {
      if (request !== latest.current) return;
      const reason = loadErrorFromThrown(failure);
      // Rows read with other filters never stand in for the ones that failed, and none stay after a refusal.
      if (!same || (reason && !reason.retryable)) show(null);
      setError(reason);
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, [query, scope, show, live]);

  // The list as it is when an action ends, not as it was when it started.
  const readRef = useRef(read);
  readRef.current = read;
  const readAgain = useCallback(() => readRef.current(), []);

  const readMore = async () => {
    if (!loaded || loading || loadingMore) return;
    const request = ++latest.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const next = await readMoreChanges(loaded);
      if (request === latest.current) show(next);
    } catch (failure) {
      if (request === latest.current) setMoreError(loadErrorFromThrown(failure));
    } finally {
      setLoadingMore(false);
    }
  };

  /** What an action has changed, until the list is read again. */
  const markAcknowledged = useCallback((ids: readonly string[]) => {
    const now = loadedRef.current;
    if (now) show({ ...now, rows: now.rows.map((row) => (ids.includes(row.id) ? { ...row, acknowledged: true } : row)) });
  }, [show]);

  useEffect(() => { void read(); }, [read]);

  // Before the effect above has run, the rows are still those of the former organization, site or filter.
  const ofThisScope = shownScope.current === scope ? loaded : null;
  return {
    loaded: ofThisScope,
    loading: loading || shownScope.current !== scope || (loaded !== null && loaded.key !== query),
    error, loadingMore, moreError, readAgain, readMore, markAcknowledged,
  };
}
