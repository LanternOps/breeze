import { useCallback, useEffect, useRef, useState } from 'react';
import type { VulnFleetFilters } from '../../lib/api/vulnerabilities';
import { orgScopeStamp } from '../../lib/orgScopeStamp';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';

/**
 * The rows of one tab of the fleet page. While other filters are read the
 * previous rows stay on screen; once that read failed they answer another
 * question and go. Rows of the same filters outlive a failed refresh, with
 * `failure` set beside them, but not a refusal or a change of the organization.
 */
export function useVulnList<T>(
  filters: VulnFleetFilters,
  refreshKey: number,
  read: (filters: VulnFleetFilters) => Promise<{ items: T[]; hasMore: boolean }>,
) {
  const [rows, setRows] = useState<{ items: T[]; hasMore: boolean; filters: VulnFleetFilters | null; scope: number }>({ items: [], hasMore: false, filters: null, scope: 0 });
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<LoadError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const shown = useRef(rows);
  shown.current = rows;

  useEffect(() => {
    let cancelled = false;
    const scope = orgScopeStamp();
    const kept = shown.current.items.length > 0 && shown.current.filters === filters && shown.current.scope === scope;
    setLoading(true);
    // Beside kept rows the notice stays until the answer.
    if (!kept) setFailure(null);
    void (async () => read(filters))().then(
      ({ items, hasMore }) => {
        if (cancelled) return;
        setRows({ items, hasMore, filters, scope });
        setFailure(null);
        setLoading(false);
      },
      (err: unknown) => {
        if (cancelled) return;
        const next = loadErrorFromThrown(err);
        // Null: the session ended and the auth redirect takes over.
        if (!next) return;
        if (!kept || next.kind === 'forbidden') setRows({ items: [], hasMore: false, filters: null, scope });
        setFailure(next);
        setLoading(false);
      },
    );
    return () => { cancelled = true; };
  }, [filters, refreshKey, attempt, read]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { items: rows.items, hasMore: rows.hasMore, loading, failure, retry };
}
