import AsyncStorage from '@react-native-async-storage/async-storage';

import type { TicketPriority } from '../../services/tickets';
import { safeReportInternalError } from '../../lib/errorReporting';
import { COMMENT_MODES, DEFAULT_COMMENT_MODE, type CommentMode } from './commentMode';
import { DEFAULT_TICKET_PRIORITY, TICKET_PRIORITY_OPTIONS } from './createTicketForm';

/**
 * Text a technician typed and has not sent, kept on this phone.
 *
 * It belongs to an account the way the time-entry queue does: the blob names
 * its owner, and an account that finds somebody else's drafts removes them
 * instead of reading them. A deliberate sign-out removes them too.
 */
export const TICKET_DRAFTS_KEY = 'breeze.ticketDrafts.v1';
/** Oldest drafts go first past this; a phone is not an archive. */
export const MAX_TICKET_DRAFTS = 50;

export interface TicketDraft {
  text: string;
  /** The draft keeps its own visibility: an internal note never comes back as a reply. */
  mode: CommentMode;
  resolutionNote: string;
}

export interface NewTicketDraft {
  orgId: string | null;
  orgName: string | null;
  contactId: string | null;
  subject: string;
  description: string;
  priority: TicketPriority;
  assigneeId: string | null;
  /** The last try got no answer, so the ticket may exist already. */
  maybeSaved: boolean;
}

interface DraftState {
  owner: string;
  tickets: Record<string, TicketDraft & { at: number }>;
  newTicket: NewTicketDraft | null;
  /**
   * The new ticket is on its way. On the phone that reads as `maybeSaved`: if the
   * app is closed before the answer, nobody knows. While it runs, it is no warning.
   */
  sending?: boolean;
}

let state: DraftState | null = null;
let chain: Promise<void> = Promise.resolve();
/** Bumped by a clear, so a save that was asked for before it cannot land after it. */
let epoch = 0;
/** From a sign-out until drafts are read again: a form that is still open must not write its text back. */
let closed = false;
let dirty = false;
let persistQueued = false;
let failureReported = false;

function locked<T>(operation: () => Promise<T>): Promise<T> {
  const result = chain.then(operation);
  chain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const idOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

function parse(stored: string | null, owner: string): DraftState {
  const empty: DraftState = { owner, tickets: {}, newTicket: null };
  if (stored === null) return empty;
  let raw: unknown;
  try {
    raw = JSON.parse(stored);
  } catch {
    return empty;
  }
  if (typeof raw !== 'object' || raw === null) return empty;
  const blob = raw as { owner?: unknown; tickets?: unknown; newTicket?: unknown };
  if (blob.owner !== owner) return empty;

  if (typeof blob.tickets === 'object' && blob.tickets !== null) {
    for (const [id, value] of Object.entries(blob.tickets)) {
      if (typeof value !== 'object' || value === null) continue;
      const draft = value as Partial<TicketDraft & { at: number }>;
      empty.tickets[id] = {
        text: str(draft.text),
        mode:
          draft.mode !== undefined && COMMENT_MODES.includes(draft.mode)
            ? draft.mode
            : DEFAULT_COMMENT_MODE,
        resolutionNote: str(draft.resolutionNote),
        at: typeof draft.at === 'number' ? draft.at : 0,
      };
    }
  }
  if (typeof blob.newTicket === 'object' && blob.newTicket !== null) {
    const draft = blob.newTicket as Partial<NewTicketDraft>;
    empty.newTicket = {
      orgId: idOrNull(draft.orgId),
      orgName: idOrNull(draft.orgName),
      contactId: idOrNull(draft.contactId),
      subject: str(draft.subject),
      description: str(draft.description),
      priority:
        draft.priority !== undefined && TICKET_PRIORITY_OPTIONS.includes(draft.priority)
          ? draft.priority
          : DEFAULT_TICKET_PRIORITY,
      assigneeId: idOrNull(draft.assigneeId),
      maybeSaved: draft.maybeSaved === true,
    };
  }
  return empty;
}

/** Runs under the lock. Throws when storage cannot be read, so nothing is written over it. */
async function open(owner: string, at: number): Promise<DraftState> {
  if (state?.owner === owner) return state;
  const stored = await AsyncStorage.getItem(TICKET_DRAFTS_KEY);
  if (at !== epoch) throw new Error('ticket drafts were cleared');
  const next = parse(stored, owner);
  if (stored !== null && Object.keys(next.tickets).length === 0 && next.newTicket === null) {
    // Another account's drafts, or bytes nobody can read.
    await AsyncStorage.removeItem(TICKET_DRAFTS_KEY);
    if (at !== epoch) throw new Error('ticket drafts were cleared');
  }
  state = next;
  return next;
}

function report(error: unknown): void {
  // Once per launch: this runs on every keystroke.
  if (failureReported) return;
  failureReported = true;
  safeReportInternalError(error, 'ticket-drafts');
}

/** One write at a time; keystrokes that arrive during it share the next one. */
function persist(): Promise<void> {
  if (persistQueued) return chain;
  persistQueued = true;
  return locked(async () => {
    persistQueued = false;
    if (state === null || !dirty) return;
    dirty = false;
    const current = state;
    try {
      if (Object.keys(current.tickets).length === 0 && current.newTicket === null) {
        await AsyncStorage.removeItem(TICKET_DRAFTS_KEY);
      } else {
        const { sending, ...stored } = current;
        if (sending && stored.newTicket !== null) {
          stored.newTicket = { ...stored.newTicket, maybeSaved: true };
        }
        await AsyncStorage.setItem(TICKET_DRAFTS_KEY, JSON.stringify(stored));
      }
    } catch (error) {
      dirty = true;
      report(error);
    }
  });
}

async function change(owner: string, apply: (drafts: DraftState) => void): Promise<void> {
  if (closed) return;
  const at = epoch;
  try {
    await locked(async () => {
      if (at !== epoch) return;
      apply(await open(owner, at));
      dirty = true;
    });
  } catch (error) {
    if (at === epoch) report(error);
    return;
  }
  await persist();
}

function read<T>(owner: string, pick: (drafts: DraftState) => T): Promise<T | null> {
  closed = false;
  const at = epoch;
  return locked(async () => (at === epoch ? pick(await open(owner, at)) : null)).catch(
    (error: unknown) => {
      if (at === epoch) report(error);
      return null;
    }
  );
}

/** Never rejects: a ticket must open even when the phone's storage does not. */
export function loadTicketDraft(owner: string, ticketId: string): Promise<TicketDraft | null> {
  return read(owner, (drafts) => {
    const found = drafts.tickets[ticketId];
    return found === undefined
      ? null
      : { text: found.text, mode: found.mode, resolutionNote: found.resolutionNote };
  });
}

function putTicketDraft(drafts: DraftState, ticketId: string, draft: TicketDraft): void {
  if (!draft.text.trim() && !draft.resolutionNote.trim()) {
    delete drafts.tickets[ticketId];
    return;
  }
  drafts.tickets[ticketId] = { ...draft, at: Date.now() };
  const ids = Object.keys(drafts.tickets);
  if (ids.length <= MAX_TICKET_DRAFTS) return;
  const oldest = ids
    .filter((id) => id !== ticketId)
    .reduce((a, b) => (drafts.tickets[a].at <= drafts.tickets[b].at ? a : b));
  delete drafts.tickets[oldest];
}

/**
 * A late answer of the account that was signed in before. Opening its drafts
 * now would remove the ones of the account that is typing.
 */
const belongsToAnother = (owner: string): boolean => state !== null && state.owner !== owner;

/** Blank text and a blank note remove the draft. */
export function saveTicketDraft(owner: string, ticketId: string, draft: TicketDraft): Promise<void> {
  return change(owner, (drafts) => putTicketDraft(drafts, ticketId, draft));
}

/** A comment reached the server; runs also when its screen is already gone. */
export function settleSentComment(owner: string, ticketId: string, sent: string): Promise<void> {
  if (belongsToAnother(owner)) return Promise.resolve();
  return change(owner, (drafts) => {
    const draft = drafts.tickets[ticketId];
    if (draft === undefined) return;
    putTicketDraft(drafts, ticketId, { ...draft, text: textAfterSend(sent, draft.text) });
  });
}

/** The resolution note was used. Same rule: works without its screen. */
export function dropResolutionNote(owner: string, ticketId: string): Promise<void> {
  if (belongsToAnother(owner)) return Promise.resolve();
  return change(owner, (drafts) => {
    const draft = drafts.tickets[ticketId];
    if (draft !== undefined) putTicketDraft(drafts, ticketId, { ...draft, resolutionNote: '' });
  });
}

export function loadNewTicketDraft(owner: string): Promise<NewTicketDraft | null> {
  return read(owner, (drafts) => drafts.newTicket);
}

/** `null`, or a form without typed text, removes the draft. */
export function saveNewTicketDraft(owner: string, draft: NewTicketDraft | null): Promise<void> {
  return change(owner, (drafts) => {
    drafts.newTicket =
      draft !== null && (draft.subject.trim() || draft.description.trim()) ? draft : null;
  });
}

/** The ticket was made; works without its screen. */
export function dropSentTicketDraft(owner: string): Promise<void> {
  if (belongsToAnother(owner)) return Promise.resolve();
  return change(owner, (drafts) => {
    drafts.newTicket = null;
    drafts.sending = false;
  });
}

/** Wait for it before the ticket is sent: it is for an app that is closed meanwhile. */
export function beginNewTicketSend(owner: string): Promise<void> {
  return change(owner, (drafts) => {
    drafts.sending = true;
  });
}

/** The ticket was not confirmed; works without its screen. A refusal says nothing about an earlier try. */
export function endNewTicketSend(owner: string, maybeSaved: boolean): Promise<void> {
  if (belongsToAnother(owner)) return Promise.resolve();
  return change(owner, (drafts) => {
    drafts.sending = false;
    if (maybeSaved && drafts.newTicket !== null) {
      drafts.newTicket = { ...drafts.newTicket, maybeSaved: true };
    }
  });
}

/** For a deliberate sign-out. Rejects when the text is still on the phone. */
export function clearTicketDrafts(): Promise<void> {
  epoch += 1;
  closed = true;
  state = null;
  dirty = false;
  return locked(() => AsyncStorage.removeItem(TICKET_DRAFTS_KEY));
}

/**
 * What stays in the box once `sent` has reached the server. The field can be
 * edited during the wait, so only the words that were sent may go.
 */
export function textAfterSend(sent: string, current: string): string {
  if (current === sent) return '';
  return current.startsWith(sent) ? current.slice(sent.length).trimStart() : current;
}
