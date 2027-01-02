import type { useTranslation } from 'react-i18next';
import type { TicketConfig } from '../../lib/ticketConfigApi';
import { statusConfig, type TicketStatus } from './ticketConfig';

type TFunction = ReturnType<typeof useTranslation>['t'];

const translated = (t: TFunction, status: TicketStatus): string => t(/* i18n-dynamic */ `tickets:ticketsPage.status.${status}`);

/**
 * The name of a ticket's status as a person reads it. Every partner starts with six
 * statuses that the product names in English (`seedSystemTicketStatuses` in the API, the same
 * words as the labels of `statusConfig`): a stored name that is still that word is shown
 * in the reader's language. A name that the partner gave stays as it is. Without a stored
 * name the partner's own status of this kind names it, where `config` is known.
 *
 * Not for the page where the names are edited: it shows what is stored.
 */
export function ticketStatusName(
  t: TFunction,
  status: TicketStatus,
  storedName: string | null | undefined,
  config?: TicketConfig | null,
): string {
  const name = storedName || config?.statuses.find((s) => s.coreStatus === status && s.isSystem)?.name;
  return !name || name === statusConfig[status]?.label ? translated(t, status) : name;
}

/** The same where only the name is known, and not which status has it. */
export function ticketStatusNameAlone(t: TFunction, storedName: string): string {
  const status = (Object.keys(statusConfig) as TicketStatus[]).find((s) => statusConfig[s].label === storedName || s === storedName);
  return status ? translated(t, status) : storedName;
}
