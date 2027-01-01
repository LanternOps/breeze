/**
 * Create-ticket form (Task 23): org (prefilled from context, editable via
 * `orgOverride`), requester picker (known people / "create contact" with an
 * EXPLICIT confirm checkbox / the bare address), and subject+description that
 * are usable IMMEDIATELY: the email's own subject and its whole text.
 *
 * `fetchDraft` fires once the form opens (fire-and-forget from the form's
 * perspective — the fields are already editable). The AI summary goes ABOVE
 * the email, never in its place, and only into a field the technician hasn't
 * touched; otherwise it is offered with a button. On any AI failure
 * (4xx/5xx/timeout) the email's text stays and a muted, non-blocking hint notes
 * that the draft was unavailable. A draft resolving after the form unmounted
 * (an item switch tears the form down) is discarded, so item A's draft can
 * never prefill item B's fields or TimeWidget duration.
 *
 * The pane passes `draft`/`onDraftChange` to keep the text per email; without
 * them the form keeps it itself.
 */
import { useEffect, useRef, useState } from 'react';
import {
  createTicketFromEmail,
  fetchDraft,
  TechApiError,
  type AddinTicketSummary,
  type ContactCandidate,
  type EmailContextResponse,
  type FromEmailRequester,
  type FromEmailResponse,
} from './api';
import { peopleOf } from './contactChoice';
import type { EmailIdentity } from './emailIdentity';
import { MessageLinkedElsewhereNotice } from './LinkEmailAction';
import { describeError, isOutcomeUnknown, linkedElsewhereText } from './messages';
import { newTicketDraft, type RequesterMode, type TicketDraft } from './ticketDraft';
import {
  cutNote,
  DESCRIPTION_MAX,
  DRAFT_BODY_MAX,
  firstCharacters,
  SUBJECT_MAX,
  summaryAbove,
} from './ticketText';

export interface CreateTicketFormProps {
  context: EmailContextResponse;
  identity: EmailIdentity;
  bodyText: string;
  /** A manual org pick from ContextCard's typeahead, overriding `context.org`. */
  orgOverride: { id: string; name: string } | null;
  onDone: (result: FromEmailResponse) => void;
  onBanner: (message: string | null) => void;
  onCancel?: () => void;
  /** From-email can 409 `message_linked_elsewhere` — same recovery affordance
   *  as LinkEmailAction: surface the winner ticket with an "open it" button. */
  onShowTicket?: (ticket: AddinTicketSummary) => void;
  /** Fires once the AI draft resolves, surfacing `suggestedTimeMinutes` up to
   *  TechPane so TimeWidget can prefill its manual log form (Task 24). The
   *  draft itself stays local to this form — only the one field is lifted. */
  onDraftSuggestedDuration?: (minutes: number) => void;
  /** The contact in effect above the form; it is the requester until the
   *  technician chooses another one here. */
  contact?: ContactCandidate | null;
  /** null = nothing kept yet: the form starts from the email. */
  draft?: TicketDraft | null;
  onDraftChange?: (change: (draft: TicketDraft | null) => TicketDraft) => void;
  /** The text comes from an earlier visit to this email. */
  restored?: boolean;
  /** The kept text was thrown away, so it is no longer a restored one. */
  onStartOver?: () => void;
  /** An earlier create or link of this email still waits for its answer. */
  busy?: boolean;
  onBusyChange?: (busy: boolean) => void;
  /** No answer came, so the ticket list has to be read again. */
  onOutcomeUnknown?: () => void;
}

export function CreateTicketForm({
  context,
  identity,
  bodyText,
  orgOverride,
  onDone,
  onBanner,
  onCancel,
  onShowTicket,
  onDraftSuggestedDuration,
  contact = null,
  draft: keptDraft,
  onDraftChange,
  restored = false,
  onStartOver,
  busy = false,
  onBusyChange,
  onOutcomeUnknown,
}: CreateTicketFormProps) {
  const org = orgOverride ?? context.org;
  const people = peopleOf(context.contacts, org?.id ?? null);

  const [initialDraft] = useState(() => newTicketDraft(identity, bodyText));
  const [localDraft, setLocalDraft] = useState<TicketDraft | null>(null);
  const draft = (onDraftChange ? keptDraft : localDraft) ?? initialDraft;
  function change(next: (current: TicketDraft) => TicketDraft): void {
    (onDraftChange ?? setLocalDraft)((kept) => next(kept ?? initialDraft));
  }
  const edit = (fields: Partial<TicketDraft>): void => change((current) => ({ ...current, ...fields }));

  const [sending, setSending] = useState(false);
  const submitting = sending || busy;
  const [linkedElsewhere, setLinkedElsewhere] = useState<AddinTicketSummary | null | undefined>(
    undefined,
  );

  // The form unmounts on an item switch and on Cancel. A create that settles
  // afterwards updates no state of its own; its outcome still goes to the
  // pane's callbacks, which keep it with the email it belongs to.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!org || draft.ai || draft.aiFailed) return;
    // Stale-draft guard: an item switch unmounts this form, so `cancelled` is
    // the generation check — a late response must not prefill the NEXT item's
    // form or lift its suggested duration into TimeWidget.
    let cancelled = false;
    fetchDraft({
      orgId: org.id,
      subject: identity.subject,
      bodyText: firstCharacters(bodyText, DRAFT_BODY_MAX),
    })
      .then((res) => {
        if (cancelled) return;
        const ai = { subject: res.draft.subject, summary: res.draft.summary };
        change((current) => {
          const fresh = newTicketDraft(identity, bodyText, ai);
          return {
            ...current,
            ai,
            subject: current.subjectDirty ? current.subject : fresh.subject,
            description: current.descriptionDirty ? current.description : fresh.description,
            cut: current.descriptionDirty ? current.cut : fresh.cut,
          };
        });
        onDraftSuggestedDuration?.(res.draft.suggestedTimeMinutes);
      })
      .catch((err: unknown) => {
        // 4xx/5xx/timeout — the email's own text already fills the fields;
        // never block on an AI-only failure, but leave a trace for debugging
        // and a passive hint for the technician.
        console.warn(
          'CreateTicketForm: AI draft failed',
          err instanceof TechApiError ? `${err.status} ${err.code}` : err,
        );
        if (!cancelled) edit({ aiFailed: true });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fires once per form open and organization, by design
  }, [org?.id]);

  // `auto` follows the contact above; a person who is not in this organization
  // (it was changed meanwhile) is never sent as its requester.
  const login = people.find(
    (p) =>
      p.kind === 'portal_user' &&
      (draft.requesterMode === 'auto'
        ? contact?.kind === 'portal_user' && contact.id === p.id
        : draft.requesterMode === `candidate:${p.id}`),
  );
  const requesterMode: RequesterMode = login
    ? `candidate:${login.id}`
    : draft.requesterMode === 'create_contact'
      ? 'create_contact'
      : 'raw';
  const contactWithoutLogin =
    requesterMode === 'raw' && contact?.kind === 'contact' && contact.orgId === org?.id ? contact : null;

  let requester: FromEmailRequester | null = { kind: 'raw' };
  if (login) {
    requester = { kind: 'portal_user', id: login.id };
  } else if (requesterMode === 'create_contact') {
    requester =
      draft.contactConfirmed && draft.contactEmail.trim()
        ? {
            kind: 'create_contact',
            email: draft.contactEmail.trim(),
            name: draft.contactName.trim() || undefined,
          }
        : null;
  }

  const canSubmit = Boolean(
    org && identity.from && draft.subject.trim() && draft.description.trim() && requester,
  );
  // The summary came while the technician was already writing: offer it.
  const offeredText =
    draft.ai?.summary.trim() && draft.descriptionDirty && !draft.description.startsWith('Summary:\n')
      ? summaryAbove(draft.ai.summary, draft.description)
      : null;
  const subjectCut = !draft.subjectDirty && !draft.ai && identity.subject.length > SUBJECT_MAX;

  async function handleSubmit(): Promise<void> {
    if (!org || !identity.from || !requester || submitting) return;
    setSending(true);
    onBusyChange?.(true);
    setLinkedElsewhere(undefined);
    onBanner(null);
    try {
      const result = await createTicketFromEmail({
        orgId: org.id,
        subject: draft.subject.trim(),
        description: draft.description.trim(),
        from: identity.from,
        internetMessageId: identity.internetMessageId,
        requester,
        followUpOf: null,
      });
      onDone(result);
    } catch (err) {
      if (err instanceof TechApiError && err.status === 409 && err.code === 'message_linked_elsewhere') {
        // Same recovery affordance LinkEmailAction gives this 409: show the
        // winner ticket instead of a generic banner.
        const body = err.body as { ticket?: unknown } | null;
        if (!mountedRef.current) {
          onBanner(linkedElsewhereText(body, 'No ticket was created.'));
          return;
        }
        setLinkedElsewhere((body?.ticket ?? null) as AddinTicketSummary | null);
        return;
      }
      onBanner(
        describeError(err, {
          failed: 'The ticket could not be created.',
          unknown:
            'It is not known whether the ticket was created. Look at the ticket list, or in Breeze, before you try again.',
          forbidden: 'You may not create tickets. Ask your administrator for the right to edit tickets.',
        }),
      );
      if (isOutcomeUnknown(err)) onOutcomeUnknown?.();
    } finally {
      onBusyChange?.(false);
      if (mountedRef.current) setSending(false);
    }
  }

  return (
    <div data-testid="create-ticket-form" className="flex flex-col gap-3 rounded-md border border-gray-200 p-3">
      {restored && (
        <div
          data-testid="create-ticket-restored"
          className="flex items-center justify-between gap-2 rounded-md bg-blue-50 px-2 py-1 text-xs text-blue-700"
        >
          <span role="status">Draft restored</span>
          <button
            type="button"
            data-testid="create-ticket-start-over"
            onClick={() => {
              change((current) => ({
                ...newTicketDraft(identity, bodyText, current.ai),
                aiFailed: current.aiFailed,
              }));
              onStartOver?.();
            }}
            className="rounded-md border border-blue-300 px-2 py-0.5 hover:bg-blue-100"
          >
            Start over
          </button>
        </div>
      )}
      {/* Words typed while the ticket is on its way would be in no ticket. */}
      <fieldset disabled={submitting} className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-gray-600">Organization</span>
          {org ? (
            <span data-testid="create-ticket-org" className="text-sm text-gray-900">
              {org.name}
            </span>
          ) : (
            <span data-testid="create-ticket-no-org" className="text-xs text-red-600">
              Select an organization above before creating a ticket.
            </span>
          )}
        </div>

        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <label htmlFor="create-ticket-subject" className="text-xs font-medium text-gray-600">
              Subject
            </label>
            {draft.ai && !draft.subjectDirty && (
              <span data-testid="ai-draft-badge-subject" className="text-[10px] font-semibold text-blue-600">
                AI draft
              </span>
            )}
          </div>
          <input
            id="create-ticket-subject"
            data-testid="create-ticket-subject"
            type="text"
            value={draft.subject}
            maxLength={SUBJECT_MAX}
            onChange={(e) => edit({ subject: e.target.value, subjectDirty: true })}
            className="rounded-md border border-gray-300 px-2 py-1 text-sm"
          />
          {subjectCut && (
            <span data-testid="create-ticket-subject-cut" className="text-xs text-amber-800">
              The email&apos;s subject is longer. A ticket takes the first {SUBJECT_MAX} characters.
            </span>
          )}
        </div>

        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <label htmlFor="create-ticket-description" className="text-xs font-medium text-gray-600">
              Description
            </label>
            {draft.ai?.summary.trim() && !draft.descriptionDirty && (
              <span data-testid="ai-draft-badge-description" className="text-[10px] font-semibold text-blue-600">
                AI summary on top
              </span>
            )}
          </div>
          <textarea
            id="create-ticket-description"
            data-testid="create-ticket-description"
            value={draft.description}
            maxLength={DESCRIPTION_MAX}
            onChange={(e) => edit({ description: e.target.value, descriptionDirty: true })}
            rows={8}
            className="rounded-md border border-gray-300 px-2 py-1 text-sm"
          />
          {draft.cut && (
            <span data-testid="create-ticket-cut" className="text-xs text-amber-800">
              {cutNote(draft.cut)}
            </span>
          )}
          {offeredText !== null && (
            <button
              type="button"
              data-testid="use-ai-summary"
              onClick={() => edit({ description: offeredText })}
              className="w-fit rounded-md border border-blue-300 bg-blue-50 px-2 py-1 text-xs hover:bg-blue-100"
            >
              Put the AI summary on top
            </button>
          )}
        </div>

        <div role="radiogroup" aria-labelledby="create-ticket-requester" className="flex flex-col gap-1">
          <span id="create-ticket-requester" className="text-xs font-medium text-gray-600">
            Requester
          </span>
          <label className="flex items-center gap-1 text-xs">
            <input
              type="radio"
              name="requester-mode"
              data-testid="requester-mode-raw"
              checked={requesterMode === 'raw'}
              onChange={() => edit({ requesterMode: 'raw' })}
            />
            Only the address ({identity.from?.email ?? 'unknown sender'})
          </label>
          {people.map((c) => (
            <label
              key={`${c.kind}-${c.id}`}
              className={`flex items-center gap-1 text-xs ${c.kind === 'contact' ? 'text-gray-600' : ''}`}
            >
              <input
                type="radio"
                name="requester-mode"
                data-testid={`requester-candidate-${c.id}`}
                checked={requesterMode === `candidate:${c.id}`}
                disabled={c.kind === 'contact'}
                onChange={() => edit({ requesterMode: `candidate:${c.id}` })}
              />
              {c.name ?? c.email} ({c.email}
              {c.kind === 'contact' && ', no portal login'})
            </label>
          ))}
          {contactWithoutLogin && (
            <span data-testid="requester-no-login" className="text-xs text-amber-800">
              {contactWithoutLogin.name ?? contactWithoutLogin.email} has no portal login, so the ticket
              carries only the address.
              {people.length === 1 &&
                ' To tie it to this person, choose “Create a new contact”: Breeze uses the record that exists.'}
            </span>
          )}
          <label className="flex items-center gap-1 text-xs">
            <input
              type="radio"
              name="requester-mode"
              data-testid="requester-mode-create-contact"
              checked={requesterMode === 'create_contact'}
              onChange={() => edit({ requesterMode: 'create_contact' })}
            />
            Create a new contact
          </label>
          {requesterMode === 'create_contact' && (
            <div className="ml-4 flex flex-col gap-1">
              <input
                data-testid="create-contact-email"
                type="email"
                aria-label="Email of the new contact"
                value={draft.contactEmail}
                maxLength={320}
                onChange={(e) => edit({ contactEmail: e.target.value })}
                placeholder="Email"
                className="rounded-md border border-gray-300 px-2 py-1 text-xs"
              />
              <input
                data-testid="create-contact-name"
                type="text"
                aria-label="Name of the new contact (optional)"
                value={draft.contactName}
                maxLength={255}
                onChange={(e) => edit({ contactName: e.target.value })}
                placeholder="Name (optional)"
                className="rounded-md border border-gray-300 px-2 py-1 text-xs"
              />
              <label className="flex items-center gap-1 text-xs text-amber-800">
                <input
                  type="checkbox"
                  data-testid="create-contact-confirm"
                  checked={draft.contactConfirmed}
                  onChange={(e) => edit({ contactConfirmed: e.target.checked })}
                />
                I confirm this creates a new contact record for {draft.contactEmail || 'this address'}.
              </label>
            </div>
          )}
        </div>
      </fieldset>

      {draft.aiFailed && (
        <div data-testid="ai-draft-unavailable" className="text-[10px] text-gray-400">
          AI draft unavailable — filled from email.
        </div>
      )}

      {linkedElsewhere !== undefined && (
        <MessageLinkedElsewhereNotice ticket={linkedElsewhere} onShowTicket={onShowTicket} />
      )}

      <div className="flex gap-2">
        <button
          type="button"
          data-testid="create-ticket-submit"
          onClick={() => void handleSubmit()}
          disabled={!canSubmit || submitting}
          className="rounded-md border border-blue-300 bg-blue-50 px-2 py-1 text-sm hover:bg-blue-100 disabled:opacity-50"
        >
          {submitting ? 'Creating…' : 'Create ticket'}
        </button>
        {onCancel && (
          <button
            type="button"
            data-testid="create-ticket-cancel"
            onClick={onCancel}
            className="rounded-md border border-gray-300 px-2 py-1 text-sm hover:bg-gray-50"
          >
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}
