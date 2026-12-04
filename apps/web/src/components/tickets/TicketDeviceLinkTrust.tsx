import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '../../lib/permissions';
import { formatTimeAgo } from '@/lib/formatTime';
import type { TicketDetail } from './ticketConfig';

interface Props {
  ticket: Pick<TicketDetail, 'deviceId' | 'deviceLinkSource' | 'deviceLinkConfirmedBy' | 'deviceLinkConfirmedAt' | 'deviceLinkConfirmedByName'>;
  /** Merged tombstone: no confirming. */
  readOnly: boolean;
  onConfirm: (deviceId: string) => void;
}

/**
 * How the ticket's device was chosen. A technician's pick, a confirmation or
 * the alert's own device reads as settled; anything else (AI, an integration,
 * a legacy row with no source) says so and offers Confirm device.
 */
export default function TicketDeviceLinkTrust({ ticket, readOnly, onConfirm }: Props) {
  const { t } = useTranslation('tickets');
  const { can } = usePermissions();
  const { deviceId, deviceLinkSource: source } = ticket;
  if (!deviceId) return null;

  const confirmed = source === 'technician' || !!ticket.deviceLinkConfirmedBy;
  const canConfirm = !readOnly && can('tickets', 'write');
  const ago = ticket.deviceLinkConfirmedAt ? formatTimeAgo(ticket.deviceLinkConfirmedAt) : null;
  const name = ticket.deviceLinkConfirmedByName;

  let line: string;
  if (confirmed) {
    line = name && ago ? t('ticketFocus.endpoint.link.confirmedBy', { name, ago })
      : name ? t('ticketFocus.endpoint.link.confirmedBy', { name, ago: '' }).trim()
      : t('ticketFocus.endpoint.link.confirmedBySomeone', { ago: ago ?? '' }).trim();
  } else if (source === 'alert') {
    line = t('ticketFocus.endpoint.link.fromAlert');
  } else if (source === 'ai') {
    line = t('ticketFocus.endpoint.link.unconfirmedAi');
  } else if (source === 'api') {
    line = t('ticketFocus.endpoint.link.unconfirmedApi');
  } else {
    line = t('ticketFocus.endpoint.link.unconfirmedOther');
  }

  const showButton = !confirmed && source !== 'alert' && canConfirm;

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" data-testid="ticket-device-link-trust">
      <span>{line}</span>
      {showButton && (
        <button
          type="button"
          onClick={() => onConfirm(deviceId)}
          className="rounded-md border px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted"
          data-testid="ticket-device-link-confirm"
        >
          {t('ticketFocus.endpoint.link.confirm')}
        </button>
      )}
    </div>
  );
}
