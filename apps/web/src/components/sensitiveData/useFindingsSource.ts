import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { wasReplaced } from '../../hooks/requestLimit';
import { fetchWithAuth } from '../../stores/auth';
import { rowsIn } from '../security/readListBody';
import type { ListLoadError, ListSource } from '../shared/list/types';
import { readBody } from '../shared/states';
import { loadErrorFromThrown } from '../shared/states/loadError';
import type { Finding } from './findingColumns';

/** The most characters the route searches by. */
export const SEARCH_MAX = 200;

interface Answer { query: string; rows: Finding[] }

/** What a query asks for, without its page. */
const setOf = (query: string): string => {
  const params = new URLSearchParams(query);
  params.delete('page');
  params.delete('limit');
  return params.toString();
};

/** Reads `GET /sensitive-data/report` for the shared list. `filters` are the page's own, as the route names them. */
export function useFindingsSource(filters: string, search: string): {
  source: ListSource<Finding, string>;
  /** The last answer, or null when the page asked for since could not be read. */
  answer: Answer | null;
  /** The last answer is of these filters and this search: while the next one is on its way, it says nothing of them. */
  current: boolean;
  /** The list shows a failure in place of its rows. */
  failed: boolean;
  /** Findings of these filters and this search were read before, so the list keeps its own pages beside a failure. */
  readBefore: boolean;
  /** The server refused the read, also one that was to refresh rows on screen. */
  forbidden: boolean;
} {
  const { t } = useTranslation('security');
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [failed, setFailed] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [readSet, setReadSet] = useState<string | null>(null);
  const shown = useRef<string | null>(null);
  const take = (next: Answer | null) => {
    shown.current = next?.query ?? null;
    setAnswer(next);
    setFailed(next === null);
  };

  const asked = (words: string): string => {
    const query = new URLSearchParams(filters);
    if (words.trim()) query.set('search', words.trim());
    return query.toString();
  };
  const source: ListSource<Finding, string> = {
    kind: 'server',
    toServerQuery: ({ page, pageSize, search: words }) =>
      new URLSearchParams([['page', String(page)], ['limit', String(pageSize)], ...new URLSearchParams(asked(words))]).toString(),
    async load(query, signal) {
      // Another page than the one shown: if it fails, the failure takes the place of the rows.
      if (shown.current !== query) shown.current = null;
      try {
        const body = await readBody<{ data?: Finding[]; pagination?: { total?: number } }>(
          await fetchWithAuth(`/sensitive-data/report?${query}`, { signal }),
        );
        const rows = rowsIn(body.data);
        signal.throwIfAborted();
        const total = body.pagination?.total ?? null;
        take({ query, rows });
        setReadSet((total ?? rows.length) > 0 ? setOf(query) : null);
        return { rows, total };
      } catch (err) {
        if (wasReplaced(signal)) throw err;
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
  return { source, answer, current: answer !== null && setOf(answer.query) === asked(search), failed, readBefore: readSet === asked(search), forbidden };
}
