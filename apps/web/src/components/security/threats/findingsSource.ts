// Reads the combined threat list (`GET /security/findings`) for the shared list.
import type { FindingListAnswer, FindingRow } from '@breeze/shared';
import type { TFunction } from 'i18next';
import { fetchForOrg } from '@/lib/orgFetch';
import type { ListLoadError, ListSource } from '../../shared/list/types';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../../shared/states/loadError';
import { findingFilterSupports, findingRequest } from './findingFilters';

export interface FindingsSource {
  list: ListSource<FindingRow, string>;
  /** Every row read since the page opened: a ticked row of another page is still known. */
  rowOf(key: string): FindingRow | undefined;
}

export interface FindingsSourceOptions {
  t: TFunction;
  /** The organization of the list; absent for all that the switcher stands on. */
  orgId?: string;
  deviceId?: string;
  /** The whole answer of each read, for what is not a row: counts, sources, limits. */
  onAnswer(answer: FindingListAnswer): void;
}

/** How long a search the server takes, without the spaces around it. */
const SEARCH_LENGTH = { min: 2, max: 200 };

const isAbort = (err: unknown): boolean => typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';

/** One list with one memory: make a new one when `orgId` or `deviceId` changes, not on every render. */
export function createFindingsSource({ t, orgId, deviceId, onAnswer }: FindingsSourceOptions): FindingsSource {
  const known = new Map<string, FindingRow>();
  const fixed = { orgId, deviceId };

  /** The list's error for a failed read. Null (an ended session) stays null: the sign-in redirect handles it. */
  const listError = (error: LoadError | null): ListLoadError | null => {
    if (error === null) return null;
    const message = error.message ?? t('threatFilters:read.failed');
    if (error.kind === 'forbidden' || error.kind === 'timeout') return { kind: error.kind, message };
    return { kind: error.retryable ? 'network' : 'invalid', message };
  };
  const failed = (): ListLoadError => ({ kind: 'network', message: t('threatFilters:read.failed') });

  const list: ListSource<FindingRow, string> = {
    kind: 'server',
    supports: findingFilterSupports(t, fixed),
    toServerQuery: (state) => findingRequest(state, fixed).toString(),
    async load(query, signal) {
      const search = new URLSearchParams(query).get('search');
      if (search !== null && (search.length < SEARCH_LENGTH.min || search.length > SEARCH_LENGTH.max)) {
        throw { kind: 'invalid', message: t('threatFilters:read.search') } satisfies ListLoadError;
      }

      let res: Response;
      try {
        res = await fetchForOrg(orgId, `/security/findings?${query}`, { signal });
      } catch (err) {
        if (isAbort(err)) throw err;
        throw listError(loadErrorFromThrown(err));
      }
      // The list has no 404 of its own: this server does not have the route yet.
      if (res.status === 404) throw { kind: 'network', message: t('threatFilters:read.noRoute') } satisfies ListLoadError;

      let body: unknown;
      try {
        body = await res.json();
      } catch (err) {
        if (isAbort(err)) throw err;
        body = null;
      }
      signal.throwIfAborted();
      if (!res.ok) throw listError(loadErrorFromStatus(res.status, body));

      const answer = body as FindingListAnswer | null;
      // An answer without a list says nothing about threats: not "there are none".
      if (!Array.isArray(answer?.data)) throw failed();
      for (const row of answer.data) known.set(row.key, row);
      onAnswer(answer);
      return { rows: answer.data, total: answer.pagination?.total ?? null };
    },
  };

  return { list, rowOf: (key) => known.get(key) };
}
