import { useState, useEffect, useCallback, useRef } from 'react';
import type { FilterConditionGroup, FilterPreviewResult } from '@breeze/shared';
import { fetchWithAuth } from '../stores/auth';
import { apiErrorMessage } from '../lib/apiErrorMessage';
import { createCancellableRequest, type CancellableRequest } from '../lib/cancellableRequest';
import { firstIncompleteRuleEntry } from '../lib/filterConditionCompleteness';
import { i18n } from '../lib/i18n';

/** Whether every condition says something: the server refuses a rule with one that does not, or matches too much. */
function canPreview(filter: FilterConditionGroup): boolean {
  return filter.conditions.length > 0 && firstIncompleteRuleEntry(filter, []) === null;
}

const loadFailed = () => i18n.t('common:filters.preview.loadFailed');

interface UseFilterPreviewOptions {
  debounceMs?: number;
  enabled?: boolean;
  limit?: number;
  // Pin the preview to one org instead of the top-bar org switcher (#7479).
  orgId?: string;
  // Leave out removed (decommissioned) devices. Dynamic-group previews set it so
  // the preview matches what membership evaluation materializes (#9933).
  excludeDecommissioned?: boolean;
  // Preview over every organization the caller can see, whatever the header shows.
  allOrgs?: boolean;
  // Whose target the filter is: the answer then says in how many organizations, and whether it is all of it.
  owner?: 'organization' | 'partner';
  // Count as a run would: no removed device, and none for a rule the run refuses.
  forRun?: boolean;
}

interface UseFilterPreviewReturn {
  preview: FilterPreviewResult | null;
  loading: boolean;
  error: string | null;
  /** `preview` and `error` are not (yet) the answer for this filter and these options. */
  pending: boolean;
  /** There are conditions, and one of them is not finished: nothing is asked. */
  incomplete: boolean;
  refresh: () => void;
}

export function useFilterPreview(
  filter: FilterConditionGroup | null,
  options: UseFilterPreviewOptions = {}
): UseFilterPreviewReturn {
  const { debounceMs = 500, enabled = true, limit, orgId, excludeDecommissioned, allOrgs = false, owner, forRun } = options;
  const [preview, setPreview] = useState<FilterPreviewResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef<CancellableRequest | null>(null);
  const askable = Boolean(enabled && filter && canPreview(filter));
  const key = askable ? JSON.stringify([filter, limit, orgId, excludeDecommissioned, allOrgs, owner, forRun]) : null;
  const [settledKey, setSettledKey] = useState<string | null>(null);

  const fetchPreview = useCallback(async (conditions: FilterConditionGroup, asked: string | null) => {
    requestRef.current?.cancel();
    const request = createCancellableRequest();
    requestRef.current = request;

    setLoading(true);
    setError(null);

    try {
      const response = await fetchWithAuth(!allOrgs && orgId ? `/filters/preview?orgId=${encodeURIComponent(orgId)}` : '/filters/preview', {
        method: 'POST',
        body: JSON.stringify({ conditions, limit, excludeDecommissioned, owner, forRun }),
        signal: request.signal,
        ...(allOrgs ? { skipOrgIdInjection: true } : {})
      });

      if (!response.ok) {
        const reason = apiErrorMessage(await response.json().catch(() => null), loadFailed());
        if (requestRef.current !== request) return;
        setPreview(null);
        setError(reason);
        setSettledKey(asked);
        return;
      }

      const data = await response.json();
      if (requestRef.current !== request) return;
      setPreview(data.data ?? data);
      setSettledKey(asked);
    } catch (err) {
      if (requestRef.current !== request) return;
      console.warn('[useFilterPreview] no answer to a filter preview', err);
      setPreview(null); // a number of before is no answer to this question
      setError(loadFailed());
      setSettledKey(asked);
    } finally {
      request.settle();
      if (requestRef.current === request) setLoading(false);
    }
  }, [limit, orgId, excludeDecommissioned, allOrgs, owner, forRun]);

  useEffect(() => {
    if (!enabled || !filter || !canPreview(filter)) {
      requestRef.current?.cancel();
      requestRef.current = null;
      setPreview(null);
      setError(null);
      setLoading(false);
      setSettledKey(null);
      return;
    }

    const timer = setTimeout(() => {
      fetchPreview(filter, key);
    }, debounceMs);

    return () => clearTimeout(timer);
  }, [filter, enabled, debounceMs, key, fetchPreview]);

  useEffect(() => {
    return () => requestRef.current?.cancel();
  }, []);

  const refresh = useCallback(() => {
    if (filter && canPreview(filter)) {
      fetchPreview(filter, key);
    }
  }, [filter, key, fetchPreview]);

  const incomplete = Boolean(enabled && filter && filter.conditions.length > 0 && !canPreview(filter));

  return { preview, loading, error, pending: key !== null && settledKey !== key, incomplete, refresh };
}
