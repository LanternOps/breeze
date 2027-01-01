import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { RowOrganization } from '../security/RowOrganization';
import { CHIP_TONE } from '../shared/chipTones';
import HashLink from '../shared/HashLink';
import type { ListColumn } from '../shared/list';
import { MissingValue } from '../shared/states';
import { eventTypeLabel, peripheralTypeLabel, type PeripheralEvent } from './peripheralEvents';
import { policyHash } from './peripheralView';

const EVENT_TONE: Record<string, string> = {
  connected: CHIP_TONE.success,
  disconnected: CHIP_TONE.neutral,
  blocked: CHIP_TONE.danger,
  mounted_read_only: CHIP_TONE.warning,
  policy_override: CHIP_TONE.info,
};

export const EVENT_COLUMNS = ['occurredAt', 'eventType', 'peripheralType', 'vendor', 'product', 'serialNumber', 'organization', 'device', 'policy'];

const reported = (value: string | undefined, className = 'text-muted-foreground') =>
  (value ? <span className={className}>{value}</span> : <MissingValue reason="notReported" />);

/** `device` draws the device of an event, with its state and its menu. */
export function peripheralEventColumns(t: TFunction<'peripherals'>, device: (event: PeripheralEvent) => ReactNode): ListColumn<PeripheralEvent>[] {
  const columns: ListColumn<PeripheralEvent>[] = [
    {
      id: 'occurredAt', label: t('peripherals:peripheralActivityLog.columns.occurredAt'), locked: true, card: 'title',
      cell: (event) => <span className="whitespace-nowrap text-muted-foreground">{formatDateTime(event.occurredAt)}</span>,
    },
    {
      id: 'eventType', label: t('peripherals:peripheralActivityLog.eventFilterLabel'),
      cell: (event) => (
        <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium ${EVENT_TONE[event.eventType] ?? CHIP_TONE.neutral}`}>
          {eventTypeLabel(t, event.eventType)}
        </span>
      ),
    },
    {
      id: 'peripheralType', label: t('peripherals:peripheralActivityLog.peripheralType'),
      cell: (event) => <span className="text-muted-foreground">{peripheralTypeLabel(t, event.peripheralType)}</span>,
    },
    { id: 'vendor', label: t('peripherals:peripheralActivityLog.vendor'), cell: (event) => reported(event.vendor) },
    { id: 'product', label: t('peripherals:peripheralActivityLog.columns.product'), cell: (event) => reported(event.product, 'md:block md:min-w-28 text-muted-foreground') },
    {
      id: 'serialNumber', label: t('peripherals:peripheralActivityLog.columns.serialNumber'),
      cell: (event) => reported(event.serialNumber, 'break-all font-mono text-xs text-muted-foreground md:block md:min-w-40'),
    },
    {
      id: 'organization', label: t('common:labels.organization'), available: ({ scope }) => scope === 'all',
      cell: (event) => <RowOrganization orgId={event.orgId} />,
    },
    { id: 'device', label: t('peripherals:peripheralActivityLog.columns.device'), cell: device },
    {
      id: 'policy', label: t('peripherals:peripheralActivityLog.columns.policy'),
      // Without its name the policy is not this person's to read: a link to it would fail.
      cell: (event) => {
        if (!event.policyId) return <MissingValue reason="none" />;
        if (!event.policyName) return <span className="font-mono text-xs text-muted-foreground">{`${event.policyId.slice(0, 8)}...`}</span>;
        return (
          <HashLink hash={policyHash(event.policyId)} className="break-words text-primary-ink hover:underline" data-testid="peripheral-activity-policy-name">
            {event.policyName}
          </HashLink>
        );
      },
    },
  ];
  // The server sends one page, newest first, and takes no other order.
  const sortDisabledReason = t('peripherals:peripheralActivityLog.sortNotHere');
  return columns.map((column) => ({ ...column, sortDisabledReason }));
}
