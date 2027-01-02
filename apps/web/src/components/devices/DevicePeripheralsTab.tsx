import type { ReactNode } from 'react';
import { Usb, ShieldAlert, Activity, Shield } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import { useRecordOrgId } from '@/hooks/useRecordOrg';
import { fetchForOrg } from '@/lib/orgFetch';
import { useJwtClaims } from '@/lib/authScope';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { policyHash } from '../peripherals/peripheralView';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { MissingValue } from '../shared/states/MissingValue';
import { StateRegion } from '../shared/states/StateRegion';
import { readBody, useRead, type Read } from '../shared/states/useRead';
import { canOpenPolicy } from './effectiveConfigPrecedence';

type PeripheralEvent = {
  id: string;
  eventType: string;
  peripheralType: string;
  vendor?: string;
  product?: string;
  serialNumber?: string;
  policyId?: string;
  occurredAt: string;
};

type PeripheralPolicy = {
  id: string;
  name: string | null;
  source: string;
  deviceClass: string;
  action: string;
  targetType: string;
  isActive: boolean;
};

// `GET /peripherals/devices/:id/effective` row.
type EffectivePolicy = {
  id: string;
  name: string | null;
  source: string;
  deviceClass: string;
  action: string;
  targetType: string | null;
  priority: number;
};

type DevicePeripheralsTabProps = {
  deviceId: string;
  timezone?: string;
};

const eventTypeBadge: Record<string, string> = {
  connected: 'bg-success/15 text-success border-success/30',
  disconnected: 'bg-muted text-muted-foreground border-border',
  blocked: 'bg-destructive/15 text-destructive border-destructive/30',
  mounted_read_only: 'bg-warning/15 text-warning border-warning/30',
  policy_override: 'bg-blue-500/20 text-blue-700 border-blue-500/40',
};

const actionBadge: Record<string, string> = {
  allow: 'bg-success/15 text-success border-success/30',
  block: 'bg-destructive/15 text-destructive border-destructive/30',
  read_only: 'bg-warning/15 text-warning border-warning/30',
  alert: 'bg-warning/15 text-warning border-warning/30',
};

function formatDateTime(value?: string, timezone?: string) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : formatUserDateTime(d, timezone ? { timeZone: timezone } : undefined);
}

const LIST_SIZE = 50;

type EventsPage = { rows: PeripheralEvent[]; total: number };

/** The last 24 hours, which is what the route answers without a start; `total` counts all of them. */
async function readEvents(deviceId: string, orgId?: string, eventType?: 'blocked' | 'connected'): Promise<EventsPage> {
  // A number alone needs no list.
  const query = eventType ? `limit=1&eventType=${eventType}` : `limit=${LIST_SIZE}`;
  const body = await readBody<{ data?: PeripheralEvent[]; pagination?: { total?: number } }>(
    await fetchForOrg(orgId, `/peripherals/activity?deviceId=${deviceId}&${query}`),
  );
  if (!Array.isArray(body.data)) throw new Error('Unexpected peripheral events response');
  return { rows: body.data, total: body.pagination?.total ?? body.data.length };
}

// The device's EFFECTIVE set (site/group/device targeting + partner-wide
// rows), resolved server-side — not every active policy of the org (#9621).
async function readPolicies(deviceId: string, orgId?: string): Promise<PeripheralPolicy[]> {
  const body = await readBody<{ data?: EffectivePolicy[] }>(
    await fetchForOrg(orgId, `/peripherals/devices/${deviceId}/effective`),
  );
  if (!Array.isArray(body.data)) throw new Error('Unexpected policies response');
  return body.data.map((p) => ({
    id: p.id,
    name: p.name,
    source: p.source,
    deviceClass: p.deviceClass,
    action: p.action,
    targetType: p.targetType ?? p.source,
    isActive: true,
  }));
}

/** A number of a read: a dash while it is on its way, "Unknown" when it failed. Never a zero nobody counted. */
function Count<T>({ read, of }: { read: Read<T>; of: (data: T) => number }) {
  if (read.data) return <>{of(read.data)}</>;
  return read.error ? <MissingValue reason="unknown" /> : <>—</>;
}

/** The list of one read, its empty text, or why there is no list. */
function ReadList<T>({ read, label, errorTitle, emptyText, testId, children }: {
  read: Read<T[]>;
  label: string;
  errorTitle: string;
  emptyText: string;
  testId: string;
  children: (rows: T[]) => ReactNode;
}) {
  let content: ReactNode;
  if (read.data) {
    content = read.data.length === 0
      ? <div className="py-8 text-center text-sm text-muted-foreground">{emptyText}</div>
      : children(read.data);
  } else if (read.error) {
    content = (
      <div className="p-4">
        <LoadErrorState error={read.error} title={errorTitle} onRetry={read.reload} size="sm" testId={testId} />
      </div>
    );
  } else {
    content = (
      <div role="status" aria-label={label} data-state-loading="" className="flex items-center justify-center py-8">
        <div className="h-6 w-6 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }
  return <StateRegion label={label}>{content}</StateRegion>;
}

export default function DevicePeripheralsTab({ deviceId, timezone }: DevicePeripheralsTabProps) {
  const { t } = useTranslation('devices');
  // A person of the organization cannot open a policy that is for all organizations.
  const claims = useJwtClaims();
  const orgId = useRecordOrgId();
  const events = useRead(deviceId, (id) => readEvents(id, orgId));
  const blocked = useRead(deviceId, (id) => readEvents(id, orgId, 'blocked'));
  const connected = useRead(deviceId, (id) => readEvents(id, orgId, 'connected'));
  const policies = useRead(deviceId, (id) => readPolicies(id, orgId));
  const total = (page: EventsPage) => page.total;
  const listed: Read<PeripheralEvent[]> = {
    ...events,
    data: events.data?.rows ?? null,
    // The numbers beside the list are of the same events.
    reload: () => { events.reload(); blocked.reload(); connected.reload(); },
  };

  return (
    <div className="space-y-6">
      {/* Summary cards */}
      <div className="grid gap-4 sm:grid-cols-4">
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Activity className="h-4 w-4" />
            {t('devicePeripheralsTab.summary.events24h')}
          </div>
          <p data-testid="peripheral-events-24h" className="mt-2 text-2xl font-bold"><Count read={events} of={total} /></p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <ShieldAlert className="h-4 w-4" />
            {t('devicePeripheralsTab.summary.blocked24h')}
          </div>
          <p data-testid="peripheral-blocked-24h" className="mt-2 text-2xl font-bold"><Count read={blocked} of={total} /></p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Usb className="h-4 w-4" />
            {t('devicePeripheralsTab.summary.connected24h')}
          </div>
          <p data-testid="peripheral-connected-24h" className="mt-2 text-2xl font-bold"><Count read={connected} of={total} /></p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Shield className="h-4 w-4" />
            {t('devicePeripheralsTab.summary.activePolicies')}
          </div>
          <p className="mt-2 text-2xl font-bold"><Count read={policies} of={(rows) => rows.length} /></p>
        </div>
      </div>

      {/* Recent events */}
      <div className="rounded-lg border bg-card shadow-xs">
        <div className="border-b px-4 py-3">
          <h3 className="text-sm font-semibold">{t('devicePeripheralsTab.recentEvents')}</h3>
          {events.data && events.data.total > events.data.rows.length && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('devicePeripheralsTab.newestShown', { shown: events.data.rows.length, count: events.data.total })}
            </p>
          )}
        </div>
        <ReadList
          read={listed}
          label={t('devicePeripheralsTab.recentEvents')}
          errorTitle={t('devicePeripheralsTab.eventsLoadFailed')}
          emptyText={t('devicePeripheralsTab.emptyEvents')}
          testId="device-peripherals-events-error"
        >
          {(rows) => (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">{t('devicePeripheralsTab.table.occurredAt')}</th>
                  <th className="px-4 py-3">{t('devicePeripheralsTab.table.event')}</th>
                  <th className="px-4 py-3">{t('devicePeripheralsTab.table.type')}</th>
                  <th className="px-4 py-3">{t('devicePeripheralsTab.table.vendor')}</th>
                  <th className="px-4 py-3">{t('devicePeripheralsTab.table.product')}</th>
                  <th className="px-4 py-3">{t('devicePeripheralsTab.table.serial')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((event) => (
                  <tr key={event.id} className="text-sm">
                    <td className="px-4 py-3 text-xs text-muted-foreground whitespace-nowrap">
                      {formatDateTime(event.occurredAt, timezone)}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${eventTypeBadge[event.eventType] ?? 'bg-muted text-muted-foreground'}`}>
                        {t(/* i18n-dynamic */ `devicePeripheralsTab.eventTypes.${event.eventType}`, { defaultValue: event.eventType.replace('_', ' ') })}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">{event.peripheralType}</td>
                    <td className="px-4 py-3 text-muted-foreground">{event.vendor ?? '—'}</td>
                    <td className="px-4 py-3 text-muted-foreground">{event.product ?? '—'}</td>
                    <td className="px-4 py-3 font-mono text-xs text-muted-foreground">{event.serialNumber ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
        </ReadList>
      </div>

      {/* Applied policies */}
      <div className="rounded-lg border bg-card shadow-xs">
        <div className="border-b px-4 py-3">
          <h3 className="text-sm font-semibold">{t('devicePeripheralsTab.activePolicies')}</h3>
        </div>
        <ReadList
          read={policies}
          label={t('devicePeripheralsTab.activePolicies')}
          errorTitle={t('devicePeripheralsTab.policiesLoadFailed')}
          emptyText={t('devicePeripheralsTab.emptyPolicies')}
          testId="device-peripherals-policies-error"
        >
          {(rows) => (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">{t('devicePeripheralsTab.table.name')}</th>
                  <th className="px-4 py-3">{t('devicePeripheralsTab.table.deviceClass')}</th>
                  <th className="px-4 py-3">{t('devicePeripheralsTab.table.action')}</th>
                  <th className="px-4 py-3">{t('devicePeripheralsTab.table.target')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((p) => (
                  <tr key={p.id} className="text-sm">
                    <td className="px-4 py-3 font-medium">
                      {!p.name ? <MissingValue reason="unknown" /> : canOpenPolicy(p.id, { [p.id]: p.source === 'organization' ? 'organization' : 'partner' }, claims) ? (
                        <a href={`/peripherals${policyHash(p.id)}`} onClick={(event) => claimSamePageHashClick(event)} className={ENTITY_LINK_CLASS}>{p.name}</a>
                      ) : p.name}
                    </td>
                    <td className="px-4 py-3">
                      <span className="inline-flex items-center rounded-full border bg-muted/50 px-2.5 py-1 text-xs font-medium">
                        {t(/* i18n-dynamic */ `peripherals:peripheralPoliciesList.classes.${p.deviceClass}`, { defaultValue: p.deviceClass.replace('_', ' ') })}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${actionBadge[p.action] ?? 'bg-muted text-muted-foreground'}`}>
                        {t(/* i18n-dynamic */ `devicePeripheralsTab.actions.${p.action}`, { defaultValue: p.action.replace('_', ' ') })}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">{t(/* i18n-dynamic */ `devicePeripheralsTab.targets.${p.targetType}`, { defaultValue: p.targetType })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
        </ReadList>
      </div>
    </div>
  );
}
