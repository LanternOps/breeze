import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrgStore } from '../../stores/orgStore';
import { lastPage, ListPager } from '../shared/list/ListPager';
import { parsePagedAnswer, shownPage, usePagedRead, type PagedAnswer } from '../shared/list/usePagedRead';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import type { PsaConnection } from './PsaConnectionList';
import PsaTicketList, { type PsaTicket } from './PsaTicketList';

const PER_PAGE = 25;

/** `counts` holds every state that has tickets, whatever the status filter says. */
type TicketsAnswer = PagedAnswer<PsaTicket> & { counts?: Record<string, number> };

/** The alert tickets, read page by page; the status filter is the server's. */
export default function PsaTickets({ connections, refresh }: {
  connections: Pick<PsaConnection, 'id' | 'provider'>[];
  /** A new number reads the tickets again. */
  refresh: number;
}) {
  const { t } = useTranslation('common');
  const scope = useOrgStore(s => s.currentOrgId) ?? 'all';
  // The page and the status belong to the organization they were chosen in.
  const [chosen, setChosen] = useState({ scope, page: 1, state: 'all' });
  const { page, state } = chosen.scope === scope ? chosen : { page: 1, state: 'all' };

  const stateQuery = state === 'all' ? '' : `&createState=${encodeURIComponent(state)}`;
  const { answer, error, loading, reload } = usePagedRead<TicketsAnswer>(
    `/psa/tickets?page=${page}&limit=${PER_PAGE}&includeCounts=true${stateQuery}`,
    { scope, refresh, parse: parsePagedAnswer },
  );
  const total = answer?.pagination.total ?? 0;
  // The page lost its rows since it was counted: that is no empty list. It
  // counts as loading, also while the earlier page is read.
  const gone = answer !== null && answer.data.length === 0 && total > 0 && (page > 1 || loading);
  useEffect(() => {
    if (gone && !loading) setChosen({ scope, page: Math.min(page - 1, lastPage(total, PER_PAGE)), state });
  }, [gone, loading, scope, page, total, state]);
  const states = answer?.counts && Object.keys(answer.counts);

  return (
    <StateRegion label={t('longTail.psa.PsaTicketList.title')}>
      {error ? (
        <ErrorState
          title={t('longTail.psa.PsaTicketList.loadFailed')}
          message={error.message}
          kind={error.kind === 'timeout' ? 'timeout' : 'error'}
          onRetry={error.retryable ? reload : undefined}
          testId="psa-tickets-error"
        />
      ) : (
        <PsaTicketList
          tickets={answer?.data ?? []}
          total={total}
          connections={connections}
          loading={answer === null || gone}
          busy={loading}
          states={states}
          stateFilter={state}
          onStateFilterChange={next => setChosen({ scope, page: 1, state: next })}
          // Beyond the first page it stays, also over few rows: it leads back to the last page.
          pager={(total > PER_PAGE || page > 1) && (
            <ListPager
              page={shownPage(page, PER_PAGE, total, loading)}
              pageSize={PER_PAGE}
              pageSizes={[PER_PAGE]}
              total={total}
              pageRowCount={answer?.data.length ?? 0}
              onPageChange={next => setChosen({ scope, page: next, state })}
              onPageSizeChange={() => {}}
              busy={loading}
              testId="psa-tickets-pager"
            />
          )}
        />
      )}
    </StateRegion>
  );
}
