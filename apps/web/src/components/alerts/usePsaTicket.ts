import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '../../lib/permissions';
import { handleActionError, runAction } from '../../lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

/** What POST /alerts/:id/psa-ticket answers. It requests a ticket only with `admitted`; otherwise the alert had a request before. */
type PsaTicketAnswer = { result?: string; data?: { createState?: string; externalTicketNumber?: string | null } };
/** The earlier request is on its way, or has its ticket. In every other state nothing more happens by itself. */
const GOES_ON = ['never_attempted', 'create_in_flight', 'create_outcome_unknown', 'created'];

/** Tickets are kept in the PSA, and the route takes the alert: POST /alerts/:id/psa-ticket refuses one that is not open. */
export const offersPsaTicket = (ticketMode: string | null | undefined, status: string): boolean =>
  ticketMode === 'external' && (status === 'active' || status === 'acknowledged');

/** "Create PSA ticket" of an alert, the same one wherever the alert is shown. */
export function usePsaTicket(ticketMode: string | null | undefined) {
  const { t } = useTranslation(['alerts', 'common']);
  const mayCreate = usePermissions().can('tickets', 'write') && ticketMode === 'external';
  const sent = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());

  const create = useCallback(async (alertId: string): Promise<void> => {
    if (!mayCreate || sent.current.has(alertId)) return;
    sent.current.add(alertId);
    setPendingIds(new Set(sent.current));
    try {
      const { result, data } = await runAction<PsaTicketAnswer>({
        request: () => fetchWithAuth(`/alerts/${alertId}/psa-ticket`, { method: 'POST' }),
        errorFallback: t('alertDetailPage.failedToCreatePsaTicket'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      if (result === 'admitted') {
        showToast({ type: 'success', message: t('alertDetailPage.psaTicketRequested') });
        return;
      }
      const state = data?.createState;
      showToast({
        type: state && GOES_ON.includes(state) ? 'info' : 'warning',
        message: state === 'created' && data?.externalTicketNumber
          ? t('alertDetailPage.psaTicketExists', { number: data.externalTicketNumber })
          : t('alertDetailPage.psaTicketNotRequested', {
            state: state
              ? t(/* i18n-dynamic */ `common:longTail.psa.PsaAlertTicketingActivity.states.${state}`, { defaultValue: state })
              : t('common:states.unknown'),
          }),
      });
    } catch (err) {
      handleActionError(err, t('alertDetailPage.failedToCreatePsaTicket'));
    } finally {
      sent.current.delete(alertId);
      setPendingIds(new Set(sent.current));
    }
  }, [mayCreate, t]);

  return { mayCreate, pendingIds, create };
}
