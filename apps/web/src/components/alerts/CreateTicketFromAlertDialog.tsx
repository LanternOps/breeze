import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { AlertTriangle, X } from 'lucide-react';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { runAction, handleActionError } from '@/lib/runAction';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import { EntityLink, entityHref } from '../shared/EntityLink';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import { showToast } from '../shared/Toast';
import type { TicketPriority } from '../tickets/ticketConfig';
import { TicketCategoryField, TicketDescriptionField, TicketPriorityField, TicketSubjectField, ticketDraftBody, useTicketCategories } from '../tickets/ticketDraft';

import { isOpenTicketStatus } from './alertConfig';

/** `POST /alerts/:id/create-ticket` refuses a longer description. */
const DESCRIPTION_MAX = 5000;

// Mirrors SEVERITY_TO_PRIORITY in apps/api/src/services/ticketService.ts —
// used only to prefill the select; the server applies the same default when
// priority is omitted, so drift degrades to a different prefill, not a bug.
export const SEVERITY_TO_PRIORITY: Record<string, TicketPriority> = {
  critical: 'urgent',
  high: 'high',
  medium: 'normal',
  low: 'low',
  info: 'low'
};

type CreateTicketFromAlertDialogProps = {
  alertId: string;
  alertTitle: string;
  alertSeverity: string;
  initialDescription?: string;
  /** internalNumber of an open linked ticket, if one exists — shows a duplicate warning. */
  openTicketNumber: string | null;
  /** An open linked ticket exists, also when it has no number yet. */
  hasOpenTicket?: boolean;
  /** True when the linked-tickets fetch failed — "no warning" must not read as "no duplicates". */
  duplicateCheckFailed?: boolean;
  onClose: () => void;
  onCreated: () => void;
};

export default function CreateTicketFromAlertDialog({
  alertId, alertTitle, alertSeverity, initialDescription = '', openTicketNumber,
  hasOpenTicket = Boolean(openTicketNumber), duplicateCheckFailed = false, onClose, onCreated
}: CreateTicketFromAlertDialogProps) {
  const { t } = useTranslation(['alerts', 'tickets']);
  // On a device's record the header may stand on another organization.
  const send = useRecordFetch();
  // As the dialog opened: only what differs from it is somebody's work.
  const [filledIn] = useState({ subject: alertTitle, description: initialDescription, priority: SEVERITY_TO_PRIORITY[alertSeverity] ?? 'normal' });
  const [subject, setSubject] = useState(filledIn.subject);
  const [description, setDescription] = useState(filledIn.description);
  const [priority, setPriority] = useState<TicketPriority>(filledIn.priority);
  const [categoryId, setCategoryId] = useState('');
  const categories = useTicketCategories(send);
  const mayReadTickets = usePermissions().can('tickets', 'read');
  // The page that opens the dialog names the ticket by its number; the address needs its id.
  const [openTicketId, setOpenTicketId] = useState<string | null>(null);
  useEffect(() => {
    setOpenTicketId(null);
    if (!hasOpenTicket || !mayReadTickets) return undefined;
    let current = true;
    void (async () => {
      try {
        const res = await send(`/alerts/${alertId}/tickets`);
        const linked = res.ok ? ((await res.json()) as { data?: Array<{ id: string; internalNumber: string | null; status: string }> })?.data : null;
        const found = Array.isArray(linked) ? linked.find((ticket) => (openTicketNumber ? ticket.internalNumber === openTicketNumber : isOpenTicketStatus(ticket.status))) : undefined;
        if (current) setOpenTicketId(found?.id ?? null);
      } catch {
        // The warning stands without the link.
      }
    })();
    return () => { current = false; };
  }, [alertId, hasOpenTicket, mayReadTickets, openTicketNumber, send]);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);

  const submit = useCallback(async () => {
    // The ref stops the second of two quick presses, which runs before a render.
    if (!subject.trim() || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    try {
      const answer = await runAction<{ data?: { id?: string; internalNumber?: string } } | null>({
        request: () => send(`/alerts/${alertId}/create-ticket`, {
          method: 'POST',
          body: JSON.stringify(ticketDraftBody({ subject, description, priority, categoryId }))
        }),
        errorFallback: t('createTicketFromAlertDialog.failedToCreateTicket'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      const { id, internalNumber } = answer?.data ?? {};
      showToast({
        type: 'success',
        message: internalNumber
          ? t('createTicketFromAlertDialog.ticketCreatedWithNumber', { ticket: internalNumber })
          : t('createTicketFromAlertDialog.ticketCreated'),
        ...(id && mayReadTickets && {
          action: { label: t('tickets:ticketQueueList.menu.open'), onClick: () => void navigateTo(entityHref('ticket', id)) }
        })
      });
    } catch (err) {
      handleActionError(err, t('createTicketFromAlertDialog.failedToCreateTicket'));
      return;
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
    onCreated();
  }, [subject, description, priority, categoryId, alertId, onCreated, send, t, mayReadTickets]);

  // Not while the ticket is being created: the outcome belongs to this dialog.
  const dirty = subject !== filledIn.subject || description !== filledIn.description || priority !== filledIn.priority || categoryId !== '';
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: submitting, onClose });

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={t('createTicketFromAlertDialog.createTicketFromAlert')}
      labelledBy="alert-ticket-title"
      maxWidth="md"
      className="max-h-[90vh] overflow-y-auto"
      // A click beside it must not cost the text somebody typed.
      dismissOnBackdrop={false}
    >
      <div className="p-6" data-testid="alert-ticket-dialog">
        <div className="flex items-start justify-between">
          <h2 id="alert-ticket-title" className="text-lg font-semibold">{t('createTicketFromAlertDialog.createTicketFromAlert')}</h2>
          <button type="button" onClick={requestClose} aria-label={t('createTicketFromAlertDialog.close')} className="text-muted-foreground hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>

        {hasOpenTicket ? (
          <div
            className="mt-3 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning-ink"
            data-testid="alert-ticket-duplicate-warning"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              {openTicketNumber
                ? t('createTicketFromAlertDialog.openTicketWarning', { ticket: openTicketNumber })
                : t('createTicketFromAlertDialog.openTicketNoNumberWarning')}
              {openTicketId && <> <EntityLink kind="ticket" id={openTicketId} name={t('tickets:ticketQueueList.menu.open')} /></>}
            </span>
          </div>
        ) : duplicateCheckFailed ? (
          <div
            className="mt-3 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning-ink"
            data-testid="alert-ticket-duplicate-check-failed"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{t('createTicketFromAlertDialog.couldnTCheckForExistingTicketsOn')}</span>
          </div>
        ) : null}

        <div className="mt-4 space-y-3">
          <TicketSubjectField id="alert-ticket-subject" testId="alert-ticket-subject" value={subject} onChange={setSubject} autoFocus />
          <TicketDescriptionField id="alert-ticket-description" testId="alert-ticket-description" value={description} onChange={setDescription} maxLength={DESCRIPTION_MAX} rows={initialDescription ? 8 : 4} />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TicketPriorityField id="alert-ticket-priority" testId="alert-ticket-priority" value={priority} onChange={setPriority} />
            <TicketCategoryField id="alert-ticket-category" testId="alert-ticket-category" failedTestId="alert-ticket-categories-failed" value={categoryId} onChange={setCategoryId} read={categories} />
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          <MissingFieldsHint id="alert-ticket-hint" fields={subject.trim() ? [] : [t('tickets:createTicketPage.subject')]} />
          <button
            type="button"
            onClick={requestClose}
            disabled={submitting}
            className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50"
            data-testid="alert-ticket-cancel"
          >
            {t('createTicketFromAlertDialog.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!subject.trim() || submitting}
            aria-describedby={subject.trim() ? undefined : 'alert-ticket-hint'}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            data-testid="alert-ticket-submit"
          >
            {submitting ? t('createTicketFromAlertDialog.creating') : t('createTicketFromAlertDialog.createTicket')}
          </button>
        </div>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
