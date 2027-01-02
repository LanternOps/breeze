import { useEffect, useState } from 'react';
import { unwrapData, type Fetcher } from '../../lib/api/serviceDeliverables';

export interface ContractOption {
  id: string;
  name: string;
}

interface ContractRow extends ContractOption {
  status?: string;
}

/** `listContractsQuerySchema` caps `limit` at this. */
export const CONTRACT_OPTIONS_LIMIT = 100;

/** The org is passed explicitly so both the org record's pinned fetch and plain
 *  `fetchWithAuth` resolve the same org. */
const contractsPath = (orgId: string) => `/contracts?limit=${CONTRACT_OPTIONS_LIMIT}&orgId=${encodeURIComponent(orgId)}`;

/**
 * The org's contracts a deliverable can be filed under (#9302): draft, active
 * and paused. Cancelled contracts are refused by the API
 * (`CONTRACT_NOT_ASSIGNABLE`) and expired ones are over, so neither is offered.
 * `enabled` defers the request until a picker is actually opened. A failed load
 * is reported as `'failed'`, never as an empty list. `limited`: the answer was
 * full, so there may be contracts that are not offered.
 */
export function useContractOptions(
  fetcher: Fetcher,
  orgId: string,
  enabled = true,
): { options: ContractOption[]; state: 'loading' | 'failed' | 'ready'; limited: boolean } {
  const [options, setOptions] = useState<ContractOption[]>([]);
  const [state, setState] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [limited, setLimited] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setState('loading');
    (async () => {
      try {
        const list = await unwrapData<ContractRow[]>(await fetcher(contractsPath(orgId)));
        if (!Array.isArray(list)) throw new Error('Malformed contracts response');
        if (cancelled) return;
        setOptions(
          list
            .filter((c) => c.status !== 'cancelled' && c.status !== 'expired')
            .map((c) => ({ id: c.id, name: c.name })),
        );
        setLimited(list.length >= CONTRACT_OPTIONS_LIMIT);
        setState('ready');
      } catch (err) {
        console.error('[useContractOptions] failed to load contracts', err);
        if (!cancelled) setState('failed');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fetcher, orgId, enabled]);

  return { options, state, limited: state === 'ready' && limited };
}
