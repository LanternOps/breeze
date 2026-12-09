import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** How close to the end still counts as "at the bottom", in CSS pixels. */
const NEAR_BOTTOM_PX = 24;

const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;

export interface FollowScroll {
  ref: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  /** A message arrived while the person was reading further up. */
  cue: boolean;
  /** Go to the newest message (the cue's action). */
  toBottom: () => void;
}

/**
 * New messages in the thread (#13240 W08): the log follows them only when the
 * person was already at the bottom. Someone reading further up stays where
 * they are and gets a `New message` cue, which goes away at the bottom.
 * Keyed on the newest message's id, so a full window that drops its oldest
 * message as a new one arrives still counts as new.
 */
export function useFollowScroll(lastId: string | null): FollowScroll {
  const ref = useRef<HTMLDivElement | null>(null);
  const wasAtBottom = useRef(false);
  const shownLast = useRef(lastId);
  const [cue, setCue] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    const arrived = lastId !== shownLast.current && shownLast.current !== null && lastId !== null;
    shownLast.current = lastId;
    if (!el) return;
    if (arrived) {
      if (wasAtBottom.current) el.scrollTop = el.scrollHeight;
      else setCue(true);
    }
    wasAtBottom.current = atBottom(el);
  });

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    wasAtBottom.current = atBottom(el);
    if (wasAtBottom.current) setCue(false);
  };
  const toBottom = () => {
    const el = ref.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      wasAtBottom.current = true;
    }
    setCue(false);
  };
  return { ref, onScroll, cue, toBottom };
}
