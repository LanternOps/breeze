/**
 * What the pane knows about each email while it is open: unfinished text, the
 * ticket in hand, what was done. Outlook changes the email without asking, so
 * a form cannot hold the technician back; its text waits here instead. Kept in
 * memory only, never written to storage.
 */
import type { AddinTicketSummary, ContactCandidate, MatchedTicket } from './api';
import { isTicketDraftTouched, type TicketDraft } from './ticketDraft';
import { isTimeDraftTouched, type TimeDraft } from './timeDraft';

export type PaneTicket = AddinTicketSummary | MatchedTicket;

export interface PaneNotice {
  tone: 'success' | 'error';
  text: string;
}

export interface EmailUi {
  /** An organization picked by hand, over the one the server found. */
  manualOrg: { id: string; name: string } | null;
  contact: ContactCandidate | null;
  selectedTicket: PaneTicket | null;
  /** The ticket this email is known to be on. */
  linkedTicket: PaneTicket | null;
  formOpen: boolean;
  ticketDraft: TicketDraft | null;
  ticketRestored: boolean;
  timeDraft: TimeDraft | null;
  timeRestored: boolean;
  notice: PaneNotice | null;
  /** A create or link is on its way; a second one must wait for its answer. */
  busy: boolean;
  /** A create of this email got no answer, so a ticket that turns up later may
   *  well be the one with the text from the form. */
  createUnknown: boolean;
  /** "Continue without body" after a failed read of the message. */
  bodyWarningAcked: boolean;
  suggestedDurationMinutes: number | undefined;
}

export const EMPTY_EMAIL_UI: EmailUi = {
  manualOrg: null,
  contact: null,
  selectedTicket: null,
  linkedTicket: null,
  formOpen: false,
  ticketDraft: null,
  ticketRestored: false,
  timeDraft: null,
  timeRestored: false,
  notice: null,
  busy: false,
  createUnknown: false,
  bodyWarningAcked: false,
  suggestedDurationMinutes: undefined,
};

export type PaneMemory = Readonly<Record<string, EmailUi>>;

export function updateEmail(
  memory: PaneMemory,
  key: string,
  change: (ui: EmailUi) => EmailUi,
): PaneMemory {
  return { ...memory, [key]: change(memory[key] ?? EMPTY_EMAIL_UI) };
}

/** Takes these sentences away wherever they are shown. */
export function dropNotice(memory: PaneMemory, texts: readonly string[]): PaneMemory {
  const shown = Object.entries(memory).filter(([, ui]) => ui.notice && texts.includes(ui.notice.text));
  if (shown.length === 0) return memory;
  return { ...memory, ...Object.fromEntries(shown.map(([key, ui]) => [key, { ...ui, notice: null }])) };
}

/**
 * The technician goes to another email. Unfinished text, work on its way and
 * the link to a ticket stay; an email without any of these is forgotten. A
 * message they have already seen does not wait for them.
 */
export function leaveEmail(memory: PaneMemory, key: string): PaneMemory {
  const ui = memory[key];
  if (!ui) return memory;
  const ticketTouched = isTicketDraftTouched(ui.ticketDraft);
  const timeTouched = isTimeDraftTouched(ui.timeDraft);
  if (ticketTouched || timeTouched || ui.busy || ui.timeDraft?.submitting || ui.linkedTicket) {
    return {
      ...memory,
      [key]: { ...ui, notice: null, ticketRestored: ticketTouched, timeRestored: timeTouched },
    };
  }
  const { [key]: _forgotten, ...rest } = memory;
  return rest;
}
