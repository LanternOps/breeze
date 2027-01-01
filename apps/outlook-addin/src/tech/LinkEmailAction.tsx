/**
 * Link-email action (Task 23): attaches the open message to an already-
 * selected ticket via `linkEmail`, with a visibility toggle (public comment /
 * internal note). Two 409s are handled INLINE rather than as generic
 * failures, because each has a specific recovery affordance the technician
 * needs right now:
 *   - `ticket_closed` -> "Create linked follow-up" (fires `createTicketFromEmail`
 *     with `followUpOf`, carrying the closed ticket's thread forward).
 *   - `message_linked_elsewhere` -> "Open ticket <internalNumber>" (surfaces
 *     the ticket that already owns this message instead of silently no-oping).
 * Every other failure (network, other 4xx/5xx) surfaces via `onBanner`, same
 * as the rest of the pane. Success reports through `onDone`; the pane keeps the
 * result on the screen, because this form goes once the email is linked.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  createTicketFromEmail,
  linkEmail,
  TechApiError,
  type AddinTicketSummary,
  type FromEmailRequester,
  type FromEmailResponse,
  type LinkEmailResponse,
} from './api';
import type { EmailIdentity } from './emailIdentity';
import { describeError, FOLLOW_UP_VISIBLE, isOutcomeUnknown, linkedElsewhereText, ticketName } from './messages';
import { cutNote, firstCharacters, fitEmail, LINK_BODY_MAX, SUBJECT_MAX, ticketDescription } from './ticketText';

/** The subset of ticket fields this action needs — satisfied by both
 *  `AddinTicketSummary` (ticket list rows) and `MatchedTicket` (thread match). */
export interface LinkableTicket {
  id: string;
  internalNumber: string | null;
}

export type LinkEmailActionResult =
  | { kind: 'linked'; result: LinkEmailResponse }
  | { kind: 'followUpCreated'; result: FromEmailResponse };

export interface LinkEmailActionProps {
  ticket: LinkableTicket;
  identity: EmailIdentity;
  bodyText: string;
  /** The org the selected ticket lives in — required to create a linked
   *  follow-up ticket (from-email requires `orgId`). */
  orgId: string | null;
  onDone: (result: LinkEmailActionResult) => void;
  onBanner: (message: string | null) => void;
  /** Brings the ticket that already owns this message into the pane. */
  onShowTicket?: (ticket: AddinTicketSummary) => void;
  /** The requester of a follow-up: the contact chosen in the pane. */
  requester?: FromEmailRequester;
  /** An earlier create or link of this email still waits for its answer. */
  busy?: boolean;
  onBusyChange?: (busy: boolean) => void;
  /** No answer came, so the ticket list has to be read again. */
  onOutcomeUnknown?: () => void;
}

type ClosedConflict = { kind: 'ticket_closed'; ticket: LinkableTicket & { emailThreadKey: string | null } };
type ElsewhereConflict = { kind: 'message_linked_elsewhere'; ticket: AddinTicketSummary | null };
type Conflict = ClosedConflict | ElsewhereConflict;

/** The `message_linked_elsewhere` 409 affordance — the winner ticket plus an
 *  "Open ticket" button — shared with CreateTicketForm, whose from-email call
 *  can hit the same conflict. */
export function MessageLinkedElsewhereNotice<T extends LinkableTicket>({
  ticket,
  onShowTicket,
}: {
  ticket: T | null;
  onShowTicket?: (ticket: T) => void;
}) {
  return (
    <div role="alert" data-testid="link-conflict-elsewhere" className="flex flex-col gap-1 text-xs text-amber-800">
      {ticket ? (
        <>
          <span>This message is already linked to another ticket.</span>
          <button
            type="button"
            data-testid="open-other-ticket-button"
            onClick={() => onShowTicket?.(ticket)}
            className="w-fit rounded-md border border-amber-300 bg-amber-50 px-2 py-1 hover:bg-amber-100"
          >
            Open ticket {ticket.internalNumber ?? ticket.id}
          </button>
        </>
      ) : (
        <span>This message is already linked to a ticket you don&apos;t have access to.</span>
      )}
    </div>
  );
}

export function LinkEmailAction({
  ticket,
  identity,
  bodyText,
  orgId,
  onDone,
  onBanner,
  onShowTicket,
  requester = { kind: 'raw' },
  busy = false,
  onBusyChange,
  onOutcomeUnknown,
}: LinkEmailActionProps) {
  const [visibility, setVisibility] = useState<'public' | 'internal'>('public');
  const [sending, setSending] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const submitting = sending || busy;

  // A conflict shows inside this form. When the form is gone, the pane has to
  // say it, or the technician would take the email for linked.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const from = identity.from;
  const email = useMemo(() => fitEmail(bodyText, LINK_BODY_MAX), [bodyText]);

  function setSubmitting(value: boolean): void {
    setSending(value);
    onBusyChange?.(value);
  }

  async function handleLink(): Promise<void> {
    if (!from || submitting) return;
    setSubmitting(true);
    setConflict(null);
    onBanner(null);
    try {
      const result = await linkEmail(ticket.id, {
        visibility,
        from,
        internetMessageId: identity.internetMessageId,
        subject: identity.subject,
        bodyText: email.text,
      });
      onDone({ kind: 'linked', result });
    } catch (err) {
      if (err instanceof TechApiError && err.status === 409) {
        const body = err.body as { error: string; ticket: unknown } | null;
        if (err.code === 'ticket_closed' && body) {
          if (!mountedRef.current) {
            onBanner(
              `${ticketName(ticket)} is closed, so the email was not linked. Choose the ticket and link the email again to create a follow-up.` +
                (visibility === 'internal' ? ` ${FOLLOW_UP_VISIBLE}` : ''),
            );
            return;
          }
          setConflict({ kind: 'ticket_closed', ticket: body.ticket as ClosedConflict['ticket'] });
          return;
        }
        if (err.code === 'message_linked_elsewhere') {
          if (!mountedRef.current) {
            onBanner(linkedElsewhereText(body, 'The email was not linked.'));
            return;
          }
          setConflict({
            kind: 'message_linked_elsewhere',
            ticket: (body?.ticket ?? null) as AddinTicketSummary | null,
          });
          return;
        }
      }
      onBanner(
        describeError(err, {
          failed: 'The email could not be linked.',
          unknown:
            'It is not known whether the email was linked. Look at the ticket list, or in Breeze, before you try again.',
          forbidden: 'You may not link emails to tickets. Ask your administrator for the right to edit tickets.',
        }),
      );
      if (isOutcomeUnknown(err)) onOutcomeUnknown?.();
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCreateFollowUp(closed: ClosedConflict['ticket']): Promise<void> {
    if (submitting) return;
    if (!from || !orgId) {
      onBanner('Cannot create a follow-up ticket — no organization resolved.');
      return;
    }
    setSubmitting(true);
    onBanner(null);
    try {
      const result = await createTicketFromEmail({
        orgId,
        // There is no form to fill in here, and the server takes neither empty.
        subject: firstCharacters(identity.subject.trim(), SUBJECT_MAX) || '(no subject)',
        description: ticketDescription(bodyText, null).text || '(The email had no text.)',
        from,
        internetMessageId: identity.internetMessageId,
        requester,
        followUpOf: { ticketId: closed.id },
      });
      setConflict(null);
      onDone({ kind: 'followUpCreated', result });
    } catch (err) {
      if (err instanceof TechApiError && err.status === 409 && err.code === 'message_linked_elsewhere') {
        const body = err.body as { ticket?: unknown } | null;
        if (!mountedRef.current) {
          onBanner(linkedElsewhereText(body, 'No follow-up ticket was created.'));
          return;
        }
        setConflict({
          kind: 'message_linked_elsewhere',
          ticket: (body?.ticket ?? null) as AddinTicketSummary | null,
        });
        return;
      }
      onBanner(
        describeError(err, {
          failed: 'The follow-up ticket could not be created.',
          unknown:
            'It is not known whether the follow-up ticket was created. Look at the ticket list, or in Breeze, before you try again.',
          forbidden: 'You may not create tickets. Ask your administrator for the right to edit tickets.',
        }),
      );
      if (isOutcomeUnknown(err)) onOutcomeUnknown?.();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div data-testid="link-email-action" className="flex flex-col gap-2 rounded-md border border-gray-200 p-3">
      <div className="flex items-center gap-3 text-xs">
        <label className="flex items-center gap-1">
          <input
            type="radio"
            name="link-visibility"
            data-testid="link-visibility-public"
            checked={visibility === 'public'}
            onChange={() => setVisibility('public')}
          />
          Public comment
        </label>
        <label className="flex items-center gap-1">
          <input
            type="radio"
            name="link-visibility"
            data-testid="link-visibility-internal"
            checked={visibility === 'internal'}
            onChange={() => setVisibility('internal')}
          />
          Internal note
        </label>
      </div>
      <button
        type="button"
        data-testid="link-email-submit"
        onClick={() => void handleLink()}
        disabled={submitting || !from}
        className="rounded-md border border-gray-300 px-2 py-1 text-sm hover:bg-gray-50 disabled:opacity-50"
      >
        Link email to ticket {ticket.internalNumber ?? ticket.id}
      </button>

      {email.cut && (
        <div data-testid="link-email-cut" className="text-xs text-amber-800">
          {cutNote(email.cut)}
        </div>
      )}

      {conflict?.kind === 'ticket_closed' && (
        <div role="alert" data-testid="link-conflict-ticket-closed" className="flex flex-col gap-1 text-xs text-amber-800">
          <span>This ticket is closed — link it as a new follow-up instead.</span>
          <button
            type="button"
            data-testid="create-followup-button"
            aria-describedby={visibility === 'internal' ? 'followup-visible' : undefined}
            onClick={() => void handleCreateFollowUp(conflict.ticket)}
            disabled={submitting}
            className="w-fit rounded-md border border-amber-300 bg-amber-50 px-2 py-1 hover:bg-amber-100 disabled:opacity-50"
          >
            Create linked follow-up
          </button>
          {visibility === 'internal' && (
            <span id="followup-visible" data-testid="followup-visible">
              {FOLLOW_UP_VISIBLE}
            </span>
          )}
        </div>
      )}

      {conflict?.kind === 'message_linked_elsewhere' && (
        <MessageLinkedElsewhereNotice ticket={conflict.ticket} onShowTicket={onShowTicket} />
      )}
    </div>
  );
}
