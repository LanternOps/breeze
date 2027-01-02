/**
 * What a person has typed into the concerns and not sent: the outcome of one
 * they resolve, and the note of one that was not useful, with the row whose
 * field is open. Kept outside the panel, because the rail it sits in is taken
 * down while the dock is open (WispCompanionShell) and drawn again after it.
 *
 * In memory only. It goes when it is sent, when the concern is closed, at
 * sign-out and when another person signs in.
 */
import { create } from 'zustand';
import type { Concern } from '@breeze/shared';
import { registerLogoutHook } from '@/stores/logoutHooks';

type DraftField = 'outcome' | 'note';

interface Drafts {
  /** The concern whose field is open. */
  open: Record<DraftField, string | null>;
  /** The text, by concern. */
  text: Record<DraftField, Record<string, string>>;
  /** The concern with an action on its way, also one that the panel before this one sent. */
  sending: string | null;
}

const NO_DRAFTS: Drafts = { open: { outcome: null, note: null }, text: { outcome: {}, note: {} }, sending: null };

export const useWispConcernDrafts = create<Drafts>(() => NO_DRAFTS);

/** Opens the field of a concern, or closes it again. The text stays either way. */
export function toggleConcernDraft(field: DraftField, id: string): void {
  useWispConcernDrafts.setState(({ open }) => ({ open: { ...open, [field]: open[field] === id ? null : id } }));
}

export function typeConcernDraft(field: DraftField, id: string, value: string): void {
  useWispConcernDrafts.setState(({ text }) => ({ text: { ...text, [field]: { ...text[field], [id]: value } } }));
}

export function dropConcernDraft(field: DraftField, id: string): void {
  useWispConcernDrafts.setState((state) => {
    if (state.open[field] !== id && !(id in state.text[field])) return state;
    const { [id]: _gone, ...rest } = state.text[field];
    return {
      open: { ...state.open, [field]: state.open[field] === id ? null : state.open[field] },
      text: { ...state.text, [field]: rest },
    };
  });
}

/** The concern was closed here. */
export function dropConcernDrafts(id: string): void {
  dropConcernDraft('outcome', id);
  dropConcernDraft('note', id);
}

/**
 * After a read: what can no longer be sent goes. A concern that somebody else
 * closed takes no outcome, but it still takes an answer to "useful?", so its
 * note stays until there is one.
 */
export function dropSettledConcernDrafts(concerns: readonly Concern[]): void {
  for (const c of concerns) {
    if (c.status !== 'open' && c.status !== 'snoozed') dropConcernDraft('outcome', c.id);
    if (c.recipient?.feedback) dropConcernDraft('note', c.id);
  }
}

const dropAll = () => useWispConcernDrafts.setState(NO_DRAFTS);
registerLogoutHook(dropAll);

// An expired session and another person who signs in over it run no logout hook.
// Imported lazily, as in stores/customFieldDefinitions: a test that mocks the
// auth store without `subscribe` has no person to follow.
void import('@/stores/auth')
  .then((auth) => {
    if (!Object.keys(auth).includes('useAuthStore')) return;
    const { useAuthStore } = auth;
    if (typeof useAuthStore.subscribe !== 'function') return;
    let userId = useAuthStore.getState().user?.id ?? null;
    useAuthStore.subscribe((state) => {
      const next = state.user?.id ?? null;
      if (next === userId) return;
      userId = next;
      dropAll();
    });
  })
  .catch((err) => {
    console.error('[wispConcernDrafts] cannot follow the signed-in person', err);
  });
