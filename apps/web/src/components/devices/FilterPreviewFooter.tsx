// FilterPreviewFooter — spec 4.5. Calls `POST /api/v1/devices/filter-preview` with
// the in-progress FilterConditionGroup and renders `~{N} devices match`.
// Debounced 350ms so each keystroke in a value input doesn't fire a request.
// If the endpoint returns 404 the footer goes silent so old API builds don't
// log noise (the spec says: "If the endpoint returns 404 in your tests,
// leave a TODO and skip"). TODO: drop the 404 fallback once the backend
// preview endpoint is live everywhere.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { withoutIncompleteConditions } from '@/lib/filterConditionCompleteness';
import { useFilterFieldLookup } from './pageFilterFields';
import { optionsOrgInit, useListOptionsOrgId } from './listOptionsOrg';

/** The server refuses a software version without a version; the shared check asks for the name alone. */
function lacksVersion(condition: FilterCondition): boolean {
  const value = condition.value as unknown;
  return typeof value === 'object' && value !== null && 'name' in value && 'version' in value && String(value.version ?? '').trim() === '';
}

function withoutMissingVersions(group: FilterConditionGroup): FilterConditionGroup {
  return {
    ...group,
    conditions: group.conditions
      .filter((entry) => 'conditions' in entry || !lacksVersion(entry))
      .map((entry) => ('conditions' in entry ? withoutMissingVersions(entry) : entry)),
  };
}

export interface FilterPreviewFooterProps {
  // Single-chip preview group. Caller wraps the in-flight chip into an
  // AND-group of one so the count reflects "how many devices match this chip
  // alone" (useful while editing) — the parent decides the framing.
  group: FilterConditionGroup | null;
}

export function FilterPreviewFooter({ group: requested }: FilterPreviewFooterProps) {
  const { t } = useTranslation('devices');
  // The preview endpoint reads the catalog only; a filter on a field of this
  // list's own gets no count (the list itself shows its total).
  const group = useFilterFieldLookup().usesPageFields(requested) ? null : requested;
  const [count, setCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // Counted in the list's organization when the list is pinned to one (#14214).
  const listOrgId = useListOptionsOrgId();

  const isEmpty = !group || group.conditions.length === 0;
  // The conditions the list applies (#14387): a half-built row (a "Site is"
  // with no site, a blank text, a range with one end) is left out here as the
  // list leaves it out of its query (lib/filterConditionCompleteness), so the
  // count answers the same question the list does. Serialized, so a change to
  // a half-built row alone does not ask again.
  const requestBody = useMemo(() => {
    const complete = group ? withoutIncompleteConditions(withoutMissingVersions(group)) : null;
    return complete ? JSON.stringify({ conditions: complete, limit: 1 }) : null;
  }, [group]);
  // Conditions, none complete yet (#9857): a hint instead of a meaningless "~0".
  const awaitingValue = !isEmpty && requestBody === null;

  useEffect(() => {
    if (requestBody === null) {
      abortRef.current?.abort();
      setCount(null);
      setLoading(false);
      return;
    }
    if (skipped) return;
    const ctrl = new AbortController();
    abortRef.current?.abort();
    abortRef.current = ctrl;
    const id = window.setTimeout(async () => {
      setLoading(true);
      // A failed or refused preview never leaves the last number standing as current.
      setCount(null);
      try {
        const res = await fetchWithAuth('/filters/preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: requestBody,
          signal: ctrl.signal,
          ...optionsOrgInit(listOrgId),
        });
        if (res.status === 404) {
          setSkipped(true);
          return;
        }
        if (res.ok) {
          const body = await res.json();
          const total = body?.data?.totalCount;
          setCount(typeof total === 'number' ? total : null);
        }
      } catch {
        // An abort is the next request taking over; anything else leaves no count.
      } finally {
        setLoading(false);
      }
    }, 350);
    return () => { window.clearTimeout(id); ctrl.abort(); };
  }, [requestBody, skipped, listOrgId]);

  if (skipped) {
    return (
      <span className="text-[10px] text-muted-foreground" data-testid="filter-preview-skipped">
        {t('filterPreviewFooter.unavailable')}
      </span>
    );
  }
  if (isEmpty) return null;
  if (awaitingValue) {
    return (
      <span data-testid="filter-preview-hint" className="text-xs text-muted-foreground">
        {t('filterPreviewFooter.awaitingValue')}
      </span>
    );
  }
  return (
    <span data-testid="filter-preview-count" className="text-xs text-muted-foreground">
      {loading ? t('filterPreviewFooter.counting') : count === null ? '' : t('filterPreviewFooter.matches', { count })}
    </span>
  );
}
