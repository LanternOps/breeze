import { useCallback, useEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchTicketConfig, type TicketConfig } from '@/lib/ticketConfigApi';
import { navigateTo } from '@/lib/navigation';
import { pageFromHash, pageToHash, useHashParam } from '@/lib/useHashParam';
import { fetchWithAuth } from '../../stores/auth';
import EarlierChats from '../endpointMessages/EarlierChats';
import { lastPage, ListPager } from '../shared/list/ListPager';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { readBody, useRead } from '../shared/states/useRead';
import TicketQueueList from './TicketQueueList';
import type { TicketSummary } from './ticketConfig';

type DeviceTicketsProps = { deviceId: string; orgId?: string };
type TicketsAnswer = { data?: TicketSummary[]; pagination?: { total?: number } };

const PAGE_SIZE = 50;
const NO_TICKETS: TicketSummary[] = [];
const openTicket = (ticket: TicketSummary) => void navigateTo(`/tickets/${ticket.id}`);

export default function DeviceTicketsTab(props: DeviceTicketsProps) {
  return (
    <>
      {/* Keyed: nothing read for another device, or for its former organization, stays. */}
      <TicketList key={`${props.orgId ?? ''}|${props.deviceId}`} {...props} />
      <EarlierChats {...props} />
    </>
  );
}

function TicketList({ deviceId, orgId }: DeviceTicketsProps) {
  const { t } = useTranslation('tickets');
  // In the address, beside the open tab, so a reload shows the same tickets.
  const [pageParam, setPageParam] = useHashParam('tickets.page');
  const page = pageFromHash(pageParam);
  const setPage = useCallback((next: number) => setPageParam(pageToHash(next)), [setPageParam]);
  const [config, setConfig] = useState<TicketConfig | null>(null);
  const read = useRead(`/tickets?deviceId=${deviceId}&sort=newest&limit=${PAGE_SIZE}&page=${page}`, async (url, signal) =>
    // Pin to the device's own org: the ambient switcher org would AND to
    // zero rows for a device in another org (#11644).
    readBody<TicketsAnswer>(await fetchWithAuth(url, orgId ? { signal, orgIdOverride: orgId } : { signal })));
  const tickets = read.data?.data ?? NO_TICKETS;

  // The pager stays while the next page is read, so its button keeps the focus.
  const lastTotal = useRef(0);
  if (read.data) lastTotal.current = read.data.pagination?.total ?? tickets.length;
  const total = lastTotal.current;
  const last = lastPage(total, PAGE_SIZE);

  // The list got shorter than the page shown.
  const pastTheEnd = read.data !== null && tickets.length === 0 && total > 0 && page > last;
  useEffect(() => { if (pastTheEnd) setPage(last); }, [pastTheEnd, last, setPage]);

  useEffect(() => {
    let current = true;
    void fetchTicketConfig().then((answer) => { if (current) setConfig(answer); });
    return () => { current = false; };
  }, []);

  return (
    <StateRegion label={t('ticketsPage.title')}>
      {read.error ? (
        <LoadErrorState error={read.error} title={t('deviceTicketsTab.loadFailed')} onRetry={read.reload} testId="device-tickets-error" />
      ) : !read.loading && total === 0 ? (
        <p className="p-4 text-sm text-muted-foreground" data-testid="device-tickets-empty">{t('deviceTicketsTab.empty')}</p>
      ) : (
        <div className="rounded-lg border" data-testid={read.data ? 'device-tickets-list' : 'device-tickets-loading'}>
          <TicketQueueList tickets={tickets} selectedId={null} onSelect={openTicket} loading={read.loading || pastTheEnd} config={config} hideOrg hideDevice linkSubject />
          {total > PAGE_SIZE && (
            <div className="border-t px-4 py-2">
              <ListPager
                page={page}
                pageSize={PAGE_SIZE}
                pageSizes={[PAGE_SIZE]}
                total={total}
                pageRowCount={tickets.length}
                onPageChange={setPage}
                onPageSizeChange={() => {}}
                busy={read.loading}
                testId="device-tickets-pager"
              />
            </div>
          )}
        </div>
      )}
    </StateRegion>
  );
}
