import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { AlertTriangle, X } from 'lucide-react';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { ActionError, runAction, handleActionError } from '@/lib/runAction';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import { EntityLink, entityHref } from '../shared/EntityLink';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import { LoadErrorState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { showToast } from '../shared/Toast';
import TicketChoice, { type ChosenTicket } from '../tickets/TicketChoice';
import { ticketDisplayNumber, type TicketPriority } from '../tickets/ticketConfig';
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

  // The alert can go to a ticket that is there already. Not where the window
  // carries a prepared description: linking the alert would leave that behind.
  const offersExisting = mayReadTickets && !initialDescription;
  const [target, setTarget] = useState<'new' | 'existing'>('new');
  // The subject takes the focus when the window opens, not from the choice above it.
  const [switched, setSwitched] = useState(false);
  const existing = offersExisting && target === 'existing';
  const [chosen, setChosen] = useState<ChosenTicket | null>(null);
  // Only a ticket of the alert's organization can take it; the pages that open this window do not name that one.
  const [alertOrg, setAlertOrg] = useState<{ id: string } | LoadError | 'loading'>('loading');
  const [orgAttempt, setOrgAttempt] = useState(0);
  useEffect(() => {
    if (!existing) return undefined;
    let current = true;
    setAlertOrg('loading');
    void (async () => {
      try {
        const res = await send(`/alerts/${alertId}`);
        if (!res.ok) throw loadErrorFromStatus(res.status, await res.json().catch(() => undefined));
        const orgId = ((await res.json()) as { orgId?: string } | null)?.orgId;
        if (!orgId) throw { kind: 'error', retryable: true } satisfies LoadError;
        if (current) setAlertOrg({ id: orgId });
      } catch (err) {
        const why = loadErrorFromThrown(err); // none: the session ended, and the sign-in answers it
        if (current && why) setAlertOrg(why);
      }
    })();
    return () => { current = false; };
  }, [alertId, existing, orgAttempt, send]);

  const addToExisting = useCallback(async () => {
    if (!chosen || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    try {
      await runAction({
        request: () => send(`/tickets/${chosen.id}/alerts`, { method: 'POST', body: JSON.stringify({ alertId }) }),
        errorFallback: t('createTicketFromAlertDialog.addFailed'),
        // Two refusals answer 409. The one that the alert is there already has no code.
        suppressErrorToast: (status, code) => status === 409 && !code,
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      showToast({
        type: 'success',
        message: t('createTicketFromAlertDialog.added', { ticket: ticketDisplayNumber(chosen) }),
        action: { label: t('tickets:ticketQueueList.menu.open'), onClick: () => void navigateTo(entityHref('ticket', chosen.id)) }
      });
    } catch (err) {
      if (err instanceof ActionError && err.status === 409 && !err.code) showToast({ type: 'error', message: t('createTicketFromAlertDialog.alreadyLinked') });
      else handleActionError(err, t('createTicketFromAlertDialog.addFailed'));
      return;
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
    onCreated();
  }, [alertId, chosen, onCreated, send, t]);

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
  const dirty = subject !== filledIn.subject || description !== filledIn.description || priority !== filledIn.priority || categoryId !== '' || chosen !== null;
  const ready = existing ? chosen !== null : subject.trim() !== '';
  const title = existing ? t('createTicketFromAlertDialog.addAlertToExistingTicket') : t('createTicketFromAlertDialog.createTicketFromAlert');
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: submitting, onClose });

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={title}
      labelledBy="alert-ticket-title"
      maxWidth="md"
      className="max-h-[90vh] overflow-y-auto"
      // A click beside it must not cost the text somebody typed.
      dismissOnBackdrop={false}
    >
      <div className="p-6" data-testid="alert-ticket-dialog">
        <div className="flex items-start justify-between">
          <h2 id="alert-ticket-title" className="text-lg font-semibold">{title}</h2>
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

        {offersExisting && (
          <fieldset className="mt-4 flex flex-wrap gap-x-4 gap-y-2 text-sm" disabled={submitting}>
            <legend className="sr-only">{t('createTicketFromAlertDialog.target')}</legend>
            {(['new', 'existing'] as const).map((value) => (
              <label key={value} className="inline-flex items-center gap-2">
                <input
                  type="radio"
                  name="alert-ticket-target"
                  checked={target === value}
                  onChange={() => { setSwitched(true); setTarget(value); }}
                  data-testid={`alert-ticket-target-${value}`}
                />
                {value === 'new' ? t('createTicketFromAlertDialog.targetNew') : t('createTicketFromAlertDialog.targetExisting')}
              </label>
            ))}
          </fieldset>
        )}

        {existing && (
          <StateRegion label={t('createTicketFromAlertDialog.targetExisting')} className="mt-4 space-y-1">
            <span id="alert-ticket-existing-label" className="block text-sm font-medium">{t('createTicketFromAlertDialog.chooseTicket')}</span>
            {alertOrg === 'loading' && (
              <p className="text-xs text-muted-foreground" data-state-loading="">{t('createTicketFromAlertDialog.ticketsLoading')}</p>
            )}
            {alertOrg !== 'loading' && 'kind' in alertOrg && (
              <LoadErrorState
                size="sm"
                error={alertOrg}
                title={t('createTicketFromAlertDialog.ticketsFailed')}
                onRetry={() => setOrgAttempt((n) => n + 1)}
                testId="alert-ticket-existing-failed"
              />
            )}
            {alertOrg !== 'loading' && 'id' in alertOrg && (
              // The ticket the alert is on its way to cannot be changed meanwhile.
              <fieldset disabled={submitting} className="min-w-0">
                <TicketChoice value={chosen} onChange={setChosen} testId="alert-ticket-existing" labelId="alert-ticket-existing-label" orgId={alertOrg.id} />
              </fieldset>
            )}
          </StateRegion>
        )}

        {!existing && <div className="mt-4 space-y-3">
          <TicketSubjectField id="alert-ticket-subject" testId="alert-ticket-subject" value={subject} onChange={setSubject} autoFocus={!switched} />
          <TicketDescriptionField id="alert-ticket-description" testId="alert-ticket-description" value={description} onChange={setDescription} maxLength={DESCRIPTION_MAX} rows={initialDescription ? 8 : 4} />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TicketPriorityField id="alert-ticket-priority" testId="alert-ticket-priority" value={priority} onChange={setPriority} />
            <TicketCategoryField id="alert-ticket-category" testId="alert-ticket-category" failedTestId="alert-ticket-categories-failed" value={categoryId} onChange={setCategoryId} read={categories} />
          </div>
        </div>}

        <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
          <MissingFieldsHint id="alert-ticket-hint" fields={ready ? [] : [existing ? t('createTicketFromAlertDialog.chooseTicket') : t('tickets:createTicketPage.subject')]} />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={requestClose}
              disabled={submitting}
              className="rounded-md border px-3 py-1.5 max-sm:px-2.5 text-sm font-medium hover:bg-muted disabled:opacity-50"
              data-testid="alert-ticket-cancel"
            >
              {t('createTicketFromAlertDialog.cancel')}
            </button>
            <button
              type="button"
              onClick={() => void (existing ? addToExisting() : submit())}
              disabled={!ready || submitting}
              aria-describedby={ready ? undefined : 'alert-ticket-hint'}
              className="rounded-md bg-primary px-3 py-1.5 max-sm:px-2.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              data-testid="alert-ticket-submit"
            >
              {existing
                ? (submitting ? t('createTicketFromAlertDialog.adding') : t('createTicketFromAlertDialog.addToTicket'))
                : (submitting ? t('createTicketFromAlertDialog.creating') : t('createTicketFromAlertDialog.createTicket'))}
            </button>
          </div>
        </div>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
