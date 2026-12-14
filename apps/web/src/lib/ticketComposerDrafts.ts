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
 *
 * The sessionStorage mirror belongs to one signed-in user. A tab can reach the
 * sign-in page without logout() (a full navigation after the session ended
 * elsewhere, an SSO redirect), so the mirror stores its owner's user id and is
 * restored only for that user. stores/ticketSessionStore.ts, which already
 * follows the auth store, reports the user through
 * setTicketComposerDraftOwner(); until it has, nothing is restored.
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
const storageKey = 'breeze.ticketComposerDrafts.v2';
/** v1 stored drafts with no owner: never restored, removed on first use. */
const unownedKey = 'breeze.ticketComposerDrafts.v1';
/** undefined: not told yet; null: nobody is signed in. */
let owner: string | null | undefined;
let restored = false;

function isDraft(value: unknown): value is TicketComposerDraft {
  if (!value || typeof value !== 'object') return false;
  const { content, mode, attachmentNames } = value as Partial<TicketComposerDraft>;
  return typeof content === 'string' && (mode === 'reply' || mode === 'internal')
    && (attachmentNames === undefined
      || (Array.isArray(attachmentNames) && attachmentNames.every(name => typeof name === 'string')));
}

function removeStored(): void {
  try { sessionStorage.removeItem(storageKey); } catch { /* Storage disabled. */ }
}

function restoreOnce(): void {
  // Never restore before the signed-in user is known.
  if (restored || !owner) return;
  restored = true;
  try {
    sessionStorage.removeItem(unownedKey);
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return;
    const stored: unknown = JSON.parse(raw);
    const { userId, drafts } = (stored ?? {}) as { userId?: unknown; drafts?: unknown };
    if (userId !== owner || !drafts || typeof drafts !== 'object' || Array.isArray(drafts)) {
      // Another user's drafts (or an unreadable value): never shown, removed.
      sessionStorage.removeItem(storageKey);
      return;
    }
    for (const [key, draft] of Object.entries(drafts)) {
      if (isDraft(draft) && !draftsByKey.has(key)) draftsByKey.set(key, draft);
    }
  } catch { /* Storage unavailable or corrupt. Start with an empty map. */ }
}

function mirror(): void {
  // Not told yet: leave whatever is stored for the owner to judge.
  if (owner === undefined) return;
  try {
    if (draftsByKey.size === 0 || !owner) sessionStorage.removeItem(storageKey);
    else sessionStorage.setItem(storageKey, JSON.stringify({ userId: owner, drafts: Object.fromEntries(draftsByKey) }));
  } catch { /* Storage disabled or full. The map remains authoritative. */ }
}

/**
 * The signed-in user's id, or null when nobody is. A change from one known
 * user to another (or to nobody) empties the drafts in memory and in storage;
 * the first report only sets whose stored drafts may be restored.
 */
export function setTicketComposerDraftOwner(userId: string | null): void {
  if (userId === owner) return;
  const known = owner !== undefined;
  owner = userId;
  restored = false;
  if (known) {
    draftsByKey.clear();
    removeStored();
  }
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
