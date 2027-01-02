// The row menu of a ticket, the same in every list: what the person may do with
// it, and the records it names. Each entry asks for the permission of its route.
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useIsOrganizationScope } from '../../lib/partnerOnlyFeatures';
import { usePermissions } from '../../lib/permissions';
import { useAuthStore } from '../../stores/auth';
import type { ActionMenuItem } from '../shared/ActionMenu';
import { entityHref } from '../shared/EntityLink';
import type { TicketSummary } from './ticketConfig';
import { hashFor, type TicketLinkAction } from './ticketsPageHash';

export interface TicketRowActionHost {
  /** The start of each entry's test id. */
  testIdPrefix: string;
  /** Opens the ticket in place, where the list stands on the page that shows it. Without it the entries are links to the ticket's page. */
  openHere?: (ticket: TicketSummary, action?: TicketLinkAction) => void;
  onAssignToMe: (ticket: TicketSummary) => void;
  /** Asks first: the entry itself deletes nothing. */
  onAskDelete: (ticket: TicketSummary) => void;
  /** A delete that is on its way is not offered again. */
  deletingIds?: ReadonlySet<string>;
  /** The record that the list stands on: a row does not link to it. */
  on?: 'org' | 'device';
}

export function useTicketRowActions(): (ticket: TicketSummary, host: TicketRowActionHost) => ActionMenuItem[] {
  const { t } = useTranslation('tickets');
  const { can } = usePermissions();
  const orgScope = useIsOrganizationScope();
  const myId = useAuthStore((s) => s.user?.id);
  return (ticket, { testIdPrefix, openHere, onAssignToMe, onAskDelete, deletingIds, on }) => {
    // A merged ticket is read-only.
    const merged = Boolean(ticket.mergedIntoTicketId);
    const mayChange = can('tickets', 'write') && !merged;
    const closed = ticket.status === 'resolved' || ticket.status === 'closed';
    const entry = (id: string) => ({ id, testId: `${testIdPrefix}-${id}-${ticket.id}` });
    const toTicket = (action?: TicketLinkAction): Pick<ActionMenuItem, 'href' | 'onSelect'> => (openHere
      ? { onSelect: () => openHere(ticket, action) }
      : { href: entityHref('ticket', ticket.id, hashFor({ selection: null, action })) });
    return [
      { ...entry('open'), label: t('ticketQueueList.menu.open'), ...toTicket() },
      ...(mayChange ? [{ ...entry('reply'), label: t('ticketQueueList.menu.reply'), ...toTicket('reply') }] : []),
      ...(mayChange && ticket.assignedTo !== myId
        ? [{ ...entry('assign'), label: t('ticketQueueList.menu.assignToMe'), onSelect: () => onAssignToMe(ticket) }] : []),
      ...(mayChange && !closed ? [{ ...entry('resolve'), label: t('ticketQueueList.menu.resolve'), ...toTicket('resolve') }] : []),
      // The organization record takes no sign-in of one organization.
      ...(on !== 'org' && !orgScope && can('organizations', 'read') && ticket.orgName
        ? [{ ...entry('org'), label: t('ticketQueueList.menu.openOrg', { name: ticket.orgName }), href: entityHref('org', ticket.orgId), separatorBefore: true }] : []),
      ...(on !== 'device' && can('devices', 'read') && ticket.deviceId && ticket.deviceHostname
        ? [{ ...entry('device'), label: t('ticketQueueList.menu.openDevice', { name: ticket.deviceHostname }), href: entityHref('device', ticket.deviceId) }] : []),
      ...(can('tickets', 'manage') && !merged && !deletingIds?.has(ticket.id)
        ? [{ ...entry('delete'), label: t('ticketQueueList.menu.delete'), tone: 'destructive' as const, separatorBefore: true, onSelect: () => onAskDelete(ticket) }] : []),
    ];
  };
}
