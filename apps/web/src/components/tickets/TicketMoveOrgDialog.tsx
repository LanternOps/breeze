import { useCallback, useEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError } from '../../lib/runAction';
import { useTicketAction, useTicketMessageText } from './ticketActionContext';
import { watchOutcome } from '../../lib/billingWrite';
import { requireApiAnswer } from '../../lib/unknownOutcome';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { approvalFriendly } from '../../lib/ticketApproval';
import { Dialog } from '../shared/Dialog';
import type { TicketDetail } from './ticketConfig';
import type { MoveBlockedDetails, OrgOption } from './ticketWorkbenchTypes';

const TITLE_ID = 'ticket-move-org-title';
const LOSES_ID = 'ticket-move-org-loses';

interface Props {
  open: boolean;
  onClose: () => void;
  ticket: TicketDetail;
  orgs: OrgOption[];
  /** The organizations are being read: `orgs` is empty until then. */
  reading?: boolean;
  /** AI drafts that wait on the ticket; a move deletes them. 0 while they are read, null when they could not be. */
  draftCount?: number | null;
  /** Fired after a move, and when it is not known whether it happened: the host reads the ticket and its list again. */
  onMoved: () => void;
}

/**
 * "Move to another org…" from the More menu. The 409
 * TICKET_MOVE_CURRENCY_BLOCKED guidance renders inside the dialog, and "move
 * anyway" is gated on an explicit checkbox (spec §7: bill first, or
 * deliberately accept).
 */
export default function TicketMoveOrgDialog({ open, onClose, ticket, orgs, reading = false, draftCount = 0, onMoved }: Props) {
  const { t } = useTranslation('tickets');
  const { id: ticketId, orgId: currentOrgId } = ticket;
  const runAction = useTicketAction();
  const messageText = useTicketMessageText();
  const [moveOrgTargetId, setMoveOrgTargetId] = useState('');
  const [moveBlocked, setMoveBlocked] = useState<MoveBlockedDetails | null>(null);
  const [acceptCurrency, setAcceptCurrency] = useState(false);
  const [moving, setMoving] = useState(false);
  // State is a render late: the ref makes two quick presses one move.
  const sending = useRef(false);

  // Every open starts clean.
  useEffect(() => {
    if (!open) return;
    setMoveOrgTargetId('');
    setMoveBlocked(null);
    setAcceptCurrency(false);
  }, [open]);

  // How many links to related tickets go; null while that is not known.
  const [linkCount, setLinkCount] = useState<number | null>(null);
  useEffect(() => {
    setLinkCount(null);
    if (!open) return;
    let current = true;
    void fetchWithAuth(`/tickets/${ticketId}/links`)
      .then(async (res) => (res.ok ? ((await res.json()) as { data?: unknown } | null)?.data : null))
      .then((links) => { if (current && Array.isArray(links)) setLinkCount(links.length); })
      .catch(() => { /* not known: the dialog says "if it has any" */ });
    return () => { current = false; };
  }, [open, ticketId]);
  const losesSomething = Boolean(ticket.deviceId || ticket.requesterContactId) || linkCount !== 0 || draftCount !== 0;

  // Returns true when done (or when no answer came: the ticket is read again) so the caller decides whether to close. A 409
  // TICKET_MOVE_CURRENCY_BLOCKED keeps it open with guidance; every other
  // ActionError was already toasted by runAction.
  const handleMoveOrg = useCallback(async (
    targetOrgId: string,
    opts: { acceptCurrencyMismatch?: boolean } = {}
  ): Promise<boolean> => {
    if (sending.current) return false;
    sending.current = true;
    setMoving(true);
    const outcome = watchOutcome(messageText());
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/${ticketId}/move-org`, {
          method: 'POST',
          body: JSON.stringify({ orgId: targetOrgId, ...(opts.acceptCurrencyMismatch ? { acceptCurrencyMismatch: true } : {}) })
        }),
        errorFallback: t('ticketWorkbench.move.failed'),
        successMessage: t('ticketWorkbench.move.moved', { organization: orgs.find((o) => o.id === targetOrgId)?.name ?? '' }),
        parseSuccess: requireApiAnswer,
        suppressErrorToast: outcome.suppressErrorToast,
        // APPROVAL_REQUEST_PENDING: a request is waiting on the customer (#8196).
        friendly: approvalFriendly(t),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true })
      });
      setMoveBlocked(null);
      setAcceptCurrency(false);
      onMoved();
      return true;
    } catch (err) {
      if (outcome.saidNotKnown(t('ticketWorkbench.move.notKnown'))) {
        onMoved(); // reads the ticket again, wherever it is now
        return true;
      }
      if (!(err instanceof ActionError)) throw err;
      if (err.code === 'TICKET_MOVE_CURRENCY_BLOCKED') {
        const details = (err.body as { details?: MoveBlockedDetails } | undefined)?.details;
        if (details) setMoveBlocked(details);
      }
      return false;
    } finally {
      sending.current = false;
      setMoving(false);
    }
  }, [ticketId, orgs, onMoved, messageText, t]);

  const cancel = () => { setMoveBlocked(null); setAcceptCurrency(false); onClose(); };

  return (
    <Dialog open={open} onClose={moving ? () => {} : cancel} title={t('ticketWorkbench.move.label')} labelledBy={TITLE_ID} maxWidth="md" className="p-5">
      <div className="space-y-3" data-testid="ticket-workbench-move-org-form">
        <h2 id={TITLE_ID} className="text-base font-semibold">{t('ticketWorkbench.move.label')}</h2>
        <label className="sr-only" htmlFor="move-org-select">{t('ticketWorkbench.move.label')}</label>
        <select
          id="move-org-select"
          data-testid="ticket-workbench-move-org-select"
          aria-describedby={losesSomething ? LOSES_ID : undefined}
          value={moveOrgTargetId}
          onChange={(e) => { setMoveOrgTargetId(e.target.value); setMoveBlocked(null); setAcceptCurrency(false); }}
          className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
        >
          <option value="">{t('ticketWorkbench.move.selectOrganization')}</option>
          {orgs.filter((o) => o.id !== currentOrgId).map((o) => (
            <option key={o.id} value={o.id}>{o.name}</option>
          ))}
        </select>
        {/* Mounted before it has words, so that they are announced. */}
        <p role="status" className={reading ? 'text-xs text-muted-foreground' : 'sr-only'} data-testid="ticket-workbench-move-org-reading">
          {reading ? t('common:states.loading') : null}
        </p>
        {/* It stands here while it is empty: only then is what the counts add later read out. */}
        <div role="status" className="empty:m-0!" data-testid="ticket-move-loses-status">
          {losesSomething && (
            <div id={LOSES_ID} className="text-sm" data-testid="ticket-move-loses">
              <p className="font-medium">{t('ticketWorkbench.move.loses')}</p>
              <ul className="mt-1 list-disc pl-5">
                {ticket.deviceId && (
                  <li className="break-words" data-testid="ticket-move-loses-device">
                    {ticket.deviceHostname
                      ? t('ticketWorkbench.move.losesDevice', { device: ticket.deviceHostname })
                      : t('ticketWorkbench.move.losesDeviceUnnamed')}
                  </li>
                )}
                {ticket.requesterContactId && <li data-testid="ticket-move-loses-contact">{t('ticketWorkbench.move.losesContact')}</li>}
                {linkCount !== 0 && (
                  <li data-testid="ticket-move-loses-links">
                    {linkCount === null ? t('ticketWorkbench.move.losesLinksUnknown') : t('ticketWorkbench.move.losesLinks', { count: linkCount })}
                  </li>
                )}
                {draftCount !== 0 && (
                  <li data-testid="ticket-move-loses-drafts">
                    {draftCount === null ? t('ticketWorkbench.move.draftsUnknown') : t('ticketWorkbench.merge.counts.ticket_drafts', { count: draftCount })}
                  </li>
                )}
              </ul>
            </div>
          )}
        </div>
        {moveBlocked && (
          <div className="rounded-md border border-warning/40 bg-warning/10 p-2 text-sm" role="status">
            <p data-testid="ticket-move-blocked-currency">
              {t('ticketWorkbench.move.blockedCurrency', {
                timeCount: moveBlocked.unbilledTimeEntries,
                partCount: moveBlocked.unbilledParts,
                sourceCurrency: moveBlocked.sourceCurrency,
                targetCurrency: moveBlocked.targetCurrency,
                targetOrg: orgs.find((o) => o.id === moveOrgTargetId)?.name ?? moveOrgTargetId,
              })}
            </p>
            <label className="mt-1.5 flex items-start gap-2">
              <input
                type="checkbox"
                data-testid="ticket-move-accept-currency"
                checked={acceptCurrency}
                onChange={(e) => setAcceptCurrency(e.target.checked)}
                className="mt-0.5"
              />
              <span>{t('ticketWorkbench.move.acceptCurrency', { sourceCurrency: moveBlocked.sourceCurrency })}</span>
            </label>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            data-testid="ticket-workbench-move-org-cancel"
            onClick={cancel}
            className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            data-testid="ticket-workbench-move-org-confirm"
            disabled={!moveOrgTargetId || moving}
            onClick={() => {
              if (!moveOrgTargetId) return;
              // Close only on success — the 409 guidance renders inside this form.
              void handleMoveOrg(moveOrgTargetId).then((ok) => { if (ok) onClose(); });
            }}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {t('ticketWorkbench.move.confirm')}
          </button>
          {moveBlocked && (
            <button
              type="button"
              data-testid="ticket-workbench-move-org-accept"
              disabled={!acceptCurrency || moving || !moveOrgTargetId}
              onClick={() => {
                if (!moveOrgTargetId) return;
                void handleMoveOrg(moveOrgTargetId, { acceptCurrencyMismatch: true }).then((ok) => { if (ok) onClose(); });
              }}
              className="rounded-md bg-destructive px-3 py-1.5 text-sm font-medium text-destructive-foreground disabled:opacity-50"
            >
              {t('ticketWorkbench.move.moveAnyway')}
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
