import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { rowsIn } from '../security/readListBody';
import type { ListLoadError, ListSource } from '../shared/list/types';
import { readBody } from '../shared/states';
import { loadErrorFromThrown } from '../shared/states/loadError';
import type { Finding } from './findingColumns';

/** The most characters the route searches by. */
export const SEARCH_MAX = 200;

interface Answer { query: string; rows: Finding[] }

/** Reads `GET /sensitive-data/report` for the shared list. `filters` are the page's own, as the route names them. */
export function useFindingsSource(filters: string): {
  source: ListSource<Finding, string>;
  /** The last answer, or null when the page asked for since could not be read. */
  answer: Answer | null;
  /** The list shows a failure in place of its rows. */
  failed: boolean;
  /** The server refused the read, also one that was to refresh rows on screen. */
  forbidden: boolean;
} {
  const { t } = useTranslation('security');
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [failed, setFailed] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const shown = useRef<string | null>(null);
  const take = (next: Answer | null) => {
    shown.current = next?.query ?? null;
    setAnswer(next);
    setFailed(next === null);
  };

  const source: ListSource<Finding, string> = {
    kind: 'server',
    toServerQuery: ({ page, pageSize, search }) => {
      const query = new URLSearchParams([['page', String(page)], ['limit', String(pageSize)], ...new URLSearchParams(filters)]);
      if (search.trim()) query.set('search', search.trim());
      return query.toString();
    },
    async load(query, signal) {
      try {
        const body = await readBody<{ data?: Finding[]; pagination?: { total?: number } }>(
          await fetchWithAuth(`/sensitive-data/report?${query}`, { signal }),
        );
        const rows = rowsIn(body.data);
        signal.throwIfAborted();
        take({ query, rows });
        return { rows, total: body.pagination?.total ?? null };
      } catch (err) {
        if (signal.aborted) throw err;
        const error = loadErrorFromThrown(err);
        if (error?.kind === 'forbidden') setForbidden(true);
        // Rows that could not be refreshed stay on screen, under the list's own notice.
        if (error && shown.current !== query) take(null);
        if (!error) throw err;
        const message = error.message ?? t('sensitiveDataFindingsTab.errors.fetchFindings');
        if (error.kind === 'forbidden' || error.kind === 'timeout') throw { kind: error.kind, message } satisfies ListLoadError;
        throw { kind: error.retryable ? 'network' : 'invalid', message } satisfies ListLoadError;
      }
    },
  };
  return { source, answer, failed, forbidden };
}
