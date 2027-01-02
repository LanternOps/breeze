import '@/lib/i18n';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import AlertActionDialogs from '../alerts/AlertActionDialogs';
import { useAlertActions } from '../alerts/useAlertActions';
import { SlaTimers } from './SlaTimers';
import TicketChecklistCard from './TicketChecklistCard';
import TicketAlertRow from './TicketAlertRow';
import TicketEndpointPanel from './TicketEndpointPanel';
import TicketRequesterBlock from './TicketRequesterBlock';
import TicketDetailsSections from './TicketDetailsSections';
import type { TicketDetail } from './ticketConfig';
import type { TicketType } from './ticketType';
import type { MergedIntoState } from './useMergedTicketRefs';
import type { TicketEndpoint } from './useTicketEndpoint';

interface Props {
  ticket: TicketDetail;
  merged: boolean;
  canEdit: boolean;
  /** tickets:write, also on a merged ticket: without it a value is text, with it a merged ticket's field is only off. */
  canWrite: boolean;
  /** organizations:write: confirming the requester's contact, verifying the caller. */
  canWriteOrg: boolean;
  mergedInto: MergedIntoState;
  categories: Array<{ id: string; name: string }>;
  onReadCategoriesAgain?: () => unknown;
  currencyCode?: string;
  callerRevision: number;
  /** Deep-link for caller verification, only where the page does not own the hash. */
  verificationHash?: string;
  onCallerChanged: () => void;
  onFieldSave: (patch: Record<string, unknown>) => void | Promise<void>;
  onTypeChange: (ticketType: TicketType) => void;
  onCategoryChange: (categoryId: string | null) => void;
  onChecklistCounts: (counts: { done: number; total: number; known: boolean }) => void;
  canSavePartnerWideChecklist: boolean;
  /** The host's read of the device, shared with the narrow endpoint line. */
  endpoint?: TicketEndpoint;
  /** Technician confirms the ticket's device link. */
  onConfirmDevice: (deviceId: string) => void;
  /** The requester contact was confirmed: reload the ticket. */
  onContactConfirmed: () => void;
  /**
   * An alert was acted on. The host paints the links it is given and reads the
   * ticket again; without links only the read is wanted.
   */
  onAlertLinksChange: (alertLinks?: TicketDetail['alertLinks']) => void;
}

/**
 * The situation beside the conversation, in the order a tech asks about it:
 * who asked, the machine's live state, how close to breach, what is alerting,
 * the work still to do, then the record (Details) one click away.
 */
export default function TicketSituationColumn({
  ticket, merged, canEdit, canWrite, canWriteOrg, mergedInto, categories, onReadCategoriesAgain, currencyCode, callerRevision, verificationHash, onCallerChanged,
  onFieldSave, onTypeChange, onCategoryChange, onChecklistCounts, canSavePartnerWideChecklist, endpoint,
  onConfirmDevice, onContactConfirmed, onAlertLinksChange,
}: Props) {
  const { t } = useTranslation('tickets');
  // One alert can stand in both lists, so both take their actions from here.
  // A change is painted where the alert is shown and then read from the server.
  const ticketDone = useRef(false);
  const alertActions = useAlertActions({
    patchAlert: (id, patch) => {
      if (typeof patch.status !== 'string') return;
      const status = patch.status;
      endpoint?.patchAlert?.(id, status);
      // The ticket shows its linked alerts only: any other leaves it as it was.
      ticketDone.current = true;
      if (!ticket.alertLinks.some((l) => l.alertId === id)) return;
      onAlertLinksChange(ticket.alertLinks.map((l) => (l.alertId === id ? { ...l, alertStatus: status } : l)));
    },
    refresh: () => {
      void endpoint?.refreshAlerts?.();
      if (!ticketDone.current) onAlertLinksChange();
      ticketDone.current = false;
    },
  });

  return (
    <div className="space-y-4 p-4 text-sm">
      <TicketRequesterBlock
        ticket={ticket}
        merged={merged}
        canEdit={canEdit}
        canWriteOrg={canWriteOrg}
        callerRevision={callerRevision}
        verificationHash={verificationHash}
        onCallerChanged={onCallerChanged}
        onSave={onFieldSave}
        onContactConfirmed={onContactConfirmed}
      />

      <div className="border-t pt-3">
        <h3 className="mb-1 text-xs text-muted-foreground">{t('common:labels.device')}</h3>
        <TicketEndpointPanel
          deviceId={ticket.deviceId}
          deviceHostname={ticket.deviceHostname}
          orgId={ticket.orgId}
          hasAssignee={!!ticket.assignedTo}
          readOnly={!canEdit}
          onLinkDevice={(deviceId) => onFieldSave({ deviceId })}
          onUnlinkDevice={() => onFieldSave({ deviceId: null })}
          linkTrust={ticket}
          onConfirmDevice={onConfirmDevice}
          endpoint={endpoint}
          alertActions={alertActions}
        />
      </div>

      {/* Per-target SLA timers; renders nothing (no gap) when the ticket has no SLA targets. */}
      <div className="border-t pt-3 empty:hidden">
        <SlaTimers ticket={ticket} />
      </div>

      {/* #10073: time, budget and part writes on a tombstone all answer 409
          TICKET_MERGED, so the cards below go read-only and this says why,
          pointing at the ticket that took the work. */}
      {merged && ticket.mergedIntoTicketId && (
        <div className="rounded-md border border-primary/30 bg-primary/10 px-2 py-1.5 text-xs" role="note" data-testid="ticket-rail-merged-readonly">
          <p>{t('ticketWorkbench.mergedBanner.railReadOnly')}</p>
          {mergedInto?.state !== 'missing' && (
            <a href={`/tickets/${ticket.mergedIntoTicketId}`} className="mt-0.5 inline-block font-medium text-primary-ink hover:underline" data-testid="ticket-rail-merged-link">
              {t('ticketWorkbench.mergedBanner.open', { number: mergedInto?.number ?? ticket.mergedIntoTicketId.slice(0, 8) })}
            </a>
          )}
        </div>
      )}

      <div className="border-t pt-3">
        <h3 className="text-xs text-muted-foreground">{t('ticketWorkbench.linkedAlerts')}</h3>
        {ticket.alertLinks.length === 0 ? (
          <p className="mt-0.5 text-xs text-muted-foreground">{t('common:labels.none')}</p>
        ) : (
          <ul className="mt-1 space-y-1.5">
            {ticket.alertLinks.map((l) => (
              <TicketAlertRow
                key={l.id}
                alert={{ id: l.alertId, title: l.alertTitle, severity: l.alertSeverity, status: l.alertStatus }}
                fallbackTitle={l.alertId}
                testId="ticket-alert"
                actions={alertActions}
              />
            ))}
          </ul>
        )}
      </div>

      {/* Work still to do: rendered only when the ticket has (or can take) a checklist. */}
      <div className="empty:hidden [&>*]:mt-0 [&>*]:border-t [&>*]:pt-3">
        <TicketChecklistCard ticketId={ticket.id} onCountsChange={onChecklistCounts} canSavePartnerWide={canSavePartnerWideChecklist} readOnly={!canEdit} />
      </div>

      <TicketDetailsSections
        ticket={ticket}
        merged={merged}
        canEdit={canEdit}
        canWrite={canWrite}
        categories={categories}
        onReadCategoriesAgain={onReadCategoriesAgain}
        currencyCode={currencyCode}
        onTypeChange={onTypeChange}
        onCategoryChange={onCategoryChange}
        onFieldSave={onFieldSave}
      />
      <AlertActionDialogs actions={alertActions} />
    </div>
  );
}
