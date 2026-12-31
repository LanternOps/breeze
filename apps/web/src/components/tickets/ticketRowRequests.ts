// What a ticket's row menu sends, the same from the Tickets list and from a device's Tickets tab.
import type { TFunction } from 'i18next';
import { navigateTo } from '@/lib/navigation';
import type { RecordFetch } from '@/hooks/useRecordOrg';
import { loginPathWithNext } from '../../lib/authScope';
import { watchOutcome } from '../../lib/billingWrite';
import { ActionError, runAction } from '../../lib/runAction';
import { requireApiAnswer } from '../../lib/unknownOutcome';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { ticketDisplayNumber, type TicketStatus, type TicketSummary } from './ticketConfig';

const onUnauthorized = () => void navigateTo(loginPathWithNext(), { replace: true });

type Assigned = Partial<Pick<TicketSummary, 'assignedTo' | 'assigneeName' | 'status' | 'statusName' | 'statusColor'>>;

/** Assigns the ticket to the signed-in person (tickets:write). What that changed in its row, or null when it was refused; the person was told. */
export async function assignTicketToMe(
  ticket: TicketSummary,
  t: TFunction<'tickets'>,
  { send = fetchWithAuth, nameRefusal = (message) => message }: { send?: RecordFetch; nameRefusal?: (message: string) => string } = {},
): Promise<Assigned | null> {
  const me = useAuthStore.getState().user;
  const userId = me?.id;
  if (!userId) {
    showToast({ type: 'error', message: t('tickets:ticketsPage.assignFailed') });
    return null;
  }
  const assigned = t('tickets:ticketsPage.assignedToYou', { number: ticketDisplayNumber(ticket) });
  let status: TicketStatus | undefined;
  try {
    const answer = await runAction<{ data?: { status?: TicketStatus } }>({
      toastText: (message) => (message === assigned ? message : nameRefusal(message)),
      request: () => send(`/tickets/${ticket.id}/assign`, { method: 'POST', body: JSON.stringify({ assigneeId: userId }) }),
      errorFallback: t('tickets:ticketsPage.assignFailed'),
      successMessage: assigned, // names the ticket itself
      onUnauthorized,
    });
    status = answer?.data?.status;
  } catch (err) {
    // ActionError is already toasted by runAction; surface anything else too.
    if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('tickets:ticketsPage.assignFailed') });
    return null;
  }
  return {
    assignedTo: userId,
    assigneeName: me.name ?? me.email ?? null,
    // The server opens a new ticket with it. The answer has no own name of the status, so the usual one stands.
    ...(status && status !== ticket.status ? { status, statusName: null, statusColor: null } : {}),
  };
}

/** Deletes one ticket (tickets:manage), after the question. `notConfirmed`: refused, or the answer was lost, and the person was told. */
export async function deleteTicket(
  ticket: TicketSummary,
  t: TFunction<'tickets'>,
  send: RecordFetch = fetchWithAuth,
): Promise<'deleted' | 'notConfirmed' | 'signedOut'> {
  const outcome = watchOutcome();
  try {
    await runAction({
      request: () => send(`/tickets/${ticket.id}`, { method: 'DELETE' }),
      errorFallback: t('tickets:ticketWorkbench.delete.failed'),
      parseSuccess: requireApiAnswer,
      suppressErrorToast: outcome.suppressErrorToast,
      successMessage: t('tickets:ticketWorkbench.delete.deleted'),
      onUnauthorized,
    });
    return 'deleted';
  } catch (err) {
    if (err instanceof ActionError && err.status === 401) return 'signedOut';
    if (!outcome.saidNotKnown(t('tickets:ticketWorkbench.delete.notKnown')) && !(err instanceof ActionError)) {
      showToast({ type: 'error', message: t('tickets:ticketWorkbench.delete.failed') });
    }
    return 'notConfirmed';
  }
}
