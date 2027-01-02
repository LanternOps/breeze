import { useCallback, useEffect, useRef, useState } from 'react';
import { useReadOrgId } from '../../../hooks/useReadOrgId';
import { fetchWithAuth } from '../../../stores/auth';

export interface CurrencyAmount { currencyCode: string; amount: string }

/** What every `/totals` answer holds. `fallbackCurrencyCode` labels a zero. */
export interface BillingTotalsBase { totalCount: number; fallbackCurrencyCode: string | null }

export interface BillingTotals<T> {
  /** The last answer; null before the first one and after a failed read. */
  totals: T | null;
  failed: boolean;
  loading: boolean;
  reload: () => void;
}

/**
 * The figures above the invoice, quote and contract lists. The server adds them
 * up over every record of the organization in view, so they are read apart from
 * the rows and do not follow the list's filters. A failed read has NO figures:
 * the page shows a missing value, never a zero or an older amount.
 *
 * `listScope` names whose records they are of (the organization in view): after a
 * change the former figures are gone at once, and their late answer is dropped.
 */
export function useBillingTotals<T extends BillingTotalsBase>(resource: 'invoices' | 'quotes' | 'contracts', orgId?: string, listScope = ''): BillingTotals<T> {
  // The page's scope does not know the stored organization on the first render, and a read for it would go out twice.
  const readOrgId = useReadOrgId();
  const scope = orgId ?? readOrgId ?? listScope;
  const [held, setState] = useState<{ scope: string; totals: T | null; failed: boolean; loading: boolean }>({ scope, totals: null, failed: false, loading: true });
  const state = held.scope === scope ? held : { totals: null, failed: false, loading: true };
  const seq = useRef(0);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const reload = useCallback(async () => {
    // Asked by an action that began in an organization since left: this one reads its own.
    if (scopeRef.current !== scope) return;
    const mine = ++seq.current;
    setState((s) => (s.scope === scope ? { ...s, loading: true } : { scope, totals: null, failed: false, loading: true }));
    let totals: T | null = null;
    let denied = false;
    try {
      const res = await fetchWithAuth(`/${resource}/totals${orgId ? `?orgId=${encodeURIComponent(orgId)}` : ''}`);
      // The list below asks for the same permission and says so itself.
      denied = res.status === 401 || res.status === 403;
      const body = res.ok ? (await res.json()) as { data?: T } | null : null;
      if (typeof body?.data?.totalCount === 'number') totals = body.data;
    } catch {
      // Shown as a missing value with Retry.
    }
    if (mine === seq.current) setState({ scope, totals, failed: !totals && !denied, loading: false });
  }, [resource, orgId, scope]);
  useEffect(() => {
    void reload();
    return () => { seq.current += 1; };
  }, [reload]);
  return { totals: state.totals, failed: state.failed, loading: state.loading, reload };
}
