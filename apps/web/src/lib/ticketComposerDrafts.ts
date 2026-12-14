/**
 * Unsent ticket composer text per ticket, held in memory and mirrored to
 * sessionStorage so it survives a reload. Moving to
 * another ticket (j/k, the next-ticket offer, back to the queue) unmounts the
 * composer; a half-written reply must be there again on return, never silently
 * dropped. The mode travels with the text: an internal note restored as a
 * public reply would email the requester on Send.
 *
 * Web sign-out is same-document, so this memory outlives it. auth.ts's
 * logout() calls clearTicketComposerDrafts() directly rather than through a
 * logout hook: session expiry and the throttle mask's Sign Out reach logout()
 * without running the hooks, and the next person to sign in on this tab must
 * not find the last one's drafts. This module imports nothing from auth.ts.
 */

export type TicketComposerMode = 'reply' | 'internal';

export interface TicketComposerDraft {
  content: string;
  mode: TicketComposerMode;
  /**
   * File NAMES (never contents) of the attachments the draft had. Files cannot
   * outlive the composer, so a restored draft uses these to tell the user which
   * attachments to add again instead of posting without them silently. Cleared
   * with the text on sign-out.
   */
  attachmentNames?: string[];
}

const draftsByKey = new Map<string, TicketComposerDraft>();
const storageKey = 'breeze.ticketComposerDrafts.v1';
let restored = false;

function isDraft(value: unknown): value is TicketComposerDraft {
  if (!value || typeof value !== 'object') return false;
  const { content, mode, attachmentNames } = value as Partial<TicketComposerDraft>;
  return typeof content === 'string' && (mode === 'reply' || mode === 'internal')
    && (attachmentNames === undefined
      || (Array.isArray(attachmentNames) && attachmentNames.every(name => typeof name === 'string')));
}

function restoreOnce(): void {
  if (restored) return;
  restored = true;
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return;
    const stored: unknown = JSON.parse(raw);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return;
    for (const [key, draft] of Object.entries(stored)) {
      if (isDraft(draft)) draftsByKey.set(key, draft);
    }
  } catch { /* Storage unavailable or corrupt. Start with an empty map. */ }
}

function mirror(): void {
  try {
    if (draftsByKey.size === 0) sessionStorage.removeItem(storageKey);
    else sessionStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(draftsByKey)));
  } catch { /* Storage disabled or full. The map remains authoritative. */ }
}

export function getTicketComposerDraft(key: string): TicketComposerDraft | undefined {
  restoreOnce();
  return draftsByKey.get(key);
}

export function setTicketComposerDraft(key: string, draft: TicketComposerDraft): void {
  restoreOnce();
  draftsByKey.set(key, draft);
  mirror();
}

export function deleteTicketComposerDraft(key: string): void {
  restoreOnce();
  if (draftsByKey.delete(key)) mirror();
}

export function clearTicketComposerDrafts(): void {
  restored = true;
  draftsByKey.clear();
  mirror();
}
