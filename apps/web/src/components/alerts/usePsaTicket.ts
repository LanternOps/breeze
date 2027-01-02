import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '../../lib/permissions';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { showToast } from '../shared/Toast';

/** What POST /alerts/:id/psa-ticket answers. It requests a ticket only with `admitted`; otherwise the alert had a request before. */
type PsaTicketAnswer = { result?: string; data?: { createState?: string; externalTicketNumber?: string | null } };
/** The earlier request is on its way, or has its ticket. Every other state needs a person. */
const GOES_ON = ['never_attempted', 'create_in_flight', 'create_outcome_unknown', 'created'];

/** Tickets are kept in the PSA, and the route takes the alert: POST /alerts/:id/psa-ticket refuses one that is not open. */
export const offersPsaTicket = (ticketMode: string | null | undefined, status: string): boolean =>
  ticketMode === 'external' && (status === 'active' || status === 'acknowledged');

/** "Create PSA ticket" of an alert, the same one wherever the alert is shown. */
export function usePsaTicket(ticketMode: string | null | undefined) {
  const { t } = useTranslation(['alerts', 'common']);
  const mayCreate = usePermissions().can('tickets', 'write') && ticketMode === 'external';
  // On a device's record the request goes to the organization of the device.
  const recordFetch = useRecordFetch();
  const sent = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());

  /** Says what came of it. True: the alert may have a ticket now that it did not show before, so read its tickets again. */
  const create = useCallback(async (alertId: string): Promise<boolean> => {
    if (!mayCreate || sent.current.has(alertId)) return false;
    sent.current.add(alertId);
    setPendingIds(new Set(sent.current));
    try {
      const { result, data } = await runAction<PsaTicketAnswer>({
        request: () => recordFetch(`/alerts/${alertId}/psa-ticket`, { method: 'POST' }),
        errorFallback: t('alertDetailPage.failedToCreatePsaTicket'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      if (result === 'admitted') {
        showToast({ type: 'success', message: t('alertDetailPage.psaTicketRequested') });
        return true;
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
      return true;
    } catch (err) {
      handleActionError(err, t('alertDetailPage.failedToCreatePsaTicket'));
      // A 409 can follow a request that was taken: the PSA connection changed while it was.
      return err instanceof ActionError && err.status === 409;
    } finally {
      sent.current.delete(alertId);
      setPendingIds(new Set(sent.current));
    }
  }, [mayCreate, recordFetch, t]);

  return { mayCreate, pendingIds, create };
}
