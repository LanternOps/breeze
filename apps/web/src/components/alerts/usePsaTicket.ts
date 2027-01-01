import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '../../lib/permissions';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import { fetchWithAuth } from '../../stores/auth';

/** Tickets are kept in the PSA, and the route takes the alert: POST /alerts/:id/psa-ticket refuses one that is not open. */
export const offersPsaTicket = (ticketMode: string | null | undefined, status: string): boolean =>
  ticketMode === 'external' && (status === 'active' || status === 'acknowledged');

/** "Create PSA ticket" of an alert, the same one wherever the alert is shown. */
export function usePsaTicket(ticketMode: string | null | undefined) {
  const { t } = useTranslation('alerts');
  const mayCreate = usePermissions().can('tickets', 'write') && ticketMode === 'external';
  const sent = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());

  /** True when the alert may have a PSA ticket now, so its tickets are read again. */
  const create = useCallback(async (alertId: string): Promise<boolean> => {
    if (!mayCreate || sent.current.has(alertId)) return false;
    sent.current.add(alertId);
    setPendingIds(new Set(sent.current));
    try {
      await runAction({
        request: () => fetchWithAuth(`/alerts/${alertId}/psa-ticket`, { method: 'POST' }),
        errorFallback: t('alertDetailPage.failedToCreatePsaTicket'),
        successMessage: t('alertDetailPage.psaTicketRequested'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      return true;
    } catch (err) {
      handleActionError(err, t('alertDetailPage.failedToCreatePsaTicket'));
      // A 409 can follow a request that was taken: the binding changed meanwhile.
      return err instanceof ActionError && err.status === 409;
    } finally {
      sent.current.delete(alertId);
      setPendingIds(new Set(sent.current));
    }
  }, [mayCreate, t]);

  return { mayCreate, pendingIds, create };
}
