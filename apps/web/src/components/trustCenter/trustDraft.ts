// Typed-but-unsaved values of one Trust Center section, kept apart from what the server holds. The customer edits
// the same page in the portal and a colleague can edit it here, so a save carries the revision its values come
// from, and newer server values are merged field by field: what only the other side changed is taken over, what
// both changed waits for the person's choice.
import { useCallback, useMemo, useReducer, useRef } from 'react';
import { ActionError } from '@/lib/runAction';

/** Are two values of this field the same once saved? (`''` and blanks, a mode without its text, row keys, …) */
export type SameField<T> = (key: keyof T, a: T, b: T) => boolean;

export interface TrustDraft<T> {
  /** The page revision `base` was read at; a save sends it as `expectedRevision`. */
  revision: number;
  /** The newest known saved values. */
  base: T;
  /** What the form shows. */
  values: T;
  /** Fields both sides changed, until the person chooses. */
  conflicts: Array<keyof T>;
  /** Fields whose newer saved value replaced an untouched one. */
  takenOver: Array<keyof T>;
}

const fieldsOf = <T extends object>(v: T) => Object.keys(v) as Array<keyof T>;

export function startDraft<T extends object>(values: T, revision: number): TrustDraft<T> {
  return { revision, base: values, values, conflicts: [], takenOver: [] };
}

/** The fields that differ from the saved values: what a save sends. */
export function changedFields<T extends object>(d: TrustDraft<T>, same: SameField<T>): Array<keyof T> {
  return fieldsOf(d.values).filter((k) => !same(k, d.values, d.base));
}

/** Fields that still need a choice: typing the saved value by hand settles one too. */
export function openConflicts<T extends object>(d: TrustDraft<T>, same: SameField<T>): Array<keyof T> {
  return d.conflicts.filter((k) => !same(k, d.values, d.base));
}

/**
 * Newer saved values against the draft. `sent` is given for the answer to our OWN save: those fields come back as
 * the server stored them (trimmed, sanitized), which is not someone else's change.
 */
export function mergeSaved<T extends object>(
  d: TrustDraft<T>, fresh: T, revision: number, same: SameField<T>, sent?: Partial<T>,
): TrustDraft<T> {
  // An answer that arrives late describes an older page.
  if (revision < d.revision) return d;
  const open = openConflicts(d, same);
  const values = { ...d.values };
  const conflicts: Array<keyof T> = [];
  const takenOver = new Set(d.takenOver);
  for (const k of fieldsOf(fresh)) {
    if (sent && k in sent) {
      // Typed on while the save was under way: that text stays, as an ordinary unsaved change.
      if (same(k, d.values, { ...d.values, [k]: sent[k] })) values[k] = fresh[k];
      takenOver.delete(k);
    } else if (same(k, fresh, d.base)) {
      // Nothing new on the server (also keeps the rows a list shows, and so the focus in them).
      if (open.includes(k)) conflicts.push(k);
    } else if (same(k, d.values, d.base)) {
      values[k] = fresh[k];
      takenOver.add(k);
    } else if (same(k, d.values, fresh)) {
      values[k] = fresh[k];
    } else {
      conflicts.push(k);
    }
  }
  return { revision, base: fresh, values, conflicts, takenOver: [...takenOver] };
}

export interface TrustDraftHandle<T> {
  /** The draft as of now; current inside an async save too, unlike a value captured by a render. */
  get: () => TrustDraft<T> | null;
  merge: (fresh: T, revision: number, sent?: Partial<T>) => void;
  edit: (patch: Partial<T> | ((values: T) => Partial<T>)) => void;
  /** Conflict choice: take the saved value, or keep the own one (optionally adjusted to what is saved now). */
  useSaved: (key: keyof T) => void;
  keepMine: (key: keyof T, value?: T[keyof T]) => void;
  clearTakenOver: () => void;
}

/** `same` must be a module-level function. `initial` seeds the draft; without it the first `merge` does. */
export function useTrustDraft<T extends object>(same: SameField<T>, initial?: () => { values: T; revision: number }): TrustDraftHandle<T> {
  const [, render] = useReducer((n: number) => n + 1, 0);
  const ref = useRef<TrustDraft<T> | null>(null);
  const seeded = useRef(false);
  if (!seeded.current) {
    seeded.current = true;
    const first = initial?.();
    if (first) ref.current = startDraft(first.values, first.revision);
  }
  const put = useCallback((next: TrustDraft<T> | null) => { ref.current = next; render(); }, []);
  const change = useCallback((fn: (d: TrustDraft<T>) => TrustDraft<T>) => { if (ref.current) put(fn(ref.current)); }, [put]);
  return useMemo(() => ({
    get: () => ref.current,
    merge: (fresh, revision, sent) => put(ref.current ? mergeSaved(ref.current, fresh, revision, same, sent) : startDraft(fresh, revision)),
    edit: (patch) => change((d) => ({ ...d, values: { ...d.values, ...(typeof patch === 'function' ? patch(d.values) : patch) } })),
    useSaved: (key) => change((d) => ({ ...d, values: { ...d.values, [key]: d.base[key] }, conflicts: d.conflicts.filter((k) => k !== key) })),
    keepMine: (key, value) => change((d) => ({
      ...d, values: value === undefined ? d.values : { ...d.values, [key]: value }, conflicts: d.conflicts.filter((k) => k !== key),
    })),
    clearTakenOver: () => change((d) => ({ ...d, takenOver: [] })),
  }), [change, put, same]);
}

/** The words of saved HTML, for showing it in a choice: text only, nothing is rendered as markup. */
export function htmlAsText(html: string): string {
  const doc = new DOMParser().parseFromString(html.replace(/<\/(p|li|h[1-6]|tr)>|<br\s*\/?>/gi, '$&\n'), 'text/html');
  return (doc.body.textContent ?? '').trim();
}

export const isStaleRevision = (err: unknown): boolean => err instanceof ActionError && err.code === 'REVISION_MISMATCH';

/** `suppressErrorToast` for a save that goes through `saveTrustDraft`, which answers a stale revision itself. */
export const quietWhenStale = (_status: number, code: string | undefined): boolean => code === 'REVISION_MISMATCH';

/** unread: the page could not be read again · stale: it changed once more during the retry · settled: the other side
 *  saved the same · replaced: the person took the change back meanwhile and the form shows the saved values. */
export type SaveOutcome = 'saved' | 'settled' | 'replaced' | 'conflict' | 'unread' | 'stale';

/**
 * Saves `keys` with the draft's revision. When that is old: read the page again, merge, and send the fields that
 * are still ours once more — unless one of them needs the person's choice. `send` throws the ActionError of its
 * `runAction`; anything but a stale revision is passed on.
 */
export async function saveTrustDraft<T extends object>({ draft, same, keys, send, reread }: {
  draft: TrustDraftHandle<T>;
  same: SameField<T>;
  keys: Array<keyof T>;
  /** Resolves to the saved values with their revision, or null when the answer does not carry them. */
  send: (sent: Partial<T>, revision: number) => Promise<{ values: T; revision: number } | null>;
  reread: () => Promise<{ values: T; revision: number }>;
}): Promise<SaveOutcome> {
  const start = draft.get();
  if (!start) return 'stale';
  draft.clearTakenOver();
  let sent = Object.fromEntries(keys.map((k) => [k, start.values[k]])) as Partial<T>;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const answer = await send(sent, draft.get()!.revision);
      if (answer) draft.merge(answer.values, answer.revision, sent);
      return 'saved';
    } catch (err) {
      if (!isStaleRevision(err)) throw err;
    }
    let fresh: { values: T; revision: number };
    try {
      fresh = await reread();
    } catch (err) {
      console.error('[trustDraft] the page could not be read again after a stale save', err);
      return 'unread';
    }
    draft.merge(fresh.values, fresh.revision);
    if (openConflicts(draft.get()!, same).length > 0) return 'conflict';
    // Only what the merged form still shows as the person's own: a field the merge took over must not go out with
    // the old value and the new revision.
    const own = changedFields(draft.get()!, same);
    const still = (Object.keys(sent) as Array<keyof T>).filter((k) => own.includes(k));
    if (still.length === 0) {
      return (Object.keys(sent) as Array<keyof T>).every((k) => same(k, { ...fresh.values, [k]: sent[k] }, fresh.values)) ? 'settled' : 'replaced';
    }
    sent = Object.fromEntries(still.map((k) => [k, sent[k]])) as Partial<T>;
  }
  return 'stale';
}
