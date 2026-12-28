import { useCallback, useEffect, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import EarlierChats from '../endpointMessages/EarlierChats';
import SlaChip from './SlaChip';
import { statusConfig, priorityConfig, type TicketSummary } from './ticketConfig';
import { cn } from '@/lib/utils';

type DeviceTicketsProps = { deviceId: string; orgId?: string };

export default function DeviceTicketsTab(props: DeviceTicketsProps) {
  return (
    <>
      <TicketList {...props} />
      <EarlierChats {...props} />
    </>
  );
}

function TicketList({ deviceId, orgId }: DeviceTicketsProps) {
  const { t } = useTranslation('tickets');
  const [tickets, setTickets] = useState<TicketSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await fetchWithAuth(
        `/tickets?deviceId=${deviceId}&limit=50&sort=newest`,
        // Pin to the device's own org: the ambient switcher org would AND to
        // zero rows for a device in another org (#11644).
        orgId ? { orgIdOverride: orgId } : undefined,
      );
      if (res.ok) {
        const body = await res.json();
        setTickets((body.data ?? []) as TicketSummary[]);
        setTotal(body.pagination?.total ?? 0);
      } else {
        setError(true);
      }
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [deviceId, orgId]);

  useEffect(() => { void load(); }, [load]);

  if (loading) {
    return <p className="p-4 text-sm text-muted-foreground" data-testid="device-tickets-loading">{t('deviceTicketsTab.loading')}</p>;
  }
  if (error) {
    return (
      <div className="p-4 text-center" data-testid="device-tickets-error">
        <p className="text-sm text-muted-foreground">{t('deviceTicketsTab.loadFailed')}</p>
        <button type="button" onClick={() => void load()} className="mt-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted" data-testid="device-tickets-retry">{t('common:actions.retry')}</button>
      </div>
    );
  }
  if (tickets.length === 0) {
    return (
      <p className="p-4 text-sm text-muted-foreground" data-testid="device-tickets-empty">
        {t('deviceTicketsTab.empty')}
      </p>
    );
  }

  return (
    <>
    {total > tickets.length && (
      <p className="px-4 py-2.5 text-sm text-muted-foreground">
        {t('deviceTicketsTab.newestShown', { shown: tickets.length, count: total })}
      </p>
    )}
    <ul className="divide-y" data-testid="device-tickets-list">
      {tickets.map((ticket) => (
        <li key={ticket.id}>
          <a
            href={`/tickets/${ticket.id}`}
            className="flex items-center gap-2 px-4 py-2.5 text-sm hover:bg-muted/50"
            data-testid={`device-ticket-row-${ticket.id}`}
          >
            <span className="font-mono text-xs text-muted-foreground">{ticket.internalNumber}</span>
            <span className="truncate font-medium">{ticket.subject}</span>
            <span className={cn('ml-auto inline-flex items-center rounded-md border px-1.5 py-0.5 text-xs font-medium', statusConfig[ticket.status].color)}>
              {t(/* i18n-dynamic */ `deviceTicketsTab.status.${ticket.status}`)}
            </span>
            <span className={cn('inline-flex items-center rounded-md border px-1.5 py-0.5 text-xs font-medium', priorityConfig[ticket.priority].color)}>
              {t(/* i18n-dynamic */ `deviceTicketsTab.priority.${ticket.priority}`)}
            </span>
            <SlaChip ticket={ticket} />
          </a>
        </li>
      ))}
    </ul>
    </>
  );
}
