import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { CheckCircle2, XCircle } from 'lucide-react';
import type { ListPageSize } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { valueOfField } from '../patches/oneValueFilter';
import { FilterBar } from '../shared/filter/FilterBar';
import { DeviceCell, ObjectList, type ListColumn, type ListSource } from '../shared/list';
import { parsePagedAnswer, type PagedAnswer } from '../shared/list/usePagedRead';
import { MissingValue } from '../shared/states/MissingValue';
import { readBody } from '../shared/states';
import { formatTime } from './backupDashboardHelpers';
import { SLA_EVENTS_HASH_PREFIX, slaEventFilterFields, slaEventQuickFilters, slaEventSupports } from './slaEventFilter';
import type { SLAEvent } from './slaTypes';
import '../../lib/i18n';

const COLUMN_IDS = ['device', 'type', 'detected', 'resolved'];
const PAGE_SIZES: readonly ListPageSize[] = [25, 50, 100];

const KINDS = {
  rpo_breach: 'rpo', rpo: 'rpo', rto_breach: 'rto', rto: 'rto', missed_backup: 'missed', missed: 'missed',
} as const;
const KIND_CLASS = {
  rpo: 'bg-destructive/10 text-destructive-ink',
  rto: 'bg-warning/15 text-warning-ink',
  missed: 'bg-muted text-muted-foreground',
};

const kindOf = (event: SLAEvent) => KINDS[event.eventType] ?? 'missed';
// Only an RPO breach during the first backup can have its notification held.
const isSeeding = (event: SLAEvent) => kindOf(event) === 'rpo' && !!event.notificationHeld && !event.resolvedAt;

function columnsOf(t: TFunction): ListColumn<SLAEvent>[] {
  const kindText = (event: SLAEvent) => {
    if (isSeeding(event)) return t('sLADashboard.seeding');
    return { rpo: t('sLADashboard.rpoBreach'), rto: t('sLADashboard.rtoBreach'), missed: t('sLADashboard.missedBackup') }[kindOf(event)];
  };
  const deviceText = (event: SLAEvent) => event.deviceName ?? event.deviceId?.slice(0, 8) ?? null;
  return [
    {
      id: 'device', label: t('sLADashboard.device'), locked: true, card: 'title', exportValue: deviceText,
      cell: (event) => (event.deviceId
        ? <DeviceCell device={{ id: event.deviceId, name: deviceText(event)!, hostname: event.deviceHostname }} showOrg={false} />
        : event.deviceName ?? <MissingValue reason="notReported" />),
    },
    {
      id: 'type', label: t('sLADashboard.eventType'), exportValue: kindText,
      cell: (event) => (
        <>
          <span
            data-testid={isSeeding(event) ? 'sla-seeding' : `sla-event-${event.eventType}`}
            className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium', KIND_CLASS[kindOf(event)])}
          >
            {kindText(event)}
          </span>
          {isSeeding(event) && (
            <p data-testid="sla-notification-held" className="mt-1 text-xs text-muted-foreground">{t('sLADashboard.held')}</p>
          )}
        </>
      ),
    },
    {
      id: 'detected', label: t('sLADashboard.detected'),
      exportValue: (event) => Date.parse(event.detectedAt) || null, cell: (event) => formatTime(event.detectedAt),
    },
    {
      id: 'resolved', label: t('sLADashboard.resolved'),
      exportValue: (event) => (event.resolvedAt ? Date.parse(event.resolvedAt) || null : null),
      cell: (event) => (event.resolvedAt ? (
        <span className="inline-flex items-center gap-1">
          <CheckCircle2 className="h-3 w-3 text-success" aria-hidden="true" />
          {formatTime(event.resolvedAt)}
        </span>
      ) : (
        <span className="inline-flex items-center gap-1 text-destructive">
          <XCircle className="h-3 w-3" aria-hidden="true" /> {t('sLADashboard.active')}
        </span>
      )),
    },
  ];
}

// The route reads one page, newest first; it takes no order.
const SOURCE: ListSource<SLAEvent, string> = {
  kind: 'server',
  toServerQuery: ({ filter, page, pageSize }) => {
    const state = valueOfField(filter, 'state');
    return `limit=${pageSize}&offset=${(page - 1) * pageSize}${state ? `&state=${state}` : ''}`;
  },
  async load(query, signal) {
    const answer = parsePagedAnswer<PagedAnswer<SLAEvent> & { state?: string }>(
      await readBody<unknown>(await fetchWithAuth(`/backup/sla/events?${query}`, { signal })),
    );
    if (answer === null) throw new Error('The answer has no list of breach events');
    // An older server leaves the state out of account, gives and counts every event, and names no state.
    const state = new URLSearchParams(query).get('state');
    if (state && answer.state !== state) throw new Error('The server does not know the state of the events');
    return { rows: answer.data, total: answer.pagination.total };
  },
};

/** The breach events of the organization, a page at a time. `refreshToken`: a change reads the page on screen again. */
export default function SlaEventList({ refreshToken }: { refreshToken: number }) {
  const { t } = useTranslation('backup');
  const columns = useMemo(() => columnsOf(t), [t]);
  const supports = useMemo(() => slaEventSupports(t('common:longTail.psa.PsaConnectionList.filterNotHere')), [t]);
  const source = useMemo(() => ({ ...SOURCE, supports }), [supports]);
  const fields = useMemo(() => slaEventFilterFields(t), [t]);
  const quickFilters = useMemo(() => slaEventQuickFilters(t), [t]);
  return (
    <ObjectList<SLAEvent, string>
      listId="backup-sla-events"
      hashPrefix={SLA_EVENTS_HASH_PREFIX}
      label={t('sLADashboard.breachEvents')}
      object={t('sLADashboard.eventsObject')}
      columns={columns}
      defaultColumns={COLUMN_IDS}
      source={source}
      getRowId={(event) => event.id}
      rowSelection={false}
      pageSizes={PAGE_SIZES}
      refreshToken={refreshToken}
      toolbar={(list) => (
        <FilterBar
          state={list}
          fields={fields}
          quickFilters={quickFilters}
          supports={supports}
          advanced={false}
          search={false}
          testId="sla-events-filter"
        />
      )}
      states={{
        empty: (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <CheckCircle2 className="h-4 w-4 text-success" aria-hidden="true" />
            {t('sLADashboard.noBreachEventsRecorded')}
          </div>
        ),
      }}
      testId="sla-events"
    />
  );
}
