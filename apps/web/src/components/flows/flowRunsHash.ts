import { useCallback } from 'react';
import { FLOW_RUN_STATUSES, type FlowRunStatus } from '@breeze/shared';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';

/** The Runs tab's own keys in the address: they leave it with the tab. */
export const FLOW_RUNS_HASH_KEYS = ['status', 'page', 'orgs'] as const;
const RECORD_TABS = ['overview', 'runs', 'webhook'] as const;

export interface FlowRunsHash {
  /** '' is every status; null is one that the address names and that does not exist. */
  status: FlowRunStatus | '' | null;
  /** How many pages are loaded, from the first. */
  page: number;
  /** All organizations, whichever one the header has selected. */
  allOrgs: boolean;
}

export function parseFlowRunsHash(hash: string): FlowRunsHash {
  const { params } = parseHashGrammar(hash, RECORD_TABS);
  const status = params.status?.join(',') ?? '';
  const page = /^\d+$/.test(params.page?.[0] ?? '') ? Number(params.page![0]) : 1;
  return {
    status: status === '' || (FLOW_RUN_STATUSES as readonly string[]).includes(status) ? (status as FlowRunStatus | '') : null,
    page: Number.isSafeInteger(page) && page > 1 ? page : 1,
    allOrgs: params.orgs?.[0] === 'all',
  };
}

/**
 * The tab's filter and page, kept in the address. A change of the filter starts
 * at the first page. Null until the address is read, so that nothing is asked of
 * the server for a filter that nobody chose.
 */
export function useFlowRunsHash(): [FlowRunsHash | null, (patch: Partial<FlowRunsHash>) => void] {
  const [state, setState] = useHashState<FlowRunsHash | null>(null, parseFlowRunsHash);
  const update = useCallback(
    (patch: Partial<FlowRunsHash>) => {
      const next = { ...parseFlowRunsHash(window.location.hash), page: 1, ...patch };
      const hash = writeHashKeys(
        window.location.hash,
        {
          // One that cannot be read stays as it is until it is changed.
          ...(next.status === null ? {} : { status: next.status ? [next.status] : null }),
          page: next.page > 1 ? [String(next.page)] : null,
          orgs: next.allOrgs ? ['all'] : null,
        },
        RECORD_TABS,
      );
      if (hash !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + hash);
      setState(next);
    },
    [setState],
  );
  return [state, update];
}
