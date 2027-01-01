/** The unfinished "create ticket" form, as the pane keeps it for one email. */
import type { EmailIdentity } from './emailIdentity';
import { firstCharacters, SUBJECT_MAX, ticketDescription, type TextCut } from './ticketText';

/** `auto` follows the contact chosen above the form. */
export type RequesterMode = 'auto' | 'raw' | 'create_contact' | `candidate:${string}`;

export interface TicketDraft {
  subject: string;
  description: string;
  subjectDirty: boolean;
  descriptionDirty: boolean;
  /** The AI's answer, kept so that reopening the form does not ask again. */
  ai: { subject: string; summary: string } | null;
  aiFailed: boolean;
  requesterMode: RequesterMode;
  contactEmail: string;
  contactName: string;
  contactConfirmed: boolean;
  /** Where the email in the description was cut, if it was. */
  cut: TextCut | null;
}

export function newTicketDraft(
  identity: EmailIdentity,
  bodyText: string,
  ai: TicketDraft['ai'] = null,
): TicketDraft {
  const { text, cut } = ticketDescription(bodyText, ai?.summary ?? null);
  return {
    subject: firstCharacters(ai?.subject.trim() || identity.subject, SUBJECT_MAX),
    description: text,
    subjectDirty: false,
    descriptionDirty: false,
    ai,
    aiFailed: false,
    requesterMode: 'auto',
    contactEmail: identity.from?.email ?? '',
    contactName: identity.from?.name ?? '',
    contactConfirmed: false,
    cut,
  };
}

/** The technician typed or chose something that would be lost. */
export function isTicketDraftTouched(draft: TicketDraft | null): boolean {
  return Boolean(
    draft && (draft.subjectDirty || draft.descriptionDirty || draft.requesterMode !== 'auto'),
  );
}
